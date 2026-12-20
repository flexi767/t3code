//! Host history and opt-in per-process memory guard. Runs independently of workload requests.
//! No arguments, paths or environment in history.
mod guard;
pub(super) mod placement;
mod resources;
mod status;

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    time::Duration,
};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

const GIB: u64 = 1 << 20; // KiB
#[derive(Deserialize, PartialEq)]
struct Settings {
    host: String,
    limits: Vec<u32>,
    guard: Option<guard::Policy>,
}
pub(super) struct Observation {
    dir: PathBuf,
    settings: Settings,
    pids: Vec<u32>,
    _lock: fs::File,
}

pub(super) fn watch() {
    let mut history_due = std::time::Instant::now();
    loop {
        let start = std::time::Instant::now();
        let mut seconds = 5;
        if let Some(obs) = prepare() {
            match obs.collect(None, start >= history_due) {
                Ok(fast) => {
                    if fast {
                        seconds = 2;
                    }
                    if start >= history_due || fast {
                        history_due = start + Duration::from_secs(15);
                    }
                }
                Err(error) => eprintln!("memory observation: {error}"),
            }
        }
        std::thread::sleep(Duration::from_secs(seconds).saturating_sub(start.elapsed()));
    }
}

fn prepare() -> Option<Observation> {
    let dir = std::env::home_dir()?.join(".local/state/memory-observe");
    let lock = acquire(&dir).ok()?;
    observation(dir, lock, guard_pids().ok()?)
}
fn observation(dir: PathBuf, lock: fs::File, pids: Vec<u32>) -> Option<Observation> {
    let settings: Settings =
        serde_json::from_slice(&fs::read(dir.join("observe.json")).ok()?).ok()?;
    if settings.limits.is_empty() || settings.limits.contains(&0) {
        return None;
    }
    if !pids.contains(&std::process::id()) {
        return None;
    }
    Some(Observation {
        dir,
        settings,
        pids,
        _lock: lock,
    })
}

fn acquire(dir: &std::path::Path) -> io::Result<fs::File> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("native.lock"))?;
    lock.try_lock().map_err(io::Error::from)?;
    Ok(lock)
}

// Only enumerate PIDs here. The server owns CPU counters for Factory.
#[cfg(target_os = "linux")]
fn guard_pids() -> io::Result<Vec<u32>> {
    Ok(fs::read_dir("/proc")?
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse().ok())
        .collect())
}
#[cfg(target_os = "macos")]
fn guard_pids() -> io::Result<Vec<u32>> {
    let mut ids = vec![0u32; 4096];
    loop {
        // SAFETY: proc_listallpids receives the size in bytes and returns a PID count.
        let n = unsafe {
            libc::proc_listallpids(
                ids.as_mut_ptr().cast(),
                std::mem::size_of_val(ids.as_slice()) as i32,
            )
        };
        if n <= 0 {
            return Err(io::Error::last_os_error());
        }
        if (n as usize) < ids.len() {
            ids.truncate(n as usize);
            return Ok(ids);
        }
        if ids.len() >= 131072 {
            return Err(io::Error::other("process list overflow"));
        }
        ids.resize(ids.len() * 2, 0);
    }
}

// launchd/systemd supervise this entry point. The normal T3 sidecar automatically
// takes over if the service exits. Both need the same exclusive lock to signal.
pub(super) fn serve() -> io::Result<()> {
    let dir = std::env::home_dir()
        .ok_or(io::ErrorKind::NotFound)?
        .join(".local/state/memory-observe");
    let lock = acquire(&dir)?;
    let (beat, watchdog) = std::sync::mpsc::sync_channel::<()>(1);
    std::thread::Builder::new()
        .name("guard-deadline".into())
        .spawn(move || {
            loop {
                match watchdog.recv_timeout(Duration::from_secs(60)) {
                    Ok(()) => (),
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => std::process::exit(75),
                }
            }
        })?;
    let mut cpu = System::new();
    cpu.refresh_cpu_usage();
    let mut history_due = std::time::Instant::now();
    loop {
        let start = std::time::Instant::now();
        let obs = observation(dir.clone(), lock.try_clone()?, guard_pids()?)
            .ok_or(io::ErrorKind::InvalidData)?;
        cpu.refresh_cpu_usage();
        let fast = obs.collect(
            Some(cpu.global_cpu_usage().round() as u64),
            start >= history_due,
        )?;
        if start >= history_due || fast {
            history_due = start + Duration::from_secs(15);
        }
        beat.send(()).map_err(|_| io::ErrorKind::BrokenPipe)?;
        std::thread::sleep(
            Duration::from_secs(if fast { 2 } else { 5 }).saturating_sub(start.elapsed()),
        );
    }
}

#[derive(Serialize, Debug)]
struct Row {
    id: String,
    ppid: u32,
    name: String,
    project: &'static str,
    kib: u64,
    tree: String,
    own: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    after3: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after8: Option<u64>,
}
fn row(pid: u32, ppid: u32, start: u64, kib: u64, name: String, uid: u32) -> Option<Row> {
    // SAFETY: getuid takes no arguments.
    let own = uid == unsafe { libc::getuid() };
    if start == 0 || (!own && name != "CGPDFService") {
        return None;
    }
    let id = format!("{pid}-{start}");
    Some(Row {
        id: id.clone(),
        ppid,
        name,
        project: "unknown",
        kib,
        tree: id,
        own,
        after3: None,
        after8: None,
    })
}

#[cfg(target_os = "linux")]
fn read(pid: u32) -> Option<Row> {
    use std::os::unix::fs::MetadataExt;
    let base = PathBuf::from(format!("/proc/{pid}"));
    let uid = base.metadata().ok()?.uid();
    let stat = fs::read(base.join("stat")).ok()?;
    let (name, ppid) = super::parse_proc_stat(&stat)?;
    let start = super::linux_start_token(&stat)?.parse().ok()?;
    let status = fs::read_to_string(base.join("status")).ok()?;
    let kib = status
        .lines()
        .filter(|l| l.starts_with("VmRSS:") || l.starts_with("VmSwap:"))
        .filter_map(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
        .sum();
    row(pid, ppid, start, kib, name, uid)
}

#[cfg(target_os = "macos")]
fn read(pid: u32) -> Option<Row> {
    use std::mem::{MaybeUninit, size_of};
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let mut usage = MaybeUninit::<libc::rusage_info_v2>::uninit();
    let len = size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: buffers match the requested kernel flavors. Only use successful reads.
    let (info, usage) = unsafe {
        if libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        ) != len
            || libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast())
                != 0
        {
            return None;
        }
        (info.assume_init(), usage.assume_init())
    };
    let bytes = if info.pbi_name[0] != 0 {
        &info.pbi_name[..]
    } else {
        &info.pbi_comm[..]
    };
    let name = String::from_utf8_lossy(
        &bytes
            .iter()
            .take_while(|&&v| v != 0)
            .map(|&v| v as u8)
            .collect::<Vec<_>>(),
    )
    .into_owned();
    row(
        pid,
        info.pbi_ppid,
        usage.ri_proc_start_abstime,
        usage.ri_phys_footprint / 1024,
        name,
        info.pbi_uid,
    )
}

fn root(pid: u32, rows: &HashMap<u32, Row>) -> u32 {
    let (mut current, mut result) = (pid, pid);
    for _ in 0..64 {
        let Some(r) = rows.get(&current) else { break };
        match r.name.as_str() {
            "t3" | "codex" | "claude" | "antigravity" | "launchd" | "sshd" | "systemd" => break,
            "bun" | "bun test" | "node" | "cargo" | "rustc" | "pytest" | "vitest" | "ffmpeg"
            | "Python" => result = current,
            n if n.starts_with("python") || n.starts_with("rawrust") => result = current,
            _ => {}
        }
        current = r.ppid;
    }
    result
}
fn label(p: &sysinfo::Process, r: &mut Row) {
    if r.name == "bun" && p.cmd().get(1).is_some_and(|x| x == "test") {
        r.name = "bun test".into();
    }
    let cwd = p
        .cwd()
        .map(|p| p.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    for project in [
        "rawrust",
        "scrapeui",
        "caria",
        "factory",
        "t3code",
        "informex",
        "transcripts",
    ] {
        if cwd.contains(project)
            || p.cmd()
                .iter()
                .take(10)
                .any(|s| s.to_string_lossy().to_ascii_lowercase().contains(project))
        {
            r.project = project;
            break;
        }
    }
}

fn pressure() -> Option<f64> {
    #[cfg(target_os = "macos")]
    return super::memory_pressure_level().map(f64::from);
    #[cfg(target_os = "linux")]
    fs::read_to_string("/proc/pressure/memory")
        .ok()?
        .lines()
        .next()?
        .split_whitespace()
        .find_map(|s| s.strip_prefix("avg10=")?.parse().ok())
}

fn recheck(
    rows: &mut HashMap<u32, Row>,
    limit: u64,
    mut sample: impl FnMut(u32) -> Option<Row>,
    mut wait: impl FnMut(Duration),
) {
    for delay in [3, 5] {
        let mut pending = rows
            .iter_mut()
            .filter(|(_, r)| r.kib > limit && (delay == 3 || r.after3.is_some_and(|k| k > limit)))
            .peekable();
        if pending.peek().is_none() {
            break;
        }
        wait(Duration::from_secs(delay));
        for (&pid, r) in pending {
            let value = sample(pid).filter(|now| now.id == r.id).map(|now| now.kib);
            if delay == 3 {
                r.after3 = value;
            } else {
                r.after8 = value;
            }
        }
    }
}

fn is_day(name: &str) -> bool {
    name.len() == 16
        && name.ends_with(".jsonl")
        && name.bytes().take(10).enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
}
fn day_file(time: u64) -> io::Result<String> {
    let mut date = std::mem::MaybeUninit::<libc::tm>::uninit();
    // SAFETY: gmtime_r writes one tm to the supplied buffer on success.
    let date = unsafe {
        if libc::gmtime_r(&(time as libc::time_t), date.as_mut_ptr()).is_null() {
            return Err(io::Error::last_os_error());
        }
        date.assume_init()
    };
    Ok(format!(
        "{:04}-{:02}-{:02}.jsonl",
        date.tm_year + 1900,
        date.tm_mon + 1,
        date.tm_mday
    ))
}

impl Observation {
    fn collect(self, cpu: Option<u64>, history_due: bool) -> io::Result<bool> {
        let time = super::unix_time_ms() / 1000;
        let mut rows: HashMap<_, _> = self
            .pids
            .into_iter()
            .filter_map(|pid| Some((pid, read(pid)?)))
            .collect();
        let mut protected = std::collections::HashSet::new();
        let mut ancestor = std::process::id();
        while protected.insert(ancestor) {
            let Some(r) = rows.get(&ancestor) else { break };
            ancestor = r.ppid;
        }
        let mut totals: HashMap<u32, u64> = HashMap::new();
        let mut trees = Vec::new();
        let mut roots = HashMap::new();
        for (&pid, r) in &rows {
            let parent = root(pid, &rows);
            *totals.entry(parent).or_default() += r.kib;
            roots.insert(pid, rows[&parent].id.clone());
        }
        let targets: Vec<_> = rows
            .iter()
            .filter(|(pid, r)| {
                r.own
                    && (r.kib >= GIB / 4
                        || matches!(r.name.as_str(), "bun" | "bun test")
                        || totals.get(pid).is_some_and(|&v| v >= GIB / 2))
            })
            .map(|(&pid, _)| Pid::from_u32(pid))
            .collect();
        let mut sys = System::new();
        sys.refresh_memory_specifics(sysinfo::MemoryRefreshKind::nothing().with_swap().with_ram());
        let swap = sys.used_swap() as f64 / 1048576.;
        let level = pressure();
        if !targets.is_empty() {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&targets),
                true,
                ProcessRefreshKind::nothing()
                    .without_tasks()
                    .with_cmd(UpdateKind::Always)
                    .with_cwd(UpdateKind::Always),
            );
        }
        for (&pid, r) in &mut rows {
            if let Some(proc) = sys.process(Pid::from_u32(pid)) {
                label(proc, r);
            }
            if let Some(kib) = totals.get(&pid).filter(|&&v| v >= GIB / 2) {
                trees.push((r.id.clone(), r.name.clone(), r.project, *kib));
            }
            r.tree = roots.remove(&pid).unwrap_or_default();
        }

        let limit = u64::from(
            *self
                .settings
                .limits
                .iter()
                .min()
                .ok_or(io::ErrorKind::InvalidInput)?,
        ) * GIB;
        let policy = self.settings.guard.as_ref().filter(|p| p.valid());
        let mut state = status::Status::load(&self.dir);
        state.enforcing = policy.is_some();
        state.warn_gib = policy.map_or(self.settings.limits[0], |p| p.warn_gib);
        state.hard_gib = policy.map_or(0, |p| p.hard_gib);
        state.exceptions.clear();
        #[cfg(target_os = "macos")]
        let (available, critical) = (
            super::host_resources::available_memory_bytes(),
            level.is_some_and(|l| l >= 4.0),
        );
        #[cfg(target_os = "linux")]
        let (available, critical) = (Some(sys.available_memory()), false);
        state.sample(time, available, sys.total_memory(), critical, &rows);
        state.resources.host.clone_from(&self.settings.host);
        state.resources.update(resources::Reading {
            now: time,
            gap: state.interval_seconds,
            cpu,
            available: available.map(|v| v / 1024),
            total: sys.total_memory() / 1024,
            swap: sys.used_swap() / 1024,
            pressure: state.pressure_hold,
            dir: &self.dir,
            rows: &rows,
        });
        if let Some(policy) = policy {
            guard::run(
                &self.dir,
                &self.settings,
                policy,
                &sys,
                &protected,
                &mut rows,
                &mut state,
            )?;
        } else {
            recheck(&mut rows, limit, read, std::thread::sleep);
        }
        rows.retain(|_, r| r.kib >= GIB / 4 || r.name == "bun test");
        state.finish(&rows);
        state.save(&self.dir)?;
        if !history_due && !state.fast {
            return Ok(false);
        }
        let mut json = serde_json::to_vec(&serde_json::json!({
            "time":time, "host":self.settings.host, "source":"t3-rust",
            "limits":self.settings.limits, "enforcing":policy.is_some(), "swap_mib":swap, "pressure":level,
            "processes":rows.values().collect::<Vec<_>>(), "trees":trees,
        }))?;
        json.push(b'\n');
        let path = self.dir.join(day_file(time)?);
        if !path.exists() {
            // Prune only this private history's dated files, once on rollover.
            let cutoff = day_file(time.saturating_sub(8 * 86400))?;
            for entry in fs::read_dir(&self.dir)?.flatten() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if is_day(name) && name < cutoff.as_str() {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)?
            .write_all(&json)?;
        Ok(state.fast)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_row(pid: u32, ppid: u32, start: u64, kib: u64) -> Row {
        row(pid, ppid, start, kib, "bun".into(), unsafe {
            libc::getuid()
        })
        .unwrap()
    }
    #[test]
    fn rechecks_only_the_same_worker_and_stops_after_recovery() {
        let mut rows = HashMap::from([
            (1, test_row(1, 0, 1, 16 * GIB)),
            (2, test_row(2, 1, 2, 20 * GIB)),
            (3, test_row(3, 1, 3, 18 * GIB)),
        ]);
        let mut waits = Vec::new();
        recheck(
            &mut rows,
            16 * GIB,
            |pid| match pid {
                2 => Some(test_row(2, 1, 4, 30 * GIB)),
                3 => Some(test_row(3, 1, 3, 10 * GIB)),
                _ => panic!("boundary should not qualify"),
            },
            |s| waits.push(s.as_secs()),
        );
        assert_eq!(waits, [3]);
        assert_eq!(rows[&2].after3, None);
        assert_eq!(rows[&3].after3, Some(10 * GIB));
    }
    #[test]
    fn grouped_workers_do_not_trigger_individual_limits() {
        let mut rows = HashMap::from([
            (1, test_row(1, 0, 1, 8 * GIB)),
            (2, test_row(2, 1, 2, 9 * GIB)),
        ]);
        assert_eq!(root(2, &rows), 1);
        recheck(&mut rows, 16 * GIB, |_| panic!(), |_| panic!());
        rows.get_mut(&2).unwrap().kib = 17 * GIB;
        let mut waits = Vec::new();
        recheck(
            &mut rows,
            16 * GIB,
            |pid| Some(test_row(pid, 1, 2, 20 * GIB)),
            |s| waits.push(s.as_secs()),
        );
        assert_eq!(waits, [3, 5]);
        assert_eq!(rows[&2].after8, Some(20 * GIB));
    }
    #[test]
    fn private_snapshot_has_no_arguments_and_no_signals() {
        assert!(is_day(&day_file(0).unwrap()));
        assert!(!is_day("observe.json"));
        let pid = std::process::id();
        let proc = read(pid).unwrap();
        assert!(proc.own && proc.kib > 0);
        let dir = std::env::temp_dir().join(format!(
            "t3-memory-test-{pid}-{}",
            super::super::unix_time_ms()
        ));
        fs::create_dir(&dir).unwrap();
        let obs = Observation {
            dir: dir.clone(),
            settings: Settings {
                host: "fixture".into(),
                limits: vec![16],
                guard: None,
            },
            pids: vec![pid],
            _lock: fs::File::open(&dir).unwrap(),
        };
        assert!(guard_pids().unwrap().contains(&pid));
        obs.collect(None, true).unwrap();
        let file = dir.join(day_file(super::super::unix_time_ms() / 1000).unwrap());
        fs::remove_file(dir.join("guard-status.json")).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(value["source"], "t3-rust");
        assert_eq!(value["limits"][0], 16);
        assert!(!value.to_string().contains("private_snapshot"));
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

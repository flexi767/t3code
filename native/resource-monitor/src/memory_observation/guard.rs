//! Only individual, same-user processes qualify. Never signal a process group.
use super::{GIB, Row, Settings, read};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};
use sysinfo::{Pid, System};

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Policy {
    enabled: bool,
    pub(super) warn_gib: u32,
    pub(super) hard_gib: u32,
    exceptions: Vec<Exception>,
}
#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Exception {
    names: Vec<String>,
    roots: Vec<PathBuf>,
    pub(super) hard_gib: u32,
}
impl Policy {
    pub(super) fn valid(&self) -> bool {
        self.enabled
            && self.warn_gib >= 1
            && self.warn_gib < self.hard_gib
            && self.exceptions.iter().all(|e| {
                e.hard_gib > self.hard_gib
                    && !e.names.is_empty()
                    && !e.roots.is_empty()
                    && e.roots
                        .iter()
                        .all(|p| p.is_absolute() && p.parent().is_some())
            })
    }
    fn hard(&self, name: &str, cwd: Option<&Path>) -> u64 {
        // If cwd is unreadable, allow the higher finite cap for this name.
        let mut hard = self.hard_gib;
        for e in &self.exceptions {
            if e.names.iter().any(|n| n == name)
                && e.roots
                    .iter()
                    .any(|root| cwd.is_none_or(|p| p.starts_with(root)))
            {
                hard = hard.max(e.hard_gib);
            }
        }
        u64::from(hard) * GIB
    }
}

fn eligible(pid: u32, r: &Row, protected: &HashSet<u32>) -> bool {
    pid > 1
        && pid <= i32::MAX as u32
        && r.own
        && !protected.contains(&pid)
        && !matches!(
            r.name.as_str(),
            "launchd"
                | "loginwindow"
                | "WindowServer"
                | "systemd"
                | "sshd"
                | "sshd-session"
                | "t3"
                | "t3-resource-mon"
                | "t3-resource-monitor"
                | "T3 Code (Beta)"
        )
}

fn event(log: &mut fs::File, action: &str, r: &Row, limit: u64) -> io::Result<()> {
    let line = serde_json::json!({"time":super::super::unix_time_ms()/1000,"action":action,"id":r.id,"name":r.name,"kib":r.kib,"limit_kib":limit});
    writeln!(log, "{line}")?;
    eprintln!("memory guard: {line}");
    Ok(())
}

// Bind the PID before the last identity check. Linux pidfds remain tied to
// the original task even if its number is reused. Darwin checks birth again
// immediately before kill(2), which only accepts a numeric PID.
fn send(pid: u32, original: &Row, hard: u64, sig: i32) -> io::Result<bool> {
    #[cfg(target_os = "linux")]
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    #[cfg(target_os = "linux")]
    let fd = unsafe {
        let n = libc::syscall(libc::SYS_pidfd_open, pid, 0u32);
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        OwnedFd::from_raw_fd(n as i32)
    };
    let Some(now) = read(pid) else {
        return Ok(false);
    };
    if !matches_target(original, &now, hard)
        || pid <= 1
        || pid > i32::MAX as u32
        || pid == std::process::id()
    {
        return Ok(false);
    }
    #[cfg(target_os = "linux")]
    let rc = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            sig,
            std::ptr::null::<libc::siginfo_t>(),
            0u32,
        )
    };
    #[cfg(target_os = "macos")]
    let rc = unsafe { libc::kill(pid as i32, sig) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(true)
}
fn matches_target(original: &Row, now: &Row, hard: u64) -> bool {
    original.own
        && now.own
        && original.id == now.id
        && now.kib > hard
        && (original.name == now.name || (original.name == "bun test" && now.name == "bun"))
}

#[derive(Deserialize, PartialEq)]
struct Grant {
    id: Option<String>,
    root: Option<PathBuf>,
    expires: u64,
    hard_gib: u32,
}
impl Grant {
    fn active(&self, now: u64, base: u32) -> bool {
        self.expires > now
            && self.expires <= now + 86400
            && self.hard_gib > base
            && match (&self.id, &self.root) {
                (Some(id), None) => !id.is_empty(),
                (None, Some(root)) => root.is_absolute() && root.parent().is_some(),
                _ => false,
            }
    }
    fn matches(&self, id: &str, cwd: Option<&Path>) -> bool {
        self.id.as_deref() == Some(id)
            || self
                .root
                .as_ref()
                .is_some_and(|root| cwd.is_some_and(|p| p.starts_with(root)))
    }
}
fn grants(dir: &Path, now: u64, base: u32) -> Vec<Grant> {
    fs::read(dir.join("temporary.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<Grant>>(&b).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.active(now, base))
        .collect()
}

// A shared checkout is an admission boundary, never a signal target.
fn test_groups<'a>(
    workers: impl Iterator<Item = (&'a Row, &'a Path)>,
    warn: u64,
) -> impl Iterator<Item = (Row, &'a Path)> {
    let mut groups = HashMap::new();
    for (r, cwd) in workers {
        if r.own && r.name == "bun test" {
            let (count, kib) = groups.entry(cwd).or_insert((0usize, 0u64));
            *count += 1;
            *kib = kib.saturating_add(r.kib);
        }
    }
    groups.into_iter().filter_map(move |(cwd, (count, kib))| {
        if count < 2 || kib < warn {
            return None;
        }
        Some((
            Row {
                id: "bun-test-group".into(),
                name: format!("bun test ×{count}"),
                own: true,
                kib,
                project: "unknown",
                ppid: 0,
                tree: String::new(),
                after3: None,
                after8: None,
            },
            cwd,
        ))
    })
}

pub(super) fn run(
    dir: &Path,
    settings: &Settings,
    policy: &Policy,
    sys: &System,
    protected: &HashSet<u32>,
    rows: &mut HashMap<u32, Row>,
    state: &mut super::status::Status,
) -> io::Result<()> {
    let extra = grants(dir, state.time, policy.hard_gib);
    for e in &policy.exceptions {
        let labels = e
            .roots
            .iter()
            .filter_map(|p| p.file_name()?.to_str())
            .collect::<Vec<_>>()
            .join(", ");
        state.exceptions.push(format!(
            "{} · {} · {} GiB",
            e.names.join("/"),
            labels,
            e.hard_gib
        ));
    }
    for g in &extra {
        let target =
            g.id.clone()
                .or_else(|| Some(g.root.as_ref()?.file_name()?.to_str()?.to_owned()))
                .unwrap_or_default();
        state.exceptions.push(format!(
            "{} · {} GiB · {} min",
            target,
            g.hard_gib,
            (g.expires - state.time).div_ceil(60)
        ));
    }
    let warn = u64::from(policy.warn_gib) * GIB;
    let workers = rows.iter().filter_map(|(&pid, r)| {
        let cwd = sys.process(Pid::from_u32(pid))?.cwd()?;
        Some((r, cwd))
    });
    let mut groups = test_groups(workers, warn).peekable();
    if groups.peek().is_none() && !rows.values().any(|r| r.kib >= warn && r.own) {
        return Ok(());
    }
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(dir.join("guard.log"))?;
    for (group, cwd) in groups {
        state.fast = true;
        state.pressure_hold = true;
        let task = super::status::task(cwd).unwrap_or_default();
        state.event("warning", &group, &task);
        event(&mut log, "group-warning", &group, warn)?;
    }
    let tasks = super::status::tasks(rows, sys, warn);
    let mut pending = Vec::new();
    for (&pid, r) in rows.iter() {
        if !r.own || r.kib < warn {
            continue;
        }
        let task = tasks.get(&pid).map(String::as_str).unwrap_or("");
        state.event("warning", r, task);
        event(&mut log, "warning", r, warn)?;
        if !eligible(pid, r, protected) {
            continue;
        }
        let cwd = sys.process(Pid::from_u32(pid)).and_then(|p| p.cwd());
        let hard = extra
            .iter()
            .filter(|g| g.matches(&r.id, cwd))
            .map(|g| u64::from(g.hard_gib) * GIB)
            .fold(policy.hard(&r.name, cwd), u64::max);
        if hard > u64::from(policy.hard_gib) * GIB {
            event(
                &mut log,
                if cwd.is_some() {
                    "exception"
                } else {
                    "unknown-cwd"
                },
                r,
                hard,
            )?;
        }
        if r.kib > hard {
            let mut chain = Vec::new();
            let mut parent = pid;
            for _ in 0..24 {
                let Some(a) = rows.get(&parent) else { break };
                chain.push((&a.id, &a.name, a.kib));
                parent = a.ppid;
            }
            let tree: Vec<_> = rows
                .values()
                .filter(|p| p.tree == r.tree)
                .map(|p| (&p.id, &p.name, p.ppid, p.kib))
                .collect();
            let previous = state.previous.get(&r.id);
            let growth = previous.and_then(|old| {
                r.kib
                    .saturating_sub(*old)
                    .checked_div(state.interval_seconds)
            });
            writeln!(
                log,
                "{}",
                serde_json::json!({"action":"diagnostic","time":state.time,"task":task,"project":r.project,"id":r.id,"kib":r.kib,"previous_kib":previous,"growth_kib_per_second":growth,"ancestors":chain,"tree":tree})
            )?;
            pending.push((pid, hard))
        }
    }
    state.save(dir)?;
    enforce(
        rows,
        pending,
        &mut log,
        || {
            fs::read(dir.join("observe.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<Settings>(&b).ok())
                .as_ref()
                == Some(settings)
                && grants(dir, super::super::unix_time_ms() / 1000, policy.hard_gib) == extra
        },
        std::thread::sleep,
        read,
        |pid, original, hard, sig| {
            let sent = send(pid, original, hard, sig)?;
            if sent {
                state.event(
                    if sig == libc::SIGTERM { "TERM" } else { "KILL" },
                    original,
                    tasks.get(&pid).map(String::as_str).unwrap_or(""),
                );
            }
            Ok(sent)
        },
    )
}
fn enforce(
    rows: &mut HashMap<u32, Row>,
    mut pending: Vec<(u32, u64)>,
    log: &mut fs::File,
    enabled: impl Fn() -> bool,
    mut wait: impl FnMut(Duration),
    mut sample: impl FnMut(u32) -> Option<Row>,
    mut signal: impl FnMut(u32, &Row, u64, i32) -> io::Result<bool>,
) -> io::Result<()> {
    for (seconds, sig, action) in [(3, libc::SIGTERM, "TERM"), (5, libc::SIGKILL, "KILL")] {
        if pending.is_empty() {
            break;
        }
        wait(Duration::from_secs(seconds));
        let mut next = Vec::new();
        for (pid, hard) in pending {
            let r = rows.get_mut(&pid).unwrap();
            let Some(now) = sample(pid).filter(|n| n.id == r.id) else {
                event(log, "gone-or-changed", r, hard)?;
                continue;
            };
            if seconds == 3 {
                r.after3 = Some(now.kib)
            } else {
                r.after8 = Some(now.kib)
            }
            if !matches_target(r, &now, hard) {
                event(log, "recovered-or-changed", &now, hard)?;
                continue;
            }
            if !enabled() {
                event(log, "policy-changed", &now, hard)?;
                return Ok(());
            }
            event(
                log,
                if seconds == 3 {
                    "request-TERM"
                } else {
                    "request-KILL"
                },
                &now,
                hard,
            )?;
            match signal(pid, r, hard, sig) {
                Ok(true) => {
                    event(log, action, &now, hard)?;
                    next.push((pid, hard))
                }
                Ok(false) => event(log, "skipped", &now, hard)?,
                Err(err) => {
                    event(log, "signal-failed", &now, hard)?;
                    eprintln!("memory guard: {err}")
                }
            }
        }
        pending = next;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(pid: u32, birth: u64, kib: u64) -> Row {
        super::super::row(pid, 1, birth, kib, "Python".into(), unsafe {
            libc::getuid()
        })
        .unwrap()
    }
    fn log() -> fs::File {
        let path = std::env::temp_dir().join(format!(
            "guard-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        fs::remove_file(path).unwrap();
        f
    }
    #[test]
    fn temporary_grants_expire_and_do_not_follow_pid_reuse() {
        let g = Grant {
            id: Some("42-23".into()),
            root: None,
            expires: 1000,
            hard_gib: 32,
        };
        assert!(g.active(999, 28) && !g.active(1000, 28));
        assert!(g.matches("42-23", None) && !g.matches("42-24", None));
        let p = Grant {
            id: None,
            root: Some("/dev/rawrust".into()),
            ..g
        };
        assert!(p.matches("", Some(Path::new("/dev/rawrust/sub"))));
        assert!(!p.matches("", Some(Path::new("/dev/rawrust2"))));
    }
    #[test]
    fn exact_names_and_component_roots_only_raise_limits() {
        let mut p:Policy=serde_json::from_str(r#"{"enabled":true,"warn_gib":20,"hard_gib":28,"exceptions":[{"names":["Python"],"roots":["/dev/rawrust"],"hard_gib":32}]}"#).unwrap();
        assert!(p.valid());
        assert_eq!(
            p.hard("Python", Some(Path::new("/dev/rawrust/tests"))),
            32 * GIB
        );
        assert_eq!(
            p.hard("Python", Some(Path::new("/dev/rawrust-other"))),
            28 * GIB
        );
        assert_eq!(p.hard("bun", Some(Path::new("/dev/rawrust"))), 28 * GIB);
        assert_eq!(p.hard("Python", None), 32 * GIB);
        p.exceptions[0].hard_gib = 27;
        assert!(!p.valid());
        p.exceptions.clear();
        p.enabled = false;
        assert!(!p.valid());
        let mut r = row(42, 1, 100);
        assert!(!eligible(42, &r, &HashSet::from([42])));
        r.own = false;
        assert!(!eligible(42, &r, &HashSet::new()));
    }
    #[test]
    fn only_escalate_after_successful_term_same_identity_and_still_high() {
        let mut rows: HashMap<_, _> = (10..=15).map(|p| (p, row(p, 1, 101))).collect();
        let pending = (10..=15).map(|p| (p, 100)).collect();
        let mut calls = Vec::new();
        let mut waits = Vec::new();
        let mut seen = false;
        enforce(
            &mut rows,
            pending,
            &mut log(),
            || true,
            |s| waits.push(s.as_secs()),
            |pid| match pid {
                10 => None,
                11 => Some(row(pid, 2, 101)),
                12 => Some(row(pid, 1, 100)),
                13 => {
                    let kb = if seen { 99 } else { 101 };
                    seen = true;
                    Some(row(pid, 1, kb))
                }
                _ => Some(row(pid, 1, 101)),
            },
            |pid, _, _, sig| {
                calls.push((pid, sig));
                Ok(pid != 14)
            },
        )
        .unwrap();
        assert_eq!(waits, [3, 5]);
        assert_eq!(
            calls,
            [
                (13, libc::SIGTERM),
                (14, libc::SIGTERM),
                (15, libc::SIGTERM),
                (15, libc::SIGKILL)
            ]
        );
        enforce(
            &mut rows,
            vec![(15, 100)],
            &mut log(),
            || false,
            |_| {},
            |pid| Some(row(pid, 1, 101)),
            |_, _, _, _| panic!(),
        )
        .unwrap();
    }
    #[test]
    fn aggregate_admission_requires_multiple_owned_tests_in_one_checkout() {
        let mut a = row(10, 1, 2 * GIB);
        a.name = "bun test".into();
        let mut b = row(11, 1, GIB);
        b.name = "bun test".into();
        let cwd = Path::new("/test");
        let groups = |r| test_groups([(&a, cwd), (&b, r)].into_iter(), 3 * GIB).count();
        assert_eq!(groups(cwd), 1);
        assert_eq!(groups(Path::new("/other")), 0);
        b.own = false;
        assert_eq!(
            test_groups([(&a, cwd), (&b, cwd)].into_iter(), 3 * GIB).count(),
            0
        );
    }
    #[test]
    #[ignore = "integration test with real signals and grace periods"]
    fn real_signals_only_to_our_disposable_child() {
        use std::{
            io::{BufRead, BufReader},
            os::unix::process::ExitStatusExt,
            process::{Command, Stdio},
        };
        for ignore in [false, true] {
            let cmd = if ignore {
                "trap '' TERM; echo ready; exec /bin/sleep 15"
            } else {
                "echo ready; exec /bin/sleep 15"
            };
            let mut child = Command::new("/bin/sh")
                .args(["-c", cmd])
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let pid = child.id();
            let mut line = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut line)
                .unwrap();
            assert_eq!(line.trim(), "ready");
            let r = (0..100)
                .find_map(|_| {
                    let r = read(pid)?;
                    if r.name == "sleep" && r.kib > 0 {
                        Some(r)
                    } else {
                        std::thread::sleep(Duration::from_millis(5));
                        None
                    }
                })
                .unwrap();
            assert!(!send(pid, &row(pid, 1, 1), 0, libc::SIGTERM).unwrap());
            let mut rows = HashMap::from([(pid, r)]);
            enforce(
                &mut rows,
                vec![(pid, 0)],
                &mut log(),
                || true,
                |delay| {
                    if !ignore && delay == Duration::from_secs(5) {
                        // Reap the child before testing that escalation skips an exited PID.
                        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGTERM));
                    }
                },
                read,
                send,
            )
            .unwrap();
            assert_eq!(
                child.wait().unwrap().signal(),
                Some(if ignore { libc::SIGKILL } else { libc::SIGTERM })
            );
        }
    }
}

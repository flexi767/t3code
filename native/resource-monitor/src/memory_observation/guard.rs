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
    warn_gib: u32,
    hard_gib: u32,
    exceptions: Vec<Exception>,
}
#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Exception {
    names: Vec<String>,
    roots: Vec<PathBuf>,
    hard_gib: u32,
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

pub(super) fn run(
    dir: &Path,
    settings: &Settings,
    policy: &Policy,
    sys: &System,
    protected: &HashSet<u32>,
    rows: &mut HashMap<u32, Row>,
) -> io::Result<()> {
    let warn = u64::from(policy.warn_gib) * GIB;
    if !rows.values().any(|r| r.kib >= warn && r.own) {
        return Ok(());
    }
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(dir.join("guard.log"))?;
    let mut pending = Vec::new();
    for (&pid, r) in rows.iter() {
        if !r.own || r.kib < warn {
            continue;
        }
        event(&mut log, "warning", r, warn)?;
        if !eligible(pid, r, protected) {
            continue;
        }
        let cwd = sys.process(Pid::from_u32(pid)).and_then(|p| p.cwd());
        let hard = policy.hard(&r.name, cwd);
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
            pending.push((pid, hard))
        }
    }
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
        },
        std::thread::sleep,
        read,
        send,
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
                |_| std::thread::sleep(Duration::from_millis(100)),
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

//! Small private handoff to T3 host stats and admission, independent of the history size.
use super::{GIB, Row};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};
use sysinfo::{Pid, System};

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    #[serde(default)]
    pub resources: super::resources::Resources,
    pub time: u64,
    pub monitor_pid: u32,
    pub interval_seconds: u64,
    pub enforcing: bool,
    pub warn_gib: u32,
    pub hard_gib: u32,
    pub exceptions: Vec<String>,
    pub fast: bool,
    pub pressure_hold: bool,
    pub events: Vec<Event>,
    pub peaks: Vec<Peak>,
    pub cooldowns: HashMap<String, u64>,
    pub previous: HashMap<String, u64>,
    pub strikes: HashMap<String, (String, u64)>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Event {
    identity: String,
    time: u64,
    action: String,
    name: String,
    kib: u64,
    task: String,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Peak {
    hour: u64,
    name: String,
    kib: u64,
}

pub(super) fn task(cwd: &Path) -> Option<String> {
    // T3 worktrees are <project>/agent-issue-<number>-<unique suffix>.
    for dir in cwd.ancestors() {
        let Some(tail) = dir
            .file_name()
            .and_then(|x| x.to_str())
            .and_then(|s| s.strip_prefix("agent-issue-"))
        else {
            continue;
        };
        let prefix = if tail.starts_with("sf-") { "sf-" } else { "" };
        let number = tail
            .strip_prefix(prefix)?
            .split('-')
            .next()?
            .parse::<u64>()
            .ok()?;
        let project = dir.parent()?.file_name()?.to_str()?;
        return Some(format!("{project}/agent/issue-{prefix}{number}"));
    }
    None
}

pub(super) fn tasks(rows: &HashMap<u32, Row>, sys: &System, warn: u64) -> HashMap<u32, String> {
    let mut result = HashMap::new();
    for (&pid, r) in rows {
        if !r.own || r.kib < warn {
            continue;
        }
        let mut current = pid;
        for _ in 0..32 {
            if let Some(key) = sys
                .process(Pid::from_u32(current))
                .and_then(|p| p.cwd())
                .and_then(task)
            {
                result.insert(pid, key);
                break;
            }
            let Some(parent) = rows.get(&current) else {
                break;
            };
            current = parent.ppid;
        }
    }
    result
}

impl Status {
    pub fn load(dir: &Path) -> Self {
        fs::read(dir.join("guard-status.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }
    pub fn save(&self, dir: &Path) -> io::Result<()> {
        let tmp = dir.join(format!(".guard-status-{}", std::process::id()));
        let mut f = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        f.write_all(&serde_json::to_vec(self)?)?;
        fs::rename(tmp, dir.join("guard-status.json"))
    }
    pub fn sample(
        &mut self,
        now: u64,
        available: Option<u64>,
        total: u64,
        critical: bool,
        rows: &HashMap<u32, Row>,
    ) {
        let age = now.saturating_sub(self.time);
        self.pressure_hold = critical
            || available.is_some_and(|free| {
                total > 0
                    && free
                        < total
                            / if self.pressure_hold && age < 60 {
                                8
                            } else {
                                12
                            }
            });
        self.fast = self.pressure_hold
            || rows.values().any(|r| {
                r.own
                    && (r.kib >= u64::from(self.warn_gib) * GIB
                        || (age > 0
                            && age <= 35
                            && self
                                .previous
                                .get(&r.id)
                                .is_some_and(|old| r.kib.saturating_sub(*old) >= age * 128 * 1024)))
            });
        self.interval_seconds = age;
        self.time = now;
        self.monitor_pid = std::process::id();
        self.cooldowns.retain(|_, until| *until > now);
        self.strikes
            .retain(|_, (_, t)| now.saturating_sub(*t) < 900);
        self.peaks.retain(|p| p.hour + 24 > now / 3600);
        self.events.retain(|e| now.saturating_sub(e.time) < 86400);
    }
    pub fn finish(&mut self, rows: &HashMap<u32, Row>) {
        self.previous.clear();
        let hour = self.time / 3600;
        for r in rows.values().filter(|r| r.own) {
            self.previous.insert(r.id.clone(), r.kib);
            let kib = r.kib.max(r.after3.unwrap_or(0)).max(r.after8.unwrap_or(0));
            if let Some(p) = self.peaks.last_mut().filter(|p| p.hour == hour) {
                if kib > p.kib {
                    p.kib = kib;
                    p.name = r.name.clone()
                }
            } else {
                self.peaks.push(Peak {
                    hour,
                    kib,
                    name: r.name.clone(),
                })
            }
        }
    }
    pub fn event(&mut self, action: &str, r: &Row, task: &str) {
        if action == "TERM" && !task.is_empty() {
            if self
                .strikes
                .get(task)
                .is_some_and(|(id, t)| id != &r.id && self.time.saturating_sub(*t) < 900)
            {
                self.cooldowns.insert(task.into(), self.time + 1800);
            }
            self.strikes.insert(task.into(), (r.id.clone(), self.time));
        }
        if action == "warning"
            && self.events.iter().rev().any(|e| {
                e.action == action
                    && e.task == task
                    && e.name == r.name
                    && self.time.saturating_sub(e.time) < 300
            })
        {
            return;
        }
        self.events.push(Event {
            identity: r.id.clone(),
            time: self.time,
            action: action.into(),
            name: r.name.clone(),
            kib: r.kib,
            task: task.into(),
        });
        if self.events.len() > 20 {
            self.events.remove(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn growth_pressure_and_issue_cooldown_are_bounded() {
        let task = task(Path::new("/x/worktrees/factory/agent-issue-sf-42-a1/tests")).unwrap();
        assert_eq!(task, "factory/agent/issue-sf-42");
        let mut s = Status {
            warn_gib: 20,
            ..Status::default()
        };
        let mut rows = HashMap::from([(
            22,
            super::super::row(22, 2, 1, GIB, "bun".into(), unsafe { libc::getuid() }).unwrap(),
        )]);
        s.sample(100, Some(7), 100, false, &rows);
        assert!(s.pressure_hold);
        s.finish(&rows);
        s.sample(101, Some(10), 100, false, &rows);
        assert!(s.pressure_hold);
        rows.get_mut(&22).unwrap().kib += 3 * GIB;
        s.sample(116, Some(20), 100, false, &rows);
        assert!(s.fast && !s.pressure_hold);
        s.event("TERM", &rows[&22], &task);
        s.event("TERM", &rows[&22], &task);
        assert!(s.cooldowns.is_empty());
        rows.get_mut(&22).unwrap().id = "23-2".into();
        s.event("TERM", &rows[&22], &task);
        assert_eq!(s.cooldowns[&task], 1916);
        s.sample(1916, Some(20), 100, false, &rows);
        assert!(s.cooldowns.is_empty() && !s.fast);
    }
}

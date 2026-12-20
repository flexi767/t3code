//! Small bounded summaries. None of these estimates authorize a signal.
use super::{GIB, Row};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
};
const DAY: u64 = 86400;
#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Resources {
    pub(super) host: String,
    independent: bool,
    enforce_budgets: bool,
    total: u64,
    available: Option<u64>,
    cpu: Option<u64>,
    free: Option<u64>,
    hourly: Vec<Bucket>,
    daily: Vec<Bucket>,
    projects: BTreeMap<String, Project>,
    incidents: Vec<Incident>,
    disk_hours: Option<u64>,
    disk_risk: bool,
    last_trim: u64,
    trimmed: u64,
    worker_mib: u64,
    workers: u64,
    growth: HashMap<String, Trend>,
    samples: BTreeMap<String, Vec<(String, u64, u64)>>,
}
#[derive(Default, Serialize, Deserialize)]
struct Bucket {
    at: u64,
    cpu: Option<u64>,
    ram: u64,
    swap: u64,
    free: Option<u64>,
}
#[derive(Default, Serialize, Deserialize)]
struct Project {
    used: u64,
    budget: u64,
    estimate: u64,
    count: usize,
    slots: u64,
}
#[derive(Serialize, Deserialize)]
struct Incident {
    time: u64,
    kind: String,
    detail: String,
}
#[derive(Serialize, Deserialize)]
struct Trend {
    start: u64,
    base: u64,
    time: u64,
    last: u64,
    steps: u32,
}
pub(super) struct Reading<'a> {
    pub now: u64,
    pub gap: u64,
    pub cpu: Option<u64>,
    pub available: Option<u64>,
    pub total: u64,
    pub swap: u64,
    pub pressure: bool,
    pub dir: &'a Path,
    pub rows: &'a HashMap<u32, Row>,
}
fn bucket(data: &mut Vec<Bucket>, width: u64, count: u64, r: &Reading, free: Option<u64>) {
    let at = r.now / width * width;
    data.retain(|p| p.at <= at && at - p.at < width * count);
    if data.last().is_none_or(|p| p.at != at) {
        data.push(Bucket {
            at,
            ..Bucket::default()
        })
    }
    let b = data.last_mut().unwrap();
    b.cpu = b.cpu.max(r.cpu);
    b.ram = b
        .ram
        .max(r.total.saturating_sub(r.available.unwrap_or(r.total)));
    b.swap = b.swap.max(r.swap);
    if free.is_some() {
        b.free = free
    }
}
fn hours_left(history: &[Bucket], now: u64, free: u64) -> Option<u64> {
    let baseline = history
        .iter()
        .find(|p| p.free.is_some() && now.saturating_sub(p.at) >= 4 * 3600)?;
    let used = baseline.free?.checked_sub(free)?;
    if used < GIB
        || history
            .iter()
            .zip(history.iter().skip(1))
            .filter(|(a, b)| matches!((a.free,b.free),(Some(x),Some(y)) if x>y))
            .count()
            < 3
    {
        return None;
    }
    free.saturating_mul(now - baseline.at)
        .checked_div(used)
        .map(|s| s / 3600)
}
fn p90(mut v: Vec<u64>, default: u64) -> u64 {
    if v.len() < 5 {
        return default;
    }
    v.sort_unstable();
    v[(v.len() * 9).div_ceil(10) - 1].max(1)
}
fn worker_size(home: &Path) -> u64 {
    let samples = fs::read(home.join(".cache/caria/worker-rss.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok());
    let metric = if cfg!(target_os = "linux") {
        "smaps_rollup"
    } else {
        "phys_footprint"
    };
    p90(
        samples
            .filter(|v| v["metric"] == metric)
            .and_then(|v| {
                Some(
                    v["samples"]
                        .as_array()?
                        .iter()
                        .rev()
                        .take(30)
                        .filter_map(|x| x.as_u64().filter(|n| *n > 0))
                        .collect(),
                )
            })
            .unwrap_or_default(),
        930,
    )
}
impl Resources {
    fn incident(&mut self, time: u64, kind: &str, detail: String) {
        if self
            .incidents
            .iter()
            .any(|e| e.kind == kind && e.detail == detail && time.saturating_sub(e.time) < 3600)
        {
            return;
        }
        self.incidents.push(Incident {
            time,
            kind: kind.into(),
            detail,
        });
        if self.incidents.len() > 16 {
            self.incidents.remove(0);
        }
    }
    pub fn update(&mut self, r: Reading) {
        let now = r.now;
        self.independent = r.cpu.is_some();
        self.enforce_budgets =
            fs::read(r.dir.join("admission-mode")).is_ok_and(|s| s == b"enforce\n");
        self.cpu = r.cpu;
        self.total = r.total;
        self.available = r.available;
        if r.gap > 45 && r.gap < now {
            self.incident(now, "gap", format!("{} s", r.gap))
        }
        let home = r.dir.ancestors().nth(3).unwrap_or(r.dir);
        self.free = r
            .dir
            .to_str()
            .and_then(crate::disk_space::read)
            .map(|d| d.free / 1024);
        bucket(&mut self.hourly, 3600, 24, &r, self.free);
        bucket(&mut self.daily, DAY, 30, &r, self.free);
        self.disk_hours = self
            .free
            .and_then(|free| hours_left(&self.hourly, now, free));
        let risk =
            self.free.is_some_and(|f| f < 20 * GIB) || self.disk_hours.is_some_and(|h| h < 24);
        if risk && !self.disk_risk {
            self.incident(
                now,
                "disk",
                format!("{} GiB", self.free.unwrap_or_default() / GIB),
            )
        }
        self.disk_risk = risk;
        if risk
            && self.independent
            && now.saturating_sub(self.last_trim) >= 21600
            && r.dir == home.join(".local/state/memory-observe")
        {
            self.last_trim = now;
            self.trimmed = trim_graph(home, now);
            if self.trimmed > 0 {
                self.incident(now, "cache", format!("{} MiB", self.trimmed / 1024))
            }
        }
        let mut groups = BTreeMap::new();
        let mut trees = HashMap::new();
        for row in r.rows.values().filter(|p| p.own) {
            if row.project != "unknown" {
                *groups.entry(row.project).or_insert(0u64) += row.kib;
                *trees.entry((row.project, &row.tree)).or_insert(0u64) += row.kib;
            }
            if row.kib < GIB / 2 {
                continue;
            }
            let t = self.growth.entry(row.id.clone()).or_insert(Trend {
                start: now,
                base: row.kib,
                time: now,
                last: row.kib,
                steps: 0,
            });
            if now.saturating_sub(t.time) > 45
                || row.kib < t.last
                || now.saturating_sub(t.start) > 900
            {
                *t = Trend {
                    start: now,
                    base: row.kib,
                    time: now,
                    last: row.kib,
                    steps: 0,
                };
            }
            if row.kib > t.last {
                t.steps += 1
            }
            t.last = row.kib;
            t.time = now;
            if t.steps >= 8
                && now.saturating_sub(t.start) >= 120
                && row.kib.saturating_sub(t.base) >= GIB
            {
                self.incident(now, "growth", format!("{} · {}", row.name, row.id));
            }
        }
        self.growth.retain(|_, t| t.time == now);
        for values in self.samples.values_mut() {
            values.retain(|(_, _, t)| now.saturating_sub(*t) < 7 * DAY)
        }
        for ((project, id), size) in trees {
            if size < GIB / 4 {
                continue;
            }
            let values = self.samples.entry(project.into()).or_default();
            if let Some(v) = values.iter_mut().find(|v| v.0 == *id) {
                v.1 = v.1.max(size);
                v.2 = now
            } else {
                values.push((id.clone(), size, now));
            }
        }
        for values in self.samples.values_mut() {
            values.sort_by_key(|v| std::cmp::Reverse((v.2, v.1)));
            values.truncate(30);
        }
        let headroom = if r.pressure || risk {
            0
        } else {
            r.available.unwrap_or_default().saturating_sub(r.total / 8)
        };
        self.worker_mib = worker_size(home);
        self.workers = (headroom / 1024 / self.worker_mib)
            .min(std::thread::available_parallelism().map_or(1, |n| n.get() as u64));
        self.projects.clear();
        for project in ["rawrust", "caria", "factory"]
            .into_iter()
            .chain(groups.keys().copied())
        {
            let used = groups.get(project).copied().unwrap_or_default();
            let samples = self
                .samples
                .get(project)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let estimate = p90(
                samples.iter().map(|v| v.1).collect(),
                if project == "rawrust" {
                    8 * GIB
                } else {
                    2 * GIB
                },
            )
            .max(GIB / 2);
            let budget = if project == "rawrust" {
                r.total * 3 / 4
            } else {
                r.total / 2
            };
            let slots = headroom.min(budget.saturating_sub(used)) / estimate;
            self.projects.insert(
                project.into(),
                Project {
                    used,
                    budget,
                    estimate,
                    count: samples.len(),
                    slots,
                },
            );
        }
    }
}

// Only regenerable Caria graph snapshots, never databases, worktrees, seeds,
// user files or active builds. Bound each pass to 4096 directory entries.
fn trim_graph(home: &Path, now: u64) -> u64 {
    use std::os::unix::fs::MetadataExt;
    let base = home.join(".cache/caria/test-graph");
    if base.canonicalize().ok().as_ref() != Some(&base) {
        return 0;
    }
    let mut removed = 0;
    let mut dirs = vec![base.clone()];
    for entry in fs::read_dir(&base)
        .into_iter()
        .flatten()
        .flatten()
        .take(1024)
    {
        if entry.file_name().to_string_lossy().starts_with("keyer-")
            && entry.file_type().is_ok_and(|t| t.is_dir())
        {
            dirs.push(entry.path());
        }
    }
    for file in dirs
        .into_iter()
        .filter(|d| d.canonicalize().ok().as_ref() == Some(d))
        .filter_map(|d| fs::read_dir(d).ok())
        .flatten()
        .flatten()
        .take(4096)
    {
        let name = file.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((version, hash)) = name
            .strip_prefix('v')
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.split_once('-'))
        else {
            continue;
        };
        if version.is_empty()
            || !version.bytes().all(|c| c.is_ascii_digit())
            || hash.len() != 40
            || !hash.bytes().all(|c| c.is_ascii_hexdigit())
        {
            continue;
        }
        let Ok(m) = fs::symlink_metadata(file.path()) else {
            continue;
        };
        if m.is_file()
            && m.uid() == unsafe { libc::getuid() }
            && m.nlink() == 1
            && now.saturating_sub(m.mtime() as u64) > 7 * DAY
            && fs::remove_file(file.path()).is_ok()
        {
            removed += m.len() / 1024;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projection_needs_sustained_decline() {
        let mut v = vec![];
        for h in 0..5 {
            v.push(Bucket {
                at: h * 3600,
                free: Some((25 - h) * GIB),
                ..Bucket::default()
            })
        }
        assert_eq!(hours_left(&v, 14400, 21 * GIB), Some(21));
        assert_eq!(hours_left(&v, 14400, 26 * GIB), None);
        assert_eq!(hours_left(&v[..2], 14400, 21 * GIB), None);
        assert_eq!(p90(vec![9, 8, 7, 6], 12), 12);
        assert_eq!(p90((1..=10).collect(), 12), 9);
    }
}

#[cfg(test)]
mod resource_cases {
    use super::*;
    #[test]
    fn growth_needs_one_identity_and_a_continuous_window() {
        let mut stats = Resources::default();
        let mut rows = HashMap::new();
        let dir = Path::new("/non-existent-t3-fixture");
        for i in 0..=9 {
            let id = if i == 9 { "321-2" } else { "321-1" };
            rows.insert(
                321,
                Row {
                    id: id.into(),
                    ppid: 1,
                    name: "bun".into(),
                    project: "caria",
                    kib: GIB + i * GIB / 8,
                    tree: id.into(),
                    own: true,
                    after3: None,
                    after8: None,
                },
            );
            stats.update(Reading {
                now: 100000 + i * 15,
                gap: 15,
                cpu: None,
                available: Some(12 * GIB),
                total: 16 * GIB,
                swap: 0,
                pressure: i == 9,
                dir,
                rows: &rows,
            });
            if i < 8 {
                assert!(stats.incidents.is_empty());
            }
            if i == 8 {
                assert_eq!(stats.projects["caria"].slots, 3);
            }
        }
        assert_eq!(stats.projects["caria"].slots, 0);
        assert_eq!(stats.incidents.len(), 1);
        assert_eq!(stats.incidents[0].kind, "growth");
        assert_eq!(stats.growth.len(), 1);
        assert_eq!(stats.projects["caria"].count, 2);
    }
    #[test]
    fn trim_only_old_complete_owned_snapshots() {
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("guard-fixture-{}", std::process::id()));
        fs::create_dir(&home).unwrap();
        let dir = home.join(".cache/caria/test-graph/keyer-01");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("v12-{}.json", "a".repeat(40)));
        fs::write(&file, [0; 2048]).unwrap();
        let protected = dir.join("important.json");
        fs::write(&protected, [0; 1024]).unwrap();
        let link = dir.join(format!("v12-{}.json", "b".repeat(40)));
        std::os::unix::fs::symlink(&protected, &link).unwrap();
        let now = crate::unix_time_ms() / 1000;
        assert_eq!(trim_graph(&home, now), 0);
        assert_eq!(trim_graph(&home, now + 8 * DAY), 2);
        assert!(link.is_symlink() && protected.exists() && !file.exists());
        fs::remove_dir_all(home).unwrap();
    }
}

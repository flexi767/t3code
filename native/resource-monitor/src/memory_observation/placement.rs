//! Dispatch reads a compact projection of the existing guard state. Never export process IDs,
//! commands or thread titles. Factory retains its own eligibility, reservations and drains.
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, io, path::Path, process::Command};
const HOSTS: [&str; 6] = ["m3", "m5", "r", "r2", "s", "k"];

fn read(p: &Path) -> io::Result<Value> {
    Ok(serde_json::from_slice(&fs::read(p)?)?)
}
fn now() -> u64 {
    crate::unix_time_ms() / 1000
}
fn fresh(t: u64, age: u64) -> bool {
    now().checked_sub(t).is_some_and(|d| d <= age)
}

fn capacity(home: &Path) -> io::Result<Value> {
    let s = read(&home.join(".local/state/memory-observe/guard-status.json"))?;
    let r = &s["resources"];
    let host = read(&home.join(".t3/userdata/host-status-v1.json"))?;
    let threads = host["shell"]["threads"]
        .as_array()
        .ok_or(io::ErrorKind::InvalidData)?;
    let running = threads
        .iter()
        .filter(|t| {
            matches!(
                t["status"].as_str(),
                Some("running" | "preparing" | "starting" | "queued" | "waiting")
            )
        })
        .count();
    if !fresh(host["reportedAt"].as_u64().unwrap_or_default() / 1000, 180)
        || s["enforcing"] != true
        || r["independent"] != true
        || !fresh(s["time"].as_u64().unwrap_or_default(), 45)
    {
        return Err(io::Error::other("stale capacity"));
    }
    Ok(
        json!({"time":s["time"],"pressure":s["pressureHold"],"disk":r["diskRisk"],"projects":r["projects"],
    "running":running,"workers":r["workers"],"weight":r["workerMib"],"cpu":r["cpu"]}),
    )
}
fn remote(name: &str) -> Option<Value> {
    let output = Command::new("ssh")
        .args([
            "-oBatchMode=yes",
            "-oConnectTimeout=3",
            "-oServerAliveInterval=3",
            "-oServerAliveCountMax=1",
            name,
            "~/.local/lib/t3-fleet-guard/t3-resource-monitor --capacity",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}
fn decide(host: &str, cap: &Value, settings: &Value) -> Option<Value> {
    let s = &settings["settings"];
    let max = s["maxRuns"][host].as_u64()?;
    if s["drain"][host] != false || max == 0 {
        return None;
    }
    let running = cap["running"].as_u64()?;
    let workers = cap["workers"]
        .as_u64()?
        .min(s["workerTokens"][host].as_u64()?);
    let minimum = s["verifyMinTokens"][host].as_u64().unwrap_or(1);
    let weight = cap["weight"].as_u64()?.max(1);
    let base = s["testMemoryMb"][host].as_u64()?;
    let budget = workers
        .max(minimum)
        .saturating_mul(weight)
        .clamp(512, base.max(512));
    let blocked = cap["pressure"] == true || cap["disk"] == true;
    let mut scores = BTreeMap::new();
    for p in ["caria", "factory", "rawrust"] {
        if p == "rawrust" && !matches!(host, "m3" | "m5") {
            continue;
        }
        let slots = cap["projects"][p]["slots"].as_u64()?;
        let room = slots.min(max.saturating_sub(running));
        let cpu = cap["cpu"].as_u64()?.min(100);
        scores.insert(p, if blocked { 0 } else { room * (101 - cpu) });
    }
    let mut changes = BTreeMap::new();
    if budget < base && settings["expiries"]["testMemoryMb"][host].is_null() {
        changes.insert("testMemoryMb", budget);
    }
    let room = cap["projects"]["caria"]["slots"]
        .as_u64()?
        .max(cap["projects"]["factory"]["slots"].as_u64()?);
    let ceiling = if blocked {
        running
    } else {
        running.saturating_add(room)
    };
    if ceiling < max && settings["expiries"]["maxRuns"][host].is_null() {
        changes.insert("maxRuns", ceiling);
    }
    Some(
        json!({"cpu":cap["cpu"],"scores":scores,"changes":changes,"running":running,"workerCap":(budget/weight).max(1).min(s["workerTokens"][host].as_u64()?)}),
    )
}
pub(crate) fn run(mode: &str) -> io::Result<()> {
    let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
    if mode == "--capacity" {
        println!("{}", capacity(&home)?);
        return Ok(());
    }
    let dir = home.join(".local/state/memory-observe");
    if read(&dir.join("observe.json"))?["host"] != "r" {
        return Err(io::Error::other("only R plans dispatch"));
    }
    let dest = dir.join("placement.json");
    if mode == "--dispatch-plan"
        && read(&dest).is_ok_and(|v| fresh(v["time"].as_u64().unwrap_or_default(), 90))
    {
        return Ok(());
    }
    let cai = home.join(".local/bin/cai");
    let result = Command::new(&cai)
        .args(["settings", "--json", "--history", "0"])
        .output()?;
    if !result.status.success() {
        return Err(io::Error::other("settings unavailable"));
    }
    let settings: Value = serde_json::from_slice(&result.stdout)?;
    let mut candidates = BTreeMap::new();
    let mut unavailable = vec![];
    let mut changes = vec![];
    let live = mode == "--dispatch-plan"
        && fs::read(dir.join("placement-mode")).is_ok_and(|v| v == b"enforce\n");
    for h in HOSTS {
        if settings["settings"]["drain"][h] != false
            || settings["settings"]["maxRuns"][h]
                .as_u64()
                .unwrap_or_default()
                == 0
        {
            continue;
        }
        let cap = if h == "r" {
            capacity(&home).ok()
        } else {
            remote(h)
        };
        let Some(plan) = cap.as_ref().and_then(|v| decide(h, v, &settings)) else {
            unavailable.push(h);
            continue;
        };
        candidates.insert(h, plan);
    }
    // Reduce only hosts with CPU saturation when another eligible host has room
    // for both common workloads. Never absorb a RawRust-only placement.
    let spare = candidates.values().any(|v| {
        v["scores"]["caria"].as_u64().unwrap_or_default() > 50
            && v["scores"]["factory"].as_u64().unwrap_or_default() > 50
            && v["cpu"].as_u64().is_some_and(|cpu| cpu < 65)
    });
    if spare {
        for (&h, v) in &mut candidates {
            if !matches!(h, "m3" | "m5")
                && v["cpu"].as_u64().is_some_and(|cpu| cpu >= 90)
                && settings["expiries"]["maxRuns"][h].is_null()
                && v["running"].as_u64() < settings["settings"]["maxRuns"][h].as_u64()
            {
                v["changes"]["maxRuns"] = v["running"].clone();
                v["scores"]["factory"] = json!(0);
                v["scores"]["caria"] = json!(0);
            }
        }
    }
    let mut choices = BTreeMap::new();
    for p in ["caria", "factory", "rawrust"] {
        choices.insert(
            p,
            candidates
                .iter()
                .filter(|(_, v)| v["scores"][p].as_u64().is_some_and(|n| n > 0))
                .max_by_key(|(_, v)| v["scores"][p].as_u64())
                .map(|(h, _)| *h),
        );
    }
    // Never force assignment or change a drain. Temporary reductions automatically restore
    // the previous value. Let Factory redirect the next job using its normal restrictions.
    if live {
        for (&h, v) in &candidates {
            for key in ["maxRuns", "testMemoryMb"] {
                let Some(value) = v["changes"][key].as_u64() else {
                    continue;
                };
                let result = Command::new(&cai)
                    .args([
                        "set",
                        h,
                        key,
                        &value.to_string(),
                        "--reason",
                        "T3 guard capacity",
                        "--until",
                        "3m",
                    ])
                    .output()?;
                changes.push(
                    json!({"host":h,"setting":key,"value":value,"success":result.status.success()}),
                );
            }
        }
    }
    let plan = json!({"time":now(),"enforcing":live,"hosts":candidates,"preferred":choices,"unavailable":unavailable,"actions":changes});
    if mode == "--dispatch-plan" {
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        let tmp = dir.join(format!(".placement-{}", std::process::id()));
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&serde_json::to_vec(&plan)?)?;
        fs::rename(tmp, dest)?;
    }
    println!("{plan}");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn placement_preserves_manual_limits_and_drains() {
        let mut settings = json!({"settings":{"maxRuns":{"s":5},"drain":{"s":false},"workerTokens":{"s":16},"testMemoryMb":{"s":20000},"verifyMinTokens":{"s":4}}});
        let mut sample = json!({"running":2,"cpu":50,"workers":2,"weight":1000,"pressure":false,"disk":false,"projects":{"caria":{"slots":1},"factory":{"slots":1}}});
        let v = decide("s", &sample, &settings).unwrap();
        assert_eq!(v["changes"]["maxRuns"], 3);
        assert_eq!(v["changes"]["testMemoryMb"], 4000);
        assert!(v["scores"]["rawrust"].is_null());
        settings["expiries"] = json!({"testMemoryMb":{"s":"manual"}});
        sample["pressure"] = true.into();
        let v = decide("s", &sample, &settings).unwrap();
        assert!(v["changes"]["testMemoryMb"].is_null());
        assert_eq!(v["scores"]["caria"], 0);
        settings["settings"]["drain"]["s"] = true.into();
        assert!(decide("s", &sample, &settings).is_none());
    }
}

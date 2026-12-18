use serde::Serialize;
use std::io;

const MAX_COUNTERS: usize = 4_096;
type Counter = (u32, String, f64);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Sample {
    version: u8,
    sampled_at: u64,
    counters: Vec<Counter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kernel_ticks: Option<u64>,
}

impl Sample {
    pub(super) fn pids(&self) -> impl Iterator<Item = u32> + '_ {
        self.counters.iter().map(|row| row.0)
    }
}

fn cpu_micros(who: libc::c_int) -> Option<u64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    if unsafe { libc::getrusage(who, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    let usage = unsafe { usage.assume_init() };
    let micros = |time: libc::timeval| time.tv_sec as u64 * 1_000_000 + time.tv_usec as u64;
    Some(micros(usage.ru_utime) + micros(usage.ru_stime))
}

fn measure(
    collect: impl FnOnce() -> io::Result<(u64, Vec<Counter>, Option<u64>)>,
) -> Option<Sample> {
    #[cfg(target_os = "linux")]
    let cpu = || cpu_micros(libc::RUSAGE_THREAD);
    #[cfg(target_os = "macos")]
    let cpu = || Some(cpu_micros(libc::RUSAGE_SELF)? + cpu_micros(libc::RUSAGE_CHILDREN)?);
    let cpu_before = cpu();
    let (sampled_at, counters, kernel_ticks) = collect().ok()?;
    if counters.is_empty() || counters.len() > MAX_COUNTERS {
        return None;
    }
    let cpu_ms = cpu()
        .zip(cpu_before)
        .map(|(after, before)| after.saturating_sub(before) as f64 / 1000.0);
    Some(Sample {
        version: 1,
        sampled_at,
        counters,
        cpu_ms,
        kernel_ticks,
    })
}

#[cfg(target_os = "linux")]
pub(super) fn sample() -> Option<Sample> {
    use std::io::Read;

    measure(|| {
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        if hz <= 0 {
            return Err(io::Error::other("process clock tick rate is unavailable"));
        }
        let sampled_at = super::unix_time_ms();
        let mut clock = std::mem::MaybeUninit::<libc::timespec>::uninit();
        let kernel_ticks =
            (unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, clock.as_mut_ptr()) } == 0)
                .then(|| unsafe { clock.assume_init() })
                .map(|clock| {
                    ((clock.tv_sec as f64 + clock.tv_nsec as f64 / 1e9) * hz as f64).ceil() as u64
                });
        let mut counters = Vec::new();
        let mut stat = Vec::with_capacity(512);
        for entry in std::fs::read_dir("/proc")? {
            let entry = entry?;
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            stat.clear();
            if std::fs::File::open(entry.path().join("stat"))
                .and_then(|mut file| file.read_to_end(&mut stat))
                .is_err()
            {
                continue;
            }
            if let Some((started, ticks)) = linux_stat(&stat) {
                counters.push((pid, format!("tick {started}"), ticks as f64 / hz as f64));
                if counters.len() > MAX_COUNTERS {
                    return Err(io::Error::other("too many workload counters"));
                }
            }
        }
        Ok((sampled_at, counters, kernel_ticks))
    })
}

#[cfg(any(target_os = "linux", test))]
fn linux_stat(stat: &[u8]) -> Option<(&str, u64)> {
    let end = stat.iter().rposition(|&byte| byte == b')')?;
    let mut fields = std::str::from_utf8(&stat[end + 1..])
        .ok()?
        .split_ascii_whitespace()
        .skip(11);
    let user = fields.next()?.parse::<u64>().ok()?;
    let system = fields.next()?.parse::<u64>().ok()?;
    let started = fields.nth(6)?;
    started.parse::<u64>().ok()?;
    Some((started, user.checked_add(system)?))
}

#[cfg(target_os = "macos")]
pub(super) fn sample() -> Option<Sample> {
    measure(|| {
        // Unlike unprivileged process APIs, Apple's ps includes root-owned CPU counters.
        // Use the same CPU and start-time fields as Factory's live process scan.
        let sampled_at = super::unix_time_ms();
        let output = std::process::Command::new("/bin/ps")
            .env("LC_ALL", "C")
            .args(["-axo", "pid=,lstart=,time="])
            .output()?;
        if !output.status.success() {
            return Err(io::Error::other("ps failed to read workload counters"));
        }
        let mut counters = Vec::new();
        for line in std::str::from_utf8(&output.stdout)
            .map_err(io::Error::other)?
            .lines()
        {
            counters
                .push(macos_counter(line).ok_or_else(|| io::Error::other("incomplete ps row"))?);
            if counters.len() > MAX_COUNTERS {
                return Err(io::Error::other("too many workload counters"));
            }
        }
        Ok((sampled_at, counters, None))
    })
}

#[cfg(any(target_os = "macos", test))]
fn macos_counter(line: &str) -> Option<Counter> {
    let mut fields = line.split_ascii_whitespace();
    let pid = fields.next()?.parse::<u32>().ok().filter(|pid| *pid > 0)?;
    let started = [
        fields.next()?,
        fields.next()?,
        fields.next()?,
        fields.next()?,
        fields.next()?,
    ];
    let elapsed = fields.next()?;
    if fields.next().is_some() {
        return None;
    }
    let (days, elapsed) = match elapsed.split_once('-') {
        Some((days, elapsed)) => (days.parse::<u32>().ok()?, elapsed),
        None => (0, elapsed),
    };
    let seconds = elapsed.split(':').try_fold(0f64, |total, part| {
        let value = part.parse::<f64>().ok()?;
        (value.is_finite() && value >= 0.0).then_some(total * 60.0 + value)
    })?;
    Some((pid, started.join(" "), f64::from(days) * 86_400.0 + seconds))
}

#[cfg(test)]
#[test]
fn workload_stat_preserves_tick_identity_with_non_utf8_command_bytes() {
    let mut fields = ["S"; 20];
    fields[11] = "30";
    fields[12] = "12";
    fields[19] = "1234";
    let mut stat = format!("42 (name) with spaces) {}", fields.join(" ")).into_bytes();
    stat[4] = 0xff;
    assert_eq!(linux_stat(&stat), Some(("1234", 42)));
    assert_eq!(linux_stat(b"42 (short) S"), None);
}

#[cfg(test)]
#[test]
fn workload_ps_cpu_and_start_match_factory_format() {
    assert_eq!(
        macos_counter("  42 Tue Dec  8 15:10:00 2026  2741:39.53"),
        Some((42, "Tue Dec 8 15:10:00 2026".into(), 164_499.53))
    );
    assert_eq!(macos_counter("42 Tue Dec 8 15:10:00 2026 -"), None);
}

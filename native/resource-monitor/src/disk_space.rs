use serde::Serialize;
use std::collections::HashSet;
use std::thread;

pub const SUPPORTED: bool = cfg!(any(target_os = "linux", target_os = "macos"));
// T3 samples its data and worktree directories and, on Linux, the root filesystem.
const MAX_IN_FLIGHT: usize = 3;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSpace {
    pub(crate) free: u64,
    total: u64,
    inodes_free: u64,
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn read(directory: &str) -> Option<DiskSpace> {
    let path = std::ffi::CString::new(directory).ok()?;
    let mut stats = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // statfs initializes the output on success.
    let stats = unsafe {
        if libc::statfs(path.as_ptr(), stats.as_mut_ptr()) != 0 {
            return None;
        }
        stats.assume_init()
    };
    let block_size = u64::try_from(stats.f_bsize).ok()?;
    Some(DiskSpace {
        free: stats.f_bavail.checked_mul(block_size)?,
        total: stats.f_blocks.checked_mul(block_size)?,
        inodes_free: stats.f_ffree,
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn read(_directory: &str) -> Option<DiskSpace> {
    None
}

#[derive(Default)]
pub struct DiskProbes {
    in_flight: HashSet<String>,
}

impl DiskProbes {
    pub fn start(&mut self, directory: &str, probe: impl FnOnce(String) + Send + 'static) -> bool {
        // A timed-out statfs may still be in the kernel. Keep its slot until it completes.
        if self.in_flight.len() >= MAX_IN_FLIGHT || self.in_flight.contains(directory) {
            return false;
        }
        let path = directory.to_owned();
        if thread::Builder::new()
            .name("disk-space".into())
            .spawn(move || probe(path))
            .is_err()
        {
            return false;
        }
        self.in_flight.insert(directory.to_owned());
        true
    }

    pub fn finish(&mut self, directory: &str) {
        self.in_flight.remove(directory);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_stalled_mount_does_not_hold_other_probes_or_allow_retries_to_accumulate() {
        let mut probes = DiskProbes::default();
        let (release, stalled) = mpsc::channel::<()>();
        let (completed, results) = mpsc::channel();
        let stalled_done = completed.clone();
        assert!(probes.start("/stalled", move |directory| {
            if stalled.recv().is_ok() {
                let _ = stalled_done.send(directory);
            }
        }));
        assert!(!probes.start("/stalled", |_| panic!("duplicate probe started")));
        assert!(probes.start("/worktrees", move |directory| {
            let _ = completed.send(directory);
        }));
        assert_eq!(
            results
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap(),
            "/worktrees"
        );
        probes.finish("/worktrees");
        release.send(()).unwrap();
        assert_eq!(results.recv().unwrap(), "/stalled");
        probes.finish("/stalled");
        assert!(probes.start("/stalled", |_| {}));
    }
}

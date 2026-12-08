//! cargo test --release --locked --manifest-path native/resource-monitor/Cargo.toml benchmark:: -- --ignored --nocapture

use super::{Command, INPUT_QUEUE_CAPACITY, Input, PROTOCOL_VERSION, disk_space, run_monitor};
use serde_json::Value;
use std::io::{self, Write};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const SAMPLES: usize = 100;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy)]
struct Measurements {
    p50: u128,
    p95: u128,
}

impl Measurements {
    fn from_samples(mut samples: Vec<Duration>) -> Self {
        samples.sort_unstable();
        let percentile = |percent: usize| {
            let index = (samples.len() * percent).div_ceil(100) - 1;
            samples[index].as_micros()
        };
        Self {
            p50: percentile(50),
            p95: percentile(95),
        }
    }

    fn print(self, phase: &str, request: &str) {
        println!(
            "{phase} {request}: n={SAMPLES} p50={} us p95={} us",
            self.p50, self.p95
        );
    }
}

struct ReplyWriter {
    pending: Vec<u8>,
    replies: Sender<Vec<u8>>,
}

impl Write for ReplyWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.pending.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.replies
            .send(std::mem::take(&mut self.pending))
            .map_err(|error| io::Error::new(io::ErrorKind::BrokenPipe, error))
    }
}

fn sample(
    input: &SyncSender<Input>,
    replies: &Receiver<Vec<u8>>,
    request: Command,
    request_id: &str,
    event_type: &str,
) -> Duration {
    let start = Instant::now();
    input.send(Input::Command(request)).unwrap();
    let reply = replies.recv_timeout(RESPONSE_TIMEOUT).unwrap();
    let elapsed = start.elapsed();
    assert_reply(&reply, request_id, event_type);
    elapsed
}

fn assert_reply(reply: &[u8], request_id: &str, event_type: &str) {
    let event: Value = serde_json::from_slice(reply).unwrap();
    assert_eq!(event["requestId"], request_id);
    assert_eq!(event["type"], event_type);
}

fn collect(input: &SyncSender<Input>, replies: &Receiver<Vec<u8>>, phase: &str) {
    let mut process = Vec::with_capacity(SAMPLES);
    let mut host = Vec::with_capacity(SAMPLES);
    for i in 0..SAMPLES {
        let request_id = format!("process-{i}");
        process.push(sample(
            input,
            replies,
            Command::SampleNow {
                version: PROTOCOL_VERSION,
                request_id: request_id.clone(),
            },
            &request_id,
            "snapshot",
        ));
        let request_id = format!("host-{i}");
        host.push(sample(
            input,
            replies,
            Command::MemoryPressure {
                version: PROTOCOL_VERSION,
                request_id: request_id.clone(),
                sample_host: true,
                sample_workload: false,
                #[cfg(target_os = "linux")]
                sample_cpu: true,
                #[cfg(target_os = "linux")]
                cpu_ancestors: false,
                #[cfg(target_os = "linux")]
                agent_slice: None,
            },
            &request_id,
            "memoryPressure",
        ));
    }
    Measurements::from_samples(process).print(phase, "process");
    Measurements::from_samples(host).print(phase, "host");
}

#[test]
#[ignore = "manual performance benchmark"]
fn sampling_with_a_stalled_disk_probe() {
    let (input, commands) = mpsc::sync_channel(INPUT_QUEUE_CAPACITY);
    let (output, replies) = mpsc::channel();
    let (started, disk_started) = mpsc::channel();
    let (release, stalled) = mpsc::channel::<()>();
    let stalled = Arc::new(Mutex::new(stalled));
    let monitor_input = input.clone();
    let monitor = thread::spawn(move || {
        let writer = ReplyWriter {
            pending: Vec::new(),
            replies: output,
        };
        run_monitor(writer, monitor_input, commands, move |directory| {
            started.send(()).unwrap();
            stalled.lock().unwrap().recv().ok()?;
            disk_space::read(directory)
        })
    });

    input
        .send(Input::Command(Command::Configure {
            version: PROTOCOL_VERSION,
            root_pid: std::process::id(),
            sample_interval_ms: 0,
            external_processes: Vec::new(),
        }))
        .unwrap();
    sample(
        &input,
        &replies,
        Command::SampleNow {
            version: PROTOCOL_VERSION,
            request_id: "warmup".into(),
        },
        "warmup",
        "snapshot",
    );
    collect(&input, &replies, "before");
    input
        .send(Input::Command(Command::DiskSpace {
            version: PROTOCOL_VERSION,
            request_id: "disk".into(),
            directory: ".".into(),
        }))
        .unwrap();
    disk_started.recv_timeout(RESPONSE_TIMEOUT).unwrap();
    collect(&input, &replies, "stalled");
    release.send(()).unwrap();
    let disk_reply = replies.recv_timeout(RESPONSE_TIMEOUT).unwrap();
    assert_reply(&disk_reply, "disk", "diskSpace");
    collect(&input, &replies, "after");
    input
        .send(Input::Command(Command::Shutdown {
            version: PROTOCOL_VERSION,
        }))
        .unwrap();
    monitor.join().unwrap().unwrap();
}

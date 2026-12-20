# Personal fork fleet

For web UI changes on M5, use `scripts/fork-deploy ui`. It builds only
the web client, retains old chunks, and atomically replaces the HTML entry.
Reload the window to use it; running turns, remote hosts, CLI versions and
server processes are unaffected. Changes to contracts, shared runtime or
dependencies, or the desktop shell, require the full rollout below. The signed
desktop shell needs the UI-loader bootstrap once before this command works. UI
revisions live in `~/.t3/ui/<desktop-version>/revision.json`, independently of the
server version. Previous entry pages are kept in `~/.t3/ui/<desktop-version>/backups`.
Delete `~/.t3/ui/<desktop-version>/client` and reload to return to the bundled UI.

M5 runs the signed desktop app. M3, K, S, R and R2 run managed server services.
The desktop's SSH runner needs the same private CLI version on each environment.

Install the `x86_64-unknown-linux-musl` Rust target on M5 with
`rustup target add x86_64-unknown-linux-musl`. Fleet builds package the resource
monitor from the fork source for both macOS and Linux.

From a clean, committed M5 checkout with dependencies installed:

```sh
scripts/fork-deploy fleet --version 0.1.14-preview.20261201.2 --upstream-tag v0.1.14-nightly.20261201.5564 --force --detach
```

M5 builds the signed app and both runtimes, then publishes them over SSH through `r.jlzov.com`. R also
stores the deployment helpers and the version's SSH runner. Artifacts are
checksummed, published together and retained under `~/.t3/fleet-archive/<version>`
on R (see [Retention](#retention)). Use a new version for a different build. R owns staging and activation
through its systemd user manager, so a dropped SSH session or a restart on M5
does not kill the rollout. When M5 returns, log back into its desktop session
so R can switch and verify the app. Servers switch before the app. A successful
rollout writes `fleet-complete.json` in the release directory on R.

Full builds require `T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY` and
`T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`. The helper reads these from the environment,
falling back to `~/.t3/fork-connect-public.json` with the same keys, where
`T3CODE_CLERK_JWT_TEMPLATE` is optional but web clients lose T3 Connect without it.
That file contains public build configuration, not login credentials. Missing
values fail before building: a signed app without them can run locally while
silently leaving every phone unable to connect after a restart.

## Activating around running agents

R pauses Software Factory dispatch through
[Factory control](https://github.com/flexi767/caria/issues/1) before activation.
R checks for turns waiting on a reply before the drain and again before
switching. If a waiting turn would be interrupted, the job reports its host,
thread ID and title. Resolve those turns before retrying.

R clears its own factory pause after verification or if the rollout ends
before the first switch. If switching starts and verification fails, the
factory stays paused. Retry activation after resolving the failure. A
successful retry also clears a pause left by an interrupted job. Pauses
already set by an operator are preserved. Check R's `caria-dispatch.service`
journal to confirm live dispatch.

Use `fleet-stage` with the same version and upstream flags to build, publish and
stage without switching, or `fleet-publish --version VERSION` to publish an
existing build. Then use `fleet-activate --version VERSION` to activate a
published release. R checks the staging on every host and refills any missing
runtime from its archive.

| Flags                         | Behavior                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| none                          | Refuses unless every host is idle.                                                    |
| `--force`                     | Pauses new turns and waits for running turns without a deadline.                      |
| `--when-idle-timeout SECONDS` | Waits up to the specified limit (at most four hours) and switches nothing on timeout. |

A drain preserves work that running turns depend on, such as child tasks, wakes
and steers. New sends are refused and scheduled tasks wait. Threads waiting on
a person are reported before the switch. R renews each host's pause while
waiting and retries a host that temporarily drops SSH. If R stops, T3's
per-host holds expire within 15 minutes. A host needs a build that enforces the
hold.

From a T3 turn, pass `--detach` with a drain flag and end the turn. Watch the
job with `ssh r journalctl --user -u t3-fork-rollout.service -f`. Use
`scripts/fork-deploy fleet-activate-cancel` to cancel while waiting. The
cancellation releases the holds. A switch already in progress finishes its
verification or rollback. Use `fleet-verify --version VERSION` to check the
running CLI, server, SSH runner and M5 app.

`T3CODE_FLEET_SKIP_M3=1`, `T3CODE_FLEET_SKIP_K=1`, `T3CODE_FLEET_SKIP_R=1` or `T3CODE_FLEET_SKIP_R2=1`
excludes that host from a rollout. Use `T3CODE_FLEET_M3_SSH_HOST` to select
an alternate M3 SSH alias that resolves on R. The desktop needs the matching
CLI on any skipped environment before it can connect over SSH.

## Keeping agents running through a switch

With **Keep agents running across restarts** on (Settings → Maintenance, per host, off by
default), Claude and Codex sessions run in a separate holder process, so a restart no longer
interrupts their turns. Threads on a live holder don't count as busy, so plain `fleet` and
`fleet-activate` switch without waiting for them, and a drain doesn't wait for them.

With **Continue threads after restarts** (`continueThreadsAfterServerUpdate`) on, running turns
on any provider with a strong native thread reference (such as Antigravity, Claude, or Codex)
are recorded during graceful shutdown and resumed automatically on startup, so they also do not
count as busy during a switch. Turns still starting, turns without a strong native reference,
and turns waiting on a human reply still block or drain as before.

Holders are registered under `<state dir>/agent-holders/`. A holder from an older version
finishes the turn it has and exits; the next turn opens on the new version. A held agent can
outlive `t3 service stop` or quitting the app: it finishes its turn, and the holder exits after
30 quiet minutes with no server. To stop one now, send SIGTERM to the pid in its file.

## Failure and rollback

A server host that doesn't report the new version within five minutes is rolled
back automatically: its previous service definition, CLI link and database backup
(the first snapshot, taken after the old server stopped) return, and the old version
restarts. M5 does the same with its previous app. Other hosts are not rolled back, so
the error can leave the fleet on mixed versions. Before the backup and before a
restore, the switch also stops a leftover `t3 serve` that still owns the T3 home,
such as one the desktop started over SSH while the service was down. If it won't
exit, the rollback stops there and leaves the database and backup for you to restore.
Retry with `fleet-activate` and the same archived version. Healthy hosts that
already run it are verified and left running. A host with an interrupted
switch is checked and recovered by its helper.

These are the deploy tool's rollbacks. M3 runs `t3 serve`
directly, without the launcher described in
[server updates](../internals/07_server-updates.md), so its trial boot and rollback
do not apply here. K's, S's and R's services run that launcher, which serves the `activeVersion` in
`~/.t3/runtime/service-state.json` rather than the unit's version, so the switch sets
and restores that field with the unit. It refuses while the launcher has an update in progress.
An SSH reconnect waits while the fleet helper stops, backs up, and verifies the
managed server. If the reconnect wait expires first, it returns an update error
so the client can retry without starting a second server. The helper also keeps
the gate in place while it verifies a rollback.

## Distributor setup

R needs a lingering systemd user manager and batch SSH access to the fleet
aliases. Its systemd user needs authenticated `gh` access to change the pause
label on the factory issue. R builds the Linux `t3-fork-deploy` helper with
`cargo build --locked --release --manifest-path native/fork-deploy/Cargo.toml`.
Install the helper to `~/.local/bin` on R.
R's installed helper starts one transient `t3-fork-rollout.service` using the
release archive's verified Linux helper. Two rollouts cannot switch the fleet at
the same time. To disable submissions,
remove the installed helper on R after the job finishes. Keep the release
archive for recovery; rollouts prune it to the newest three versions.

Each Linux target needs `rsync` and `sqlite3`. M5 uses its local macOS helper.
R verifies all artifacts when it receives them
and verifies the transferred archives again on each target before staging.
Target staging uses persistent storage under `~/.t3/fleet-staging` so the
helper remains available after reboot. The T3 runtime may prune unused staged
versions. The R archive is independent of that pruning.

Project folders are off by default because that beta layout disables thread
dragging. Rebuilds preserve existing Labs choices. Change folder settings in the
app; browser and mobile preferences can override defaults on each device.

Focused helper tests run with `cargo test --locked --manifest-path native/fork-deploy/Cargo.toml`.

Backups of the database, previous service definitions and M5's app are under
`~/.t3/backups/fleet/<version>` on each host. Incomplete staging does not switch
any host. Never use a public `t3 update` to repair a private fork version.

## Retention

After a fully verified rollout, each host keeps the latest rollback backup in
`~/.t3/backups/fleet` and always protects the live release. If its database snapshot
is missing, empty or a symlink, the host keeps all backups. M5's `~/.t3/builds`
and every host's `~/.t3/fleet-staging` discard versions older than the live
release, preserving pending uploads. R keeps three signed releases plus the
live release if older. A host removes nothing
unless it reports that version. A failed, partial or cancelled rollout, as well
as `fleet-stage` and `fleet-verify`, removes nothing. Only version-named
directories are removed; other files are left, and symlinks are unlinked
without touching their targets. A removal that fails is printed as a warning in
the rollout journal and does not fail the rollout.

### Daily storage maintenance

On each fleet host as the T3 user, run `python3 scripts/fleet-maintenance/install.py`
to install or update the daily job. It uses launchd on the Macs and systemd user
timers on Linux. For a read-only candidate list run
`python3 ~/.local/lib/t3-fleet-maintenance/maintain.py --weekly`. Add `--apply`
to run it now. To unregister the jobs and remove the installed scripts use
`python3 ~/.local/lib/t3-fleet-maintenance/install.py --remove`.

At 04:37 local time (plus up to 20 minutes on Linux), trim Caria graph snapshots
toward 2 GiB and disposable fixture states toward 3 GiB. Keep the last 30 minutes
of writes, parsed data and locked seeds. Busy caches can exceed these targets.
Factory still owns normal issue cleanup. For missed checkouts in the T3 worktree
root, require a clean merged issue branch, seven days since both closure and
directory changes, no active claim labels and no unarchived T3 reference. Factory
rechecks activity and quarantines eligible checkouts. It can refuse unsafe paths.

Once per week, expire unused npm and Bun downloads after seven days. Use apt
autoclean or paccache on Linux with noninteractive sudo. Keep registered
Playwright browser revisions and check open handles before retiring unreferenced
revisions older than seven days. Model weights stay outside this policy.

The job reads T3's host status, falls back to local disk usage after ten minutes
and writes `~/.t3/userdata/host-disk-v1.json`. Low space means less than 10%
or 20 GiB free. At 06:15 UTC R reads those files over SSH and publishes numeric
`t3_storage_*` gauges to the fleet VictoriaMetrics service. Query
`last_over_time(t3_storage_low_disk[36h])` and
`last_over_time(t3_storage_cache_growth_bytes[36h])` for current values.
Growth starts with the second sample and measures the change since the preceding
report. Check `t3_storage_stale` for missing or expired reports.

The daily pass also checks generated Cargo debug subdirectories after 14 days,
Caria benchmark clones and fixtures after 48 hours, and superseded Antigravity
temporary runtimes after seven days. It checks ownership, recent writes and open
handles. Cargo caches require a free lock. Benchmark logs, result files and
patches stay in the benchmark directory. Temporary Caria release and verify
worktrees require seven idle days, a closed issue, no active T3 references,
a clean checkout and ancestry on origin/production or origin/main respectively.
A one-time marker at `~/.local/state/t3-clean-chromium-once` requests removal
of Chromium's default disk and code caches only after the browser is closed.

Weekly maintenance prunes uv and Homebrew caches and expires idle Lima
downloads after 30 days. R only inventories unused Docker images. On K, R2
and S, only unused local images older than 30 days with the explicit label
`t3.maintenance.disposable=true` are eligible. No volume pruning runs.

Daily measurements also cover development checkouts, T3 worktrees, scratch,
userdata, selected temporary jobs and package stores. These can overlap.
Growth above 5 GiB per directory over a 20–30 hour sampling interval appears
in `largeGrowthBytes`, the system log and `t3_storage_large_daily_growth_bytes`.
An extra run within 20 hours retains the baseline. A missed day resets it.

Use `maintain.py --measure` to publish a fresh measurement without running
cleanup. The report includes separate Factory and Caria Git pack measurements,
T3 backups, Caria web builds and the RawRust engine cache.

## Per-process memory guard

On macOS and Linux hosts with Factory host reporting, the first workload
request starts an independent Rust worker. It reads
`~/.local/state/memory-observe/observe.json` every five seconds. The worker uses
the OS process list directly, even when the workload feed stalls or exceeds its
counter limit. Normal history stays at roughly 15 seconds per row. Install a
private file (0600) and directory (0700). An example for M5 follows.

```json
{
  "host": "m5",
  "limits": [20, 28],
  "guard": {
    "enabled": true,
    "warn_gib": 20,
    "hard_gib": 28,
    "exceptions": [
      {
        "names": ["Python", "python3"],
        "roots": ["/Users/v/dev/rawrust", "/Users/v/.t3/worktrees/rawrust"],
        "hard_gib": 32
      }
    ]
  }
}
```

Set `guard.enabled` to false or remove the guard object to return to observation
using the candidate thresholds in `limits`. Replace the file atomically. A changed
policy cancels pending signals on the next check. Removing the file stops new
samples. The worker picks up a new file without a restart.

Only same-user processes qualify. The monitor skips its ancestors, session and
access services, and T3 itself. Each exception raises the single-process cap
for exact process names under any listed absolute working directory, including
subdirectories. If the working directory is unavailable, the highest matching
name cap applies. Overlapping exceptions use the highest cap. Tree totals and
project guesses never trigger signals.

Warnings and actions go to the private append-only `guard.log` and monitor
stderr. A process above its hard limit must still exceed it after three seconds
to receive TERM, then five more seconds to receive KILL. Identity and usage are
checked again before each signal. A successful signal records delivery, not
proof of exit. Linux uses pidfds. macOS checks the process birth token immediately
before signaling by PID. Sampling can miss short spikes and pauses while T3 is
offline. Inspect the latest dated history row for `enforcing: true`.

### Adaptive sampling and temporary exceptions

In **Host stats**, expand **Memory guard** for each machine. The panel shows
local hourly process peaks from up to 24 clock hours, the last 20 events,
active limits, temporary grants and retry holds. Warnings for the same task and
process name are grouped for five minutes in the panel. The private log retains
each event. Timestamps on the panel use the viewer's time zone.

Run `~/.local/bin/t3-memory-exception` on the target machine to list active grants.
The source is `scripts/memory-exception`. These commands edit private policy data
only. The running monitor applies them on its next sample.

```sh
t3-memory-exception --pid 12345 --gib 36 --minutes 30
t3-memory-exception --project "$HOME/dev/rawrust" --gib 36 --minutes 60
t3-memory-exception --remove --pid 12345
t3-memory-exception --remove --project "$HOME/dev/rawrust"
```

A PID grant needs a recent recorded identity (normally at least 256 MiB).
It expires with that process identity. Project grants match working directories
by path component, including descendants. The highest applicable limit wins.
All temporary grants expire within 24 hours. An expired record cannot raise a
limit and is removed on the next policy edit.

A warning or observed growth of at least 128 MiB/s accelerates the next scan to
two seconds. A new process normally takes at most five seconds to be noticed. The
three-second confirmation and five-second TERM grace period take precedence.
Host critical pressure or less than 1/12 of RAM available holds new Factory
issue launches on that machine. Resume at 1/8 available with critical pressure
clear. A stale snapshot cannot lock out dispatch indefinitely.

Two or more same-user `bun test` processes in the same working directory
also hold new Factory launches when their combined usage reaches the warning
threshold. The guard reports the group size and usage. Different directories
are counted separately. This hold clears when the group falls below the
threshold and host pressure has cleared. Only individual process limits can
trigger TERM or KILL.

Two successful TERM requests against distinct identities from one Factory
issue in 15 minutes hold new launches for that project and issue on this host
for 30 minutes. Manual turns and already running jobs continue. Unattributed
processes do not create issue holds. Diagnostics include the last sample,
ancestry, worker group and recognized worktree issue, without command arguments.
Fleet verification requires an active monitor and fresh enforcement at the
configured thresholds on each managed machine before declaring success.

### Continuous protection and planning

Install the matching release monitor with
`python3 scripts/fleet-guard/install.py --install /path/to/t3-resource-monitor`.
Run this again with the signed monitor for each monitor upgrade. The guard runs
under the user session's launchd or systemd. It survives closing T3, restarts
after an exit and terminates itself if sampling stalls for 60 seconds. Only the
holder of `native.lock` may enforce. The T3 sidecar can take over when the owner
is absent. Sleep, logout on a Mac and powered-off hosts still create gaps.
Run `python3 scripts/fleet-guard/install.py --remove` to return to in-app
monitoring and unregister the dispatch hook on R.

Host stats provides maintenance-authorized temporary grants. Enter a sampled
PID or a checkout such as `dev/rawrust` or `.t3/worktrees/rawrust`. Enter the
same target to replace or revoke a grant. Grants take effect on the next sample.
The alert icon identifies recent signals, monitoring gaps, sustained growth
and disk risk. The growth heuristic needs a net gain of 1 GiB across at least
eight increases and two minutes without a decline. It never signals a process.

History uses hourly buckets for the last 24 UTC clock hours and daily buckets
for 30 UTC days. CPU, RAM and swap show peaks. Disk shows the last observed
free space per bucket. Empty periods have no observations. Low space means
less than 20 GiB free or a sustained trend towards exhaustion within 24 hours.
At most once in six hours during risk, the independent monitor can discard
regenerable Caria graph snapshots older than seven days. It does not prune
databases, backups, user files, builds or active worktrees.

The placement preview respects drains, allowed checkouts, current capacity and
pressure. Estimates use the 90th percentile of up to 30 recent process-tree
peaks from the last week. Below five samples, a provisional estimate appears.
The preview reserves one eighth of memory for the host, allows RawRust up to
three quarters and other projects half each. Process attribution is approximate.
A group is never a signal target. Test workers use Factory's per-worker estimates
and host limits. Factory retains its own admission checks.

R's existing dispatch service runs a bounded preflight no more often than every
90 seconds. Inspect `~/.local/state/memory-observe/placement.json` on R or use
`~/.local/lib/t3-fleet-guard/t3-resource-monitor --plan` for a fresh read-only plan.
The sidebar uses connected machines and active turns. The dispatcher uses host
snapshots and may have a different view. Both ignore stale readings.
New predictive decisions start in observation mode. The local `admission-mode`
and R's `placement-mode` files in the monitor directory independently opt into
enforcement only when the exact content is `enforce` followed by a newline.
Remove the relevant file to disable. Placement can reduce maxRuns and
testMemoryMb via three-minute Factory overrides. Existing expiring settings are
skipped. Factory decides where to send new work within the resulting capacity.
Changes expire automatically. These controls do not move running jobs.

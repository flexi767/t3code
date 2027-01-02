# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Pausing new turns

Fork rollouts pause new turns with a hold file in the state directory, because the
deployment helper runs outside the server and may reach it only over SSH. The check runs
inside the commit's `BEGIN IMMEDIATE`, and the helper takes that write lock once after
writing the hold. A commit that passed the check therefore finishes before the helper
counts active runs, and every later commit sees the hold. Checking outside the transaction
would let a turn start after the count reported idle. The helper waits for idle without the
hold and takes it only to confirm and switch, so a busy fleet never blocks new turns for the
whole wait; a turn found by the confirming count releases the hold and the wait resumes.

A launch checks the hold before creating its thread, so a refused first send leaves only
the client's draft and any later retry can create the thread. A hold that starts just after the
thread is created leaves it empty, and a client that has not heard about it may retry with a
new command. That launch adopts the empty thread, and a launch's first message is refused
unless the thread is still empty, so only one attempt can start a turn. A held command writes no rejection receipt, because scheduled and limit-recovery commands
reuse stable IDs and must work once the hold ends. Work an admitted turn depends on stays
open, since refusing it would fail that turn. An expired or unreadable hold counts as open
so that a dead rollout cannot stop turns indefinitely.

## Keeping agents alive across restarts

With `keepAgentsRunningAcrossRestarts`, Claude and Codex sessions run in a detached
[holder process](../../apps/server/src/agentHolder/holderMain.ts) that the server reaches over a
Unix socket. The boundary is the adapter's session runtime rather than the provider's stdio:
both adapters keep turn state in memory, and neither CLI can be re-attached mid-protocol, so
holding only the child process would still lose the turn. Other providers stay in the server
and use the recovery below.

Recovery must never run on a thread a holder still owns, or two agents work in one worktree.
[Reattachment](../../apps/server/src/orchestration-v2/HeldSessionRecovery.ts) therefore runs
before recovery, and a session that can't prove its run reached the provider is stopped so that
recovery has one owner. If a holder is unreachable, its threads take the normal recovery path.

The run consumer's routing state lives only in memory, so the holder retains each session's
events and a new consumer replays them. Events the last server finished rebuild state without
being ingested; the rest ingest normally. Acknowledgement is at-least-once: a hard kill can
re-ingest the last 100 ms, which converges because projections upsert. Retained snapshot events
keep only their newest state, so a replay may skip intermediate states.

Agents reach MCP through a [proxy in the holder](../../apps/server/src/agentHolder/mcpHoldingProxy.ts).
Real CLIs fail a call made during the outage and stay disconnected, and Codex fixes its MCP URL
at thread start, so the proxy holds requests the server never received and re-creates sessions
the restarted server forgot. It never repeats a call whose response was cut, since the tool may
have run. Credentials return from the holder at reattachment because the registry is in memory.

Linux service stops kill the whole cgroup, so the holder starts through `systemd-run --scope`
there. A holder doesn't use agent scopes: the server's startup sweep stops what is in its slice.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret. A settled captain
still works, so its turns do resume.

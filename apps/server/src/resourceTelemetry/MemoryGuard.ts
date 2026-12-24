import { MemoryGuardSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(MemoryGuardSnapshot));
export const readGuard = Effect.gen(function* () {
  const home = yield* HostProcess.HomeDirectory;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(`${home}/.local/state/memory-observe/guard-status.json`).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => undefined),
  );
});

export function holdReason(
  status: MemoryGuardSnapshot | undefined,
  now: number,
  project: string,
  branch: string,
) {
  if (!status || !status.enforcing || now < status.time || now - status.time > 45) return;
  if (status.pressureHold) return "Factory launch paused while host memory recovers.";
  const resources = status.resources;
  const budget = resources?.projects[project.toLowerCase()];
  if (resources?.enforceBudgets && (resources.diskRisk || budget?.slots === 0)) {
    return "Factory launch paused until disk and project memory budgets have room.";
  }
  const key = project + "/" + branch.replace(/-try\d+$/, "");
  const until = status.cooldowns[key];
  if (until !== undefined && until > now)
    return `Repeated memory terminations for ${key}. Retry after ${DateTime.formatIso(DateTime.makeUnsafe(until * 1000))}.`;
}

// Factory prepares the worktree and sends its first prompt separately.
export const factoryHold = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  commandId: string,
  branch: string | null | undefined,
  project: string,
) {
  if (!commandId.startsWith("cai-") || !branch?.startsWith("agent/issue-")) return;
  return holdReason(
    yield* readGuard.pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    Math.floor((yield* Clock.currentTimeMillis) / 1000),
    project,
    branch,
  );
});

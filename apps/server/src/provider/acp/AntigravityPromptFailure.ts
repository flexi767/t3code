import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AcpProcessExitedError } from "effect-acp/errors";

const isStorageFullExit = Schema.is(
  Schema.TaggedStruct("AcpProcessExitedError", {
    cause: Schema.Struct({ reason: Schema.Literal("storageFull") }),
  }),
);

// agy redirects diagnostics to its per-process log.
const readLogTail = Effect.fnUntraced(
  function* (logFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(logFile);
    const size = Number((yield* file.stat).size);
    const limit = 256 * 1024;
    const bytes = yield* file.readAlloc(limit, { position: BigInt(Math.max(0, size - limit)) });
    return Option.isNone(bytes) ? "" : new TextDecoder().decode(bytes.value);
  },
  Effect.scoped,
  Effect.orElseSucceed(() => ""),
);

// A Go stack dump can follow the abort, and when the log shares the full disk, writes stop
// before the abort is recorded.
const diskFullBeforeExit = (log: string) => {
  const abort = log.lastIndexOf("\nSIGABRT: abort");
  const end = abort >= 0 ? abort : log.length;
  return /^[EW]\d{4} .*\.go:\d+\] .*: (?:no space left on device|database or disk is full)$/mu.test(
    log.slice(Math.max(0, end - 8192), end),
  );
};

// agy shuts down cleanly on SIGTERM, so its exit code 0 hides that something stopped it.
const terminatedBeforeExit = (log: string) =>
  /^I\d{4} .*\.go:\d+\] Received signal terminated, shutting down$/mu.test(log.slice(-8192));

export const diagnoseAntigravityExit = Effect.fnUntraced(function* (
  error: AcpProcessExitedError,
  logFile: string | undefined,
) {
  if ((error.code !== 0 && error.code !== 2) || !logFile) return error;
  const log = yield* readLogTail(logFile);
  if (error.code === 0) {
    const { code: _, ...exit } = error;
    return terminatedBeforeExit(log)
      ? new AcpProcessExitedError({ ...exit, signal: "SIGTERM" })
      : error;
  }
  return diskFullBeforeExit(log)
    ? new AcpProcessExitedError({
        ...error,
        cause: { reason: "storageFull", cause: error.cause },
      })
    : error;
});

export const antigravityPromptFailure = (cause: unknown) =>
  isStorageFullExit(cause)
    ? makeProviderFailure({
        class: "provider_error",
        code: "provider_storage_full",
        message:
          "Antigravity could not save the turn because its disk or database was full. Check free space on the machine running T3 Code before retrying.",
        retryable: false,
      })
    : undefined;

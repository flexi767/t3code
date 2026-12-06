import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";

const EMPTY = "[]";
const MAX_SAMPLE_BYTES = 256 * 1024;

class WorkloadSocketError extends Schema.TaggedError<
  WorkloadSocketError,
  { readonly brand: unique symbol }
>()("WorkloadSocketError", { cause: Schema.Defect() }) {}

function listen(path: string, snapshot: () => string): Promise<NodeNet.Server> {
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(500, () => socket.destroy());
    socket.end(snapshot());
  });
  server.maxConnections = 4;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.removeListener("error", reject);
      server.on("error", () => server.close());
      resolve(server);
    });
  });
}

export const publish = Effect.fn("HostWorkloadSocket.publish")(function* <E>(
  stateDir: string,
  announce: (name: string, value: unknown) => Effect.Effect<void, E>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binary = yield* ResourceMonitorBinary.ResourceMonitorBinary;
  const executable = yield* binary.resolve;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: stateDir, prefix: "wl-" });
  const absolute = path.join(directory, "s");
  let previous: string | undefined;
  let latest: string | undefined;
  let response = EMPTY;

  // The socket lives in an owner-only directory and keeps process counters off disk.
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => listen(absolute, () => response),
      catch: (cause) => new WorkloadSocketError({ cause }),
    }),
    (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  yield* announce("host-workload-v1.json", { version: 1, socket: path.basename(directory) + "/s" });
  const collect = Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(executable, ["--host-workload-counters"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "250 millis",
      }),
    );
    let size = 0;
    const chunks: Uint8Array[] = [];
    yield* child.stdout.pipe(
      Stream.runForEach((chunk) => {
        size += chunk.length;
        if (size > MAX_SAMPLE_BYTES)
          return Effect.fail(new WorkloadSocketError({ cause: "sample exceeded size limit" }));
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    if ((yield* child.exitCode) !== 0) return;
    const stdout = Buffer.concat(chunks).toString();
    if (!stdout.startsWith("{") || !stdout.endsWith("}")) return;
    previous = latest;
    latest = stdout;
    response = previous === undefined ? `[${latest}]` : `[${latest},${previous}]`;
  });
  yield* Effect.scoped(collect).pipe(
    Effect.timeout("2 seconds"),
    Effect.ignore,
    Effect.repeat(Schedule.spaced("10 seconds")),
  );
});

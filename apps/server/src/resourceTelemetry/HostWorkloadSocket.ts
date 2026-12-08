// Effect has no Unix domain socket service. Keep the listener scoped here.
// @effect-diagnostics nodeBuiltinImport:off

import type { ResourceMonitorMemoryPressureEvent } from "@t3tools/contracts";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

type Sample = NonNullable<ResourceMonitorMemoryPressureEvent["factoryWorkload"]>;
type WorkloadPointer = { readonly version: 1; readonly socket: string };
const MAX_SAMPLE_BYTES = 256 * 1024;

class WorkloadSocketError extends Schema.TaggedError<WorkloadSocketError>()("WorkloadSocketError", {
  cause: Schema.Defect(),
}) {}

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

export const open = Effect.fn("HostWorkloadSocket.open")(function* <E>(
  stateDir: string,
  announce: (name: string, value: WorkloadPointer) => Effect.Effect<void, E>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: stateDir, prefix: "wl-" });
  const socketName = "s";
  const absolute = path.join(directory, socketName);
  let latest: { at: number; json: string } | undefined;
  let response = "[]";

  // Only the owner can reach the socket. The process counters never go to disk.
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => listen(absolute, () => response),
      catch: (cause) => new WorkloadSocketError({ cause }),
    }),
    (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  yield* announce("host-workload-v1.json", {
    version: 1,
    socket: path.join(path.basename(directory), socketName),
  });

  return (sample: Sample) => {
    if (latest !== undefined && sample.sampledAt <= latest.at) return;
    const json = JSON.stringify(sample);
    if (Buffer.byteLength(json) > MAX_SAMPLE_BYTES) return;
    response = latest === undefined ? `[${json}]` : `[${json},${latest.json}]`;
    latest = { at: sample.sampledAt, json };
  };
});

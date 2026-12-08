// @effect-diagnostics nodeBuiltinImport:off

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeNet from "node:net";

import * as HostWorkloadSocket from "./HostWorkloadSocket.ts";

class WorkloadSocketReadError extends Schema.TaggedError<
  WorkloadSocketReadError,
  { readonly brand: unique symbol }
>()("WorkloadSocketReadError", { cause: Schema.Defect() }) {}

const read = (path: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<unknown>((resolve, reject) => {
        const socket = NodeNet.createConnection(path);
        socket.setTimeout(1_000, () =>
          socket.destroy(new WorkloadSocketReadError({ cause: "workload socket timed out" })),
        );
        socket.setEncoding("utf8");
        let payload = "";
        socket.on("data", (chunk) => {
          payload += chunk;
        });
        socket.on("error", reject);
        socket.on("end", () => {
          try {
            resolve(JSON.parse(payload));
          } catch (error) {
            reject(error);
          }
        });
      }),
    catch: (cause) => new WorkloadSocketReadError({ cause }),
  });

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "serves two recent workload samples from an owner-only socket",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS limits Unix socket paths to 103 bytes.
      const state = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-wl-" });
      const socket = yield* Effect.scoped(
        Effect.gen(function* () {
          let relative = "";
          const accept = yield* HostWorkloadSocket.open(state, (name, value) =>
            Effect.sync(() => {
              expect(name).toBe("host-workload-v1.json");
              expect(value).toEqual({
                version: 1,
                socket: expect.stringMatching(/^wl-[a-zA-Z0-9]{6}\/s$/),
              });
              relative = value.socket;
            }),
          );
          const socket = path.join(state, relative);
          expect((yield* fs.stat(path.dirname(socket))).mode & 0o777).toBe(0o700);
          expect(yield* read(socket)).toEqual([]);
          for (const sampledAt of [1, 2, 3, 2]) {
            accept({ version: 1, sampledAt, counters: [[17, "tick 42", 0.1]] });
          }
          expect(yield* read(socket)).toEqual(
            [3, 2].map((sampledAt) => ({
              version: 1,
              sampledAt,
              counters: [[17, "tick 42", 0.1]],
            })),
          );
          return socket;
        }),
      );
      expect(yield* fs.exists(socket)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);

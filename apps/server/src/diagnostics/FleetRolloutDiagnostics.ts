import { FactoryHostActivity, FleetRolloutBlockers, FleetRolloutStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export class FleetRolloutDiagnostics extends Context.Service<
  FleetRolloutDiagnostics,
  {
    readonly blockers: Effect.Effect<FleetRolloutBlockers | null>;
    readonly status: Effect.Effect<FleetRolloutStatus | undefined>;
    readonly factoryActivity: Effect.Effect<FactoryHostActivity | null>;
  }
>()("t3/diagnostics/FleetRolloutDiagnostics") {}

const decodeBlockers = Schema.decodeUnknownEffect(Schema.fromJsonString(FleetRolloutBlockers));

const decodeHandoff = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      fleetVersion: FleetRolloutStatus.fields.version,
      phase: FleetRolloutStatus.fields.phase,
      startedAt: FleetRolloutStatus.fields.startedAt,
      expiresAt: Schema.Number,
    }),
  ),
);
const decodeHold = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ owner: Schema.String, expiresAtMs: Schema.Number })),
);

const readFactoryActivity = HttpClient.get("http://127.0.0.1:43002/api/t3/host-activity").pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap(HttpClientResponse.schemaBodyJson(FactoryHostActivity)),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => null),
  Effect.provide(FetchHttpClient.layer),
);

const make = Effect.fn("FleetRolloutDiagnostics.make")(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const { join } = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const processes = yield* ProcessRunner.ProcessRunner;
  const home = join(yield* HostProcess.HomeDirectory, ".t3");
  const version = packageJson.version;
  const stagedHelper = join(home, "fleet-staging", version, "t3-fork-deploy");
  const archivedHelper = join(home, "fleet-archive", version, "helper-linux-x64");

  const blockers = Effect.fn("FleetRolloutDiagnostics.blockers")(function* () {
    // The rollout helper always reads the default fleet database.
    if (
      dbPath !== join(home, "userdata", "statev2.sqlite") ||
      !/^\d+\.\d+\.\d+-(?:preview|nightly)\.\d{8}\.\d+$/.test(version) ||
      !(yield* fs.exists(dbPath))
    ) {
      return null;
    }
    const command = (yield* fs.exists(stagedHelper)) ? stagedHelper : archivedHelper;
    if (!(yield* fs.exists(command))) return null;
    const probe = yield* processes.run({
      command,
      args: ["host-active"],
      timeout: "3 seconds",
      maxOutputBytes: 128 * 1024,
    });
    return probe.code === 0 ? yield* decodeBlockers(probe.stdout) : null;
  });

  const status = Effect.fn("FleetRolloutDiagnostics.status")(function* () {
    if (dbPath !== join(home, "userdata", "statev2.sqlite")) return undefined;
    const handoff = yield* fs
      .readFileString(join(home, "runtime", "desktop-update-in-progress"))
      .pipe(
        Effect.flatMap(decodeHandoff),
        Effect.orElseSucceed(() => undefined),
      );
    const now = yield* Clock.currentTimeMillis;
    if (handoff && handoff.startedAt <= now && handoff.expiresAt > now) {
      return { version: handoff.fleetVersion, phase: handoff.phase, startedAt: handoff.startedAt };
    }
    const hold = yield* fs.readFileString(join(home, "userdata", "turn-admission-hold.json")).pipe(
      Effect.flatMap(decodeHold),
      Effect.orElseSucceed(() => undefined),
    );
    if (!hold || hold.expiresAtMs <= now) return undefined;
    const match = /^fleet:([^:]+):r:\d+:(\d+)$/.exec(hold.owner);
    if (!match) return undefined;
    const [, version, started] = match;
    const startedAt = Number(started);
    return version && startedAt <= now
      ? { version, phase: "draining" as const, startedAt }
      : undefined;
  });

  return FleetRolloutDiagnostics.of({
    status: status(),
    blockers: blockers().pipe(Effect.orElseSucceed(() => null)),
    factoryActivity: readFactoryActivity,
  });
});

export const layer = Layer.effect(FleetRolloutDiagnostics, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

import {
  FactoryHostActivity,
  FactoryHostSettingInput,
  FactoryHostSettings,
  FleetRolloutBlockers,
} from "@t3tools/contracts/rpc";
import { FleetRolloutStatus } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export class FleetRolloutDiagnostics extends Context.Service<
  FleetRolloutDiagnostics,
  {
    readonly blockers: Effect.Effect<FleetRolloutBlockers | null>;
    readonly status: Effect.Effect<FleetRolloutStatus | undefined>;
    readonly factoryActivity: Effect.Effect<FactoryHostActivity | null>;
    readonly factorySettings: Effect.Effect<FactoryHostSettings | null>;
    readonly setFactorySetting: (
      input: FactoryHostSettingInput,
    ) => Effect.Effect<FactoryHostSettings | null>;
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

const readFactoryActivity = HttpClient.get(
  "http://127.0.0.1:43002/api/t3/host-activity?fleet=1",
).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap(HttpClientResponse.schemaBodyJson(FactoryHostActivity)),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => null),
  Effect.provide(FetchHttpClient.layer),
);

const decodeControlLabels = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const CaiSettings = Schema.Struct({
  settings: Schema.Struct({
    drain: Schema.Record(Schema.String, Schema.Boolean),
    maxRuns: Schema.Record(Schema.String, Schema.Number),
    verifySlots: Schema.Record(Schema.String, Schema.Number),
    testMemoryMb: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
    workerTokens: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  }),
});
const decodeCaiSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(CaiSettings));

export function memoryExceptionArgs(
  home: string,
  input: Extract<FactoryHostSettingInput, { setting: "memoryException" }>,
) {
  const { target, gib, minutes } = input;
  const args = /^[1-9]\d{0,8}$/.test(target)
    ? ["--pid", target]
    : /^(dev|\.t3\/worktrees)\/(rawrust|caria|factory|t3code|scrapeui|informex|transcripts)$/.test(
          target,
        )
      ? ["--project", home + "/" + target]
      : null;
  if (!args || minutes > 1440 || gib > 4096 || (minutes === 0) !== (gib === 0)) return null;
  return minutes === 0
    ? [...args, "--remove"]
    : [...args, "--gib", String(gib), "--minutes", String(minutes)];
}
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

  // The Factory CLI lives on R; other hosts have no `cai`, so the run fails and reads as null.
  const caiEnv = {
    HOME: yield* HostProcess.HomeDirectory,
    PATH: `${yield* HostProcess.HomeDirectory}/.bun/bin:${yield* HostProcess.HomeDirectory}/.local/bin:/usr/bin:/bin`,
  };
  const runCai = (args: ReadonlyArray<string>) =>
    processes.run({
      command: "cai",
      args,
      env: caiEnv,
      timeout: "15 seconds",
      maxOutputBytes: 256 * 1024,
    });

  // Dispatch also honors drain:<host> on the Caria control issue. Never
  // interpret an unavailable control issue as an empty set of drains.
  const controlLabels = Effect.gen(function* () {
    const result = yield* processes.run({
      command: "gh",
      args: ["api", "repos/flexi767/caria/issues/1", "--jq", "[.labels[].name]"],
      env: caiEnv,
      timeout: "5 seconds",
      maxOutputBytes: 16384,
    });
    if (result.code !== 0 || result.stdoutTruncated) return null;
    return yield* decodeControlLabels(result.stdout);
  }).pipe(Effect.orElseSucceed(() => null));

  const factorySettings = Effect.fn("FleetRolloutDiagnostics.factorySettings")(function* () {
    const result = yield* runCai(["settings", "--json"]);
    if (result.code !== 0) return null;
    const { settings } = yield* decodeCaiSettings(result.stdout);
    const labels = yield* controlLabels;
    return Object.fromEntries(
      Object.keys(settings.maxRuns).map((host) => [
        host,
        {
          drain: settings.drain[host] ?? false,
          moveDrain: labels?.includes(`drain:${host}`) ?? null,
          maxRuns: settings.maxRuns[host] ?? 0,
          verifySlots: settings.verifySlots[host] ?? 1,
          ...(settings.testMemoryMb?.[host] ? { testMemoryMb: settings.testMemoryMb[host] } : {}),
          ...(settings.workerTokens?.[host] ? { workerTokens: settings.workerTokens[host] } : {}),
        },
      ]),
    );
  });

  const setFactorySetting = Effect.fn("FleetRolloutDiagnostics.setFactorySetting")(
    function* (input: FactoryHostSettingInput) {
      if (input.setting === "memoryException") {
        // This authorized RPC executes on the selected environment only. No shell or arbitrary paths.
        if (dbPath !== join(home, "userdata", "statev2.sqlite")) return null;
        const args = memoryExceptionArgs(caiEnv.HOME, input);
        if (!args) return null;
        const result = yield* processes.run({
          command: join(caiEnv.HOME, ".local", "bin", "t3-memory-exception"),
          args,
          env: caiEnv,
          timeout: "5 seconds",
          maxOutputBytes: 16384,
        });
        return result.code === 0 ? {} : null;
      }
      if (!/^[a-z0-9-]+$/.test(input.host)) return null;
      if (input.setting === "resumeMove") {
        // Only an explicit resume of the displayed move drain may cancel moves.
        const current = (yield* factorySettings())?.[input.host];
        if (!current?.moveDrain || current.drain !== input.expectedDrain) return null;
        if (current.drain) {
          const cleared = yield* runCai([
            "set",
            input.host,
            "drain",
            "off",
            "--reason",
            "T3 Code host stats",
          ]);
          if (cleared.code !== 0) return null;
        }
        const resumed = yield* processes.run({
          command: "cai",
          args: ["move-host", "--undrain", input.host],
          cwd: join(caiEnv.HOME, "dev", "caria"),
          env: caiEnv,
          timeout: "30 seconds",
          maxOutputBytes: 16384,
        });
        if (resumed.code !== 0) return null;
        const updated = yield* factorySettings();
        const host = updated?.[input.host];
        return host?.moveDrain === false && !host.drain ? updated : null;
      }
      const result = yield* runCai([
        "set",
        input.host,
        input.setting,
        typeof input.value === "boolean" ? (input.value ? "on" : "off") : String(input.value),
        "--reason",
        "T3 Code host stats",
      ]);
      if (result.code !== 0) return null;
      return yield* factorySettings();
    },
    Effect.orElseSucceed(() => null),
  );

  return FleetRolloutDiagnostics.of({
    status: status(),
    blockers: blockers().pipe(Effect.orElseSucceed(() => null)),
    factoryActivity: readFactoryActivity,
    factorySettings: factorySettings().pipe(Effect.orElseSucceed(() => null)),
    setFactorySetting,
  });
});

export const layer = Layer.effect(FleetRolloutDiagnostics, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

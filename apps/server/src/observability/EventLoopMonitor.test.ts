import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as EventLoopMonitor from "./EventLoopMonitor.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  loadavg: () => [0, 1.25, 2.5],
}));

it.effect("publishes the three OS load averages as window-labelled gauges", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 minute");

    const snapshots = yield* Metric.snapshot;
    const loads = snapshots.flatMap((snapshot) =>
      snapshot.id === "t3_host_load_average" && snapshot.type === "Gauge"
        ? [[snapshot.attributes?.window, snapshot.state.value]]
        : [],
    );
    assert.deepStrictEqual(Object.fromEntries(loads), { "1m": 0, "5m": 1.25, "15m": 2.5 });
  }).pipe(
    Effect.provide(
      EventLoopMonitor.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-event-loop-monitor-" })),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EventLoopMonitor from "./EventLoopMonitor.ts";
import { makeLagTracker } from "./EventLoopMonitor.ts";

it.effect("publishes the three OS load averages as window-labelled gauges", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 minute");

    const snapshots = yield* Metric.snapshot;
    const loads = snapshots.flatMap((snapshot) =>
      snapshot.id === "t3_host_load_average" && snapshot.type === "Gauge"
        ? [[snapshot.attributes?.window, snapshot.state.value]]
        : [],
    );
    assert.deepStrictEqual(Object.keys(Object.fromEntries(loads)), ["1m", "5m", "15m"]);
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

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.strictEqual(lag.take(35_200), 14_200);
    lag.tick(35_210);
    assert.strictEqual(lag.take(36_000), 0);
  });
});

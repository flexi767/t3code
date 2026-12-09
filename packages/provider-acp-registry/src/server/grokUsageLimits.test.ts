import { describe, expect, it } from "vite-plus/test";

import { grokUsageResponseToLimits, isGrokCli } from "./grokUsageLimits.ts";

const checkedAt = "2026-12-10T00:00:00.000Z";
const period = {
  type: "USAGE_PERIOD_TYPE_WEEKLY",
  start: "2026-12-09T19:56:41.728+00:00",
  end: "2026-12-16T19:56:41.728+00:00",
};

describe("Grok plan limit", () => {
  it("reads the weekly credit percentage and its reset", () => {
    expect(
      grokUsageResponseToLimits(
        { config: { creditUsagePercent: 1, currentPeriod: period } },
        checkedAt,
      ).windows,
    ).toEqual([
      {
        id: "grok_subscription",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 1,
        resetsAt: "2026-12-16T19:56:41.728Z",
        windowDurationMins: 10_080,
      },
    ]);
  });

  it("reports an omitted percentage as unused only inside a valid period", () => {
    const windows = (currentPeriod: typeof period) =>
      grokUsageResponseToLimits({ config: { currentPeriod } }, checkedAt).windows;
    expect(windows(period).map((window) => window.usedPercent)).toEqual([0]);
    expect(windows({ ...period, start: period.end })).toEqual([]);
    expect(windows({ ...period, end: "2026-02-30T00:00:00.000Z" })).toEqual([]);
  });

  it("recognises only a local Grok CLI", () => {
    expect(isGrokCli({ source: "local", commandPath: "/Users/v/.grok/bin/grok" })).toBe(true);
    expect(isGrokCli({ source: "local", commandPath: "/usr/bin/not-grok" })).toBe(false);
    expect(isGrokCli({ source: "registry", commandPath: "grok" })).toBe(false);
  });
});

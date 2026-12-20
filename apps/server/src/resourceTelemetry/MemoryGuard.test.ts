import { describe, expect, it } from "vite-plus/test";
import { memoryExceptionArgs } from "../diagnostics/FleetRolloutDiagnostics.ts";
import { holdReason } from "./MemoryGuard.ts";
const state = {
  time: 100,
  enforcing: true,
  warnGib: 20,
  hardGib: 28,
  exceptions: [],
  peaks: [],
  events: [],
  pressureHold: false,
  fast: true,
  cooldowns: { "factory/agent/issue-sf-42": 135 },
};
describe("Factory memory admission", () => {
  it("blocks only the affected project and issue, including its retry", () => {
    expect(holdReason(state, 110, "factory", "agent/issue-sf-42-try2")).toContain("Retry after");
    expect(holdReason(state, 110, "other", "agent/issue-sf-42")).toBeUndefined();
    expect(holdReason(state, 135, "factory", "agent/issue-sf-42")).toBeUndefined();
  });
  it("releases stale or observation-only pressure holds", () => {
    const pressure = { ...state, pressureHold: true };
    expect(holdReason(pressure, 101, "other", "agent/issue-1")).toContain("paused");
    expect(holdReason(pressure, 146, "other", "agent/issue-1")).toBeUndefined();
    expect(
      holdReason({ ...pressure, enforcing: false }, 101, "other", "agent/issue-1"),
    ).toBeUndefined();
  });
});

it("limits maintenance commands to a single PID or named checkout", () => {
  const input = {
    setting: "memoryException" as const,
    target: "dev/rawrust",
    minutes: 60,
    gib: 36,
  };
  expect(memoryExceptionArgs("/home/v", input)).toEqual([
    "--project",
    "/home/v/dev/rawrust",
    "--gib",
    "36",
    "--minutes",
    "60",
  ]);
  for (const target of ["..", "/", "dev/../etc", "11;rm", "--remove", "dev/rawrust/child"])
    expect(memoryExceptionArgs("/home/v", { ...input, target })).toBeNull();
  expect(memoryExceptionArgs("/home/v", { ...input, minutes: 1441 })).toBeNull();
  expect(memoryExceptionArgs("/home/v", { ...input, target: "123", minutes: 0, gib: 0 })).toEqual([
    "--pid",
    "123",
    "--remove",
  ]);
});

it("observes predictions until enabled and ignores stale or unrelated budgets", () => {
  const resources = {
    independent: true,
    enforceBudgets: false,
    total: 1024,
    available: 100,
    cpu: 20,
    free: 4000,
    hourly: [],
    daily: [],
    projects: { rawrust: { used: 900, budget: 768, estimate: 512, count: 7, slots: 0 } },
    incidents: [],
    diskHours: null,
    diskRisk: false,
    workerMib: 930,
    workers: 0,
  };
  const active = { ...state, resources: { ...resources, enforceBudgets: true } };
  expect(holdReason({ ...state, resources }, 110, "rawrust", "test")).toBeUndefined();
  expect(holdReason(active, 110, "RawRust", "test")).toContain("paused");
  expect(holdReason(active, 110, "caria", "test")).toBeUndefined();
  expect(holdReason(active, 146, "rawrust", "test")).toBeUndefined();
  expect(
    holdReason(
      { ...active, resources: { ...active.resources, diskRisk: true } },
      110,
      "caria",
      "test",
    ),
  ).toContain("paused");
});

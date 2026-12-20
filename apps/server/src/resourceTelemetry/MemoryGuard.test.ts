import { describe, expect, it } from "vite-plus/test";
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

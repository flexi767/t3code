import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { UsageDay } from "@t3tools/contracts/usage";
import { assert, it } from "vite-plus/test";

import { reusableFactoryUsage, selectFactoryThreads } from "./HostStatusSnapshot.ts";

it("keeps live and pending threads and both attempts when a checked-out attempt remains", () => {
  const thread = (
    id: string,
    branch: string,
    worktreePath: string | null,
    status = "completed",
  ) => ({
    id,
    projectId: "project",
    branch,
    worktreePath,
    status,
    pendingRuntimeRequest: null,
  });
  const result = selectFactoryThreads(
    [
      thread("first", "agent/issue-1", "/old-path"),
      thread("retry", "agent/issue-1-try2", "/kept-path"),
      thread("failed-start", "agent/issue-1-try2", null, "failed"),
      thread("gone", "agent/issue-2", "/old-path"),
      thread("live", "agent/issue-3", null, "running"),
      { ...thread("pending", "agent/issue-4", null), pendingRuntimeRequest: {} },
      thread("finished-supervisor", "supervisor/scan", null),
    ],
    new Set(["/kept-path"]),
  );
  assert.deepEqual(
    result.selected.map(({ id }) => id),
    ["first", "retry", "failed-start", "live", "pending"],
  );
  assert.deepEqual(result.omittedIssueBranches, ["project/agent/issue-2"]);
});

it("reuses one reading for the same reporting day and complete thread scope", () => {
  const day = UsageDay.make("2026-12-04");
  const otherDay = UsageDay.make("2026-12-05");
  const first = ThreadId.make("one");
  const second = ThreadId.make("two");
  const third = ThreadId.make("three");
  const readAt = "2026-12-04T20:00:00.000Z";
  const at = Date.parse(readAt);
  const cached = { day, threadIds: new Set([first, second]), readAt };

  assert.isTrue(reusableFactoryUsage(cached, day, [second, first], at + 60_000));
  assert.isFalse(reusableFactoryUsage(cached, day, [first], at + 60_000));
  assert.isFalse(reusableFactoryUsage(cached, day, [first, third], at + 60_000));
  assert.isFalse(reusableFactoryUsage(cached, otherDay, [first, second], at + 60_000));
  assert.isFalse(reusableFactoryUsage(cached, day, [first, second], at + 120_000));
  assert.isFalse(reusableFactoryUsage(cached, day, [first, second], at - 1));
});

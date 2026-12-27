import { environmentCatalog } from "../../connection/catalog";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { formatNumericDateTime } from "../../timestampFormat";
import { visibleClock } from "../../lib/visibleClock";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostStats, type HostProvidersByEnvironment } from "./SidebarHostStats";

import { RegistryContext } from "@effect/atom-react";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { sessionUsageAtom } from "../../state/sessionUsage";
import { environmentThreadShells } from "../../state/threads";

const threads = [
  {
    environmentId: "s",
    id: "running",
    title: "Verify a patch",
    worktreePath: "/home/ubuntu/.t3/worktrees/caria/agent-issue-51-abc",
    modelSelection: { instanceId: "antigravity", model: "ag-current" },
    runtime: {
      status: "running",
      activeRunId: "run-2",
      activityStartedAt: "2026-12-03T19:02:00Z",
    },
    workflowRun: {
      environmentId: "r",
      runId: "workflow-1",
      workflow: "CI",
      step: "Verify",
    },
  },
  {
    environmentId: "s",
    id: "worker-52",
    title: "Idle worker",
    worktreePath: "/home/ubuntu/.t3/worktrees/caria/agent-issue-52-abc",
    modelSelection: { instanceId: "antigravity", model: "ag-current" },
  },
  {
    environmentId: "r",
    id: "needs-input",
    title: "Decide database migration",
    runtime: {
      status: "waiting",
      activeRunId: "run-1",
      activityStartedAt: "2026-12-03T19:00:00Z",
    },
  },
  {
    environmentId: "k",
    id: "stale",
    title: "Stale activity",
    runtime: { status: "running", activeRunId: "run-3" },
  },
];

const blockers = [
  {
    runId: "run-1",
    threadId: "needs-input",
    title: "Decide database migration",
    status: "waiting",
    startedAt: "2026-12-03T19:00:00Z",
    requestedAt: "2026-12-03T19:00:00Z",
  },
];
function resources(id: string) {
  return {
    ...(id === "r"
      ? {
          memoryGuard: {
            time: Date.parse("2026-12-03T19:17:00Z") / 1000,
            enforcing: true,
            warnGib: 24,
            hardGib: 32,
            fast: false,
            pressureHold: false,
            exceptions: [],
            peaks: [],
            events: [],
            cooldowns: {},
            resources: {
              independent: true,
              enforceBudgets: false,
              total: 16000000,
              available: 10000000,
              cpu: 21,
              free: 100000000,
              hourly: [{ at: 100, cpu: 21, ram: 6000000, swap: 0, free: 100000000 }],
              daily: [{ at: 0, cpu: 41, ram: 8000000, swap: 0, free: 100000000 }],
              incidents: [],
              diskHours: null,
              diskRisk: false,
              workerMib: 930,
              workers: 3,
              projects: {
                caria: { used: 2000000, budget: 8000000, estimate: 2000000, count: 12, slots: 3 },
              },
            },
          },
        }
      : {}),
    totalMemoryBytes: 16 * 1024 ** 3,
    availableMemoryBytes: 10 * 1024 ** 3,
    cpuUtilization: 0.21,
    diskFreeBytes: 100 * 1024 ** 3,
    ...(id === "m3"
      ? {}
      : {
          cpuLoadAverage: {
            ...(id !== "r" ? { oneMinute: 3.25 } : {}),
            fiveMinutes: 2.5,
            fifteenMinutes: 1.75,
          },
        }),
    rollout: {
      version: "1.2.3-preview.20261205.5",
      phase: "verifying",
      startedAt: Date.parse("2026-12-03T19:16:00Z"),
    },
  };
}
const settings = {
  m5: { drain: false, moveDrain: true, maxRuns: 6, verifySlots: 3 },
  r: { drain: false, moveDrain: false, maxRuns: 8, verifySlots: 3 },
};
const activity = {
  fleet: {
    sampledAt: "2026-12-03T19:17:00Z",
    landed: 6,
    failed: 2,
    linksAvailable: true,
    mainRed: [{ project: "caria", since: "2026-12-03T19:00:00Z" }],
    hosts: [
      {
        host: "r",
        agents: 2,
        maxRuns: 5,
        verifies: 1,
        slots: 3,
        seenAt: "2026-12-03T19:16:00Z",
        stale: false,
      },
    ],
    queues: [
      {
        name: "caria/main",
        depth: 2,
        completed: 6,
        window: 2,
        batchLimit: 4,
        groups: [
          {
            at: "2026-12-03T19:00:00Z",
            issues: [
              { project: "caria", issue: 48 },
              { project: "caria", issue: 49 },
            ],
          },
        ],
        entries: [
          {
            position: 1,
            project: "caria",
            issue: 50,
            batchPositions: [1, 2],
            verification: { startedAt: "2026-12-03T19:15:00Z", host: "m5" },
            host: "s",
            state: "verifying",
            enteredAt: "2026-12-03T19:05:00Z",
            estimateMs: null,
          },
          {
            position: 2,
            project: "caria",
            issue: 52,
            host: "r",
            state: "waiting",
            enteredAt: "2026-12-03T19:06:00Z",
            estimateMs: 600000,
          },
        ],
      },
    ],
    alerts: [
      {
        at: "2026-12-03T19:06:00Z",
        source: "http-probe",
        host: "s",
        decision: "triggered",
        threadId: "responder-thread",
      },
      {
        at: "2026-12-03T19:07:00Z",
        source: "http-probe",
        host: "s",
        decision: "cooldown",
        threadId: null,
      },
    ],
  },
  version: 1,
  supervisors: [{ host: "s", threadId: "running" }],
  running: [
    {
      kind: "verify",
      host: "s",
      issue: 51,
      project: "caria",
      startedAt: "2026-12-03T19:03:00Z",
    },
    {
      kind: "landing",
      host: "r",
      issue: 52,
      project: "caria",
      startedAt: "2026-12-03T19:04:00Z",
      queue: { position: 3, enteredAt: "2026-12-03T19:06:00Z" },
    },
  ],
  waitingLandings: [
    {
      host: "s",
      pid: 3,
      issue: 53,
      project: "caria",
      waitingSince: "2026-12-03T19:12:00Z",
    },
    {
      host: "s",
      pid: 4,
      issue: 54,
      project: "sf",
      waitingSince: null,
      waitMs: 90_000,
    },
  ],
  failures: [
    {
      kind: "verify",
      host: "s",
      id: "verify-1",
      issue: 42,
      project: "caria",
      at: "2026-12-03T19:02:00Z",
    },
    {
      kind: "landing",
      host: "r",
      id: "42-a",
      endEventId: "00000000-0000-4000-8000-000000000004",
      issue: 42,
      project: "sf",
      at: "2026-12-03T19:03:00Z",
      durationMs: 302_000,
      failureReason: "push refused",
    },
    {
      kind: "verify",
      host: "r",
      id: "manual-verify",
      issue: null,
      project: "sf",
      at: "2026-12-03T19:03:00Z",
      durationMs: 25_600,
      failureReason: "test failure",
      failedCheck: "src/a11y.test.ts",
      tree: "53b213fbab",
      scope: "full",
    },
  ],
};
const usage = {
  threadUsage: [
    {
      threadId: "running",
      costUsd: 12.36,
      unpricedRecords: 1,
      unsplitCostUsd: 0,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 20,
      },
      categoryCostUsd: { input: 1, output: 11.36, cacheRead: 0, cacheWrite: 0 },
    },
  ],
};
function hostRegistry() {
  const ids = ["r", "s", "k", "r2", "j", "m3", "m5"].map((id) => EnvironmentId.make(id));
  const seeds: Array<readonly [Atom.Atom<unknown>, unknown]> = [
    // Keep live catalog discovery from replacing these presentations while the menu is open.
    [environmentCatalog.catalogAtom, AsyncResult.success({ isReady: true, entries: new Map() })],
    [
      environmentPresentations.presentationsAtom,
      new Map(
        ids.map((id) => [
          id,
          {
            entry: { target: { _tag: "RelayConnectionTarget", label: id.toUpperCase() } },
            connection: { phase: id === "j" || id === "k" ? "offline" : "connected" },
          },
        ]),
      ),
    ],
    [
      environmentPresentations.presentationsWithProvidersAtom,
      new Map([
        [
          "r",
          {
            entry: { target: { label: "R" } },
            serverConfig: {
              providers: [
                {
                  enabled: true,
                  installed: true,
                  driver: "claudeAgent",
                  instanceId: "claudeAgent",
                  auth: { status: "authenticated" },
                  usageLimits: {
                    checkedAt: "2026-12-03T19:16:00Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 82,
                        resetsAt: "2026-12-03T21:00:00Z",
                      },
                      {
                        id: "seven_day",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 27,
                        resetsAt: "2026-12-05T22:29:00Z",
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ]),
    ],
    [environmentSummaries.machineByIdAtom, new Map([["m5", "laptop"]])],
    [environmentThreadShells.threadShellsAtom, threads],
    ...ids.flatMap((environmentId) => {
      const request = { environmentId, input: {} };
      return [
        [
          environmentSession.sessionStateAtom(environmentId),
          AsyncResult.success({
            authenticated: true,
            scopes: ["diagnostics:read", "environment:maintain"],
          }),
        ],
        [
          serverEnvironment.fleetRolloutBlockers(request),
          AsyncResult.success(environmentId === "r" ? blockers : []),
        ],
        [
          serverEnvironment.liveHostResources(request),
          AsyncResult.success(resources(environmentId)),
        ],
        [
          sessionUsageAtom(environmentId),
          AsyncResult.success(environmentId === "s" ? usage : null),
        ],
      ] as const;
    }),
    [
      serverEnvironment.factoryHostActivity({
        environmentId: EnvironmentId.make("r"),
        input: {},
      }),
      AsyncResult.success(activity),
    ],
    [
      serverEnvironment.factoryHostSettings({
        environmentId: EnvironmentId.make("r"),
        input: {},
      }),
      AsyncResult.success(settings),
    ],
  ];
  const registry = AtomRegistry.make({
    initialValues: seeds.map(([atom, value]) => [atom, value, { skipInitialRun: true }] as const),
  });
  for (const [atom] of seeds) registry.mount(atom);
  return registry;
}

describe("SidebarHostStats", () => {
  it("keeps a stale guard warning inside the stats button and beside the popup title", async () => {
    using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T19:17");
    using _clock = vi
      .spyOn(visibleClock(secondTick, window), "getSnapshot")
      .mockReturnValue(Date.parse("2026-12-03T19:17:46Z"));
    const registry = hostRegistry();
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext value={registry}>
        <SharedTooltipProvider>
          <SidebarProvider>
            <SidebarMenu>
              <SidebarHostStats providersByEnvironment={new Map()} />
            </SidebarMenu>
          </SidebarProvider>
        </SharedTooltipProvider>
      </RegistryContext>,
    );
    const button = screen.getByRole("button", { name: "Host stats" });
    const warning = button.getByRole("alert");
    await expect.element(warning).toHaveTextContent("R · Stale");
    const bounds = button.element().getBoundingClientRect();
    const badge = warning.element().getBoundingClientRect();
    expect(badge.right).toBeLessThanOrEqual(bounds.right);
    expect(badge.top).toBeGreaterThanOrEqual(bounds.top);
    await userEvent.click(button);
    const popup = page.getByRole("dialog", { name: "Host stats" });
    await expect.element(popup.getByRole("alert")).toHaveTextContent("R · Stale");
    const quota = popup.getByRole("img", { name: /Weekly · 73%/ });
    await expect.element(quota).toHaveTextContent("73%↻ 2d 3h 12m");
    expect(quota.element().getAttribute("aria-label")).not.toContain("Session");
  });

  it("opens stats and links an exact rollout blocker back to its thread", async () => {
    const providersByEnvironment: HostProvidersByEnvironment = new Map([
      [
        "s",
        new Map([
          [
            "antigravity",
            {
              instanceId: ProviderInstanceId.make("antigravity"),
              driverKind: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity",
              enabled: true,
              models: [{ slug: "ag-current", name: "Neon", isCustom: false, capabilities: null }],
            },
          ],
        ]),
      ],
    ]);
    using _clock = vi
      .spyOn(visibleClock(secondTick, window), "getSnapshot")
      .mockReturnValue(Date.parse("2026-12-03T19:17:00Z"));
    const registry = hostRegistry();
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext value={registry}>
        <SharedTooltipProvider>
          <SidebarProvider>
            <SidebarMenu>
              <SidebarHostStats providersByEnvironment={providersByEnvironment} />
            </SidebarMenu>
          </SidebarProvider>
        </SharedTooltipProvider>
      </RegistryContext>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Host stats" }));
    const popup = page.getByRole("dialog", { name: "Host stats" });
    await vi.waitFor(() => {
      expect(
        popup
          .getByRole("heading", { level: 3 })
          .elements()
          .map((row) => row.textContent),
      ).toEqual(["M5", "M3", "R", "R2", "S", "K"]);
    });
    await expect.element(popup.getByText("Fleet update blocked by one turn")).toBeVisible();
    await expect.element(popup.getByText(/Waiting for your input/)).toBeVisible();
    const started = formatNumericDateTime(
      "2026-12-03T19:00:00Z",
      DEFAULT_CLIENT_SETTINGS.timestampFormat,
    );
    await expect
      .element(popup.getByText(`Waiting 17m · Started ${started.replace(", ", " ")}`))
      .toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Decide database migration" }))
      .toHaveAttribute("href", "/r/needs-input");
    await expect
      .element(popup.getByRole("link", { name: "R", exact: true }))
      .toHaveAttribute("href", "/settings/diagnostics?machine=r");
    await expect
      .element(popup.getByRole("link", { name: "R2", exact: true }))
      .toHaveAttribute("href", "/settings/diagnostics?machine=r2");
    await expect
      .element(popup.getByText("Mem 6.0/16.0 GB · 21% CPU · 100 GB disk free", { exact: true }))
      .toBeVisible();
    await expect
      .element(
        popup
          .getByText("Mem 6.0/16.0 GB · 21% CPU · Load 3.25 / 2.50 / 1.75 · 100 GB disk free", {
            exact: true,
          })
          .first(),
      )
      .toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Verify a patch", exact: true }))
      .toHaveAttribute("href", "/s/running");
    const runningRow = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Verify a patch", exact: true }),
    });
    await expect.element(runningRow.getByText("N", { exact: true })).toBeVisible();
    await expect.element(runningRow.getByText("≥$12", { exact: true })).toBeVisible();
    const dateTime = (iso: string) =>
      formatNumericDateTime(iso, DEFAULT_CLIENT_SETTINGS.timestampFormat).replace(", ", " ");
    await expect
      .element(popup.getByText(`15m · started ${dateTime("2026-12-03T19:02:00Z")}`))
      .toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "CI · Verify" }))
      .toHaveAttribute("href", "/workflows?env=r&run=workflow-1");
    await expect
      .element(popup.getByText("1.2.3-preview.20261205.5 · Verifying server 1m").first())
      .toBeVisible();
    await expect.element(popup.getByText("No fleet update blockers")).not.toBeInTheDocument();
    await expect.element(popup.getByText("Stale activity")).not.toBeInTheDocument();
    await expect.element(popup.getByText("Disconnected", { exact: true })).toBeVisible();
    await expect.element(popup.getByRole("link", { name: "K", exact: true })).toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "J", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(popup.getByRole("link", { name: "Supervisor · Verify a patch" }))
      .toHaveAttribute("href", "/s/running");
    await expect
      .element(popup.getByRole("link", { name: "Verify running · caria #51" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/machines#host-s");
    const verifyRow = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Verify running · caria #51" }),
    });
    await expect.element(verifyRow.getByText("N", { exact: true })).toBeVisible();
    await expect.element(verifyRow.getByText("≥$12", { exact: true })).toBeVisible();
    await expect
      .element(
        popup.getByText("Mem 6.0/16.0 GB · 21% CPU · Load – / 2.50 / 1.75 · 100 GB disk free"),
      )
      .toBeVisible();
    await expect
      .element(popup.getByText(`14m · started ${dateTime("2026-12-03T19:03:00Z")}`))
      .toBeVisible();
    await expect
      .element(popup.getByText(`13m · started ${dateTime("2026-12-03T19:04:00Z")}`))
      .toBeVisible();
    await expect
      .element(
        popup.getByRole("link", {
          name: `Queue #3 · 11m · in line since ${dateTime("2026-12-03T19:06:00Z")}`,
        }),
      )
      .toHaveAttribute("href", "https://sf.topkoli.com/queue");
    await expect
      .element(popup.getByRole("link", { name: "Landing waiting · caria #53" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/machines#host-s");
    await expect
      .element(popup.getByText(`5m · waiting since ${dateTime("2026-12-03T19:12:00Z")}`))
      .toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Landing running · caria #52" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/machines#host-r");
    await userEvent.click(popup.getByRole("tab", { name: "Capacity" }));
    await expect.element(popup.getByText("2 / 5", { exact: true })).toBeVisible();
    await userEvent.click(popup.getByRole("tab", { name: "Alerts" }));
    await expect
      .element(popup.getByRole("link", { name: "Open thread" }))
      .toHaveAttribute("href", "/r/responder-thread");
    await expect.element(popup.getByText("cooldown")).toBeVisible();
    await userEvent.click(popup.getByRole("tab", { name: "Landings" }));
    await expect
      .element(popup.getByRole("link", { name: "Landing queue" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/queue");
    await expect.element(popup.getByText(/Behind caria/)).not.toBeInTheDocument();
    await expect.element(popup.getByText(/Estimated wait 10m/)).not.toBeInTheDocument();
    await expect
      .element(popup.getByText(/m5 · verifying 2m 0s · Time in queue 12m 0s/))
      .toBeVisible();
    await expect.element(popup.getByText("Waiting for a slot")).toBeVisible();
    await expect.element(popup.getByText("sf #54 · s · 1m 30s")).toBeVisible();
    await expect.element(popup.getByText(/caria main red \d+ min/)).toBeVisible();
    await expect.element(popup.getByText(/In batch #1/)).toBeVisible();
    await expect.element(popup.getByText("Batch limit 4")).toBeVisible();
    await expect.element(popup.getByText("Batch size 2 · caria #50, caria #52")).toBeVisible();
    await expect
      .element(popup.getByText(/^Landed together · .* · caria #48, caria #49$/))
      .toBeVisible();
    await expect.element(popup.getByText("Runners · 2 · r 2/5")).toBeVisible();
    await expect.element(popup.getByText(/^Landing running · caria #52 · r · /)).toBeVisible();
    await expect.element(popup.getByText(/ ago( · took .*)?$/)).toBeVisible();
    await userEvent.click(popup.getByRole("tab", { name: "Hosts" }));
    // The landing runs on R; its worker's thread is on S.
    const crossHostRow = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Landing running · caria #52" }),
    });
    await expect.element(crossHostRow.getByText("N", { exact: true })).toBeVisible();
    const queuedLanding = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Landing waiting · sf #54" }),
    });
    await expect.element(queuedLanding.getByText("1m 30s", { exact: true })).toBeVisible();
    await expect.element(popup.getByText("· Run run-2")).toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Failed verify · caria #42" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/verify/verify-1");
    await expect
      .element(popup.getByRole("link", { name: "Failed landing · sf #42" }))
      .toHaveAttribute(
        "href",
        "https://sf.topkoli.com/landings?selected=00000000-0000-4000-8000-000000000004",
      );
    const failedLanding = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Failed landing · sf #42" }),
    });
    const failedVerify = popup.getByRole("listitem").filter({
      has: page.getByRole("link", { name: "Failed verify · sf", exact: true }),
    });
    await vi.waitFor(() => {
      const visibleText = (element: Element) =>
        (element.textContent ?? "").replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ");
      expect(visibleText(failedLanding.element())).toContain("5m 2s · push refused");
      expect(visibleText(failedVerify.element())).toContain(
        "26s · test failure · src/a11y.test.ts · Full check · tree 53b213fbab",
      );
    });
  });

  it("drains a host and changes its agents and verifies in the Factory", async () => {
    using setFactorySetting = vi
      .spyOn(serverEnvironment.setFactoryHostSetting, "run")
      .mockReturnValue(Effect.succeed(settings));
    using _clock = vi
      .spyOn(visibleClock(secondTick, window), "getSnapshot")
      .mockReturnValue(Date.parse("2026-12-03T19:17:00Z"));
    const registry = hostRegistry();
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext value={registry}>
        <SharedTooltipProvider>
          <SidebarProvider>
            <SidebarMenu>
              <SidebarHostStats providersByEnvironment={new Map()} />
            </SidebarMenu>
          </SidebarProvider>
        </SharedTooltipProvider>
      </RegistryContext>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Host stats" }));
    const popup = page.getByRole("dialog", { name: "Host stats" });
    await expect.element(popup.getByText("move-host", { exact: true })).toBeVisible();
    await userEvent.click(popup.getByRole("button", { name: "Resume" }));
    expect(setFactorySetting).toHaveBeenLastCalledWith(registry, {
      environmentId: "r",
      input: { host: "m5", setting: "resumeMove", expectedDrain: false },
    });
    await userEvent.click(popup.getByRole("button", { name: "Drain" }));
    expect(setFactorySetting).toHaveBeenLastCalledWith(registry, {
      environmentId: "r",
      input: { host: "r", setting: "drain", value: true },
    });
    await userEvent.click(popup.getByRole("combobox", { name: "Agents" }).nth(1));
    await userEvent.click(page.getByRole("option", { name: "5", exact: true }));
    expect(setFactorySetting).toHaveBeenLastCalledWith(registry, {
      environmentId: "r",
      input: { host: "r", setting: "maxRuns", value: 5 },
    });
    await userEvent.click(popup.getByText(/Memory guard/));
    await expect.element(popup.getByText("Resource history")).toBeVisible();
    await userEvent.click(popup.getByText("7d", { exact: true }));
    await expect.element(popup.getByText("41%", { exact: true })).toBeVisible();
    await userEvent.click(popup.getByText("Temporary exception"));
    await userEvent.fill(popup.getByPlaceholder("dev/rawrust"), "dev/rawrust");
    await userEvent.click(popup.getByRole("button", { name: "Grant or extend" }));
    expect(setFactorySetting).toHaveBeenLastCalledWith(registry, {
      environmentId: "r",
      input: { setting: "memoryException", target: "dev/rawrust", gib: 36, minutes: 60 },
    });
    await userEvent.click(popup.getByRole("button", { name: "Revoke" }));
    expect(setFactorySetting).toHaveBeenLastCalledWith(registry, {
      environmentId: "r",
      input: { setting: "memoryException", target: "dev/rawrust", gib: 0, minutes: 0 },
    });
  });
});

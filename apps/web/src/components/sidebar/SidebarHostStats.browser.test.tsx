import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { formatNumericDateTime } from "../../timestampFormat";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostStats, type HostProvidersByEnvironment } from "./SidebarHostStats";

const setFactorySetting = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => setFactorySetting }));

vi.mock("../../hooks/useNowSecond", () => ({
  useNowSecond: () => Date.parse("2026-12-03T19:17:00Z"),
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentMachines: () => new Map([["m5", "laptop"]]),
  useEnvironments: () => ({
    environments: [
      { environmentId: "r", label: "R", connection: { phase: "connected" } },
      { environmentId: "s", label: "S", connection: { phase: "connected" } },
      { environmentId: "k", label: "K", connection: { phase: "offline" } },
      { environmentId: "r2", label: "R2", connection: { phase: "connected" } },
      { environmentId: "j", label: "J", connection: { phase: "offline" } },
      { environmentId: "m3", label: "M3", connection: { phase: "connected" } },
      { environmentId: "m5", label: "M5", connection: { phase: "connected" } },
    ],
  }),
}));

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShells: (enabled: boolean) =>
    enabled
      ? [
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
        ]
      : [],
}));

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      fleetRolloutBlockers: ({ environmentId }: { environmentId: string }) => environmentId,
      factoryHostActivity: ({ environmentId }: { environmentId: string }) =>
        environmentId === "r" ? "factory" : null,
      factoryHostSettings: ({ environmentId }: { environmentId: string }) =>
        environmentId === "r" ? "settings" : null,
      liveHostResources: ({ environmentId }: { environmentId: string }) =>
        environmentId === "m3"
          ? "legacy-resources"
          : environmentId === "r"
            ? "resources-5-15"
            : "resources",
    },
  };
});
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/sessionUsage", () => ({
  sessionUsageAtom: (environmentId: string) => `usage:${environmentId}`,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (source: string | null) => ({
    data:
      source === "r"
        ? [
            {
              runId: "run-1",
              threadId: "needs-input",
              title: "Decide database migration",
              status: "waiting",
              startedAt: "2026-12-03T19:00:00Z",
              requestedAt: "2026-12-03T19:00:00Z",
            },
          ]
        : source === "s"
          ? []
          : source === "resources" || source === "resources-5-15" || source === "legacy-resources"
            ? {
                totalMemoryBytes: 16 * 1024 ** 3,
                availableMemoryBytes: 10 * 1024 ** 3,
                cpuUtilization: 0.21,
                diskFreeBytes: 100 * 1024 ** 3,
                ...(source === "legacy-resources"
                  ? {}
                  : {
                      cpuLoadAverage: {
                        ...(source === "resources" ? { oneMinute: 3.25 } : {}),
                        fiveMinutes: 2.5,
                        fifteenMinutes: 1.75,
                      },
                    }),
                rollout: {
                  version: "1.2.3-preview.20261205.5",
                  phase: "verifying",
                  startedAt: Date.parse("2026-12-03T19:16:00Z"),
                },
              }
            : source === "settings"
              ? {
                  m5: { drain: true, maxRuns: 6, verifySlots: 3 },
                  r: { drain: false, maxRuns: 8, verifySlots: 3 },
                }
              : source === "factory"
                ? {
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
                  }
                : source === "usage:s"
                  ? {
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
                    }
                  : null,
    dataUpdatedAt: 1,
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));

describe("SidebarHostStats", () => {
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
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <SidebarMenu>
            <SidebarHostStats providersByEnvironment={providersByEnvironment} />
          </SidebarMenu>
        </SidebarProvider>
      </SharedTooltipProvider>,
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
    setFactorySetting.mockClear();
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <SidebarMenu>
            <SidebarHostStats providersByEnvironment={new Map()} />
          </SidebarMenu>
        </SidebarProvider>
      </SharedTooltipProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Host stats" }));
    const popup = page.getByRole("dialog", { name: "Host stats" });
    await expect.element(popup.getByRole("button", { name: "Resume" })).toBeVisible();
    await userEvent.click(popup.getByRole("button", { name: "Drain" }));
    expect(setFactorySetting).toHaveBeenLastCalledWith({
      environmentId: "r",
      input: { host: "r", setting: "drain", value: true },
    });
    await userEvent.click(popup.getByRole("combobox", { name: "Agents" }).nth(1));
    await userEvent.click(page.getByRole("option", { name: "5", exact: true }));
    expect(setFactorySetting).toHaveBeenLastCalledWith({
      environmentId: "r",
      input: { host: "r", setting: "maxRuns", value: 5 },
    });
  });
});

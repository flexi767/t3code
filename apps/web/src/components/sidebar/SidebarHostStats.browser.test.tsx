import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { formatNumericDateTime } from "../../timestampFormat";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostStats } from "./SidebarHostStats";

vi.mock("../../hooks/useNowSecond", () => ({
  useNowSecond: () => Date.parse("2026-12-03T19:17:00Z"),
}));

vi.mock("../../state/environments", () => ({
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
                      issue: 42,
                      project: "sf",
                      at: "2026-12-03T19:03:00Z",
                    },
                  ],
                }
              : null,
    isPending: false,
    error: null,
  }),
}));

describe("SidebarHostStats", () => {
  it("opens stats and links an exact rollout blocker back to its thread", async () => {
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <SidebarMenu>
            <SidebarHostStats />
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
      ).toEqual(["M5", "M3", "R", "S", "R2", "K"]);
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
    await expect.element(popup.getByText("· Run run-2")).toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Failed verify · caria #42" }))
      .toHaveAttribute("href", "https://sf.topkoli.com/verify/verify-1");
    await expect
      .element(popup.getByRole("link", { name: "Failed landing · sf #42" }))
      .toHaveAttribute(
        "href",
        "https://sf.topkoli.com/landings?host=r&issue=42&project=sf&result=failed&landing=42-a",
      );
  });
});

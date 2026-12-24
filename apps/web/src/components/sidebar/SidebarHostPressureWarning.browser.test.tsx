import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  threads: [] as Array<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "title" | "latestRun" | "issues"> & {
      runtime: Pick<NonNullable<EnvironmentThreadShell["runtime"]>, "status" | "activityStartedAt">;
    }
  >,
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  shell: null as object | null,
  openHandoff: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useThreadShells: () => (state.shell === null ? state.threads : [state.shell]),
}));
vi.mock("../../hooks/useNowSecond", () => ({
  useNowSecond: () => Date.parse("2026-12-03T15:40:00Z"),
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.threads = [];
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { threadHandoffBlocked: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

const warning = (
  <SidebarMenu>
    <SidebarHostPressureWarning />
  </SidebarMenu>
);

const idleShell = {
  environmentId: EnvironmentId.make("cups"),
  id: ThreadId.make("cups-thread"),
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
};

describe("SidebarHostPressureWarning", () => {
  it("names the strained machine on the icon and in the details", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups mem:n/a cpu:n/a" });
    expect(trigger.element().textContent).toBe("");
    await trigger.click();
    await expect
      .element(page.getByRole("heading", { name: "cups is under pressure" }))
      .toBeVisible();
    await expect.element(page.getByRole("group", { name: "Dismiss notice" })).toBeVisible();
  });

  it("collapses strained machines into one notice listing each", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" }, vps: {} });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen
      .getByRole("button", { name: "cups mem:n/a cpu:n/a · nucbox mem:n/a cpu:n/a" })
      .click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("cups", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("nucbox", { exact: true })).toBeVisible();
    expect(dialog.getByText("vps", { exact: true }).elements()).toHaveLength(0);
  });

  it("shows measured pressure and every running issue on the affected host", async () => {
    setup({
      cups: {
        memory: "severe",
        cpu: "severe",
        io: "severe",
        severeSince: {
          cpu: Date.parse("2026-12-03T15:10:00Z"),
          io: Date.parse("2026-12-03T15:35:00Z"),
        },
        measurements: {
          memoryUsedBytes: 12 * 1024 ** 3,
          memoryTotalBytes: 16 * 1024 ** 3,
          memoryStalledPercent: 2,
          agentMemoryStalledPercent: 30,
          cpuLoadOne: 13.5,
          cpuCount: 8,
          cpuBusyPercent: 98,
          cpuWaitingPercent: 75,
          ioStalledPercent: 60,
          diskTotalBytes: null,
        },
      },
      nucbox: {},
    });
    const running = {
      environmentId: EnvironmentId.make("cups"),
      id: ThreadId.make("cups-other-thread"),
      title: "Verify rollout",
      runtime: { status: "running" as const, activityStartedAt: "2026-12-03T15:03:00Z" },
      latestRun: null,
      issues: [
        {
          tracker: IssueTrackerKind.make("github"),
          host: "github.com",
          scope: "flexi767/t3code",
          key: "42",
          projectId: ProjectId.make("t3code"),
          url: "https://github.com/flexi767/t3code/issues/42",
          source: "agent" as const,
          linkedAt: "2026-12-03T15:03:00Z",
          displayKey: "#42",
          title: "Rollout verification",
        },
      ],
    };
    state.threads = [
      running,
      { ...running, id: ThreadId.make("cups-thread"), title: "Build release", issues: [] },
      {
        ...running,
        id: ThreadId.make("remote-thread"),
        environmentId: EnvironmentId.make("nucbox"),
        title: "Other host",
      },
      {
        ...running,
        id: ThreadId.make("waiting-thread"),
        title: "Waiting for input",
        runtime: { ...running.runtime, status: "waiting" },
      },
    ];
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups mem:12.0 GB cpu:13.5" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Memory pressure")).toBeVisible();
    await expect.element(dialog.getByText(/Agents fully stalled on memory 30%/)).toBeVisible();
    await expect.element(dialog.getByText("CPU contention")).toBeVisible();
    await expect.element(dialog.getByText("Storage I/O stalls")).toBeVisible();
    await expect.element(dialog.getByText(/75%.*waiting for CPU/)).toBeVisible();
    await expect.element(dialog.getByText(/60%.*waiting on I\/O/)).toBeVisible();
    await expect.element(dialog.getByText(/Severe since.*30m/)).toBeVisible();
    await expect.element(dialog.getByText(/Severe since.*5m/)).toBeVisible();
    await expect.element(dialog.getByText("2 agents running")).toBeVisible();
    await expect.element(dialog.getByText("Verify rollout")).toBeVisible();
    await expect.element(dialog.getByText("Build release")).toBeVisible();
    await expect
      .element(dialog.getByText(/flexi767\/t3code#42.*Rollout verification/))
      .toBeVisible();
    expect(dialog.getByText(/Started.*37m/).elements()).toHaveLength(2);
    expect(dialog.getByText("Other host").elements()).toHaveLength(0);
    expect(dialog.getByText("Waiting for input").elements()).toHaveLength(0);
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups mem:n/a cpu:n/a" });
    await trigger.click();
    await page.getByRole("button", { name: "Until it clears" }).click();
    await expect.element(trigger).not.toBeInTheDocument();

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarProvider key="returned">{warning}</SidebarProvider>);
    await expect.element(trigger).toBeVisible();
  });

  it("leaves out a disconnected machine's last reading", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" } }, ["nucbox"]);
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await expect
      .element(screen.getByRole("button", { name: "cups mem:n/a cpu:n/a", exact: true }))
      .toBeVisible();
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups mem:n/a cpu:n/a" }).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }, true],
    [
      "a subagent still works after the turn",
      { source: {}, pendingBackgroundTasks: [{ kind: "subagent" }] },
      true,
    ],
    // An older host hides a held follow-up and never sends `handoffBlocked`.
    ["the host does not report what blocks a move", { source: {} }, false],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked, reports) => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, ...blocked };
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: { threadHandoffBlocked: reports } },
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups mem:n/a cpu:n/a" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Move", exact: true }))
      .not.toBeInTheDocument();
  });
});

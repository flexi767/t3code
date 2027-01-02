import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const move = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: vi.fn(() => null),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const enabled = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, threadGroupsEnabledAtom: () => enabled },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      listedThreadGroupsAtom: Atom.make([{ id: "target", name: "Engineering" }]),
    },
  };
});
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      if ("group" in input) move(input);
      else persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

import * as Atom from "effect/reactivity/Atom";
import { previewThreads } from "@t3tools/client-runtime/thread-row-preview-threads";
import { environmentThreadShells } from "../../state/threads";
import { useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { useThreadShell } from "../../state/entities";
import { ThreadGroupDialogHost } from "../ThreadGroupDialog";
import { ChatHeader } from "./ChatHeader";
import { OpenThreadTabs } from "./OpenThreadTabs";
import { createSavedThreadTabs } from "../../state/openThreadTabs";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import appCss from "../../index.css?inline";

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentLabel: () => "m5",
  useEnvironmentMachine: () => "server" as const,
}));

function header(title: string, originTitle: string | null = null) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={originTitle}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("moves the current thread by its group and creates a group from the plus button", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("environment"),
    id: ThreadId.make("thread"),
  });
  const group = { id: "current", name: "Factory" };
  const ui = () => (
    <>
      <div style={{ width: 950 }}>{header("Release", "Parent")}</div>
      <ThreadGroupDialogHost />
    </>
  );
  vi.mocked(useThreadShell).mockReturnValue({ ...thread, group });
  try {
    await using screen = await render(ui());
    const title = screen.getByRole("heading").element().getBoundingClientRect();
    const chip = screen.getByRole("button", { name: "Factory" }).element().getBoundingClientRect();
    const parent = screen.getByRole("button", { name: "Parent" }).element().getBoundingClientRect();
    expect(title.right).toBeLessThanOrEqual(chip.left);
    expect(chip.right).toBeLessThan(parent.left);
    await screen.getByRole("button", { name: "Factory" }).click();
    await page.getByRole("button", { name: "Engineering" }).click();
    expect(move).toHaveBeenCalledWith({
      threadId: thread.id,
      expectedGroup: group,
      group: { id: "target", name: "Engineering" },
    });
    vi.mocked(useThreadShell).mockReturnValue({ ...thread, group: null });
    await screen.rerender(
      <>
        {header("Ungrouped")}
        <ThreadGroupDialogHost />
      </>,
    );
    await screen.getByRole("button", { name: "Add to group" }).click();
    await page.getByRole("textbox", { name: "Group name" }).fill("Operations");
    await page.getByRole("button", { name: "Create group" }).click();
    expect(move).toHaveBeenCalledWith({
      threadId: thread.id,
      expectedGroup: null,
      group: { id: expect.any(String), name: "Operations" },
    });
  } finally {
    vi.mocked(useThreadShell).mockReturnValue(null);
  }
});

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});

it("updates tab indicators without shifting titles and fits tabs before scrolling", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const environmentId = EnvironmentId.make("environment");
  const visitedAt = "2026-06-02T00:00:00.000Z";
  const samples = previewThreads({
    environmentId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    now: Date.parse(visitedAt),
    random: null,
  }).map(({ thread }) => thread);
  const shells = [0, 1, 2, 6, 3, 7].map((index) => Atom.make(samples[index]!));
  const byId = new Map(
    shells.map((shell, index) => [ThreadId.make(`benchmark-${index + 1}`), shell]),
  );
  const readShell = environmentThreadShells.threadShellAtom;
  const spy = vi
    .spyOn(environmentThreadShells, "threadShellAtom")
    .mockImplementation((ref) => byId.get(ref.threadId) ?? readShell(ref));
  stack.defer(() => spy.mockRestore());
  const [provider] = deriveProviderInstanceEntries([
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  const ui = (index: number, width: number) => {
    const threadId = ThreadId.make(`benchmark-${index}`);
    const title = `G${index} vs G2 + G3 · Factory landing benchmarks`;
    return (
      <div className="flex flex-col bg-background text-foreground" style={{ width }}>
        <header className="flex h-[var(--workspace-topbar-height)] items-center px-3">
          <ChatHeader
            activeThreadEnvironmentId={environmentId}
            activeThreadId={threadId}
            activeThreadTitle={title}
            isServerThread
            activeProject={{
              id: ProjectId.make("factory"),
              environmentId,
              title: "Factory",
              projectIcon: { kind: "monogram", text: "SF", color: "blue" },
              workspaceRoot: "/projects/factory",
              repositoryIdentity: null,
              defaultModelSelection: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              scripts: [],
            }}
            originTitle="Factory Engineering & Performance"
            originDescription={null}
            activeThreadLinkOrigin="T3 Code · j"
            onOpenOrigin={() => {}}
            rightPanelOpen={false}
            provider={provider}
            modelLabel="GPT-6.3 Astra"
          />
        </header>
        <AppAtomRegistryProvider>
          <OpenThreadTabs current={{ environmentId, threadId, title }} />
        </AppAtomRegistryProvider>
      </div>
    );
  };
  await using screen = await render(ui(1, 1150));
  for (let index = 2; index <= 6; index++) await screen.rerender(ui(index, 1150));
  await expect.element(screen.getByText("A6.3")).toBeVisible();
  await expect.element(screen.getByText("M5")).toBeVisible();
  const tab = screen.container.querySelector<HTMLElement>("[draggable=true]")!;
  const strip = tab.parentElement!;
  const buttons = Array.from(
    strip.querySelectorAll<HTMLButtonElement>("[draggable=true] > button:last-child"),
  );
  expect(buttons.map((button) => button.getAttribute("aria-description"))).toEqual([
    "Working",
    "Needs your input",
    "Done",
    "Failed",
    "Needs approval",
    null,
  ]);
  expect(buttons.map((button) => Boolean(button.querySelector("svg")))).toEqual([
    true,
    true,
    true,
    true,
    true,
    false,
  ]);
  const labelWidth = buttons[1]!.firstElementChild!.clientWidth;
  const draft = { environmentId, threadId: ThreadId.make("benchmark-2") };
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => drafts.setPrompt(draft, ""));
  drafts.setPrompt(draft, "Follow up");
  const failure = samples[6]!;
  appAtomRegistry.set(shells[3]!, {
    ...failure,
    runtime: { ...failure.runtime!, lastErrorClass: "usage_limit" },
  });
  appAtomRegistry.set(shells[0]!, { ...samples[0]!, connectionPhase: "offline" });
  await vi.waitFor(() => {
    expect(buttons[0]!.getAttribute("aria-description")).toBe("Offline");
    expect(buttons[1]!.getAttribute("aria-description")).toBe("Needs your input · Unsent draft");
    expect(buttons[1]!.querySelectorAll("svg")).toHaveLength(2);
    expect(buttons[3]!.getAttribute("aria-description")).toBe("Usage limit reached");
  });
  expect(buttons[1]!.firstElementChild!.clientWidth).toBe(labelWidth);
  drafts.setPrompt(draft, "");
  appAtomRegistry.set(shells[1]!, { ...samples[0]!, title: samples[1]!.title });
  appAtomRegistry.set(shells[2]!, { ...samples[2]!, lastVisitedAt: visitedAt });
  await vi.waitFor(() => {
    expect(buttons[1]!.getAttribute("aria-description")).toBe("Working");
    expect(buttons[2]!.hasAttribute("aria-description")).toBe(false);
  });
  expect(buttons[1]!.firstElementChild!.clientWidth).toBe(labelWidth);
  const wide = tab.clientWidth;
  expect(screen.container.querySelector("[data-parent-breadcrumb-ellipsis]")).toBeNull();
  const title = screen.getByRole("heading").element().getBoundingClientRect();
  expect(tab.getBoundingClientRect().top).toBeGreaterThanOrEqual(title.bottom);
  expect(tab.getBoundingClientRect().top - title.bottom).toBeLessThan(12);
  await screen.rerender(ui(6, 780));
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-parent-breadcrumb-ellipsis]")).not.toBeNull(),
  );
  expect(tab.clientWidth).toBeLessThan(wide);
  expect(strip.scrollWidth).toBe(strip.clientWidth);
  await screen.rerender(ui(6, 420));
  expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
  await vi.waitFor(() => expect(strip.scrollLeft).toBeGreaterThan(0));
  const wheel = (deltaY: number, ctrlKey = false) =>
    strip.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ctrlKey }),
    );
  strip.scrollLeft = 0;
  wheel(60);
  expect(strip.scrollLeft).toBe(60);
  wheel(-40);
  expect(strip.scrollLeft).toBe(20);
  wheel(60, true);
  expect(strip.scrollLeft).toBe(20);
});

it("restores tab order and selection after losing the window session without overriding links", () => {
  const key = "t3:open-thread-tabs:v2";
  const legacy = "t3:open-thread-tabs:v1";
  const index = { pathname: "/", hash: "", search: "" };
  const oldLocal = localStorage.getItem(key);
  const oldSession = sessionStorage.getItem(key);
  const oldLegacy = sessionStorage.getItem(legacy);
  try {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
    sessionStorage.setItem(legacy, JSON.stringify(["a:id:1", "b:id:1", "invalid", "a:id:1"]));
    const first = createSavedThreadTabs();
    const [a, b] = first.getSnapshot();
    expect(first.getSnapshot()).toHaveLength(2);
    first.open({ ...a!, title: "Local" });
    first.open({ ...b!, title: "Remote" });
    first.move(b!, a!);
    first.open({ ...b!, title: "Remote" });
    first.open({ ...a!, title: "Local" });
    first.reconcileSettlements(first.getSnapshot().map((tab) => ({ tab, settled: false })));
    sessionStorage.removeItem(legacy);
    sessionStorage.removeItem(key);
    const restarted = createSavedThreadTabs();
    expect(restarted.getSnapshot()).toEqual([b, a]);
    expect(restarted.startupHash(index)).toBe("#/a/id%3A1");
    expect(restarted.startupHash({ ...index, hash: "#/b/id" })).toBeNull();
    expect(restarted.startupHash({ ...index, search: "?pair=1" })).toBeNull();
    // Missing rows during reconnection must not forget a pending settlement.
    expect(restarted.reconcileSettlements([])).toEqual([]);
    expect(restarted.reconcileSettlements([{ tab: a!, settled: true }])).toEqual([a]);
    expect(restarted.startupHash(index)).toBe("#/b/id%3A1");
    sessionStorage.removeItem(key);
    expect(createSavedThreadTabs().getSnapshot()).toEqual([b]);
    // Reopening a settled thread is allowed. A remote settle only closes the matching host.
    restarted.open(a!);
    expect(
      restarted.reconcileSettlements([
        { tab: a!, settled: true },
        { tab: b!, settled: true },
      ]),
    ).toEqual([b]);
    expect(restarted.getSnapshot()).toEqual([a]);
    restarted.close(a!);
    sessionStorage.removeItem(key);
    expect(createSavedThreadTabs().startupHash(index)).toBeNull();
    expect(createSavedThreadTabs().getSnapshot()).toEqual([]);
  } finally {
    for (const [storage, name, value] of [
      [localStorage, key, oldLocal],
      [sessionStorage, key, oldSession],
      [sessionStorage, legacy, oldLegacy],
    ] as const) {
      if (value === null) storage.removeItem(name);
      else storage.setItem(name, value);
    }
  }
});

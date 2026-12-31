import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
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
      persisted.title = input.title;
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

import { render } from "../../../test/render";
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

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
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

it("fits tabs before scrolling and keeps the model and machine next to the thread title", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const environmentId = EnvironmentId.make("environment");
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
        <OpenThreadTabs current={{ environmentId, threadId, title }} />
      </div>
    );
  };
  await using screen = await render(ui(1, 1150));
  for (let index = 2; index <= 6; index++) await screen.rerender(ui(index, 1150));
  await expect.element(screen.getByText("A6.3")).toBeVisible();
  await expect.element(screen.getByText("M5")).toBeVisible();
  const tab = screen.container.querySelector<HTMLElement>("[draggable=true]")!;
  const strip = tab.parentElement!;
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

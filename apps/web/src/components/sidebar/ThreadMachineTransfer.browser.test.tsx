import "~/index.css";
import { environmentCatalog } from "../../connection/catalog";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type AuthSessionState } from "@t3tools/contracts/auth";
import { scopeThreadRef, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { render } from "../../../test/render";
import { ThreadMachineTransfer } from "./ThreadMachineTransfer";

import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { page } from "vite-plus/test/browser";
import { environmentSession } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { MoveThreadDialogHost } from "../MoveThreadDialog";

it("selects one destination per device without activating the thread", async () => {
  const activate = vi.fn();
  const threadRef = scopeThreadRef(EnvironmentId.make("m5"), ThreadId.make("thread:test"));
  const ids = ["m5", "m3", "j"].map((id) => EnvironmentId.make(id));
  const projectId = ProjectId.make("project");
  const projects = ["m5", "m3", "m3", "j"].map((environmentId, index) => ({
    environmentId,
    id: index === 2 ? "second" : projectId,
    title: index === 2 ? "Other" : "Shared",
    repositoryIdentity: null,
  }));
  const session = Atom.make(
    AsyncResult.success<AuthSessionState>({
      authenticated: true,
      scopes: [
        "orchestration:operate",
        "orchestration:read",
        "filesystem:read",
        "filesystem:write",
        "source-control:write",
      ],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    }),
  );
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(session);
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
            connection: { phase: "connected" },
          },
        ]),
      ),
    ],
    [
      environmentPresentations.serverConfigsAtom,
      new Map(
        ids.map((id) => [
          id,
          {
            environment: {
              capabilities: { threadMove: true },
              platform: { machine: id === "j" ? "server" : "laptop" },
            },
          },
        ]),
      ),
    ],
    [environmentProjects.projectsAtom, projects],
    [environmentThreadShells.threadShellAtom(threadRef), { projectId, title: "Test thread" }],
    [
      environmentProjects.projectAtom(scopeProjectRef(threadRef.environmentId, projectId)),
      projects[0],
    ],
  ];
  const registry = AtomRegistry.make({
    initialValues: seeds.map(([atom, value]) => [atom, value, { skipInitialRun: true }] as const),
  });
  for (const [atom] of seeds) registry.mount(atom);

  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <MoveThreadDialogHost />
      <div onClick={activate}>
        <ThreadMachineTransfer threadRef={threadRef} label="M5" kind="laptop" working={false} />
      </div>
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Transfer thread from M5" }).click();
  await expect.element(screen.getByText("Transfer to")).toBeVisible();
  await expect.element(screen.getByRole("menuitem", { name: "M3", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("menuitem", { name: "J", exact: true })).toBeVisible();
  await screen.getByRole("menuitem", { name: "M3", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText("Test thread")).toBeVisible();
  await expect.element(page.getByRole("combobox")).toHaveTextContent("M3 · Shared");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(activate).not.toHaveBeenCalled();
});

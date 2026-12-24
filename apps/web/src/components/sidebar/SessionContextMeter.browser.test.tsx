import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type AuthSessionState } from "@t3tools/contracts/auth";
import { type ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { SessionContextMeter } from "./SessionContextMeter";

it("enables sidebar compaction when the Antigravity workspace advertises it", async () => {
  const cwd = "/workspace/project";
  const checkedAt = "2026-11-27T12:00:00.000Z";
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
  };
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([provider]);
  using _providers = vi.spyOn(serverEnvironment, "providersValueAtom").mockReturnValue(providers);
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
    Atom.make(
      AsyncResult.success<AuthSessionState>({
        authenticated: true,
        scopes: ["orchestration:operate"],
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3_session",
        },
      }),
    ),
  );
  using send = vi
    .spyOn(threadEnvironment.startTurn, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const modelSelection = { instanceId: provider.instanceId, model: "gemini-4-neon" };
  const thread = makeThreadFixture({ modelSelection });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SessionContextMeter
        thread={thread}
        driverKind={provider.driver}
        modelLabel="Gemini 4 Neon"
        cwd={cwd}
      />
    </AppAtomRegistryProvider>,
  );

  const compact = screen.getByRole("button", { name: "Compact. Context usage unavailable" });
  await expect.element(compact).toHaveAttribute("aria-disabled", "true");

  await act(() =>
    appAtomRegistry.set(providers, [
      {
        ...provider,
        workspaceSnapshots: [
          { cwd, checkedAt, slashCommands: [{ name: "compact", description: "" }], skills: [] },
        ],
      },
    ]),
  );
  await expect.element(compact).not.toHaveAttribute("aria-disabled");
  await userEvent.click(compact);
  expect(send).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId: thread.environmentId,
    input: expect.objectContaining({
      threadId: thread.id,
      modelSelection,
      message: expect.objectContaining({ text: "/compact" }),
      dispatchMode: "queue",
    }),
  });
});

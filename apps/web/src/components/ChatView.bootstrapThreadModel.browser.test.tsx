import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { PROMPT_STASH_STORAGE_KEY, writePromptStashStorageForTest } from "~/promptStashStore";
import { waitForProject } from "~/state/entities";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dispatchedCommands,
  ENVIRONMENT_ID,
  PROJECT_ID,
  rejectPendingCommand,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function openBootstrapThread(
  codex: Record<string, unknown>,
  holdCommand?: NonNullable<Parameters<typeof installFakeEnvironment>[1]>["holdCommand"],
  existingTurns = 0,
) {
  const thread = { ...threadWithHistory("thread-bootstrap", existingTurns), title: "New thread" };
  const environment = installFakeEnvironment([thread], {
    providers: [codex, CLAUDE_PROVIDER],
    acceptCommands: true,
    ...(holdCommand ? { holdCommand } : {}),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  await waitForProject(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("restores a pending prompt after restart and sends only when asked", async () => {
  using _storage = {
    [Symbol.dispose]: () => writePromptStashStorageForTest(""),
  };
  writePromptStashStorageForTest("");
  const prompt = "Compare the logs across the fleet before the rollout.";
  let crashSnapshot: string;
  {
    await using _app = await openBootstrapThread(
      CODEX_PROVIDER,
      (command) => command.type === "message.dispatch",
    );
    await waitForProject(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await userEvent.keyboard(`${prompt}{Enter}`);
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: prompt }),
      ),
    );
    await expect.element(editor).not.toHaveTextContent(prompt);
    await expect.element(page.getByRole("button", { name: /Open stash/ })).not.toBeInTheDocument();
    crashSnapshot = localStorage.getItem(PROMPT_STASH_STORAGE_KEY) ?? "";
    expect(crashSnapshot).toContain(prompt);

    // Release the fake client's pending RPC before remounting. The next mount receives the
    // storage captured above, from before the RPC finished.
    await rejectPendingCommand("Test connection closed");
    await expect.element(editor).toHaveTextContent(prompt);
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
    await expect.element(editor).not.toHaveTextContent(prompt);
  }

  writePromptStashStorageForTest(crashSnapshot);
  await using _app = await openBootstrapThread(CODEX_PROVIDER);
  await waitForProject(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
  await userEvent.click(page.getByRole("button", { name: /Open stash/ }));
  await expect.element(page.getByText("Interrupted send", { exact: true })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: `Restore stashed prompt: ${prompt}` }));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent(prompt);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: prompt }),
    ),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).not.toContain(prompt),
  );
});

it("clears a recovered copy when the server already has its message", async () => {
  using _storage = {
    [Symbol.dispose]: () => writePromptStashStorageForTest(""),
  };
  const id = "thread-bootstrap-user-0";
  writePromptStashStorageForTest(
    JSON.stringify({
      state: {
        entries: [
          {
            id,
            createdAt: "2026-01-01T00:00:00.000Z",
            prompt: "Already delivered",
            attachments: [],
            droppedImageNames: [],
            interruptedSend: { environmentId: ENVIRONMENT_ID, threadId: "thread-bootstrap" },
          },
        ],
      },
    }),
  );
  await using _app = await openBootstrapThread(CODEX_PROVIDER, undefined, 1);
  await vi.waitFor(() => expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).not.toContain(id));
  await expect.element(page.getByRole("button", { name: /Open stash/ })).not.toBeInTheDocument();
});

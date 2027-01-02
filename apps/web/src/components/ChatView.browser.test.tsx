import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@cheche/client-runtime/environment";
import { EnvironmentRpcUnavailableError } from "@cheche/client-runtime/rpc";
import { pastedSecretReference } from "@cheche/client-runtime/secret-request";
import {
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  RunId,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2Command,
} from "@cheche/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cheche/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { hasPendingKeys } from "./chat/pendingKeys";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import { vcsEnvironment } from "~/state/vcs";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { installAppStyles } from "../../test/appStyles";
import { act, render } from "../../test/render";

function installChatEnvironment(...args: Parameters<typeof installFakeEnvironment>) {
  using cleanup = new DisposableStack();
  cleanup.use(installFakeEnvironment(...args));
  cleanup.use(installAppStyles());
  return cleanup.move();
}

function openApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return renderApp(path);
}

async function renderApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}

async function visibleComposer() {
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeInTheDocument();
  const expand = page.getByRole("button", { name: "Expand composer" });
  if (expand.query()) await expand.click();
  await expect.element(editor).toBeVisible();
  return editor;
}

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

const insertText = (text: string) => cdp().send("Input.insertText", { text });

class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installChatEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  expect(threadRequests).toEqual([]);
});

it("a failed first send with text and an image keeps the new draft and lets the user recover the attachment", async () => {
  using _environment = installChatEnvironment([]);
  const draftId = DraftId.make("draft-text-with-an-image-refused");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-text-with-an-image-refused"),
    });
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  await using _app = await openApp(`/draft/${draftId}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("Describe this");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  const copied = new DataTransfer();
  using _copyText = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
    copied.setData("text/plain", text);
  });
  using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
    for (const item of items) {
      for (const type of item.types) {
        const blob = await item.getType(type);
        if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
        else copied.setData(type, await blob.text());
      }
    }
  });
  await page.getByRole("button", { name: "Copy message", exact: true }).click();
  await vi.waitFor(() => expect(copied.getData("text/html")).not.toBe(""));
  expect(copied.getData("text/plain")).toContain("Describe this");
  await editor.click();
  await act(() =>
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
      ),
  );
  expect(editor.element().textContent).toContain("next draft");
  expect(editor.element().textContent).toContain("Describe this");
  await vi.waitFor(() =>
    expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
  );
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installChatEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = await visibleComposer();
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it.each(["failure", "thread switch", "name conflict"])(
  "commits each saved key to its original draft across a %s",
  async (scenario) => {
    const thread = threadWithHistory("paste-secret", 1);
    const other = threadWithHistory("other-draft", 1);
    using _environment = installChatEnvironment([thread, other], { acceptCommands: true });
    const realConfig = serverEnvironment.configValueAtom;
    const enabled = Atom.map(realConfig(ENVIRONMENT_ID), (config) =>
      config ? { ...config, pastedSecretFiles: true } : null,
    );
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockImplementation((id) => (id === ENVIRONMENT_ID ? enabled : realConfig(id)));
    const calls: string[] = [];
    const secondSave = Promise.withResolvers<void>();
    using _store = answerRpc(WS_METHODS.secretsStorePasted, ({ value }: { value: string }) => {
      calls.push(value);
      const file = "/test/secrets/files/" + String(calls.length).repeat(32);
      if (calls.length !== 2) return Effect.succeed({ file });
      return scenario === "failure"
        ? Effect.fail(new SecretRequestError({ reason: "store_failed" }))
        : Effect.promise(() => secondSave.promise).pipe(Effect.as({ file }));
    });
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    const editor = await visibleComposer();
    await editor.click();
    const first = "sk-or-v1-" + "a1".repeat(32);
    const second = "sk-or-v1-" + "b2".repeat(32);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", `Review these\nA_KEY=${first}\nB_KEY=${second}`);
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    const secureAll = page.getByRole("button", { name: "Secure all (2)" });
    await expect.element(secureAll).toBeEnabled();
    expect(readComposerDraftPrompt(threadRef)?.trim()).toBe("Review these");
    expect(document.body.textContent).not.toContain(first);
    expect(document.body.textContent).not.toContain(second);
    await userEvent.keyboard("{Enter}");
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
    await secureAll.click();
    const retry = page.getByRole("button", { name: "Secure key" });
    await vi.waitFor(() => expect(calls).toEqual([first, second]));
    expect(readComposerDraftPrompt(threadRef)).toContain("A_KEY (saved in");
    expect(readComposerDraftPrompt(threadRef)).not.toContain("B_KEY");
    if (scenario === "thread switch") {
      const navigate = async (threadId: ThreadId) => {
        await act(() =>
          app.router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: ENVIRONMENT_ID, threadId },
          }),
        );
        await expect.element(page.getByText(`Answer 0 for ${threadId}.`).first()).toBeVisible();
      };
      await navigate(other.id);
      const otherRef = scopeThreadRef(ENVIRONMENT_ID, other.id);
      await (await visibleComposer()).click();
      await insertText("Unrelated draft");
      await navigate(thread.id);
      await expect.element(retry).toBeDisabled();
      await navigate(other.id);
      secondSave.resolve();
      await vi.waitFor(() => expect(hasPendingKeys(scopedThreadKey(threadRef))).toBe(false));
      expect(readComposerDraftPrompt(otherRef)).toBe("Unrelated draft");
      await navigate(thread.id);
    } else if (scenario === "name conflict") {
      const original = readComposerDraftPrompt(threadRef)!;
      const otherFile = "/test/secrets/files/" + "a".repeat(32);
      await act(() =>
        useComposerDraftStore
          .getState()
          .setPrompt(threadRef, original + pastedSecretReference("B_KEY", otherFile)),
      );
      secondSave.resolve();
      await expect.element(page.getByRole("button", { name: "B_KEY", exact: true })).toBeEnabled();
      await expect.element(retry).toBeDisabled();
      await act(() => useComposerDraftStore.getState().setPrompt(threadRef, original));
      await retry.click();
    } else {
      await expect.element(retry).toBeEnabled();
      await retry.click();
    }
    await expect.element(retry).not.toBeInTheDocument();
    expect(calls).toEqual(scenario === "failure" ? [first, second, second] : [first, second]);
    const prompt = readComposerDraftPrompt(threadRef);
    expect(prompt).toContain("B_KEY (saved in");
    expect(prompt).not.toContain(first);
    expect(prompt).not.toContain(second);
    await editor.click();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: prompt?.trim() }),
      ),
    );
  },
);

it("handles lost-reply send failures without restoring acknowledged messages or duplicating retries", async () => {
  const thread = threadWithHistory("lost-reply-send", 1);
  using _environment = installChatEnvironment([thread], { acceptCommands: true });
  const dispatches: Array<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> =
    [];
  let mode: "ack-then-fail" | "fail-unknown" | "fail-rejected" | "succeed" = "ack-then-fail";
  let releaseAckFail = () => {};
  const ackFailGate = new Promise<void>((resolve) => {
    releaseAckFail = resolve;
  });
  using _rpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type !== "message.dispatch") return Effect.succeed({ sequence: 1 });
      dispatches.push(command);
      if (mode === "ack-then-fail") {
        return Effect.promise(() => ackFailGate).pipe(
          Effect.andThen(
            Effect.fail(
              new EnvironmentRpcUnavailableError({
                environmentId: ENVIRONMENT_ID,
                message: "Timed out waiting for confirmation.",
              }),
            ),
          ),
        );
      }
      if (mode === "fail-unknown") {
        return Effect.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: ENVIRONMENT_ID,
            message: "Connection lost before reply.",
          }),
        );
      }
      if (mode === "fail-rejected") {
        return Effect.fail(
          new OrchestrationV2DispatchCommandError({
            commandId: command.commandId,
            commandType: command.type,
            message: "Server rejected command.",
          }),
        );
      }
      return Effect.succeed({ sequence: dispatches.length });
    },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = await visibleComposer();
  await userEvent.click(editor);
  await insertText("Already landed");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatches).toHaveLength(1));

  const messageAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  await emitThreadEvent(thread.id, {
    type: "message.updated",
    payload: {
      id: dispatches[0]!.messageId,
      threadId: thread.id,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Already landed",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: messageAt,
      updatedAt: messageAt,
    },
  });
  await vi.waitFor(() =>
    expect(
      appAtomRegistry
        .get(environmentThreadDetails.quietThreadAtom(scopeThreadRef(ENVIRONMENT_ID, thread.id)))
        ?.projection.messages.some((message) => message.id === dispatches[0]!.messageId),
    ).toBe(true),
  );
  releaseAckFail();
  await expect.element(editor).toHaveTextContent("");
  expect(page.getByText("Timed out waiting for confirmation.").query()).toBeNull();

  // Unknown-outcome failure reuses commandId/messageId on retry even after a run starts.
  mode = "fail-unknown";
  await userEvent.click(editor);
  await insertText("Retry safely");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Connection lost before reply.")).toBeVisible();
  const runningId = RunId.make("run:live-before-retry");
  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: {
      ...thread.runs[0]!,
      id: runningId,
      ordinal: 2,
      status: "running",
      userMessageId: MessageId.make("message:another-turn"),
      completedAt: null,
    },
  });
  await vi.waitFor(() =>
    expect(
      appAtomRegistry
        .get(environmentThreadDetails.quietThreadAtom(scopeThreadRef(ENVIRONMENT_ID, thread.id)))
        ?.projection.runs.find((run) => run.id === runningId)?.status,
    ).toBe("running"),
  );
  mode = "succeed";
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatches).toHaveLength(3));
  expect(dispatches[2]!.deliveryIntent).not.toBe(dispatches[1]!.deliveryIntent);
  expect(dispatches[2]!.commandId).toBe(dispatches[1]!.commandId);
  expect(dispatches[2]!.messageId).toBe(dispatches[1]!.messageId);

  // Deterministic rejection allocates fresh ids on retry.
  mode = "fail-rejected";
  await userEvent.click(editor);
  await insertText("Retry after reject");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Server rejected command.")).toBeVisible();
  mode = "succeed";
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatches).toHaveLength(5));
  expect(dispatches[4]!.commandId).not.toBe(dispatches[3]!.commandId);
  expect(dispatches[4]!.messageId).not.toBe(dispatches[3]!.messageId);
});

it("keeps the original receipt when an attachment check fails before a retry reaches the server", async () => {
  const thread = threadWithHistory("retry-upload", 1);
  using _environment = installChatEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
  using _rpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type !== "message.dispatch") return Effect.succeed({ sequence: 1 });
      dispatches.push(command);
      return dispatches.length === 1
        ? Effect.fail(
            new EnvironmentRpcUnavailableError({
              environmentId: ENVIRONMENT_ID,
              message: "Lost the image receipt.",
            }),
          )
        : Effect.succeed({ sequence: 2 });
    },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = await visibleComposer();
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("Check the screenshot");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Lost the image receipt.")).toBeVisible();
  {
    using _unavailable = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.fail(
        new EnvironmentRpcUnavailableError({
          environmentId: ENVIRONMENT_ID,
          message: "Can't check this upload.",
        }),
      ),
    );
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Attachment 'shot.png' failed to upload.")).toBeVisible();
    expect(dispatches).toHaveLength(1);
  }
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatches).toHaveLength(2));
  expect(dispatches[1]!.commandId).toBe(dispatches[0]!.commandId);
  expect(dispatches[1]!.messageId).toBe(dispatches[0]!.messageId);
});

it("keeps the preserved draft sendable after saving a matching queued edit and shields open queued edits from failed sends", async () => {
  const base = threadWithHistory("queued-edit-refs", 1);
  const activeRunId = RunId.make("queued-edit-active-run");
  const queuedRunId = RunId.make("queued-edit-queued-run");
  const queuedMessageId = MessageId.make("queued-edit-queued-msg");
  const activeRun = {
    ...base.runs[0]!,
    id: activeRunId,
    ordinal: 2,
    userMessageId: MessageId.make("queued-edit-active-msg"),
    status: "running" as const,
    completedAt: null,
  };
  const queuedRun = {
    ...base.runs[0]!,
    id: queuedRunId,
    ordinal: 3,
    userMessageId: queuedMessageId,
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const userItemTemplate = base.items.find((item) => item.type === "user_message")!;
  const thread = {
    ...base,
    runs: [...base.runs, activeRun, queuedRun],
    items: [
      ...base.items,
      {
        ...userItemTemplate,
        id: "queued-edit-queued-msg" as never,
        runId: queuedRunId,
        ordinal: 2,
        type: "user_message" as const,
        messageId: queuedMessageId,
        text: "run tests",
        attachments: [],
        inputIntent: "queued_turn" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
      },
    ],
  };
  using _environment = installChatEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const queuedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  await emitThreadEvent(thread.id, {
    type: "message.updated",
    payload: {
      id: queuedMessageId,
      threadId: thread.id,
      runId: queuedRunId,
      nodeId: null,
      role: "user",
      text: "run tests",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: queuedAt,
      updatedAt: queuedAt,
    },
  });
  await expect.element(page.getByRole("button", { name: "Edit queued message" })).toBeVisible();

  const editor = await visibleComposer();
  await userEvent.click(editor);
  await insertText("run tests");
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Editing in the composer")).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("run tests");

  await vi.waitFor(() => expect(document.activeElement).toBe(editor.element()));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "run tests" }),
    ),
  );
  await rejectPendingCommand("First send rejected");
  await expect.element(editor).toHaveTextContent("run tests");

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("second follow up");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "second follow up" }),
    ),
  );
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await rejectPendingCommand("Background send rejected");
  await expect.element(page.getByText("Background send rejected")).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.element()));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    const edits = dispatchedCommands().filter((command) => command.type === "queued-run.edit");
    expect(edits).toHaveLength(2);
    expect(edits[1]).toEqual(expect.objectContaining({ text: "run tests" }));
  });

  await expect.element(page.getByText("Editing in the composer")).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("Keep this draft");
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(editor).toHaveTextContent("run tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  const remove = page.getByRole("button", { name: "Remove queued message", exact: true });
  await expect.element(remove).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(dispatchedCommands().some((command) => command.type === "queued-run.cancel")).toBe(false);
  await remove.click();
  await expect.element(editor).toHaveTextContent("Keep this draft");
  expect(
    dispatchedCommands().filter((command) => command.type === "queued-run.cancel"),
  ).toHaveLength(1);
});

it("keeps subscribeVcsStatus alive across same-checkout thread switches and refreshes localOnly on same-thread mutations", async () => {
  const firstThread = threadWithHistory("vcs-shared-1", 1);
  const secondThread = threadWithHistory("vcs-shared-2", 1);
  using _environment = installChatEnvironment([firstThread, secondThread]);
  let vcsSubscriptions = 0;
  const refreshCalls: unknown[] = [];
  using _vcsSub = answerRpc(WS_METHODS.subscribeVcsStatus, () => {
    vcsSubscriptions += 1;
    return Stream.never;
  });
  using _vcsRefresh = answerRpc(WS_METHODS.vcsRefreshStatus, (input) => {
    refreshCalls.push(input);
    return Effect.succeed({ omitted: true as const, refsDigest: "digest-1" });
  });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${firstThread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${firstThread.id}.`)).toBeVisible();
  if (vcsSubscriptions === 0) {
    appAtomRegistry.refresh(
      vcsEnvironment.status({ environmentId: ENVIRONMENT_ID, input: { cwd: "/workspace/render" } }),
    );
  }
  await vi.waitFor(() => expect(vcsSubscriptions).toBe(1));
  expect(refreshCalls).toEqual([]);
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${secondThread.id}` });
  await expect.element(page.getByText(`Answer 0 for ${secondThread.id}.`)).toBeVisible();
  expect(vcsSubscriptions).toBe(1);
  expect(refreshCalls).toEqual([]);
  const at = DateTime.makeUnsafe("2026-03-17T19:15:00.000Z");
  await emitThreadEvent(secondThread.id, {
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make("vcs-mutation-item-1"),
      threadId: secondThread.id,
      runId: secondThread.runs[0]!.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 10,
      type: "file_change",
      status: "completed",
      title: "Updated file",
      fileName: "src/index.ts",
      additions: 1,
      deletions: 0,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    },
  });
  await vi.waitFor(() => expect(refreshCalls).toHaveLength(1));
  expect(refreshCalls[0]).toEqual({ cwd: "/workspace/render", localOnly: true, omitResult: true });
  expect(vcsSubscriptions).toBe(1);
});

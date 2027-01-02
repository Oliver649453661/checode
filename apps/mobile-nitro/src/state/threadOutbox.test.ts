import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@cheche/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { readCacheFile, writeCacheFile, uploadAttachmentsForSend, alertMock } = vi.hoisted(() => ({
  readCacheFile: vi.fn<() => Promise<string | undefined>>(),
  writeCacheFile: vi.fn<(path: string, content: string) => Promise<void>>(async () => {}),
  uploadAttachmentsForSend: vi.fn<
    () => Promise<
      | { readonly _tag: "Ready"; readonly references: ReadonlyArray<never> }
      | { readonly _tag: "Failed"; readonly message: string; readonly retryable?: boolean }
    >
  >(() => new Promise(() => {})),
  alertMock: vi.fn(),
}));

vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../platform/native.ts", () => ({
  chePlatform: () => ({ readCacheFile, writeCacheFile }),
}));
vi.mock("../ui/uikit.ts", () => ({ alert: alertMock }));
vi.mock("./composerAttachments.ts", () => ({
  unsentAttachmentsAtom: Atom.make<ReadonlyArray<QueuedNewChat>>([]).pipe(Atom.keepAlive),
  discardAttachmentFiles: () => {},
  uploadAttachmentsForSend,
}));
vi.mock("./environments.ts", () => ({
  environmentShell: {
    statusAtom: (environmentId: string) =>
      Atom.make(environmentId === "env-ready" ? "live" : "idle"),
  },
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: (environmentId: string) =>
      Atom.make({ scopes: environmentId === "env-ready" ? ["orchestration:operate"] : [] }),
  },
  sessionHasScope: (state: { readonly scopes: ReadonlyArray<string> }, scope: string) =>
    state.scopes.includes(scope),
}));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make([{ environmentId: "env-ready", connectionState: "connected" }]),
  },
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadShellAtom: () => Atom.make(null),
    threadShellsAtom: Atom.make([]),
  },
  threadEnvironment: {},
  undeliveredThreadKeysAtom: Atom.make(new Set<string>()),
}));
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));

import {
  enqueueNewChat,
  launchingChatsAtom,
  type QueuedNewChat,
  removeQueuedChat,
  retryQueuedChat,
  threadOutboxAtom,
} from "./threadOutbox.ts";
import { unsentAttachmentsAtom } from "./composerAttachments.ts";
import { appAtomRegistry } from "./registry.ts";
import { undeliveredThreadKeysAtom } from "./threads.ts";

const makeChat = (id: string, environmentId = EnvironmentId.make("env")): QueuedNewChat => ({
  environmentId,
  threadId: ThreadId.make(`thread-${id}`),
  messageId: MessageId.make(`msg-${id}`),
  commandId: CommandId.make(`cmd-${id}`),
  text: `hello ${id}`,
  attachments: [],
  title: `Chat ${id}`,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  projectCwd: "/repo",
  workspaceMode: "local",
  branch: "main",
  startFromOrigin: false,
  createdAt: "2026-12-18T00:00:00.000Z",
});

it("refuses to overwrite persisted offline chats when startup read fails, then retries", async () => {
  const existing = makeChat("saved");
  readCacheFile.mockRejectedValueOnce(new Error("storage locked"));
  readCacheFile.mockResolvedValueOnce(JSON.stringify({ chats: [existing] }));

  expect(await enqueueNewChat(makeChat("new"))).toBeNull();
  expect(writeCacheFile).not.toHaveBeenCalled();

  expect(await enqueueNewChat(makeChat("new"))).toEqual({ queued: true });
  expect(writeCacheFile).toHaveBeenCalledTimes(1);
  expect(appAtomRegistry.get(unsentAttachmentsAtom)).toEqual(appAtomRegistry.get(threadOutboxAtom));
  expect(appAtomRegistry.get(threadOutboxAtom).map((chat) => chat.messageId)).toEqual([
    existing.messageId,
    MessageId.make("msg-new"),
  ]);
});

it("does not publish or drain a chat when persisting the outbox fails, and recovers on the next write", async () => {
  const beforeOutbox = appAtomRegistry.get(threadOutboxAtom);
  const beforeKeys = new Set(appAtomRegistry.get(undeliveredThreadKeysAtom));
  uploadAttachmentsForSend.mockClear();

  const readyEnv = EnvironmentId.make("env-ready");
  const failedChat = makeChat("failed-write", readyEnv);
  const write = Promise.withResolvers<void>();
  writeCacheFile.mockReturnValueOnce(write.promise);

  const pending = enqueueNewChat(failedChat);
  await Promise.resolve();
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual(beforeOutbox);
  expect(uploadAttachmentsForSend).not.toHaveBeenCalled();

  write.reject(new Error("disk full"));
  await expect(pending).rejects.toThrow("disk full");

  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual(beforeOutbox);
  expect(appAtomRegistry.get(undeliveredThreadKeysAtom)).toEqual(beforeKeys);
  expect(uploadAttachmentsForSend).not.toHaveBeenCalled();

  const recoveredChat = makeChat("recovered", readyEnv);
  expect(await enqueueNewChat(recoveredChat)).toEqual({ queued: false });
  expect(appAtomRegistry.get(threadOutboxAtom).map((chat) => chat.messageId)).toContain(
    recoveredChat.messageId,
  );
  expect(uploadAttachmentsForSend).toHaveBeenCalledTimes(1);
});

it("serializes concurrent enqueues so neither overwrites the other", async () => {
  const firstWrite = Promise.withResolvers<void>();
  const written: Array<ReadonlyArray<string>> = [];
  writeCacheFile.mockImplementationOnce(async (_path, content) => {
    const parsed = JSON.parse(content) as { chats: Array<{ messageId: string }> };
    written.push(parsed.chats.map((chat) => chat.messageId));
    await firstWrite.promise;
  });
  writeCacheFile.mockImplementationOnce(async (_path, content) => {
    const parsed = JSON.parse(content) as { chats: Array<{ messageId: string }> };
    written.push(parsed.chats.map((chat) => chat.messageId));
  });

  const chatA = makeChat("concurrent-a");
  const chatB = makeChat("concurrent-b");
  const first = enqueueNewChat(chatA);
  const second = enqueueNewChat(chatB);

  firstWrite.resolve();
  expect(await first).toEqual({ queued: true });
  expect(await second).toEqual({ queued: true });

  expect(written[0]).toContain(chatA.messageId);
  expect(written[0]).not.toContain(chatB.messageId);
  expect(written[1]).toContain(chatA.messageId);
  expect(written[1]).toContain(chatB.messageId);
});

it("schedules retry backoff on transient 5xx/network attachment failures and clears retry timers on manual retry or removal", async () => {
  vi.useFakeTimers();
  try {
    alertMock.mockClear();
    uploadAttachmentsForSend.mockReset();
    uploadAttachmentsForSend
      .mockResolvedValueOnce({
        _tag: "Failed",
        message: "Upload failed for 'photo.png' (503).",
      })
      .mockResolvedValueOnce({
        _tag: "Failed",
        message: "Network request failed",
      })
      .mockImplementation(() => new Promise(() => {}));

    const readyEnv = EnvironmentId.make("env-ready");
    const transientChat = makeChat("transient-503", readyEnv);
    expect(await enqueueNewChat(transientChat)).toEqual({ queued: false });

    await vi.waitFor(() => {
      expect(uploadAttachmentsForSend).toHaveBeenCalledTimes(1);
    });
    const afterFirstFailure = appAtomRegistry
      .get(threadOutboxAtom)
      .find((chat) => chat.messageId === transientChat.messageId);
    expect(afterFirstFailure?.failure).toBeUndefined();
    expect(alertMock).not.toHaveBeenCalled();
    expect(
      appAtomRegistry
        .get(launchingChatsAtom)
        .some((chat) => chat.messageId === transientChat.messageId),
    ).toBe(false);

    // Manual retry clears the pending timer and immediately re-attempts delivery without waiting.
    await retryQueuedChat(transientChat.messageId);
    await vi.waitFor(() => {
      expect(uploadAttachmentsForSend).toHaveBeenCalledTimes(2);
    });

    // Removing the chat while it is in retry backoff clears its retry timer cleanly.
    expect(await removeQueuedChat(transientChat.messageId)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(
      appAtomRegistry
        .get(threadOutboxAtom)
        .some((chat) => chat.messageId === transientChat.messageId),
    ).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

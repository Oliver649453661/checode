import type { ThreadStructure } from "@cheche/client-runtime/state/shell";
import { scopedThreadKey } from "@cheche/client-runtime/environment";
import {
  EnvironmentId,
  ChatAttachmentId,
  ComposerContextId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@cheche/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cheche/contracts";
import { threadContextRecord } from "@cheche/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useImperativeHandle, useLayoutEffect, useRef, type RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  type ComposerThreadTarget,
  composerTargetKey,
  queuedRunEditDraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { deriveComposerSendState } from "../ChatView.logic";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { useQueuedRunEdit } from "./useQueuedRunEdit";

interface RunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly activeAttemptId?: string;
  readonly userMessageId?: MessageId;
}

const ENV = EnvironmentId.make("env-1");
const THREAD_A: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-a") };
const THREAD_B: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-b") };
const THREAD_C: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-c") };
const THREAD_D: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-d") };
const RUN = RunId.make("run-1");

type HookResult = ReturnType<typeof useQueuedRunEdit>;

function projection(runs: ReadonlyArray<RunStatus>, messages: ReadonlyArray<unknown>) {
  return {
    runs,
    messages,
    runtimeRequests: [],
    turnItems: [],
    thread: {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "current-model" },
    },
  } as unknown as ThreadStructure;
}

interface ComposerRefs {
  readonly answering?: boolean;
  readonly promptRef: RefObject<string>;
  readonly composerRef: Parameters<typeof useQueuedRunEdit>[0]["composerRef"];
}

function Harness(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runStatus: string;
  readonly hookRef: RefObject<HookResult | null>;
  readonly messages: ReadonlyArray<unknown>;
  readonly composer?: ComposerRefs | undefined;
}) {
  const threadKey = scopedThreadKey(props.threadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(threadKey);
  const currentComposerSurfaceKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = threadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [threadKey]);
  const result = useQueuedRunEdit({
    environmentId: ENV,
    routeThreadRef: props.threadRef,
    currentRouteThreadKeyRef,
    currentComposerSurfaceKeyRef,
    threadDraftTarget: props.threadRef,
    activeThreadId: props.threadRef.threadId,
    serverProjection: projection(
      [
        {
          id: RUN,
          status: props.runStatus,
          modelSelection: savedContent("").modelSelection,
          userMessageId: MessageId.make("message-1"),
        },
      ],
      props.messages,
    ),
    promptRef: props.composer?.promptRef ?? { current: "" },
    composerRef: props.composer?.composerRef ?? { current: null },
  });
  const surfaceKey = props.composer?.answering ? null : composerTargetKey(result.draftTarget);
  useLayoutEffect(() => {
    currentComposerSurfaceKeyRef.current = surfaceKey;
  }, [surfaceKey]);
  useImperativeHandle(props.hookRef, () => result);
  const draft = useComposerThreadDraft(result.draftTarget);
  const sendState = deriveComposerSendState({
    prompt: draft.prompt,
    imageCount: draft.images.length + draft.files.length,
    existingAttachmentCount: result.editingAttachments?.length ?? 0,
    terminalContexts: draft.terminalContexts,
  });
  return result.isEditing ? (
    <ComposerPrimaryActions
      compact={false}
      canOperateThread
      pendingAction={null}
      isRunning={false}
      canInterrupt={false}
      isSendBusy={result.isSaving}
      sendDisabledReason={null}
      isEnvironmentUnavailable={false}
      isPreparingWorktree={false}
      hasSendableContent={sendState.hasSendableContent}
      isEditingQueuedMessage
      onSubmitMessage={() => void result.saveEdit(savedContent(draft.prompt), () => {})}
      onPreviousPendingQuestion={() => {}}
      onInterrupt={() => {}}
    />
  ) : null;
}

function view(
  threadRef: ScopedThreadRef,
  runStatus: string,
  hook: { current: HookResult | null },
  messages: ReadonlyArray<unknown> = [],
  composer?: ComposerRefs,
) {
  return (
    <AppAtomRegistryProvider>
      <Harness
        threadRef={threadRef}
        runStatus={runStatus}
        hookRef={hook}
        messages={messages}
        composer={composer}
      />
    </AppAtomRegistryProvider>
  );
}

const runsKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

function setup() {
  const stack = new DisposableStack();
  const threadRuns = new Map<string, Atom.Writable<ReadonlyArray<RunStatus> | null>>();
  const runsAtomFor = (key: string) => {
    let atom = threadRuns.get(key);
    if (!atom) {
      atom = Atom.make<ReadonlyArray<RunStatus> | null>(null).pipe(Atom.keepAlive);
      threadRuns.set(key, atom);
    }
    return atom;
  };
  const setRuns = (ref: ScopedThreadRef, status: string) => {
    appAtomRegistry.set(runsAtomFor(runsKey(ref)), [{ id: RUN, status }]);
  };
  const setRunList = (ref: ScopedThreadRef, runs: ReadonlyArray<RunStatus>) => {
    appAtomRegistry.set(runsAtomFor(runsKey(ref)), runs);
  };
  const editQueuedRun = vi
    .spyOn(threadEnvironment.editQueuedRun, "run")
    .mockReturnValue(Effect.succeed({} as never));
  const promoteQueuedRun = vi
    .spyOn(threadEnvironment.promoteQueuedRun, "run")
    .mockReturnValue(Effect.void as never);
  const cancelQueuedRun = vi
    .spyOn(threadEnvironment.cancelQueuedRun, "run")
    .mockReturnValue(Effect.void as never);
  stack.use(editQueuedRun);
  stack.use(promoteQueuedRun);
  stack.use(cancelQueuedRun);
  stack.use(vi.spyOn(threadEnvironment, "snapshotAtom").mockReturnValue(Atom.make(null) as never));
  stack.use(
    vi.spyOn(environmentThreadDetails, "statusAtom").mockReturnValue(Atom.make("ready") as never),
  );
  stack.use(
    vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockImplementation(
      (ref) =>
        Atom.make((get) => {
          const runs = get(runsAtomFor(runsKey(ref)));
          if (runs === null) return null;
          // A Claude-like session whose running turn takes steering.
          return {
            projection: {
              thread: { id: ref.threadId, activeProviderThreadId: null },
              runs,
              messages: [],
              turnItems: [],
              providerThreads: [],
              providerSessions: [
                {
                  id: "session",
                  status: "running",
                  capabilities: { turns: { supportsActiveSteering: true } },
                },
              ],
              providerTurns: runs.flatMap((run) =>
                run.activeAttemptId
                  ? [{ runAttemptId: run.activeAttemptId, status: "running" }]
                  : [],
              ),
            },
          };
        }) as never,
    ),
  );
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(Atom.make(null)));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    environmentIdentificationMode: "none",
  });
  stack.defer(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setRuns(THREAD_A, "queued");
  setRuns(THREAD_B, "queued");
  return {
    hook: { current: null as HookResult | null },
    editQueuedRun,
    promoteQueuedRun,
    cancelQueuedRun,
    setRuns,
    setRunList,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function requireHook(hook: { current: HookResult | null }): HookResult {
  if (hook.current === null) throw new Error("hook did not render");
  return hook.current;
}

async function beginChangedEdit(hook: { current: HookResult | null }) {
  await act(() =>
    requireHook(hook).beginEdit({
      runId: RUN,
      messageId: MessageId.make("message-1"),
      text: "original",
      attachments: [],
    }),
  );
  await act(() =>
    useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "changed"),
  );
}

const savedContent = (prompt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  prompt,
  images: [],
  files: [],
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [],
  environmentContexts: [],
});

const promptOf = (ref: ComposerThreadTarget) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

describe("useQueuedRunEdit", () => {
  it.each([
    { navigation: "stays on thread", resets: true, focuses: true },
    { navigation: "switches before the reply", resets: false, focuses: false },
    { navigation: "answers a question before the reply", resets: false, focuses: false },
  ])("finishes a successful queued edit when the user $navigation", async (scenario) => {
    using fixture = setup();
    const { hook, editQueuedRun } = fixture;
    const requested = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    editQueuedRun.mockImplementation(() => {
      requested.resolve();
      return Effect.promise(() => reply.promise) as never;
    });
    const focusAtEnd = vi.fn();
    const resetCursorState = vi.fn();
    const composer: ComposerRefs = {
      promptRef: { current: "changed" },
      composerRef: { current: null },
    };
    await using screen = await render(view(THREAD_A, "queued", hook, [], composer));
    const frames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return 0;
    });
    await beginChangedEdit(hook);
    await act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    composer.composerRef.current = {
      focusAtEnd,
      resetCursorState,
    } as unknown as ChatComposerHandle;

    const setThreadError = vi.fn();
    const saved = requireHook(hook).saveEdit(savedContent("changed"), setThreadError);
    await requested.promise;
    const openOtherThread = async () => {
      await screen.rerender(view(THREAD_B, "queued", hook, [], composer));
      composer.promptRef.current = "other thread draft";
    };
    if (scenario.navigation === "switches before the reply") await openOtherThread();
    const answering = scenario.navigation === "answers a question before the reply";
    if (answering) {
      await screen.rerender(view(THREAD_A, "queued", hook, [], { ...composer, answering: true }));
      composer.promptRef.current = "pending answer";
    }
    reply.resolve();
    await act(() => saved);
    expect(setThreadError).toHaveBeenCalledExactlyOnceWith(THREAD_A.threadId, null);
    expect(resetCursorState).toHaveBeenCalledTimes(Number(scenario.resets));

    await act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(focusAtEnd).toHaveBeenCalledTimes(Number(scenario.focuses));
    expect(composer.promptRef.current).toBe(
      answering
        ? "pending answer"
        : scenario.navigation === "stays on thread"
          ? ""
          : "other thread draft",
    );
  });

  it("saves only the thread mentions and attachments still in the edited message", async () => {
    using fixture = setup();
    const { hook, editQueuedRun } = fixture;
    const kept = threadContextRecord(THREAD_B, "Kept");
    const removed = threadContextRecord(THREAD_A, "Removed");
    const removedImageId = ChatAttachmentId.make("server-image-removed");
    const keptFileId = ChatAttachmentId.make("server-file-kept");
    const removedImageContextId = ComposerContextId.make("image_local-removed");
    const keptFileContextId = ComposerContextId.make("file_local-kept");
    const removedImage = {
      type: "image" as const,
      id: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFile = {
      type: "file" as const,
      id: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const removedImageRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: removedImageContextId,
      label: "image.png",
      attachmentId: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFileRecord = {
      version: 1 as const,
      kind: "file" as const,
      contextId: keptFileContextId,
      label: "legacy.pdf",
      attachmentId: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const messageId = MessageId.make("message-1");
    const text = [
      formatInlineContextReference(threadContextReference(kept)),
      formatInlineContextReference(threadContextReference(removed)),
      formatInlineContextReference({
        kind: "image",
        contextId: removedImageContextId,
        label: "image.png",
      }),
    ].join(" and ");
    const messages = [
      {
        id: messageId,
        text,
        context: { version: 1, records: [kept, removed, removedImageRecord, keptFileRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [removedImage, keptFile],
      }),
    );
    const target = requireHook(hook).draftTarget;
    await act(() => {
      useComposerDraftStore.getState().setThreadContexts(target, [kept]);
      requireHook(hook).removeEditingAttachment(removedImageId);
    });

    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.prompt).not.toContain(removedImageContextId);
    await requireHook(hook).saveEdit(
      { ...savedContent(draft?.prompt ?? ""), threadContexts: draft?.threadContexts ?? [] },
      () => {},
    );

    expect(editQueuedRun.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          text: draft?.prompt,
          edit: expect.objectContaining({
            attachments: [keptFile],
            context: { version: 1, records: [keptFileRecord, kept] },
          }),
        }),
      }),
    );
  });

  it("keeps an open edit when the user leaves the thread and comes back", async () => {
    using fixture = setup();
    const { hook } = fixture;
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(requireHook(hook).isEditing).toBe(false);
    await screen.rerender(view(THREAD_A, "queued", hook));

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("changed");
  });

  it("moves a changed edit into the thread draft when its run starts while the user is away", async () => {
    using fixture = setup();
    const { hook, setRuns } = fixture;
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(promptOf(THREAD_A)).toBe("");
    await act(() => setRuns(THREAD_A, "running"));

    expect(promptOf(THREAD_A)).toBe("changed");
  });

  it.each([
    {
      thread: THREAD_C,
      runStatus: "queued",
      editingRunId: RUN,
      editPrompt: "changed",
      threadPrompt: "",
    },
    {
      thread: THREAD_D,
      runStatus: "running",
      editingRunId: null,
      editPrompt: "",
      threadPrompt: "changed",
    },
  ])(
    "after a reload, an edit draft whose run is $runStatus is not lost",
    async ({ thread, runStatus, ...expected }) => {
      using fixture = setup();
      const { hook, setRuns } = fixture;
      setRuns(thread, runStatus);
      // A reload keeps the saved edit draft but not the in-memory edit that pointed at it.
      const editTarget = queuedRunEditDraftId(thread, RUN);
      useComposerDraftStore.getState().setPrompt(editTarget, "changed");
      const message = { id: MessageId.make("message-1"), text: "original", attachments: [] };
      await using _screen = await render(view(thread, runStatus, hook, [message]));

      expect(requireHook(hook).editingRunId).toBe(expected.editingRunId);
      expect(promptOf(editTarget)).toBe(expected.editPrompt);
      expect(promptOf(thread)).toBe(expected.threadPrompt);
    },
  );

  it("does not copy a saved edit into the thread draft when the run starts mid-save", async () => {
    using fixture = setup();
    const { hook, editQueuedRun, setRuns } = fixture;
    const finishSave = Promise.withResolvers<void>();
    editQueuedRun.mockImplementation(() => Effect.promise(() => finishSave.promise) as never);
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    // Not inside act(): act would hold the projection update until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(editQueuedRun).toHaveBeenCalledOnce());
    // The server applied the edit and then started the run; the projection
    // reports the start before the edit's acknowledgement arrives.
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook));
    finishSave.resolve();
    await act(() => saved);

    expect(requireHook(hook).isEditing).toBe(false);
    expect(promptOf(THREAD_A)).toBe("");
  });
});

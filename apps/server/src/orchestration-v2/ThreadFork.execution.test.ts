import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const codexDriver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexSelection = { instanceId: codexInstanceId, model: "test-model" };
const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  caps: Effect.Success<ReturnType<ProviderAdapter.ProviderAdapterV2["Service"]["getCapabilities"]>>,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(caps),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die(new Error("Execution is paused after dispatch")),
});
const layerCodex = ProviderReplayHarness.layerWithRegistry(
  { name: "fork-execution" },
  ProviderAdapterRegistry.layerFromAdapters([
    makeStubAdapter(codexInstanceId, codexDriver, CodexProviderCapabilitiesV2),
  ]),
  { runEffectWorker: false },
);

const writeEvents = (events: Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"]) =>
  EventSink.EventSinkV2.use((sink) => sink.write({ events }));
const ptPayload = (
  id: ProviderThreadId,
  threadId: ThreadId,
  now: DateTime.Utc,
  opts?: {
    readonly driver?: ProviderDriverKind;
    readonly instanceId?: ProviderInstanceId;
    readonly providerSessionId?: ProviderSessionId | null;
    readonly nativeId?: string;
    readonly ord?: number;
  },
) => {
  const driver = opts?.driver ?? codexDriver;
  return {
    id,
    driver,
    providerInstanceId: opts?.instanceId ?? codexInstanceId,
    providerSessionId: opts?.providerSessionId ?? null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver,
      nativeId: opts?.nativeId ?? `${id}:native`,
      strength: "strong" as const,
    },
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: opts?.ord ?? 1,
    lastRunOrdinal: opts?.ord ?? 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
};
const userItemPayload = (
  threadId: ThreadId,
  runId: RunId | null,
  messageId: MessageId,
  text: string,
  ordinal: number,
  now: DateTime.Utc,
  providerThreadId: ProviderThreadId | null = null,
) => ({
  id: TurnItemId.make(`${runId ?? threadId}:item:${ordinal}`),
  threadId,
  runId,
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "user_message" as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
  inputIntent: "turn_start" as const,
  messageId,
  text,
  attachments: [],
});
const writeProviderThread = (
  id: ProviderThreadId,
  threadId: ThreadId,
  eventId: string,
  opts?: Parameters<typeof ptPayload>[3],
) =>
  DateTime.now.pipe(
    Effect.flatMap((now) =>
      writeEvents([
        {
          id: EventId.make(eventId),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: ptPayload(id, threadId, now, opts),
        },
      ]),
    ),
  );
const writeSession = (
  threadId: ThreadId,
  sessionId: ProviderSessionId,
  opts?: {
    readonly driver?: ProviderDriverKind;
    readonly instanceId?: ProviderInstanceId;
    readonly status?: "ready" | "running";
    readonly capabilities?: Effect.Success<
      ReturnType<ProviderAdapter.ProviderAdapterV2["Service"]["getCapabilities"]>
    >;
  },
) =>
  DateTime.now.pipe(
    Effect.flatMap((now) => {
      const driver = opts?.driver ?? codexDriver;
      const instanceId = opts?.instanceId ?? codexInstanceId;
      return writeEvents([
        {
          id: EventId.make(`${threadId}:session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver,
            providerInstanceId: instanceId,
            status: opts?.status ?? "ready",
            cwd: "/workspace",
            model: "test-model",
            capabilities: opts?.capabilities ?? CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
      ]);
    }),
  );
const writeRun = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  opts?: {
    readonly text?: string;
    readonly stable?: boolean;
    readonly instanceId?: ProviderInstanceId;
    readonly providerThreadId?: ProviderThreadId | null;
    readonly activeAttemptId?: RunAttemptId | null;
  },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const instanceId = opts?.instanceId ?? codexInstanceId;
    const messageId = MessageId.make(`${runId}:message`);
    const ptId =
      opts?.providerThreadId !== undefined
        ? opts.providerThreadId
        : opts?.stable
          ? ProviderThreadId.make(`${runId}:pt`)
          : null;
    const unfinished = status === "preparing" || status === "failed" || status === "interrupted";
    const pending = status === "preparing" || status === "running" || status === "queued";
    yield* writeEvents([
      ...(opts?.stable && ptId !== null && opts.providerThreadId === undefined
        ? [
            {
              id: EventId.make(`${runId}:pt`),
              type: "provider-thread.updated" as const,
              threadId,
              occurredAt: now,
              payload: ptPayload(ptId, threadId, now, { ord: ordinal }),
            },
          ]
        : []),
      {
        id: EventId.make(`${runId}:run`),
        type: "run.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test-model" },
          providerThreadId: ptId,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: opts?.activeAttemptId ?? null,
          status,
          queuePosition: null,
          requestedAt: now,
          startedAt: unfinished ? null : now,
          completedAt: pending ? null : now,
          checkpointId: opts?.stable ? CheckpointId.make(`${runId}:cp`) : null,
          contextHandoffId: null,
          ...(unfinished
            ? { workspacePreparation: { type: "worktree" as const, baseRef: "main" } }
            : {}),
        },
      },
      ...(opts?.text === undefined
        ? []
        : [
            {
              id: EventId.make(`${runId}:item`),
              type: "turn-item.updated" as const,
              threadId,
              runId,
              occurredAt: now,
              payload: userItemPayload(
                threadId,
                runId,
                messageId,
                opts.text,
                ordinal * 100,
                now,
                ptId,
              ),
            },
          ]),
    ]);
  });
const createThread = (threadId: ThreadId, title = "Parent", modelSelection = codexSelection) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId: ProjectId.make("side-chat-project"),
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );
const forkThread = (
  commandId: string,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  opts?: {
    readonly sourcePoint?:
      | { readonly type: "latest_stable" }
      | { readonly type: "run"; readonly runId: RunId };
    readonly sideChat?: boolean;
    readonly creationSource?: "web" | "mcp";
  },
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(commandId),
      sourceThreadId,
      targetThreadId,
      sourcePoint: opts?.sourcePoint ?? { type: "latest_stable" },
      ...(opts?.sideChat === undefined ? {} : { sideChat: opts.sideChat }),
      createdBy: "user",
      creationSource: opts?.creationSource ?? "web",
    }),
  );
const sendMessage = (
  threadId: ThreadId,
  commandId: string,
  text = "What is the main thread doing?",
  opts?: { readonly modelSelection?: typeof codexSelection; readonly freshContext?: boolean },
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(commandId),
      threadId,
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      ...(opts?.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts?.freshContext === undefined ? {} : { freshContext: opts.freshContext }),
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }),
  );
const seedStableParent = (parentId: ThreadId, runId: string) =>
  createThread(parentId).pipe(
    Effect.andThen(
      writeRun(parentId, RunId.make(runId), 1, "completed", { text: "Parent work", stable: true }),
    ),
  );

it.effect("a persisted fork leaves PR watching with its parent until explicitly opted in", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sourceId = ThreadId.make("fork-watch-source");
    const targetId = ThreadId.make("fork-watch-target");
    const sourceRunId = RunId.make("fork-watch-source-run");
    const key = { host: "github.com", repository: "example/repo", number: 1 };
    const link = { url: "https://github.com/example/repo/pull/1", source: "agent" as const };
    const setWatch = (commandId: string, threadId: ThreadId, watching: boolean) =>
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(commandId),
        threadId,
        ...key,
        watching,
        ...(watching ? { link } : {}),
      });
    yield* createThread(sourceId, "Watching source");
    yield* writeRun(sourceId, sourceRunId, 1, "completed");
    yield* setWatch("watch-parent", sourceId, true);
    const parentBefore = yield* orchestrator.getThreadShell(sourceId);
    const parentWatch = parentBefore?.pullRequests?.[0]?.watch;
    assert.isDefined(parentWatch);
    yield* forkThread("fork-watch", sourceId, targetId, {
      sourcePoint: { type: "run", runId: sourceRunId },
      creationSource: "mcp",
    });
    const fork = (yield* orchestrator.getThreadShell(targetId))!;
    assert.deepEqual(fork.pullRequests, [
      { ...key, ...link, linkedAt: parentWatch.startedAt, snapshot: null, stack: null },
    ]);
    assert.deepEqual(fork.pendingBackgroundTasks, []);
    const stale = yield* orchestrator
      .dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("stale-sync"),
        threadId: targetId,
        ...key,
        startedAt: parentWatch.startedAt,
        watch: parentWatch,
        wake: {
          messageId: MessageId.make("unwanted"),
          text: "Check failed",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Check failed",
          },
        },
      })
      .pipe(Effect.flip);
    assert.equal(stale._tag, "OrchestratorDispatchError");
    yield* TestClock.adjust("1 second");
    yield* setWatch("opt-in", targetId, true);
    const watchingFork = (yield* orchestrator.getThreadShell(targetId))!;
    assert.notEqual(watchingFork.pullRequests?.[0]?.watch?.startedAt, parentWatch.startedAt);
    yield* setWatch("opt-out", targetId, false);
    assert.deepEqual((yield* orchestrator.getThreadShell(targetId))?.pullRequests, [
      { ...fork.pullRequests![0]!, endedWatch: watchingFork.pullRequests![0]!.watch },
    ]);
    assert.deepEqual(yield* orchestrator.getThreadShell(sourceId), parentBefore);
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("bounds context when continuing a fork of an interrupted run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const [gpId, srcId, tgtId] = [
      ThreadId.make("fb-gp"),
      ThreadId.make("fb-src"),
      ThreadId.make("fb-tgt"),
    ];
    const [gpRun, srcRun, ptId] = [
      RunId.make("fb-gp-run"),
      RunId.make("fb-src-run"),
      ProviderThreadId.make("fb-pt"),
    ];
    const [attemptId, turnId, rootId] = [
      RunAttemptId.make("fb-att"),
      ProviderTurnId.make("fb-turn"),
      NodeId.make("fb-root"),
    ];
    yield* createThread(gpId);
    yield* writeRun(gpId, RunId.make("gp-rb"), 1, "rolled_back", { text: "ROLLED_BACK_MARKER" });
    yield* writeRun(gpId, gpRun, 2, "completed", { text: "GRANDPARENT_MARKER" });
    yield* forkThread("fb-fork-gp", gpId, srcId, { sourcePoint: { type: "run", runId: gpRun } });
    yield* writeProviderThread(ptId, srcId, "fb-pt", { ord: 2 });
    yield* writeEvents([
      {
        id: EventId.make("fb-att"),
        type: "run-attempt.created",
        threadId: srcId,
        runId: srcRun,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId: srcRun,
          attemptOrdinal: 1,
          rootNodeId: rootId,
          providerInstanceId: codexInstanceId,
          providerThreadId: ptId,
          providerTurnId: turnId,
          reason: "initial",
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      },
      {
        id: EventId.make("fb-turn"),
        type: "provider-turn.updated",
        threadId: srcId,
        occurredAt: now,
        payload: {
          id: turnId,
          providerThreadId: ptId,
          nodeId: rootId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: codexDriver, nativeId: "turn:syn", strength: "weak" },
          ordinal: 1,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      },
    ]);
    yield* writeRun(srcId, RunId.make("src-rb"), 1, "rolled_back", {
      text: "SOURCE_ROLLED_BACK_MARKER",
    });
    yield* writeRun(srcId, srcRun, 2, "interrupted", {
      text: "INCLUDED_SOURCE_MARKER",
      providerThreadId: ptId,
      activeAttemptId: attemptId,
    });
    yield* writeRun(srcId, RunId.make("src-later"), 3, "completed", {
      text: "EXCLUDED_LATER_MARKER",
      providerThreadId: ptId,
    });
    yield* forkThread("fb-fork-src", srcId, tgtId, { sourcePoint: { type: "run", runId: srcRun } });
    yield* sendMessage(tgtId, "fb-continue", "Continue", { modelSelection: codexSelection });
    const target = yield* orchestrator.getThreadProjection(tgtId);
    const handoff = target.contextHandoffs[0]!;
    const combined = `${handoff.summaryText}\n${handoff.history?.messages.map((m) => m.text).join("\n") ?? ""}`;
    assert.equal(target.contextTransfers[0]?.resolution?.strategy, "portable_context");
    assert.include(combined, "GRANDPARENT_MARKER");
    assert.include(combined, "INCLUDED_SOURCE_MARKER");
    for (const excluded of [
      "SOURCE_ROLLED_BACK_MARKER",
      "ROLLED_BACK_MARKER",
      "EXCLUDED_LATER_MARKER",
    ])
      assert.notInclude(combined, excluded);
    assert.isNull(target.providerThreads[0]?.forkedFrom);
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("a side chat of an idle parent still starts with the framing note", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const [parentId, childId] = [ThreadId.make("sc-idle-p"), ThreadId.make("sc-idle-c")];
    yield* seedStableParent(parentId, "sc-idle-r");
    yield* forkThread("sc-idle-fork", parentId, childId, { sideChat: true });
    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("p-mode"),
      threadId: parentId,
      runtimeMode: "approval-required",
    });
    assert.equal(
      (yield* orchestrator.getThreadProjection(childId)).thread.runtimeMode,
      "full-access",
    );
    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("c-mode"),
      threadId: childId,
      runtimeMode: "auto",
    });
    yield* sendMessage(childId, "sc-idle-msg", "What?", {
      modelSelection: { ...codexSelection, model: "side-chat-model" },
    });
    const started = yield* orchestrator.getThreadProjection(childId);
    assert.equal(started.thread.runtimeMode, "auto");
    assert.isNotNull(started.providerThreads[0]?.forkedFrom);
    assert.isFalse(
      started.turnItems.some((item) => item.type === "user_message" && item.modelSwitch),
    );
    assert.isTrue(
      started.contextHandoffs[0]!.summaryText.startsWith(
        "You are in a side chat beside the main thread.",
      ),
    );
    assert.notInclude(started.contextHandoffs[0]!.summaryText, "Main thread activity");
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("a side chat waits for the parent's new worktree, also after its setup ended", () =>
  Effect.gen(function* () {
    for (const status of ["preparing", "failed"] as const) {
      const parentId = ThreadId.make(`sc-wt-${status}`);
      yield* createThread(parentId);
      yield* writeRun(parentId, RunId.make(`sc-wt-run-${status}`), 1, status, { text: "Parent" });
      assert.include(
        String(
          (yield* forkThread(`sc-wt-f-${status}`, parentId, ThreadId.make(`sc-wt-c-${status}`), {
            sideChat: true,
          }).pipe(Effect.flip)).cause,
        ),
        "has no worktree yet",
      );
    }
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("closing a side chat deletes it only while unused; a deleted parent takes no more", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const [parentId, unused, used] = [
      ThreadId.make("sc-del-p"),
      ThreadId.make("sc-del-unused"),
      ThreadId.make("sc-del-used"),
    ];
    yield* seedStableParent(parentId, "sc-del-r");
    yield* forkThread("sc-del-f1", parentId, unused, { sideChat: true });
    yield* forkThread("sc-del-f2", parentId, used, { sideChat: true });
    yield* sendMessage(used, "sc-del-msg");
    for (const threadId of [unused, used])
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`close:${threadId}`),
        threadId,
        onlyIfUnused: true,
      });
    assert.isNotNull((yield* orchestrator.getThreadProjection(unused)).thread.deletedAt);
    assert.isNull((yield* orchestrator.getThreadProjection(used)).thread.deletedAt);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("del-p"),
      threadId: parentId,
    });
    assert.isNotNull((yield* orchestrator.getThreadProjection(used)).thread.deletedAt);
    assert.include(
      String(
        (yield* forkThread("orphan", parentId, ThreadId.make("sc-del-orphan"), {
          sideChat: true,
        }).pipe(Effect.flip)).cause,
      ),
      "was deleted",
    );
  }).pipe(Effect.provide(layerCodex)),
);

it.effect(
  "archiving a parent stops and archives its side chats; unarchiving brings them back",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [parentId, busy, archivedFirst, delegating] = [
        ThreadId.make("sc-ar-p"),
        ThreadId.make("sc-ar-b"),
        ThreadId.make("sc-ar-a"),
        ThreadId.make("sc-ar-d"),
      ];
      yield* seedStableParent(parentId, "sc-ar-r");
      for (const [key, target] of [
        ["b", busy],
        ["a", archivedFirst],
        ["d", delegating],
      ] as const)
        yield* forkThread(`ar-f-${key}`, parentId, target, { sideChat: true });
      const queuedRunId = RunId.make("ar-busy-q");
      yield* writeRun(busy, RunId.make("ar-busy-r"), 1, "running", { text: "Run" });
      yield* writeRun(busy, queuedRunId, 2, "queued", { text: "Next" });
      for (const t of [parentId, busy])
        yield* writeSession(t, ProviderSessionId.make(`${t}:s`), { status: "running" });
      const delRunId = RunId.make("ar-del-r");
      yield* writeRun(delegating, delRunId, 1, "completed", { text: "Delegate" });
      yield* writeEvents([
        {
          id: EventId.make("ar-task"),
          type: "subagent.updated",
          threadId: delegating,
          occurredAt: now,
          payload: {
            id: NodeId.make("ar-task"),
            threadId: delegating,
            runId: delRunId,
            parentNodeId: NodeId.make("ar-n"),
            origin: "app_owned",
            createdBy: "agent",
            driver: codexDriver,
            providerInstanceId: codexInstanceId,
            providerThreadId: null,
            childThreadId: ThreadId.make("ar-child"),
            nativeTaskRef: null,
            prompt: "Review",
            title: null,
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ]);
      const archivedAt = (t: ThreadId) =>
        orchestrator.getThreadProjection(t).pipe(Effect.map((p) => p.thread.archivedAt));
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("ar-c"),
        threadId: archivedFirst,
      });
      const childAt = yield* archivedAt(archivedFirst);
      assert.isNotNull(childAt);
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("ar-p"),
        threadId: parentId,
      });
      const busyProj = yield* orchestrator.getThreadProjection(busy);
      assert.isTrue(
        busyProj.thread.archivedAt !== null &&
          busyProj.runs.find((r) => r.id === queuedRunId)?.status === "cancelled" &&
          busyProj.providerSessions.length === 0,
      );
      assert.deepEqual(yield* archivedAt(archivedFirst), childAt);
      assert.isNull(yield* archivedAt(delegating));
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unar-p"),
        threadId: parentId,
      });
      assert.deepEqual(
        [yield* archivedAt(parentId), yield* archivedAt(busy), yield* archivedAt(archivedFirst)],
        [null, null, childAt],
      );
    }).pipe(Effect.provide(layerCodex)),
);

it.effect("a side chat opened during the parent's first turn starts from a digest", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const [gpId, parentId, childId] = [
      ThreadId.make("sc-b-gp"),
      ThreadId.make("sc-b-p"),
      ThreadId.make("sc-b-c"),
    ];
    const gpRun = RunId.make("sc-b-gp-r");
    yield* createThread(gpId);
    yield* writeRun(gpId, gpRun, 1, "completed", { text: "GRANDPARENT_MARKER", stable: true });
    yield* forkThread("sc-b-pf", gpId, parentId, { sourcePoint: { type: "run", runId: gpRun } });
    const { thread } = yield* orchestrator.getThreadProjection(parentId);
    yield* writeEvents([
      {
        id: EventId.make("sc-b-imp"),
        type: "thread.metadata-updated",
        threadId: parentId,
        occurredAt: now,
        payload: { ...thread, historyOrigin: "v1_import" },
      },
      {
        id: EventId.make("sc-b-imp-item"),
        type: "turn-item.updated",
        threadId: parentId,
        occurredAt: now,
        payload: userItemPayload(
          parentId,
          null,
          MessageId.make("sc-b-imp-m"),
          "PARENT_IMPORTED_MARKER",
          1,
          now,
        ),
      },
    ]);
    yield* writeRun(parentId, RunId.make("sc-b-rb"), 1, "rolled_back", {
      text: "PARENT_ROLLED_BACK_MARKER",
    });
    yield* writeRun(parentId, RunId.make("sc-b-run"), 2, "running", {
      text: "PARENT_RUNNING_MARKER",
    });
    yield* writeRun(parentId, RunId.make("sc-b-q"), 3, "queued", { text: "PARENT_QUEUED_MARKER" });
    yield* forkThread("sc-b-f", parentId, childId, { sideChat: true });
    assert.equal(
      (yield* forkThread("nested", childId, ThreadId.make("sc-b-nested"), { sideChat: true }).pipe(
        Effect.flip,
      ))._tag,
      "OrchestratorDispatchError",
    );
    assert.equal(
      (yield* forkThread("onto-p", childId, parentId, { sideChat: true }).pipe(Effect.flip))._tag,
      "OrchestratorThreadAlreadyExistsError",
    );
    assert.include(
      String(
        (yield* orchestrator
          .dispatch({
            type: "thread.merge_back",
            commandId: CommandId.make("busy-mb"),
            sourceThreadId: childId,
            targetThreadId: parentId,
            sourcePoint: { type: "latest_stable" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip)).cause,
      ),
      "active work",
    );
    yield* sendMessage(childId, "sc-b-msg");
    const summary = (yield* orchestrator.getThreadProjection(childId)).contextHandoffs[0]!
      .summaryText;
    assert.isAbove(
      summary.indexOf("- User: PARENT_IMPORTED_MARKER"),
      summary.indexOf("- User: GRANDPARENT_MARKER"),
    );
    assert.include(summary, "- User: PARENT_RUNNING_MARKER");
    assert.notInclude(summary, "PARENT_ROLLED_BACK_MARKER");
    assert.notInclude(summary, "PARENT_QUEUED_MARKER");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("sc-b-del"),
      threadId: parentId,
    });
    assert.isNotNull((yield* orchestrator.getThreadProjection(childId)).thread.deletedAt);
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("merge-back rejects a second fork's context until the first is consumed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentId = ThreadId.make("mb-p");
    const parentRunId = RunId.make("mb-p-r");
    yield* createThread(parentId);
    yield* writeRun(parentId, parentRunId, 1, "completed", { text: "Parent" });
    const forkAndRun = (name: string, src = parentId, srcRun = parentRunId, sideChat = true) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`mb-${name}`);
        const runId = RunId.make(`mb-${name}-r`);
        yield* forkThread(`mb-f-${name}`, src, threadId, {
          sourcePoint: { type: "run", runId: srcRun },
          sideChat,
        });
        yield* writeRun(threadId, runId, 1, "completed", { text: name });
        return { threadId, runId };
      });
    const mergeBack = (
      id: string,
      src: { threadId: ThreadId; runId: RunId },
      targetThreadId = parentId,
    ) =>
      orchestrator.dispatch({
        type: "thread.merge_back",
        commandId: CommandId.make(id),
        sourceThreadId: src.threadId,
        targetThreadId,
        sourcePoint: { type: "run", runId: src.runId },
        createdBy: "user",
        creationSource: "web",
      });
    const first = yield* forkAndRun("first");
    const second = yield* forkAndRun("second");
    yield* mergeBack("mb-1", first);
    assert.include(
      String(
        (yield* sendMessage(parentId, "mb-fresh", "Start over", { freshContext: true }).pipe(
          Effect.flip,
        )).cause,
      ),
      "apply the merged context first",
    );
    assert.include(
      String((yield* mergeBack("mb-2", second).pipe(Effect.flip)).cause),
      "pending context from another side chat or fork",
    );
    yield* mergeBack("mb-1-again", first);
    const nested = yield* forkAndRun("nested", first.threadId, first.runId, false);
    yield* mergeBack("mb-nested", nested, first.threadId);
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(parentId)).contextTransfers
        .filter((t) => t.type === "merge_back")
        .map((t) => [t.sourceThreadId, t.status]),
      [
        [first.threadId, "superseded"],
        [first.threadId, "pending"],
      ],
    );
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("mb-ar"),
      threadId: first.threadId,
    });
    assert.equal(
      (yield* mergeBack("mb-into-ar", nested, first.threadId).pipe(Effect.flip))._tag,
      "OrchestratorDispatchError",
    );
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("mb-del"),
      threadId: first.threadId,
    });
    assert.equal(
      (yield* mergeBack("mb-into-del", nested, first.threadId).pipe(Effect.flip))._tag,
      "OrchestratorDispatchError",
    );
  }).pipe(Effect.provide(layerCodex)),
);

it.effect("a native fork whose source session is gone starts fresh with the source history", () =>
  Effect.gen(function* () {
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "test-model" };
    const started = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2TurnInput>();
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...makeStubAdapter(instanceId, driver, ClaudeProviderCapabilitiesV2),
      openSession: (input) =>
        DateTime.now.pipe(
          Effect.map((now): ProviderAdapter.ProviderAdapterV2SessionRuntime => ({
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/tmp/fork-missing",
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.never,
            ensureThread: ({ threadId, existingProviderThread }) =>
              Effect.succeed({
                ...existingProviderThread!,
                appThreadId: threadId,
                nativeThreadRef: { driver, nativeId: "native-fresh", strength: "strong" },
                status: "idle",
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) => Deferred.succeed(started, turn).pipe(Effect.asVoid),
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die(new Error("unused")),
            rollbackThread: () => Effect.die(new Error("unused")),
            forkThread: ({ sourceProviderThread }) =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver,
                  providerThreadId: sourceProviderThread.id,
                  cause:
                    "Session not found: native-deleted-source; authorization=BearerSyntheticSecret",
                }),
              ),
          })),
        ),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const [srcId, tgtId, ptId, srcRun] = [
        ThreadId.make("fm-src"),
        ThreadId.make("fm-tgt"),
        ProviderThreadId.make("fm-pt"),
        RunId.make("fm-run"),
      ];
      yield* createThread(srcId, "Missing source", modelSelection);
      yield* writeProviderThread(ptId, srcId, "fm-pt", {
        driver,
        instanceId,
        nativeId: "native-deleted-source",
      });
      yield* writeRun(srcId, srcRun, 1, "completed", {
        text: "FORKED_SOURCE_MARKER",
        instanceId,
        providerThreadId: ptId,
      });
      yield* forkThread("fm-fork", srcId, tgtId, { sourcePoint: { type: "run", runId: srcRun } });
      yield* sendMessage(tgtId, "fm-cont", "Continue", { modelSelection });
      for (let i = 0; i < 5; i++) {
        yield* worker.drain();
        yield* TestClock.adjust("1 second");
      }
      const projection = yield* orchestrator.getThreadProjection(tgtId);
      assert.deepEqual(
        [
          projection.runs[0]?.status,
          projection.contextTransfers[0]?.status,
          projection.providerThreads[0]?.forkedFrom,
        ],
        ["running", "resolved_portable", null],
      );
      assert.include(JSON.stringify(yield* Deferred.await(started)), "FORKED_SOURCE_MARKER");
      const notices = projection.turnItems.flatMap((item) =>
        item.type === "system_notice" ? [item.message] : [],
      );
      assert.lengthOf(notices, 1);
      assert.include(notices[0], "Session not found: native-deleted-source");
      assert.notInclude(notices[0], "BearerSyntheticSecret");
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "fork-missing" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect(
  "a fork uses the fork support the source session negotiated, not the adapter's static capabilities",
  () => {
    const driver = ProviderDriverKind.make("antigravity");
    const instanceId = ProviderInstanceId.make("antigravity");
    const modelSelection = { instanceId, model: "test-model" };
    return Effect.gen(function* () {
      const [srcId, tgtId, ptId, srcRun, sessId] = [
        ThreadId.make("fn-src"),
        ThreadId.make("fn-tgt"),
        ProviderThreadId.make("fn-pt"),
        RunId.make("fn-run"),
        ProviderSessionId.make("fn-sess"),
      ];
      yield* createThread(srcId, "Negotiated", modelSelection);
      yield* writeSession(srcId, sessId, {
        driver,
        instanceId,
        capabilities: {
          ...ClaudeProviderCapabilitiesV2,
          threads: {
            ...ClaudeProviderCapabilitiesV2.threads,
            canForkThread: true,
            canForkFromTurn: false,
          },
        },
      });
      yield* writeProviderThread(ptId, srcId, "fn-pt", {
        driver,
        instanceId,
        providerSessionId: sessId,
        nativeId: "native-neg",
      });
      yield* writeRun(srcId, srcRun, 1, "completed", { instanceId, providerThreadId: ptId });
      yield* forkThread("fn-fork", srcId, tgtId, { sourcePoint: { type: "run", runId: srcRun } });
      yield* sendMessage(tgtId, "fn-cont", "Continue", { modelSelection });
      const target = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(tgtId);
      assert.lengthOf(target.contextHandoffs, 0);
      assert.equal(target.providerThreads[0]?.forkedFrom?.providerThreadId, ptId);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "fork-negotiated" },
          ProviderAdapterRegistry.layerFromAdapters([
            makeStubAdapter(instanceId, driver, {
              ...ClaudeProviderCapabilitiesV2,
              threads: {
                ...ClaudeProviderCapabilitiesV2.threads,
                canForkThread: false,
                canForkFromTurn: false,
              },
            }),
          ]),
          { runEffectWorker: false },
        ),
      ),
    );
  },
);

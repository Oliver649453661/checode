import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type RunId,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@cheche/shared/assistantCitations";
import { projectComposerContextForProvider } from "@cheche/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};
const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const watchEvent = (
  predicate: (event: OrchestrationV2DomainEvent) => boolean,
  startImmediately = false,
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped(startImmediately ? { startImmediately: true } : undefined),
    ),
  );
const writeEvents = (events: Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"]) =>
  EventSink.EventSinkV2.use((sink) => sink.write({ events }));
const dispatch = (command: Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0]) =>
  Orchestrator.OrchestratorV2.use((o) => o.dispatch(command));
const sendMsg = (
  threadId: ThreadId,
  key: string,
  opts?: {
    readonly text?: string;
    readonly messageId?: MessageId;
    readonly dispatchMode?: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"];
    readonly deliveryIntent?: "auto" | "steer" | "restart";
    readonly modelSelection?: ModelSelection;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server" | "mcp" | "mobile";
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly delegatedCompletion?: {
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly taskIds: ReadonlyArray<NodeId>;
    };
    readonly senderThreadId?: ThreadId;
    readonly context?: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["context"];
  },
) =>
  dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(key),
    threadId,
    messageId: opts?.messageId ?? MessageId.make(`message:${key}`),
    text: opts?.text ?? key,
    attachments: opts?.attachments ?? [],
    dispatchMode: opts?.dispatchMode ?? { type: "queue_after_active" },
    createdBy: opts?.createdBy ?? "user",
    creationSource: opts?.creationSource ?? "web",
    ...(opts?.deliveryIntent === undefined ? {} : { deliveryIntent: opts.deliveryIntent }),
    ...(opts?.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
    ...(opts?.notification === undefined ? {} : { notification: opts.notification }),
    ...(opts?.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: opts.delegatedCompletion }),
    ...(opts?.senderThreadId === undefined ? {} : { senderThreadId: opts.senderThreadId }),
    ...(opts?.context === undefined ? {} : { context: opts.context }),
  });
const promoteRun = (threadId: ThreadId, key: string, queuedRunId: RunId, targetRunId: RunId) =>
  dispatch({
    type: "queued-message.promote-to-steer",
    commandId: CommandId.make(key),
    threadId,
    queuedRunId,
    targetRunId,
  });
const stopRun = (threadId: ThreadId, key: string, runId: RunId, holdQueue?: boolean) =>
  dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(key),
    threadId,
    runId,
    ...(holdQueue === undefined ? {} : { holdQueue }),
  });
const finishActiveTurn = (
  events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  threadId: ThreadId,
  turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  options?: { readonly status?: "completed" | "interrupted"; readonly resume?: boolean },
) =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const status = options?.status ?? "completed";
    const turn = (yield* o.getThreadProjection(threadId)).providerTurns.find(
      (c) => c.runAttemptId === turnInput.attemptId,
    )!;
    const settled = yield* watchEvent(
      (e) =>
        e.type === "run.updated" && e.payload.id === turnInput.runId && e.payload.status === status,
    );
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: turnInput.runOrdinal,
      status,
      failure: null,
      threadDisposition: "reusable",
    });
    yield* Fiber.join(settled);
    yield* worker.drain();
    if (options?.resume) {
      yield* o.resumeQueuedRuns;
      yield* worker.drain();
    }
  });
const seedCohort = (
  threadId: ThreadId,
  parentRunId: RunId,
  parentNodeId: NodeId,
  taskId: NodeId,
  messageId: MessageId,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const parentRun = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
      threadId,
    )).runs.find((r) => r.id === parentRunId)!;
    yield* writeEvents([
      {
        id: EventId.make(`c:${taskId}`),
        type: "run.updated",
        threadId,
        runId: parentRunId,
        occurredAt: now,
        payload: {
          ...parentRun,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId, taskIds: [taskId] },
          },
        },
      },
      {
        id: EventId.make(`t:${taskId}`),
        type: "subagent.updated",
        threadId,
        runId: parentRunId,
        nodeId: taskId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Work",
          title: "Test",
          model: null,
          completionWake: "always",
          completionDelivery: { state: "claimed", observedByRunId: null },
          status: "completed",
          result: "done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ]);
  });

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  options?: {
    readonly canRestart?: boolean;
    readonly canSteer?: boolean;
    readonly interruptingSteer?: boolean;
    readonly steeringAcceptsAttachments?: boolean;
    readonly nativeGoals?: boolean;
    readonly initialSelection?: ModelSelection;
    readonly interruptTurn?: Effect.Effect<void>;
    readonly onSteer?: ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"];
    readonly needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"];
  },
) {
  const harnessDriver = ProviderDriverKind.make(
    options?.nativeGoals === undefined ? "codex" : "opencode",
  );
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const confirmedSteerReads = new Set<string>();
  const initialSelection = options?.initialSelection ?? runSelection;
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: options?.canSteer ?? true,
      activeSteeringInterruptsTools: options?.interruptingSteer ?? false,
      supportsSteeringByInterruptRestart: options?.canRestart ?? false,
      activeSteeringAcceptsAttachments: options?.steeringAcceptsAttachments ?? true,
      ...(options?.nativeGoals === undefined ? {} : { supportsNativeGoals: options.nativeGoals }),
    },
  };
  const onSteer = options?.onSteer ?? (() => Effect.succeed({ delivery: "delivered" as const }));
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver: harnessDriver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    ...(options?.needsOwnTurn === undefined ? {} : { needsOwnTurn: options.needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver: harnessDriver,
            providerTurn: {
              id: ProviderTurnId.make(`pt:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: harnessDriver,
                nativeId: `n:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.sync(() => void started.push(turn)).pipe(
            Effect.andThen(turnUpdated(turn, "running")),
          );
        return {
          instanceId,
          driver: harnessDriver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: harnessDriver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: initialSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`pt:${threadId}`),
              driver: harnessDriver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver: harnessDriver, nativeId: "native", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          isSteerReadConfirmed: (providerTurnId, messageId) =>
            confirmedSteerReads.has(`${providerTurnId}\0${messageId}`),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => void interrupted.push(providerTurnId)).pipe(
              Effect.andThen(options?.interruptTurn ?? Effect.void),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (t) => ProviderTurnId.make(`pt:${t.attemptId}`) === providerTurnId,
                  ),
                  (t) =>
                    turnUpdated(t, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver: harnessDriver,
                          providerThreadId: t.providerThread.id,
                          providerTurnId,
                          runOrdinal: t.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die(new Error("unused")),
          rollbackThread: () => Effect.die(new Error("unused")),
          forkThread: () => Effect.die(new Error("unused")),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { runEffectWorker: false },
  );
  const startFirstTurn = Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:${name}`);
    yield* dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer",
      modelSelection: initialSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* watchEvent(
      (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
    );
    yield* sendMsg(threadId, "first", {
      dispatchMode: { type: "start_immediately" },
      modelSelection: initialSelection,
    });
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
    yield* Fiber.join(running);
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return {
    cwd,
    events,
    started,
    steered,
    steeredSelections,
    interrupted,
    confirmedSteerReads,
    layer,
    startFirstTurn,
  };
});
const goalHarness = Effect.fn("goalHarness")(function* (
  name: string,
  options?: {
    readonly nativeGoals?: boolean;
    readonly needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"];
  },
) {
  const harness = yield* nextTurnSelectionHarness(name, options);
  const send = (id: string, text: string, delivery: "queue" | "auto") =>
    sendMsg(ThreadId.make(`thread:${name}`), id, {
      text,
      modelSelection: runSelection,
      ...(delivery === "queue"
        ? {}
        : {
            dispatchMode: { type: "start_immediately" as const },
            deliveryIntent: "auto" as const,
          }),
    });
  const read = (threadId: ThreadId) =>
    Orchestrator.OrchestratorV2.use((o) =>
      o.getThreadProjection(threadId).pipe(
        Effect.map((p) => ({
          queue: p.runs
            .filter((r) => r.status === "queued")
            .toSorted((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0))
            .map((r) => p.messages.find((m) => m.id === r.userMessageId)?.text),
          started: harness.started.map((t) => t.message.text),
          stopRequested: p.turnItems.some(
            (i) => i.type === "run_interrupt_request" && i.runId === harness.started[0]?.runId,
          ),
        })),
      ),
    );
  return { ...harness, send, read };
});
const layerWithThreadManagement = (
  base: Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>["layer"],
) =>
  ThreadManagementService.layer.pipe(
    Layer.provideMerge(base),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );

it.effect.each([
  { mailbox: false, timing: "during delivery" },
  { mailbox: true, timing: "after delivery" },
  { mailbox: true, timing: "with interrupting native steering" },
] as const)(
  "delivers steering/mailbox ($mailbox) when completion wins $timing",
  ({ mailbox, timing }) =>
    Effect.gen(function* () {
      const steerEntered = yield* Deferred.make<void>();
      const rejectSteer = yield* Deferred.make<void>();
      const harness = yield* nextTurnSelectionHarness(
        `sc-${timing.replaceAll(" ", "-")}-${mailbox}`,
        {
          initialSelection: modelSelection,
          interruptingSteer: timing === "with interrupting native steering",
          onSteer: (turn) =>
            Effect.gen(function* () {
              if (timing === "after delivery") return;
              yield* Deferred.succeed(steerEntered, undefined);
              yield* Deferred.await(rejectSteer);
              return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                cause: "turn completed",
              });
            }),
        },
      );
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* harness.startFirstTurn;
        const first = harness.started[0]!;
        const [messageId, taskId] = [
          MessageId.make("message:steering"),
          NodeId.make("task:mailbox"),
        ];
        if (mailbox) yield* seedCohort(threadId, first.runId, first.rootNodeId, taskId, messageId);
        const sendSteer = sendMsg(threadId, "steer", {
          messageId,
          text: "fix popover",
          attachments: [
            {
              type: "image",
              id: ChatAttachmentId.make("steering-img"),
              name: "a.png",
              mimeType: "image/png",
              sizeBytes: 10,
            },
          ],
          dispatchMode: mailbox
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
          createdBy: mailbox ? "agent" : "user",
          creationSource: mailbox ? "server" : "web",
          ...(mailbox
            ? {
                delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
              }
            : {}),
        });
        yield* sendSteer;
        if (timing === "after delivery") yield* worker.drain();
        const delivery =
          timing === "during delivery" ? yield* worker.runOnce().pipe(Effect.forkScoped) : null;
        if (delivery !== null) yield* Deferred.await(steerEntered);
        const completed = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === first.runId &&
            e.payload.status === "completed",
        );
        const turn = (yield* o.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offerAll(harness.events, [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ]);
        yield* Fiber.join(completed);
        if (delivery !== null) {
          yield* Deferred.succeed(rejectSteer, undefined);
          yield* Fiber.join(delivery);
          const requeued = yield* o.getThreadProjection(threadId);
          assert.isTrue(requeued.runs.some((r) => r.status === "queued"));
          assert.isFalse(
            requeued.visibleTurnItems.some(
              ({ item }) => item.type === "user_message" && item.messageId === messageId,
            ),
          );
        }
        yield* worker.drain();
        yield* o.resumeQueuedRuns;
        yield* worker.drain();
        if (timing === "after delivery") {
          assert.deepEqual(
            [
              harness.steered.length,
              harness.started.length,
              (yield* o.getThreadProjection(threadId)).subagents[0]?.completionDelivery?.state,
            ],
            [1, 1, "delivered"],
          );
          yield* dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("dup"),
            threadId,
            messageId,
          });
          yield* dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("ack"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          assert.equal(
            (yield* o.getThreadProjection(threadId)).subagents[0]?.completionDelivery?.state,
            "acknowledged",
          );
          return;
        }
        assert.deepEqual(
          [harness.started.length, harness.started[1]?.message.messageId, harness.steered.length],
          [2, messageId, timing === "during delivery" ? 1 : 0],
        );
        assert.lengthOf(
          (yield* o.getThreadProjection(threadId)).turnItems.filter((i) =>
            mailbox
              ? i.type === "notification"
              : i.type === "user_message" && i.messageId === messageId,
          ),
          1,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "pull request watch", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-${notice.replaceAll(" ", "-")}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const { thread, providerThreads } = yield* o.getThreadProjection(threadId);
        yield* writeEvents([
          {
            id: EventId.make("composer"),
            type: "thread.model-selection-updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, modelSelection: composerSelection },
          },
          ...(goal === null
            ? []
            : [
                {
                  id: EventId.make("goal"),
                  type: "provider-thread.updated" as const,
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...providerThreads[0]!, goal: { objective: "Ship", status: goal } },
                },
              ]),
        ]);
        const messageId = MessageId.make("message:notice");
        const summary =
          notice === "pull request watch"
            ? "PR passed"
            : notice === "delegated task question"
              ? "summary" in row
                ? row.summary
                : "Has a question"
              : "BG finished";
        const text = notice === "pull request watch" ? summary : `${summary}\nexit 0`;
        let notification: NonNullable<OrchestrationV2ConversationMessage["notification"]>;
        if (notice === "pull request watch") {
          const key = { host: "github.com", repository: "example/repo", number: 1 };
          yield* dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("watch"),
            threadId,
            ...key,
            watching: true,
            link: { url: "https://github.com/example/repo/pull/1", source: "agent" },
          });
          const watch = (yield* o.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
          assert.isDefined(watch);
          yield* dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("sync"),
            threadId,
            ...key,
            startedAt: watch.startedAt,
            watch,
            wake: {
              messageId,
              text,
              notification: { source: { kind: "monitor" }, outcome: "updated", summary },
            },
          });
          notification = {
            source: {
              kind: "monitor",
              pullRequest: { ...key, watchStartedAt: watch.startedAt, headSha: watch.headSha },
            },
            outcome: "updated",
            summary,
          };
        } else {
          notification =
            notice === "delegated task question"
              ? {
                  source: {
                    kind: "delegated_task",
                    taskIds: [NodeId.make("task:q")],
                    childThreadId: ThreadId.make("thread:q"),
                  },
                  outcome: "updated",
                  summary,
                }
              : { source: { kind: "command" }, outcome: "completed", summary };
          yield* sendMsg(threadId, "wake", {
            messageId,
            text,
            notification,
            createdBy: "agent",
            creationSource: "server",
          });
        }
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const after = yield* o.getThreadProjection(threadId);
        assert.deepEqual(
          [
            steered,
            after.runs.some((r) => r.status === "queued"),
            after.messages.find((c) => c.id === messageId)?.notification,
          ],
          [steers ? [text] : [], !steers, notification],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "steers the whole queue once in order and rejects stale batches without partial delivery",
  () =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("send-all-queued");
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        for (const text of ["alpha", "beta"])
          yield* sendMsg(threadId, text, { modelSelection: runSelection });
        const queued = () =>
          o
            .getThreadProjection(threadId)
            .pipe(
              Effect.map(({ runs }) => runs.filter((r) => r.status === "queued").map((r) => r.id)),
            );
        const ids = yield* queued();
        const cmd = {
          type: "queue.send-all" as const,
          commandId: CommandId.make("send-all"),
          threadId,
          targetRunId: started[0]!.runId,
          queuedRunIds: ids,
        };
        yield* dispatch({
          ...cmd,
          commandId: CommandId.make("stale-q"),
          queuedRunIds: [...ids].reverse(),
        }).pipe(Effect.flip);
        const { thread } = yield* o.getThreadProjection(threadId);
        const select = (sel: ModelSelection) =>
          writeEvents([
            {
              id: EventId.make("sel:" + sel.options?.length),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: thread.updatedAt,
              payload: { ...thread, modelSelection: sel },
            },
          ]);
        yield* select(composerSelection);
        yield* dispatch({ ...cmd, commandId: CommandId.make("stale-m") }).pipe(Effect.flip);
        assert.deepEqual(yield* queued(), ids);
        yield* select(runSelection);
        yield* dispatch(cmd);
        yield* dispatch(cmd);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual([steered, yield* queued()], [["alpha", "beta"], []]);
        for (const text of ["gamma", "/compact"])
          yield* sendMsg(threadId, text, { modelSelection: runSelection });
        const withCmd = yield* queued();
        yield* dispatch({ ...cmd, commandId: CommandId.make("bad"), queuedRunIds: withCmd }).pipe(
          Effect.flip,
        );
        assert.deepEqual(yield* queued(), withCmd);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  "partial",
  "Pi compaction and restart",
  "model switch before unread recovery",
  "receipt",
] as const)("preserves reordered Send all deliveries through %s", (timing) =>
  Effect.gen(function* () {
    const switchModel = timing === "model switch before unread recovery";
    const nextSelection = { ...runSelection, model: "model-B" };
    const nativeReceipts = timing === "receipt" || switchModel;
    const compacting = timing === "Pi compaction and restart";
    const held: MessageId[] = [];
    const harness = yield* nextTurnSelectionHarness(`batch-${timing}`, {
      onSteer: (turn): ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"]> => {
        if (compacting)
          return Effect.sync(() => {
            held.push(turn.message.messageId);
            return { delivery: "held" } as const;
          });
        if (nativeReceipts)
          return Queue.offer(harness.events, {
            type: "steer.updated",
            driver,
            threadId: turn.threadId,
            runId: turn.runId,
            messageId: turn.message.messageId,
            status: "pending",
          }).pipe(Effect.asVoid);
        return Effect.succeed({ delivery: "delivered" });
      },
    });
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* harness.startFirstTurn;
      for (const text of ["one", "two", "three"])
        yield* sendMsg(threadId, text, {
          messageId: MessageId.make(text),
          ...(switchModel ? {} : { modelSelection: runSelection }),
        });
      const before = yield* o.getThreadProjection(threadId);
      const active = before.runs.find((r) => r.status === "running")!;
      const [one, two, three] = before.runs.filter((r) => r.status === "queued");
      yield* dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("reorder"),
        threadId,
        runId: three!.id,
        beforeRunId: one!.id,
      });
      yield* dispatch({
        type: "queue.send-all",
        commandId: CommandId.make("batch"),
        threadId,
        targetRunId: active.id,
        queuedRunIds: [three!.id, one!.id, two!.id],
      });
      if (compacting) {
        yield* worker.runOnce();
        assert.deepEqual(held, ["three"]);
      }
      const restarting = timing === "partial" || compacting;
      if (restarting) {
        if (timing === "partial") {
          yield* worker.runOnce();
          assert.deepEqual(harness.steered, ["three"]);
        }
        yield* outbox.claimNext({ workerId: "old", effectTypes: ["provider-turn.steer"] });
        assert.equal((yield* outbox.reconcileAfterProcessLoss).cancelled, 2);
      }
      if (nativeReceipts) {
        yield* worker.drain();
        assert.deepEqual(harness.steered, ["three", "one", "two"]);
      }
      if (switchModel)
        yield* dispatch({
          type: "thread.model-selection.set",
          threadId,
          commandId: CommandId.make("sw"),
          modelSelection: nextSelection,
        });
      if (timing === "receipt") {
        const rec = yield* watchEvent(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.type === "user_message" &&
            e.payload.messageId === "one" &&
            e.payload.status === "completed",
          true,
        );
        yield* Queue.offer(harness.events, {
          type: "steer.updated",
          driver,
          threadId,
          runId: active.id,
          messageId: MessageId.make("one"),
          status: "completed",
          atPromptStart: true,
        });
        yield* Fiber.join(rec);
      }
      const now = yield* DateTime.now;
      const status = restarting ? "cancelled" : nativeReceipts ? "completed" : "interrupted";
      yield* writeEvents([
        {
          id: EventId.make("te"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...before.providerTurns[0]!, status, completedAt: now },
        },
        {
          id: EventId.make("re"),
          type: "run.updated",
          threadId,
          runId: active.id,
          occurredAt: now,
          payload: { ...active, status, completedAt: now },
        },
      ]);
      yield* o.recoverDelegatedTasks;
      yield* worker.drain();
      const after = yield* o.getThreadProjection(threadId);
      if (switchModel) assert.deepEqual(harness.started[1]?.modelSelection, nextSelection);
      const queued = after.runs
        .filter((r) => r.status === "queued")
        .toSorted((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
      assert.deepEqual(
        [
          ...harness.started.slice(1).map((t) => t.message.messageId),
          ...queued.map((r) => r.userMessageId),
        ],
        timing === "partial"
          ? ["one", "two"]
          : timing === "receipt"
            ? ["three", "two"]
            : ["three", "one", "two"],
      );
      if (restarting)
        assert.isTrue(queued.every((r) => r.queueHeld && r.queueHoldReason === "restart"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("sends a selected held message once and preserves the remaining queue order", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("send-held");
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      for (const text of ["queued-first", "selected", "queued-last"])
        yield* sendMsg(threadId, text, { modelSelection: runSelection });
      const before = yield* o.getThreadProjection(threadId);
      const selected = before.runs.find((r) => r.userMessageId === "message:selected")!;
      const now = yield* DateTime.now;
      yield* writeEvents([
        ...before.runs.map((r) => ({
          id: EventId.make(`r:${r.id}`),
          type: "run.updated" as const,
          threadId,
          runId: r.id,
          occurredAt: now,
          payload:
            r.status === "queued"
              ? { ...r, queueHeld: true }
              : { ...r, status: "cancelled" as const, completedAt: now },
        })),
        ...before.providerTurns.map((t) => ({
          id: EventId.make(`t:${t.id}`),
          type: "provider-turn.updated" as const,
          threadId,
          occurredAt: now,
          payload: { ...t, status: "cancelled" as const, completedAt: now },
        })),
      ]);
      const cmd = {
        type: "queued-run.start" as const,
        commandId: CommandId.make("sel"),
        threadId,
        runId: selected.id,
      };
      yield* dispatch(cmd);
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      yield* dispatch(cmd);
      assert.deepEqual([started.map((i) => i.message.text), steered], [["first", "selected"], []]);
      assert.deepEqual(
        (yield* o.getThreadProjection(threadId)).runs
          .filter((r) => r.status === "queued")
          .map((r) => r.userMessageId),
        [MessageId.make("message:queued-first"), MessageId.make("message:queued-last")],
      );
      assert.equal(
        (yield* dispatch({ ...cmd, commandId: CommandId.make("dup") }).pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["preparing", "starting"] as const)(
  "delivers a deferred steer for a %s run",
  (status) =>
    Effect.gen(function* () {
      const restarting = status === "starting";
      const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
        `def-${status}`,
        { canRestart: restarting, canSteer: !restarting },
      );
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const before = yield* o.getThreadProjection(threadId);
        const [run, turn, now] = [before.runs[0]!, before.providerTurns[0]!, yield* DateTime.now];
        yield* writeEvents([
          {
            id: EventId.make("sr"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("st"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ]);
        yield* sendMsg(threadId, "q", {
          messageId: MessageId.make("q"),
          text: "steer after setup",
        });
        const queued = (yield* o.getThreadProjection(threadId)).runs.find(
          (c) => c.userMessageId === "q",
        )!;
        yield* sendMsg(threadId, "qc", { messageId: MessageId.make("qc"), text: "/compact" });
        const compact = (yield* o.getThreadProjection(threadId)).runs.find(
          (c) => c.userMessageId === "qc",
        )!;
        yield* promoteRun(threadId, "pc", compact.id, run.id);
        assert.equal(
          (yield* o.getThreadProjection(threadId)).runs.find((c) => c.id === compact.id)!
            .queuePosition,
          1,
        );
        yield* promoteRun(threadId, "p1", queued.id, run.id);
        yield* promoteRun(threadId, "p1", queued.id, run.id);
        let secondId: RunId | undefined;
        if (restarting) {
          yield* sendMsg(threadId, "q2", { messageId: MessageId.make("q2"), text: "second steer" });
          secondId = (yield* o.getThreadProjection(threadId)).runs.find(
            (c) => c.userMessageId === "q2",
          )!.id;
          yield* promoteRun(threadId, "p2", secondId, run.id);
        }
        const secondReDeferred = yield* watchEvent(
          (e) =>
            e.type === "run.updated" && e.payload.id === secondId && e.payload.status === "queued",
        );
        const secondPromoted = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === secondId &&
            e.payload.status === "cancelled",
        );
        const promoted = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === queued.id &&
            e.payload.status === "cancelled",
        );
        yield* worker.drain();
        assert.deepEqual(steered, []);
        yield* writeEvents([
          {
            id: EventId.make("ready"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ]);
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
        yield* Fiber.join(promoted);
        if (restarting) {
          yield* Fiber.join(secondReDeferred);
          yield* worker.drain();
          yield* Fiber.join(secondPromoted);
          yield* worker.drain();
          assert.deepEqual(
            started.map((t) => t.message.text),
            ["first", "steer after setup", "second steer"],
          );
        } else {
          yield* worker.drain();
          assert.deepEqual([steered, started.length], [["steer after setup"], 1]);
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "does not requeue a direct steer after confirmed read when the steer RPC fails late",
  () =>
    Effect.gen(function* () {
      let harnessRef:
        | {
            readonly confirmedSteerReads: Set<string>;
            readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
          }
        | undefined;
      const harness = yield* nextTurnSelectionHarness("late-rpc", {
        onSteer: (turn) =>
          Effect.gen(function* () {
            harnessRef!.confirmedSteerReads.add(
              `${turn.providerTurnId}\0${turn.message.messageId}`,
            );
            yield* Queue.offer(harnessRef!.events, {
              type: "steer.updated",
              driver,
              threadId: turn.threadId,
              runId: turn.runId,
              messageId: turn.message.messageId,
              status: "completed",
              atPromptStart: true,
            });
            return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
              cause: "late error",
            });
          }),
      });
      harnessRef = harness;
      yield* Effect.gen(function* () {
        const threadId = yield* harness.startFirstTurn;
        const messageId = MessageId.make("m:conf");
        const ingested = yield* watchEvent(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.type === "user_message" &&
            e.payload.messageId === messageId &&
            e.payload.steerReadConfirmed === true,
          true,
        );
        yield* sendMsg(threadId, "d", {
          messageId,
          text: "read",
          modelSelection: runSelection,
          dispatchMode: { type: "steer_active", targetRunId: harness.started[0]!.runId },
        });
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        yield* Fiber.join(ingested);
        assert.deepEqual(
          (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId)).runs.filter(
            (r) => r.status === "queued",
          ),
          [],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["stop-before-decline", "queued-model"] as const)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(`dec-${timing}`, {
        onSteer: (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const steerSel = { ...runSelection, model: "steer-model" };
        if (timing === "stop-before-decline")
          beforeDecline = stopRun(threadId, "stop", first.runId, true).pipe(
            Effect.provideService(Orchestrator.OrchestratorV2, o),
            Effect.asVoid,
            Effect.orDie,
          );
        else {
          yield* sendMsg(threadId, "qm", {
            messageId: MessageId.make("qm"),
            modelSelection: composerSelection,
          });
          beforeDecline = Effect.forEach(["later", "sl"], (id) =>
            sendMsg(threadId, id, {
              messageId: MessageId.make(id),
              dispatchMode:
                id === "sl"
                  ? { type: "steer_active", targetRunId: first.runId }
                  : { type: "queue_after_active" },
            }),
          ).pipe(
            Effect.provideService(Orchestrator.OrchestratorV2, o),
            Effect.asVoid,
            Effect.orDie,
          );
        }
        const messageId = MessageId.make("m:dec");
        yield* sendMsg(threadId, "steer", {
          messageId,
          ...(timing === "queued-model" ? { modelSelection: steerSel } : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
        });
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const pending = yield* o.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (r) => r.userMessageId === messageId && r.id !== first.runId,
        );
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          return;
        }
        assert.deepEqual(queued?.modelSelection, steerSel);
        assert.deepEqual(
          pending.runs
            .filter((r) => r.status === "queued")
            .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
            .map((r) => r.userMessageId),
          [MessageId.make("qm"), messageId, MessageId.make("later"), MessageId.make("sl")],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("queues a delegated completion wake whose steer the provider declined", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "declined-wake",
      {
        onSteer: (turn) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerDeclinedError({
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
            }),
          ),
      },
    );
    yield* Effect.gen(function* () {
      const threadId = yield* startFirstTurn;
      const [first, messageId, taskId] = [started[0]!, MessageId.make("m:dw"), NodeId.make("t:dw")];
      yield* seedCohort(threadId, first.runId, first.rootNodeId, taskId, messageId);
      yield* sendMsg(threadId, "wake", {
        messageId,
        delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.equal(
        (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === messageId,
        )?.status,
        "queued",
      );
      yield* finishActiveTurn(events, threadId, first, { resume: true });
      assert.equal(started[1]?.message.messageId, messageId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "refuses a limited caller's steer into a turn started before its thread was lowered",
  () =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-above");
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower"),
          threadId,
          runtimeMode: "approval-required",
        });
        const steer = sendMsg(threadId, "s", {
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal(
          (yield* steer.pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip))
            ._tag,
          "OrchestratorThreadAboveModeLimitError",
        );
        yield* steer;
        yield* worker.drain();
        const attempt = (yield* o.getThreadProjection(threadId)).attempts[0]!;
        yield* writeEvents([
          {
            id: EventId.make("sup"),
            type: "run-attempt.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...attempt, startedModes: supervised },
          },
        ]);
        yield* sendMsg(threadId, "s2", {
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.provideService(DispatchModeLimit, supervised));
        yield* worker.drain();
        assert.lengthOf(steered, 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("queues a limited caller's steer into a turn that is not running yet", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-not-ready");
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const turn = (yield* o.getThreadProjection(threadId)).providerTurns[0]!;
      yield* writeEvents([
        {
          id: EventId.make("tp"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...turn, status: "pending" },
        },
      ]);
      const steer = (name: string) =>
        sendMsg(threadId, name, {
          messageId: MessageId.make(name),
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const runOf = (name: string) =>
        o
          .getThreadProjection(threadId)
          .pipe(Effect.map((p) => p.runs.find((r) => r.userMessageId === name)!));
      yield* steer("parked").pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const parked = yield* runOf("parked");
      assert.equal(parked.steerWhenReadyRunId, started[0]!.runId);
      yield* dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId,
        runId: parked.id,
        text: "rewritten",
      }).pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.isUndefined((yield* runOf("parked")).steerWhenReadyRunId);
      yield* steer("steer").pipe(Effect.provideService(DispatchModeLimit, supervised));
      const queued = yield* runOf("steer");
      assert.isUndefined(queued.steerWhenReadyRunId);
      yield* promoteRun(threadId, "p", queued.id, started[0]!.runId).pipe(
        Effect.provideService(DispatchModeLimit, supervised),
        Effect.flip,
      );
      assert.isUndefined((yield* runOf("steer")).steerWhenReadyRunId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("compact-order");
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const lock = (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        threadId,
        Effect.void,
      );
      yield* finishActiveTurn(events, threadId, started[0]!, { resume: true });
      const compactRunning = yield* watchEvent(
        (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
      );
      yield* sendMsg(threadId, "compact", {
        text: "/compact",
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(compactRunning);
      yield* lock;
      const sendAgent = (cw: string) =>
        o.getThreadProjection(threadId).pipe(
          Effect.flatMap((p) =>
            sendMsg(threadId, cw, {
              text: cw,
              dispatchMode: {
                type: "steer_active",
                targetRunId: p.runs.find((r) => r.status === "running")!.id,
              },
              deliveryIntent: "auto",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("orch"),
            }),
          ),
          Effect.andThen(worker.drain()),
        );
      yield* sendAgent("ALPHA");
      yield* sendAgent("BRAVO");
      assert.deepEqual(
        [
          steered,
          (yield* o.getThreadProjection(threadId)).runs.filter((r) => r.status === "queued").length,
        ],
        [[], 2],
      );
      const alphaRunning = yield* watchEvent(
        (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
      );
      yield* finishActiveTurn(events, threadId, started[1]!, { resume: true });
      yield* Fiber.join(alphaRunning);
      yield* lock;
      yield* sendAgent("CHARLIE");
      const delivered = [...steered, ...started.slice(3).map((t) => t.message.text)]
        .map((t) => t.split("\n").at(-1))
        .filter((t) => t === "BRAVO" || t === "CHARLIE");
      assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steered-wake",
      { canRestart: true, canSteer: false },
    );
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const origin = started[0]!;
      const [firstId, sibId, now] = [NodeId.make("sw-1"), NodeId.make("sw-2"), yield* DateTime.now];
      yield* writeEvents(
        [firstId, sibId].map((taskId) => ({
          id: EventId.make(`s:${taskId}`),
          type: "subagent.updated" as const,
          threadId,
          runId: origin.runId,
          nodeId: taskId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId,
            runId: origin.runId,
            parentNodeId: origin.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("env:box"),
              threadId: ThreadId.make(`r:${taskId}`),
              label: "box",
            },
            nativeTaskRef: null,
            prompt: "Work",
            title: null,
            model: null,
            completionWake: "always" as const,
            completionDelivery: { state: "pending" as const, observedByRunId: null },
            status: "running" as const,
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        })),
      );
      yield* finishActiveTurn(events, threadId, origin);
      const complete = (taskId: NodeId) =>
        dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`rc:${taskId}`),
          parentThreadId: threadId,
          taskId,
          status: "completed",
          result: "done",
          stoppedThere: "ran-out",
        });
      yield* complete(firstId);
      const d = (yield* o.getThreadProjection(threadId)).runs.find((r) => r.id === origin.runId)!
        .delegatedCompletion!.delivery!;
      yield* sendMsg(threadId, "w1", {
        messageId: d.messageId,
        modelSelection: runSelection,
        delegatedCompletion: {
          parentRunId: origin.runId,
          generation: d.generation,
          taskIds: d.taskIds,
        },
        createdBy: "agent",
        creationSource: "server",
      });
      const wakeRunning = yield* watchEvent(
        (e) =>
          e.type === "provider-turn.updated" &&
          e.payload.status === "running" &&
          e.payload.ordinal === 2,
      );
      yield* o.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(wakeRunning);
      const steeredRunning = yield* watchEvent(
        (e) =>
          e.type === "provider-turn.updated" &&
          e.payload.status === "running" &&
          e.payload.ordinal === 3,
      );
      yield* sendMsg(threadId, "steer-w", {
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[1]!.runId },
      });
      yield* worker.drain();
      yield* Fiber.join(steeredRunning);
      const fuStarted = yield* watchEvent(
        (e) =>
          e.type === "run.updated" &&
          e.payload.userMessageId === "message:fu" &&
          e.payload.status === "starting",
      );
      yield* sendMsg(threadId, "fu", { modelSelection: runSelection });
      yield* finishActiveTurn(events, threadId, started[2]!);
      yield* Fiber.join(fuStarted);
      yield* complete(sibId);
      const final = yield* o.getThreadProjection(threadId);
      assert.deepInclude(
        final.runs.find((r) => r.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [sibId] },
      );
      assert.deepEqual(
        [
          final.subagents.find((t) => t.id === sibId)?.completionDelivery?.state,
          final.subagents.find((t) => t.id === firstId)?.completionDelivery?.state,
        ],
        ["claimed", "delivered"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("rejects expanded steering input before commit while exempting context excerpts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { steered, interrupted, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "oversized",
        { canRestart: true },
      );
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const citation = serializeAssistantCitation({
          version: 1,
          environmentId: EnvironmentId.make("env"),
          threadId,
          messageId: MessageId.make("a"),
          text: "\u0001".repeat(8_000),
          start: 0,
          end: 8_000,
          prefix: "",
          suffix: "",
        });
        const text = `${"x".repeat(80_000)}${citation}`;
        const largeCtxText =
          "Read [one](che-context://v1/terminal/one) and [two](che-context://v1/terminal/two)";
        const context = {
          version: 1 as const,
          records: (["one", "two"] as const).map((id) => ({
            version: 1 as const,
            kind: "terminal" as const,
            contextId: ComposerContextId.make(id),
            label: id,
            terminalId: "t",
            terminalLabel: "T",
            lineStart: 1,
            lineEnd: 1,
            text: "y".repeat(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
          })),
        };
        assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        assert.isAbove(
          projectComposerContextForProvider({ text: largeCtxText, records: context.records })
            .length,
          PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
        );
        const seq = yield* o.getThreadEventSequence(threadId);
        const err = yield* sendMsg(threadId, "over", {
          text,
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          creationSource: "mobile",
        }).pipe(Effect.flip);
        assert.instanceOf(err, Orchestrator.OrchestratorCommandRejectedError);
        assert.include(
          userFacingDispatchErrorMessage(err),
          expandAssistantCitationsForProvider(text).length.toLocaleString("en-US"),
        );
        assert.deepEqual(
          [yield* o.getThreadEventSequence(threadId), steered, interrupted],
          [seq, [], []],
        );
        yield* sendMsg(threadId, "ctx", {
          text: largeCtxText,
          context,
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          creationSource: "mobile",
        });
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.lengthOf(steered, 1);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect.each([
  { label: "steered starts from checkpoint", steered: true },
  { label: "removed snapshots workspace", steered: false },
])("a turn after a queued message $label", ({ steered }) =>
  Effect.gen(function* () {
    const { cwd, events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `base-${steered}`,
    );
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* sendMsg(threadId, "queued", { modelSelection: runSelection });
      const q = (yield* o.getThreadProjection(threadId)).runs.find((r) => r.status === "queued")!;
      yield* steered
        ? promoteRun(threadId, "p", q.id, started[0]!.runId)
        : dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("rm"),
            threadId,
            runId: q.id,
          });
      yield* worker.drain();
      yield* finishActiveTurn(events, threadId, started[0]!);
      yield* sendMsg(threadId, "next", {
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      const end = (yield* o.getThreadProjection(threadId)).checkpoints.find(
        (c) => c.runId === started[0]!.runId,
      )!;
      const commitOf = (ref: string) =>
        ChildProcessSpawner.ChildProcessSpawner.use((s) =>
          s.string(ChildProcess.make("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd })),
        ).pipe(Effect.provide(NodeServices.layer));
      assert.strictEqual(
        (yield* commitOf(`${end.ref.slice(0, end.ref.lastIndexOf("/"))}/${q.ordinal}`)) ===
          (yield* commitOf(end.ref)),
        steered,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a steer after Stop", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("restart-after-stop");
    yield* Effect.gen(function* () {
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* stopRun(threadId, "stop", first.runId);
      assert.include(
        String(
          (yield* sendMsg(threadId, "s", {
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
          }).pipe(Effect.flip)).cause,
        ),
        "is stopping and cannot be steered",
      );
      yield* sendMsg(threadId, "r", {
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: first.runId },
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual([steered, started.map((t) => t.message.text)], [[], ["first", "r"]]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([false, true])(
  "goal dispatch stops the active turn only with native support: %s",
  (nativeGoals) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        `goal-${nativeGoals}`,
        { nativeGoals },
      );
      yield* Effect.gen(function* () {
        const threadId = yield* startFirstTurn;
        yield* send("q", "queued", "queue");
        yield* send("g", "/goal pass", "auto");
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual(
          [steered, yield* read(threadId)],
          [
            [],
            {
              queue: nativeGoals ? ["queued"] : ["queued", "/goal pass"],
              started: nativeGoals ? ["first", "/goal pass"] : ["first"],
              stopRequested: nativeGoals,
            },
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("replays an accepted steer after its target turn completes", () =>
  Effect.gen(function* () {
    const name = "steer-replay";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const manager = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("s"),
        threadId,
        messageId: MessageId.make("m:s"),
        text: "Report",
        attachments: [],
        mode: "steer" as const,
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
      const accepted = yield* manager.sendToThread(input);
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      yield* finishActiveTurn(events, threadId, started[0]!);
      const replayed = yield* manager.sendToThread(input);
      assert.deepEqual(
        [accepted.delivery, replayed.dispatch.replayed, replayed.run.id, steered.length],
        ["steered", true, accepted.run.id, 1],
      );
      assert.equal(
        (yield* manager
          .sendToThread({
            ...input,
            commandId: CommandId.make("f"),
            messageId: MessageId.make("m:f"),
          })
          .pipe(Effect.flip))._tag,
        "ThreadManagementNoSteerableRunError",
      );
    }).pipe(Effect.provide(layerWithThreadManagement(layer)));
  }),
);

it.effect(
  "promoting a message that needs its own turn moves it first, then says it runs next",
  () =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "own-turn",
        { needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$aso")) },
      );
      yield* Effect.gen(function* () {
        const threadId = yield* startFirstTurn;
        yield* send("q", "queued", "queue");
        yield* send("sk", "use $aso", "queue");
        const q = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        )).runs.find((r) => r.userMessageId === "message:sk")!;
        yield* promoteRun(threadId, "p1", q.id, started[0]!.runId);
        const again = yield* promoteRun(threadId, "p2", q.id, started[0]!.runId).pipe(Effect.flip);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual(
          [steered, yield* read(threadId)],
          [[], { queue: ["use $aso", "queued"], started: ["first"], stopRequested: false }],
        );
        assert.include(String(again.cause), "will run when the turn ends");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("promoting next into a compaction stops it and sends it next", () =>
  Effect.gen(function* () {
    const { events, layer, send, read, started, steered, startFirstTurn } =
      yield* goalHarness("compact-promote");
    yield* Effect.gen(function* () {
      const threadId = yield* startFirstTurn;
      yield* send("c", "/compact", "queue");
      yield* send("q", "queued", "queue");
      yield* send("n", "next", "queue");
      const compacting = yield* watchEvent(
        (e) =>
          e.type === "provider-turn.updated" &&
          e.payload.status === "running" &&
          e.payload.runAttemptId !== started[0]!.attemptId,
      );
      yield* finishActiveTurn(events, threadId, started[0]!, { resume: true });
      yield* Fiber.join(compacting);
      const runs = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId)).runs;
      const [compactRun, nextRun] = [
        runs.find((r) => r.userMessageId === "message:c")!,
        runs.find((r) => r.userMessageId === "message:n")!,
      ];
      yield* promoteRun(threadId, "p", nextRun.id, compactRun.id);
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(
        [steered, (yield* read(threadId)).queue, started.map((t) => t.message.text)],
        [[], ["queued"], ["first", "/compact", "next"]],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn when a goal clear ends the goal driving it", () =>
  Effect.gen(function* () {
    const { events, layer, startFirstTurn, send, read, steered } = yield* goalHarness("goal-clear");
    yield* Effect.gen(function* () {
      const threadId = yield* startFirstTurn;
      const pt = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId))
        .providerThreads[0]!;
      const goalSeen = yield* watchEvent(
        (e) => e.type === "provider-thread.updated" && e.payload.goal?.status === "active",
        true,
      );
      yield* Queue.offer(events, {
        type: "provider_thread.updated",
        driver,
        providerThread: { ...pt, goal: { objective: "pass", status: "active" } },
      });
      yield* Fiber.join(goalSeen);
      yield* send("clear", "/goal clear", "auto");
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(
        [steered, yield* read(threadId)],
        [[], { queue: [], started: ["first", "/goal clear"], stopRequested: true }],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an agent's auto send steers past its own explicitly queued message", () =>
  Effect.gen(function* () {
    const name = "agent-auto";
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const manager = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const send = (text: string, mode: "auto" | "queue") =>
        manager.sendToThread({
          projectId: ProjectId.make(`project:${name}`),
          threadId,
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          text,
          attachments: [],
          mode,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("sender"),
        });
      const later = yield* send("later", "queue");
      const now = yield* send("now", "auto");
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(
        [
          later.delivery,
          now.delivery,
          now.run.id === started[0]?.runId,
          steered.map((t) => t.split("\n").at(-1)),
        ],
        ["queued", "steered", true, ["now"]],
      );
    }).pipe(Effect.provide(layerWithThreadManagement(layer)));
  }),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import { AcpProviderCapabilitiesV2 } from "@cheche/provider-acp/server/adapter";
import { makeProviderFailure } from "@cheche/provider-core/server/failure";
import { historyResponseItems } from "@cheche/provider-core/server/handoffBudget";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import { derivePendingBackgroundWork } from "@cheche/shared/orchestrationV2PendingBackgroundWork";
import { assert, describe, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeProviderCapabilitiesV2,
} from "../Adapters/ClaudeAdapterV2.ts";
import {
  CodexProviderCapabilitiesV2,
  canReuseCodexContextUsage,
} from "../Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import { userFacingDispatchErrorMessage } from "../UserFacingErrors.ts";
import { projectThreadProjectionForWire } from "../WireProjection.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const threadId = ThreadId.make("thread:provider-switch");
const projectId = ProjectId.make("project:provider-switch");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER = ProviderDriverKind.make("acp");
const READ_ONLY_POLICY = {
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
} as const;
const READ_ONLY_MIN = { approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } } as const;

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}
type RunStatus = "completed" | "failed" | "interrupted" | "cancelled";
const unimplemented = (driver: ProviderDriverKind, detail: string) =>
  Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));

const makeSharedHistoryRegistry = (
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
  driver: ProviderDriverKind,
  continuationKey: string,
  capabilitiesFor: (instanceId: ProviderInstanceId) => OrchestrationV2ProviderCapabilities,
) =>
  Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
      get: (instanceId) => {
        const adapter = adapters.find((c) => c.instanceId === instanceId);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
            )
          : Effect.succeed(adapter);
      },
      list: () => Effect.succeed(adapters.map((a) => a.instanceId)),
      getMetadata: (instanceId) => {
        const adapter = adapters.find((c) => c.instanceId === instanceId);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
            )
          : Effect.succeed({
              driver,
              continuationKey,
              enabled: true,
              capabilities: capabilitiesFor(instanceId),
            });
      },
    }),
  );

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal?: Readonly<Record<number, string>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterV2SessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly failOpenSession?: boolean;
  readonly heldRunningToolCall?: { readonly id: TurnItemId; readonly toolName: string };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  readonly rollbackTargets?: Array<ProviderAdapter.ProviderAdapterV2RollbackTarget>;
  readonly rollback?: "truncates" | "replaces_native_thread" | "replaces_provider_thread";
  readonly unloadThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["unloadThread"];
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  const responses = input.responseByRunOrdinal ?? {};
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.failOpenSession)
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: input.driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "Provider unavailable",
            requiresSignIn: true,
          });
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        if (input.runtimeStarts !== undefined)
          yield* Ref.update(input.runtimeStarts, (s) => [
            ...s,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        if (input.closedSessions !== undefined)
          yield* Effect.addFinalizer(() =>
            Ref.update(input.closedSessions!, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.unloadThread === undefined ? {} : { unloadThread: input.unloadThread }),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_t, o) =>
                  input.subagentOnlyBackgroundWork && o?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined)
                yield* Ref.update(input.runtimeStarts, (s) => [...s, "replacement"]);
              const createdAt = yield* DateTime.now;
              const gen =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (v) => v + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${gen}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              ) {
                return yield* unimplemented(input.driver, "simulated native resume failure");
              }
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                  Ref.update(input.injectedHistory!, (c) => [
                    ...c,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              ) {
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              }
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (l) => Math.max(0, l - 1))) > 0
              ) {
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ?? new ClaudeBackgroundWorkBlocksQueryReplacementError(),
                });
              }
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publishAll(events, [
                    {
                      type: "provider_turn.updated",
                      driver: input.driver,
                      providerTurn: {
                        id: providerTurnId,
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef: null,
                        ordinal: turnInput.runOrdinal,
                        status: "running",
                        startedAt,
                        completedAt: null,
                      },
                    },
                    {
                      type: "turn_item.updated",
                      driver: input.driver,
                      turnItem: {
                        id: input.heldRunningToolCall.id,
                        threadId: turnInput.threadId,
                        runId: turnInput.runId,
                        nodeId: turnInput.rootNodeId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: turnInput.runOrdinal * 100 + 1,
                        status: "running",
                        title: null,
                        startedAt,
                        completedAt: null,
                        updatedAt: startedAt,
                        type: "dynamic_tool",
                        toolName: input.heldRunningToolCall.toolName,
                        input: {},
                      },
                    },
                  ]);
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const at = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (input.rejectedNativeThreads && input.failedRunOrdinals?.has(turnInput.runOrdinal))
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus: RunStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) || rejectedHistory
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                responses[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const promptDropped = input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                ? { promptDropped: true as const }
                : {};
              const turnBase = {
                id: providerTurnId,
                providerThreadId: turnInput.providerThread.id,
                nodeId: turnInput.rootNodeId,
                runAttemptId: turnInput.attemptId,
                nativeTurnRef: {
                  driver: input.driver,
                  nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                  strength: "strong" as const,
                },
                ordinal: turnInput.runOrdinal,
                startedAt: at,
              };
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              if (reportedUsage !== undefined)
                yield* PubSub.publish(events, {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    ...turnBase,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(at) },
                  },
                });
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal))
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: { ...turnInput.providerThread, status: "error", updatedAt: at },
                });
              yield* PubSub.publishAll(events, [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    ...turnBase,
                    status: terminalStatus,
                    completedAt: at,
                    ...promptDropped,
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: at,
                    completedAt: at,
                    updatedAt: at,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...promptDropped,
                },
              ]);
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented(input.driver, "unused"),
          rollbackThread: ({ providerThread, target }) => {
            input.rollbackTargets?.push(target);
            return input.rollback === undefined
              ? unimplemented(input.driver, "unused")
              : Effect.succeed({
                  providerThread:
                    input.rollback === "truncates" || providerThread.nativeThreadRef === null
                      ? providerThread
                      : {
                          ...providerThread,
                          ...(input.rollback === "replaces_provider_thread"
                            ? {
                                id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                                firstRunOrdinal: null,
                                lastRunOrdinal: null,
                              }
                            : {}),
                          nativeThreadRef: {
                            ...providerThread.nativeThreadRef,
                            nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                          },
                          nativeConversationHeadRef: null,
                        },
                  providerTurns: [],
                  messages: [],
                  runtimeRequests: [],
                });
          },
          forkThread: () => unimplemented(input.driver, "unused"),
        };
        return runtime;
      }),
  };
}

const waitForIdle = Effect.fn("ProviderSwitchTest.waitForIdle")(function* (
  targetThreadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const isIdle = (p: OrchestrationV2ThreadProjection) =>
    p.runs.every((r) => !["queued", "starting", "running", "waiting"].includes(r.status));
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(targetThreadId);
  if (isIdle(current)) return current;
  const [idle] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(targetThreadId)),
    Stream.filter(isIdle),
    Stream.take(1),
    Stream.runCollect,
  );
  return idle ?? (yield* Effect.die(new Error("event stream ended before idle")));
});
const waitForRun = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  targetThreadId: ThreadId,
  ordinal: number,
  statuses: ReadonlyArray<RunStatus> = ["completed", "failed"],
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" &&
        event.threadId === targetThreadId &&
        event.payload.ordinal === ordinal &&
        statuses.includes(event.payload.status as RunStatus),
    ),
    Stream.runHead,
    Effect.andThen(worker.drain()),
  );
const rollbackAndWait = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  targetThreadId: ThreadId,
  commandId: string,
  checkpoint: Pick<OrchestrationV2Checkpoint, "id" | "scopeId">,
  rolledBackOrdinal: number,
  restoreFiles = false,
) =>
  orchestrator
    .dispatch({
      type: "checkpoint.rollback",
      threadId: targetThreadId,
      commandId: CommandId.make(commandId),
      checkpointId: checkpoint.id,
      scopeId: checkpoint.scopeId,
      restoreFiles,
    })
    .pipe(
      Effect.andThen(
        orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.updated" &&
                event.payload.ordinal === rolledBackOrdinal &&
                event.payload.status === "rolled_back") ||
              (event.type === "thread.metadata-updated" && event.payload.rollbackFailure != null),
          ),
          Stream.runHead,
        ),
      ),
      Effect.andThen(worker.drain()),
    );
const createThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  input: {
    readonly commandId: string;
    readonly modelSelection: ModelSelection;
    readonly threadId?: ThreadId;
    readonly projectId?: ProjectId;
    readonly title?: string;
    readonly worktreePath?: string | null;
    readonly createdBy?: "user" | "system";
    readonly creationSource?: "web" | "server";
  },
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(input.commandId),
    threadId: input.threadId ?? threadId,
    projectId: input.projectId ?? projectId,
    createdBy: input.createdBy ?? "user",
    creationSource: input.creationSource ?? "web",
    title: input.title ?? "Provider switch",
    modelSelection: input.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath ?? null,
  });
const dispatchMsg = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  input: {
    readonly id: string;
    readonly text: string;
    readonly modelSelection?: ModelSelection;
    readonly threadId?: ThreadId;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly queue?: boolean;
    readonly freshContext?: boolean;
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly deliveryIntent?: "auto" | "steer";
  },
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(input.id),
    messageId: MessageId.make(input.id),
    threadId: input.threadId ?? threadId,
    createdBy: "user",
    creationSource: "web",
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    ...(input.freshContext ? { freshContext: true } : {}),
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    ...(input.deliveryIntent === undefined ? {} : { deliveryIntent: input.deliveryIntent }),
    dispatchMode: { type: input.queue ? "queue_after_active" : "start_immediately" },
  });
const detachSession = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  targetThreadId: ThreadId,
  providerSessionId: ProviderSessionId,
  commandId: string,
) =>
  orchestrator
    .dispatch({
      type: "provider-session.detach",
      commandId: CommandId.make(commandId),
      threadId: targetThreadId,
      providerSessionId,
    })
    .pipe(Effect.andThen(worker.drain()));
const stripAttemptNativeThreadIds = (
  eventSink: EventSink.EventSinkV2["Service"],
  targetThreadId: ThreadId,
  projection: OrchestrationV2ThreadProjection,
  idPrefix: string,
) =>
  eventSink.write({
    events: projection.attempts.map(({ nativeThreadId: _n, ...attempt }, i) => ({
      id: EventId.make(`${idPrefix}:${i}`),
      type: "run-attempt.updated" as const,
      threadId: targetThreadId,
      occurredAt: projection.thread.createdAt,
      payload: attempt,
    })),
  });
class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  {},
) {}
const failInlineDeliveryWrite = (eventSink: EventSink.EventSinkV2Shape) => {
  const write = eventSink.write;
  return vi.spyOn(eventSink, "write").mockImplementation((input) =>
    input.events.some(
      (e) => e.type === "context-handoff.updated" && e.payload.delivery?.status === "inline",
    )
      ? Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: input.events.length,
            cause: "bookkeeping unavailable",
          }),
        )
      : write(input),
  );
};
const replacementRecordsFor = (p: OrchestrationV2ThreadProjection, runId: string) => [
  ...p.contextHandoffs.filter(
    (h) => h.targetRunId === runId && h.strategy === "full_thread_summary",
  ),
  ...p.contextTransfers.filter(
    (t) => t.targetRunId === runId && t.id.includes("provider_resume_fallback"),
  ),
];
const withReplayLayer = <A, E, R, RE>(
  name: string,
  registry: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2, RE>,
  body: (ctx: {
    readonly cwd: string;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
    readonly eventSink: EventSink.EventSinkV2["Service"];
  }) => Effect.Effect<A, E, R>,
  runtimePolicy: "full" | "minimal" | "cwd-only" = "full",
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const policy =
      runtimePolicy === "full"
        ? { cwd, ...READ_ONLY_POLICY }
        : runtimePolicy === "minimal"
          ? { cwd, ...READ_ONLY_MIN }
          : { cwd };
    return yield* Effect.gen(function* () {
      return yield* body({
        cwd,
        orchestrator: yield* Orchestrator.OrchestratorV2,
        worker: yield* EffectWorker.OrchestrationEffectWorkerV2,
        eventSink: yield* EventSink.EventSinkV2,
      });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name, runtimePolicyOverride: policy }, registry),
      ),
    );
  });

describe("orchestration v2 provider switching", () => {
  it.live.each([
    { failOpenSession: false, rollback: "truncates", native: true },
    { failOpenSession: true, rollback: "truncates", native: true, slashBeforeEdit: true },
    { failOpenSession: false, rollback: "replaces_native_thread", native: false, refuseEdit: true },
  ] as const)(
    "edits the first handoff prompt after a failure (open=$failOpenSession, rollback=$rollback)",
    (scenario) =>
      Effect.gen(function* () {
        const refuseEdit = "refuseEdit" in scenario;
        const slashBeforeEdit = "slashBeforeEdit" in scenario;
        const name = `failed-pred-${scenario.failOpenSession}-${scenario.rollback}-${refuseEdit}-${slashBeforeEdit}`;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const refuseStarts = yield* Ref.make(0);
        const failResumeOnce = yield* Ref.make(false);
        const rollbackTargets: Array<ProviderAdapter.ProviderAdapterV2RollbackTarget> = [];
        const source = scenario.native
          ? CODEX_MODEL_SELECTION
          : { ...GROK_MODEL_SELECTION, instanceId: ProviderInstanceId.make("acp-source") };
        const target = scenario.native ? CLAUDE_MODEL_SELECTION : GROK_MODEL_SELECTION;
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: source.instanceId,
            driver: scenario.native ? CODEX_DRIVER : GROK_DRIVER,
            capabilities: scenario.native ? CodexProviderCapabilitiesV2 : AcpProviderCapabilitiesV2,
            modelSelection: source,
            capturedTurns,
            failOpenSession: scenario.failOpenSession,
            failedRunOrdinals: new Set([1]),
          }),
          makeTestAdapter({
            instanceId: target.instanceId,
            driver: scenario.native ? CLAUDE_DRIVER : GROK_DRIVER,
            capabilities: scenario.native
              ? ClaudeProviderCapabilitiesV2
              : AcpProviderCapabilitiesV2,
            modelSelection: target,
            responseByRunOrdinal: { 4: "The lavender notebook was saved." },
            capturedTurns,
            rollback: scenario.rollback,
            rollbackTargets,
            refuseStarts,
            failResumeOnce,
          }),
        ]);
        yield* withReplayLayer(
          name,
          registry,
          ({ cwd, orchestrator, worker }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "create",
                title: name,
                modelSelection: source,
              });
              const send = (text: string, modelSelection: ModelSelection) =>
                dispatchMsg(orchestrator, { id: text, text, modelSelection }).pipe(
                  Effect.andThen(waitForIdle(threadId)),
                  Effect.andThen(worker.drain()),
                );
              const original = "retain my blue notebook";
              yield* send(original, source);
              yield* send("original destination", target);
              yield* send("discard later prompt", target);
              const before = yield* orchestrator.getThreadProjection(threadId);
              assert.deepEqual(
                before.runs.map((r) => r.status),
                ["failed", "completed", "completed"],
              );
              const [handoff] = before.contextHandoffs;
              const checkpoint = before.checkpoints.find((r) =>
                scenario.failOpenSession
                  ? r.appRunOrdinal === null && r.ordinalWithinScope === 1
                  : r.id === before.runs[0]!.checkpointId,
              )!;
              assert.equal(
                projectThreadProjectionForWire(before).checkpoints.find(
                  (r) => r.id === checkpoint.id,
                )?.conversationOnly === true,
                scenario.failOpenSession,
              );
              const fs = yield* FileSystem.FileSystem;
              const file = (yield* Path.Path).join(cwd, "README.md");
              yield* fs.writeFileString(file, "keep workspace edits");
              if (scenario.failOpenSession) {
                const denied = yield* Effect.flip(
                  orchestrator.dispatch({
                    type: "checkpoint.rollback",
                    threadId,
                    commandId: CommandId.make("rewind-true"),
                    checkpointId: checkpoint.id,
                    scopeId: checkpoint.scopeId,
                    restoreFiles: true,
                  }),
                );
                assert.include(userFacingDispatchErrorMessage(denied), "no file checkpoint");
              }
              yield* rollbackAndWait(orchestrator, worker, threadId, "rewind-false", checkpoint, 3);
              assert.equal(yield* fs.readFileString(file), "keep workspace edits");
              assert.deepEqual(rollbackTargets, [
                { type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 },
              ]);
              assert.deepEqual(
                (yield* orchestrator.getThreadProjection(threadId)).runs.map((r) => r.status),
                ["failed", "rolled_back", "rolled_back"],
              );
              if (refuseEdit) {
                yield* Ref.set(refuseStarts, 1);
                yield* send("edited destination", target);
                const refused = yield* orchestrator.getThreadProjection(threadId);
                assert.equal(refused.runs.at(-1)?.status, "failed");
                const sessionId = refused.providerThreads.find(
                  (pt) => pt.id === refused.thread.activeProviderThreadId,
                )!.providerSessionId!;
                yield* detachSession(orchestrator, worker, threadId, sessionId, "detach");
                yield* Ref.set(failResumeOnce, true);
                yield* send("continue after refusal", target);
                const delivered = (yield* Ref.get(capturedTurns)).at(-1)!.text;
                assert.include(delivered, original);
                assert.include(delivered, "edited destination");
                assert.notInclude(delivered, "discard later prompt");
                return;
              }
              if (slashBeforeEdit) {
                yield* send("/goal", target);
                const slashRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
                assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, "/goal");
                yield* send("edited destination", target);
                yield* send("continue normally", target);
                const edited = (yield* Ref.get(capturedTurns)).at(-2)!.text;
                assert.lengthOf(edited.split(original), 2);
                assert.notInclude(edited, "original destination");
                const final = yield* orchestrator.getThreadProjection(threadId);
                assert.equal(
                  final.turnItems.find(
                    (i) => i.type === "handoff" && i.contextHandoffId === handoff!.id,
                  )?.runId,
                  slashRun.id,
                );
                return;
              }
              yield* send("edited destination", target);
              yield* send("continue normally", target);
              const turns = yield* Ref.get(capturedTurns);
              assert.lengthOf(turns.at(-2)!.text.split(original), 2);
              assert.notInclude(turns.at(-2)!.text, "discard later prompt");
              assert.equal(turns.at(-1)!.text, "continue normally");
              assert.deepEqual(
                (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.map(
                  (r) => r.id,
                ),
                [handoff!.id],
              );
            }),
          "minimal",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "compact-native",
    "compact-legacy",
    "screenshot-fallback",
    "screenshot-exhausted-target-native",
    "prior-images-reasoning-change-replacement-small-native",
    "delivery-write-failure",
  ] as const)("preserves handoffs through %s", (scenario) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reasoningScenario = scenario.includes("reasoning-change");
      const failResumeOnce = yield* Ref.make(false);
      const generation = yield* Ref.make(0);
      const exhaustedTarget = scenario.includes("exhausted-target");
      const returning = reasoningScenario || exhaustedTarget;
      const targetSelection: ModelSelection = reasoningScenario
        ? { ...CLAUDE_MODEL_SELECTION, options: [{ id: "reasoningEffort", value: "low" }] }
        : CLAUDE_MODEL_SELECTION;
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Original partial work" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          capturedTurns,
          ...(reasoningScenario
            ? {
                failResumeOnce,
                nativeThreadGeneration: generation,
                canReuseContextUsage: canReuseCodexContextUsage,
                tokenUsageByRunOrdinal: { 2: { usedTokens: 30_000, maxTokens: 32_000 } },
              }
            : {}),
          ...(exhaustedTarget
            ? { nativeThreadGeneration: generation, getModelContextWindow: () => 32_000 }
            : {}),
          ...(scenario.endsWith("-native") ? { injectedHistory } : {}),
        }),
      ]);
      yield* withReplayLayer(
        `handoff-${scenario}`,
        registry,
        ({ orchestrator, worker, eventSink }) =>
          Effect.gen(function* () {
            const screenshot: ChatAttachment = {
              type: "image",
              id: "screenshot",
              name: "screenshot.png",
              mimeType: "image/png",
              sizeBytes: 100_000,
            };
            const targetOrdinal = returning ? 4 : 2;
            const sendAndWait = (ordinal: number, text: string, selection: ModelSelection) =>
              dispatchMsg(orchestrator, {
                id: `reg:${ordinal}`,
                text,
                modelSelection: selection,
                attachments:
                  reasoningScenario && ordinal === 2
                    ? Array.from({ length: 8 }, (_, i) => ({ ...screenshot, id: `prior-${i}` }))
                    : reasoningScenario && ordinal >= targetOrdinal
                      ? [screenshot, { ...screenshot, id: "current-2" }]
                      : scenario.startsWith("screenshot") && ordinal === targetOrdinal
                        ? [screenshot]
                        : [],
              }).pipe(Effect.andThen(waitForRun(orchestrator, worker, threadId, ordinal)));
            yield* createThread(orchestrator, {
              commandId: "reg:create",
              title: "Handoff regression",
              modelSelection: CODEX_MODEL_SELECTION,
            });
            yield* sendAndWait(1, "Original request with constraints", CODEX_MODEL_SELECTION);
            const spy =
              scenario === "delivery-write-failure"
                ? failInlineDeliveryWrite(eventSink)
                : undefined;
            yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
            const current = scenario.startsWith("compact") ? "/compact" : "Continue work";
            if (returning) {
              yield* sendAndWait(
                2,
                reasoningScenario ? "x".repeat(27_460) : "Establish target",
                CLAUDE_MODEL_SELECTION,
              );
              const targetThread = (yield* orchestrator.getThreadProjection(
                threadId,
              )).providerThreads.find(
                (t) => t.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
              )!;
              if (exhaustedTarget)
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make("exhausted-usage"),
                      type: "provider-thread.updated",
                      threadId,
                      occurredAt: yield* DateTime.now,
                      payload: {
                        ...targetThread,
                        contextUsage: { usedTokens: 30_000, maxTokens: 32_000 },
                      },
                    },
                  ],
                });
              yield* sendAndWait(3, "New source constraint", CODEX_MODEL_SELECTION);
            }
            if (reasoningScenario) yield* Ref.set(failResumeOnce, true);
            yield* sendAndWait(targetOrdinal, current, targetSelection);
            if (reasoningScenario) {
              const replaced = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(replaced.runs.at(-1)?.status, "failed");
              assert.isNull(
                replaced.providerThreads.find(
                  (t) => t.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
                )?.contextUsage,
              );
              assert.equal(yield* Ref.get(generation), 2);
              return;
            }
            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(
              projection.runs.at(-1)?.status,
              scenario === "compact-legacy" ? "failed" : "completed",
            );
            if (exhaustedTarget) {
              assert.equal(yield* Ref.get(generation), 2);
              const context = yield* encodeJson(yield* Ref.get(injectedHistory));
              assert.include(context, "Original request with constraints");
              assert.include(context, "New source constraint");
              assert.deepEqual(
                (yield* Ref.get(capturedTurns)).filter((t) => t.driver === CLAUDE_DRIVER)[1]!
                  .attachments,
                [screenshot],
              );
              return;
            }
            const handoff = projection.contextHandoffs.at(-1)!;
            if (scenario === "compact-legacy") {
              const { history: _h, ...legacyHandoff } = handoff;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("legacy-handoff-shape"),
                    type: "context-handoff.updated",
                    threadId,
                    runId: handoff.targetRunId,
                    occurredAt: yield* DateTime.now,
                    payload: legacyHandoff,
                  },
                ],
              });
              yield* sendAndWait(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
              assert.include(
                (yield* Ref.get(capturedTurns)).at(-1)!.text,
                "Original request with constraints",
              );
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(-1)?.delivery
                  ?.status,
                "inline",
              );
            } else if (
              scenario === "delivery-write-failure" ||
              scenario === "screenshot-fallback"
            ) {
              assert.equal(
                handoff.delivery?.status,
                scenario === "screenshot-fallback" ? "inline" : "pending",
              );
              assert.include(
                (yield* Ref.get(capturedTurns)).at(-1)!.text,
                "Original request with constraints",
              );
            } else {
              assert.equal(handoff.delivery?.status, "injected");
              assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
              assert.include(
                yield* encodeJson(yield* Ref.get(injectedHistory)),
                "Original request with constraints",
              );
            }
          }),
        "minimal",
      );
    }),
  );

  it.live.each(["turn-start", "injection", "large-missed-request"] as const)(
    "recovers %s failure without duplicating history in the same native thread",
    (failure) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failOnce = yield* Ref.make(true);
        const generation = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Original partial work" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            getModelContextWindow: () => 32_000,
            ...(failure !== "injection"
              ? { failStartOnce: failOnce }
              : { failInjectionOnce: failOnce }),
          }),
        ]);
        yield* withReplayLayer(
          `handoff-retry-${failure}`,
          registry,
          ({ orchestrator, worker }) =>
            Effect.gen(function* () {
              const sendAndExpect = (
                ordinal: number,
                text: string,
                selection: ModelSelection,
                status: "failed" | "completed",
              ) =>
                dispatchMsg(orchestrator, {
                  id: `retry:${ordinal}`,
                  text,
                  modelSelection: selection,
                }).pipe(
                  Effect.andThen(waitForRun(orchestrator, worker, threadId, ordinal)),
                  Effect.andThen(orchestrator.getThreadProjection(threadId)),
                  Effect.tap((p) => Effect.sync(() => assert.equal(p.runs.at(-1)?.status, status))),
                );
              yield* createThread(orchestrator, {
                commandId: "retry:create",
                title: "Handoff retry",
                modelSelection: CODEX_MODEL_SELECTION,
              });
              yield* sendAndExpect(
                1,
                "Original request with constraints",
                CODEX_MODEL_SELECTION,
                "completed",
              );
              const failed = yield* sendAndExpect(
                2,
                failure === "large-missed-request" ? "x".repeat(7_000) : "First target request",
                CLAUDE_MODEL_SELECTION,
                "failed",
              );
              const failedHandoff = failed.contextHandoffs.at(-1)!;
              assert.equal(
                failedHandoff.delivery?.status,
                failure !== "injection" ? "injected" : "pending",
              );
              const historyBeforeRetry = (yield* Ref.get(injectedHistory)).length;
              const retryText =
                failure === "large-missed-request" ? "y".repeat(10_000) : "Retry target request";
              const retried = yield* sendAndExpect(
                3,
                retryText,
                CLAUDE_MODEL_SELECTION,
                "completed",
              );
              const delta = yield* encodeJson(
                (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
              );
              if (failure !== "injection") {
                assert.include(
                  delta,
                  failure === "large-missed-request" ? "omitted 1 item." : "First target request",
                );
                assert.notInclude(delta, "Original request with constraints");
                assert.equal(yield* Ref.get(generation), 1);
              } else {
                assert.equal(yield* Ref.get(generation), 2);
                assert.include(delta, "Original request with constraints");
                assert.notInclude(delta, "Retry target request");
              }
              const beforeFollowup = yield* Ref.get(injectedHistory);
              yield* sendAndExpect(4, "z".repeat(6_000), CLAUDE_MODEL_SELECTION, "completed");
              assert.deepEqual(yield* Ref.get(injectedHistory), beforeFollowup);
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.length,
                retried.contextHandoffs.length,
              );
            }),
          "minimal",
        );
      }),
  );

  it.live.each(["first-send", "resume-fails"] as const)(
    "handles an imported native session (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "PELICAN" },
            capturedTurns,
            failResume: scenario === "resume-fails",
          }),
        ]);
        yield* withReplayLayer(
          `imported-native-session-${scenario}`,
          registry,
          ({ orchestrator, worker, eventSink }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "imported:create",
                createdBy: "system",
                creationSource: "server",
                title: "Imported",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              const created = yield* orchestrator.getThreadProjection(threadId);
              const at = created.thread.createdAt;
              const providerThread: OrchestrationV2ProviderThread = {
                id: ProviderThreadId.make("provider-thread:imported-native"),
                driver: CLAUDE_DRIVER,
                providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                providerSessionId: null,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: CLAUDE_DRIVER,
                  nativeId: "native-session",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: at,
                updatedAt: at,
              };
              const common = {
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                status: "completed" as const,
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              };
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("imported:thread"),
                    type: "thread.metadata-updated",
                    threadId,
                    providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                    occurredAt: at,
                    payload: {
                      ...created.thread,
                      historyOrigin: "v1_import",
                      activeProviderThreadId: providerThread.id,
                    },
                  },
                  {
                    id: EventId.make("imported:user"),
                    type: "turn-item.updated",
                    threadId,
                    occurredAt: at,
                    payload: {
                      ...common,
                      id: TurnItemId.make("imported:user"),
                      ordinal: 1,
                      createdBy: "user",
                      creationSource: "server",
                      type: "user_message",
                      messageId: MessageId.make("imported:user"),
                      inputIntent: "turn_start",
                      text: "Remember the code word PELICAN.",
                      attachments: [],
                    },
                  },
                  {
                    id: EventId.make("imported:assistant"),
                    type: "turn-item.updated",
                    threadId,
                    occurredAt: at,
                    payload: {
                      ...common,
                      id: TurnItemId.make("imported:assistant"),
                      ordinal: 2,
                      type: "assistant_message",
                      messageId: MessageId.make("imported:assistant"),
                      text: "OK",
                      streaming: false,
                    },
                  },
                  {
                    id: EventId.make("imported:pt"),
                    type: "provider-thread.updated",
                    threadId,
                    driver: CLAUDE_DRIVER,
                    providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                    occurredAt: at,
                    payload: providerThread,
                  },
                ],
              });
              yield* dispatchMsg(orchestrator, {
                id: "imported:1",
                text: "What was the code word?",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              yield* waitForRun(orchestrator, worker, threadId, 1);
              const projection = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(projection.runs.at(-1)?.status, "completed");
              const claudeTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
              if (scenario === "resume-fails") {
                assert.notEqual(claudeTurn.nativeThreadId, "native-session");
                assert.deepEqual(
                  projection.contextHandoffs.map((h) => h.strategy),
                  ["full_thread_summary"],
                );
                assert.include(claudeTurn.text, "Remember the code word PELICAN.");
              } else {
                assert.equal(claudeTurn.nativeThreadId, "native-session");
                assert.deepEqual(projection.contextHandoffs, []);
                assert.notInclude(claudeTurn.text, "Remember the code word PELICAN.");
              }
            }),
          "minimal",
        );
      }),
  );

  it.live.each(["live", "other-error", "background"] as const)(
    "recovers rejected Codex history on the next prompt: %s",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const generation = yield* Ref.make(0);
          const rejectedNativeThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
          const pendingBackgroundWork = yield* Ref.make(false);
          const code =
            scenario === "other-error" ? "serverOverloaded" : "invalid_encrypted_content";
          const registry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              capturedTurns,
              injectedHistory,
              nativeThreadGeneration: generation,
              rejectedNativeThreads,
              pendingBackgroundWork,
              subagentOnlyBackgroundWork: true,
              failedRunOrdinals: new Set([2]),
              failure: makeProviderFailure({
                code,
                message: "Encrypted content could not be verified",
                class: "provider_error",
              }),
              responseByRunOrdinal: { 1: "BASELINE_OK", 3: "RECOVERY_OK", 4: "FOLLOWUP_OK" },
            }),
          ]);
          yield* withReplayLayer(
            "codex-rejected-history",
            registry,
            ({ orchestrator, worker }) =>
              Effect.gen(function* () {
                const send = (ordinal: number, text: string) =>
                  dispatchMsg(orchestrator, {
                    id: `rej:${ordinal}`,
                    text,
                    modelSelection: CODEX_MODEL_SELECTION,
                  }).pipe(
                    Effect.andThen(waitForRun(orchestrator, worker, threadId, ordinal)),
                    Effect.andThen(orchestrator.getThreadProjection(threadId)),
                  );
                yield* createThread(orchestrator, {
                  commandId: "rej:create",
                  title: "Rejected Codex history",
                  modelSelection: CODEX_MODEL_SELECTION,
                });
                assert.equal(
                  (yield* send(1, "Reply BASELINE_OK; remember the constraint")).runs.at(-1)
                    ?.status,
                  "completed",
                );
                assert.equal(
                  (yield* send(2, "Continue using encrypted history")).runs.at(-1)?.status,
                  "failed",
                );
                if (scenario === "background") yield* Ref.set(pendingBackgroundWork, true);
                const recovered = yield* send(3, "huh");
                if (scenario !== "live") {
                  assert.equal(recovered.runs.at(-1)?.status, "failed");
                  assert.equal(yield* Ref.get(generation), 1);
                  if (scenario === "background") {
                    yield* Ref.set(pendingBackgroundWork, false);
                    assert.equal(
                      (yield* send(4, "Continue after the worker finished")).runs.at(-1)?.status,
                      "completed",
                    );
                    assert.equal(yield* Ref.get(generation), 2);
                  }
                  return;
                }
                assert.equal(recovered.runs.at(-1)?.status, "completed");
                assert.equal(yield* Ref.get(generation), 2);
                const turns = yield* Ref.get(capturedTurns);
                assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
                const history = yield* encodeJson(yield* Ref.get(injectedHistory));
                assert.include(history, "remember the constraint");
                assert.notInclude(history, '"encrypted_content"');
                const next = yield* send(4, "ok");
                assert.equal(next.runs.at(-1)?.status, "completed");
                assert.equal(yield* Ref.get(generation), 2);
                assert.equal(yield* encodeJson(yield* Ref.get(injectedHistory)), history);
              }),
            "minimal",
          );
        }),
      ),
  );

  it.live.each(["native", "legacy"] as const)(
    "starts a replacement native thread as new after the resume fallback with %s attempts",
    (attempts) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* withReplayLayer(
          "resume-fallback-native-turns",
          registry,
          ({ orchestrator, worker, eventSink }) =>
            Effect.gen(function* () {
              const run = (ordinal: number) =>
                dispatchMsg(orchestrator, {
                  id: `rf:${ordinal}`,
                  text: `Request ${ordinal}`,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                }).pipe(
                  Effect.andThen(waitForRun(orchestrator, worker, threadId, ordinal)),
                  Effect.andThen(orchestrator.getThreadProjection(threadId)),
                  Effect.tap((p) =>
                    Effect.sync(() => assert.equal(p.runs.at(-1)?.status, "completed")),
                  ),
                );
              yield* createThread(orchestrator, {
                commandId: "rf:create",
                title: "Resume fallback",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              const first = yield* run(1);
              yield* detachSession(
                orchestrator,
                worker,
                threadId,
                first.providerThreads[0]!.providerSessionId!,
                "rf:detach",
              );
              if (attempts === "legacy")
                yield* stripAttemptNativeThreadIds(eventSink, threadId, first, "rf-legacy");
              yield* Ref.set(failResumeOnce, true);
              yield* run(2);
              const projection = yield* run(3);
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(yield* Ref.get(generation), 2);
              assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
              assert.isFalse(turns[1]?.nativeThreadHasTurns);
              assert.equal(turns[2]?.nativeThreadId, turns[1]?.nativeThreadId);
              assert.isTrue(turns[2]?.nativeThreadHasTurns);
              const run2 = projection.runs[1]!;
              assert.deepEqual(
                projection.turnItems
                  .filter((i) => i.runId === run2.id)
                  .toSorted((a, b) => a.ordinal - b.ordinal)
                  .slice(0, 2)
                  .map((i) => (i.type === "handoff" ? i.contextHandoffId : i.type)),
                [
                  projection.contextHandoffs.find((c) => c.targetRunId === run2.id)?.id,
                  "user_message",
                ],
              );
            }),
          "minimal",
        );
      }),
  );

  it.live("fails without retrying when a failed resume's replacement reuses the session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            failResumeOnce,
          }),
        ]);
        yield* withReplayLayer(
          "unverified-replacement",
          registry,
          ({ orchestrator, worker }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "ur:create",
                title: "Unverified",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              yield* dispatchMsg(orchestrator, {
                id: "ur:1",
                text: "Request 1",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              yield* waitForRun(orchestrator, worker, threadId, 1, [
                "completed",
                "failed",
                "interrupted",
              ]);
              yield* detachSession(
                orchestrator,
                worker,
                threadId,
                (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!
                  .providerSessionId!,
                "ur:detach",
              );
              yield* Ref.set(failResumeOnce, true);
              yield* dispatchMsg(orchestrator, {
                id: "ur:2",
                text: "Request 2",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              yield* waitForRun(orchestrator, worker, threadId, 2, [
                "completed",
                "failed",
                "interrupted",
              ]);
              const projection = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(projection.runs.at(-1)?.status, "failed");
              assert.deepEqual(replacementRecordsFor(projection, projection.runs.at(-1)!.id), []);
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
            }),
          "minimal",
        );
      }),
    ),
  );

  it.live.each([
    { name: "lost-native-session-on-start", cause: undefined },
    {
      name: "lost-native-session-transport",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Antigravity sent a protocol line that is too large.",
        cause: new Error("protocol line too large"),
      }),
    },
  ] as const)(
    "recovers in a fresh native session when turn start fails ($name)",
    ({ name, cause }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const loseNativeSessionOnce = yield* Ref.make(false);
          const registry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: GROK_MODEL_SELECTION,
              capturedTurns,
              loseNativeSessionOnce,
              ...(cause === undefined ? {} : { lostNativeSessionCause: cause }),
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ]);
          yield* withReplayLayer(
            name,
            registry,
            ({ orchestrator, worker }) =>
              Effect.gen(function* () {
                yield* createThread(orchestrator, {
                  commandId: `${name}:create`,
                  title: "Lost session",
                  modelSelection: GROK_MODEL_SELECTION,
                });
                yield* dispatchMsg(orchestrator, {
                  id: `${name}:1`,
                  text: "Request 1",
                  modelSelection: GROK_MODEL_SELECTION,
                });
                yield* waitForRun(orchestrator, worker, threadId, 1, [
                  "completed",
                  "failed",
                  "interrupted",
                ]);
                yield* Ref.set(loseNativeSessionOnce, true);
                yield* dispatchMsg(orchestrator, {
                  id: `${name}:2`,
                  text: "Request 2",
                  modelSelection: GROK_MODEL_SELECTION,
                });
                yield* waitForRun(orchestrator, worker, threadId, 2, [
                  "completed",
                  "failed",
                  "interrupted",
                ]);
                const projection = yield* orchestrator.getThreadProjection(threadId);
                const run2 = projection.runs.at(-1)!;
                assert.equal(run2.status, "completed");
                const turns = yield* Ref.get(capturedTurns);
                assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
                assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
              }),
            "minimal",
          );
        }),
      ),
  );

  it.live.each([
    {
      name: "ACP fresh rollback",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "native rollback resume fail",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "truncates",
      failResumeAfterRollback: true,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "forked baseline rollback",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
  ] as const)("gives the agent the kept conversation after $name", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = `rb-ctx-${scenario.driver}-${scenario.history}`;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const nativeThreadGeneration = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: scenario.instanceId,
            driver: scenario.driver,
            capabilities: scenario.capabilities,
            modelSelection: scenario.modelSelection,
            responseByRunOrdinal: { 1: "noted", 2: "noted", 3: "noted" },
            capturedTurns,
            injectedHistory,
            failResumeOnce,
            nativeThreadGeneration,
            rollback: scenario.rollback,
          }),
        ]);
        yield* withReplayLayer(
          name,
          registry,
          ({ orchestrator, worker }) =>
            Effect.gen(function* () {
              const run = (ordinal: number, text: string, target = threadId) =>
                dispatchMsg(orchestrator, {
                  id: `${target}:${ordinal}`,
                  threadId: target,
                  text,
                  modelSelection: scenario.modelSelection,
                }).pipe(Effect.andThen(waitForRun(orchestrator, worker, target, ordinal)));
              if (scenario.history === "forked_to_baseline") {
                const sourceThreadId = ThreadId.make(`${name}:source`);
                yield* createThread(orchestrator, {
                  commandId: `${sourceThreadId}:create`,
                  threadId: sourceThreadId,
                  title: "Edit",
                  modelSelection: scenario.modelSelection,
                });
                yield* run(1, "My home town is Oslo. Reply: noted", sourceThreadId);
                yield* orchestrator.dispatch({
                  type: "thread.fork",
                  commandId: CommandId.make(`${name}:fork`),
                  sourceThreadId,
                  targetThreadId: threadId,
                  sourcePoint: {
                    type: "run",
                    runId: (yield* orchestrator.getThreadProjection(sourceThreadId)).runs[0]!.id,
                  },
                  createdBy: "user",
                  creationSource: "web",
                });
              } else {
                yield* createThread(orchestrator, {
                  commandId: `${threadId}:create`,
                  title: "Edit",
                  modelSelection: scenario.modelSelection,
                });
              }
              yield* run(1, "My favourite colour is teal. Reply: noted");
              yield* run(2, "My favourite animal is an otter. Reply: noted");
              const keptCheckpoint = (yield* orchestrator.getThreadProjection(
                threadId,
              )).checkpoints.find(
                (cp) =>
                  (cp.appRunOrdinal ?? 0) === (scenario.history === "forked_to_baseline" ? 0 : 1) &&
                  cp.status === "ready",
              )!;
              yield* rollbackAndWait(
                orchestrator,
                worker,
                threadId,
                `${name}:rb`,
                keptCheckpoint,
                2,
              );
              if (scenario.failResumeAfterRollback) {
                yield* detachSession(
                  orchestrator,
                  worker,
                  threadId,
                  (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!
                    .providerSessionId!,
                  `${name}:det`,
                );
                yield* Ref.set(failResumeOnce, true);
              }
              const before = (yield* Ref.get(injectedHistory)).length;
              yield* run(3, "What did I say first?");
              const delivered =
                ((yield* Ref.get(capturedTurns)).at(-1)?.text ?? "") +
                (yield* encodeJson((yield* Ref.get(injectedHistory)).slice(before)));
              for (const kept of scenario.delivers) assert.include(delivered, kept);
              for (const withheld of scenario.withholds) assert.notInclude(delivered, withheld);
            }),
          "minimal",
        );
      }),
    ),
  );

  it.live.each([
    [
      "MCP registration timeout",
      new ClaudeAgentSdkQueryRunnerError({
        method: "setMcpServers",
        cause: new ClaudeMcpRegistrationTimeoutError(),
      }),
      false,
    ],
    [
      "background work then lost session",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      true,
    ],
  ] as const)("retains missed images after %s", ([, refusalCause, loseSession]) =>
    Effect.gen(function* () {
      const failResumeOnce = yield* Ref.make(false);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const refuseStarts = yield* Ref.make(0);
      const generation = yield* Ref.make(0);
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          capturedTurns,
          refuseStarts,
          refusalCause,
          failResumeOnce,
          nativeThreadGeneration: generation,
        }),
      ]);
      yield* withReplayLayer(
        "refused-start-images",
        registry,
        ({ orchestrator, worker }) =>
          Effect.gen(function* () {
            const img: ChatAttachment = {
              type: "image",
              id: "refused-img",
              name: "screenshot.png",
              mimeType: "image/png",
              sizeBytes: 100_000,
            };
            const run = (ordinal: number) =>
              dispatchMsg(orchestrator, {
                id: `rs:${ordinal}`,
                text: `Request ${ordinal}`,
                modelSelection: CLAUDE_MODEL_SELECTION,
                attachments: ordinal === 2 ? [img] : [],
              }).pipe(
                Effect.andThen(waitForRun(orchestrator, worker, threadId, ordinal)),
                Effect.andThen(orchestrator.getThreadProjection(threadId)),
                Effect.map((p) => p.runs.at(-1)?.status),
              );
            yield* createThread(orchestrator, {
              commandId: "rs:create",
              title: "Refused",
              modelSelection: CLAUDE_MODEL_SELECTION,
            });
            assert.equal(yield* run(1), "completed");
            yield* Ref.set(refuseStarts, 2);
            assert.deepEqual([yield* run(2), yield* run(3)], ["failed", "failed"]);
            yield* Ref.set(failResumeOnce, loseSession);
            assert.equal(yield* run(4), "completed");
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(yield* Ref.get(generation), loseSession ? 2 : 1);
            assert.include(turns[1]!.text, "Request 2");
            assert.include(turns[1]!.text, "Request 3");
            assert.deepEqual(turns[1]!.attachments, [img]);
          }),
        "minimal",
      );
    }),
  );

  it.live.each([
    { status: "failed" as const, queued: false, returning: false, native: false, broken: true },
    { status: "failed" as const, queued: true, returning: true, native: true, broken: false },
  ])(
    "hands off $status (queued=$queued, returning=$returning, native=$native, broken=$broken)",
    ({ status, queued, returning, native, broken }) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const sourceOrdinal = returning ? 2 : 1;
        const sourceSel = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
        const targetSel = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
        const generation = yield* Ref.make(0);
        const originalPrompt = "Keep the release marker violet.";
        const partialResponse = "Found the release configuration.";
        const registry = ProviderAdapterRegistry.layerFromAdapters(
          (
            [
              [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
              [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
            ] as const
          ).map(([modelSelection, driver, capabilities]) =>
            makeTestAdapter({
              instanceId: modelSelection.instanceId,
              driver,
              capabilities,
              modelSelection,
              responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
              capturedTurns,
              ...(native && modelSelection.instanceId === targetSel.instanceId
                ? { injectedHistory }
                : {}),
              ...(modelSelection.instanceId === sourceSel.instanceId
                ? {
                    failedRunOrdinals: new Set([sourceOrdinal]),
                    ...(broken
                      ? {
                          brokenRunOrdinals: new Set([sourceOrdinal]),
                          nativeThreadGeneration: generation,
                        }
                      : {}),
                    holdRunOrdinal: sourceOrdinal,
                    holdFirstTurn: started,
                    releaseFirstTurn: release,
                  }
                : {}),
            }),
          ),
        );
        yield* withReplayLayer(
          `handoff-${status}-${queued}-${returning}`,
          registry,
          ({ orchestrator, worker }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "ho:create",
                title: "Handoff",
                modelSelection: CODEX_MODEL_SELECTION,
              });
              if (returning) {
                yield* dispatchMsg(orchestrator, {
                  id: "ho:init",
                  text: "Earlier.",
                  modelSelection: CODEX_MODEL_SELECTION,
                });
                yield* waitForRun(orchestrator, worker, threadId, 1, ["completed"]);
              }
              yield* dispatchMsg(orchestrator, {
                id: "ho:src",
                text: originalPrompt,
                modelSelection: sourceSel,
              });
              yield* Deferred.await(started);
              if (queued) {
                yield* dispatchMsg(orchestrator, {
                  id: "ho:tgt",
                  text: "Continue",
                  modelSelection: targetSel,
                  queue: true,
                });
                assert.equal(
                  (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                  "queued",
                );
              }
              yield* Deferred.succeed(release, undefined);
              yield* waitForRun(orchestrator, worker, threadId, sourceOrdinal, [status]);
              if (!queued)
                yield* dispatchMsg(orchestrator, {
                  id: "ho:tgt",
                  text: "Continue",
                  modelSelection: targetSel,
                });
              yield* waitForRun(orchestrator, worker, threadId, sourceOrdinal + 1, ["completed"]);
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const handoff = projection.contextHandoffs.find(
                (c) => c.id === projection.runs.at(-1)!.contextHandoffId,
              )!;
              assert.equal(
                handoff.strategy,
                returning ? "delta_since_target_last_seen" : "full_thread_summary",
              );
              const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
              const deliveredHistory = native
                ? yield* encodeJson(yield* Ref.get(injectedHistory))
                : delivered.text;
              assert.include(deliveredHistory, originalPrompt);
              assert.include(deliveredHistory, partialResponse);
              assert.equal(handoff.delivery?.status, native ? "injected" : "inline");
              yield* dispatchMsg(orchestrator, {
                id: "ho:back",
                text: "Finish",
                modelSelection: sourceSel,
              });
              yield* waitForRun(orchestrator, worker, threadId, sourceOrdinal + 2, ["completed"]);
              const back = (yield* Ref.get(capturedTurns)).at(-1)!;
              if (broken) assert.include(back.text, originalPrompt);
              else assert.notInclude(back.text, originalPrompt);
            }),
        );
      }),
  );

  // regression: #15993
  it.live("interrupts the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const tid = ThreadId.make(`thread:${key}`);
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: { id: toolCallId, toolName: "mcp__che-code__che_worktree_handoff" },
          backgroundTasksEndWithProcess: true,
        }),
      ]);
      yield* withReplayLayer(
        key,
        registry,
        ({ cwd, orchestrator, worker }) =>
          Effect.gen(function* () {
            const awaitEv = (pred: (e: OrchestrationV2DomainEvent) => boolean) =>
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(pred),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
            yield* createThread(orchestrator, {
              commandId: `c:${key}`,
              threadId: tid,
              projectId: ProjectId.make(`p:${key}`),
              title: "Cut off",
              modelSelection: CLAUDE_MODEL_SELECTION,
            });
            const running = yield* awaitEv(
              (e) =>
                e.type === "turn-item.updated" &&
                e.payload.id === toolCallId &&
                e.payload.status === "running",
            );
            yield* dispatchMsg(orchestrator, {
              id: `m:${key}`,
              threadId: tid,
              text: "Release",
              modelSelection: CLAUDE_MODEL_SELECTION,
            });
            yield* Deferred.await(started);
            yield* Fiber.join(running);
            const settled = yield* awaitEv(
              (e) => e.type === "run.updated" && e.payload.status === "completed",
            );
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`c:${key}:rel`),
              threadId: tid,
              branch: `che/${key}`,
              worktreePath: cwd,
              expectedWorktreePath: null,
            });
            yield* worker.drain();
            yield* Fiber.join(settled);
            yield* worker.drain();
            const p = yield* orchestrator.getThreadProjection(tid);
            assert.equal(p.turnItems.find((i) => i.id === toolCallId)?.status, "interrupted");
            assert.deepEqual(
              derivePendingBackgroundWork({
                latestRun: p.runs.at(-1),
                providerThreads: p.providerThreads,
                turnItems: p.turnItems,
                activeProviderThreadId: p.thread.activeProviderThreadId,
                runs: p.runs,
              }),
              [],
            );
          }),
        "cwd-only",
      );
    }),
  );

  it.live("runs slash command verbatim and steers switch after running Claude turn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Codex API note." },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: GROK_MODEL_SELECTION.instanceId,
            driver: GROK_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelSelection: GROK_MODEL_SELECTION,
            capturedTurns,
          }),
        ]);
        yield* withReplayLayer("slash-command-handoff", registry, ({ orchestrator, worker }) =>
          Effect.gen(function* () {
            yield* createThread(orchestrator, {
              commandId: "sl:c",
              title: "Slash",
              modelSelection: CODEX_MODEL_SELECTION,
            });
            yield* dispatchMsg(orchestrator, {
              id: "sl:1",
              text: "Keep marker violet.",
              modelSelection: CODEX_MODEL_SELECTION,
            });
            yield* waitForRun(orchestrator, worker, threadId, 1, ["completed"]);
            yield* dispatchMsg(orchestrator, {
              id: "sl:2",
              text: "/implement do X",
              modelSelection: GROK_MODEL_SELECTION,
            });
            yield* waitForRun(orchestrator, worker, threadId, 2, ["completed"]);
            assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, "/implement do X");
            yield* dispatchMsg(orchestrator, {
              id: "sl:3",
              text: "Continue",
              modelSelection: GROK_MODEL_SELECTION,
            });
            yield* waitForRun(orchestrator, worker, threadId, 3, ["completed"]);
            assert.include((yield* Ref.get(capturedTurns)).at(-1)!.text, "Keep marker violet.");
          }),
        );
      }),
    ),
  );

  it.live("runs a provider switch steered into a running Claude turn after that turn", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const tid = ThreadId.make("thread:steer-provider-switch");
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Claude finished" },
          capturedTurns,
          holdFirstTurn: started,
          releaseFirstTurn: release,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          capturedTurns,
        }),
      ]);
      yield* withReplayLayer(
        "steer-provider-switch",
        registry,
        ({ cwd, orchestrator, worker, eventSink }) =>
          Effect.gen(function* () {
            yield* createThread(orchestrator, {
              commandId: "sps:c",
              threadId: tid,
              projectId: ProjectId.make("p:sps"),
              title: "Steer",
              modelSelection: CLAUDE_MODEL_SELECTION,
              worktreePath: cwd,
            });
            yield* dispatchMsg(orchestrator, {
              id: "sps:1",
              threadId: tid,
              text: "Current Claude turn",
              modelSelection: CLAUDE_MODEL_SELECTION,
            });
            yield* Deferred.await(started);
            yield* worker.drain();
            const [claudeRun] = (yield* orchestrator.getThreadProjection(tid)).runs;
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("sps:running"),
                  type: "provider-turn.updated",
                  threadId: tid,
                  runId: claudeRun!.id,
                  nodeId: claudeRun!.rootNodeId!,
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  occurredAt: now,
                  payload: {
                    id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${tid}:1`),
                    providerThreadId: claudeRun!.providerThreadId!,
                    nodeId: claudeRun!.rootNodeId!,
                    runAttemptId: claudeRun!.activeAttemptId!,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                },
              ],
            });
            yield* dispatchMsg(orchestrator, {
              id: "sps:2",
              threadId: tid,
              text: "Continue with Codex",
              modelSelection: CODEX_MODEL_SELECTION,
              deliveryIntent: "steer",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(tid)).runs.at(-1)?.status,
              "queued",
            );
            yield* Deferred.succeed(release, undefined);
            yield* waitForRun(orchestrator, worker, tid, 1, ["completed"]);
            yield* waitForRun(orchestrator, worker, tid, 2, ["completed"]);
            const p = yield* orchestrator.getThreadProjection(tid);
            assert.deepEqual(
              p.runs.map((r) => [r.status, r.providerInstanceId]),
              [
                ["completed", CLAUDE_MODEL_SELECTION.instanceId],
                ["completed", CODEX_MODEL_SELECTION.instanceId],
              ],
            );
            assert.include((yield* Ref.get(capturedTurns)).at(-1)!.text, "Claude finished");
          }),
      );
    }),
  );

  it.live("resumes a queued account switch without requiring a portable handoff", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const started = yield* Deferred.make<void>();
      const altSel: ModelSelection = {
        ...CODEX_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("codex-alternate"),
      };
      const altCaps = { ...CodexProviderCapabilitiesV2, canConsumeHandoffSummaries: false };
      const registry = makeSharedHistoryRegistry(
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            holdFirstTurn: started,
            unloadThread: () => Effect.void,
          }),
          makeTestAdapter({
            instanceId: altSel.instanceId,
            driver: CODEX_DRIVER,
            capabilities: altCaps,
            modelSelection: altSel,
            capturedTurns,
            runtimeStarts: destSessions,
          }),
        ],
        CODEX_DRIVER,
        "codex:shared-native-account-history",
        (id) => (id === altSel.instanceId ? altCaps : CodexProviderCapabilitiesV2),
      );
      const tid = ThreadId.make("thread:queued-account-switch");
      yield* withReplayLayer(
        "queued-account-switch",
        registry,
        ({ cwd, orchestrator, worker, eventSink }) =>
          Effect.gen(function* () {
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            yield* createThread(orchestrator, {
              commandId: "qas:c",
              threadId: tid,
              projectId: ProjectId.make("p:qas"),
              title: "QAS",
              modelSelection: CODEX_MODEL_SELECTION,
              worktreePath: cwd,
            });
            yield* dispatchMsg(orchestrator, {
              id: "qas:1",
              threadId: tid,
              text: "First account",
              modelSelection: CODEX_MODEL_SELECTION,
            });
            yield* Deferred.await(started);
            yield* dispatchMsg(orchestrator, {
              id: "qas:2",
              threadId: tid,
              text: "Alt account",
              modelSelection: altSel,
              queue: true,
            });
            const queued = yield* orchestrator.getThreadProjection(tid);
            const srcRef = queued.providerThreads.find(
              (pt) => pt.id === queued.runs[0]?.providerThreadId,
            )?.nativeThreadRef;
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("qas:done"),
                  type: "run.updated",
                  threadId: tid,
                  runId: queued.runs[0]!.id,
                  providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                  occurredAt: now,
                  payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
                },
              ],
            });
            yield* orchestrator.resumeQueuedRuns;
            yield* waitForRun(orchestrator, worker, tid, 2, ["completed"]);
            const detach = (yield* outbox.listByCommandId(
              CommandId.make(`command:system:start-queued:${queued.runs[1]!.id}`),
            )).find((e) => e.request.type === "provider-session.detach");
            assert.deepEqual(
              detach?.request.type === "provider-session.detach"
                ? detach.request.handoffProviderThread?.nativeThreadRef
                : undefined,
              srcRef,
            );
            const delivered = yield* orchestrator.getThreadProjection(tid);
            assert.lengthOf(delivered.contextHandoffs, 0);
            assert.lengthOf(yield* Ref.get(destSessions), 1);
          }),
      );
    }),
  );

  it.live("finishes earlier queued Codex turns before handing context to queued Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-provider-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Codex 1", 2: "Codex 2", 3: "Codex 3" },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          capturedTurns,
        }),
      ]);
      const tid = ThreadId.make("thread:queued-provider-switch");
      const db = SqlitePersistence.layerMemory;
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        yield* createThread(orchestrator, {
          commandId: "qps:c",
          threadId: tid,
          projectId: ProjectId.make("p:qps"),
          title: "QPS",
          modelSelection: CODEX_MODEL_SELECTION,
          worktreePath: cwd,
        });
        for (const [ord, sel] of [
          [1, CODEX_MODEL_SELECTION],
          [2, CODEX_MODEL_SELECTION],
          [3, CODEX_MODEL_SELECTION],
          [4, CLAUDE_MODEL_SELECTION],
        ] as const) {
          yield* dispatchMsg(orchestrator, {
            id: `qps:${ord}`,
            threadId: tid,
            text: `Prompt ${ord}`,
            modelSelection: sel,
            queue: ord !== 1,
          });
          if (ord === 1) yield* Deferred.await(started);
        }
        const queued = yield* orchestrator.getThreadProjection(tid);
        const activeSession = queued.providerSessions.find(
          (s) => s.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
        )!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            ...(["stopped", "error"] as const).map((status) => ({
              id: EventId.make(`qps:dead:${status}`),
              type: "provider-session.updated" as const,
              threadId: tid,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...activeSession, id: ProviderSessionId.make(`ps:qps:${status}`), status },
            })),
            {
              id: EventId.make("qps:r1"),
              type: "turn-item.updated",
              threadId: tid,
              runId: queued.runs[0]!.id,
              nodeId: queued.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("ti:qps:r1"),
                threadId: tid,
                runId: queued.runs[0]!.id,
                nodeId: queued.runs[0]!.rootNodeId!,
                providerThreadId: queued.runs[0]!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("m:qps:r1"),
                text: "Codex 1",
                streaming: false,
              },
            },
            {
              id: EventId.make("qps:d1"),
              type: "run.updated",
              threadId: tid,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* waitForRun(orchestrator, worker, tid, 4, ["completed"]);
        return yield* orchestrator.getThreadProjection(tid);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-provider-switch",
                runtimePolicyOverride: { cwd, ...READ_ONLY_POLICY },
              },
              registry,
              { databaseLayer: db },
            ),
            EffectOutbox.layer.pipe(Layer.provide(db)),
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((r) => [r.providerInstanceId, r.status]),
        [
          ["codex", "completed"],
          ["codex", "completed"],
          ["codex", "completed"],
          ["claudeAgent", "completed"],
        ],
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.include(turns[3]!.text, "Codex 1");
      assert.include(turns[3]!.text, "Codex 3");
    }),
  );

  // regression: #20343, #16000
  it.live.each([false, true] as const)(
    "manages the previous instance's session when handing off (background=%s)",
    (background) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(background);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const second: ModelSelection = {
          ...CLAUDE_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("claude-second-account"),
        };
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            backgroundWork,
            closedSessions,
          }),
          makeTestAdapter({
            instanceId: second.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: second,
            capturedTurns,
          }),
        ]);
        const tid = ThreadId.make("thread:handoff-releases-session");
        yield* withReplayLayer(
          "handoff-releases-session",
          registry,
          ({ cwd, orchestrator, worker }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "hrs:c",
                threadId: tid,
                projectId: ProjectId.make("p:hrs"),
                title: "HRS",
                modelSelection: CLAUDE_MODEL_SELECTION,
                worktreePath: cwd,
              });
              yield* dispatchMsg(orchestrator, {
                id: "hrs:1",
                threadId: tid,
                text: "P1",
                modelSelection: CLAUDE_MODEL_SELECTION,
              });
              yield* worker.drain();
              yield* waitForIdle(tid);
              yield* worker.drain();
              const firstId = (yield* orchestrator.getThreadProjection(tid)).providerSessions[0]!
                .id;
              yield* dispatchMsg(orchestrator, {
                id: "hrs:2",
                threadId: tid,
                text: "P2",
                modelSelection: second,
              });
              yield* worker.drain();
              yield* waitForIdle(tid);
              yield* worker.drain();
              assert.deepEqual(yield* Ref.get(closedSessions), background ? [] : [firstId]);
            }),
        );
      }),
  );

  it.live.each(["runtime-mode", "worktree", "instance"] as const)(
    "keeps background work alive when %s changes on an idle thread",
    (change) =>
      Effect.gen(function* () {
        const nextCwd = yield* checkpointWorkspace(`settings-bg-${change}-next`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(false);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const second: ModelSelection = {
          ...CLAUDE_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("claude-second-account"),
        };
        const tid = ThreadId.make(`thread:settings-bg-${change}`);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            backgroundWork,
            closedSessions,
          }),
          makeTestAdapter({
            instanceId: second.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: second,
            capturedTurns,
          }),
        ]);
        yield* withReplayLayer(`settings-bg-${change}`, registry, ({ cwd, orchestrator, worker }) =>
          Effect.gen(function* () {
            yield* createThread(orchestrator, {
              commandId: `sbg:${change}:c`,
              threadId: tid,
              projectId: ProjectId.make(`p:sbg:${change}`),
              title: "SBG",
              modelSelection: CLAUDE_MODEL_SELECTION,
              worktreePath: cwd,
            });
            yield* dispatchMsg(orchestrator, {
              id: `sbg:${change}:1`,
              threadId: tid,
              text: "Start",
              modelSelection: CLAUDE_MODEL_SELECTION,
            });
            yield* worker.drain();
            const session = (yield* waitForIdle(tid)).providerSessions[0]!;
            yield* Ref.set(backgroundWork, true);
            const commandId = CommandId.make(`sbg:${change}:ch`);
            yield* orchestrator
              .dispatch(
                change === "runtime-mode"
                  ? {
                      type: "thread.runtime-mode.set",
                      commandId,
                      threadId: tid,
                      runtimeMode: "auto-accept-edits",
                    }
                  : change === "worktree"
                    ? {
                        type: "thread.metadata.update",
                        commandId,
                        threadId: tid,
                        worktreePath: nextCwd,
                      }
                    : {
                        type: "thread.model-selection.set",
                        commandId,
                        threadId: tid,
                        modelSelection: second,
                      },
              )
              .pipe(Effect.ignore);
            yield* worker.drain();
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(tid)).providerSessions.map((c) => [
                c.id,
                c.status,
              ]),
              [[session.id, "ready"]],
            );
          }),
        );
      }),
  );

  it.live.each(["immediately", "queued", "restarted"] as const)(
    "starts a fresh provider session (%s) without handing earlier runs to later providers",
    (key) =>
      Effect.gen(function* () {
        const queued = key === "queued";
        const restarted = key === "restarted";
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
        const backgroundWork = yield* Ref.make(queued);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            closedSessions,
            runtimeStarts,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(queued
              ? { holdFirstTurn: started, releaseFirstTurn: release, holdRunOrdinal: 2 }
              : {}),
            ...(restarted
              ? { failedRunOrdinals: new Set([3]), brokenRunOrdinals: new Set([3]) }
              : {}),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
          }),
        ]);
        const tid = ThreadId.make(`thread:fresh-ctx:${key}`);
        yield* withReplayLayer(`fresh-ctx-${key}`, registry, ({ cwd, orchestrator, worker }) =>
          Effect.gen(function* () {
            const send = (name: string, modelSelection: ModelSelection, freshContext = false) =>
              dispatchMsg(orchestrator, {
                id: `m:fc:${key}:${name}`,
                threadId: tid,
                text: `Prompt ${name}`,
                modelSelection,
                freshContext,
                deliveryIntent: "auto",
              });
            yield* createThread(orchestrator, {
              commandId: `c:fc:${key}`,
              threadId: tid,
              projectId: ProjectId.make(`p:fc:${key}`),
              title: "Fresh",
              modelSelection: CLAUDE_MODEL_SELECTION,
              worktreePath: cwd,
            });
            yield* send("zero", CODEX_MODEL_SELECTION);
            yield* worker.drain();
            yield* waitForIdle(tid);
            yield* send("alpha", CLAUDE_MODEL_SELECTION);
            if (queued) {
              yield* Deferred.await(started);
              yield* worker.drain();
            } else {
              yield* worker.drain();
              yield* waitForIdle(tid);
            }
            const firstSession = (yield* orchestrator.getThreadProjection(
              tid,
            )).providerSessions.find(
              (s) => s.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* send("beta", CLAUDE_MODEL_SELECTION, true);
            if (queued) {
              yield* send("gamma", CLAUDE_MODEL_SELECTION);
              const waiting = yield* orchestrator.getThreadProjection(tid);
              assert.instanceOf(
                yield* orchestrator
                  .dispatch({
                    type: "queued-message.promote-to-steer",
                    commandId: CommandId.make(`c:fc:${key}:prom`),
                    threadId: tid,
                    queuedRunId: waiting.runs.find((r) => r.freshContext === true)!.id,
                    targetRunId: waiting.runs.find((r) => r.status === "running")!.id,
                  })
                  .pipe(Effect.flip),
                Orchestrator.OrchestratorDispatchError,
              );
              yield* Deferred.succeed(release, undefined);
            }
            yield* worker.drain();
            yield* waitForIdle(tid);
            assert.deepEqual(yield* Ref.get(closedSessions), queued ? [] : [firstSession.id]);
            yield* Ref.set(backgroundWork, false);
            if (restarted) {
              const bp = yield* orchestrator.getThreadProjection(tid);
              yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).close(
                bp.providerThreads.find((t) => t.id === bp.thread.activeProviderThreadId)!
                  .providerSessionId!,
              );
              yield* send("epsilon", CLAUDE_MODEL_SELECTION);
              yield* worker.drain();
              yield* waitForIdle(tid);
            }
            yield* send("delta", CODEX_MODEL_SELECTION);
            yield* worker.drain();
            yield* waitForIdle(tid);
            yield* worker.drain();
            const turns = yield* Ref.get(capturedTurns);
            const turnFor = (n: string) => turns.find((t) => t.text.endsWith(`Prompt ${n}`))!;
            assert.notEqual(turnFor("beta").nativeThreadId, turnFor("alpha").nativeThreadId);
            assert.include(turnFor("delta").text, "Prompt beta");
            assert.notInclude(turnFor("delta").text, "Prompt alpha");
            assert.notInclude(turnFor("delta").text, "Prompt zero");
            if (restarted) {
              assert.include(turnFor("epsilon").text, "Prompt beta");
              assert.notInclude(turnFor("epsilon").text, "Prompt alpha");
            }
          }),
        );
      }),
  );

  // regression: #50736, #44614
  it.live(
    "isolates scheduled fresh runs, continues launched schedule threads, and wakes user session for delegations",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const backgroundWork = yield* Ref.make(false);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            closedSessions,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        yield* withReplayLayer(
          "scheduled-fresh-suite",
          registry,
          ({ cwd, orchestrator, worker, eventSink }) =>
            Effect.gen(function* () {
              const runSettle = (tid: ThreadId) =>
                worker.drain().pipe(Effect.andThen(waitForIdle(tid)));
              const tBg = ThreadId.make("t:sf:bg");
              yield* createThread(orchestrator, {
                commandId: "sf:bg:c",
                threadId: tBg,
                projectId: ProjectId.make("p:sf:bg"),
                title: "SF BG",
                modelSelection: CLAUDE_MODEL_SELECTION,
                worktreePath: cwd,
              });
              yield* dispatchMsg(orchestrator, {
                id: "sf:bg:1",
                threadId: tBg,
                text: "sf-bg-1",
                modelSelection: CLAUDE_MODEL_SELECTION,
                scheduledTaskId: ScheduledTaskId.make("sf-bg"),
                freshContext: true,
                queue: true,
              });
              yield* runSettle(tBg);
              yield* Ref.set(backgroundWork, true);
              yield* dispatchMsg(orchestrator, {
                id: "sf:bg:2",
                threadId: tBg,
                text: "sf-bg-2",
                modelSelection: CLAUDE_MODEL_SELECTION,
                scheduledTaskId: ScheduledTaskId.make("sf-bg"),
                freshContext: true,
                queue: true,
              });
              yield* runSettle(tBg);
              const bgTurns = (yield* Ref.get(capturedTurns)).filter((t) => t.threadId === tBg);
              assert.notEqual(bgTurns[1]?.nativeThreadId, bgTurns[0]?.nativeThreadId);
              assert.deepEqual(yield* Ref.get(closedSessions), []);

              const tDel = ThreadId.make("t:sf:del");
              yield* createThread(orchestrator, {
                commandId: "sf:del:c",
                threadId: tDel,
                projectId: ProjectId.make("p:sf:del"),
                title: "SF Del",
                modelSelection: CLAUDE_MODEL_SELECTION,
                worktreePath: cwd,
              });
              yield* dispatchMsg(orchestrator, {
                id: "sf:del:u",
                threadId: tDel,
                text: "user-first",
                modelSelection: CLAUDE_MODEL_SELECTION,
                queue: true,
              });
              yield* runSettle(tDel);
              const parentRun = (yield* orchestrator.getThreadProjection(tDel)).runs.at(-1)!;
              const wakeId = MessageId.make("m:sf:del:wake");
              const taskId = NodeId.make("task:sf:del");
              const now = yield* DateTime.now;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("sf:del:co"),
                    type: "run.updated",
                    threadId: tDel,
                    runId: parentRun.id,
                    occurredAt: now,
                    payload: {
                      ...parentRun,
                      delegatedCompletion: {
                        disposition: "open",
                        nextGeneration: 2,
                        delivery: { generation: 1, messageId: wakeId, taskIds: [taskId] },
                      },
                    },
                  },
                  {
                    id: EventId.make("sf:del:tk"),
                    type: "subagent.updated",
                    threadId: tDel,
                    runId: parentRun.id,
                    nodeId: taskId,
                    occurredAt: now,
                    payload: {
                      id: taskId,
                      threadId: tDel,
                      runId: parentRun.id,
                      parentNodeId: parentRun.rootNodeId!,
                      origin: "app_owned",
                      createdBy: "agent",
                      driver: CLAUDE_DRIVER,
                      providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                      providerThreadId: null,
                      childThreadId: null,
                      nativeTaskRef: null,
                      prompt: "work",
                      title: "Work",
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
                ],
              });
              yield* dispatchMsg(orchestrator, {
                id: "sf:del:s",
                threadId: tDel,
                text: "sched",
                modelSelection: CLAUDE_MODEL_SELECTION,
                queue: true,
                scheduledTaskId: ScheduledTaskId.make("sf-del"),
                freshContext: true,
              });
              yield* runSettle(tDel);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "agent",
                creationSource: "server",
                commandId: CommandId.make("sf:del:w"),
                threadId: tDel,
                messageId: wakeId,
                text: "wake",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                delegatedCompletion: {
                  parentRunId: parentRun.id,
                  generation: 1,
                  taskIds: [taskId],
                },
              });
              yield* runSettle(tDel);
              const delTurns = (yield* Ref.get(capturedTurns)).filter((t) => t.threadId === tDel);
              assert.notEqual(
                delTurns.find((t) => t.text.endsWith("sched"))?.nativeThreadId,
                delTurns.find((t) => t.text.endsWith("user-first"))?.nativeThreadId,
              );
              assert.equal(
                delTurns.find((t) => t.text.startsWith(`Delegated task ${taskId}`))?.nativeThreadId,
                delTurns.find((t) => t.text.endsWith("user-first"))?.nativeThreadId,
              );

              const tLaunch = ThreadId.make("t:sf:launch");
              yield* createThread(orchestrator, {
                commandId: "sf:l:c",
                threadId: tLaunch,
                projectId: ProjectId.make("p:sf:l"),
                title: "SF Launch",
                modelSelection: CLAUDE_MODEL_SELECTION,
                worktreePath: cwd,
              });
              for (const [n, o] of [
                ["s1", "launch"],
                ["s2", "fresh"],
                ["u1", "user"],
              ] as const) {
                yield* dispatchMsg(orchestrator, {
                  id: `sf:l:${n}`,
                  threadId: tLaunch,
                  text: n,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  queue: true,
                  ...(o === "user" ? {} : { scheduledTaskId: ScheduledTaskId.make("sf-l") }),
                  freshContext: o === "fresh",
                });
                yield* runSettle(tLaunch);
              }
              const lTurns = (yield* Ref.get(capturedTurns)).filter((t) => t.threadId === tLaunch);
              assert.equal(
                lTurns.find((t) => t.text.endsWith("u1"))?.nativeThreadId,
                lTurns.find((t) => t.text.endsWith("s2"))?.nativeThreadId,
              );
            }),
        );
      }),
  );

  // regression: #21314
  it.live.each([
    ["automatic", "Claude"],
    ["queue.resume", "broken compatible Codex"],
  ] as const)(
    "delivers a queued PR update on the current provider through %s (%s)",
    ([delivery, target]) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const compatible = target !== "Claude";
        const generation = yield* Ref.make(0);
        const selection = {
          ...(compatible
            ? { ...CODEX_MODEL_SELECTION, instanceId: ProviderInstanceId.make("codex-alternate") }
            : CLAUDE_MODEL_SELECTION),
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const targetCaps = compatible
          ? {
              ...CodexProviderCapabilitiesV2,
              context: { ...CodexProviderCapabilitiesV2.context, canConsumeHandoffSummaries: true },
            }
          : ClaudeProviderCapabilitiesV2;
        const adapters = [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            holdFirstTurn: started,
            releaseFirstTurn: release,
            failedRunOrdinals: new Set([1]),
            ...(compatible
              ? { brokenRunOrdinals: new Set([1]), nativeThreadGeneration: generation }
              : {}),
            failure: makeProviderFailure({
              message: "Usage limit reached",
              class: "usage_limit",
              code: "usage_limit",
            }),
          }),
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: compatible ? CODEX_DRIVER : CLAUDE_DRIVER,
            capabilities: targetCaps,
            modelSelection: selection,
            capturedTurns,
            ...(compatible
              ? { brokenRunOrdinals: new Set<number>(), nativeThreadGeneration: generation }
              : {}),
          }),
        ];
        const registry = compatible
          ? makeSharedHistoryRegistry(
              adapters,
              CODEX_DRIVER,
              "codex:shared-native-account-history",
              (id) => (id === selection.instanceId ? targetCaps : CodexProviderCapabilitiesV2),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        yield* withReplayLayer(
          `pr-wake-${delivery}`,
          registry,
          ({ cwd, orchestrator, worker }) =>
            Effect.gen(function* () {
              yield* createThread(orchestrator, {
                commandId: "create",
                title: "PR wake",
                modelSelection: CODEX_MODEL_SELECTION,
                worktreePath: cwd,
              });
              yield* dispatchMsg(orchestrator, {
                id: "orig",
                text: "Original work",
                modelSelection: CODEX_MODEL_SELECTION,
              });
              yield* Deferred.await(started);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("wake"),
                messageId: MessageId.make("wake"),
                threadId,
                text: "Review new PR comments",
                attachments: [],
                createdBy: "agent",
                creationSource: "server",
                dispatchMode: { type: "queue_after_active" },
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: "New PR comments",
                },
              });
              const [active, wake] = (yield* orchestrator.getThreadProjection(threadId)).runs;
              yield* Deferred.succeed(release, undefined);
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.runId === active!.id &&
                    event.payload.status === "failed",
                ),
                Stream.runHead,
              );
              yield* worker.drain();
              if (delivery === "automatic")
                yield* dispatchMsg(orchestrator, {
                  id: "takeover",
                  text: "Take over",
                  modelSelection: selection,
                });
              else {
                yield* orchestrator.dispatch({
                  type: "thread.model-selection.set",
                  commandId: CommandId.make("sel"),
                  threadId,
                  modelSelection: selection,
                });
                yield* orchestrator.dispatch({
                  type: "queue.resume",
                  commandId: CommandId.make("res"),
                  threadId,
                });
              }
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.runId === wake!.id &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              );
              yield* worker.drain();
              const executed = (yield* Ref.get(capturedTurns)).at(-1)!;
              assert.equal(executed.driver, compatible ? CODEX_DRIVER : CLAUDE_DRIVER);
              assert.include(executed.text, "Review new PR comments");
              assert.deepEqual(executed.modelSelection, selection);
            }),
          "cwd-only",
        );
      }),
  );

  it.live.each(["queued", "cancelled"] as const)(
    "hands a portable fork's inherited conversation to a switched provider (%s)",
    (key) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release marker is violet." },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            capturedTurns,
            holdFirstTurn: started,
            releaseFirstTurn: release,
          }),
        ]);
        const srcId = ThreadId.make(`t:fsh:${key}:src`);
        const forkId = ThreadId.make(`t:fsh:${key}:fork`);
        yield* withReplayLayer(`fork-switch-${key}`, registry, ({ orchestrator, worker }) =>
          Effect.gen(function* () {
            const send = (target: ThreadId, name: string, modelSelection: ModelSelection) =>
              dispatchMsg(orchestrator, {
                id: `fsh:${key}:${name}`,
                threadId: target,
                text: `Prompt ${name}`,
                modelSelection,
              });
            const settle = (target: ThreadId) =>
              worker.drain().pipe(
                Effect.andThen(waitForIdle(target)),
                Effect.tap(() => worker.drain()),
              );
            yield* createThread(orchestrator, {
              commandId: `fsh:${key}:c`,
              threadId: srcId,
              title: "Fork",
              modelSelection: CODEX_MODEL_SELECTION,
            });
            yield* send(srcId, "source", CODEX_MODEL_SELECTION);
            const source = yield* settle(srcId);
            yield* orchestrator.dispatch({
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`fsh:${key}:f`),
              sourceThreadId: srcId,
              targetThreadId: forkId,
              sourcePoint: { type: "run", runId: source.runs[0]!.id },
              title: "Fork",
            });
            yield* send(forkId, "fork-claude", CLAUDE_MODEL_SELECTION);
            yield* Deferred.await(started);
            yield* worker.drain();
            yield* send(
              forkId,
              key === "cancelled" ? "fork-codex-cancelled" : "fork-codex",
              CODEX_MODEL_SELECTION,
            );
            if (key === "cancelled")
              yield* orchestrator.dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make(`fsh:${key}:x`),
                threadId: forkId,
                runId: (yield* orchestrator.getThreadProjection(forkId)).runs.at(-1)!.id,
              });
            yield* Deferred.succeed(release, undefined);
            if (key === "cancelled") {
              yield* settle(forkId);
              yield* send(forkId, "fork-codex", CODEX_MODEL_SELECTION);
            }
            yield* settle(forkId);
            yield* send(forkId, "fork-claude-again", CLAUDE_MODEL_SELECTION);
            yield* settle(forkId);
            const turns = yield* Ref.get(capturedTurns);
            const switched = turns.find((t) => t.text.endsWith("Prompt fork-codex"))!.text;
            assert.include(switched, "Prompt source");
            assert.include(switched, "Prompt fork-claude");
            const returned = turns.find((t) => t.text.endsWith("Prompt fork-claude-again"))!.text;
            assert.include(returned, "Prompt fork-codex");
            assert.notInclude(returned, "Prompt source");
          }),
        );
      }),
  );

  it.effect.each([
    "same-provider-retry",
    "cancelled-by-restart",
    "switch-away-and-return",
  ] as const)("handles an inline context handoff after a failed returning turn (%s)", (variant) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const cutByRestart = variant === "cancelled-by-restart";
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Morning Codex.", 3: "", 4: "Recovered.", 5: "Back." },
          capturedTurns,
          ...(cutByRestart
            ? {
                cancelledRunOrdinals: new Set([3]),
                nativeTurnKept: (id: string) => !id.endsWith(":3"),
              }
            : { failedRunOrdinals: new Set([3]), promptDroppedRunOrdinals: new Set([3]) }),
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Afternoon Claude b63.", 4: "Extra Claude." },
          capturedTurns,
        }),
      ]);
      const tid = ThreadId.make(`thread:dropped-handoff:${variant}`);
      yield* withReplayLayer(
        `dropped-handoff-${variant}`,
        registry,
        ({ cwd, orchestrator, worker }) =>
          Effect.gen(function* () {
            yield* createThread(orchestrator, {
              commandId: `dh:${variant}:c`,
              threadId: tid,
              title: "DH",
              modelSelection: CODEX_MODEL_SELECTION,
              worktreePath: cwd,
            });
            let step = 0;
            const send = (text: string, modelSelection: ModelSelection) =>
              Effect.gen(function* () {
                step += 1;
                yield* dispatchMsg(orchestrator, {
                  id: `dh:${variant}:${step}`,
                  threadId: tid,
                  text,
                  modelSelection,
                });
                yield* worker.drain();
                yield* waitForIdle(tid);
                yield* worker.drain();
                return yield* orchestrator.getThreadProjection(tid);
              });
            yield* send("Morning task", CODEX_MODEL_SELECTION);
            yield* send("Build live draft b63", CLAUDE_MODEL_SELECTION);
            const after3 = yield* send("Resume after failure", CODEX_MODEL_SELECTION);
            assert.equal(
              after3.runs.find((r) => r.ordinal === 3)!.status,
              cutByRestart ? "cancelled" : "failed",
            );
            if (variant === "switch-away-and-return") {
              yield* send("Continue on Claude", CLAUDE_MODEL_SELECTION);
              yield* send("Back to Codex", CODEX_MODEL_SELECTION);
              const text = (yield* Ref.get(capturedTurns)).at(-1)!.text;
              assert.include(text, "Afternoon Claude b63.");
              assert.include(text, "Extra Claude.");
            } else {
              yield* send("Resume", CODEX_MODEL_SELECTION);
              assert.include((yield* Ref.get(capturedTurns)).at(-1)!.text, "Afternoon Claude b63.");
            }
          }),
      );
    }),
  );

  it.effect("resends a stopped request the provider dropped once its session closed", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "hello", 2: "", 3: "Answer." },
          capturedTurns,
          interruptedRunOrdinals: new Set([2]),
          nativeTurnKept: (id) => !id.endsWith(":2"),
        }),
      ]);
      const tid = ThreadId.make("thread:stopped-request-dropped");
      yield* withReplayLayer("stopped-request-dropped", registry, ({ cwd, orchestrator, worker }) =>
        Effect.gen(function* () {
          yield* createThread(orchestrator, {
            commandId: "srd:c",
            threadId: tid,
            title: "SRD",
            modelSelection: CODEX_MODEL_SELECTION,
            worktreePath: cwd,
          });
          let step = 0;
          const send = (text: string) =>
            Effect.gen(function* () {
              step += 1;
              yield* dispatchMsg(orchestrator, {
                id: `srd:${step}`,
                threadId: tid,
                text,
                modelSelection: CODEX_MODEL_SELECTION,
              });
              yield* worker.drain();
              yield* waitForIdle(tid);
              yield* worker.drain();
              return yield* orchestrator.getThreadProjection(tid);
            });
          yield* send("Say hello");
          const stopped = (yield* send("List every prime below 300")).runs.find(
            (r) => r.ordinal === 2,
          )!;
          assert.equal(stopped.status, "interrupted");
          const afterNext = yield* send("Did I ask about math?");
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "List every prime below 300",
          );
          assert.equal(
            afterNext.providerTurns.find((t) => t.runAttemptId === stopped.activeAttemptId)
              ?.promptDropped,
            true,
          );
        }),
      );
    }),
  );
});

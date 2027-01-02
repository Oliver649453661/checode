import { assert, it } from "@effect/vitest";
import {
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
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const now = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");
const projectId = ProjectId.make("project:secret-request-record");

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.succeed({
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const db = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  db,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(db)),
  EffectOutbox.layer.pipe(Layer.provide(db)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "secret-request-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: db, runEffectWorker: false },
  ),
);

const seedRunningTurn = Effect.fn("seedRunningTurn")(function* (
  scope: string,
  openSession = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const threadId = ThreadId.make(`thread:${scope}`);
  const sessionId = ProviderSessionId.make(`session:${scope}`);
  const providerThreadId = ProviderThreadId.make(`pt:${scope}`);
  const runId = RunId.make(`run:${scope}`);
  const attemptId = RunAttemptId.make(`att:${scope}:1`);
  const rootNodeId = NodeId.make(`node:${scope}:orig`);
  const turnId = ProviderTurnId.make(`turn:${scope}:orig`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`c:${scope}`),
    threadId,
    projectId,
    title: scope,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  if (openSession) {
    yield* sessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: { cwd: process.cwd(), runtimeMode: "full-access", interactionMode: "default" },
    });
  }
  const ev = (key: string) => ({ id: EventId.make(`${scope}:${key}`), threadId, occurredAt: now });
  yield* Effect.forEach(
    [
      {
        ...ev("ps"),
        type: "provider-session.attached" as const,
        payload: {
          id: sessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready" as const,
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
      {
        ...ev("pt"),
        type: "provider-thread.updated" as const,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: `n:${scope}`, strength: "strong" as const },
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        ...ev("r"),
        type: "run.created" as const,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`m:${scope}`),
          rootNodeId,
          activeAttemptId: attemptId,
          status: "running" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        ...ev("n"),
        type: "node.updated" as const,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn" as const,
          status: "running" as const,
          countsForRun: true,
          providerThreadId,
          providerTurnId: turnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        ...ev("a"),
        type: "run-attempt.created" as const,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId: turnId,
          reason: "initial" as const,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        ...ev("t"),
        type: "provider-turn.updated" as const,
        payload: {
          id: turnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: `tn:${scope}`, strength: "strong" as const },
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        },
      },
    ],
    (event) => projections.apply(event),
    { discard: true },
  );
  const record = (
    cmd: string,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    secretStatus: "pending" | "cancelled" = "pending",
  ) =>
    orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make(cmd),
      threadId,
      runId,
      nodeId,
      turnItemId,
      label: "Details",
      reason: "Check in.",
      secretStatus,
    });
  const readCard = (id: TurnItemId) =>
    projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((r) => {
          const item = r.turnItems.find((c) => c.id === id);
          return item?.type === "secret_request" ? item : undefined;
        }),
      );
  return { threadId, runId, rootNodeId, turnId, providerThreadId, record, readCard };
});

it.effect(
  "closes a secret card under a steered earlier root and blocks opening new cards there",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const s = yield* seedRunningTurn("secret-stale");
      const cardId = TurnItemId.make("item:secret:orig");
      yield* s.record("open", s.rootNodeId, cardId);
      const steeredRoot = NodeId.make("node:secret:steered");
      const steeredAttemptId = RunAttemptId.make("att:secret:2");
      yield* projections.apply({
        id: EventId.make("rs"),
        type: "run.updated",
        threadId: s.threadId,
        occurredAt: now,
        payload: {
          id: s.runId,
          threadId: s.threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: s.providerThreadId,
          userMessageId: MessageId.make("m:secret-stale"),
          rootNodeId: steeredRoot,
          activeAttemptId: steeredAttemptId,
          status: "starting",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("a2"),
        type: "run-attempt.created",
        threadId: s.threadId,
        occurredAt: now,
        payload: {
          id: steeredAttemptId,
          runId: s.runId,
          attemptOrdinal: 2,
          rootNodeId: steeredRoot,
          providerInstanceId: instanceId,
          providerThreadId: s.providerThreadId,
          providerTurnId: null,
          reason: "steering_restart",
          status: "pending",
          startedAt: null,
          completedAt: null,
        },
      });
      yield* s.record("close", s.rootNodeId, cardId, "cancelled");
      assert.equal((yield* s.readCard(cardId))?.secretStatus, "cancelled");
      assert.equal((yield* s.readCard(cardId))?.providerTurnId, s.turnId);
      assert.match(
        String(
          (
            (yield* Effect.flip(s.record("bad", s.rootNodeId, TurnItemId.make("item:stale")))) as {
              cause?: unknown;
            }
          ).cause ?? "",
        ),
        /is not the root of run/,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dismisses pending secret cards on user steers/interrupts but keeps queued, agent, and scheduled steers",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const s = yield* seedRunningTurn("secret-dismiss", true);
      const promotedCard = TurnItemId.make("item:promoted");
      yield* s.record("open:p", s.rootNodeId, promotedCard);
      for (const e of [
        {
          id: "q",
          mode: { type: "queue_after_active" as const },
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
        {
          id: "a",
          mode: { type: "steer_active" as const, targetRunId: s.runId },
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
        },
        {
          id: "s",
          mode: { type: "steer_active" as const, targetRunId: s.runId },
          createdBy: "user" as const,
          creationSource: "server" as const,
          scheduledTaskId: ScheduledTaskId.make("task:sched"),
        },
      ]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${e.id}`),
          threadId: s.threadId,
          messageId: MessageId.make(`m:${e.id}`),
          text: e.id,
          attachments: [],
          dispatchMode: e.mode,
          createdBy: e.createdBy,
          creationSource: e.creationSource,
          ...(e.scheduledTaskId ? { scheduledTaskId: e.scheduledTaskId } : {}),
        });
      }
      assert.equal((yield* s.readCard(promotedCard))?.secretStatus, "pending");
      const queuedRun = (yield* orchestrator.getThreadProjection(s.threadId)).runs.find(
        (r) => r.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId: s.threadId,
        queuedRunId: queuedRun.id,
        targetRunId: s.runId,
      });
      assert.equal((yield* s.readCard(promotedCard))?.secretStatus, "cancelled");

      const directCard = TurnItemId.make("item:direct");
      yield* s.record("open:d", s.rootNodeId, directCard);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("direct"),
        threadId: s.threadId,
        messageId: MessageId.make("m:direct"),
        text: "google",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: s.runId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* s.readCard(directCard))?.secretStatus, "cancelled");
      const waiter = yield* orchestrator
        .awaitActiveSteerDelivery(s.threadId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const cancelled = yield* outbox.cancelUnsettled({
        threadId: s.threadId,
        effectTypes: ["provider-turn.steer"],
        reason: "settled",
      });
      yield* outbox.signalCancellations(cancelled);
      yield* Fiber.join(waiter);

      const interruptCard = TurnItemId.make("item:interrupt");
      yield* s.record("open:i", s.rootNodeId, interruptCard);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("int"),
        threadId: s.threadId,
        runId: s.runId,
        reason: "user_stop",
      });
      assert.equal((yield* s.readCard(interruptCard))?.secretStatus, "cancelled");
      assert.isNull((yield* orchestrator.getThreadShell(s.threadId))?.pendingRuntimeRequest);
    }).pipe(Effect.provide(layerTest)),
);

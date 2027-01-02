import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { reserveWorktree } from "../vcs/worktreeRemoval.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { EventSinkV2 } from "./EventSink.ts";
import {
  OrchestratorV2,
  delegatedDeliveryFailedBeforePrompt,
  delegatedDeliveryStartRetry,
} from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { forkLatest } from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const codexThread = ProviderThreadId.make("provider-thread:codex");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("source");
const modelSelection = { instanceId, model: "test-model" };
const now = DateTime.makeUnsafe("2026-10-01T00:00:00Z");

const run = (
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make(`run:${ordinal}`),
  ordinal,
  providerThreadId,
  userMessageId: MessageId.make(`message:${ordinal}`),
  activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
  status: "completed",
  threadId,
  modelSelection,
  providerInstanceId: instanceId,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  rootNodeId: null,
  checkpointId: null,
  contextHandoffId: null,
  ...extra,
});

const forkLayer = ProviderReplayHarness.layerWithRegistry(
  { name: "deleted-source-fork" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      instanceId: claude,
      driver: ProviderDriverKind.make("claudeAgent"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die(new Error("unused")),
    },
    {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die(new Error("unused")),
    },
  ]),
  { runEffectWorker: false },
);

it("computes per-task bounded backoff for delegated completion wakes failing before delivery", () => {
  const parent = run(1, codexThread);
  const taskA = NodeId.make("node:delegated-task:a");
  const taskB = NodeId.make("node:delegated-task:b");
  const deliveryRun = (ordinal: number, status: "failed" | "interrupted" = "failed") =>
    run(ordinal, codexThread, {
      status,
      startedAt: DateTime.makeUnsafe(ordinal * 1_000),
      completedAt: DateTime.makeUnsafe(ordinal * 1_000),
    });
  const msg = (ordinal: number, generation: number, taskIds: ReadonlyArray<NodeId>) => ({
    id: MessageId.make(`message:${ordinal}`),
    delegatedCompletion: { parentRunId: parent.id, generation, taskIds },
  });
  const err = (runId: RunId, failureClass: "provider_error" | "usage_limit") =>
    ({
      id: TurnItemId.make(`item:err:${runId}`),
      runId,
      nodeId: null,
      ordinal: 1,
      status: "failed",
      updatedAt: DateTime.makeUnsafe(1_000),
      type: "error",
      threadId,
      title: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      startedAt: null,
      completedAt: now,
      failure: { class: failureClass, message: failureClass, code: null, retryable: null },
    }) satisfies OrchestrationV2TurnItem;

  const a1 = deliveryRun(2);
  const a2 = deliveryRun(3);
  const a3 = deliveryRun(4);
  const messages = [msg(2, 1, [taskA]), msg(3, 2, [taskA]), msg(4, 3, [taskA])];
  assert.deepEqual(
    delegatedDeliveryStartRetry(a1, parent.id, [taskA], {
      runs: [parent, a1],
      messages,
      providerTurns: [],
      turnItems: [err(a1.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 5_000 },
  );
  assert.deepEqual(
    delegatedDeliveryStartRetry(a2, parent.id, [taskA], {
      runs: [parent, a1, a2],
      messages,
      providerTurns: [{ runAttemptId: a2.activeAttemptId, promptDropped: true }],
      turnItems: [err(a2.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 30_000 },
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(a3, parent.id, [taskA], {
      runs: [parent, a1, a2, a3],
      messages,
      providerTurns: [],
      turnItems: [err(a3.id, "provider_error")],
    }),
  );
  const interrupted = deliveryRun(2, "interrupted");
  assert.isFalse(delegatedDeliveryFailedBeforePrompt(interrupted, []));
  assert.isTrue(
    delegatedDeliveryFailedBeforePrompt(interrupted, [
      { runAttemptId: interrupted.activeAttemptId, promptDropped: true },
    ]),
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(a1, parent.id, [taskA], {
      runs: [parent, a1],
      messages,
      providerTurns: [],
      turnItems: [err(a1.id, "usage_limit")],
    }),
  );
  // A sibling joining an exhausted task keeps its own budget.
  assert.deepEqual(
    delegatedDeliveryStartRetry(a3, parent.id, [taskA, taskB], {
      runs: [parent, a1, a2, a3],
      messages: [msg(2, 1, [taskA]), msg(3, 2, [taskA]), msg(4, 3, [taskA, taskB])],
      providerTurns: [],
      turnItems: [err(a3.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskB]), delayMs: 5_000 },
  );
});

it.effect("rejects bindings inside a worktree being removed until reservation ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const nested = path.join(root, "subdir");
    yield* fs.makeDirectory(nested);
    const create = {
      type: "thread.create" as const,
      commandId: CommandId.make("bind-new"),
      threadId,
      projectId: ProjectId.make("worktree"),
      title: "Worktree",
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: nested,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        assert.isTrue(yield* reserveWorktree("remove", [root]));
        assert.equal(
          (yield* Effect.flip(orchestrator.dispatch(create)))._tag,
          "OrchestratorCommandRejectedError",
        );
        yield* orchestrator.dispatch({
          ...create,
          commandId: CommandId.make("unbound"),
          worktreePath: null,
        });
        assert.equal(
          (yield* Effect.flip(
            orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId,
              commandId: CommandId.make("bind-existing"),
              worktreePath: nested,
            }),
          ))._tag,
          "OrchestratorCommandRejectedError",
        );
      }),
    );
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      threadId,
      commandId: CommandId.make("bind-existing"),
      worktreePath: nested,
    });
    assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath, nested);
  }).pipe(Effect.provide(Layer.merge(forkLayer, NodeServices.layer))),
);

// Test busy refusal and inherited fork on a deleted source; EventSink.test.ts covers cut rules.
it.effect("refuses forking a busy source and preserves inherited history on delete", () =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const sink = yield* EventSinkV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-source"),
      threadId,
      projectId: ProjectId.make("original"),
      title: "Source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const first = run(1, codexThread, { activeAttemptId: null, providerThreadId: null });
    const second = run(2, codexThread, {
      activeAttemptId: null,
      providerThreadId: null,
      status: "running",
      completedAt: null,
    });
    const fork = (id: string, source = first) =>
      orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make(id),
        sourceThreadId: threadId,
        targetThreadId: ThreadId.make(id),
        sourcePoint: { type: "run", runId: source.id },
        createdBy: "user",
        creationSource: "web",
      });
    const latest = (id: string, visible = threadId) =>
      forkLatest(orchestrator, {
        commandId: CommandId.make(id),
        threadId: visible,
        targetThreadId: ThreadId.make(id),
      });
    yield* sink.write({
      events: [first, second].map((source) => ({
        id: EventId.make("created-" + source.id),
        type: "run.created" as const,
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: source,
      })),
    });
    assert.equal(
      (yield* Effect.flip(latest("busy-latest")))._tag,
      "OrchestratorCommandRejectedError",
    );
    assert.equal((yield* Effect.flip(fork("busy")))._tag, "OrchestratorDispatchError");
    yield* sink.write({
      events: [
        {
          id: EventId.make("finished"),
          type: "run.updated",
          threadId,
          runId: second.id,
          occurredAt: now,
          payload: { ...second, status: "completed", completedAt: now },
        },
        {
          id: EventId.make("reply"),
          type: "turn-item.updated",
          threadId,
          runId: first.id,
          occurredAt: now,
          payload: {
            type: "assistant_message",
            threadId,
            id: TurnItemId.make("reply"),
            runId: first.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            parentItemId: null,
            nativeItemRef: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: MessageId.make("reply"),
            text: "Complete",
            streaming: false,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("kept"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("kept"),
      sourcePoint: { type: "latest_stable" },
      createdBy: "user",
      creationSource: "web",
    });
    const kept = yield* orchestrator.getThreadProjection(ThreadId.make("kept"));
    assert.deepEqual(kept.thread.forkedFrom, { type: "run", threadId, runId: first.id });
    yield* orchestrator.dispatch({
      type: "thread.delete",
      threadId,
      commandId: CommandId.make("delete-source"),
    });
    assert.equal((yield* Effect.flip(fork("too-late", second)))._tag, "OrchestratorDispatchError");
    yield* latest("inherited", kept.thread.id);
    const forked = yield* orchestrator.getThreadProjection(ThreadId.make("inherited"));
    assert.deepEqual(forked.thread.forkedFrom, { type: "run", threadId, runId: first.id });
  }).pipe(Effect.provide(forkLayer)),
);

it.effect.each(["completed", "failed"] as const)(
  "resumes an older provider only if the other provider compaction did not complete (%s)",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const sink = yield* EventSinkV2;
      const selection = { instanceId: claude, model: "claude" };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-switch"),
        threadId,
        projectId: ProjectId.make("original"),
        title: "Switch",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const current = (yield* orchestrator.getThreadProjection(threadId)).thread;
      const claudeThread = ProviderThreadId.make("provider-thread:claude");
      const pt = (
        id: ProviderThreadId,
        instance: ProviderInstanceId,
        ordinal: number,
      ): OrchestrationV2ProviderThread => ({
        id,
        appThreadId: threadId,
        driver: ProviderDriverKind.make(instance),
        providerInstanceId: instance,
        providerSessionId: null,
        ownerNodeId: null,
        status: "idle",
        firstRunOrdinal: ordinal,
        lastRunOrdinal: ordinal,
        createdAt: now,
        updatedAt: now,
        nativeConversationHeadRef: null,
        nativeThreadRef: {
          nativeId: "native-" + id,
          strength: "strong",
          driver: ProviderDriverKind.make(instance),
        },
        handoffIds: [],
        forkedFrom: null,
      });
      const a = run(1, codexThread, { activeAttemptId: null });
      const b = run(2, claudeThread, {
        activeAttemptId: null,
        providerInstanceId: claude,
        modelSelection: selection,
      });
      yield* sink.write({
        events: [
          ...[pt(codexThread, instanceId, 1), pt(claudeThread, claude, 2)].map((payload) => ({
            type: "provider-thread.updated" as const,
            id: EventId.make("open-" + payload.id),
            threadId,
            occurredAt: now,
            payload,
          })),
          ...[a, b].map((payload) => ({
            id: EventId.make("created-" + payload.id),
            type: "run.created" as const,
            threadId,
            runId: payload.id,
            occurredAt: now,
            payload,
          })),
          {
            type: "thread.metadata-updated",
            id: EventId.make("active"),
            threadId,
            occurredAt: now,
            payload: { ...current, activeProviderThreadId: claudeThread },
          },
          {
            type: "turn-item.updated",
            id: EventId.make("compaction"),
            threadId,
            runId: b.id,
            occurredAt: now,
            payload: {
              type: "compaction",
              driver: ProviderDriverKind.make("claudeAgent"),
              status,
              threadId,
              runId: b.id,
              id: TurnItemId.make("compaction"),
              nodeId: null,
              providerThreadId: claudeThread,
              providerTurnId: null,
              parentItemId: null,
              nativeItemRef: null,
              ordinal: 1,
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("back"),
        messageId: MessageId.make("back"),
        threadId,
        text: "Continue",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      const target = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.equal(target.providerThreadId === codexThread, status === "failed");
    }).pipe(Effect.provide(forkLayer)),
);

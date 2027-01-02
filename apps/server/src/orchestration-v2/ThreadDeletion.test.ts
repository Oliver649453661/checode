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
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { applyToProjection, emptyProjection } from "./ProjectionStore.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";

const threadId = ThreadId.make("thread:delete-plan");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:delete-plan");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const createdAt = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");
const deletedAt = DateTime.makeUnsafe("2026-09-04T00:00:00.000Z");
const command = {
  type: "thread.delete" as const,
  commandId: CommandId.make("command:delete-plan"),
  threadId,
};

const makeProjection = (): OrchestrationV2ThreadProjection => {
  const base = emptyProjection({
    id: EventId.make("event:delete-plan-created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("project:delete-plan"),
      title: "Delete",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature",
      worktreePath: "/workspace/feature",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const runs: Array<OrchestrationV2Run> = (["queued", "running", "completed"] as const).map(
    (status, index) => ({
      id: RunId.make(`run:delete:${status}`),
      threadId,
      ordinal: index + 1,
      providerInstanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`msg:${status}`),
      rootNodeId: NodeId.make(`node:${status}`),
      activeAttemptId: RunAttemptId.make(`attempt:${status}`),
      status,
      queuePosition: status === "queued" ? 1 : null,
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: status === "completed" ? createdAt : null,
      checkpointId: null,
      contextHandoffId: null,
    }),
  );
  return {
    ...base,
    runs,
    attempts: runs.map((run) => ({
      id: run.activeAttemptId!,
      runId: run.id,
      attemptOrdinal: 1,
      rootNodeId: run.rootNodeId!,
      providerInstanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: run.status === "completed" ? "completed" : "running",
      startedAt: createdAt,
      completedAt: run.completedAt,
    })),
    nodes: runs.map((run) => ({
      id: run.rootNodeId!,
      threadId,
      runId: run.id,
      parentNodeId: null,
      rootNodeId: run.rootNodeId!,
      kind: "root_turn",
      status: run.status === "completed" ? "completed" : "waiting",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: createdAt,
      completedAt: run.completedAt,
    })),
    runtimeRequests: (["pending", "resolved"] as const).map((status) => ({
      id: RuntimeRequestId.make(`req:${status}`),
      nodeId: runs[1]!.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status,
      responseCapability: { type: "message" },
      createdAt,
      resolvedAt: status === "resolved" ? createdAt : null,
    })),
  };
};

it.effect(
  "cancels active work, disposes delegated completion, ends turns, and queues cleanup",
  () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const base = makeProjection();
      const queued = base.runs[0]!;
      const running = base.runs[1]!;
      const taskId = NodeId.make("task:delete");
      const projection: OrchestrationV2ThreadProjection = {
        ...base,
        thread: { ...base.thread, deletedAt: createdAt },
        runs: base.runs.map((r) =>
          r.id === running.id
            ? {
                ...r,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 3,
                  delivery: { generation: 2, messageId: queued.userMessageId, taskIds: [taskId] },
                },
              }
            : r,
        ),
        subagents: [
          {
            id: taskId,
            threadId,
            runId: running.id,
            parentNodeId: running.rootNodeId!,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect",
            title: null,
            model: null,
            completionDelivery: { state: "claimed", observedByRunId: null },
            status: "completed",
            result: "done",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
          },
        ],
        providerTurns: [
          {
            id: ProviderTurnId.make("turn:running"),
            providerThreadId,
            nodeId: running.rootNodeId!,
            runAttemptId: running.activeAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: createdAt,
            completedAt: null,
          },
        ],
        providerSessions: (["running", "stopped", "error"] as const).map((status) => ({
          id: ProviderSessionId.make(`session:${status}`),
          driver,
          providerInstanceId,
          status,
          cwd: "/workspace/feature",
          model: null,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        })),
        messages: [0, 1].map((i) => ({
          id: MessageId.make(`msg:att:${i}`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          runId: null,
          nodeId: null,
          role: "user",
          text: "File",
          attachments: [
            {
              type: "file",
              id: "shared_file",
              name: "a.txt",
              mimeType: "text/plain",
              sizeBytes: 10,
            },
          ],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
        })),
      };
      const plan = yield* planThreadDeletion({
        command,
        projection,
        attachmentIds: ["shared_file"],
        now: deletedAt,
        idAllocator,
      });
      const deleted = plan.events.reduce(applyToProjection, projection);
      assert.deepEqual(deleted.thread.deletedAt, createdAt);
      assert.deepEqual(
        deleted.runs.map((r) => r.status),
        ["cancelled", "cancelled", "completed"],
      );
      assert.equal(deleted.runtimeRequests[0]?.status, "cancelled");
      assert.equal(deleted.runtimeRequests[1]?.status, "resolved");
      assert.equal(deleted.subagents[0]?.completionDelivery?.state, "disposed");
      assert.notEqual(deleted.providerTurns[0]?.status, "running");
      assert.deepEqual(
        deleted.providerSessions.map((s) => s.status),
        ["stopped"],
      );
      assert.deepEqual(
        plan.effects.map((e) => e.request),
        [
          {
            type: "provider-session.detach",
            providerSessionId: ProviderSessionId.make("session:running"),
            detail: "Thread deleted.",
            revokeMcpCredential: true,
          },
          {
            type: "provider-session.detach",
            providerSessionId: ProviderSessionId.make("session:error"),
            detail: "Thread deleted.",
            revokeMcpCredential: true,
          },
          { type: "scheduled-tasks.cleanup" },
          { type: "terminal.cleanup" },
          { type: "preview.cleanup" },
          { type: "attachment.cleanup", attachmentIds: ["shared_file"] },
          { type: "thread-content.purge" },
        ],
      );
    }).pipe(Effect.provide(IdAllocator.layer)),
);

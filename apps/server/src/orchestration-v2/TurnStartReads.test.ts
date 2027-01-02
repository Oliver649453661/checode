import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect(
  "loads turn-start context, attachment ids, and interrupt guards without obsolete history",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-reads");
      const runId = RunId.make("run:completion-reads");
      const oldRunId = RunId.make("run:old");
      const messageId = MessageId.make("message:completion-reads");
      const instanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:completion-reads"),
        title: "Completion controls",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: NodeId.make("startup:root"),
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const scopeId = CheckpointScopeId.make("startup:shared-scope");
      const message = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
      };
      const item = {
        id: TurnItemId.make("item:history"),
        threadId,
        runId: oldRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: "old command",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution" as const,
        input: "echo history",
        output: "historical result",
      };

      yield* store.apply({
        id: EventId.make("t"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("r1"),
        type: "run.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...run, id: oldRunId, ordinal: 1, status: "completed" },
      });
      yield* store.apply({
        id: EventId.make("r2"),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: run,
      });
      yield* store.apply({
        id: EventId.make("n"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: run.rootNodeId!,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: run.rootNodeId!,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: null,
          completedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("s"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: oldRunId,
          nodeId: NodeId.make("startup:earlier-root"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("m"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: message,
      });
      yield* store.apply({
        id: EventId.make("i"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: item,
      });

      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete-history', ${threadId}, NULL, NULL, 'assistant', 0,
        ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, json_object('text', ${"x".repeat(512_000)}, 'attachments', json_array(json_object('id', 'attachment:old'))))`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        type, status, ordinal, updated_at, payload_json)
      VALUES ('obsolete-tool', ${threadId}, ${oldRunId}, NULL, NULL, NULL,
        'tool_call', 'completed', 2, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");

      const context = yield* store.getTurnStartContext(threadId, runId);
      assert.deepEqual(
        context.checkpointScopes.map((s) => s.id),
        [scopeId],
      );
      assert.equal(context.messages.find((m) => m.id === messageId)?.text, "Continue");
      assert.isTrue(context.hasConversation);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [oldRunId]), [item]);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), []);

      const resultId = TurnItemId.make("interrupt-result");
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      yield* store.apply({
        id: EventId.make("ir"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId },
      });
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      yield* store.apply({
        id: EventId.make("ir-c"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId, status: "cancelled" },
      });
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));

      yield* store.apply({
        id: EventId.make("cmp"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: { ...message, text: " \t/COMPACT\n" },
      });
      assert.isFalse((yield* store.getTurnStartContext(threadId, runId)).hasConversation);

      const file = {
        type: "file" as const,
        id: "message-file",
        name: "notes.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
      };
      const largeRecordingId = "thread-completion-reads-1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f-webm";
      yield* store.apply({
        id: EventId.make("att-m"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: { ...message, attachments: [file] },
      });
      yield* store.apply({
        id: EventId.make("att-q"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...item,
          id: TurnItemId.make("attachment:question"),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("attachment:request"),
          questions: [],
          questionAnswer: {
            requestId: "attachment:request",
            answers: { document: ["See"] },
            attachmentsByQuestionId: { document: [{ ...file, id: "answer-document" }] },
          },
        },
      });
      yield* store.apply({
        id: EventId.make("att-r"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...item,
          id: TurnItemId.make("attachment:large-recording"),
          type: "dynamic_tool",
          toolName: "mcp__che-code__preview_recording_stop",
          input: { padding: "p".repeat(70_000) },
          output: [
            {
              type: "text",
              text: JSON.stringify({ id: largeRecordingId, mimeType: "video/webm" }),
            },
          ],
        },
      });
      assert.deepEqual((yield* store.getThreadAttachmentIds(threadId)).toSorted(), [
        "answer-document",
        "attachment:old",
        "message-file",
        largeRecordingId,
      ]);
    }).pipe(Effect.provide(layerDatabase)),
);

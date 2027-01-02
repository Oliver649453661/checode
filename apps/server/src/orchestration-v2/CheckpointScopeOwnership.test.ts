import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./CheckpointService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerProjection = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
  IdAllocator.layer,
  NodeCrypto.layer,
  NodeServices.layer,
);

it.effect("keeps the thread baseline after a second root run replaces scope ownership", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = DateTime.makeUnsafe("2026-09-08T12:00:00.000Z");
    const threadId = ThreadId.make("thread:audit-root-scope");
    const r1 = RunId.make("run:scope:1");
    const r2 = RunId.make("run:scope:2");
    const n1 = NodeId.make("node:scope:1");
    const n2 = NodeId.make("node:scope:2");
    const pt = ProviderThreadId.make("pt:scope");
    const instanceId = ProviderInstanceId.make("codex");
    const scopeId = yield* ids.allocate.checkpointScope({ threadId, name: "root" });
    const refs = [
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 }),
    ];
    const [c0, c1, c2] = [0, 1, 2].map((i) => CheckpointId.make(`cp:scope:${i}`));
    const modelSelection = { instanceId, model: "gpt-5.4" } as const;

    yield* projections.apply({
      id: EventId.make("ev:thread"),
      type: "thread.created",
      threadId,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:scope"),
        title: "Scope",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: pt,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const applyRun = (runId: RunId, nodeId: NodeId, ordinal: number, checkpointId: CheckpointId) =>
      projections.apply({
        id: EventId.make(`ev:run:${ordinal}`),
        type: "run.updated",
        threadId,
        runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: pt,
          userMessageId: MessageId.make(`msg:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId,
          contextHandoffId: null,
        },
      });
    const applyScope = (runId: RunId, nodeId: NodeId, ordinal: number, cwd: string) =>
      projections.apply({
        id: EventId.make(`ev:scope:${ordinal}`),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId,
          parentScopeId: null,
          providerThreadId: pt,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd,
          createdAt: now,
        },
      });
    const applyCheckpoint = (
      id: CheckpointId,
      runId: RunId | null,
      nodeId: NodeId,
      ordinal: number,
      appRunOrdinal: number | null,
    ) =>
      projections.apply({
        id: EventId.make(`ev:cp:${ordinal}`),
        type: "checkpoint.captured",
        threadId,
        ...(runId === null ? {} : { runId }),
        nodeId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id,
          scopeId,
          threadId,
          runId,
          nodeId,
          parentCheckpointId: ordinal === 0 ? null : ordinal === 1 ? c0! : c1!,
          ordinalWithinScope: ordinal,
          appRunOrdinal,
          ref: refs[ordinal]!,
          status: "ready",
          files: [],
          capturedAt: now,
        },
      });

    yield* applyRun(r1, n1, 1, c1!);
    yield* applyScope(r1, n1, 1, "/repo");
    yield* applyCheckpoint(c0!, null, n1, 0, null);
    yield* applyCheckpoint(c1!, r1, n1, 1, 1);
    yield* applyRun(r2, n2, 2, c2!);
    yield* applyScope(r2, n2, 2, "/prepared-repo");
    yield* applyCheckpoint(c2!, r2, n2, 2, 2);

    const context = yield* projections.getCheckpointContext(threadId);
    assert.deepEqual(
      context.checkpoints.map((cp) => cp.appRunOrdinal),
      [null, 1, 2],
    );
    assert.equal(context.checkpointScopes.length, 1);
    assert.equal(context.checkpointScopes[0]?.runId, r2);
    assert.equal(context.checkpointScopes[0]?.cwd, "/prepared-repo");
  }).pipe(Effect.provide(layerProjection)),
);

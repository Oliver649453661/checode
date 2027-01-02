import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const gitSubcommand = (args: ReadonlyArray<string>) => {
  let index = 0;
  while (args[index] === "-C" || args[index] === "-c") index += 2;
  return args[index] ?? "";
};

const layerProjectionStoreTest = Layer.mergeAll(
  ThreadCommandExecutor.layer,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerBaseConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-checkpoint-capture-",
}).pipe(Layer.provide(layerNode));
const layerBaseVcs = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerBaseConfig),
  Layer.provide(layerNode),
);
const layerBaseCheckpointStore = CheckpointStore.layer.pipe(
  Layer.provide(layerBaseVcs),
  Layer.orDie,
);
const layerBaseWorkspaceFolders = WorkspaceFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      TaskFolderStore.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(layerNode),
      ),
      GitVcsDriver.layer.pipe(Layer.provide(layerBaseConfig), Layer.provide(layerNode)),
    ),
  ),
  Layer.provide(layerNode),
  Layer.orDie,
);
const layerBaseEventSink = EventSink.layer.pipe(
  Layer.provide(
    Layer.mergeAll(EventStore.layer, ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer))),
  ),
  Layer.provide(SqlitePersistence.layerMemory),
);
const layerBaseCheckpoints = CheckpointService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      IdAllocator.layer,
      layerNode,
      layerBaseCheckpointStore,
      layerBaseWorkspaceFolders,
    ),
  ),
  Layer.orDie,
);
const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-capture" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  ),
);
const layerBaseThreads = ThreadManagement.layer.pipe(
  Layer.provide(layerHarness),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
);

const wrapWorkspaceFolders = (overrides: Partial<WorkspaceFolders.WorkspaceFolders["Service"]>) =>
  Layer.effect(
    WorkspaceFolders.WorkspaceFolders,
    Effect.map(WorkspaceFolders.WorkspaceFolders, (folders) =>
      WorkspaceFolders.WorkspaceFolders.of({ ...folders, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseWorkspaceFolders));

const wrapCheckpointStore = (overrides: Partial<CheckpointStore.CheckpointStore["Service"]>) =>
  Layer.effect(
    CheckpointStore.CheckpointStore,
    Effect.map(CheckpointStore.CheckpointStore, (store) =>
      CheckpointStore.CheckpointStore.of({ ...store, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseCheckpointStore));

const wrapCheckpointService = (overrides: Partial<CheckpointService.CheckpointServiceV2Shape>) =>
  Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (service) =>
      CheckpointService.CheckpointServiceV2.of({ ...service, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseCheckpoints));

const layerNoTrackedFolders = Layer.merge(
  NodeServices.layer,
  wrapWorkspaceFolders({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

const projectId = ProjectId.make("project:checkpoint-capture");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" } as const;

const makeThreadEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: {
    readonly worktreePath?: string | null;
    readonly lineage?: OrchestrationV2DomainEvent extends never
      ? never
      : Extract<OrchestrationV2DomainEvent, { type: "thread.created" }>["payload"]["lineage"];
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${threadId}:thread`),
  type: "thread.created",
  threadId,
  occurredAt: now,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: overrides.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: overrides.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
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

const makeRun = (
  threadId: ThreadId,
  runId: RunId,
  rootNodeId: NodeId,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`message:${runId}`),
  rootNodeId,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeNode = (
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  providerThreadId: ProviderThreadId,
  scopeId: CheckpointScopeId,
  now: DateTime.Utc,
  status: "running" | "waiting" | "completed" | "cancelled" | "interrupted" | "failed",
  completedAt: DateTime.Utc | null = now,
) => ({
  id: nodeId,
  threadId,
  runId,
  parentNodeId: null,
  rootNodeId: nodeId,
  kind: "root_turn" as const,
  status,
  countsForRun: true,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: scopeId,
  startedAt: now,
  completedAt,
});

const makeProviderThread = (
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  ownerNodeId: NodeId | null,
  now: DateTime.Utc,
  lastRunOrdinal = 1,
) => ({
  id: providerThreadId,
  driver,
  providerInstanceId,
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle" as const,
  firstRunOrdinal: 1,
  lastRunOrdinal,
  handoffIds: [] as ReadonlyArray<never>,
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});

const makeScope = (
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  scopeId: CheckpointScopeId,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
) => ({
  id: scopeId,
  threadId,
  runId,
  nodeId,
  parentScopeId: null,
  providerThreadId,
  kind: "root_run" as const,
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd: "/repo",
  createdAt: now,
});

const makeCheckpoint = (
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  nodeId: NodeId,
  runId: RunId | null,
  ordinalWithinScope: number,
  now: DateTime.Utc,
  id: string,
  parentCheckpointId: CheckpointId | null = null,
) => ({
  id: CheckpointId.make(id),
  threadId,
  scopeId,
  runId,
  nodeId,
  parentCheckpointId,
  ordinalWithinScope,
  appRunOrdinal: runId === null ? null : ordinalWithinScope,
  ref: CheckpointRef.make(`checkpoint-ref:${id}`),
  status: "ready" as const,
  files: [] as ReadonlyArray<never>,
  capturedAt: now,
});

const makeCaptureLayer = (
  checkpoints: Layer.Layer<CheckpointService.CheckpointServiceV2>,
  commitCommand: EventSink.EventSinkV2["Service"]["commitCommand"],
) =>
  CheckpointCaptureService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        checkpoints,
        Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, (sink) =>
            EventSink.EventSinkV2.of({ ...sink, commitCommand }),
          ),
        ).pipe(Layer.provide(layerBaseEventSink)),
      ),
    ),
  );

const seedFixture = Effect.fn("seedCaptureFixture")(function* (input: {
  readonly name: string;
  readonly status: "waiting" | "completed" | "interrupted" | "failed" | "cancelled";
  readonly ordinal?: number;
  readonly withBaseline?: boolean;
  readonly completedAt?: DateTime.Utc | null;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
  readonly sideChatParent?: ThreadId;
  readonly scopeRunId?: RunId;
  readonly scopeNodeId?: NodeId;
  readonly scopeAt?: DateTime.Utc;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = input.ordinal ?? 1;
  const threadId = ThreadId.make(`thread:${input.name}`);
  const runId = RunId.make(`run:${input.name}`);
  const scopeId = CheckpointScopeId.make(`scope:${input.name}`);
  const rootNodeId = NodeId.make(`node:${input.name}-root`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.name}`);
  const completedAt = input.completedAt === undefined ? now : input.completedAt;
  const run = makeRun(threadId, runId, rootNodeId, providerThreadId, now, {
    ordinal,
    status: input.status,
    completedAt,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  });
  const baseline = makeCheckpoint(
    threadId,
    scopeId,
    rootNodeId,
    null,
    0,
    now,
    `checkpoint:${input.name}-baseline-0`,
  );
  const threadOverrides =
    input.sideChatParent === undefined
      ? {}
      : {
          worktreePath: "/repo",
          lineage: {
            parentThreadId: input.sideChatParent,
            relationshipToParent: "fork" as const,
            rootThreadId: input.sideChatParent,
            sideChat: true,
          },
        };
  const events: Array<OrchestrationV2DomainEvent> = [
    makeThreadEvent(threadId, now, threadOverrides),
    {
      id: EventId.make(`event:${input.name}:run`),
      type: "run.updated",
      threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId,
      occurredAt: completedAt ?? now,
      payload: run,
    },
    {
      id: EventId.make(`event:${input.name}:node`),
      type: "node.updated",
      threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId,
      occurredAt: completedAt ?? now,
      payload: makeNode(
        threadId,
        runId,
        rootNodeId,
        providerThreadId,
        scopeId,
        now,
        input.status,
        completedAt,
      ),
    },
    {
      id: EventId.make(`event:${input.name}:provider-thread`),
      type: "provider-thread.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: makeProviderThread(threadId, providerThreadId, rootNodeId, now, ordinal),
    },
    {
      id: EventId.make(`event:${input.name}:scope`),
      type: "checkpoint-scope.created",
      threadId,
      runId: input.scopeRunId ?? runId,
      nodeId: input.scopeNodeId ?? rootNodeId,
      occurredAt: input.scopeAt ?? now,
      payload: makeScope(
        threadId,
        input.scopeRunId ?? runId,
        input.scopeNodeId ?? rootNodeId,
        scopeId,
        providerThreadId,
        input.scopeAt ?? now,
      ),
    },
  ];
  if (input.withBaseline ?? true) {
    events.push({
      id: EventId.make(`event:${input.name}:baseline`),
      type: "checkpoint.captured",
      threadId,
      nodeId: rootNodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: baseline,
    });
  }
  yield* Effect.forEach(events, (event) => store.apply(event));
  return {
    store,
    now,
    threadId,
    runId,
    scopeId,
    rootNodeId,
    providerThreadId,
    run,
    baseline,
  };
});

it.layer(layerProjectionStoreTest)("CheckpointCaptureServiceV2", (it) => {
  it.effect("captures without decoding history or losing newer delegated completion", () =>
    Effect.gen(function* () {
      const ordinal = 128;
      const taskId = NodeId.make("node:checkpoint-capture-task");
      const deliveryMessageId = MessageId.make("message:checkpoint-capture-delivery");
      const newerCohort = {
        disposition: "open" as const,
        nextGeneration: 2,
        delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [taskId] },
      };
      const fixture = yield* seedFixture({
        name: "delegated",
        status: "completed",
        ordinal,
        delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE history(ordinal) AS (
        SELECT 1 UNION ALL SELECT ordinal + 1 FROM history WHERE ordinal < ${ordinal - 1}
      )
      INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, node_id, ordinal_within_scope, status,
          captured_at, payload_json)
      SELECT 'checkpoint:history:' || ordinal, ${fixture.threadId}, ${fixture.scopeId},
        ${fixture.rootNodeId}, ordinal, 'ready', ${DateTime.formatIso(fixture.now)}, '{}'
      FROM history`;
      const baselineContext = yield* fixture.store.getCheckpointCaptureContext(
        fixture.threadId,
        { runId: fixture.runId, scopeId: fixture.scopeId },
        { preservedCheckpoints: "baselines" },
      );
      assert.deepEqual(
        [...baselineContext.preservedCheckpointOrdinals].toSorted((a, b) => a - b),
        [0, ordinal - 1],
      );
      yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('obsolete-history', ${fixture.threadId}, ${fixture.runId}, ${fixture.rootNodeId},
          NULL, NULL, NULL, 1, 'assistant_message', 'completed',
          ${DateTime.formatIso(fixture.now)}, '{"obsolete":true}')`;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints
        SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
        WHERE checkpoint_id = ${fixture.baseline.id}`;
      assert.equal(
        (yield* Effect.exit(fixture.store.getThreadProjection(fixture.threadId)))._tag,
        "Failure",
      );

      const captured = makeCheckpoint(
        fixture.threadId,
        fixture.scopeId,
        fixture.rootNodeId,
        fixture.runId,
        ordinal,
        fixture.now,
        "checkpoint:captured-128",
        fixture.baseline.id,
      );
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerCapture = makeCaptureLayer(
        wrapCheckpointService({
          capturesSoFar: () => Effect.succeed(0),
          repositoryScopes: () => Effect.succeed([]),
          materializeBaselineCheckpoint: () =>
            Effect.die(
              new Error("baseline materialization must be skipped when ordinal 0 is ready"),
            ),
          capture: () => Effect.succeed(captured),
        }),
        (input) =>
          Ref.set(committed, input.events).pipe(
            Effect.as({
              commandId: input.commandId,
              committed: true,
              sequence: 1,
              events: input.events,
              effects: [],
            } as never),
          ),
      );

      yield* Effect.gen(function* () {
        const service = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const incomplete = yield* service
          .execute({
            threadId: fixture.threadId,
            runId: fixture.runId,
            scopeId: CheckpointScopeId.make("missing-scope"),
          })
          .pipe(Effect.flip);
        assert.instanceOf(incomplete, CheckpointCaptureService.CheckpointCaptureExecutionError);
        yield* service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        });

        const events = yield* Ref.get(committed);
        const runUpdated = events.find((event) => event.type === "run.updated");
        assert.isDefined(runUpdated);
        if (runUpdated?.type !== "run.updated") return;
        assert.equal(runUpdated.payload.status, "completed");
        assert.deepEqual(runUpdated.payload.completedAt, fixture.now);
        assert.isFalse(events.some((event) => event.type === "node.updated"));
        assert.equal(runUpdated.payload.checkpointId, captured.id);
        assert.isUndefined(runUpdated.payload.delegatedCompletion);

        yield* fixture.store.apply({
          id: EventId.make("event:checkpoint-capture:newer-cohort"),
          type: "run.updated",
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: fixture.rootNodeId,
          providerInstanceId,
          occurredAt: DateTime.add(fixture.now, { seconds: 1 }),
          payload: { ...fixture.run, delegatedCompletion: newerCohort },
        });
        yield* fixture.store.apply(runUpdated);

        const projectedRun = (yield* fixture.store.getCheckpointCaptureContext(fixture.threadId, {
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        })).run;
        assert.equal(projectedRun?.checkpointId, captured.id);
        assert.deepEqual(projectedRun?.delegatedCompletion, newerCohort);

        yield* Ref.set(committed, []);
        yield* service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        });
        assert.deepEqual(yield* Ref.get(committed), []);
      }).pipe(Effect.provide(layerCapture));
    }),
  );

  // Stop accepted while the provider terminal writes leaves the run `waiting` until capture ends it.
  it.effect("ends a waiting run as interrupted when Stop was accepted before capture", () =>
    Effect.gen(function* () {
      const ids = yield* IdAllocator.IdAllocatorV2;
      const fixture = yield* seedFixture({
        name: "stop-race",
        status: "waiting",
        completedAt: null,
      });
      yield* fixture.store.apply({
        id: EventId.make("event:stop-race:interrupt-request"),
        type: "turn-item.updated",
        threadId: fixture.threadId,
        runId: fixture.runId,
        nodeId: fixture.rootNodeId,
        providerInstanceId,
        occurredAt: fixture.now,
        payload: {
          id: ids.derive.runSignalTurnItem({
            runId: fixture.runId,
            signal: "interrupt-request",
          }),
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: fixture.rootNodeId,
          providerThreadId: fixture.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Interrupt requested",
          startedAt: fixture.now,
          completedAt: fixture.now,
          updatedAt: fixture.now,
          type: "run_interrupt_request",
          message: "Stopped by user",
        },
      });
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerCapture = makeCaptureLayer(
        wrapCheckpointService({
          capturesSoFar: () => Effect.succeed(0),
          repositoryScopes: () => Effect.succeed([]),
          materializeBaselineCheckpoint: () =>
            Effect.die(new Error("the baseline is already ready")),
          capture: () =>
            Effect.succeed(
              makeCheckpoint(
                fixture.threadId,
                fixture.scopeId,
                fixture.rootNodeId,
                fixture.runId,
                1,
                fixture.now,
                "checkpoint:stop-race-1",
                fixture.baseline.id,
              ),
            ),
        }),
        (input) => Ref.set(committed, input.events).pipe(Effect.as({ committed: true } as never)),
      );

      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        }),
      ).pipe(Effect.provide(layerCapture));

      const events = yield* Ref.get(committed);
      const runUpdated = events.find((event) => event.type === "run.updated");
      assert.equal(
        runUpdated?.type === "run.updated" ? runUpdated.payload.status : undefined,
        "interrupted",
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn-item.updated" && event.payload.type === "run_interrupt_result",
        ),
      );
    }).pipe(Effect.provide(IdAllocator.layer)),
  );

  it.effect("attributes the baselines a late capture materializes to the stopped run", () =>
    Effect.gen(function* () {
      const fixture = yield* seedFixture({
        name: "late-2",
        status: "interrupted",
        ordinal: 2,
        withBaseline: false,
        scopeRunId: RunId.make("run:late-2-next"),
        scopeNodeId: NodeId.make("node:late-2-next-root"),
        scopeAt: DateTime.add(yield* DateTime.now, { seconds: 2 }),
      });
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerCapture = makeCaptureLayer(
        CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              NodeCrypto.layer,
              layerNoTrackedFolders,
              wrapCheckpointStore({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(true),
                captureCheckpoint: () => Effect.succeed(null),
                diffCheckpoints: () => Effect.succeed(""),
                listAuthoredPaths: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
        (input) => Ref.set(committed, input.events).pipe(Effect.as({ committed: true } as never)),
      );
      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        }),
      ).pipe(Effect.provide(layerCapture));

      const baselines = (yield* Ref.get(committed)).flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId === null ? [event] : [],
      );
      assert.deepEqual(
        baselines.map((event) => event.payload.ordinalWithinScope),
        [0, 1],
      );
      for (const baseline of baselines) {
        assert.equal(baseline.nodeId, fixture.rootNodeId);
        assert.equal(baseline.payload.nodeId, fixture.rootNodeId);
        assert.deepEqual(baseline.payload.capturedAt, fixture.now);
      }
    }),
  );

  it.effect("records the checkpoint and keeps a run cancelled during capture", () =>
    Effect.gen(function* () {
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const fixture = yield* seedFixture({
        name: "cancelled",
        status: "waiting",
        completedAt: null,
      });
      const cancelledAt = DateTime.add(fixture.now, { seconds: 1 });
      const applyCancelled = Effect.gen(function* () {
        yield* fixture.store.apply({
          id: EventId.make("event:cancelled:run-cancelled"),
          type: "run.updated",
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: fixture.rootNodeId,
          providerInstanceId,
          occurredAt: cancelledAt,
          payload: { ...fixture.run, status: "cancelled", completedAt: cancelledAt },
        });
        yield* fixture.store.apply({
          id: EventId.make("event:cancelled:node-cancelled"),
          type: "node.updated",
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: fixture.rootNodeId,
          providerInstanceId,
          occurredAt: cancelledAt,
          payload: makeNode(
            fixture.threadId,
            fixture.runId,
            fixture.rootNodeId,
            fixture.providerThreadId,
            fixture.scopeId,
            fixture.now,
            "cancelled",
            cancelledAt,
          ),
        });
      }).pipe((effect) => threadCommands.withLock(fixture.threadId, effect));
      const captured = makeCheckpoint(
        fixture.threadId,
        fixture.scopeId,
        fixture.rootNodeId,
        fixture.runId,
        1,
        cancelledAt,
        "checkpoint:cancelled-1",
        fixture.baseline.id,
      );
      const commits = yield* Ref.make(0);
      const layerCapture = makeCaptureLayer(
        wrapCheckpointService({
          capturesSoFar: () => Effect.succeed(0),
          repositoryScopes: () => Effect.succeed([]),
          materializeBaselineCheckpoint: () =>
            Effect.die(
              new Error("baseline materialization must be skipped when ordinal 0 is ready"),
            ),
          capture: () => applyCancelled.pipe(Effect.as(captured), Effect.orDie),
        }),
        (input) =>
          Effect.forEach(input.events, (event) => fixture.store.apply(event)).pipe(
            Effect.andThen(Ref.update(commits, (count) => count + 1)),
            Effect.as({ committed: true } as never),
            Effect.orDie,
          ),
      );

      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        Effect.gen(function* () {
          yield* service.execute({
            threadId: fixture.threadId,
            runId: fixture.runId,
            scopeId: fixture.scopeId,
          });
          yield* service.execute({
            threadId: fixture.threadId,
            runId: fixture.runId,
            scopeId: fixture.scopeId,
          });
        }),
      ).pipe(Effect.provide(layerCapture));

      assert.equal(yield* Ref.get(commits), 1);
      const projected = yield* fixture.store.getCheckpointCaptureContext(fixture.threadId, {
        runId: fixture.runId,
        scopeId: fixture.scopeId,
      });
      assert.equal(projected.run?.status, "cancelled");
      assert.equal(projected.run?.checkpointId, captured.id);
      assert.equal(projected.rootNode?.status, "cancelled");
      assert.deepEqual([...projected.preservedCheckpointOrdinals].toSorted(), [0, 1]);

      // A rewind leaves the checkpoint stale; a failed capture keeps the run link.
      for (const [status, expected] of [
        ["stale", [0]],
        ["error", [0, 1]],
      ] as const) {
        yield* fixture.store.apply({
          id: EventId.make(`event:cancelled:captured-${status}`),
          type: "checkpoint.captured",
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: fixture.rootNodeId,
          providerInstanceId,
          occurredAt: cancelledAt,
          payload: { ...captured, status },
        });
        const next = yield* fixture.store.getCheckpointCaptureContext(fixture.threadId, {
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        });
        assert.deepEqual([...next.preservedCheckpointOrdinals].toSorted(), [...expected]);
      }
    }),
  );

  it.effect("completes a side chat run with a missing checkpoint and never touches git", () =>
    Effect.gen(function* () {
      const fixture = yield* seedFixture({
        name: "side-chat",
        status: "waiting",
        completedAt: null,
        withBaseline: false,
        sideChatParent: ThreadId.make("thread:parent"),
      });
      const gitUnavailable = () =>
        Effect.die(new Error("side chats must not snapshot the shared worktree"));
      const layerCapture = makeCaptureLayer(
        CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              NodeCrypto.layer,
              layerNoTrackedFolders,
              wrapCheckpointStore({
                isGitRepository: gitUnavailable,
                captureCheckpoint: gitUnavailable,
                hasCheckpointRef: gitUnavailable,
              }),
            ),
          ),
        ),
        (input) =>
          Effect.forEach(input.events, (event) => fixture.store.apply(event)).pipe(
            Effect.as({ committed: true } as never),
            Effect.orDie,
          ),
      );
      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        }),
      ).pipe(Effect.provide(layerCapture));

      const { checkpoints, runs } = yield* fixture.store.getThreadRecords(fixture.threadId, [
        "runs",
        "checkpoints",
      ]);
      assert.equal(runs[0]?.status, "completed");
      assert.equal(
        checkpoints.find((candidate) => candidate.id === runs[0]?.checkpointId)?.status,
        "missing",
      );
    }),
  );

  const withTrackedRepositories = <A, E, R>(
    name: string,
    use: (context: {
      readonly root: string;
      readonly folders: Ref.Ref<ReadonlyArray<WorkspaceFolders.ThreadFolder>>;
      readonly git: (cwd: string, ...args: ReadonlyArray<string>) => Effect.Effect<string>;
      readonly initRepository: (cwd: string) => Effect.Effect<void>;
      readonly write: (file: string, contents: string) => Effect.Effect<void>;
      readonly turn: (
        ordinal: number,
        edits: Effect.Effect<void>,
      ) => Effect.Effect<
        ReadonlyArray<{
          readonly type: string;
          readonly label: string;
          readonly ordinal?: number;
          readonly run?: boolean;
          readonly status?: string;
          readonly files?: ReadonlyArray<string>;
        }>
      >;
      readonly capture: (ordinal: number) => Effect.Effect<void>;
      readonly commits: Ref.Ref<number>;
      readonly threadId: ThreadId;
      readonly ids: IdAllocator.IdAllocatorV2["Service"];
      readonly diffs: CheckpointDiffQuery.CheckpointDiffQuery["Service"];
      readonly takeGitCommands: Effect.Effect<ReadonlyArray<ReadonlyArray<string>>>;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const repositoryThreadId = ThreadId.make(`thread:${name}`);
      const repositoryRootScopeId = CheckpointScopeId.make(`scope:${name}:root`);
      const repositoryProviderThreadId = ProviderThreadId.make(`provider-thread:${name}`);
      const folders = yield* Ref.make<ReadonlyArray<WorkspaceFolders.ThreadFolder>>([]);
      const commits = yield* Ref.make(0);
      const labels = new Map<string, string>([[repositoryRootScopeId, "root"]]);
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      let gitCommands: Array<ReadonlyArray<string>> = [];
      const layerVcsProcess = Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.VcsProcess, (inner) =>
          VcsProcess.VcsProcess.of({
            run: (input) =>
              Effect.suspend(() => {
                gitCommands.push(input.args);
                return inner.run(input);
              }),
          }),
        ),
      ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(layerNode));
      const layerCheckpointStore = CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcess))),
        Layer.provide(layerNode),
      );
      const layerCheckpointService = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNode,
            layerCheckpointStore,
            wrapWorkspaceFolders({
              forThread: () =>
                Ref.get(folders).pipe(
                  Effect.map((current) => ({ folders: current, extraRoots: [] })),
                ),
              submodules: () => Effect.succeed([]),
            }),
          ),
        ),
      );
      const layer = Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        layerVcsProcess,
        layerCheckpointService,
        makeCaptureLayer(layerCheckpointService, (input) =>
          Effect.forEach(input.events, (event) => projectionStore.apply(event)).pipe(
            Effect.andThen(Ref.set(committed, input.events)),
            Effect.andThen(Ref.update(commits, (count) => count + 1)),
            Effect.as({ committed: true } as never),
            Effect.orDie,
          ),
        ),
        CheckpointDiffQuery.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNode,
              layerCheckpointStore,
              Layer.effect(
                ThreadManagement.ThreadManagementService,
                Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
                  ThreadManagement.ThreadManagementService.of({
                    ...threads,
                    getCheckpointContext: (id) =>
                      projectionStore.getCheckpointContext(id).pipe(Effect.orDie),
                  }),
                ),
              ).pipe(Layer.provide(layerBaseThreads)),
            ),
          ),
        ),
      ).pipe(
        Layer.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "che-capture-test-" }),
        ),
        Layer.provide(layerNode),
      );

      return yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: `${name}-` });
        const git = (cwd: string, ...args: ReadonlyArray<string>) =>
          vcsProcess.run({ operation: "test.git", command: "git", cwd, args }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.orDie,
          );
        const write = (file: string, contents: string) =>
          fileSystem
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
        const initRepository = (cwd: string) =>
          Effect.gen(function* () {
            yield* write(path.join(cwd, "README.md"), "# start\n");
            yield* git(cwd, "init");
            yield* git(cwd, "config", "user.email", "test@test.com");
            yield* git(cwd, "config", "user.name", "Test");
            yield* git(cwd, "add", ".");
            yield* git(cwd, "commit", "-m", "initial commit");
          });
        const rootScope = {
          ...makeScope(
            repositoryThreadId,
            RunId.make(`run:${name}:1`),
            NodeId.make(`node:${name}:1`),
            repositoryRootScopeId,
            repositoryProviderThreadId,
            now,
          ),
          cwd: root,
        };
        yield* Effect.forEach(
          [
            makeThreadEvent(repositoryThreadId, now),
            {
              id: EventId.make(`event:${name}:provider-thread`),
              type: "provider-thread.updated" as const,
              threadId: repositoryThreadId,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: makeProviderThread(
                repositoryThreadId,
                repositoryProviderThreadId,
                null,
                now,
              ),
            },
            {
              id: EventId.make(`event:${name}:scope`),
              type: "checkpoint-scope.created" as const,
              threadId: repositoryThreadId,
              providerInstanceId,
              occurredAt: now,
              payload: rootScope,
            },
          ],
          (seed) => projectionStore.apply(seed),
        );
        const captureRun = (ordinal: number) =>
          capture
            .execute({
              threadId: repositoryThreadId,
              runId: RunId.make(`run:${name}:${ordinal}`),
              scopeId: repositoryRootScopeId,
            })
            .pipe(Effect.orDie);
        const turn = (ordinal: number, edits: Effect.Effect<void>) =>
          Effect.gen(function* () {
            const turnRunId = RunId.make(`run:${name}:${ordinal}`);
            const turnNodeId = NodeId.make(`node:${name}:${ordinal}`);
            yield* projectionStore.apply({
              id: EventId.make(`event:${name}:run:${ordinal}`),
              type: "run.updated",
              threadId: repositoryThreadId,
              runId: turnRunId,
              providerInstanceId,
              occurredAt: now,
              payload: makeRun(
                repositoryThreadId,
                turnRunId,
                turnNodeId,
                repositoryProviderThreadId,
                now,
                { ordinal, status: "waiting", completedAt: null },
              ),
            });
            yield* projectionStore.apply({
              id: EventId.make(`event:${name}:node:${ordinal}`),
              type: "node.updated",
              threadId: repositoryThreadId,
              runId: turnRunId,
              providerInstanceId,
              occurredAt: now,
              payload: makeNode(
                repositoryThreadId,
                turnRunId,
                turnNodeId,
                repositoryProviderThreadId,
                repositoryRootScopeId,
                now,
                "waiting",
                null,
              ),
            });
            yield* checkpoints.captureBaseline({
              scope: rootScope,
              ordinalWithinScope: ordinal - 1,
              thread: { projectId, worktreePath: null },
            });
            yield* edits;
            yield* captureRun(ordinal);
            return (yield* Ref.get(committed)).flatMap((recorded) => {
              if (recorded.type === "checkpoint-scope.created") {
                labels.set(recorded.payload.id, recorded.payload.label ?? "unlabelled");
                return [{ type: "scope", label: recorded.payload.label ?? "unlabelled" }];
              }
              if (recorded.type !== "checkpoint.captured") return [];
              return [
                {
                  type: "checkpoint",
                  label: labels.get(recorded.payload.scopeId) ?? "unknown",
                  ordinal: recorded.payload.ordinalWithinScope,
                  run: recorded.payload.runId !== null,
                  status: recorded.payload.status,
                  files: recorded.payload.files.map((file) => file.path),
                },
              ];
            });
          }).pipe(Effect.orDie);
        return yield* use({
          root,
          folders,
          git,
          initRepository,
          write,
          turn,
          capture: captureRun,
          commits,
          threadId: repositoryThreadId,
          ids: yield* IdAllocator.IdAllocatorV2,
          diffs: yield* CheckpointDiffQuery.CheckpointDiffQuery,
          takeGitCommands: Effect.sync(() => {
            const taken = gitCommands;
            gitCommands = [];
            return taken;
          }),
        });
      }).pipe(Effect.provide(layer), Effect.scoped);
    });

  it.effect("captures a turn without re-reading the previous checkpoint", () =>
    withTrackedRepositories("capture-git-commands", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        yield* thread.initRepository(root);
        yield* thread.turn(1, thread.write(`${root}/README.md`, "# one\n"));
        const capture = (ordinal: number, edits: Effect.Effect<void>) =>
          Effect.gen(function* () {
            const recorded = yield* thread.turn(
              ordinal,
              edits.pipe(Effect.andThen(thread.takeGitCommands)),
            );
            return {
              files: recorded.flatMap((entry) => entry.files ?? []),
              commands: (yield* thread.takeGitCommands).map(gitSubcommand),
            };
          });

        const modified = yield* capture(2, thread.write(`${root}/README.md`, "# two\n"));
        assert.deepEqual(modified.files, ["README.md"]);
        assert.notInclude(modified.commands, "read-tree");
        assert.notInclude(modified.commands, "ls-files");

        const unchanged = yield* capture(3, Effect.void);
        assert.deepEqual(unchanged.files, []);
        assert.notInclude(unchanged.commands, "diff");
        assert.notInclude(unchanged.commands, "read-tree");

        const committed = yield* capture(
          4,
          thread
            .write(`${root}/README.md`, "# four\n")
            .pipe(Effect.andThen(thread.git(root, "commit", "-am", "four")), Effect.asVoid),
        );
        assert.deepEqual(committed.files, ["README.md"]);
        assert.notInclude(committed.commands, "read-tree");
      }),
    ),
  );

  it.effect("checkpoints the repositories a folder that is not a repository holds", () =>
    withTrackedRepositories("capture-wrapper", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const repository = (name: string) => ({
          name,
          path: `${root}/${name}`,
          isGitRepository: true,
        });
        yield* Effect.forEach(["api", "web", "docs"], (name) =>
          thread.initRepository(`${root}/${name}`),
        );
        yield* thread.write(`${root}/notes/todo.md`, "plain folder\n");
        yield* Ref.set(thread.folders, [
          repository("api"),
          repository("web"),
          { name: "notes", path: `${root}/notes`, isGitRepository: false },
        ]);
        const ready = (label: string, ordinal: number, files?: ReadonlyArray<string>) => ({
          type: "checkpoint",
          label,
          ordinal,
          run: files !== undefined,
          status: "ready",
          files: files ?? [],
        });
        const missingRoot = (ordinal: number, run: boolean) => ({
          ...ready("root", ordinal, run ? [] : undefined),
          status: "missing",
        });

        assert.deepEqual(
          yield* thread.turn(1, thread.write(`${root}/api/README.md`, "# first\n")),
          [
            { type: "scope", label: "api" },
            ready("api", 0),
            ready("api", 1, ["README.md"]),
            missingRoot(0, false),
            missingRoot(1, true),
          ],
        );
        yield* thread.capture(1);
        assert.strictEqual(yield* Ref.get(thread.commits), 1);

        yield* Ref.update(thread.folders, (current) => [...current, repository("docs")]);
        assert.deepEqual(
          yield* thread.turn(
            2,
            Effect.gen(function* () {
              yield* thread.write(`${root}/api/src/main.ts`, "export {};\n");
              yield* thread.git(`${root}/api`, "add", ".");
              yield* thread.git(`${root}/api`, "commit", "-m", "the turn's own commit");
              yield* thread.write(`${root}/docs/README.md`, "# docs\n");
            }),
          ),
          [
            ready("api", 2, ["src/main.ts"]),
            { type: "scope", label: "docs" },
            ready("docs", 1),
            ready("docs", 2, ["README.md"]),
            missingRoot(0, false),
            missingRoot(2, true),
          ],
        );
        const context = yield* ProjectionStore.ProjectionStoreV2.use((store) =>
          store.getCheckpointContext(thread.threadId),
        );
        assert.sameMembers(
          context.checkpointScopes.flatMap((scope) =>
            typeof scope.repositoryPath === "string" ? [scope.id] : [],
          ),
          yield* Effect.forEach(["api", "docs"], (name) =>
            thread.ids.allocate.checkpointScope({
              threadId: thread.threadId,
              name: `repository:${root}/${name}`,
            }),
          ),
        );

        const lastTurn = yield* thread.diffs.getTurnDiff({
          threadId: thread.threadId,
          fromTurnCount: 1,
          toTurnCount: 2,
        });
        assert.strictEqual(lastTurn.diff, "");
        assert.deepEqual(
          lastTurn.repositories?.map(({ diff: _diff, ...repo }) => repo),
          ["api", "docs"].map((name) => ({
            name,
            repositoryPath: `${root}/${name}`,
            relativePath: name,
          })),
        );
        assert.include(lastTurn.repositories?.[0]?.diff, "b/src/main.ts");
        assert.notInclude(lastTurn.repositories?.[0]?.diff, "README.md");

        const wholeThread = yield* thread.diffs.getFullThreadDiff({
          threadId: thread.threadId,
          toTurnCount: 2,
        });
        assert.deepEqual(
          wholeThread.repositories?.map((repo) => repo.name),
          ["api", "docs"],
        );
        assert.include(wholeThread.repositories?.[0]?.diff, "b/README.md");
        assert.include(wholeThread.repositories?.[0]?.diff, "b/src/main.ts");
      }),
    ),
  );

  it.effect("keeps a clone inside a Git project folder out of that folder's checkpoint", () =>
    withTrackedRepositories("capture-nested", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const clone = `${root}/vendor/lib`;
        yield* thread.initRepository(root);
        yield* thread.initRepository(clone);
        yield* Ref.set(thread.folders, [{ name: "lib", path: clone, isGitRepository: true }]);
        const recorded = yield* thread.turn(
          1,
          Effect.all([
            thread.write(`${root}/README.md`, "# project\n"),
            thread.write(`${clone}/README.md`, "# clone\n"),
          ]),
        );
        assert.deepEqual(
          recorded.flatMap((entry) =>
            entry.run === true ? [{ label: entry.label, files: entry.files }] : [],
          ),
          [
            { label: "lib", files: ["README.md"] },
            { label: "root", files: ["README.md"] },
          ],
        );
        const turnDiff = yield* thread.diffs.getTurnDiff({
          threadId: thread.threadId,
          fromTurnCount: 0,
          toTurnCount: 1,
        });
        assert.notInclude(turnDiff.diff, "vendor/lib");
        assert.deepEqual(
          turnDiff.repositories?.map((repo) => repo.relativePath),
          ["vendor/lib"],
        );
      }),
    ),
  );

  // regression: #54037 a failed first turn kept no checkpoint, so it lost Edit from here.
  it.effect("records the checkpoint and thread baseline for a failed run, keeping it failed", () =>
    Effect.gen(function* () {
      const fixture = yield* seedFixture({
        name: "failed",
        status: "failed",
        withBaseline: false,
      });
      const checkpoint = (ordinalWithinScope: number) =>
        makeCheckpoint(
          fixture.threadId,
          fixture.scopeId,
          fixture.rootNodeId,
          ordinalWithinScope === 0 ? null : fixture.runId,
          ordinalWithinScope,
          fixture.now,
          `checkpoint:failed-${ordinalWithinScope}`,
        );
      const layerCapture = makeCaptureLayer(
        wrapCheckpointService({
          capturesSoFar: () => Effect.succeed(0),
          repositoryScopes: () => Effect.succeed([]),
          materializeBaselineCheckpoint: (input) =>
            Effect.succeed(checkpoint(input.ordinalWithinScope)),
          capture: () => Effect.succeed(checkpoint(1)),
        }),
        (input) =>
          Effect.forEach(input.events, (event) => fixture.store.apply(event)).pipe(
            Effect.as({ committed: true } as never),
            Effect.orDie,
          ),
      );
      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({
          threadId: fixture.threadId,
          runId: fixture.runId,
          scopeId: fixture.scopeId,
        }),
      ).pipe(Effect.provide(layerCapture));

      const projected = yield* fixture.store.getCheckpointCaptureContext(fixture.threadId, {
        runId: fixture.runId,
        scopeId: fixture.scopeId,
      });
      assert.equal(projected.run?.status, "failed");
      assert.equal(projected.run?.checkpointId, checkpoint(1).id);
      assert.deepEqual([...projected.preservedCheckpointOrdinals].toSorted(), [0, 1]);
    }),
  );
});

import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const layerPlatformTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "che-orch-v2-del-" });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const layerVcs = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);
const layerServerSettingsTest = ServerSettings.layerTest();
const layerSourceControlTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
  ),
  Layer.provide(layerVcs),
  Layer.provide(layerServerConfig),
  Layer.provide(layerServerSettingsTest),
  Layer.provide(
    TestSourceControlHost.layer({
      process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
    }),
  ),
);
const orchestrationAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die(new Error("sessions are not used by delegated completion tests")),
};
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
  Layer.provide(layerSourceControlTest),
  Layer.provideMerge(layerServerConfig),
  Layer.provide(layerServerSettingsTest),
  Layer.provide(
    Layer.merge(
      ModelManifest.layerTest,
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) =>
          Effect.succeed(id === providerInstance.instanceId ? providerInstance : undefined),
        listInstances: Effect.succeed([providerInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
  ),
  Layer.provideMerge(layerPlatformTest),
);
const layerContinuationWorkerTest = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
  Layer.provideMerge(layerTest),
);

const reconcileCmd = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);
const parentPtId = (t: ThreadId) => ProviderThreadId.make(`pt:${String(t).replace("thread:", "")}`);
const deliveryMsgId = (t: ThreadId) => MessageId.make(`msg:del:${t}`);
const writeEvents = (
  events: Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"],
  commandId?: CommandId,
) =>
  EventSink.EventSinkV2.use((sink) =>
    sink.write({ ...(commandId === undefined ? {} : { commandId }), events }),
  );
let evSeq = 0;
const runEv = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  now: DateTime.Utc,
  extra?: Partial<OrchestrationV2Run>,
) => ({
  id: EventId.make(`ev:${runId}:${status}:${++evSeq}`),
  type: "run.updated" as const,
  threadId,
  runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: now,
  payload: {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`m:${runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    requestedAt: now,
    startedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...extra,
    status,
    completedAt:
      status === "running" || status === "queued" || status === "waiting"
        ? null
        : (extra?.completedAt ?? now),
  },
});
const msgEv = (
  eventId: string,
  messageId: MessageId,
  threadId: ThreadId,
  runId: RunId | null,
  role: "user" | "assistant",
  text: string,
  now: DateTime.Utc,
  extra?: {
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
    readonly delegatedCompletion?: {
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly taskIds: ReadonlyArray<NodeId>;
    };
  },
) => ({
  id: EventId.make(eventId),
  type: "message.updated" as const,
  threadId,
  ...(runId === null ? {} : { runId }),
  occurredAt: now,
  payload: {
    id: messageId,
    threadId,
    runId,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: extra?.createdBy ?? "agent",
    creationSource: extra?.creationSource ?? "server",
    createdAt: now,
    updatedAt: now,
    ...(extra?.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: extra.delegatedCompletion }),
  },
});
const subItemEv = (
  threadId: ThreadId,
  runId: RunId,
  taskId: NodeId,
  childThreadId: ThreadId | null,
  status: "running" | "completed",
  now: DateTime.Utc,
) => ({
  id: EventId.make(`ti:${taskId}:${status}`),
  type: "turn-item.updated" as const,
  threadId,
  runId,
  nodeId: taskId,
  driver,
  occurredAt: now,
  payload: {
    id: TurnItemId.make(`ti:${taskId}`),
    threadId,
    runId,
    nodeId: taskId,
    providerThreadId: parentPtId(threadId),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: "Review",
    startedAt: now,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
    type: "subagent" as const,
    subagentId: taskId,
    origin: "app_owned" as const,
    driver,
    providerInstanceId: modelSelection.instanceId,
    childThreadId,
    prompt: "Review.",
    result: status === "running" ? null : "child finished",
  },
});
const waitForSub = (
  taskId: NodeId,
  afterSequence: number,
  pred: (t: {
    readonly status: string;
    readonly completionDelivery?: { readonly state: string } | undefined;
  }) => boolean,
) =>
  EventSink.EventSinkV2.use((sink) =>
    sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (s) =>
          s.event.type === "subagent.updated" &&
          s.event.payload.id === taskId &&
          pred(s.event.payload),
      ),
      Stream.take(1),
      Stream.runDrain,
    ),
  );
const takeWakeFor = (threadId: ThreadId, exclude?: MessageId) =>
  Effect.gen(function* () {
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    while (true) {
      const wake = yield* requests.take;
      if (
        wake.threadId === threadId &&
        (exclude === undefined || wake.delegatedCompletion?.messageId !== exclude)
      )
        return wake;
    }
  });
const dispatchWake = (
  commandId: string,
  threadId: ThreadId,
  messageId: MessageId,
  parentRunId: RunId,
  generation: number,
  taskIds: ReadonlyArray<NodeId>,
  text = "Delegated task completed",
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(commandId),
      threadId,
      messageId,
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: { parentRunId, generation, taskIds },
    }),
  );
const dispatchMsg = (
  commandId: string,
  threadId: ThreadId,
  messageId: MessageId,
  text: string,
  extra?: Record<string, unknown>,
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(commandId),
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...extra,
    }),
  );
const ackTask = (
  commandId: string,
  parentThreadId: ThreadId,
  taskId: NodeId,
  observedByRunId: RunId | null,
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(commandId),
      parentThreadId,
      taskId,
      observedByRunId,
    }),
  );
const subEv = (
  eventId: string,
  threadId: ThreadId,
  runId: RunId,
  id: NodeId,
  parentNodeId: NodeId,
  now: DateTime.Utc,
  extra?: {
    readonly origin?: "app_owned" | "provider_native";
    readonly childThreadId?: ThreadId | null;
    readonly completionWake?: "always" | "settled_only";
    readonly completionDelivery?: {
      readonly state: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
      readonly observedByRunId: RunId | null;
    };
    readonly status?: "running" | "completed";
    readonly prompt?: string;
    readonly result?: string | null;
  },
) => {
  const status = extra?.status ?? "completed";
  return {
    id: EventId.make(eventId),
    type: "subagent.updated" as const,
    threadId,
    runId,
    nodeId: id,
    driver,
    providerInstanceId: modelSelection.instanceId,
    occurredAt: now,
    payload: {
      id,
      threadId,
      runId,
      parentNodeId,
      origin: extra?.origin ?? "app_owned",
      createdBy: "agent" as const,
      driver,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: extra?.childThreadId ?? null,
      nativeTaskRef: null,
      prompt: extra?.prompt ?? "Inspect.",
      title: null,
      model: null,
      ...(extra?.completionWake === undefined ? {} : { completionWake: extra.completionWake }),
      ...(extra?.completionDelivery === undefined
        ? {}
        : { completionDelivery: extra.completionDelivery }),
      status,
      result:
        extra?.result !== undefined ? extra.result : status === "running" ? null : "child finished",
      startedAt: now,
      completedAt: status === "running" ? null : now,
      updatedAt: now,
    },
  };
};
const ptEv = (
  eventId: string,
  id: ProviderThreadId,
  threadId: ThreadId,
  ownerNodeId: NodeId | null,
  status: "active" | "idle",
  now: DateTime.Utc,
  pendingBackgroundTasks?: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "command" | "monitor";
    readonly awaited?: true;
  }>,
) => ({
  id: EventId.make(eventId),
  type: "provider-thread.updated" as const,
  threadId,
  driver,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: now,
  payload: {
    id,
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId,
    nativeThreadRef:
      ownerNodeId === null
        ? null
        : { driver, nativeId: `n:${threadId}`, strength: "strong" as const },
    nativeConversationHeadRef: null,
    status,
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...(pendingBackgroundTasks === undefined ? {} : { pendingBackgroundTasks }),
  },
});
const makeSqlTracer = (onQuery: (query: string, inSpan?: boolean) => void, spanName?: string) =>
  Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        const q = span.attributes.get("db.query.text");
        if (typeof q !== "string") return;
        if (spanName === undefined) return onQuery(q, true);
        let p = Option.getOrUndefined(span.parent);
        while (p?._tag === "Span" && p.name !== spanName) p = Option.getOrUndefined(p.parent);
        if (p !== undefined) onQuery(q, true);
      };
      return span;
    },
  });
const getSub = (threadId: ThreadId, taskId: NodeId) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o
      .getThreadProjection(threadId)
      .pipe(Effect.map((p) => p.subagents.find((t) => t.id === taskId))),
  );

const seedParent = (opts: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const workspaceRoot = path.join(
      baseDir,
      "workspaces",
      String(opts.projectId).replaceAll(/[^a-zA-Z0-9_-]/g, "-"),
    );
    yield* (yield* FileSystem.FileSystem).makeDirectory(workspaceRoot, { recursive: true });
    yield* (yield* ProjectService.ProjectService).create({
      commandId: CommandId.make(`p:${opts.threadId}`),
      projectId: opts.projectId,
      title: "Del",
      workspaceRoot,
    });
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`c:${opts.threadId}`),
      threadId: opts.threadId,
      projectId: opts.projectId,
      title: "Del",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    const ptId = parentPtId(opts.threadId);
    yield* writeEvents(
      [
        ptEv(`pt:${opts.threadId}`, ptId, opts.threadId, opts.rootNodeId, "active", opts.now),
        {
          ...runEv(opts.threadId, opts.runId, 1, opts.parentRunStatus ?? "running", opts.now, {
            providerThreadId: ptId,
            userMessageId: MessageId.make(`m:seed:${opts.threadId}`),
            rootNodeId: opts.rootNodeId,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                opts.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: deliveryMsgId(opts.threadId),
                      taskIds: opts.deliveryTaskIds,
                    },
            },
          }),
          nodeId: opts.rootNodeId,
        },
        ...[
          { id: opts.taskId, deliveryState: opts.deliveryState },
          ...(opts.siblingTasks ?? []),
        ].map((t) =>
          subEv(
            `task:${opts.threadId}:${t.id}`,
            opts.threadId,
            opts.runId,
            t.id,
            opts.rootNodeId,
            opts.now,
            {
              completionWake: opts.completionWake ?? "settled_only",
              completionDelivery: {
                state: t.deliveryState,
                observedByRunId: t.deliveryState === "acknowledged" ? opts.runId : null,
              },
            },
          ),
        ),
      ],
      CommandId.make(`seed:${opts.threadId}`),
    );
  });

const seedChild = (opts: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake?: "always" | "settled_only";
  readonly continuationPending?: boolean;
  readonly runStatus?: "running" | "cancelled" | "completed" | "interrupted";
  readonly turnItem?: boolean;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const [taskId, childThreadId, childRunId] = [
      NodeId.make(`n:${opts.name}`),
      ThreadId.make(`t:${opts.name}`),
      RunId.make(`r:${opts.name}:1`),
    ];
    yield* writeEvents(
      [
        {
          id: EventId.make(`th:${opts.name}`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: opts.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: opts.projectId,
            title: opts.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: opts.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: opts.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: opts.now,
            updatedAt: opts.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        subEv(
          `tk:${opts.name}`,
          opts.parentThreadId,
          opts.parentRunId,
          taskId,
          opts.rootNodeId,
          opts.now,
          {
            childThreadId,
            completionWake: opts.completionWake ?? "always",
            prompt: `Run ${opts.name}.`,
            status: "running",
          },
        ),
        ...(opts.turnItem
          ? [
              subItemEv(
                opts.parentThreadId,
                opts.parentRunId,
                taskId,
                childThreadId,
                "running",
                opts.now,
              ),
            ]
          : []),
      ],
      CommandId.make(`sc:${opts.name}`),
    );
    const childRun = runEv(childThreadId, childRunId, 1, opts.runStatus ?? "cancelled", opts.now);
    yield* sink.writeWithEffects({
      commandId: reconcileCmd(opts.name),
      events: [childRun],
      effects: opts.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCmd(opts.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId, run: childRun.payload };
  });

const seedPair = (name: string, now: DateTime.Utc) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const [parentThreadId, projectId, parentRunId, rootNodeId] = [
      ThreadId.make(`t:${name}-p`),
      ProjectId.make(`p:${name}`),
      RunId.make(`r:${name}-p`),
      NodeId.make(`n:${name}-p`),
    ];
    yield* seedParent({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`n:${name}-s`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `${name}-c`,
      runStatus: "completed",
      now,
    });
    return { orchestrator, parentThreadId, projectId, parentRunId, rootNodeId, child };
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect.each([
    { name: "reserved", reserved: true, held: ["subagent"], parentRunStatus: "completed" as const },
    { name: "unreserved", reserved: false, held: [], parentRunStatus: "completed" as const },
    { name: "rolled back", reserved: true, held: [], parentRunStatus: "rolled_back" as const },
  ])(
    "holds an idle parent on a pending finished task only while $name",
    ({ name, reserved, held, parentRunStatus }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const [threadId, runId, deliveredId, taskId] = [
          ThreadId.make(`t:wh-${name}`),
          RunId.make(`r:wh-${name}`),
          NodeId.make(`n:wh-d-${name}`),
          NodeId.make(`n:wh-p-${name}`),
        ];
        yield* seedParent({
          threadId,
          projectId: ProjectId.make(`p:wh-${name}`),
          runId,
          rootNodeId: NodeId.make(`n:wh-r-${name}`),
          taskId,
          deliveryState: "pending",
          ...(reserved ? { deliveryTaskIds: [deliveredId] } : {}),
          siblingTasks: [{ id: deliveredId, deliveryState: "delivered" }],
          parentRunStatus,
          completionWake: "always",
          now,
        });
        yield* writeEvents([
          subItemEv(threadId, runId, taskId, null, "completed", now),
          ...(parentRunStatus === "rolled_back"
            ? [runEv(threadId, RunId.make(`${runId}-2`), 2, "completed", now)]
            : []),
        ]);
        const shell = yield* (yield* Orchestrator.OrchestratorV2).getThreadShell(threadId);
        assert.deepEqual(
          [shell?.status, shell?.pendingBackgroundTasks?.map((t) => t.kind)],
          ["completed", held],
        );
      }),
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts without reviving them on late results",
    () =>
      Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const [threadId, originRunId, incomingId] = [
          ThreadId.make("sw-p"),
          RunId.make("sw-o"),
          NodeId.make("sw-i"),
        ];
        yield* seedParent({
          threadId,
          projectId: ProjectId.make("sw-proj"),
          runId: originRunId,
          rootNodeId: NodeId.make("sw-r"),
          taskId: incomingId,
          deliveryState: "claimed",
          deliveryTaskIds: [incomingId],
          completionWake: "always",
          now,
        });
        const origin = (yield* o.getThreadProjection(threadId)).runs[0]!;
        yield* writeEvents([runEv(threadId, originRunId, 1, "completed", now, origin)]);
        const delivery = origin.delegatedCompletion!.delivery!;
        yield* dispatchWake(
          "sw-start",
          threadId,
          delivery.messageId,
          originRunId,
          delivery.generation,
          delivery.taskIds,
        );
        yield* o.resumeQueuedRuns;
        const wake = (yield* o.getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === delivery.messageId,
        )!;
        yield* o.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("sw-del"),
          parentThreadId: threadId,
          parentRunId: wake.id,
          parentNodeId: wake.rootNodeId!,
          task: "Next round",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        const delegated = (yield* o.getThreadProjection(threadId)).subagents.find(
          (t) => t.runId === wake.id,
        )!;
        yield* o.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("sw-int"),
          threadId,
          runId: wake.id,
        });
        const stopped = yield* o.getThreadProjection(threadId);
        for (const rId of [originRunId, wake.id])
          assert.deepEqual(
            [
              stopped.runs.find((r) => r.id === rId)?.delegatedCompletion?.disposition,
              stopped.runs.find((r) => r.id === rId)?.delegatedCompletion?.delivery,
            ],
            ["stopped", null],
          );
        for (const tId of [incomingId, delegated.id])
          assert.equal(
            stopped.subagents.find((t) => t.id === tId)?.completionDelivery?.state,
            "disposed",
          );
        yield* dispatchMsg("sw-new", threadId, MessageId.make("sw-new"), "Unrelated", {
          createdBy: "user",
          creationSource: "web",
        });
        yield* o.resumeQueuedRuns;
        const newer = yield* o.getThreadProjection(threadId);
        const childRun = (yield* o.getThreadProjection(delegated.childThreadId!)).runs[0]!;
        const afterSeq = yield* sink.latestSequence();
        yield* writeEvents([
          runEv(
            delegated.childThreadId!,
            childRun.id,
            childRun.ordinal,
            "completed",
            now,
            childRun,
          ),
        ]);
        yield* waitForSub(delegated.id, afterSeq, (t) => t.status === "completed");
        const finished = yield* o.getThreadProjection(threadId);
        assert.equal(
          finished.subagents.find((t) => t.id === delegated.id)?.completionDelivery?.state,
          "disposed",
        );
        assert.deepEqual(finished.runs, newer.runs);
      }),
  );

  it.effect("acceptance batches pending siblings without acknowledging their results", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [threadId, runId, taskId] = [
        ThreadId.make("mb"),
        RunId.make("mb-p"),
        NodeId.make("mb-1"),
      ];
      const messageId = deliveryMsgId(threadId);
      yield* seedParent({
        threadId,
        runId,
        projectId: ProjectId.make("mb-proj"),
        rootNodeId: NodeId.make("mb-r"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const task = (yield* o.getThreadProjection(threadId)).subagents[0]!;
      const pendingIds = [NodeId.make("mb-2"), NodeId.make("mb-3")];
      yield* writeEvents([
        msgEv("mb-m", messageId, threadId, runId, "user", "Done", now, {
          delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
        }),
        ...pendingIds.map((id) => ({
          id: EventId.make(`ev:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            completionDelivery: { state: "pending" as const, observedByRunId: null },
          },
        })),
      ]);
      const reads: string[] = [];
      yield* o
        .dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make("acc-1"),
          threadId,
          messageId,
        })
        .pipe(
          Effect.withTracer(
            makeSqlTracer((q) => reads.push(q), "orchestrationV2.notificationAccepted"),
          ),
        );
      const projReads = reads.filter((q) => q.includes("FROM orchestration_v2_projection_"));
      assert.isNotEmpty(projReads);
      assert.isFalse(
        projReads.some((q) =>
          /FROM orchestration_v2_projection_(nodes|turn_items|run_attempts)\b/.test(q),
        ),
      );
      const cohort = (yield* o.getThreadProjection(threadId)).runs.find(
        (r) => r.id === runId,
      )?.delegatedCompletion;
      assert.deepEqual(
        [
          yield* getSub(threadId, taskId).pipe(Effect.map((t) => t?.completionDelivery?.state)),
          cohort?.delivery?.taskIds,
          cohort?.delivery?.generation,
        ],
        ["delivered", pendingIds, 2],
      );
      yield* o.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("acc-2"),
        threadId,
        messageId,
      });
      assert.deepEqual(
        (yield* o.getThreadProjection(threadId)).runs.find((r) => r.id === runId)
          ?.delegatedCompletion,
        cohort,
      );
    }),
  );

  it.effect("uses task_status for combined results beyond the inline budget", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [threadId, runId, firstId, secondId] = [
        ThreadId.make("t:ib"),
        RunId.make("r:ib"),
        NodeId.make("n:ib-1"),
        NodeId.make("n:ib-2"),
      ];
      const messageId = deliveryMsgId(threadId);
      const [first, second] = ["a".repeat(10_000), "b".repeat(10_000)];
      yield* seedParent({
        threadId,
        projectId: ProjectId.make("p:ib"),
        runId,
        rootNodeId: NodeId.make("n:ib-r"),
        taskId: firstId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstId, secondId],
        now,
      });
      const task = (yield* o.getThreadProjection(threadId)).subagents[0]!;
      yield* writeEvents([
        {
          id: EventId.make("ib:1"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: firstId,
          occurredAt: now,
          payload: {
            ...task,
            id: firstId,
            result: first,
            status: "failed",
            title: "Inspect",
            childThreadId: ThreadId.make("t:ib-c1"),
          },
        },
        {
          id: EventId.make("ib:2"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: secondId,
          occurredAt: now,
          payload: {
            ...task,
            id: secondId,
            result: second,
            status: "cancelled",
            title: "Inspect",
            childThreadId: ThreadId.make("t:ib-c2"),
          },
        },
      ]);
      yield* dispatchWake("ib", threadId, messageId, runId, 1, [firstId, secondId]);
      const text = (yield* o.getThreadProjection(threadId)).messages.find(
        (c) => c.id === messageId,
      )!.text;
      assert.deepEqual([text.includes(first), text.includes(second)], [true, false]);
      assert.include(text, `Use task_status with taskId ${secondId}`);
    }),
  );

  it.effect("acknowledging a queued wake's results rewrites it, then cancels it", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [threadId, runId, firstId, siblingId] = [
        ThreadId.make("qwa-p"),
        RunId.make("qwa-o"),
        NodeId.make("qwa-1"),
        NodeId.make("qwa-2"),
      ];
      yield* seedParent({
        threadId,
        projectId: ProjectId.make("qwa-proj"),
        runId,
        rootNodeId: NodeId.make("qwa-r"),
        taskId: firstId,
        deliveryState: "claimed",
        deliveryTaskIds: [firstId, siblingId],
        siblingTasks: [{ id: siblingId, deliveryState: "claimed" }],
        completionWake: "always",
        now,
      });
      const delivery = (yield* o.getThreadProjection(threadId)).runs[0]!.delegatedCompletion!
        .delivery!;
      yield* dispatchWake(
        "qwa-w",
        threadId,
        delivery.messageId,
        runId,
        delivery.generation,
        delivery.taskIds,
      );
      yield* ackTask("qwa-a1", threadId, firstId, runId);
      const rewritten = yield* o.getThreadProjection(threadId);
      assert.deepEqual(
        rewritten.messages.find((r) => r.id === delivery.messageId)?.delegatedCompletion?.taskIds,
        [siblingId],
      );
      yield* ackTask("qwa-a2", threadId, siblingId, runId);
      const cancelled = yield* o.getThreadProjection(threadId);
      assert.deepEqual(
        [
          cancelled.runs.find((r) => r.userMessageId === delivery.messageId)?.status,
          cancelled.runs.find((r) => r.id === runId)?.delegatedCompletion?.delivery,
        ],
        ["cancelled", null],
      );
    }),
  );

  it.effect("keeps a completed run that settled between acknowledge's read and commit", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const [threadId, runId, taskId, cpId] = [
        ThreadId.make("t:ack-race"),
        RunId.make("r:ack-race"),
        NodeId.make("n:ack-race"),
        CheckpointId.make("cp:ack-race"),
      ];
      yield* seedParent({
        threadId,
        projectId: ProjectId.make("p:ack-race"),
        runId,
        rootNodeId: NodeId.make("nr:ack-race"),
        taskId,
        deliveryState: "claimed",
        deliveryTaskIds: [taskId],
        now,
      });
      const parent = (yield* o.getThreadProjection(threadId)).runs[0]!;
      yield* writeEvents([runEv(threadId, runId, 1, "waiting", now, parent)]);
      const { delegatedCompletion: _cohort, ...settledRun } = parent;
      const commit = sink.commitCommand;
      let settled = false;
      let planned: OrchestrationV2Run["delegatedCompletion"];
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
            Effect.gen(function* () {
              if (
                !settled &&
                input.commandType === "delegated_task.completion-delivery.acknowledge"
              ) {
                settled = true;
                const plannedRun = input.events.find((e) => e.type === "run.updated");
                planned =
                  plannedRun?.type === "run.updated"
                    ? plannedRun.payload.delegatedCompletion
                    : undefined;
                yield* commit({
                  commandId: CommandId.make("ack-race:cap"),
                  threadId,
                  commandType: "checkpoint.capture",
                  acceptedAt: now,
                  effects: [],
                  events: [
                    runEv(threadId, runId, 1, "completed", now, {
                      ...settledRun,
                      checkpointId: cpId,
                    }),
                  ],
                });
              }
              return yield* commit(input);
            }),
          ),
        ),
        () => ackTask("ack-race:ack", threadId, taskId, runId),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const run = (yield* o.getThreadProjection(threadId)).runs.find((c) => c.id === runId)!;
      assert.isTrue(settled);
      assert.deepEqual(
        {
          status: run.status,
          checkpointId: run.checkpointId,
          delegatedCompletion: run.delegatedCompletion,
        },
        { status: "completed", checkpointId: cpId, delegatedCompletion: planned },
      );
      assert.equal((yield* getSub(threadId, taskId))?.completionDelivery?.state, "acknowledged");
    }),
  );
});

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect.each([
    { name: "an interrupt keeps", holdQueue: false },
    { name: "Stop disposes", holdQueue: true },
  ])("$name a completion wake's other siblings", ({ holdQueue }) =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const key = holdQueue ? "sib-stop" : "sib-int";
      const [threadId, originRunId, originRootId, incomingId] = [
        ThreadId.make(`${key}-p`),
        RunId.make(`${key}-o`),
        NodeId.make(`${key}-r`),
        NodeId.make(`${key}-i`),
      ];
      yield* seedParent({
        threadId,
        projectId: ProjectId.make(`${key}-proj`),
        runId: originRunId,
        rootNodeId: originRootId,
        taskId: incomingId,
        deliveryState: "claimed",
        deliveryTaskIds: [incomingId],
        completionWake: "always",
        now,
      });
      yield* writeEvents([
        {
          id: EventId.make(`rt:${key}`),
          type: "node.updated",
          threadId,
          runId: originRunId,
          nodeId: originRootId,
          occurredAt: now,
          payload: {
            id: originRootId,
            threadId,
            runId: originRunId,
            parentNodeId: null,
            rootNodeId: originRootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ]);
      yield* o.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`${key}-s`),
        parentThreadId: threadId,
        parentRunId: originRunId,
        parentNodeId: originRootId,
        task: "Keep working",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const seeded = yield* o.getThreadProjection(threadId);
      const [origin, sibling] = [
        seeded.runs.find((r) => r.id === originRunId)!,
        seeded.subagents.find((t) => t.id !== incomingId)!,
      ];
      yield* writeEvents([runEv(threadId, originRunId, 1, "completed", now, origin)]);
      const delivery = origin.delegatedCompletion!.delivery!;
      yield* dispatchWake(
        `${key}-w`,
        threadId,
        delivery.messageId,
        originRunId,
        delivery.generation,
        delivery.taskIds,
      );
      yield* o.resumeQueuedRuns;
      const wake = (yield* o.getThreadProjection(threadId)).runs.find(
        (r) => r.userMessageId === delivery.messageId,
      )!;
      const interrupted = yield* o.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${key}-i`),
        threadId,
        runId: wake.id,
        ...(holdQueue ? { holdQueue } : {}),
      });
      const map = new Map(
        interrupted.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated"
            ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
            : [],
        ),
      );
      const cohort = interrupted.storedEvents.flatMap(({ event }) =>
        event.type === "run.updated" && event.payload.id === originRunId
          ? [event.payload.delegatedCompletion]
          : [],
      );
      assert.deepEqual(
        [map.get(incomingId), cohort.at(-1)?.disposition],
        ["disposed", holdQueue ? "stopped" : "open"],
      );
      if (holdQueue) {
        assert.equal(map.get(sibling.id), "disposed");
        return;
      }
      const childRun = (yield* o.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const afterSeq = yield* sink.latestSequence();
      yield* writeEvents([
        runEv(sibling.childThreadId!, childRun.id, childRun.ordinal, "completed", now, childRun),
      ]);
      yield* waitForSub(sibling.id, afterSeq, (t) => t.completionDelivery?.state === "claimed");
      const successor = (yield* o.getThreadProjection(threadId)).runs.find(
        (r) => r.id === originRunId,
      )?.delegatedCompletion?.delivery;
      assert.isDefined(successor);
      if (!successor) return;
      assert.deepEqual(
        [successor.generation, successor.taskIds],
        [delivery.generation + 1, [sibling.id]],
      );
      yield* sink.stream({ afterSequence: afterSeq, eventType: "message.updated" }).pipe(
        Stream.filter(
          (s) => s.event.type === "message.updated" && s.event.payload.id === successor.messageId,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* o.recoverDelegatedTasks;
      yield* o.resumeQueuedRuns;
      assert.lengthOf(
        (yield* o.getThreadProjection(threadId)).runs.filter(
          (r) => r.userMessageId === successor.messageId,
        ),
        1,
      );
    }),
  );
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect("keeps an idle parent waiting until each finished task's wake is dispatched", () =>
      Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const [threadId, projectId, runId, rootNodeId] = [
          ThreadId.make("t:wh-p"),
          ProjectId.make("p:wh"),
          RunId.make("r:wh-p"),
          NodeId.make("n:wh-p"),
        ];
        yield* seedParent({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("n:wh-s"),
          deliveryState: "acknowledged",
          parentRunStatus: "completed",
          now,
        });
        const roster = Effect.map(o.getThreadShell(threadId), (s) =>
          (
            s?.pendingBackgroundTasks?.map((t) =>
              t.kind === "subagent" ? t.childThreadId : t.kind,
            ) ?? []
          ).toSorted(),
        );
        const finish = Effect.fn(function* (child: Effect.Success<ReturnType<typeof seedChild>>) {
          yield* writeEvents([
            runEv(
              child.childThreadId,
              child.run.id,
              child.run.ordinal,
              "completed",
              now,
              child.run,
            ),
          ]);
          const delivery = (yield* takeWakeFor(threadId)).delegatedCompletion!;
          const held = yield* roster;
          yield* dispatchWake(
            `c:${delivery.messageId}`,
            threadId,
            delivery.messageId,
            delivery.parentRunId,
            delivery.generation,
            [child.taskId],
          );
          const wakeRun = (yield* o.getThreadProjection(threadId)).runs.find(
            (r) => r.userMessageId === delivery.messageId,
          )!;
          const afterSeq = yield* sink.latestSequence();
          yield* writeEvents([
            runEv(threadId, wakeRun.id, wakeRun.ordinal, "completed", now, wakeRun),
          ]);
          yield* waitForSub(
            child.taskId,
            afterSeq,
            (t) => t.completionDelivery?.state === "delivered",
          );
          return held;
        });
        const first = yield* seedChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "wh-1",
          runStatus: "running",
          turnItem: true,
          now,
        });
        const second = yield* seedChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "wh-2",
          runStatus: "running",
          turnItem: true,
          now,
        });
        assert.deepEqual(
          [yield* finish(first), yield* roster, yield* finish(second), yield* roster],
          [
            [first.childThreadId, second.childThreadId],
            [second.childThreadId],
            [second.childThreadId],
            [],
          ],
        );
      }),
    );

    it.effect("recovers a reserved delivery without loading conversation history", () =>
      Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const [threadId, runId, taskId] = [
          ThreadId.make("t:bdr"),
          RunId.make("r:bdr"),
          NodeId.make("n:bdr"),
        ];
        yield* seedParent({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make("p:bdr"),
          rootNodeId: NodeId.make("nr:bdr"),
          deliveryState: "claimed",
          deliveryTaskIds: [taskId],
          completionWake: "always",
          now,
        });
        yield* writeEvents(
          ["1", "2"].map((s) =>
            msgEv(`bdr:${s}`, MessageId.make(`bdr:${s}`), threadId, null, "user", "History", now, {
              createdBy: "user",
              creationSource: "web",
            }),
          ),
        );
        const statements: string[] = [];
        yield* o.recoverDelegatedTasks.pipe(
          Effect.withTracer(makeSqlTracer((q) => statements.push(q))),
        );
        assert.isFalse(statements.some((q) => q.includes("MIN(ordinal)")));
        assert.isTrue(
          statements
            .filter((q) => q.includes("FROM orchestration_v2_projection_messages"))
            .every((q) => q.includes("message_id IN")),
        );
        assert.equal((yield* takeWakeFor(threadId)).delegatedCompletion?.parentRunId, runId);
      }),
    );

    it.effect("keeps a checkpoint completion committed between finalize's read and write", () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const {
          orchestrator: o,
          parentThreadId: threadId,
          parentRunId: runId,
          child,
        } = yield* seedPair("ccr", now);
        const cpId = CheckpointId.make("cp:ccr");
        const waiting = {
          ...(yield* o.getThreadProjection(threadId)).runs[0]!,
          status: "waiting" as const,
        };
        yield* writeEvents([runEv(threadId, runId, 1, "waiting", now, waiting)]);
        const write = sink.writeWithEffects;
        let captured = false;
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
              Effect.gen(function* () {
                if (
                  !captured &&
                  input.events.some(
                    (e) =>
                      e.type === "run.updated" &&
                      e.payload.id === runId &&
                      e.payload.delegatedCompletion?.delivery != null,
                  )
                ) {
                  captured = true;
                  const { delegatedCompletion: _c, ...cap } = waiting;
                  yield* sink.commitCommand({
                    commandId: CommandId.make("ccr:cap"),
                    threadId,
                    commandType: "checkpoint.capture",
                    acceptedAt: now,
                    effects: [],
                    events: [
                      runEv(threadId, runId, 1, "completed", now, { ...cap, checkpointId: cpId }),
                    ],
                  });
                }
                return yield* write(input);
              }),
            ),
          ),
          () => o.recoverDelegatedTasks,
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const completed = (yield* o.getThreadProjection(threadId)).runs.find(
          (r) => r.id === runId,
        )!;
        assert.deepEqual(
          [
            captured,
            completed.status,
            completed.checkpointId,
            completed.delegatedCompletion?.delivery?.taskIds,
          ],
          [true, "completed", cpId, [child.taskId]],
        );
        const delivery = completed.delegatedCompletion!.delivery!;
        yield* dispatchWake(
          "ccr:del",
          threadId,
          delivery.messageId,
          runId,
          delivery.generation,
          delivery.taskIds,
        );
        assert.notEqual(
          (yield* o.getThreadProjection(threadId)).runs.find(
            (r) => r.userMessageId === delivery.messageId,
          )?.status,
          "queued",
        );
      }),
    );

    it.effect.each(["woken", "cancelled"] as const)(
      "holds a follow-up open while the child's awaited background command runs (%s)",
      (ending) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const { orchestrator: o, parentThreadId, child } = yield* seedPair(`fc-${ending}`, now);
          yield* o.recoverDelegatedTasks;
          const fuMsgId = MessageId.make(`fc-m-${ending}`);
          yield* dispatchMsg(`fc-s-${ending}`, child.childThreadId, fuMsgId, "Wait.", {
            senderThreadId: parentThreadId,
          });
          const fuRun = (yield* o.getThreadProjection(child.childThreadId)).runs.find(
            (r) => r.userMessageId === fuMsgId,
          )!;
          const fuTaskId = fuRun.delegatedTaskId!;
          const parentPt = (yield* o.getThreadProjection(parentThreadId)).providerThreads[0]!;
          const setRoster = (
            id: string,
            tasks: ReadonlyArray<{
              readonly taskId: string;
              readonly kind: "command";
              readonly awaited?: true;
            }>,
          ) => ({
            ...ptEv(
              id,
              ProviderThreadId.make(`pt:fc-${ending}`),
              child.childThreadId,
              parentPt.ownerNodeId,
              "active",
              now,
              tasks,
            ),
            runId: fuRun.id,
          });
          yield* writeEvents(
            [
              setRoster(`fc-aw-${ending}`, [
                { taskId: "sleep-90", kind: "command", awaited: true },
              ]),
              msgEv(
                `fc-in-${ending}`,
                MessageId.make(`fc-in-${ending}`),
                child.childThreadId,
                fuRun.id,
                "assistant",
                "INTERIM",
                now,
              ),
              runEv(child.childThreadId, fuRun.id, fuRun.ordinal, "completed", now, {
                ...fuRun,
                startedAt: now,
                completedAt: now,
              }),
            ],
            reconcileCmd(`fc-end-${ending}`),
          );
          yield* o.recoverDelegatedTasks;
          assert.deepEqual(
            [
              (yield* getSub(parentThreadId, fuTaskId))?.status,
              (yield* getSub(parentThreadId, fuTaskId))?.result ?? null,
            ],
            ["running", null],
          );
          if (ending === "cancelled") {
            assert.isTrue(yield* o.delegatedTaskResultPending(child.childThreadId, fuTaskId));
            assert.isFalse(
              yield* o.delegatedTaskResultPending(child.childThreadId, fuTaskId, {
                cancelled: true,
              }),
            );
            yield* o.cancelDelegatedTask({
              parentThreadId,
              taskId: fuTaskId,
              command: {
                type: "thread.stop",
                commandId: CommandId.make("fc-c"),
                threadId: child.childThreadId,
                stopDelegatedTasks: false,
              },
              stopDescendants: () => Effect.void,
            });
            yield* writeEvents([setRoster("fc-cl", [])], reconcileCmd("fc-cl"));
            yield* o.recoverDelegatedTasks;
            assert.deepEqual(
              [
                (yield* getSub(parentThreadId, fuTaskId))?.cancelledRunId,
                (yield* getSub(parentThreadId, fuTaskId))?.status,
              ],
              [fuRun.id, "interrupted"],
            );
            return;
          }
          const wakeMsgId = MessageId.make("fc-wake");
          yield* dispatchMsg("fc-wake", child.childThreadId, wakeMsgId, "Updated", {
            creationSource: "server",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: "Finished",
            },
          });
          const wakeRun = (yield* o.getThreadProjection(child.childThreadId)).runs.find(
            (r) => r.userMessageId === wakeMsgId,
          )!;
          assert.equal(wakeRun.delegatedTaskId, fuTaskId);
          yield* writeEvents(
            [
              setRoster("fc-st", []),
              msgEv(
                "fc-fn",
                MessageId.make("fc-fn"),
                child.childThreadId,
                wakeRun.id,
                "assistant",
                "FINAL CHECK-OK",
                now,
              ),
              runEv(child.childThreadId, wakeRun.id, wakeRun.ordinal, "completed", now, wakeRun),
            ],
            reconcileCmd("fc-wake-end"),
          );
          yield* o.recoverDelegatedTasks;
          assert.deepEqual(
            [
              (yield* getSub(parentThreadId, fuTaskId))?.status,
              (yield* getSub(parentThreadId, fuTaskId))?.result,
            ],
            ["completed", "FINAL CHECK-OK"],
          );
        }),
    );

    it.effect.each(["completed", "restarted", "stopped"] as const)(
      "delivers a %s follow-up independently of the original task",
      (outcome) =>
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const {
            orchestrator: o,
            parentThreadId,
            parentRunId,
            child,
          } = yield* seedPair(`fu-${outcome}`, now);
          yield* o.recoverDelegatedTasks;
          const firstWake = yield* takeWakeFor(parentThreadId);
          yield* ackTask(`fu-a-${outcome}`, parentThreadId, child.taskId, parentRunId);
          const original = (yield* getSub(parentThreadId, child.taskId))!;
          const parentRun = (yield* o.getThreadProjection(parentThreadId)).runs.find(
            (r) => r.id === parentRunId,
          )!;
          yield* writeEvents(
            [runEv(parentThreadId, parentRunId, 1, "completed", now, parentRun)],
            reconcileCmd(`fu-p-${outcome}`),
          );
          const msgId = MessageId.make(`fu-m-${outcome}`);
          yield* dispatchMsg(`fu-s-${outcome}`, child.childThreadId, msgId, "Again.", {
            ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
            dispatchMode: { type: "start_immediately" },
          });
          let run = (yield* o.getThreadProjection(child.childThreadId)).runs.find(
            (r) => r.userMessageId === msgId,
          )!;
          if (outcome === "restarted") {
            yield* sink.writeWithEffects({
              commandId: reconcileCmd("fu-cut"),
              events: [runEv(child.childThreadId, run.id, run.ordinal, "cancelled", now, run)],
              effects: [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId: reconcileCmd("fu-cut"),
                  threadId: child.childThreadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ],
            });
            yield* o.recoverDelegatedTasks;
            assert.isNull((yield* getSub(parentThreadId, run.delegatedTaskId!))?.result);
            yield* dispatchMsg(
              "fu-cont",
              child.childThreadId,
              MessageId.make("fu-cont"),
              "Continue.",
              {
                creationSource: "server",
                restartContinuationOfRunId: run.id,
                dispatchMode: { type: "start_immediately" },
              },
            );
            run = (yield* o.getThreadProjection(child.childThreadId)).runs.find(
              (r) => r.userMessageId === "fu-cont",
            )!;
          }
          if (outcome === "stopped")
            yield* o.dispatch({
              type: "thread.stop",
              threadId: parentThreadId,
              commandId: CommandId.make("fu-stop"),
            });
          yield* writeEvents(
            [
              {
                id: EventId.make(`fu-q-${outcome}`),
                type: "runtime-request.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: RuntimeRequestId.make(`fu-rq-${outcome}`),
                  nodeId: run.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              runEv(
                child.childThreadId,
                run.id,
                run.ordinal,
                outcome === "stopped" ? "interrupted" : "completed",
                now,
                { ...run, startedAt: now, completedAt: now },
              ),
            ],
            reconcileCmd(`fu-fin-${outcome}`),
          );
          yield* o.recoverDelegatedTasks;
          assert.equal(
            (yield* o.getThreadProjection(child.childThreadId)).runtimeRequests[0]?.status,
            outcome === "stopped" ? "resolved" : "pending",
          );
          const finished = yield* o.getThreadProjection(parentThreadId);
          assert.deepEqual(
            finished.subagents.find((t) => t.id === child.taskId),
            original,
          );
          const fu = finished.subagents.find((t) => t.id === run.delegatedTaskId)!;
          assert.deepEqual(
            [fu.status, fu.completionDelivery?.state],
            [
              outcome === "stopped" ? "interrupted" : "completed",
              outcome === "stopped" ? "disposed" : "claimed",
            ],
          );
          if (outcome !== "stopped")
            assert.equal(
              (yield* takeWakeFor(parentThreadId, firstWake.delegatedCompletion?.messageId))
                .delegatedCompletion?.parentRunId,
              parentRunId,
            );
          if (outcome === "completed") {
            yield* dispatchMsg(
              "fu-auto",
              child.childThreadId,
              MessageId.make("fu-auto"),
              "Monitor.",
              {
                creationSource: "server",
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: "Updated",
                },
              },
            );
            const autoRun = (yield* o.getThreadProjection(child.childThreadId)).runs.find(
              (r) => r.userMessageId === "fu-auto",
            )!;
            assert.isUndefined(autoRun.delegatedTaskId);
          }
        }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each([
    { name: "releases", key: "", tasks: [], released: true },
    {
      name: "keeps while an unawaited background command runs",
      key: "-bg",
      tasks: [{ taskId: "dev", kind: "command" as const }],
      released: false,
    },
  ])(
    "queues a child result without creating a provider history handoff and $name its process",
    ({ key, tasks, released }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const {
          orchestrator: o,
          parentThreadId: threadId,
          parentRunId: runId,
          child,
        } = yield* seedPair(`rm${key}`, now);
        const childRun = (yield* o.getThreadProjection(child.childThreadId)).runs[0]!;
        const ptId = ProviderThreadId.make(`pt:rm${key}`);
        yield* writeEvents(
          [
            {
              id: EventId.make(`rms${key}`),
              type: "provider-session.attached",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                id: ProviderSessionId.make(`ps:rm${key}`),
                driver,
                providerInstanceId: modelSelection.instanceId,
                status: "ready",
                cwd: "/repo",
                model: modelSelection.model,
                capabilities: {
                  ...CodexProviderCapabilitiesV2,
                  sessions: {
                    ...CodexProviderCapabilitiesV2.sessions,
                    supportsMultipleProviderThreadsPerSession: false,
                  },
                },
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            },
            {
              id: EventId.make(`rmpt${key}`),
              type: "provider-thread.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                ...(yield* o.getThreadProjection(threadId)).providerThreads[0]!,
                id: ptId,
                appThreadId: child.childThreadId,
                pendingBackgroundTasks: tasks,
              },
            },
            runEv(child.childThreadId, child.childRunId, 1, childRun.status, now, {
              ...childRun,
              providerThreadId: ptId,
            }),
          ],
          CommandId.make(`rmp${key}`),
        );
        yield* o.recoverDelegatedTasks;
        const recovered = yield* o.getThreadProjection(threadId);
        const task = recovered.subagents.find((c) => c.id === child.taskId)!;
        assert.deepEqual(
          [
            task.status,
            recovered.contextHandoffs.length,
            (yield* o.getThreadProjection(child.childThreadId)).providerSessions.length,
          ],
          ["completed", 0, released ? 0 : 1],
        );
        const delivery = recovered.runs.find((c) => c.id === runId)!.delegatedCompletion!.delivery!;
        yield* dispatchWake(`rmd${key}`, threadId, delivery.messageId, runId, delivery.generation, [
          child.taskId,
        ]);
        assert.include(
          (yield* o.getThreadProjection(threadId)).messages.find((m) => m.id === delivery.messageId)
            ?.text ?? "",
          task.result!,
        );
      }),
  );

  it.effect("holds a restart-cancelled child for its continuation's result", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const [threadId, projectId, runId, rootNodeId] = [
        ThreadId.make("t:rst"),
        ProjectId.make("p:rst"),
        RunId.make("r:rst"),
        NodeId.make("n:rst"),
      ];
      yield* seedParent({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("n:rst-s"),
        deliveryState: "delivered",
        now,
      });
      const child = (
        name: string,
        continuationPending: boolean,
        runStatus?: "cancelled" | "completed",
      ) =>
        seedChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name,
          continuationPending,
          ...(runStatus === undefined ? {} : { runStatus }),
          now,
        });
      const [resumed, stopped, backgrounded, recut] = [
        yield* child("rst-res", true),
        yield* child("rst-stop", false),
        yield* child("rst-bg", true, "completed"),
        yield* child("rst-rc", false),
      ];
      const recutContId = RunId.make("r:rst-rc:2");
      yield* sink.writeWithEffects({
        commandId: reconcileCmd("rst-rc"),
        events: [
          runEv(recut.childThreadId, recutContId, 2, "cancelled", now, {
            startedAt: null,
            restartContinuationOfRunId: recut.childRunId,
          }),
        ],
        effects: [
          {
            id: `effect:restart-continuation:${recutContId}`,
            commandId: reconcileCmd("rst-rc"),
            threadId: recut.childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: recutContId },
          },
        ],
      });
      yield* o.recoverDelegatedTasks;
      assert.deepEqual(
        [
          yield* getSub(threadId, stopped.taskId),
          yield* getSub(threadId, resumed.taskId),
          yield* getSub(threadId, backgrounded.taskId),
          yield* getSub(threadId, recut.taskId),
        ].map((t) => t?.status),
        ["cancelled", "running", "running", "running"],
      );
      assert.deepEqual(
        [
          yield* o.delegatedTaskResultPending(recut.childThreadId),
          yield* o.delegatedTaskResultPending(stopped.childThreadId),
        ],
        [true, false],
      );
      const afterSeq = yield* sink.latestSequence();
      const contRunId = RunId.make("r:rst-res:2");
      yield* writeEvents(
        [
          msgEv(
            "rst-r",
            MessageId.make("rst-r"),
            resumed.childThreadId,
            contRunId,
            "assistant",
            "Finished after restart.",
            now,
          ),
          runEv(resumed.childThreadId, contRunId, 2, "completed", now),
        ],
        CommandId.make("rst-done"),
      );
      yield* waitForSub(resumed.taskId, afterSeq, (t) => t.status === "completed");
      assert.equal((yield* getSub(threadId, resumed.taskId))?.result, "Finished after restart.");
    }),
  );

  it.effect("settles a restart-cancelled child whose continuation declines to start", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [threadId, projectId, runId, rootNodeId] = [
        ThreadId.make("t:dec"),
        ProjectId.make("p:dec"),
        RunId.make("r:dec"),
        NodeId.make("n:dec"),
      ];
      yield* seedParent({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("n:dec-s"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "dec-c",
        continuationPending: true,
        now,
      });
      yield* o.recoverDelegatedTasks;
      assert.equal((yield* getSub(threadId, child.taskId))?.status, "running");
      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );
      assert.equal((yield* getSub(threadId, child.taskId))?.status, "cancelled");
    }),
  );

  it.effect("re-offers a cut delivery even when a continuation resumes its turn", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, cont: boolean) =>
        Effect.gen(function* () {
          const [threadId, runId, taskId, delRunId] = [
            ThreadId.make(`t:${name}`),
            RunId.make(`r:${name}`),
            NodeId.make(`n:${name}`),
            RunId.make(`rd:${name}`),
          ];
          const msgId = deliveryMsgId(threadId);
          yield* seedParent({
            threadId,
            projectId: ProjectId.make(`p:${name}`),
            runId,
            rootNodeId: NodeId.make(`nr:${name}`),
            taskId,
            deliveryState: "claimed",
            completionWake: "always",
            deliveryTaskIds: [taskId],
            now,
          });
          yield* sink.writeWithEffects({
            commandId: reconcileCmd(name),
            events: [
              msgEv(`dm:${name}`, msgId, threadId, delRunId, "user", "Terminal", now, {
                delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
              }),
              runEv(threadId, delRunId, 2, "cancelled", now, {
                providerThreadId: parentPtId(threadId),
                userMessageId: msgId,
              }),
            ],
            effects: cont
              ? [
                  {
                    id: `effect:restart-continuation:${delRunId}`,
                    commandId: reconcileCmd(name),
                    threadId,
                    request: { type: "provider-runtime.continue", sourceRunId: delRunId },
                  },
                ]
              : [],
          });
          return { threadId, runId, taskId };
        });
      const resumed = yield* seed("del-res", true);
      yield* o.recoverDelegatedTasks;
      assert.deepEqual(
        [
          (yield* getSub(resumed.threadId, resumed.taskId))?.completionDelivery?.state,
          (yield* o.getThreadProjection(resumed.threadId)).runs.find((r) => r.id === resumed.runId)
            ?.delegatedCompletion?.delivery?.generation,
        ],
        ["claimed", 2],
      );
    }),
  );

  it.effect("settles a child whose provider failure holds its queued wakes", () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const [threadId, projectId, runId, rootNodeId] = [
        ThreadId.make("t:fh"),
        ProjectId.make("p:fh"),
        RunId.make("r:fh"),
        NodeId.make("n:fh"),
      ];
      yield* seedParent({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("n:fh-s"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "fh-c",
        now,
      });
      const activeRun = runEv(child.childThreadId, RunId.make("r:fh-c:2"), 2, "running", now);
      yield* writeEvents(
        [
          activeRun,
          runEv(child.childThreadId, RunId.make("r:fh-c:3"), 3, "queued", now, { startedAt: null }),
        ],
        CommandId.make("fh-res"),
      );
      const afterSeq = yield* sink.latestSequence();
      yield* writeEvents(
        [
          {
            id: EventId.make("fh-e"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("fh-e"),
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Failed.",
                code: "provider_failed",
                retryable: null,
              },
            },
          },
          runEv(child.childThreadId, activeRun.runId, 2, "failed", now, activeRun.payload),
        ],
        CommandId.make("fh-f"),
      );
      yield* waitForSub(child.taskId, afterSeq, () => true);
      assert.equal((yield* getSub(threadId, child.taskId))?.status, "failed");
      assert.deepEqual(
        (yield* o.getThreadProjection(child.childThreadId)).runs.map((r) => [
          r.status,
          r.queueHeld ?? false,
        ]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect.each(["a background command", "a nested subagent"] as const)(
    "finalizes a child whose run ended before %s settled",
    (blocker) =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const key = blocker === "a background command" ? "cmd" : "nst";
        const {
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
        } = yield* seedPair(`ls-${key}`, now);
        const blocked = yield* seedChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `ls-${key}-b`,
          runStatus: "running",
          now,
        });
        const barrier = yield* seedChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `ls-${key}-r`,
          runStatus: "running",
          now,
        });
        const blockerEv = (open: boolean) =>
          blocker === "a background command"
            ? ptEv(
                `ls-r-${key}-${open}`,
                ProviderThreadId.make(`pt:ls-${key}`),
                blocked.childThreadId,
                null,
                "idle",
                now,
                [
                  ...(open
                    ? [{ taskId: "sleep-900", kind: "command" as const, awaited: true as const }]
                    : []),
                  { taskId: "watch", kind: "monitor" as const },
                ],
              )
            : subEv(
                `ls-n-${key}-${open}`,
                blocked.childThreadId,
                blocked.run.id,
                NodeId.make(`ls-n-${key}`),
                NodeId.make(`ls-rt-${key}`),
                now,
                {
                  origin: "provider_native",
                  prompt: "Nested",
                  status: open ? "running" : "completed",
                  result: open ? null : "done",
                },
              );
        const beforeEnd = yield* sink.latestSequence();
        yield* writeEvents([blockerEv(true)]);
        yield* writeEvents([
          runEv(
            blocked.childThreadId,
            blocked.run.id,
            blocked.run.ordinal,
            "completed",
            now,
            blocked.run,
          ),
        ]);
        yield* writeEvents([
          runEv(
            barrier.childThreadId,
            barrier.run.id,
            barrier.run.ordinal,
            "completed",
            now,
            barrier.run,
          ),
        ]);
        yield* waitForSub(barrier.taskId, beforeEnd, (t) => t.status === "completed");
        assert.equal((yield* getSub(threadId, blocked.taskId))?.status, "running");
        const beforeSettle = yield* sink.latestSequence();
        yield* writeEvents([blockerEv(false)]);
        yield* waitForSub(blocked.taskId, beforeSettle, (t) => t.status === "completed");
        assert.notEqual(
          (yield* getSub(threadId, blocked.taskId))?.completionDelivery?.state,
          "disposed",
        );
      }),
  );
});

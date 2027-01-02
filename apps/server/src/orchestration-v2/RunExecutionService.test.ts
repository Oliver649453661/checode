import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ServerSettingsError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { toPersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointService from "./CheckpointService.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const fixedNow = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
const defaultPolicy = {
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  cwd: process.cwd(),
  approvalPolicy: "never" as const,
  sandboxPolicy: {
    type: "readOnly" as const,
    access: { type: "fullAccess" as const },
    networkAccess: false,
  },
};
const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerDb = SqlitePersistence.layerMemory;
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "run-exec-" });
const layerGit = GitVcsDriver.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform));
const layerStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
  TurnItemPositionStore.layer,
).pipe(Layer.provide(layerDb), Layer.provide(layerPlatform));
const layerEventSinkBase = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, layerDb)),
  Layer.provide(layerPlatform),
);
const layerInstances = ProviderInstanceRegistry.layer<never>({ drivers: [], configMap: {} }).pipe(
  Layer.provide(SecretResolver.layer.pipe(Layer.provide(ServerSettings.layerTest()))),
);
const layerCheckpointBase = CheckpointService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(layerConfig),
            Layer.provide(layerPlatform),
          ),
        ),
      ),
      IdAllocator.layer,
      WorkspaceFolders.layer.pipe(
        Layer.provide(layerStores),
        Layer.provide(layerGit),
        Layer.provide(TaskFolderStore.layer.pipe(Layer.provide(layerDb))),
      ),
    ),
  ),
  Layer.provide(layerPlatform),
);
const layerIngestorBase = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerInstances,
      layerEventSinkBase,
      IdAllocator.layer,
      layerStores,
      ThreadCommandExecutor.layer,
      layerGit,
    ),
  ),
  Layer.provide(layerPlatform),
);

const wrapEventSink = (impl: Partial<EventSink.EventSinkV2["Service"]>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (real) => ({
      ...real,
      consumeProviderEvents: (src, proc, after) =>
        src.pipe(
          Stream.mapEffect((e) => proc(e).pipe(Effect.andThen(after))),
          Stream.takeUntil(Boolean),
          Stream.runDrain,
        ),
      ...impl,
    })),
  ).pipe(Layer.provide(layerEventSinkBase));
const wrapCheckpoint = (impl: Partial<CheckpointService.CheckpointServiceV2["Service"]>) =>
  Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (real) => ({
      ...real,
      captureBaseline: () => Effect.void,
      ...impl,
    })),
  ).pipe(Layer.provide(layerCheckpointBase));
const wrapIngestor = (impl: Partial<ProviderEventIngestor.ProviderEventIngestorV2["Service"]>) =>
  Layer.effect(
    ProviderEventIngestor.ProviderEventIngestorV2,
    Effect.map(ProviderEventIngestor.ProviderEventIngestorV2, (real) => ({
      ...real,
      ingestNormalized: () => Effect.succeed([]),
      ...impl,
    })),
  ).pipe(Layer.provide(layerIngestorBase));

function makeRunExecutionLayer<SettingsError = never>(
  opts: {
    readonly checkpoint?: Partial<CheckpointService.CheckpointServiceV2["Service"]>;
    readonly eventSink?: Partial<EventSink.EventSinkV2["Service"]>;
    readonly ingestor?: Partial<ProviderEventIngestor.ProviderEventIngestorV2["Service"]>;
    readonly serverSettings?: Layer.Layer<ServerSettings.ServerSettingsService, SettingsError>;
    readonly mcpAppModelContext?: McpAppModelContext.McpAppModelContext["Service"];
    readonly finalizationObserver?: ReturnType<
      typeof RunFinalizationService.RunFinalizationObserver.defaultValue
    >;
    readonly turnAnalytics?: ReturnType<
      typeof ProviderUsageAnalytics.ProviderTurnAnalytics.defaultValue
    >;
  } = {},
) {
  const base = Layer.mergeAll(
    opts.mcpAppModelContext === undefined
      ? McpAppModelContext.layerEmpty
      : Layer.succeed(McpAppModelContext.McpAppModelContext, opts.mcpAppModelContext),
    PreviewAgentActivity.layer,
    wrapCheckpoint(opts.checkpoint ?? {}),
    layerStores,
    wrapEventSink(opts.eventSink ?? {}),
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    wrapIngestor(opts.ingestor ?? {}),
    opts.serverSettings ?? ServerSettings.layerTest(),
  );
  const withObserver =
    opts.finalizationObserver === undefined
      ? base
      : Layer.merge(
          base,
          Layer.succeed(RunFinalizationService.RunFinalizationObserver, opts.finalizationObserver),
        );
  const deps =
    opts.turnAnalytics === undefined
      ? withObserver
      : Layer.merge(
          withObserver,
          Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, opts.turnAnalytics),
        );
  return RunExecutionService.layer.pipe(Layer.provide(deps));
}
const layerRunExecutionTest = makeRunExecutionLayer();

interface BackgroundScenarioIds {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly rootProviderTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly itemId: TurnItemId;
  readonly childItemId: TurnItemId;
  readonly subagentNodeId: NodeId;
}
const scenarioIds = (key: string): BackgroundScenarioIds => ({
  threadId: ThreadId.make(`thread:${key}`),
  childThreadId: ThreadId.make(`thread:${key}:child`),
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
  rootProviderTurnId: ProviderTurnId.make(`provider-turn:${key}`),
  rootNodeId: NodeId.make(`node:${key}`),
  itemId: TurnItemId.make(`turn-item:${key}`),
  childItemId: TurnItemId.make(`turn-item:${key}:child`),
  subagentNodeId: NodeId.make(`node:${key}:subagent`),
});
const routeIdentity = (
  ids: BackgroundScenarioIds,
): RunExecutionService.ProviderEventRouteIdentity => ({
  threadId: ids.threadId,
  runId: ids.runId,
  attemptId: ids.attemptId,
  providerThreadId: ids.providerThreadId,
});
function makeStartInput(
  ids: BackgroundScenarioIds,
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  extra?: Partial<RunExecutionService.RunExecutionServiceV2StartRootRunInput>,
): RunExecutionService.RunExecutionServiceV2StartRootRunInput {
  return {
    commandId: CommandId.make(`command:${ids.runId}`),
    appThread: rootAppThread(ids.threadId),
    providerSessionId: ProviderSessionId.make(`session:${ids.runId}`),
    session,
    run: {
      id: ids.runId,
      threadId: ids.threadId,
      ordinal: 1,
      providerInstanceId: codexInstanceId,
    } as OrchestrationV2Run,
    rootNode: { id: ids.rootNodeId } as OrchestrationV2ExecutionNode,
    checkpointScope: {
      id: CheckpointScopeId.make(`checkpoint-scope:${ids.runId}`),
    } as OrchestrationV2CheckpointScope,
    providerThread: { id: ids.providerThreadId, driver } as OrchestrationV2ProviderThread,
    attempt: {
      id: ids.attemptId,
      providerTurnId: ids.rootProviderTurnId,
    } as OrchestrationV2RunAttempt,
    attemptId: ids.attemptId,
    providerTurnOrdinal: 1,
    message: {
      messageId: MessageId.make(`message:${ids.runId}`),
      text: "Run.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    runtimePolicy: defaultPolicy,
    ...extra,
  };
}
const childCreated = (ids: BackgroundScenarioIds): ProviderAdapter.ProviderAdapterV2Event =>
  ({
    type: "app_thread.created",
    driver,
    appThread: {
      id: ids.childThreadId,
      lineage: {
        parentThreadId: ids.threadId,
        relationshipToParent: "subagent",
        rootThreadId: ids.threadId,
      },
    },
  }) as ProviderAdapter.ProviderAdapterV2Event;
const turnItemEv = (
  threadId: ThreadId,
  id: TurnItemId,
  runId: RunId | null,
  providerTurnId: ProviderTurnId | null,
  type: "command_execution" | "dynamic_tool" | "subagent",
  status: "running" | "completed",
  ordinal: number,
): ProviderAdapter.ProviderAdapterV2Event =>
  ({
    type: "turn_item.updated",
    driver,
    turnItem: { id, threadId, runId, providerTurnId, ordinal, type, status },
  }) as ProviderAdapter.ProviderAdapterV2Event;
const subagentEv = (
  ids: BackgroundScenarioIds,
  status: "running" | "completed",
): ProviderAdapter.ProviderAdapterV2Event =>
  ({
    type: "subagent.updated",
    driver,
    subagent: { id: ids.subagentNodeId, threadId: ids.threadId, runId: ids.runId, status },
  }) as ProviderAdapter.ProviderAdapterV2Event;
const rootTerminal = (
  ids: BackgroundScenarioIds,
  status: "completed" | "interrupted" | "cancelled" | "failed",
): ProviderAdapter.ProviderAdapterV2Event => {
  const base = {
    type: "turn.terminal" as const,
    driver,
    providerThreadId: ids.providerThreadId,
    providerTurnId: ids.rootProviderTurnId,
    runOrdinal: 1,
    threadDisposition: "reusable" as const,
  };
  return status === "failed"
    ? {
        ...base,
        status,
        failureItemOrdinal: 101,
        failure: {
          class: "provider_error",
          message: "Provider failed",
          code: null,
          retryable: null,
        },
      }
    : { ...base, status, failure: null };
};
const rootTurnRunning = (i: BackgroundScenarioIds): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "provider_turn.updated",
  driver,
  providerTurn: {
    id: i.rootProviderTurnId,
    providerThreadId: i.providerThreadId,
    nodeId: i.rootNodeId,
    runAttemptId: i.attemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: fixedNow,
    completedAt: null,
  },
});
const subagentRow = (
  ids: BackgroundScenarioIds,
  status: "running" | "interrupted" = "running",
): OrchestrationV2Subagent => ({
  id: ids.subagentNodeId,
  threadId: ids.threadId,
  runId: ids.runId,
  parentNodeId: ids.rootNodeId,
  origin: "provider_native",
  createdBy: "agent",
  driver,
  providerInstanceId: codexInstanceId,
  providerThreadId: null,
  childThreadId: ids.childThreadId,
  nativeTaskRef: { driver, nativeId: `task:${ids.subagentNodeId}`, strength: "strong" },
  prompt: "hold",
  title: "Subagent hold",
  model: null,
  status,
  result: null,
  startedAt: fixedNow,
  completedAt: null,
  updatedAt: fixedNow,
});
const subagentItemRow = (
  ids: BackgroundScenarioIds,
): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
  id: ids.itemId,
  threadId: ids.threadId,
  runId: ids.runId,
  nodeId: ids.subagentNodeId,
  providerThreadId: ids.providerThreadId,
  providerTurnId: ids.rootProviderTurnId,
  nativeItemRef: { driver, nativeId: `task:${ids.subagentNodeId}`, strength: "strong" },
  parentItemId: null,
  ordinal: 3,
  status: "running",
  title: "Subagent hold",
  startedAt: fixedNow,
  completedAt: null,
  updatedAt: fixedNow,
  type: "subagent",
  subagentId: ids.subagentNodeId,
  origin: "provider_native",
  driver,
  providerInstanceId: codexInstanceId,
  childThreadId: ids.childThreadId,
  prompt: "hold",
  result: null,
});
const subagentNodeRow = (ids: BackgroundScenarioIds): OrchestrationV2ExecutionNode => ({
  id: ids.subagentNodeId,
  threadId: ids.threadId,
  runId: ids.runId,
  parentNodeId: ids.rootNodeId,
  rootNodeId: ids.rootNodeId,
  kind: "subagent",
  status: "running",
  countsForRun: false,
  providerThreadId: ids.providerThreadId,
  providerTurnId: ids.rootProviderTurnId,
  nativeItemRef: { driver, nativeId: `task:${ids.subagentNodeId}`, strength: "strong" },
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: fixedNow,
  completedAt: null,
});
const childRootNodeRow = (ids: BackgroundScenarioIds): OrchestrationV2ExecutionNode => {
  const id = NodeId.make(`${ids.subagentNodeId}:child-root`);
  return {
    id,
    threadId: ids.childThreadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: id,
    kind: "root_turn",
    status: "running",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: fixedNow,
    completedAt: null,
  };
};
const childItemRow = <T extends "assistant_message" | "command_execution">(
  ids: BackgroundScenarioIds,
  type: T,
): Extract<OrchestrationV2TurnItem, { readonly type: T }> => {
  const base = {
    id: ids.childItemId,
    threadId: ids.childThreadId,
    runId: null,
    nodeId: NodeId.make(`${ids.subagentNodeId}:child-root`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running" as const,
    title: "Working",
    startedAt: fixedNow,
    completedAt: null,
    updatedAt: fixedNow,
  };
  return (
    type === "assistant_message"
      ? {
          ...base,
          type,
          messageId: MessageId.make(`${ids.childItemId}:message`),
          text: "partial response",
          streaming: true,
        }
      : { ...base, type, input: "sleep 300" }
  ) as Extract<OrchestrationV2TurnItem, { readonly type: T }>;
};
const msgEv = (
  id: string,
  threadId: ThreadId,
  runId: RunId | null,
  text: string,
  streaming: boolean,
): ProviderAdapter.ProviderAdapterV2Event =>
  ({
    type: "message.updated",
    driver,
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(id),
      threadId,
      runId,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt: fixedNow,
      updatedAt: fixedNow,
    },
  }) as ProviderAdapter.ProviderAdapterV2Event;

it.effect("routes shared-runtime events only to their owning root run", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const first: RunExecutionService.ProviderEventRouteIdentity = {
      threadId: ThreadId.make("t:1"),
      runId: RunId.make("r:1"),
      attemptId: RunAttemptId.make("a:1"),
      providerThreadId: ProviderThreadId.make("pt:1"),
    };
    const second: RunExecutionService.ProviderEventRouteIdentity = {
      threadId: ThreadId.make("t:2"),
      runId: RunId.make("r:2"),
      attemptId: RunAttemptId.make("a:2"),
      providerThreadId: ProviderThreadId.make("pt:2"),
    };
    const turnId = ProviderTurnId.make("turn:1");
    const turnEv: ProviderAdapter.ProviderAdapterV2Event = {
      type: "provider_turn.updated",
      driver,
      threadId: first.threadId,
      providerTurn: {
        id: turnId,
        providerThreadId: first.providerThreadId,
        nodeId: NodeId.make("n:1"),
        runAttemptId: first.attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    };
    const mEv = msgEv("m:1", first.threadId, first.runId, "first only", false);
    const termEv: ProviderAdapter.ProviderAdapterV2Event = {
      type: "turn.terminal",
      driver,
      providerThreadId: first.providerThreadId,
      providerTurnId: turnId,
      runOrdinal: 1,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    };
    const [ok1, st1] = RunExecutionService.routeProviderEvent(
      turnEv,
      first,
      RunExecutionService.makeProviderEventRoutingState({ identity: first, providerTurnId: null }),
    );
    const [ok2, st2] = RunExecutionService.routeProviderEvent(
      turnEv,
      second,
      RunExecutionService.makeProviderEventRoutingState({ identity: second, providerTurnId: null }),
    );
    assert.deepEqual([ok1, ok2], [true, false]);
    assert.isTrue(RunExecutionService.routeProviderEvent(mEv, first, st1)[0]);
    assert.isFalse(RunExecutionService.routeProviderEvent(mEv, second, st2)[0]);
    assert.isTrue(RunExecutionService.routeProviderEvent(termEv, first, st1)[0]);
    assert.isFalse(RunExecutionService.routeProviderEvent(termEv, second, st2)[0]);
  }),
);

it("routes only enrolled workflow members after the root turn ends", () => {
  const ids = scenarioIds("late-child");
  const identity = routeIdentity(ids);
  const spawn = (
    childId: ThreadId,
    parentId = ids.threadId,
  ): ProviderAdapter.ProviderAdapterV2Event =>
    ({
      type: "app_thread.created",
      driver,
      appThread: {
        id: childId,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "subagent",
          rootThreadId: ids.threadId,
        },
      },
    }) as ProviderAdapter.ProviderAdapterV2Event;
  const early = ids.childThreadId;
  const late = ThreadId.make("thread:late-child:late");
  const desc = ThreadId.make("thread:late-child:desc");
  const member = ThreadId.make("thread:late-child:member");
  const [, live] = RunExecutionService.routeProviderEvent(
    spawn(early),
    identity,
    RunExecutionService.makeProviderEventRoutingState({
      identity,
      providerTurnId: ids.rootProviderTurnId,
    }),
  );
  const [, withDesc] = RunExecutionService.routeProviderEvent(spawn(desc, early), identity, live);
  const [, ended] = RunExecutionService.routeProviderEvent(
    rootTerminal(ids, "completed"),
    identity,
    withDesc,
  );
  assert.isTrue(ended.ownedThreadIds.has(early));
  assert.isFalse(RunExecutionService.routeProviderEvent(spawn(late), identity, ended)[0]);
  assert.isFalse(RunExecutionService.routeProviderEvent(spawn(member, early), identity, ended)[0]);
  const coord: OrchestrationV2Subagent = {
    ...subagentRow(ids),
    workflow: {
      phases: [],
      agents: [{ index: 0, label: "Reviewer", state: "running", childThreadId: member }],
    },
  };
  const [, afterForeign] = RunExecutionService.routeProviderEvent(
    {
      type: "subagent.updated",
      driver,
      subagent: { ...coord, threadId: early, childThreadId: desc, runId: RunId.make("r:new") },
    },
    identity,
    ended,
  );
  assert.isFalse(
    RunExecutionService.routeProviderEvent(spawn(member, desc), identity, afterForeign)[0],
  );
  const [, afterCoord] = RunExecutionService.routeProviderEvent(
    { type: "subagent.updated", driver, subagent: coord },
    identity,
    ended,
  );
  assert.isFalse(RunExecutionService.routeProviderEvent(spawn(member), identity, afterCoord)[0]);
  const [memberOk, afterMember] = RunExecutionService.routeProviderEvent(
    spawn(member, early),
    identity,
    afterCoord,
  );
  assert.isTrue(memberOk);
  assert.isTrue(afterMember.ownedThreadIds.has(member));
  assert.isFalse(
    RunExecutionService.routeProviderEvent(
      spawn(ThreadId.make("t:unrel"), early),
      identity,
      afterCoord,
    )[0],
  );
});

it("moves a child thread to the run that shows its subagent now", () => {
  const ids = scenarioIds("handoff");
  const identity = routeIdentity(ids);
  const resumed = ThreadId.make("t:handoff:resumed");
  const sibling = ThreadId.make("t:handoff:sibling");
  const ptOf = (id: ThreadId) => ProviderThreadId.make(`pt:${id}`);
  const sub = (childThreadId: ThreadId, runId: RunId): OrchestrationV2Subagent => ({
    ...subagentRow(ids),
    id: NodeId.make(`n:${childThreadId}`),
    runId,
    providerThreadId: ptOf(childThreadId),
    childThreadId,
  });
  const cMsg = (id: ThreadId): ProviderAdapter.ProviderAdapterV2Event =>
    ({
      type: "message.updated",
      driver,
      message: { id: MessageId.make(`m:${id}`), threadId: id, runId: null },
    }) as ProviderAdapter.ProviderAdapterV2Event;
  const cTurn = (id: ThreadId, ordinal: number): ProviderAdapter.ProviderAdapterV2Event =>
    ({
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        id: ProviderTurnId.make(`t:${id}:${ordinal}`),
        providerThreadId: ptOf(id),
        runAttemptId: null,
        status: "running",
      },
    }) as ProviderAdapter.ProviderAdapterV2Event;
  const [, ended] = RunExecutionService.routeProviderEvent(
    rootTerminal(ids, "completed"),
    identity,
    RunExecutionService.makeProviderEventRoutingState({
      identity,
      providerTurnId: ids.rootProviderTurnId,
      relatedThreadIds: [resumed, sibling],
      relatedProviderThreadIds: [ptOf(resumed), ptOf(sibling)],
    }),
  );
  const [firstOk, withTurn] = RunExecutionService.routeProviderEvent(
    cTurn(resumed, 1),
    identity,
    ended,
  );
  assert.isTrue(firstOk);
  const [movedOk, afterMove] = RunExecutionService.routeProviderEvent(
    { type: "subagent.updated", driver, subagent: sub(resumed, RunId.make("r:2")) },
    identity,
    withTurn,
  );
  assert.isFalse(movedOk);
  assert.isFalse(RunExecutionService.routeProviderEvent(cMsg(resumed), identity, afterMove)[0]);
  assert.isTrue(RunExecutionService.routeProviderEvent(cMsg(sibling), identity, afterMove)[0]);
  assert.isFalse(RunExecutionService.routeProviderEvent(cTurn(resumed, 2), identity, afterMove)[0]);
  assert.isTrue(RunExecutionService.routeProviderEvent(cTurn(sibling, 1), identity, afterMove)[0]);
  const nextId: RunExecutionService.ProviderEventRouteIdentity = {
    ...identity,
    runId: RunId.make("r:2"),
    attemptId: RunAttemptId.make("a:2"),
  };
  const nextState = RunExecutionService.makeProviderEventRoutingState({
    identity: nextId,
    providerTurnId: ProviderTurnId.make("t:2"),
  });
  assert.isFalse(RunExecutionService.routeProviderEvent(cMsg(resumed), nextId, nextState)[0]);
  const [takeOk, afterTake] = RunExecutionService.routeProviderEvent(
    { type: "subagent.updated", driver, subagent: sub(resumed, nextId.runId) },
    nextId,
    nextState,
  );
  assert.isTrue(takeOk);
  assert.isTrue(RunExecutionService.routeProviderEvent(cMsg(resumed), nextId, afterTake)[0]);
});

it("does not route a superseded attempt through a reused provider thread", () => {
  const pt = ProviderThreadId.make("pt:restart");
  const next: RunExecutionService.ProviderEventRouteIdentity = {
    threadId: ThreadId.make("t:restart"),
    runId: RunId.make("r:restart"),
    attemptId: RunAttemptId.make("a:new"),
    providerThreadId: pt,
  };
  const oldTurn: ProviderAdapter.ProviderAdapterV2Event = {
    type: "provider_turn.updated",
    driver,
    threadId: next.threadId,
    providerTurn: {
      id: ProviderTurnId.make("t:old"),
      providerThreadId: pt,
      nodeId: NodeId.make("n:old"),
      runAttemptId: RunAttemptId.make("a:old"),
      nativeTurnRef: null,
      ordinal: 1,
      status: "interrupted",
      startedAt: null,
      completedAt: null,
    },
  };
  assert.isFalse(
    RunExecutionService.routeProviderEvent(
      oldTurn,
      next,
      RunExecutionService.makeProviderEventRoutingState({ identity: next, providerTurnId: null }),
    )[0],
  );
});

it("routes only exact same-thread background items inherited from settled runs", () => {
  const threadId = ThreadId.make("t:inh");
  const priorRunId = RunId.make("r:inh:prior");
  const itemId = TurnItemId.make("i:inh");
  const identity: RunExecutionService.ProviderEventRouteIdentity = {
    threadId,
    runId: RunId.make("r:inh:cur"),
    attemptId: RunAttemptId.make("a:inh"),
    providerThreadId: ProviderThreadId.make("pt:inh"),
  };
  const base = {
    type: "turn_item.updated" as const,
    driver,
    turnItem: {
      id: itemId,
      threadId,
      runId: priorRunId,
      providerTurnId: null,
      ordinal: 1,
      type: "subagent" as const,
      status: "running" as const,
    },
  };
  const [ok, st1] = RunExecutionService.routeProviderEvent(
    base as ProviderAdapter.ProviderAdapterV2Event,
    identity,
    RunExecutionService.makeProviderEventRoutingState({
      identity,
      inheritedBackgroundTurnItems: [{ id: itemId, runId: priorRunId }],
      providerTurnId: null,
    }),
  );
  assert.isTrue(ok);
  for (const patch of [
    { runId: RunId.make("r:other") },
    { id: TurnItemId.make("i:other") },
    { threadId: ThreadId.make("t:other") },
    { type: "reasoning" },
  ]) {
    assert.isFalse(
      RunExecutionService.routeProviderEvent(
        {
          ...base,
          turnItem: { ...base.turnItem, ...patch },
        } as ProviderAdapter.ProviderAdapterV2Event,
        identity,
        st1,
      )[0],
    );
  }
  const [termOk, st2] = RunExecutionService.routeProviderEvent(
    {
      ...base,
      turnItem: { ...base.turnItem, status: "completed" },
    } as ProviderAdapter.ProviderAdapterV2Event,
    identity,
    st1,
  );
  assert.isTrue(termOk);
  assert.isFalse(
    RunExecutionService.routeProviderEvent(
      base as ProviderAdapter.ProviderAdapterV2Event,
      identity,
      st2,
    )[0],
  );
});

it("routes an earlier run's plan rows to this thread's active root turn only", () => {
  const ids = scenarioIds("plan");
  const prior = RunId.make("r:plan:prior");
  const identity = routeIdentity(ids);
  const active = RunExecutionService.makeProviderEventRoutingState({
    identity,
    providerTurnId: ids.rootProviderTurnId,
  });
  const planRow = {
    type: "turn_item.updated",
    driver,
    turnItem: { id: ids.itemId, threadId: ids.threadId, runId: prior, type: "todo_list" },
  } as ProviderAdapter.ProviderAdapterV2Event;
  const plan = {
    type: "plan.updated",
    driver,
    plan: { threadId: ids.threadId, runId: prior },
  } as ProviderAdapter.ProviderAdapterV2Event;
  const [, ended] = RunExecutionService.routeProviderEvent(
    rootTerminal(ids, "completed"),
    identity,
    active,
  );
  assert.isTrue(RunExecutionService.routeProviderEvent(planRow, identity, active)[0]);
  assert.isTrue(RunExecutionService.routeProviderEvent(plan, identity, active)[0]);
  assert.isFalse(
    RunExecutionService.routeProviderEvent(
      {
        type: "plan.updated",
        driver,
        plan: { threadId: ThreadId.make("t:other"), runId: prior },
      } as ProviderAdapter.ProviderAdapterV2Event,
      identity,
      active,
    )[0],
  );
  assert.isFalse(
    RunExecutionService.routeProviderEvent(
      {
        type: "turn_item.updated",
        driver,
        turnItem: { id: ids.itemId, threadId: ids.threadId, runId: prior, type: "reasoning" },
      } as ProviderAdapter.ProviderAdapterV2Event,
      identity,
      active,
    )[0],
  );
  assert.isFalse(RunExecutionService.routeProviderEvent(planRow, identity, ended)[0]);
  assert.isFalse(RunExecutionService.routeProviderEvent(plan, identity, ended)[0]);
});

it("selects only live background items from non-completed settled prior runs", () => {
  const threadId = ThreadId.make("t:sel");
  const pt = ProviderThreadId.make("pt:sel");
  const run = (id: string, ordinal: number, status: OrchestrationV2Run["status"], t = threadId) =>
    ({ id: RunId.make(id), threadId: t, ordinal, status }) as OrchestrationV2Run;
  const item = (
    id: string,
    runId: string,
    status: OrchestrationV2TurnItem["status"],
    type: OrchestrationV2TurnItem["type"] = "subagent",
    t = threadId,
    p = pt,
  ) =>
    ({
      id: TurnItemId.make(id),
      threadId: t,
      runId: RunId.make(runId),
      providerThreadId: p,
      type,
      status,
    }) as OrchestrationV2TurnItem;
  assert.deepEqual(
    RunExecutionService.selectInheritedBackgroundTurnItems({
      threadId,
      currentProviderThreadId: pt,
      currentRunOrdinal: 6,
      runs: [
        run("r:int", 1, "interrupted"),
        run("r:fail", 2, "failed"),
        run("r:can", 3, "cancelled"),
        run("r:done", 4, "completed"),
        run("r:rb", 5, "rolled_back"),
        run("r:cur", 6, "running"),
        run("r:ot", 1, "interrupted", ThreadId.make("t:other")),
      ],
      turnItems: [
        item("i:int", "r:int", "running"),
        item("i:fail", "r:fail", "running"),
        item("i:can", "r:can", "running"),
        item("i:done-run", "r:done", "running"),
        item("i:term", "r:int", "completed"),
        item("i:ord", "r:int", "running", "reasoning"),
        item("i:rb", "r:rb", "running"),
        item("i:ot", "r:int", "running", "subagent", ThreadId.make("t:other")),
        item("i:fp", "r:int", "running", "subagent", threadId, ProviderThreadId.make("pt:other")),
      ],
    }),
    [
      { id: TurnItemId.make("i:int"), runId: RunId.make("r:int") },
      { id: TurnItemId.make("i:fail"), runId: RunId.make("r:fail") },
      { id: TurnItemId.make("i:can"), runId: RunId.make("r:can") },
    ],
  );
});

it.effect(
  "dispatches only attachment-free compact commands through the native compaction path",
  () =>
    Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      const calls: Array<string> = [];
      const file = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("compact-file-12345678-1234-1234-1234-123456789abc"),
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
      });
      const cases = [
        { text: " /compact ", attachments: [], expected: "compact" },
        { text: "/compact", attachments: [file], expected: "prompt" },
        { text: "Continue", attachments: [], expected: "prompt" },
      ];
      for (const [index, tc] of cases.entries()) {
        yield* runExecution.startRootRun(
          makeStartInput(
            scenarioIds(`compact-${index}`),
            {
              events: Stream.never,
              startTurn: () => Effect.sync(() => void calls.push("prompt")),
              compactThread: () => Effect.sync(() => void calls.push("compact")),
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
            {
              message: {
                messageId: MessageId.make(`m:compact:${index}`),
                text: tc.text,
                attachments: tc.attachments,
                createdBy: "user",
                creationSource: "web",
              },
            },
          ),
        );
      }
      assert.deepEqual(
        calls,
        cases.map((c) => c.expected),
      );
    }).pipe(Effect.provide(layerRunExecutionTest)),
);

it.effect("starts the provider when checkpoint baseline capture fails", () =>
  Effect.gen(function* () {
    const ids = scenarioIds("baseline-failure");
    const starts = yield* Ref.make(0);
    const writes = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const layer = makeRunExecutionLayer({
      checkpoint: {
        captureBaseline: () =>
          Effect.fail(
            new CheckpointService.CheckpointBaselineCaptureError({
              scopeId: CheckpointScopeId.make("s"),
              ordinalWithinScope: 0,
              cause: new Error("VCS timeout"),
            }),
          ),
      },
      eventSink: {
        writeWithEffects: (i) => Ref.update(writes, (c) => [...c, ...i.events]).pipe(Effect.as([])),
      },
    });
    yield* Effect.gen(function* () {
      yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
        makeStartInput(ids, {
          events: Stream.never,
          startTurn: () => Ref.update(starts, (n) => n + 1),
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      );
    }).pipe(Effect.provide(layer));
    assert.equal(yield* Ref.get(starts), 1);
    assert.isUndefined(
      (yield* Ref.get(writes)).find(
        (e) =>
          (e.type === "run.updated" ||
            e.type === "run-attempt.updated" ||
            e.type === "node.updated") &&
          e.payload.status === "failed",
      ),
    );
  }),
);

it.effect("prompts the provider only after a forked baseline capture finishes", () =>
  Effect.gen(function* () {
    const ids = scenarioIds("forked-baseline");
    const order = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeRunExecutionLayer({
      checkpoint: {
        captureBaseline: () =>
          Effect.sleep("1 second").pipe(
            Effect.andThen(Ref.update(order, (c) => [...c, "baseline"])),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const exec = yield* RunExecutionService.RunExecutionServiceV2;
      const input = makeStartInput(ids, {
        events: Stream.never,
        startTurn: () => Ref.update(order, (c) => [...c, "prompt"]),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime);
      const baseline = yield* exec.forkBaseline({
        appThread: input.appThread,
        run: input.run,
        checkpointScope: input.checkpointScope,
      });
      const fiber = yield* exec.startRootRun({ ...input, baseline }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(order), ["baseline", "prompt"]);
  }),
);

it.effect.each(["failure", "interruption", "stale-attempt", "start-guard"] as const)(
  "handles %s before the provider turn starts",
  (scenario) =>
    Effect.gen(function* () {
      const ids = scenarioIds(`prestart-${scenario}`);
      const starts = yield* Ref.make(0);
      const refreshes = yield* Ref.make(0);
      const guarded = yield* Ref.make(0);
      const writes = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layer = makeRunExecutionLayer({
        checkpoint: {
          captureBaseline: () =>
            scenario === "start-guard" ? Effect.void : Effect.die(new Error("not reached")),
        },
        eventSink: {
          writeIfRunCurrent: (i) =>
            Effect.gen(function* () {
              yield* Ref.update(guarded, (n) => n + 1);
              if (scenario === "stale-attempt") return { committed: false, storedEvents: [] };
              yield* Ref.update(writes, (c) => [...c, ...i.events]);
              return { committed: true, storedEvents: [] };
            }),
        },
        serverSettings:
          scenario === "start-guard"
            ? ServerSettings.layerTest()
            : Layer.effect(
                ServerSettings.ServerSettingsService,
                Effect.map(ServerSettings.ServerSettingsService, (real) => ({
                  ...real,
                  getSettings:
                    scenario === "interruption"
                      ? Effect.interrupt
                      : Effect.fail(
                          new ServerSettingsError({
                            settingsPath: "<test>",
                            operation: "read-file",
                            cause: new Error("settings failed"),
                          }),
                        ),
                })),
              ).pipe(Layer.provide(ServerSettings.layerTest())),
        finalizationObserver: {
          refresh: () => Effect.void,
          refreshRepositories: () => Effect.void,
          refreshAfterTurn: () => Ref.update(refreshes, (n) => n + 1),
        },
      });
      const exit = yield* Effect.gen(function* () {
        yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
          makeStartInput(
            ids,
            {
              events: Stream.never,
              startTurn: () => Ref.update(starts, (n) => n + 1),
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
            scenario === "start-guard"
              ? { shouldStartProviderTurn: () => Effect.succeed(false) }
              : undefined,
          ),
        );
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(yield* Ref.get(starts), 0);
      if (scenario === "interruption") {
        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
        assert.equal(yield* Ref.get(guarded), 0);
        return;
      }
      assert.isTrue(Exit.isSuccess(exit));
      if (scenario === "start-guard") {
        assert.equal(yield* Ref.get(guarded), 0);
        return;
      }
      assert.equal(yield* Ref.get(guarded), 1);
      if (scenario === "stale-attempt") {
        assert.equal(yield* Ref.get(refreshes), 0);
        return;
      }
      assert.equal(yield* Ref.get(refreshes), 1);
      const events = yield* Ref.get(writes);
      assert.deepEqual(
        events
          .filter(
            (e) =>
              e.type === "run.updated" ||
              e.type === "run-attempt.updated" ||
              e.type === "node.updated",
          )
          .map((e) => e.payload.status),
        ["failed", "failed", "failed"],
      );
      assert.isDefined(
        events.find((e) => e.type === "turn-item.updated" && e.payload.type === "error"),
      );
    }),
);

it.effect("ingests new member threads of an owned child after the root turn terminalizes", () =>
  Effect.gen(function* () {
    const ids = scenarioIds("late-member");
    const memberId = ThreadId.make("thread:late-member:member");
    const childPt = ProviderThreadId.make("pt:late-member:child");
    const childTurn = ProviderTurnId.make("turn:late-member:child");
    const childNode = NodeId.make("node:late-member:child");
    const done = yield* Deferred.make<void>();
    const order = yield* Ref.make<ReadonlyArray<string>>([]);
    const origins = yield* Ref.make<ReadonlyArray<readonly [string, unknown, unknown]>>([]);
    const requests = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeRunExecutionLayer({
      turnAnalytics: {
        runStarted: (i) => Ref.update(requests, (c) => [...c, `started:${i.runId}`]),
        turnCompleted: () => Effect.void,
        runSettled: (i) =>
          Ref.update(requests, (c) => [
            ...c,
            `settled:${i.runId}:${i.status}:children=${i.childrenRunning}`,
          ]),
      },
      eventSink: {
        write: () => Effect.succeed([]),
        writeWithEffects: (i) =>
          (i.events.some((e) => e.type === "run.updated" && e.runId === ids.runId)
            ? Ref.update(order, (c) => [...c, "root-finalized"])
            : Effect.void
          ).pipe(Effect.as([])),
        writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
      },
      ingestor: {
        ingestNormalized: (input) =>
          Effect.gen(function* () {
            yield* Ref.update(origins, (c) => [
              ...c,
              [
                input.event.type,
                input.analyticsContext?.origin,
                input.analyticsContext?.segment,
              ] as const,
            ]);
            if (input.event.type === "app_thread.created" && input.event.appThread.id === memberId)
              yield* Ref.update(order, (c) => [...c, "member-thread"]);
            if (
              input.event.type === "message.updated" &&
              input.event.message.threadId === memberId
            ) {
              yield* Ref.update(order, (c) => [...c, "child-message"]);
              yield* Deferred.succeed(done, undefined).pipe(Effect.ignore);
            }
            return [];
          }),
      },
    });
    const events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
      childCreated(ids),
      {
        type: "provider_thread.updated",
        driver,
        providerThread: { id: childPt, appThreadId: ids.childThreadId },
      } as ProviderAdapter.ProviderAdapterV2Event,
      {
        type: "subagent.updated",
        driver,
        subagent: {
          ...subagentRow(ids),
          workflow: {
            phases: [],
            agents: [{ index: 0, label: "Reviewer", state: "running", childThreadId: memberId }],
          },
        },
      },
      {
        type: "provider_turn.updated",
        driver,
        threadId: ids.childThreadId,
        providerTurn: {
          id: childTurn,
          providerThreadId: childPt,
          nodeId: childNode,
          runAttemptId: null,
          status: "running",
        },
      } as ProviderAdapter.ProviderAdapterV2Event,
      rootTerminal(ids, "completed"),
      {
        type: "app_thread.created",
        driver,
        appThread: {
          id: memberId,
          lineage: {
            parentThreadId: ids.childThreadId,
            relationshipToParent: "subagent",
            rootThreadId: ids.threadId,
          },
        },
      } as ProviderAdapter.ProviderAdapterV2Event,
      msgEv("m:late-member:child", memberId, null, "Hello.", false),
      {
        type: "provider_turn.updated",
        driver,
        threadId: ids.childThreadId,
        providerTurn: {
          id: childTurn,
          providerThreadId: childPt,
          nodeId: childNode,
          runAttemptId: null,
          status: "completed",
        },
      } as ProviderAdapter.ProviderAdapterV2Event,
      subagentEv(ids, "completed"),
    ];
    yield* Effect.gen(function* () {
      yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
        makeStartInput(
          ids,
          {
            events: Stream.fromIterable(events),
            startTurn: () => Effect.void,
          } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
          {
            attempt: {
              id: ids.attemptId,
              providerTurnId: ids.rootProviderTurnId,
              reason: "initial",
            } as OrchestrationV2RunAttempt,
          },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(
      Option.isSome(yield* Deferred.await(done).pipe(Effect.timeoutOption("2 seconds"))),
    );
    assert.deepEqual(yield* Ref.get(order), ["root-finalized", "member-thread", "child-message"]);
    assert.deepEqual(
      (yield* Ref.get(origins)).find(([t]) => t === "provider_turn.updated"),
      [
        "provider_turn.updated",
        { createdBy: "agent", creationSource: "provider", scheduled: false, subagent: true },
        "native_child",
      ],
    );
    assert.deepEqual(yield* Ref.get(requests), [
      `started:${ids.runId}`,
      `settled:${ids.runId}:completed:children=true`,
    ]);
  }),
);

function runBackgroundScenario(
  key: string,
  makeEvents: (
    ids: BackgroundScenarioIds,
  ) =>
    | ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>
    | Stream.Stream<ProviderAdapter.ProviderAdapterV2Event>,
  opts?: {
    readonly onIngest?: (
      e: ProviderAdapter.ProviderAdapterV2Event,
      write: { readonly inSharedCommit: boolean },
    ) => Effect.Effect<void>;
    readonly batched?: boolean;
    readonly onSharedCommit?: Effect.Effect<void>;
    readonly keepOpen?: boolean;
    readonly hasPending?: (pt: OrchestrationV2ProviderThread) => Effect.Effect<boolean>;
    readonly loadInherited?: () => Effect.Effect<
      ReadonlyArray<{ readonly id: TurnItemId; readonly runId: RunId }>
    >;
    readonly onConsumed?: Effect.Effect<void>;
    readonly ownerLost?: boolean;
    readonly onFinalized?: (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) => Effect.Effect<void>;
  },
) {
  return Effect.gen(function* () {
    const ids = scenarioIds(key);
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const done = yield* Deferred.make<void>();
    let inSharedCommit = false;
    const coordinator =
      opts?.batched === true
        ? yield* ProviderCommitBatch.make(
            (work) =>
              Effect.suspend(() => {
                inSharedCommit = true;
                return Effect.andThen(opts.onSharedCommit ?? Effect.void, work);
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inSharedCommit = false;
                  }),
                ),
              ),
            true,
          )
        : undefined;
    const layer = makeRunExecutionLayer({
      eventSink: {
        ...(coordinator === undefined
          ? {}
          : {
              consumeProviderEvents: (src, proc, after, canBatch, priority) =>
                coordinator.consume(
                  src,
                  proc,
                  after,
                  (ev) => (Effect.isEffect(canBatch) ? canBatch : canBatch(ev)),
                  priority,
                ),
            }),
        write: () => Effect.succeed([]),
        writeWithEffects: (i) =>
          (i.events.some((e) => e.type === "run.updated" && e.runId === ids.runId)
            ? Ref.update(observed, (c) => [...c, "root-finalized"]).pipe(
                Effect.andThen(opts?.onFinalized?.(i.events) ?? Effect.void),
              )
            : Effect.void
          ).pipe(Effect.as([])),
        writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
      },
      ingestor: {
        ingestNormalized: (input) => {
          const ev = input.event;
          const write = Effect.gen(function* () {
            yield* opts?.onIngest?.(ev, { inSharedCommit }) ?? Effect.void;
            if (ev.type === "turn_item.updated")
              yield* Ref.update(observed, (c) => [...c, `turn_item:${ev.turnItem.status}`]);
            if (ev.type === "subagent.updated")
              yield* Ref.update(observed, (c) => [...c, `subagent:${ev.subagent.status}`]);
            return ev.type === "provider_thread.updated" &&
              !(opts?.ownerLost && input.writeIfProviderThreadOwner !== undefined)
              ? [{} as OrchestrationV2StoredEvent]
              : [];
          });
          return coordinator === undefined ? write : coordinator.barrier(write);
        },
      },
    });
    yield* Effect.gen(function* () {
      const source = makeEvents(ids);
      const events = (Stream.isStream(source) ? source : Stream.fromIterable(source)).pipe(
        Stream.concat(Stream.fromEffect(opts?.onConsumed ?? Effect.void).pipe(Stream.drain)),
      );
      yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
        makeStartInput(
          ids,
          {
            events: Stream.empty,
            ...(opts?.hasPending === undefined
              ? {}
              : { hasPendingBackgroundWorkForThread: opts.hasPending }),
            subscribeEvents: Effect.succeed({
              events: opts?.keepOpen ? events.pipe(Stream.concat(Stream.never)) : events,
              close: Deferred.succeed(done, undefined),
            }),
            startTurn: () => Effect.void,
          } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
          opts?.loadInherited === undefined
            ? undefined
            : { loadInheritedBackgroundTurnItems: opts.loadInherited },
        ),
      );
      yield* Deferred.await(done);
    }).pipe(Effect.provide(layer));
    return yield* Ref.get(observed);
  });
}

it.effect("drains queued child output after the root loses provider-thread ownership", () =>
  Effect.gen(function* () {
    const childEvents: Array<string> = [];
    yield* runBackgroundScenario(
      "queued-child-output",
      (ids) => {
        const childPt = ProviderThreadId.make("pt:queued-child:child");
        const snap = (child: boolean, pending: boolean): ProviderAdapter.ProviderAdapterV2Event =>
          ({
            type: "provider_thread.updated",
            driver,
            providerThread: {
              id: child ? childPt : ids.providerThreadId,
              appThreadId: child ? ids.childThreadId : ids.threadId,
              pendingBackgroundTasks: [],
            },
            pendingBackgroundWork: pending,
          }) as unknown as ProviderAdapter.ProviderAdapterV2Event;
        const cTurn = (status: "running" | "completed"): ProviderAdapter.ProviderAdapterV2Event =>
          ({
            type: "provider_turn.updated",
            driver,
            threadId: ids.childThreadId,
            providerTurn: {
              id: ProviderTurnId.make("t:qc:c"),
              providerThreadId: childPt,
              runAttemptId: null,
              ordinal: 2,
              status,
            },
          }) as ProviderAdapter.ProviderAdapterV2Event;
        return [
          childCreated(ids),
          snap(false, true),
          snap(true, true),
          subagentEv(ids, "running"),
          rootTerminal(ids, "completed"),
          snap(false, true),
          subagentEv(ids, "completed"),
          cTurn("running"),
          msgEv("m:qc:1", ids.childThreadId, null, "GRANDCHILD_OK", false),
          cTurn("completed"),
          snap(true, false),
          snap(false, false),
          msgEv("m:qc:2", ids.childThreadId, null, "after-drain", false),
        ];
      },
      {
        keepOpen: true,
        hasPending: () => Effect.succeed(false),
        ownerLost: true,
        onIngest: (e) =>
          Effect.sync(() => {
            if (e.type === "provider_turn.updated") childEvents.push(e.providerTurn.status);
            if (e.type === "message.updated") childEvents.push(e.message.text);
          }),
      },
    );
    assert.deepEqual(childEvents, ["running", "GRANDCHILD_OK", "completed"]);
  }),
);

it.effect("keeps ingesting until queued background work clears after the probe goes idle", () =>
  Effect.gen(function* () {
    const pending = yield* Ref.make(true);
    const consumed = yield* Deferred.make<void>();
    const result = yield* Effect.raceFirst(
      runBackgroundScenario(
        "queued-bg",
        (ids) => {
          const childPt = ProviderThreadId.make(`${ids.providerThreadId}:child`);
          const childTurn = ProviderTurnId.make(`${ids.rootProviderTurnId}:child`);
          const linked = {
            type: "subagent.updated" as const,
            driver,
            subagent: { ...subagentRow(ids), providerThreadId: childPt },
          };
          const bw = (
            providerTurnId: ProviderTurnId,
            p: boolean,
          ): ProviderAdapter.ProviderAdapterV2Event => ({
            type: "background_work.updated",
            driver,
            providerTurnId,
            pending: p,
          });
          return [
            childCreated(ids),
            linked,
            {
              type: "provider_turn.updated",
              driver,
              threadId: ids.childThreadId,
              providerTurn: {
                id: childTurn,
                providerThreadId: childPt,
                runAttemptId: null,
                status: "completed",
              },
            } as ProviderAdapter.ProviderAdapterV2Event,
            bw(childTurn, true),
            bw(ids.rootProviderTurnId, true),
            rootTerminal(ids, "completed"),
            { ...linked, subagent: { ...linked.subagent, runId: RunId.make("run:replacement") } },
            turnItemEv(
              ids.threadId,
              ids.itemId,
              ids.runId,
              ids.rootProviderTurnId,
              "dynamic_tool",
              "completed",
              1,
            ),
            bw(ids.rootProviderTurnId, false),
          ];
        },
        {
          keepOpen: true,
          hasPending: () => Ref.get(pending),
          onFinalized: () => Ref.set(pending, false),
          onConsumed: Deferred.succeed(consumed, undefined).pipe(Effect.asVoid),
        },
      ).pipe(Effect.asSome),
      Deferred.await(consumed).pipe(Effect.as(Option.none())),
    );
    assert.deepEqual(
      result,
      Option.some(["subagent:running", "root-finalized", "turn_item:completed"]),
    );
  }),
);

it.effect("keeps ingesting while the last stored root snapshot reports pending work", () =>
  Effect.gen(function* () {
    const consumed = yield* Deferred.make<void>();
    const result = yield* Effect.raceFirst(
      runBackgroundScenario(
        "root-snap",
        (ids) => {
          const snap = (p: boolean): ProviderAdapter.ProviderAdapterV2Event =>
            ({
              type: "provider_thread.updated",
              driver,
              providerThread: { id: ids.providerThreadId, appThreadId: ids.threadId },
              pendingBackgroundWork: p,
            }) as ProviderAdapter.ProviderAdapterV2Event;
          return [
            snap(true),
            rootTerminal(ids, "completed"),
            turnItemEv(
              ids.threadId,
              ids.itemId,
              ids.runId,
              ids.rootProviderTurnId,
              "dynamic_tool",
              "completed",
              1,
            ),
            snap(false),
          ];
        },
        {
          keepOpen: true,
          hasPending: () => Effect.succeed(false),
          onConsumed: Deferred.succeed(consumed, undefined).pipe(Effect.asVoid),
        },
      ).pipe(Effect.asSome),
      Deferred.await(consumed).pipe(Effect.as(Option.none())),
    );
    assert.deepEqual(result, Option.some(["root-finalized", "turn_item:completed"]));
  }),
);

it.effect("keeps ingesting a child thread's late background item completion", () =>
  Effect.gen(function* () {
    assert.deepEqual(
      yield* runBackgroundScenario("bg-child-item", (ids) => [
        childCreated(ids),
        subagentEv(ids, "running"),
        turnItemEv(
          ids.childThreadId,
          ids.childItemId,
          null,
          null,
          "command_execution",
          "running",
          1,
        ),
        rootTerminal(ids, "completed"),
        subagentEv(ids, "completed"),
        turnItemEv(
          ids.childThreadId,
          ids.childItemId,
          null,
          null,
          "command_execution",
          "completed",
          2,
        ),
      ]),
      [
        "subagent:running",
        "turn_item:running",
        "root-finalized",
        "subagent:completed",
        "turn_item:completed",
      ],
    );
  }),
);

it.effect("releases a settled run when its live child transfers to another run", () =>
  Effect.gen(function* () {
    const consumed = yield* Deferred.make<void>();
    const result = yield* Effect.raceFirst(
      runBackgroundScenario(
        "child-transfer",
        (ids) => {
          const linked = { type: "subagent.updated" as const, driver, subagent: subagentRow(ids) };
          return [
            childCreated(ids),
            linked,
            {
              ...linked,
              subagent: {
                ...linked.subagent,
                id: NodeId.make("n:ct:nested"),
                threadId: ids.childThreadId,
                runId: null,
                childThreadId: null,
              },
            },
            turnItemEv(
              ids.childThreadId,
              ids.childItemId,
              null,
              null,
              "command_execution",
              "running",
              1,
            ),
            rootTerminal(ids, "completed"),
            { ...linked, subagent: { ...linked.subagent, runId: RunId.make("run:replacement") } },
          ];
        },
        { keepOpen: true, onConsumed: Deferred.succeed(consumed, undefined).pipe(Effect.asVoid) },
      ).pipe(Effect.asSome),
      Deferred.await(consumed).pipe(Effect.as(Option.none())),
    );
    assert.deepEqual(
      result,
      Option.some(["subagent:running", "subagent:running", "turn_item:running", "root-finalized"]),
    );
  }),
);

it.effect("does not pin ingestion on background items when the root turn is interrupted", () =>
  Effect.gen(function* () {
    assert.deepEqual(
      yield* runBackgroundScenario("bg-interrupted", (ids) => [
        turnItemEv(
          ids.threadId,
          ids.itemId,
          ids.runId,
          ids.rootProviderTurnId,
          "command_execution",
          "running",
          1,
        ),
        rootTerminal(ids, "interrupted"),
        turnItemEv(
          ids.threadId,
          ids.itemId,
          ids.runId,
          ids.rootProviderTurnId,
          "command_execution",
          "completed",
          2,
        ),
      ]),
      ["turn_item:running", "root-finalized"],
    );
  }),
);

it.effect("seeds inherited background items before their next update", () =>
  Effect.gen(function* () {
    const prior = RunId.make("run:inh-seed:prior");
    assert.deepEqual(
      yield* runBackgroundScenario(
        "inh-seed",
        (ids) => [
          rootTerminal(ids, "completed"),
          turnItemEv(
            ids.threadId,
            ids.itemId,
            prior,
            ids.rootProviderTurnId,
            "subagent",
            "completed",
            1,
          ),
        ],
        {
          loadInherited: () =>
            Effect.succeed([{ id: TurnItemId.make("turn-item:inh-seed"), runId: prior }]),
        },
      ),
      ["root-finalized", "turn_item:completed"],
    );
  }),
);

it.effect(
  "cascade-terminalizes run-owned subagent rows on interrupt before root finalization",
  () =>
    Effect.gen(function* () {
      const ids = scenarioIds("cascade");
      const memberId = ThreadId.make("thread:cascade:member");
      const unrelatedId = ThreadId.make("thread:cascade:unrelated");
      const written = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const ingested = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>>([]);
      const done = yield* Deferred.make<void>();
      const layer = makeRunExecutionLayer({
        eventSink: {
          write: () => Effect.succeed([]),
          writeWithEffects: (i) =>
            Ref.update(written, (c) => [...c, ...i.events]).pipe(Effect.as([])),
          writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
        },
        ingestor: {
          ingestNormalized: (i) => Ref.update(ingested, (c) => [...c, i.event]).pipe(Effect.as([])),
        },
      });
      const sub = subagentRow(ids);
      const subItem = subagentItemRow(ids);
      const subNode = subagentNodeRow(ids);
      const childNode = childRootNodeRow(ids);
      const childCmd = childItemRow(ids, "command_execution");
      const suppressed = childItemRow(
        { ...ids, childItemId: TurnItemId.make("ti:cascade:suppressed") },
        "assistant_message",
      );
      const member = {
        ...sub,
        id: NodeId.make("n:cascade:member"),
        threadId: ids.childThreadId,
        runId: null,
        parentNodeId: childNode.id,
        childThreadId: memberId,
      };
      const foreign = {
        ...member,
        id: NodeId.make("n:cascade:foreign"),
        runId: RunId.make("r:cascade:foreign"),
        childThreadId: unrelatedId,
      };
      const memberRoot = {
        ...childNode,
        id: NodeId.make("n:cascade:member-root"),
        threadId: memberId,
        rootNodeId: NodeId.make("n:cascade:member-root"),
      };
      const unrelatedNode = {
        ...childNode,
        id: NodeId.make("n:cascade:unrelated"),
        threadId: unrelatedId,
        runId: ids.runId,
        rootNodeId: NodeId.make("n:cascade:unrelated"),
      };
      const unrelatedCmd = {
        ...childCmd,
        id: TurnItemId.make("ti:cascade:unrelated"),
        threadId: unrelatedId,
        nodeId: unrelatedNode.id,
      };
      const events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
        childCreated(ids),
        { type: "subagent.updated", driver, subagent: sub },
        { type: "node.updated", driver, node: subNode },
        { type: "node.updated", driver, node: childNode },
        { type: "node.updated", driver, node: unrelatedNode },
        { type: "turn_item.updated", driver, turnItem: subItem },
        { type: "turn_item.updated", driver, turnItem: childCmd },
        { type: "turn_item.updated", driver, turnItem: suppressed },
        { type: "turn_item.updated", driver, turnItem: unrelatedCmd },
        { type: "subagent.updated", driver, subagent: member },
        { type: "subagent.updated", driver, subagent: foreign },
        { type: "node.updated", driver, node: memberRoot },
        rootTerminal(ids, "interrupted"),
        {
          type: "subagent.updated",
          driver,
          subagent: { ...sub, status: "completed", result: "late", completedAt: sub.updatedAt },
        },
        {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...subItem,
            status: "completed",
            result: "late",
            completedAt: subItem.updatedAt,
          },
        },
        {
          type: "node.updated",
          driver,
          node: { ...childNode, status: "completed", completedAt: childNode.startedAt },
        },
      ];
      yield* Effect.gen(function* () {
        yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
          makeStartInput(
            ids,
            {
              events: Stream.empty,
              subscribeEvents: Effect.succeed({
                events: Stream.fromIterable(events),
                close: Deferred.succeed(done, undefined),
              }),
              startTurn: () => Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
            { relatedThreadIds: [unrelatedId, memberId] },
          ),
        );
        assert.isTrue(
          Option.isSome(yield* Deferred.await(done).pipe(Effect.timeoutOption("2 seconds"))),
        );
      }).pipe(Effect.provide(layer));
      const writtenEvents = yield* Ref.get(written);
      const runIdx = writtenEvents.findIndex((e) => e.type === "run.updated");
      assert.isAtLeast(runIdx, 0);
      assert.deepEqual(
        writtenEvents
          .filter((e) => e.type === "subagent.updated")
          .map((e) => [e.payload.id, e.payload.status]),
        [
          [sub.id, "interrupted"],
          [member.id, "interrupted"],
        ],
      );
      assert.isTrue(
        writtenEvents.some(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.id === subItem.id &&
            e.payload.status === "interrupted",
        ),
      );
      assert.isTrue(
        writtenEvents.some(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.id === childCmd.id &&
            e.payload.status === "interrupted" &&
            e.payload.runId === null,
        ),
      );
      assert.isTrue(
        writtenEvents.some(
          (e) =>
            e.type === "node.updated" &&
            e.payload.id === memberRoot.id &&
            e.payload.status === "interrupted",
        ),
      );
      assert.isFalse(
        writtenEvents.some(
          (e) =>
            e.payload &&
            "id" in e.payload &&
            (e.payload.id === foreign.id ||
              e.payload.id === unrelatedNode.id ||
              e.payload.id === unrelatedCmd.id ||
              e.payload.id === suppressed.id),
        ),
      );
      const cascadeIndexes = writtenEvents.flatMap((e, idx) =>
        (e.type === "subagent.updated" && e.payload.status === "interrupted") ||
        (e.type === "turn-item.updated" &&
          e.payload.status === "interrupted" &&
          (e.payload.type === "subagent" || e.payload.id === childCmd.id)) ||
        (e.type === "node.updated" &&
          e.payload.status === "interrupted" &&
          (e.payload.id === subNode.id || e.payload.id === childNode.id))
          ? [idx]
          : [],
      );
      assert.isTrue(cascadeIndexes.every((idx) => idx < runIdx));
      assert.isFalse(
        (yield* Ref.get(ingested)).some(
          (e) =>
            (e.type === "subagent.updated" && e.subagent.status === "completed") ||
            (e.type === "node.updated" && e.node.status === "completed"),
        ),
      );
    }),
);

it.effect("settles native subagents when a workspace handoff completes the root run", () =>
  Effect.gen(function* () {
    const ids = scenarioIds("ws-handoff");
    const written = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const done = yield* Deferred.make<void>();
    const layer = makeRunExecutionLayer({
      eventSink: {
        write: () => Effect.succeed([]),
        writeWithEffects: (i) =>
          Ref.update(written, (c) => [...c, ...i.events]).pipe(Effect.as([])),
        writeIfRunCurrent: (i) =>
          Ref.update(written, (c) => [...c, ...i.events]).pipe(
            Effect.as({ committed: true, storedEvents: [] }),
          ),
      },
    });
    const sub = subagentRow(ids);
    const subItem = subagentItemRow(ids);
    const subNode = subagentNodeRow(ids);
    const childNode = childRootNodeRow(ids);
    yield* Effect.gen(function* () {
      yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
        makeStartInput(
          ids,
          {
            events: Stream.empty,
            subscribeEvents: Effect.succeed({
              events: Stream.concat(
                Stream.fromIterable([
                  childCreated(ids),
                  { type: "subagent.updated", driver, subagent: sub },
                  { type: "node.updated", driver, node: subNode },
                  { type: "node.updated", driver, node: childNode },
                  { type: "turn_item.updated", driver, turnItem: subItem },
                  rootTerminal(ids, "interrupted"),
                ]),
                Stream.never,
              ),
              close: Deferred.succeed(done, undefined),
            }),
            startTurn: () => Effect.void,
          } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
          {
            shouldFinalizeRun: () => Effect.succeed(true),
            hasWorkspaceMoved: () => Effect.succeed(true),
          },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(
      Option.isSome(yield* Deferred.await(done).pipe(Effect.timeoutOption("2 seconds"))),
    );
    const evs = yield* Ref.get(written);
    const statusOf = (type: OrchestrationV2DomainEvent["type"], id: string) =>
      evs.flatMap((e) =>
        e.type === type && (e.payload as { readonly id: string }).id === id
          ? [(e.payload as { readonly status: string }).status]
          : [],
      );
    assert.deepEqual(
      [
        statusOf("subagent.updated", sub.id),
        statusOf("turn-item.updated", subItem.id),
        statusOf("node.updated", subNode.id),
        statusOf("node.updated", childNode.id),
        statusOf("run.updated", ids.runId),
      ],
      [["interrupted"], ["interrupted"], ["interrupted"], ["interrupted"], ["completed"]],
    );
    assert.isFalse(
      evs.some((e) => e.type === "turn-item.updated" && e.payload.type === "run_interrupt_result"),
    );
  }),
);

function captureTermination(input: {
  readonly key: string;
  readonly shouldFinalizeRun: () => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  readonly rejectTerminalWrite?: boolean;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined>;
  readonly hasPending?: ProviderAdapter.ProviderAdapterV2SessionRuntime["hasPendingBackgroundWorkForThread"];
  readonly seedOpenSubagent?: boolean;
  readonly events?: (
    ids: BackgroundScenarioIds,
  ) => Stream.Stream<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterV2Error
  >;
  readonly startTurn?: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"];
  readonly interruptTurn?: ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"];
  readonly initialProviderTurnId?: ProviderTurnId | null;
  readonly refreshAfterTurn?: Effect.Effect<void>;
  readonly shouldStartProviderTurn?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["shouldStartProviderTurn"];
  readonly appContext?: ReturnType<McpAppModelContext.McpAppModelContext["Service"]["forThread"]>;
  readonly ingestNormalized?: ProviderEventIngestor.ProviderEventIngestorV2["Service"]["ingestNormalized"];
  readonly beforeTerminalWrite?: (
    request: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0],
  ) => Effect.Effect<boolean, EventSink.EventSinkV2Error>;
  readonly settleStored?: (
    work: RunExecutionService.UnsettledWork,
  ) => RunExecutionService.UnsettledWork;
}) {
  return Effect.gen(function* () {
    const ids = scenarioIds(input.key);
    const stored = {
      subagents: new Map<string, OrchestrationV2Subagent>(),
      nodes: new Map<string, OrchestrationV2ExecutionNode>(),
      turnItems: new Map<string, OrchestrationV2TurnItem>(),
    };
    const written = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>([]);
    const finalEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const submitted = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const committed = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const done = yield* Deferred.make<void>();
    const capture = (evs: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        yield* Ref.update(finalEvents, (c) => [...c, ...evs]);
        for (const e of evs) {
          if (e.type === "turn-item.updated") yield* Ref.update(written, (c) => [...c, e.payload]);
          if (e.type === "run.updated")
            yield* Ref.update(observed, (c) => [...c, `run:${e.payload.status}`]);
        }
      });
    const layer = makeRunExecutionLayer({
      mcpAppModelContext: {
        forThread: () => input.appContext ?? Effect.succeed([]),
        record: () => Effect.void,
        clearThread: () => Effect.void,
      } as unknown as McpAppModelContext.McpAppModelContext["Service"],
      eventSink: {
        write: (p) =>
          Effect.forEach(
            p.events,
            (e) =>
              e.type === "turn-item.updated"
                ? Ref.update(written, (c) => [...c, e.payload])
                : Effect.void,
            { discard: true },
          ).pipe(Effect.as([])),
        writeWithEffects: (p) =>
          Ref.update(submitted, (c) => [...c, ...p.effects]).pipe(
            Effect.andThen(Ref.update(committed, (c) => [...c, ...p.effects])),
            Effect.andThen(capture(p.events)),
            Effect.as([]),
          ),
        writeIfRunCurrent: (p) =>
          Effect.gen(function* () {
            const effects = p.effects ?? [];
            yield* Ref.update(submitted, (c) => [...c, ...effects]);
            if (
              input.rejectTerminalWrite ||
              (input.beforeTerminalWrite !== undefined && !(yield* input.beforeTerminalWrite(p)))
            )
              return { committed: false, storedEvents: [] };
            yield* Ref.update(committed, (c) => [...c, ...effects]);
            yield* capture(p.events);
            return { committed: true, storedEvents: [] };
          }),
        writeIfSubagentUnchanged: (p) =>
          stored.subagents.get(p.expected.id) === p.expected
            ? capture(p.events).pipe(Effect.as({ committed: true, storedEvents: [] }))
            : Effect.succeed({ committed: false, storedEvents: [] }),
        writeIfTurnItemUnchanged: (p) =>
          stored.turnItems.get(p.expected.id) === p.expected
            ? capture(p.events).pipe(Effect.as({ committed: true, storedEvents: [] }))
            : Effect.succeed({ committed: false, storedEvents: [] }),
      },
      ingestor: {
        ingestNormalized: (req) =>
          Effect.sync(() => {
            if (req.event.type === "subagent.updated")
              stored.subagents.set(req.event.subagent.id, req.event.subagent);
            if (req.event.type === "node.updated")
              stored.nodes.set(req.event.node.id, req.event.node);
            if (req.event.type === "turn_item.updated")
              stored.turnItems.set(req.event.turnItem.id, req.event.turnItem);
          }).pipe(Effect.andThen(input.ingestNormalized?.(req) ?? Effect.succeed([]))),
      },
      finalizationObserver: {
        refresh: () => Effect.void,
        refreshRepositories: () => Effect.void,
        refreshAfterTurn: () =>
          Ref.update(observed, (c) => [...c, "pull-requests-refreshed"]).pipe(
            Effect.andThen(input.refreshAfterTurn ?? Effect.void),
          ),
      },
    });
    yield* Effect.gen(function* () {
      yield* (yield* RunExecutionService.RunExecutionServiceV2).startRootRun(
        makeStartInput(
          ids,
          {
            driver,
            events: Stream.empty,
            subscribeEvents: Effect.succeed({
              events:
                input.events?.(ids) ??
                Stream.fromIterable([
                  ...(input.seedOpenSubagent
                    ? [
                        { type: "subagent.updated" as const, driver, subagent: subagentRow(ids) },
                        { type: "node.updated" as const, driver, node: subagentNodeRow(ids) },
                        {
                          type: "turn_item.updated" as const,
                          driver,
                          turnItem: subagentItemRow(ids),
                        },
                      ]
                    : []),
                  rootTerminal(ids, "interrupted"),
                ]),
              close: Deferred.succeed(done, undefined),
            }),
            startTurn: input.startTurn ?? (() => Effect.void),
            interruptTurn: input.interruptTurn ?? (() => Effect.void),
            hasPendingBackgroundWorkForThread: input.hasPending,
          } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
          {
            rootNode: {
              id: ids.rootNodeId,
              providerTurnId: ids.rootProviderTurnId,
            } as OrchestrationV2ExecutionNode,
            attempt: {
              id: ids.attemptId,
              providerTurnId:
                input.initialProviderTurnId === undefined
                  ? ids.rootProviderTurnId
                  : input.initialProviderTurnId,
            } as OrchestrationV2RunAttempt,
            shouldFinalizeRun: input.shouldFinalizeRun,
            loadUnsettledWork: (tId) =>
              Effect.sync(() => {
                const work = {
                  subagents: [...stored.subagents.values()].filter((r) => r.threadId === tId),
                  nodes: [...stored.nodes.values()].filter((r) => r.threadId === tId),
                  turnItems: [...stored.turnItems.values()].filter((r) => r.threadId === tId),
                };
                return input.settleStored?.(work) ?? work;
              }),
            ...(input.loadRunInterruptReason === undefined
              ? {}
              : { loadRunInterruptReason: input.loadRunInterruptReason }),
            ...(input.shouldStartProviderTurn === undefined
              ? {}
              : { shouldStartProviderTurn: input.shouldStartProviderTurn }),
            ...(input.hasUnpairedRunInterruptRequest === undefined
              ? {}
              : { hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest }),
          },
        ),
      );
      yield* Deferred.await(done);
    }).pipe(Effect.provide(layer));
    return {
      written: yield* Ref.get(written),
      finalEvents: yield* Ref.get(finalEvents),
      observed: yield* Ref.get(observed),
      submittedEffects: yield* Ref.get(submitted),
      committedEffects: yield* Ref.get(committed),
    };
  });
}

it.effect("handles termination guards, stop reasons, PR refreshes, and start rejections", () =>
  Effect.gen(function* () {
    const sup = yield* captureTermination({
      key: "steer-supersede",
      shouldFinalizeRun: () => Effect.succeed(false),
      seedOpenSubagent: true,
    });
    assert.deepEqual([sup.written, sup.observed], [[], []]);
    const stopSup = yield* captureTermination({
      key: "stop-supersede",
      shouldFinalizeRun: () => Effect.succeed(false),
      hasUnpairedRunInterruptRequest: () => Effect.succeed(true),
    });
    assert.deepEqual(
      [stopSup.written.map((i) => i.type), stopSup.observed],
      [["run_interrupt_result"], ["pull-requests-refreshed"]],
    );
    const gap = yield* captureTermination({
      key: "stop-gap",
      shouldFinalizeRun: () => Effect.succeed(true),
      rejectTerminalWrite: true,
    });
    assert.deepEqual(
      [
        gap.written,
        gap.observed,
        gap.submittedEffects.map((e) => e.request.type),
        gap.committedEffects,
      ],
      [[], [], ["checkpoint.capture"], []],
    );
    const hard = yield* captureTermination({
      key: "hard-stop",
      shouldFinalizeRun: () => Effect.succeed(true),
      loadRunInterruptReason: () => Effect.succeed("Stopped by the user"),
      events: (ids) =>
        Stream.make({ ...rootTerminal(ids, "interrupted"), reason: "preCompact hook" }),
    });
    assert.equal(
      hard.written[0]?.type === "run_interrupt_result" ? hard.written[0].message : undefined,
      "Stopped by the user",
    );
    assert.deepEqual(
      hard.committedEffects.map((e) => e.request.type),
      ["checkpoint.capture"],
    );
    const prAux = yield* captureTermination({
      key: "pr-aux",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) =>
        Stream.fromIterable([
          rootTerminal({ ...ids, rootProviderTurnId: ProviderTurnId.make("t:child") }, "completed"),
          rootTerminal(
            { ...ids, rootProviderTurnId: ProviderTurnId.make("t:prev") },
            "interrupted",
          ),
          rootTerminal(ids, "cancelled"),
        ]),
    });
    assert.deepEqual(prAux.observed, ["run:cancelled", "pull-requests-refreshed"]);
    const prErr = yield* captureTermination({
      key: "pr-err",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: () =>
        Stream.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver,
            providerSessionId: ProviderSessionId.make("s:err"),
            cause: "exited",
          }),
        ),
    });
    assert.deepEqual(
      [prErr.observed, prErr.written.map((i) => i.type)],
      [["run:failed", "pull-requests-refreshed"], ["error"]],
    );
    const rej = "goal objective must be at most 4000 characters";
    const inpRej = yield* captureTermination({
      key: "input-rejected",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: () => Stream.never,
      startTurn: (i) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: i.threadId,
            providerThreadId: i.providerThread.id,
            runId: i.runId,
            cause: new CodexAppServerRequestError({
              code: -32600,
              errorMessage: rej,
              method: "thread/goal/set",
            }),
          }),
        ),
    });
    assert.deepEqual(inpRej.observed, ["run:failed", "pull-requests-refreshed"]);
    assert.include(inpRej.written.find((i) => i.type === "error")?.failure.message ?? "", rej);
  }),
);

it.effect.each(["failure", "defect", "interrupt-failure", "ownership-lost"] as const)(
  "stops the live provider and background work before settling an ingestion %s",
  (mode) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const bgRunning = yield* Ref.make(true);
      const bgAtFinalize = yield* Ref.make<boolean | null>(null);
      const interrupts = yield* Ref.make(0);
      const ids = scenarioIds(`ing-${mode}`);
      const r = yield* captureTermination({
        key: `ing-${mode}`,
        initialProviderTurnId: null,
        rejectTerminalWrite: mode === "ownership-lost",
        shouldFinalizeRun: () => Effect.succeed(true),
        startTurn: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(stopped))),
        events: () =>
          Stream.unwrap(Deferred.await(started).pipe(Effect.as(Stream.make(rootTurnRunning(ids))))),
        ingestNormalized: () => {
          const err = new ProviderEventIngestor.ProviderEventPublishError({
            providerSessionId: ProviderSessionId.make(`s:${mode}`),
            eventCount: 1,
            cause: toPersistenceSqlError("append")(
              new SqlError({
                reason: classifySqliteError(
                  Object.assign(new Error("unable to open database file"), { errcode: 14 }),
                ),
              }),
            ),
          });
          return mode === "defect" ? Effect.die(err) : Effect.fail(err);
        },
        interruptTurn: (input) =>
          Ref.update(interrupts, (n) => n + 1).pipe(
            Effect.andThen(
              input.requestRuntimeRestart && mode !== "interrupt-failure"
                ? Ref.set(bgRunning, false)
                : Effect.void,
            ),
            Effect.andThen(Deferred.succeed(stopped, undefined)),
            Effect.andThen(
              mode === "interrupt-failure"
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterInterruptError({
                      driver,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: input.providerTurnId,
                      cause: "exited",
                    }),
                  )
                : Effect.void,
            ),
          ),
        beforeTerminalWrite: () =>
          Effect.gen(function* () {
            assert.equal(yield* Ref.get(interrupts), 1);
            yield* Ref.set(bgAtFinalize, yield* Ref.get(bgRunning));
            return true;
          }),
      });
      if (mode === "ownership-lost") {
        assert.deepEqual(r.finalEvents, []);
        return;
      }
      assert.equal(yield* Ref.get(bgAtFinalize), mode === "interrupt-failure");
      assert.deepEqual(r.observed, ["run:failed", "pull-requests-refreshed"]);
      assert.include(
        r.written.find((i) => i.type === "error")?.failure.message ?? "",
        "(SQLITE_CANTOPEN)",
      );
      const repaired = r.finalEvents.find((e) => e.type === "provider-turn.updated");
      if (mode === "interrupt-failure") assert.isUndefined(repaired);
      else assert.equal(repaired?.payload.status, "interrupted");
    }),
);

it.effect(
  "ends running root commands, handles released interrupt and stream exits, and skips settled start",
  () =>
    Effect.gen(function* () {
      const cmdIds = scenarioIds("stream-err-cmd");
      const cmd = yield* captureTermination({
        key: "stream-err-cmd",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (i) =>
          Stream.make(
            rootTurnRunning(i),
            turnItemEv(
              i.threadId,
              i.itemId,
              i.runId,
              i.rootProviderTurnId,
              "command_execution",
              "running",
              1,
            ),
          ).pipe(
            Stream.concat(
              Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make("s:cmd"),
                  cause: "exited",
                }),
              ),
            ),
          ),
        interruptTurn: (input) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterInterruptError({
              driver,
              providerThreadId: input.providerThread.id,
              providerTurnId: input.providerTurnId,
              cause: "exited",
            }),
          ),
      });
      assert.deepEqual(cmd.observed, ["run:failed", "pull-requests-refreshed"]);
      assert.isDefined(cmd.written.find((i) => i.id === cmdIds.itemId && i.status !== "running"));
      const rel = yield* captureTermination({
        key: "rel-int",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (i) =>
          Stream.make(rootTurnRunning(i)).pipe(
            Stream.concat(
              Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make("s:rel-int"),
                  raisedByChe: true,
                  cause: "sign-in changed",
                }),
              ),
            ),
          ),
        interruptTurn: () => Effect.interrupt,
      });
      assert.deepEqual(rel.observed, ["run:failed", "pull-requests-refreshed"]);
      assert.isTrue(rel.finalEvents.some((e) => e.type === "run.updated"));
      const noTerm = yield* captureTermination({
        key: "end-no-term",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: () => Stream.empty,
      });
      assert.deepEqual(
        [
          noTerm.observed,
          noTerm.finalEvents.find((e) => e.type === "provider-thread.updated")?.payload.status,
        ],
        [["run:failed", "pull-requests-refreshed"], "idle"],
      );
      const shut = yield* captureTermination({
        key: "end-shutdown",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: () => Stream.failCause(Cause.interrupt()),
      });
      assert.deepEqual([shut.written, shut.observed], [[], []]);
      const readStarted = yield* Deferred.make<void>();
      const runFailed = yield* Deferred.make<void>();
      const current = yield* Ref.make(true);
      const calls = yield* Ref.make(0);
      const race = yield* captureTermination({
        key: "ctx-race",
        shouldStartProviderTurn: () => Ref.get(current),
        shouldFinalizeRun: () => Ref.get(current),
        events: () => Stream.unwrap(Deferred.await(readStarted).pipe(Effect.as(Stream.empty))),
        appContext: Deferred.succeed(readStarted, undefined).pipe(
          Effect.andThen(Deferred.await(runFailed)),
          Effect.as([]),
        ),
        refreshAfterTurn: Ref.set(current, false).pipe(
          Effect.andThen(Deferred.succeed(runFailed, undefined)),
        ),
        startTurn: () => Ref.update(calls, (n) => n + 1),
      });
      assert.deepEqual(
        [race.observed, yield* Ref.get(calls)],
        [["run:failed", "pull-requests-refreshed"], 0],
      );
    }),
);

it.effect.each([
  { ended: true },
  { ended: false, raisedByChe: true },
  { ended: false, stopped: true },
] as const)(
  "ends a subagent that outlived its root when the provider stream fails (%o)",
  ({ ended, raisedByChe, stopped }) =>
    Effect.gen(function* () {
      const r = yield* captureTermination({
        key: "outlived-sub",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (ids) =>
          Stream.make(
            { type: "subagent.updated" as const, driver, subagent: subagentRow(ids) },
            { type: "turn_item.updated" as const, driver, turnItem: subagentItemRow(ids) },
            rootTerminal(ids, "completed"),
          ).pipe(
            Stream.concat(
              Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make("s:outlived"),
                  ...(raisedByChe === undefined ? {} : { raisedByChe }),
                  cause: "exited",
                }),
              ),
            ),
          ),
        ...(stopped
          ? {
              settleStored: (w) => ({
                ...w,
                subagents: w.subagents.map((s) => ({ ...s, status: "interrupted" })),
                turnItems: w.turnItems.map((i) => ({ ...i, status: "interrupted" })),
              }),
            }
          : {}),
      });
      assert.deepEqual(
        r.finalEvents.flatMap((e) =>
          e.type === "run.updated" ||
          e.type === "subagent.updated" ||
          e.type === "turn-item.updated"
            ? [`${e.type}:${e.payload.status}`]
            : [],
        ),
        ended
          ? ["run.updated:completed", "subagent.updated:failed", "turn-item.updated:failed"]
          : ["run.updated:completed"],
      );
    }),
);

it.effect("interrupts a provider turn that starts after Stop settled its attempt", () =>
  Effect.gen(function* () {
    const ids = scenarioIds("turn-after-stop");
    const stopped = yield* Ref.make(false);
    const accepted = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2InterruptInput>();
    yield* captureTermination({
      key: "turn-after-stop",
      initialProviderTurnId: null,
      shouldFinalizeRun: () => Ref.get(stopped).pipe(Effect.map((v) => !v)),
      shouldStartProviderTurn: () => Ref.get(stopped).pipe(Effect.map((v) => !v)),
      startTurn: () =>
        Ref.set(stopped, true).pipe(Effect.andThen(Deferred.succeed(accepted, undefined))),
      events: () =>
        Stream.unwrap(
          Deferred.await(accepted).pipe(
            Effect.as(
              Stream.make(rootTurnRunning(ids)).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    Deferred.await(interrupted).pipe(Effect.as(rootTerminal(ids, "interrupted"))),
                  ),
                ),
              ),
            ),
          ),
        ),
      interruptTurn: (i) => Deferred.succeed(interrupted, i).pipe(Effect.asVoid),
    });
    const call = yield* Deferred.await(interrupted);
    assert.deepEqual(
      [call.providerTurnId, call.providerThread.id],
      [ids.rootProviderTurnId, ids.providerThreadId],
    );
  }),
);

it.effect.each(["completed", "failed"] as const)(
  "persists a background-task roster clear that arrives after a %s turn",
  (status) =>
    Effect.gen(function* () {
      const pending = yield* Ref.make(true);
      const ingested = yield* Ref.make<Array<ProviderAdapter.ProviderAdapterV2Event>>([]);
      yield* captureTermination({
        key: `roster-${status}`,
        shouldFinalizeRun: () => Effect.succeed(true),
        hasPending: () => Ref.get(pending),
        events: (ids) => {
          const task: OrchestrationV2PendingBackgroundTask = { taskId: "build", kind: "command" };
          const roster = (has: boolean): ProviderAdapter.ProviderAdapterV2Event => ({
            type: "provider_thread.updated",
            driver,
            providerThread: {
              id: ids.providerThreadId,
              driver,
              appThreadId: ids.threadId,
              pendingBackgroundTasks: has ? [task] : [],
            } as unknown as OrchestrationV2ProviderThread,
          });
          return Stream.fromIterable([roster(true), rootTerminal(ids, status), roster(false)]);
        },
        beforeTerminalWrite: () => Ref.set(pending, false).pipe(Effect.as(true)),
        ingestNormalized: (i) =>
          Ref.update(ingested, (all) => [...all, i.event]).pipe(
            Effect.as(
              i.event.type === "provider_thread.updated" ? [{} as OrchestrationV2StoredEvent] : [],
            ),
          ),
      });
      assert.deepEqual(
        (yield* Ref.get(ingested))
          .flatMap((e) =>
            e.type === "provider_thread.updated" ? [e.providerThread.pendingBackgroundTasks] : [],
          )
          .at(-1),
        [],
      );
    }),
);

it.effect("keeps a failed root's still-running native children live while the run settles", () =>
  Effect.gen(function* () {
    const finalized = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const cTurn = (
      ids: BackgroundScenarioIds,
      status: "running" | "completed",
    ): ProviderAdapter.ProviderAdapterV2Event =>
      ({
        type: "provider_turn.updated",
        driver,
        threadId: ids.childThreadId,
        providerTurn: {
          id: ProviderTurnId.make(`${ids.rootProviderTurnId}:c`),
          providerThreadId: ProviderThreadId.make(`${ids.providerThreadId}:c`),
          nodeId: NodeId.make(`${ids.subagentNodeId}:child-root`),
          runAttemptId: null,
          status,
        },
      }) as ProviderAdapter.ProviderAdapterV2Event;
    const observed = yield* runBackgroundScenario(
      "fail-live-child",
      (ids) => [
        childCreated(ids),
        subagentEv(ids, "running"),
        cTurn(ids, "running"),
        { ...rootTerminal(ids, "failed"), childTurnsContinue: true },
        subagentEv(ids, "completed"),
        cTurn(ids, "completed"),
      ],
      { keepOpen: true, onFinalized: (e) => Ref.set(finalized, e) },
    );
    assert.deepEqual(observed, ["subagent:running", "root-finalized", "subagent:completed"]);
    assert.isFalse((yield* Ref.get(finalized)).some((e) => e.type === "subagent.updated"));
  }),
);

it.effect.each([false, true])(
  "delivers held text while an open-prompt provider idles (wakesEarly=%s)",
  (wakesEarly) =>
    Effect.gen(function* () {
      const key = `idle-para-${wakesEarly}`;
      const ids = scenarioIds(key);
      const q = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const delivered = yield* Ref.make<ReadonlyArray<string>>([]);
      const p1 = yield* Deferred.make<void>();
      const p2 = yield* Deferred.make<void>();
      const blockerStarted = yield* Deferred.make<void>();
      const releaseBlocker = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const chunk = (
        text: string,
        streaming: boolean,
      ): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> => [
        msgEv(`m:${key}`, ids.threadId, ids.runId, text, streaming),
        {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...childItemRow(ids, "assistant_message"),
            id: ids.itemId,
            threadId: ids.threadId,
            runId: ids.runId,
            nodeId: ids.rootNodeId,
            providerTurnId: ids.rootProviderTurnId,
            text,
            streaming,
          },
        },
      ];
      const fiber = yield* runBackgroundScenario(key, () => Stream.fromQueue(q), {
        batched: true,
        onIngest: (e, w) =>
          e.type === "message.updated" && e.message.text === "Other"
            ? Deferred.succeed(blockerStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseBlocker)),
              )
            : e.type === "message.updated" || e.type === "turn_item.updated"
              ? Effect.gen(function* () {
                  const payload = e.type === "message.updated" ? e.message : e.turnItem;
                  const text = "text" in payload ? payload.text : "";
                  const streaming = "streaming" in payload && payload.streaming;
                  yield* Ref.update(delivered, (c) => [
                    ...c,
                    `${e.type}:${streaming ? "streaming" : "final"}:${JSON.stringify(text)}${w.inSharedCommit ? " in commit" : ""}`,
                  ]);
                  if (e.type === "turn_item.updated") {
                    yield* Deferred.succeed(p1, undefined);
                    if (text === "First.\n\nWaiting on the build.\n\n")
                      yield* Deferred.succeed(p2, undefined);
                  }
                })
              : Effect.void,
      }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (d) => clock.sleep(wakesEarly ? Duration.subtract(d, Duration.millis(1)) : d),
        }),
        Effect.forkChild,
      );
      const last = Ref.get(delivered).pipe(Effect.map((s) => s.at(-1)));
      yield* Queue.offerAll(q, chunk("First.\n\nWaiting on the build", true));
      yield* Deferred.await(p1);
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(
        yield* last,
        'turn_item.updated:streaming:"First.\\n\\nWaiting on the build" in commit',
      );
      yield* Queue.offerAll(q, chunk("First.\n\nWaiting on the build.\n\nRunning", true));
      yield* Deferred.await(p2);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(
        yield* last,
        'turn_item.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\nRunning" in commit',
      );
      yield* Queue.offerAll(q, [
        ...chunk("First.\n\nWaiting on the build.\n\nRunning tests", true),
        msgEv(`m:${key}:blocker`, ids.threadId, ids.runId, "Other", false),
        ...chunk("First.\n\nWaiting on the build.\n\nRunning tests passed.", false),
      ]);
      yield* Deferred.await(blockerStarted);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(releaseBlocker, undefined);
      yield* Queue.offer(q, rootTerminal(ids, "completed"));
      yield* Fiber.join(fiber);
      assert.deepEqual((yield* Ref.get(delivered)).slice(-2), [
        'message.updated:final:"First.\\n\\nWaiting on the build.\\n\\nRunning tests passed." in commit',
        'turn_item.updated:final:"First.\\n\\nWaiting on the build.\\n\\nRunning tests passed." in commit',
      ]);
    }),
);

it.effect("keeps held text out of the shared commit for many tiny deltas", () =>
  Effect.gen(function* () {
    const key = "held-tiny";
    const ids = scenarioIds(key);
    const stored = yield* Ref.make<ReadonlyArray<string>>([]);
    const commits = yield* Ref.make(0);
    const final = `${"word ".repeat(400)}done.`;
    const reply = (
      text: string,
      streaming: boolean,
    ): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> => [
      {
        type: "node.updated",
        driver,
        node: {
          ...subagentNodeRow(ids),
          id: NodeId.make(`${ids.rootNodeId}:reply`),
          kind: "assistant_message",
          status: streaming ? "running" : "completed",
        },
      },
      msgEv(`m:${key}`, ids.threadId, ids.runId, text, streaming),
      {
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...childItemRow(ids, "assistant_message"),
          id: ids.itemId,
          threadId: ids.threadId,
          runId: ids.runId,
          nodeId: ids.rootNodeId,
          providerTurnId: ids.rootProviderTurnId,
          text,
          streaming,
          status: streaming ? "running" : "completed",
        },
      },
    ];
    const observed = yield* runBackgroundScenario(
      key,
      () => [
        ...Array.from({ length: 400 }, (_, i) => "word ".repeat(i + 1)).flatMap((t) =>
          reply(t, true),
        ),
        ...reply(final, false),
        rootTerminal(ids, "completed"),
      ],
      {
        batched: true,
        onSharedCommit: Ref.update(commits, (n) => n + 1),
        onIngest: (e, w) => {
          const label =
            e.type === "message.updated"
              ? `message:${e.message.streaming ? "streaming" : "final"}`
              : e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
                ? `turn_item:${e.turnItem.streaming ? "streaming" : "final"}`
                : undefined;
          return label === undefined
            ? Effect.void
            : Ref.update(stored, (c) => [...c, `${label}${w.inSharedCommit ? "" : ":unbatched"}`]);
        },
      },
    );
    assert.deepEqual(yield* Ref.get(stored), ["message:final", "turn_item:final"]);
    assert.isAtMost(yield* Ref.get(commits), 4);
    assert.include(observed, "root-finalized");
  }),
);

it.effect.each(["completed", "failed"] as const)(
  "idle-flushes a continuing child's text after the root %s",
  (terminalStatus) =>
    Effect.gen(function* () {
      const key = `idle-child-${terminalStatus}`;
      const ids = scenarioIds(key);
      const q = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
      const subIngested = yield* Deferred.make<void>();
      const rootFin = yield* Deferred.make<void>();
      const flushed = yield* Deferred.make<void>();
      const rootWrites = yield* Ref.make<ReadonlyArray<string>>([]);
      const scenario = yield* runBackgroundScenario(key, () => Stream.fromQueue(q), {
        onIngest: (e) =>
          e.type === "subagent.updated"
            ? Deferred.succeed(subIngested, undefined)
            : e.type === "turn_item.updated" &&
                "text" in e.turnItem &&
                e.turnItem.text === "partial response"
              ? Deferred.succeed(flushed, undefined)
              : e.type === "message.updated" && e.message.threadId === ids.threadId
                ? Ref.update(rootWrites, (c) => [...c, e.message.text])
                : Effect.void,
        onFinalized: () => Deferred.succeed(rootFin, undefined),
      }).pipe(Effect.forkChild);
      yield* Queue.offerAll(q, [
        childCreated(ids),
        { type: "turn_item.updated", driver, turnItem: childItemRow(ids, "assistant_message") },
        { type: "subagent.updated", driver, subagent: subagentRow(ids) },
      ]);
      yield* Deferred.await(subIngested);
      yield* Queue.offer(q, msgEv(`m:${key}:root`, ids.threadId, ids.runId, "Root.\n\nhalf", true));
      const term = rootTerminal(ids, terminalStatus);
      yield* Queue.offer(
        q,
        terminalStatus === "failed"
          ? ({ ...term, childTurnsContinue: true } as ProviderAdapter.ProviderAdapterV2Event)
          : term,
      );
      yield* Deferred.await(rootFin);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(flushed);
      yield* Queue.offer(q, {
        type: "subagent.updated",
        driver,
        subagent: { ...subagentRow(ids), status: "completed" },
      });
      assert.deepEqual((yield* Fiber.join(scenario)).slice(-3), [
        "root-finalized",
        "turn_item:running",
        "subagent:completed",
      ]);
      assert.deepEqual(yield* Ref.get(rootWrites), ["Root.\n\n"]);
    }),
);

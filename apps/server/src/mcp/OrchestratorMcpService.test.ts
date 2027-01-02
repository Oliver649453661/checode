import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  GitCommandError,
  isLiveSubagentShell,
  MessageId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpThreadListResult,
  type Project,
  OrchestratorMcpTarget,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  ScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ServerProvider,
} from "@cheche/contracts";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);
const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);
const layerLocalTasks = Layer.mergeAll(
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
);
const layerNoProviders = Layer.merge(
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ProviderAdapterRegistry.layerFromAdapters([]),
);
const layerTaskDefaults = Layer.mergeAll(
  ServerSettings.layerTest(),
  layerNoProviders,
  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
  layerLocalTasks,
);
const makeTestScope = (
  name: string,
  threadId?: ThreadId,
  access: "approval-required" | "full-access" = "full-access",
): McpInvocationScope => ({
  environmentId: EnvironmentId.make(`environment:mcp-${name}`),
  requestNamespace: threadId ? `provider-session:mcp-${name}` : `client:${name}`,
  thread: threadId
    ? {
        threadId,
        providerSessionId: `provider-session:mcp-${name}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: threadId ? undefined : { sessionId: name, label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});
const makeSubagentTask = (
  id: NodeId,
  threadId: ThreadId,
  childId: ThreadId,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  threadId,
  origin: "app_owned",
  childThreadId: childId,
  driver: "codex",
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  status: "running",
  result: null,
  ...overrides,
});
const dispatchedSubagentResult = (task: unknown) => ({
  sequence: 1,
  storedEvents: [
    { sequence: 1, commandId: null, event: { type: "subagent.updated", payload: task } },
  ],
});
const makeEmptyChildProjection = (
  id: ThreadId,
  overrides: Record<string, unknown> = {},
): OrchestrationV2ThreadProjection =>
  ({
    thread: { id, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
    ...overrides,
  }) as unknown as OrchestrationV2ThreadProjection;
const makeParentProjection = (
  id: ThreadId,
  subagents: ReadonlyArray<Record<string, unknown>>,
  threadOverrides: Record<string, unknown> = {},
): OrchestrationV2ThreadProjection =>
  ({
    thread: { id, ...threadOverrides },
    runs: [],
    contextTransfers: [],
    subagents,
  }) as unknown as OrchestrationV2ThreadProjection;
const makeTaskLayer = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) =>
  layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)(threads),
        layerTaskDefaults,
      ),
    ),
  );
const makeDelegateDeps = (input: {
  readonly threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly providerRegistry?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
  readonly adapters?: ReadonlyArray<ProviderInstanceId>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly project?: Project | null;
}) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads),
    ServerSettings.layerTest(input.settings),
    input.providerRegistry ??
      (input.providers === undefined
        ? layerNoProviders
        : Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(input.providers),
            refreshInstance: () => Effect.succeed(input.providers!),
          })),
    input.adapters === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed(input.adapters!),
            get: (instanceId) =>
              input.adapters!.includes(instanceId)
                ? Effect.succeed({
                    instanceId,
                  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
                : Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  ),
          }),
        ),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        input.project == null ? Effect.succeedNone : Effect.succeedSome(input.project),
    }),
    layerLocalTasks,
  );
const providerSnapshot = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model?: string;
  readonly enabled?: boolean;
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver,
  enabled: input.enabled ?? true,
  installed: input.enabled !== false,
  version: input.enabled === false ? null : "test",
  status: input.enabled === false ? "disabled" : "ready",
  auth: { status: input.enabled === false ? "unknown" : "authenticated" },
  ...(input.enabled === false ? { message: "Provider is disabled in CheCode settings." } : {}),
  checkedAt: "2026-09-13T00:00:00.000Z",
  models:
    input.model === undefined
      ? []
      : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const makeScheduledService = (input: {
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly getThreadShell?: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"];
  readonly list: ScheduledTaskService.ScheduledTaskService["Service"]["list"];
  readonly upsert: ScheduledTaskService.ScheduledTaskService["Service"]["upsert"];
  readonly project?: Partial<Project>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)(
        input.git ?? {
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
        },
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: input.getThreadShell ?? (() => Effect.succeed(null)),
        }),
        ServerSettings.layerTest(input.settings),
        layerNoProviders,
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeedSome({
              id,
              workspaceRoot: "/repo/scheduled",
              ...input.project,
            } as Project),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: input.list,
          upsert: input.upsert,
        }),
      ),
    ),
  );
const makeRealOrchestratorDeps = (
  name: string,
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
) => {
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(adapters);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry, {
    databaseLayer: layerDatabase,
    runEffectWorker: false,
  });
  const layerSettings = ServerSettings.layerTest(settings);
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerOrchestrator),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(
        Layer.provide(layerOrchestrator),
        Layer.provide(layerDatabase),
      ),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(layerSettings),
  );
  return { layerRegistry, layerSettings, layerThreads };
};
const startParentThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  projectId: ProjectId,
  modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string },
  runtimeMode: "approval-required" | "full-access",
  worktreePath: string | null,
  text: string,
) =>
  orchestrator
    .dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("parent:create"),
      threadId,
      projectId,
      title: "MCP parent",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath,
    })
    .pipe(
      Effect.andThen(
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("parent:start"),
          threadId,
          messageId: MessageId.make("parent:message"),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        }),
      ),
    );

describe("OrchestratorMcpService", () => {
  it.effect(
    "a one-item child read acknowledges the follow-up behind a wake and restart, not the legacy original",
    () =>
      Effect.gen(function* () {
        const parentId = ThreadId.make("thread:read-parent");
        const childId = ThreadId.make("thread:read-child");
        const original = NodeId.make("node:read-original");
        const followup = NodeId.make("node:read-followup");
        const at = yield* DateTime.now;
        const childShell = {
          ...liveThreadShell(childId, { activeRunId: null }),
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent" as const,
          },
          forkedFrom: { type: "node" as const, nodeId: original },
        };
        const scope = makeTestScope("read", parentId);
        const run = (ordinal: number) => ({
          id: RunId.make(`run:read-${ordinal}`),
          ordinal,
          status: "completed",
          startedAt: at,
          requestedAt: at,
          completedAt: at,
          modelSelection: childShell.modelSelection,
          activeAttemptId: null,
        });
        const tagged = { ...run(2), delegatedTaskId: followup };
        const wake = run(3);
        const result = { ...run(4), restartContinuationOfRunId: wake.id };
        const answer = {
          id: MessageId.make("message:read-answer"),
          runId: result.id,
          role: "assistant",
          text: "Final result",
          createdAt: at,
          updatedAt: at,
        };
        const item = {
          id: "item:read-answer",
          type: "assistant_message",
          messageId: answer.id,
          runId: result.id,
          text: answer.text,
          ordinal: 1,
          status: "completed",
          updatedAt: at,
        };
        const transfer = ContextTransferId.make("transfer:read-followup");
        const parent = makeParentProjection(
          parentId,
          [original, followup].map((id) =>
            makeSubagentTask(id, parentId, childId, {
              title: id,
              model: "gpt-5",
              status: "completed",
              result: id === original ? "Earlier result" : "Final result",
              completionDelivery: { state: "claimed" },
            }),
          ),
        );
        const child = makeEmptyChildProjection(childId, {
          thread: childShell,
          runs: [run(1), tagged, wake, result],
          messages: [
            {
              id: MessageId.make("message:read-wake"),
              runId: wake.id,
              role: "user",
              delegatedCompletion: {
                parentRunId: tagged.id,
                taskIds: [NodeId.make("node:nested")],
                generation: 1,
              },
            },
            answer,
          ],
          turnItems: [item],
          contextTransfers: [
            {
              id: transfer,
              type: "subagent_result",
              sourceThreadId: childId,
              targetThreadId: parentId,
              sourcePoint: { runId: result.id },
            },
          ],
        });
        const acknowledged: NodeId[] = [];
        const layer = makeTaskLayer({
          getThreadShell: () => Effect.succeed(childShell as never),
          getProjectThreadRecords: (_input, _fields, filter) =>
            Effect.succeed({
              ...child,
              messages: filter?.delegatedTaskMessagesOnly
                ? child.messages.filter((m) => m.role === "user")
                : [],
            }),
          getThreadRecords: (id, _fields, filter) =>
            Effect.succeed(
              id === parentId
                ? {
                    ...parent,
                    subagents: parent.subagents.filter(
                      (task) => !filter?.subagentIds || filter.subagentIds.includes(task.id),
                    ),
                  }
                : child,
            ),
          getTimelinePage: () =>
            Effect.succeed({
              items: [
                {
                  sourceThreadId: childId,
                  sourceItemId: item.id,
                  position: 3,
                  visibility: "own",
                  item,
                },
              ],
              hasMore: false,
              hasEarlier: true,
              totalItems: 4,
            } as never),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "delegated_task.completion-delivery.acknowledge")
                acknowledged.push(command.taskId);
              return {} as never;
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          assert.equal(
            (yield* service.readThread(scope, { threadId: childId, limit: 1 })).items[0]?.text,
            "Final result",
          );
          assert.deepEqual(acknowledged, [followup]);
          assert.isNull((yield* service.taskStatus(scope, original)).resultContextTransferId);
          assert.equal(
            (yield* service.taskStatus(scope, followup)).resultContextTransferId,
            transfer,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "retries terminal acknowledgement with a fresh command id and matches woken follow-up",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
        const childThreadId = ThreadId.make("thread:mcp-ack-child");
        const childRunId = RunId.make("run:mcp-ack-child");
        const taskId = NodeId.make("node:mcp-ack-task");
        const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
        const commandIds = yield* Ref.make<ReadonlyArray<string>>([]);
        const attempts = yield* Ref.make(0);
        const parentProjection = makeParentProjection(parentThreadId, [
          makeSubagentTask(taskId, parentThreadId, childThreadId, {
            title: "Merge",
            model: "gpt-5.6-terra",
            status: "completed",
            result: "terminal result",
            completionDelivery: { state: "pending" },
          }),
        ]);
        let childProjection = makeEmptyChildProjection(childThreadId, {
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: "completed",
              startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
              completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            },
            {
              id: RunId.make("run:mcp-ack-continuation"),
              ordinal: 2,
              status: "failed",
              startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
              completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
            },
          ],
          contextTransfers: [
            {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { runId: childRunId },
            },
          ],
          messages: [
            {
              id: MessageId.make("message:mcp-ack-result"),
              runId: childRunId,
              role: "assistant",
              text: "terminal result",
              createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
              updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            },
          ],
        });
        let hasNestedWork = true;
        let settleAfterTaskRead = false;
        const scope = makeTestScope("ack", parentThreadId);
        const layer = makeTaskLayer({
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId)
                return hasNestedWork
                  ? {
                      ...childProjection,
                      contextTransfers: [],
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection;
              const snapshot = hasNestedWork
                ? {
                    ...parentProjection,
                    subagents: parentProjection.subagents.map((task) => ({
                      ...task,
                      result: null,
                      status: "running" as const,
                    })),
                  }
                : parentProjection;
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          findAppOwnedTaskThreadId: () => Effect.succeed(null),
          dispatch: (command) =>
            Ref.update(commandIds, (ids) => [...ids, String(command.commandId)]).pipe(
              Effect.andThen(Ref.updateAndGet(attempts, (c) => c + 1)),
              Effect.flatMap((n) =>
                n === 1
                  ? Effect.fail(new Error("simulated ack failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const pending = yield* service.taskStatus(scope, taskId);
          assert.deepInclude(pending, {
            status: "running",
            workState: "waiting_for_children",
            summary: null,
            resultContextTransferId: null,
          });
          hasNestedWork = false;
          assert.equal(
            (yield* service.taskStatus(scope, taskId).pipe(Effect.flip)).code,
            "orchestration_error",
          );
          hasNestedWork = true;
          settleAfterTaskRead = true;
          assert.deepInclude(yield* service.taskStatus(scope, taskId), {
            status: "completed",
            summary: "terminal result",
            latestTerminalRunId: childRunId,
            latestTerminalStatus: "completed",
            resultContextTransferId: resultTransferId,
          });
          const ids = yield* Ref.get(commandIds);
          assert.equal(ids.length, 2);
          assert.notEqual(ids[0], ids[1]);
          const origin = RunId.make("run:mcp-ack-followup");
          childProjection = {
            ...childProjection,
            runs: [
              {
                ...childProjection.runs[0]!,
                id: origin,
                delegatedTaskId: taskId,
                ordinal: 0,
                startedAt: DateTime.makeUnsafe("2026-10-03T09:00:00Z"),
                completedAt: DateTime.makeUnsafe("2026-10-03T09:05:00Z"),
              },
              ...childProjection.runs,
            ],
            messages: [
              ...childProjection.messages,
              {
                ...childProjection.messages[0]!,
                role: "user",
                id: MessageId.make("message:followup-wake"),
                delegatedCompletion: {
                  parentRunId: origin,
                  generation: 1,
                  taskIds: [NodeId.make("node:nested")],
                },
              },
            ],
          };
          assert.deepInclude(yield* service.taskStatus(scope, taskId), {
            childRunId: origin,
            resultContextTransferId: resultTransferId,
          });
          const missing = yield* service
            .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
            .pipe(Effect.flip);
          assert.equal(missing.code, "task_not_found");
          assert.include(missing.message, `${taskId} (Merge)`);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeParentProjection(parentThreadId, [
        makeSubagentTask(taskId, parentThreadId, childThreadId, {
          model: "gpt-5.6-terra",
          completionDelivery: { state: "pending" },
        }),
      ]);
      const baseRuns = [
        {
          id: cutRunId,
          ordinal: 1,
          status: "cancelled",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
        },
        { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
      ];
      let childRuns: ReadonlyArray<unknown> = baseRuns;
      const continuation = {
        id: continuationRunId,
        ordinal: 3,
        status: "running",
        delegatedTaskId: taskId,
        startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
        restartContinuationOfRunId: cutRunId,
      };
      const layer = makeTaskLayer({
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === parentThreadId
              ? parentProjection
              : makeEmptyChildProjection(childThreadId, { runs: childRuns }),
          ),
        delegatedTaskResultPending: () =>
          readFails
            ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
            : Effect.succeed(awaitsRestart),
        dispatch: () => Ref.update(dispatched, (c) => c + 1).pipe(Effect.as({} as never)),
      });
      const scope = makeTestScope("restart", parentThreadId);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        assert.equal(
          (yield* service.taskStatus(scope, taskId).pipe(Effect.flip)).code,
          "orchestration_error",
        );
        readFails = false;
        assert.deepInclude(yield* service.taskStatus(scope, taskId), {
          status: "running",
          workState: "working",
          summary: null,
          latestTerminalRunId: null,
          latestTerminalStatus: null,
        });
        childRuns = [...baseRuns, continuation];
        assert.deepInclude(yield* service.taskStatus(scope, taskId), {
          status: "running",
          latestTerminalRunId: null,
        });
        childRuns = [
          ...baseRuns,
          {
            ...continuation,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        assert.deepInclude(yield* service.taskStatus(scope, taskId), {
          status: "cancelled",
          latestTerminalRunId: continuationRunId,
          latestTerminalStatus: "cancelled",
        });
        assert.equal(yield* Ref.get(dispatched), 1);
        childRuns = [...baseRuns, { ...continuation, status: "cancelled", startedAt: null }];
        assert.deepInclude(yield* service.taskStatus(scope, taskId), {
          latestTerminalRunId: cutRunId,
          latestTerminalStatus: "cancelled",
        });
        childRuns = [
          ...baseRuns,
          { ...continuation, status: "cancelled", startedAt: null },
          {
            ...continuation,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        assert.isNull((yield* service.taskStatus(scope, taskId)).latestTerminalRunId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const run = (ordinal: number, delegatedTaskId: NodeId) => ({
        id: RunId.make(`run:mcp-report-${ordinal}`),
        ordinal,
        status: "completed",
        delegatedTaskId,
        startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
        completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
      });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      const layer = makeTaskLayer({
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === parentThreadId
              ? makeParentProjection(
                  parentThreadId,
                  [taskA, taskB].map((id) =>
                    makeSubagentTask(id, parentThreadId, childThreadId, {
                      model: "gpt-5.6-terra",
                      completionDelivery: null,
                    }),
                  ),
                )
              : makeEmptyChildProjection(childThreadId, {
                  thread: { id: childThreadId, title: "Child task" },
                  runs,
                  messages: reports.map(([ordinal, text]) => ({
                    id: MessageId.make(`message:mcp-report-${ordinal}`),
                    runId: runs[ordinal - 1]!.id,
                    role: "assistant",
                    text,
                    createdAt: runs[ordinal - 1]!.completedAt,
                    updatedAt: runs[ordinal - 1]!.completedAt,
                  })),
                }),
          ),
        delegatedTaskResultPending: () => Effect.succeed(false),
        dispatch: () => Effect.succeed({} as never),
      });
      const scope = makeTestScope("report", parentThreadId);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        reports = [[1, "REPORT-A"]];
        assert.deepInclude(yield* service.taskStatus(scope, taskA), {
          status: "completed",
          summary: "REPORT-A",
          latestTerminalRunId: runs[2]!.id,
          latestTerminalSummary: silent,
        });
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);
        reports = [[3, "REPORT-B"]];
        assert.deepInclude(yield* service.taskStatus(scope, taskA), {
          summary: silent,
          latestTerminalSummary: "REPORT-B",
        });
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let firstRun = false;
      let pendingRequest: "live" | "message" | null = null;
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished && !firstRun ? ("completed" as const) : ("running" as const),
        ...(firstRun ? {} : { delegatedTaskId: taskId }),
      });
      const childProjection = () =>
        makeEmptyChildProjection(childThreadId, {
          thread: {
            id: childThreadId,
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  {
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: pendingRequest },
                  },
                ],
          nodes: [],
        });
      const layer = makeTaskLayer({
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === parentThreadId
              ? makeParentProjection(parentThreadId, [
                  makeSubagentTask(taskId, parentThreadId, childThreadId, {
                    model: "gpt-5.6-terra",
                    status: finished ? "completed" : "running",
                    result: finished ? "done" : null,
                    completionDelivery: { state: "pending" },
                  }),
                ])
              : childProjection(),
          ),
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        getProjectThreadRecords: () => Effect.succeed(childProjection()),
        waitForThread: () =>
          Effect.succeed({
            threadId: childThreadId,
            run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
            timedOut: !finished || firstRun,
          }),
        dispatch: () => Effect.succeed({} as never),
      });
      const scope = makeTestScope("next", parentThreadId);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        assert.equal(
          (yield* service.taskStatus(scope, taskId)).next,
          ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        assert.equal(
          (yield* service.waitForThread(scope, { threadId: childThreadId })).next,
          ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        pendingRequest = "live";
        assert.notProperty(
          yield* service.waitForThread(scope, { threadId: childThreadId }),
          "next",
        );
        pendingRequest = "message";
        assert.equal(
          (yield* service.waitForThread(scope, { threadId: childThreadId })).next,
          ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        pendingRequest = null;
        firstRun = true;
        assert.equal(
          (yield* service.waitForThread(scope, { threadId: childThreadId })).next,
          ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        finished = true;
        assert.notProperty(
          yield* service.waitForThread(scope, { threadId: childThreadId }),
          "next",
        );
        firstRun = false;
        assert.notProperty(yield* service.taskStatus(scope, taskId), "next");
        assert.notProperty(
          yield* service.waitForThread(scope, { threadId: childThreadId }),
          "next",
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        const layer = makeTaskLayer({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.map(Ref.get(status), (s) =>
                  makeParentProjection(parentThreadId, [
                    makeSubagentTask(taskId, parentThreadId, childThreadId, {
                      runId: parentRunId,
                      model: "gpt-5.6-terra",
                      status: s,
                      completionDelivery: { state: "pending" },
                    }),
                  ]),
                )
              : Effect.succeed(
                  makeEmptyChildProjection(childThreadId, {
                    runs:
                      childState === "no runs"
                        ? []
                        : [
                            {
                              id: RunId.make("run:mcp-orphan-child"),
                              ordinal: 1,
                              status: "completed",
                            },
                          ],
                  }),
                ),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          delegatedTaskResultPending: () => Effect.succeed(false),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command }) =>
            Ref.update(dispatched, (commands) => [...commands, command]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
              ),
              Effect.as({} as never),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          assert.deepEqual(
            yield* service.cancelTask(makeTestScope("orphan", parentThreadId), {
              taskId,
              clientRequestId: "cancel-orphan-task",
            }),
            { taskId, status: "cancelled" },
          );
          const commands = yield* Ref.get(dispatched);
          assert.deepEqual(
            commands.flatMap((c) => (c.type === "thread.stop" ? [c.threadId] : [])),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((c) => c.type === "subagent.stop");
          if (stop?.type === "subagent.stop")
            assert.deepEqual(
              { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
              { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
            );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "returns cancel_requested on disposal failure and refuses to cancel above parent modes",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-child");
        const taskId = NodeId.make("node:mcp-cancel-task");
        const runCancel = (parentModes: Record<string, unknown>) =>
          Effect.gen(function* () {
            const dispatched = yield* Ref.make<ReadonlyArray<{ type: string }>>([]);
            const layer = makeTaskLayer({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? makeParentProjection(
                        parentThreadId,
                        [
                          makeSubagentTask(taskId, parentThreadId, childThreadId, {
                            model: "gpt-5.6-terra",
                            completionDelivery: { state: "pending" },
                          }),
                        ],
                        parentModes,
                      )
                    : makeEmptyChildProjection(childThreadId, {
                        runs: [{ id: RunId.make("run:mcp-cancel-child"), status: "running" }],
                      }),
                ),
              getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    command.type === "delegated_task.completion-delivery.dispose"
                      ? Effect.fail(new Error("simulated disposal failure") as never)
                      : Effect.succeed({} as never),
                  ),
                ),
              stopDelegatedTasks: () => Effect.void,
              cancelDelegatedTask: ({ command, stopDescendants }) =>
                stopDescendants(() => Effect.die("unused")).pipe(
                  Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                ),
            });
            return yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              const outcome = yield* service
                .cancelTask(makeTestScope("cancel", parentThreadId), {
                  taskId,
                  clientRequestId: "cancel-task",
                })
                .pipe(Effect.exit);
              return { outcome, dispatched: (yield* Ref.get(dispatched)).map((c) => c.type) };
            }).pipe(Effect.provide(layer));
          });

        const disposed = yield* runCancel({});
        assert.isTrue(
          Exit.isSuccess(disposed.outcome) && disposed.outcome.value.status === "cancel_requested",
        );
        assert.deepEqual(disposed.dispatched, [
          "thread.stop",
          "delegated_task.completion-delivery.dispose",
        ]);

        const refused = yield* runCancel({
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });
        assert.isTrue(Exit.isFailure(refused.outcome));
        assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
        assert.deepEqual(refused.dispatched, []);
      }),
  );

  it.effect.each([false, true] as const)(
    "enforces caller modes over raised grandchildren (stopParent=%s)",
    (stopParent) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-grandchild-parent");
        const childThreadId = ThreadId.make("thread:mcp-grandchild-child");
        const grandchildThreadId = ThreadId.make("thread:mcp-grandchild-grandchild");
        const settledThreadId = ThreadId.make("thread:mcp-grandchild-settled");
        const taskId = NodeId.make("node:mcp-grandchild-task");
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const stoppedBelow = yield* Ref.make(false);
        const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>(
          [],
        );
        const task = (id: string, threadId: ThreadId, childId: ThreadId, settled = false) =>
          makeSubagentTask(NodeId.make(id), threadId, childId, {
            model: "gpt-5.6-terra",
            status: settled ? "completed" : "running",
            result: settled ? "Done." : null,
            completionDelivery: { state: settled ? "delivered" : "pending" },
          });
        const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
          [
            parentThreadId,
            makeParentProjection(
              parentThreadId,
              [
                task("node:old", parentThreadId, settledThreadId, true),
                task(taskId, parentThreadId, childThreadId),
              ],
              { runtimeMode: "approval-required", interactionMode: "default" },
            ),
          ],
          [
            childThreadId,
            makeEmptyChildProjection(childThreadId, {
              runs: [{ id: RunId.make("run:child"), status: "running" }],
              subagents: [
                task("node:done", childThreadId, settledThreadId, true),
                task("node:below", childThreadId, grandchildThreadId),
              ],
            }),
          ],
          [settledThreadId, makeEmptyChildProjection(settledThreadId)],
          [grandchildThreadId, makeEmptyChildProjection(grandchildThreadId)],
        ]);
        const layer = makeTaskLayer({
          getThreadRecords: (threadId, fields, filter) =>
            ((fields as ReadonlyArray<string>).includes("subagents")
              ? Ref.update(subagentReads, (reads) => [...reads, filter])
              : Effect.void
            ).pipe(Effect.as(projections.get(threadId)!)),
          listAppOwnedChildThreadIds: (threadId) =>
            Effect.succeed(
              projections
                .get(threadId)!
                .subagents.flatMap((t) =>
                  t.origin === "app_owned" && t.childThreadId !== null ? [t.childThreadId] : [],
                ),
            ),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && !stopParent
                ? liveThreadShell(threadId)
                : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({ storedEvents: [] } as never),
            ),
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("unused")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (stopParent && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeTestScope("grandchild", parentThreadId);
          const error = stopParent
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild" })
                .pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.isFalse(yield* Ref.get(stoppedBelow));
          for (const filter of yield* Ref.get(subagentReads))
            assert.isTrue(
              filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
            );
          const cmds = yield* Ref.get(dispatched);
          if (stopParent)
            assert.deepInclude(cmds[0], { type: "thread.stop", stopDelegatedTasks: false });
          else assert.deepEqual(cmds, []);
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");
  const scope = makeTestScope("providers", parentThreadId);
  const childProjection = makeEmptyChildProjection(childThreadId);
  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "child approval after restart",
    "child approval on wake",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const priorRunId =
        wake === "child approval after restart" || wake === "child approval on wake"
          ? RunId.make("run:mcp-wait-prior")
          : undefined;
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake.startsWith("child approval")
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      let unrelatedQuestion = false;
      const task = () =>
        makeSubagentTask(taskId, parentThreadId, childThreadId, {
          runId: parentRunId,
          parentNodeId,
          status: ready && terminal ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const child = () =>
        makeEmptyChildProjection(childThreadId, {
          runs: [
            ...(priorRunId
              ? [
                  {
                    id: priorRunId,
                    ordinal: 1,
                    status: wake === "child approval on wake" ? "completed" : "cancelled",
                    completedAt: DateTime.makeUnsafe(0),
                  },
                ]
              : []),
            {
              id: childRunId,
              ordinal: priorRunId ? 2 : 1,
              restartContinuationOfRunId:
                wake === "child approval after restart" ? priorRunId : undefined,
              status:
                wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
            ...(unrelatedQuestion
              ? [
                  {
                    id: RunId.make("run:mcp-wait-unrelated"),
                    ordinal: 2,
                    status: "running",
                    startedAt: DateTime.makeUnsafe(2),
                    completedAt: null,
                    delegatedTaskId: NodeId.make("node:another-task"),
                  },
                ]
              : []),
          ],
          messages:
            wake === "child approval on wake"
              ? [
                  {
                    id: MessageId.make("message:mcp-wait-wake"),
                    runId: childRunId,
                    role: "user",
                    delegatedCompletion: {
                      parentRunId: priorRunId!,
                      generation: 1,
                      taskIds: [nestedId],
                    },
                  },
                ]
              : [],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [
            {
              id: childRootId,
              runId: unrelatedQuestion ? RunId.make("run:mcp-wait-unrelated") : childRunId,
            },
          ],
          turnItems:
            wake === "child approval"
              ? [
                  {
                    type: "approval_request",
                    requestId: "request:mcp-wait-answer",
                    runId: childRunId,
                    options: [
                      { decision: "acceptForSession", label: "Allow session" },
                      { decision: "decline", label: "Decline" },
                    ],
                  },
                ]
              : [],
          runtimeRequests:
            unrelatedQuestion || (ready && !terminal)
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: unrelatedQuestion || wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        });
      const dependencies = makeDelegateDeps({
        threads: {
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parentProjection([task()]) : child())),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          dispatch: () => Effect.succeed(dispatchedSubagentResult(task()) as never),
        },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapters: [codexInstanceId],
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          const race = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(race);
          assert.isTrue(
            Option.isSome(result) &&
              result.value.taskId === taskId &&
              result.value.waitTimedOut === true,
          );
          return;
        }
        if (wake === "nested child completion") {
          unrelatedQuestion = true;
          const current = yield* service.taskStatus(scope, taskId);
          assert.isFalse(current.hasPendingQuestion);
          assert.equal(current.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
          unrelatedQuestion = false;
        }
        ready = true;
        if (priorRunId !== undefined) {
          const blocked = yield* service.taskStatus(scope, taskId);
          assert.equal(blocked.pendingApproval?.runId, childRunId);
          assert.notProperty(blocked, "next");
        }
        if (wake === "parent completion")
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: wake === "parent completion" ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else if (wake === "child question") {
          assert.isTrue(result.hasPendingQuestion);
        } else {
          assert.deepEqual(result.pendingApproval, {
            requestId: RuntimeRequestId.make("request:mcp-wait-answer"),
            kind: "command",
            runId: childRunId,
            ...(wake === "child approval" ? { allowForSession: true } : {}),
          });
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
        runId: parentRunId,
        parentNodeId,
      });
      const dependencies = makeDelegateDeps({
        threads: {
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          waitForThread: (input) =>
            Ref.update(threadWaitBudgets, (b) => [...b, input.timeoutMs]).pipe(
              Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (c) => [...c, command]).pipe(
              Effect.as(dispatchedSubagentResult(task) as never),
            ),
        },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapters: [codexInstanceId],
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), {
          taskId,
          childThreadId,
          status: "running",
          waitTimedOut: true,
        });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });
        yield* service.waitForThread(scope, { threadId: parentThreadId, ...budget });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "cancels an unanswered secret request after ten minutes and issues fresh cards across runs",
    () =>
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<{
          readonly commandId: CommandId;
          readonly turnItemId: string;
        }>();
        const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
        const runId = yield* Ref.make(parentRunId);
        const dependencies = makeDelegateDeps({
          threads: {
            getThreadRecords: () =>
              Ref.get(runId).pipe(
                Effect.map((id) => ({
                  ...parentProjection([]),
                  runs: parentProjection([]).runs.map((r) => ({ ...r, id })),
                  turnItems: [],
                })),
              ),
            dispatch: (command) =>
              command.type !== "secret_request.record"
                ? Effect.die("Unexpected command")
                : Ref.update(statuses, (v) => [...v, command.secretStatus]).pipe(
                    Effect.andThen(
                      command.secretStatus === "pending"
                        ? Queue.offer(pending, {
                            commandId: command.commandId,
                            turnItemId: command.turnItemId,
                          })
                        : Effect.void,
                    ),
                    Effect.as({} as never),
                  ),
          },
          providers: [],
          adapters: [],
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const waitDefault = yield* service
            .requestSecret(scope, { label: "Token", reason: "Connect." })
            .pipe(Effect.forkChild);
          yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.millis(599_999));
          assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
          yield* TestClock.adjust(Duration.millis(1));
          assert.include(yield* Fiber.join(waitDefault), { status: "timed_out" });
          assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);

          const ask = Effect.gen(function* () {
            const call = yield* service
              .requestSecret(scope, {
                label: "Key",
                reason: "Read.",
                clientRequestId: "router-key",
                timeoutMs: 1_000,
              })
              .pipe(Effect.forkChild);
            const card = yield* Queue.take(pending);
            yield* TestClock.adjust(Duration.seconds(1));
            assert.include(yield* Fiber.join(call), { status: "timed_out" });
            return card;
          });
          const first = yield* ask;
          assert.deepEqual(yield* ask, first);
          yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
          const later = yield* ask;
          assert.notEqual(later.commandId, first.commandId);
          assert.notEqual(later.turnItemId, first.turnItemId);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravity = ProviderInstanceId.make("antigravity-alt");
        const disabledNoAdapter = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabled = ProviderInstanceId.make("codex-project-off");
        const forkOnly = ProviderInstanceId.make("forkOnly");
        const acpId = ProviderInstanceId.make("acpRegistry");
        const dependencies = makeDelegateDeps({
          threads: { getThreadRecords: () => Effect.succeed(parentProjection([])) },
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: acpId,
              driver: ProviderDriverKind.make("acpRegistry"),
              model: "acp-model",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
            providerSnapshot({
              instanceId: disabledAntigravity,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
              enabled: false,
            }),
            providerSnapshot({
              instanceId: disabledNoAdapter,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
              enabled: false,
            }),
            providerSnapshot({
              instanceId: projectDisabled,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            yield* buildUnavailableProviderSnapshot({
              driverKind: "forkOnly",
              instanceId: forkOnly,
              reason: "Driver unavailable.",
              checkedAt: "2026-09-13T00:00:00.000Z",
            }),
          ],
          adapters: [
            codexInstanceId,
            projectDisabled,
            acpId,
            antigravityInstanceId,
            disabledAntigravity,
          ],
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("pi")]: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
              },
              [acpId]: { driver: ProviderDriverKind.make("acpRegistry"), enabled: true },
              [antigravityInstanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
              },
              [projectDisabled]: { driver: ProviderDriverKind.make("codex") },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [projectDisabled]: { enabled: false } } },
            },
          },
        });
        yield* Effect.gen(function* () {
          const capabilities =
            yield* (yield* OrchestratorMcpService.OrchestratorMcpService).capabilities(scope);
          const byId = new Map(capabilities.providers.map((p) => [p.providerInstanceId, p]));
          for (const id of [codexInstanceId, acpId, antigravityInstanceId]) {
            assert.deepInclude(byId.get(id), {
              canRunChildTask: true,
              canRunCrossProviderChildTask: true,
              constraints: [],
            });
          }
          for (const id of [disabledAntigravity, projectDisabled, disabledNoAdapter, forkOnly]) {
            assert.isFalse(byId.get(id)?.canRunChildTask);
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (m: string) =>
          providerSnapshot({
            instanceId: museId,
            driver: ProviderDriverKind.make("muse"),
            model: m,
          });
        const commands: Array<unknown> = [];
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
          providerInstanceId: museId,
          model,
        });
        const dependencies = makeDelegateDeps({
          threads: {
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return dispatchedSubagentResult(task) as never;
              }),
          },
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(availability === "already advertised" ? model : "muse-spark-1.3"),
            ]),
            refreshInstance: () =>
              Effect.succeed([
                provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
              ]),
          }),
          adapters: [museId],
        });
        yield* Effect.gen(function* () {
          const call = (yield* OrchestratorMcpService.OrchestratorMcpService).delegateTask(scope, {
            task: "Review.",
            target: { providerInstanceId: museId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            assert.equal((yield* call.pipe(Effect.flip)).code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            assert.equal((yield* call).model, model);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museId,
              model,
            });
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        const workspaceRoot = "/work/several-repos";
        const commands: Array<unknown> = [];
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId);
        const dependencies = makeDelegateDeps({
          threads: {
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? ({
                      ...parentProjection(commands.length > 0 ? [task] : []),
                      thread: {
                        ...parentProjection([]).thread,
                        worktreePath: "/work/task-folders/parent/several-repos",
                        branch: "feature/parent",
                      },
                    } as OrchestrationV2ThreadProjection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return dispatchedSubagentResult(task) as never;
              }),
          },
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ],
          adapters: [codexInstanceId],
          project: { id: projectId, title: "parent", workspaceRoot } as Project,
        });
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(true),
              childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: ({ cwd }) =>
                Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.resolveCommit",
                    command: "git",
                    cwd,
                    detail: "fatal: not a git repository",
                  }),
                ),
            }),
          ),
          Layer.provide(dependencies),
        );
        yield* Effect.gen(function* () {
          const result = yield* (yield* OrchestratorMcpService.OrchestratorMcpService)
            .delegateTask(scope, {
              task: "Edit a.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "multi-repo-base",
            })
            .pipe(Effect.result);
          assert.isTrue(Result.isSuccess(result));
          assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
            baseRef: "feature/parent",
            repositories: [{ path: `${workspaceRoot}/a` }],
          });
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.live(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const workspaceRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "che-mcp-delegate-base-" }),
        );
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.email", "d@example.test"],
          ["config", "user.name", "D"],
          ["commit", "--allow-empty", "-m", "main"],
          ["checkout", "-b", "release"],
          ["commit", "--allow-empty", "-m", "release"],
        ]) {
          yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
        }
        const commands: Array<unknown> = [];
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId);
        const deps = Layer.merge(
          makeDelegateDeps({
            threads: {
              hasReceipt: () => Effect.succeed(false),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? ({
                        ...parentProjection(commands.length > 0 ? [task] : []),
                        thread: {
                          ...parentProjection([]).thread,
                          worktreePath: null,
                          branch: "release",
                        },
                      } as OrchestrationV2ThreadProjection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return dispatchedSubagentResult(task) as never;
                }),
            },
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapters: [codexInstanceId],
            project: { id: projectId, title: "parent", workspaceRoot } as Project,
          }),
          Layer.merge(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.succeed(GitVcsDriver.GitVcsDriver, git),
          ),
        );
        yield* Effect.gen(function* () {
          yield* (yield* OrchestratorMcpService.OrchestratorMcpService).delegateTask(scope, {
            task: "Change a and b.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-parent-branch",
          });
          assert.include(
            JSON.stringify((commands[0] as { workspaceStrategy?: unknown }).workspaceStrategy),
            "release",
          );
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(deps))));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            GitVcsDriver.layer.pipe(
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), { prefix: "che-mcp-delegate-base-" }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<{ modelSelection: { instanceId: string } }>>(
        [],
      );
      const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
        runId: parentRunId,
        parentNodeId,
        createdBy: "agent",
        providerInstanceId: altId,
      });
      let delegated = false;
      const deps = makeDelegateDeps({
        threads: {
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (c) => [
              ...c,
              command as { modelSelection: { instanceId: string } },
            ]).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as(dispatchedSubagentResult(task) as never),
            ),
        },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: altId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapters: [codexInstanceId, altId],
      });
      yield* Effect.gen(function* () {
        assert.equal(
          (yield* (yield* OrchestratorMcpService.OrchestratorMcpService).delegateTask(scope, {
            task: "Summarize.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "skip-disabled",
          })).status,
          "running",
        );
        assert.equal((yield* Ref.get(dispatched))[0]?.modelSelection.instanceId, altId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
    }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
          runId: parentRunId,
          parentNodeId,
          createdBy: "agent",
        });
        const deps = makeDelegateDeps({
          threads: {
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.wake-policy"
                ? Ref.update(wakePolicies, (p) => [...p, command.completionWake]).pipe(
                    Effect.as({ sequence: 3, storedEvents: [] } as never),
                  )
                : Deferred.succeed(runCommitted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishDispatch)),
                    Effect.as({
                      sequence: 2,
                      storedEvents: [
                        ...dispatchedSubagentResult(task).storedEvents,
                        {
                          sequence: 2,
                          commandId: null,
                          event: {
                            type: "run.created",
                            threadId: childThreadId,
                            payload: { id: childRunId, workspacePreparation: { type: "root" } },
                          },
                        },
                      ],
                    } as never),
                  ),
          },
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ],
          adapters: [codexInstanceId],
        });
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) =>
                input.runId === childRunId ? Deferred.succeed(prepared, undefined) : Effect.void,
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        );
        yield* Effect.gen(function* () {
          const delegation = yield* Effect.forkChild(
            (yield* OrchestratorMcpService.OrchestratorMcpService).delegateTask(scope, {
              task: "Summarize.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(Effect.provide(layerService.pipe(Layer.provide(deps))));
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const { layerRegistry, layerSettings, layerThreads } = makeRealOrchestratorDeps(
          "mcp-create-retry",
          [codexInstanceId, altId].map((instanceId) => ({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("unused"),
          })),
          {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          },
        );
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
          providerSnapshot({ instanceId: altId, driver, model: "gpt-5.5" }),
        ];
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerRegistry,
              layerSettings,
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshInstance: () => Effect.succeed(providers),
              }),
              Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
              layerLocalTasks,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* startParentThread(
            orchestrator,
            parentThreadId,
            projectId,
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            "approval-required",
            cwd,
            "Create a thread.",
          );
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altId, model: "gpt-5.5" };
          assert.deepEqual(
            [child.providerInstanceId, child.model],
            [selection.instanceId, selection.model],
          );
          assert.deepEqual(yield* service.createThreads(scope, request), first);
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, selection);
          assert.equal(before.messages.length, 1);
          const empty = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "empty",
          });
          const raised = (yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          })).threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created"),
            threadId: raised,
            runtimeMode: "full-access",
          });
          assert.equal(
            (yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
              .pipe(Effect.flip)).code,
            "runtime_mode_escalation_denied",
          );
          const prompted = yield* service.createThreads(scope, {
            ...withPrompt,
            clientRequestId: "prompted",
          });
          const commits = yield* orchestrator
            .streamStoredEventsFrom({ threadId: prompted.threads[0]!.threadId })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "thread.created" || event.type === "run.created",
              ),
              Stream.take(2),
              Stream.runCollect,
            );
          assert.equal(commits[0]?.commandId, commits[1]?.commandId);

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          assert.equal(
            (yield* service
              .createThreads(scope, { ...request, clientRequestId: "fresh" })
              .pipe(Effect.flip)).code,
            "provider_unavailable",
          );
          assert.equal(
            (yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId: "empty" })
              .pipe(Effect.flip)).code,
            "invalid_request",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId)).runs.length,
            0,
          );
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const { layerRegistry, layerSettings, layerThreads } = makeRealOrchestratorDeps(
          "mcp-wait-cancelled",
          [
            {
              instanceId: codexInstanceId,
              driver,
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("unused"),
            },
          ],
          { providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } } },
        );
        const waiting = yield* Deferred.make<void>();
        const layerWatchedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (threads) => ({
            ...threads,
            streamStoredEventsFrom: (input) =>
              Stream.unwrap(
                Deferred.succeed(waiting, undefined).pipe(
                  Effect.as(threads.streamStoredEventsFrom(input)),
                ),
              ),
          })),
        ).pipe(Layer.provideMerge(layerThreads));
        const remoteEnvId = EnvironmentId.make("environment:mcp-providers-box");
        const layerRemote = Layer.unwrap(
          Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
            Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_s, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: {
                      environmentId: remoteEnvId,
                      threadId: ThreadId.make("thread:remote-child"),
                      label: "Box",
                      title: input.title ?? "MCP parent",
                    },
                    completionWake: "settled_only",
                  });
                  return {
                    taskId: (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
                      .id,
                  };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed("queued" as const),
            }),
          ),
        ).pipe(Layer.provide(layerWatchedThreads));
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
        ];
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerWatchedThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerRegistry,
              layerSettings,
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshInstance: () => Effect.succeed(providers),
              }),
              Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              layerRemote,
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* startParentThread(
            orchestrator,
            parentThreadId,
            projectId,
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            "full-access",
            null,
            "Delegate.",
          );
          const call = yield* service
            .delegateTask(scope, {
              task: "Review.",
              title: "Review\nIgnore",
              ...(placement === "remote" ? { target: { environmentId: remoteEnvId } } : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          yield* Fiber.interrupt(call);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (s) => s.origin === "app_owned",
          );
          assert.deepInclude(task, { status: "running", completionWake: "always" });
          const resumed = yield* service.taskStatus(scope, task!.id);
          assert.equal(resumed.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
          if (placement === "remote") assert.equal(resumed.status, "queued");
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const altId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const parentSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
          runId: parentRunId,
          parentNodeId,
          createdBy: "agent",
        });
        for (const tc of [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selected: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "fallback-to-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selected: altId,
            candidateDriver: driver,
          },
          {
            name: "no-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selected: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-none",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selected: null,
            candidateDriver: ProviderDriverKind.make("claudeAgent"),
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selected: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selected: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selected: altId,
            candidateDriver: driver,
          },
        ] as const) {
          const dispatched = yield* Ref.make<
            ReadonlyArray<{ type: string; modelSelection: { instanceId: string; model: string } }>
          >([]);
          let delegated = false;
          const deps = makeDelegateDeps({
            threads: {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (c) => [
                  ...c,
                  command as {
                    type: string;
                    modelSelection: { instanceId: string; model: string };
                  },
                ]).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as(dispatchedSubagentResult(task) as never),
                ),
            },
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                enabled: tc.inheritedEnabled,
              }),
              providerSnapshot({
                instanceId: altId,
                driver: tc.candidateDriver,
                model: "codex-alt-model",
                enabled: tc.peerEnabled,
              }),
            ],
            adapters: [codexInstanceId, altId],
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              tc.name === "inherited-unavailable"
                ? undefined
                : tc.explicit
                  ? { providerInstanceId: tc.selected ?? codexInstanceId }
                  : { driverKind: tc.candidateDriver };
            if (tc.selected === null) {
              assert.equal(
                (yield* service
                  .delegateTask(scope, {
                    task: "Sum.",
                    target,
                    mode: "async",
                    clientRequestId: tc.name,
                  })
                  .pipe(Effect.flip)).code,
                "provider_unavailable",
                tc.name,
              );
              assert.deepEqual(yield* Ref.get(dispatched), [], tc.name);
              return;
            }
            assert.equal(
              (yield* service.delegateTask(scope, {
                task: "Sum.",
                target,
                mode: "async",
                clientRequestId: tc.name,
              })).status,
              "running",
              tc.name,
            );
            const req = (yield* Ref.get(dispatched))[0]!;
            assert.equal(req.modelSelection.instanceId, tc.selected, tc.name);
            if (tc.name === "healthy-inherited")
              assert.deepEqual(req.modelSelection, parentSelection, tc.name);
            else assert.equal(req.modelSelection.model, "codex-alt-model", tc.name);
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const scheduledProjectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const supervisedClient = makeTestScope("scheduled", undefined, "approval-required");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId: scheduledProjectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://che.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      makeScheduledService({
        getThreadShell: (threadId) =>
          Effect.succeed(threadId === boundThreadId ? boundThread : null),
        project: { defaultModelSelection: saved.modelSelection },
        list: () =>
          created === undefined
            ? Effect.succeed({ tasks })
            : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
        upsert: (input) =>
          Ref.update(upserted, (c) => c + 1).pipe(
            Effect.andThen(
              created === undefined || input.commandId === undefined
                ? Effect.void
                : Ref.set(created, [
                    {
                      ...saved,
                      id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                    },
                  ]),
            ),
            Effect.as({ task: saved }),
          ),
      });

    it.effect(
      "hides webhook URLs on list/update, returns them on create, and blocks raised bound tasks and replays",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const hook = task({});
          const timer = task({
            schedule: { type: "interval", everyMs: 3_600_000 },
            webhook: undefined,
          });
          const mcp1 = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service([hook], null, upserted)),
          );
          assert.deepEqual(
            (yield* mcp1.listScheduledTasks(supervisedClient, {
              projectId: scheduledProjectId,
            })).tasks.map((s) => [s.webhookUrl, s.webhookSignature]),
            [[undefined, "none"]],
          );
          assert.equal(
            (yield* mcp1.scheduleTask(supervisedClient, {
              projectId: scheduledProjectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            })).webhookUrl,
            "https://che.example/hooks/secret",
          );
          const mcp2 = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service([timer], null, upserted, hook)),
          );
          assert.equal(
            (yield* mcp2.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            })).webhookUrl,
            undefined,
          );

          const bound = task({ threadId: boundThreadId });
          const boundUpserts = yield* Ref.make(0);
          const mcpBound = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                boundUpserts,
                bound,
              ),
            ),
          );
          assert.equal(
            (yield* mcpBound
              .updateScheduledTask(supervisedClient, { scheduledTaskId: bound.id, prompt: "Other" })
              .pipe(Effect.flip)).code,
            "runtime_mode_escalation_denied",
          );
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const replayUpserts = yield* Ref.make(0);
          const mcpReplay = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                replayUpserts,
                bound,
                created,
              ),
            ),
          );
          yield* mcpReplay.scheduleTask(supervisedClient, {
            projectId: scheduledProjectId,
            prompt: "Check",
            schedule: { type: "webhook" },
            freshSession: true,
            clientRequestId: "nightly",
          });
          assert.equal(
            (yield* mcpReplay
              .scheduleTask(supervisedClient, {
                projectId: scheduledProjectId,
                prompt: "Other",
                schedule: { type: "webhook" },
                freshSession: true,
                clientRequestId: "nightly",
              })
              .pipe(Effect.flip)).code,
            "runtime_mode_escalation_denied",
          );
          assert.equal(yield* Ref.get(replayUpserts), 1);
        }),
    );
  });

  it.effect.each([
    {
      name: "project default master",
      remote: "origin",
      remoteDefault: "master",
      refs: [],
      baseRef: "origin/master",
    },
    {
      name: "no remote, only master",
      remote: null,
      remoteDefault: null,
      refs: ["refs/heads/master"],
      baseRef: "master",
    },
    {
      name: "no recorded HEAD",
      remote: "origin",
      remoteDefault: null,
      refs: ["refs/heads/master", "refs/remotes/origin/main"],
      baseRef: "origin/main",
    },
    {
      name: "gone recorded HEAD branch",
      remote: "origin",
      remoteDefault: "main",
      refs: ["refs/heads/main", "refs/remotes/origin/master"],
      baseRef: "origin/master",
    },
    {
      name: "non-origin remote",
      remote: "upstream",
      remoteDefault: "develop",
      refs: ["refs/remotes/upstream/develop"],
      baseRef: "upstream/develop",
    },
  ])(
    "unbound scheduled task base branch ($name) starts from $baseRef",
    ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const baseProjectId = ProjectId.make("project:scheduled-base");
        const existing: ScheduledTask = {
          id: ScheduledTaskId.make("scheduled-task:base"),
          title: "Nightly",
          prompt: "Check",
          enabled: true,
          schedule: { type: "interval", everyMs: 3_600_000 },
          projectId: baseProjectId,
          threadId: null,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: "2026-10-05T00:00:00.000Z",
          updatedAt: "2026-10-05T00:00:00.000Z",
          nextRunAt: null,
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        };
        const fail = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeScheduledService({
              git: {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(fail(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.length === 0 || refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(fail(cwd, "Needed a single revision")),
              },
              project: {
                workspaceRoot: "/repo/scheduled-base",
                defaultModelSelection: existing.modelSelection,
              },
              list: () => Effect.succeed({ tasks: [existing] }),
              upsert: (input: ScheduledTaskUpsertInput) =>
                Ref.update(saved, (s) => [...s, input.workspaceStrategy]).pipe(
                  Effect.as({ task: existing }),
                ),
            }),
          ),
        );
        yield* mcp.scheduleTask(makeTestScope("scheduled-base", undefined, "approval-required"), {
          projectId: baseProjectId,
          prompt: "Check",
          schedule: { type: "interval", everyMs: 3_600_000 },
        });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const providers = [
          {
            ...providerSnapshot({ instanceId: codexInstanceId, driver, model: inherited.model }),
            models: [
              ...[inherited.model, "other-model"].map((m) => ({
                slug: m,
                name: m,
                isCustom: false,
                capabilities: null,
                ...(m === inherited.model ? { aliases: ["gpt"] } : {}),
              })),
              {
                slug: "ultracode-model",
                name: "ultracode-model",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select" as const,
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                    { id: "ultracode", label: "Ultracode", type: "boolean" as const },
                  ],
                },
              },
            ],
          },
          providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
          {
            ...providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      role: "reasoning" as const,
                      label: "Thinking",
                      type: "select" as const,
                      options: [
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ];
        for (const tc of [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          { name: "clear array", target: { options: [] }, expected: { ...inherited, options: [] } },
          {
            name: "clear object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          { name: "alias", target: { model: "GPT" }, expected: { ...inherited, model: "GPT" } },
          {
            name: "parent alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "ag suffix",
            target: { providerInstanceId: antigravityInstanceId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "ag override",
            target: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "ag clear",
            target: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon-high",
              options: {},
            },
            expected: { instanceId: antigravityInstanceId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "ultracode",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
        ] as const) {
          const commands: Array<{ modelSelection: unknown }> = [];
          const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
            providerInstanceId: tc.expected.instanceId,
            model: tc.expected.model,
          });
          const deps = makeDelegateDeps({
            threads: {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(
                        commands.length > 0 ? [task] : [],
                        "parent" in tc ? tc.parent : inherited,
                      )
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command as { modelSelection: unknown });
                  return dispatchedSubagentResult(task) as never;
                }),
            },
            providers,
            adapters: [codexInstanceId, peerId, antigravityInstanceId],
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            assert.deepEqual(
              (yield* service.capabilities(scope)).inheritedOptions,
              inherited.options,
            );
            yield* service.delegateTask(scope, {
              task: "Review.",
              target: yield* decodeTarget(tc.target),
              mode: "async",
              clientRequestId: tc.name,
            });
            assert.deepEqual(commands[0]?.modelSelection, tc.expected, tc.name);
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_che/session-mode", value: "yolo" }] as const;
      const providers = [
        {
          ...providerSnapshot({
            instanceId: agentId,
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "default",
          }),
          models: [
            {
              slug: "default",
              name: "Default",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "_che/session-mode",
                    label: "Mode",
                    type: "select" as const,
                    role: "mode" as const,
                    options: [
                      { id: "ask", label: "Ask" },
                      { id: "yolo", label: "YOLO" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ];
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>,
      ) => {
        const commands: Array<{ modelSelection: { options: unknown } }> = [];
        const task = makeSubagentTask(taskId, parentThreadId, childThreadId, {
          providerInstanceId: agentId,
          model: "default",
        });
        const deps = makeDelegateDeps({
          threads: {
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) => {
              const p = parentProjection(commands.length > 0 ? [task] : [], {
                instanceId: agentId,
                model: "default",
                ...(held ? { options: held } : {}),
              });
              return Effect.succeed(
                threadId === parentThreadId
                  ? { ...p, thread: { ...p.thread, runtimeMode } }
                  : childProjection,
              );
            },
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { modelSelection: { options: unknown } });
                return dispatchedSubagentResult(task) as never;
              }),
          },
          providers,
          adapters: [agentId],
        });
        return Effect.gen(function* () {
          const outcome = yield* (yield* OrchestratorMcpService.OrchestratorMcpService)
            .delegateTask(scope, {
              task: "Review.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held ? "held" : "new"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
      };
      const refused = yield* delegateFrom("approval-required");
      assert.isTrue(
        Exit.isFailure(refused.outcome) &&
          JSON.stringify(refused.outcome).includes("runtime_mode_escalation_denied"),
      );
      assert.lengthOf(refused.commands, 0);
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access"),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome));
        assert.deepEqual(allowed.commands[0]?.modelSelection.options, mode);
      }
    }),
  );

  it.effect(
    "resolveRuntimeMode steps an inherited mode down to the broadest one the provider offers",
    () =>
      Effect.gen(function* () {
        const muse = {
          modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
          supportedRuntimeModes: ["approval-required", "full-access"] as const,
        };
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client = makeTestScope("thread-list");
  const shell = (id: string, projectId: string, snoozed: boolean, waiting = false) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent" as const,
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command" as const, awaited: true as const },
        ]
      : [],
  });
  const shells = [
    shell("thread:a-snoozed", "project:a", true),
    shell("thread:a-awake", "project:a", false),
    shell("thread:b-snoozed", "project:b", true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
  ];
  const listService = (indexed: ReadonlyArray<OrchestrationV2ThreadShell>, available = indexed) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerSettings.layerTest(),
          layerNoProviders,
          layerLocalTasks,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            listActiveThreadPage: ({ projectId, cursor, limit }) => {
              const threads = indexed.filter(
                (t) => projectId === null || t.projectId === projectId,
              );
              return Effect.succeed({
                total: threads.length,
                threads: threads.slice(cursor, cursor + limit),
              });
            },
            listProjectThreads: (input) =>
              Effect.succeed(
                indexed.filter(
                  (t) => input.projectId === undefined || t.projectId === input.projectId,
                ),
              ),
            listActiveShellIndex: () =>
              Effect.succeed(
                indexed.map((t) => ({
                  ...t,
                  mayBeLive: isLiveSubagentShell(t),
                  hasRemoteTasks: false,
                })),
              ),
            getShellSnapshot: (options) =>
              Effect.succeed({
                threads: available.filter((t) =>
                  (options?.threadIds ?? indexed.map((r) => r.id)).includes(t.id),
                ),
              } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              indexed.some((t) => t.projectId === id)
                ? Effect.succeedSome({
                    id,
                    title: id,
                    workspaceRoot: `/projects/${id}`,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-10-18T00:00:00.000Z",
                    updatedAt: "2026-10-18T00:00:00.000Z",
                    deletedAt: null,
                  })
                : Effect.succeedNone,
          }),
        ),
      ),
    );

  it.effect(
    "enforces orchestration capability, filters snoozed/awaited threads, and caps page byte budget",
    () =>
      Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        assert.equal(
          (yield* mcp
            .waitForThread({ ...client, capabilities: new Set() }, { threadId: shells[0]!.id })
            .pipe(Effect.flip)).code,
          "capability_denied",
        );
        const snoozed = yield* mcp.listThreads(client, {
          allProjects: true,
          projectId: ProjectId.make("project:a"),
          snoozed: true,
        });
        assert.isNull(snoozed.projectId);
        assert.deepStrictEqual(
          snoozed.threads.map((t) => [t.threadId, t.projectId, t.blockedOnThreadWait]),
          [
            [ThreadId.make("thread:a-snoozed"), ProjectId.make("project:a"), false],
            [ThreadId.make("thread:b-snoozed"), ProjectId.make("project:b"), true],
          ],
        );
        assert.deepStrictEqual(
          (yield* mcp.listThreads(client, {
            projectId: ProjectId.make("project:a"),
            statuses: ["preparing", "queued", "starting", "running", "waiting"],
          })).threads.map((t) => t.threadId),
          ["thread:a-awaiting-command"],
        );
      }).pipe(Effect.provide(listService(shells))),
  );

  it.effect("keeps a page within the result budget and resumes at the thread left out", () => {
    const threads = Array.from({ length: 100 }, (_, i) =>
      shell(`thread:paged-${i}`, "project:paged", false),
    );
    const withShells = threads.slice(1).map((t, i) =>
      i === 0
        ? {
            ...t,
            title: "大".repeat(15_000),
            pendingBackgroundTasks: [
              { kind: "command" as const, taskId: "cmd", description: "test".repeat(10_000) },
            ],
          }
        : t,
    );
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed: Array<ThreadId> = [];
      let pages = 0;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: OrchestratorMcpThreadListResult = yield* mcp.listThreads(client, {
          allProjects: true,
          limit: 100,
          cursor,
        });
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
        listed.push(...page.threads.map((t) => t.threadId));
        pages += 1;
        cursor = page.nextCursor;
      }
      assert.isAbove(pages, 1);
      assert.deepStrictEqual(
        listed,
        withShells.map((t) => t.id),
      );
    }).pipe(Effect.provide(listService(threads, withShells)));
  });
});

describe("OrchestratorMcpService thread stop", () => {
  it.effect("stop targets the active run, not the queued message, and interrupts its child", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.4" };
      const threadId = ThreadId.make("thread:mcp-stop");
      const cwd = yield* checkpointWorkspace("mcp-thread-stop");
      const { layerRegistry, layerSettings, layerThreads } = makeRealOrchestratorDeps(
        "mcp-thread-stop",
        [
          {
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: (input) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                return {
                  instanceId,
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerSession: {
                    id: input.providerSessionId,
                    driver,
                    providerInstanceId: instanceId,
                    status: "ready",
                    cwd,
                    model: modelSelection.model,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(events),
                  ensureThread: ({ threadId: appThreadId }) =>
                    Effect.succeed({
                      id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: input.providerSessionId,
                      appThreadId,
                      ownerNodeId: null,
                      nativeThreadRef: {
                        driver,
                        nativeId: `native:${appThreadId}`,
                        strength: "strong",
                      },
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
                  startTurn: (turn) =>
                    Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: null,
                        ordinal: turn.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    }).pipe(Effect.asVoid),
                  steerTurn: () => Effect.die("unused"),
                  interruptTurn: () => Effect.void,
                  respondToRuntimeRequest: () => Effect.die("unused"),
                  readThreadSnapshot: () => Effect.die("unused"),
                  rollbackThread: () => Effect.die("unused"),
                  forkThread: () => Effect.die("unused"),
                };
              }),
          },
        ],
      );
      const layerTest = layerOrchestratorService.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerRegistry,
            layerSettings,
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            layerLocalTasks,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* startParentThread(
          orchestrator,
          threadId,
          ProjectId.make("project:mcp-stop"),
          modelSelection,
          "full-access",
          cwd,
          "work",
        );
        const awaitChildOrParentRunning = (filter: (threadId: ThreadId) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "provider-turn.updated" &&
                e.payload.status === "running" &&
                filter(e.threadId),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const running = yield* awaitChildOrParentRunning((id) => id === threadId);
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:later"),
          threadId,
          messageId: MessageId.make("message:later"),
          text: "later",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const runningRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.status === "running",
        )!;
        const childRunning = yield* awaitChildOrParentRunning((id) => id !== threadId);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: threadId,
          parentRunId: runningRun.id,
          parentNodeId: runningRun.rootNodeId!,
          task: "child work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
          .childThreadId!;
        assert.deepEqual(
          yield* service.interruptThread(makeTestScope("mcp-stop"), {
            threadId,
            stop: true,
            clientRequestId: "stop",
            reason: "Make room",
          }),
          { threadId, runId: runningRun.id, status: "interrupt_requested" },
        );
        const interruptMessages = (id: ThreadId) =>
          orchestrator
            .getThreadProjection(id)
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.flatMap((i) => (i.type === "run_interrupt_request" ? [i.message] : [])),
              ),
            );
        assert.deepEqual(yield* interruptMessages(threadId), ["Stopped by an agent: Make room"]);
        assert.deepEqual(yield* interruptMessages(childThreadId), [
          "Stopped by an agent: Make room",
        ]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

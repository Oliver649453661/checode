import { assert, it } from "@effect/vitest";
import {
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
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import { continuationStartRetryDelayMs } from "./RestartBackgroundNote.ts";
import { continueRestartedRun, restartContinuationRun } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");
const scratchProjectId = ProjectId.make("project:scratch");
const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

type CommitInput = Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0];
type WriteInput = Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0];

const makeProjection = (): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeRealRuntimeDeps = (settings?: Parameters<typeof ServerSettings.layerTest>[0]) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "prestart-" });
  const layerSettings = ServerSettings.layerTest(
    settings ?? { continueThreadsAfterServerUpdate: true },
  );
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerSourceControl = SourceControlProviderRegistry.layer.pipe(
    Layer.provide(
      Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    ),
    Layer.provide(layerVcs),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(
      TestSourceControlHost.layer({
        process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
      }),
    ),
  );
  const layerInstances = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Layer.provide(
      Layer.merge(ModelManifest.layerTest, SecretResolver.layer.pipe(Layer.provide(layerSettings))),
    ),
  );
  return Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    EffectOutbox.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(layerDb),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerSourceControl),
    Layer.provide(layerConfig),
    Layer.provideMerge(layerSettings),
    Layer.provide(layerInstances),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerPlatform),
    Layer.orDie,
  );
};

const makeRecovery = (input: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly getProjection?: ProjectionStore.ProjectionStoreV2Shape["getRuntimeRecoveryProjection"];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly eventSink?: Partial<EventSink.EventSinkV2Shape>;
  readonly outbox?: Partial<EffectOutbox.EffectOutboxV2Shape>;
}) => {
  const layerDeps = makeRealRuntimeDeps(input.settings);
  return ProviderRuntimeRecovery.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
            ...real,
            getRecoveryThreadIds: () => Effect.succeed(input.threadIds ?? [threadId]),
            getRuntimeRecoveryProjection:
              input.getProjection ?? (() => Effect.succeed(input.projection ?? makeProjection())),
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, (real) => ({
            ...real,
            ...input.eventSink,
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EffectWorker.OrchestrationEffectWorkerV2,
          Effect.map(EffectWorker.OrchestrationEffectWorkerV2, (real) => ({
            ...real,
            runRecoveryOnce: Effect.succeed(false),
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, (real) => ({
            ...real,
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            ...input.outbox,
          })),
        ).pipe(Layer.provide(layerDeps)),
      ).pipe(
        Layer.provideMerge(
          ServerSettings.layerTest(input.settings ?? { continueThreadsAfterServerUpdate: true }),
        ),
      ),
    ),
  );
};

const continuationDispatches = (
  projection: OrchestrationV2ThreadProjection,
  sourceRunId: RunId = runId,
  enabled = true,
) =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId, sourceRunId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
              ...real,
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                if (command.type === "message.dispatch") dispatches.push(command);
                return Effect.succeed({} as never);
              },
            })),
          ).pipe(Layer.provide(makeRealRuntimeDeps())),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: enabled }),
        ),
      ),
    );
    return dispatches;
  });

const cutMidTurn = (extra: Record<string, unknown> = {}): OrchestrationV2ThreadProjection => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
        ...extra,
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

const backgroundSubagent = {
  turnItem: {
    id: "turn-item:background-subagent",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "subagent",
    subagentId: "subagent:background",
    title: "Background reviewer",
    status: "running",
  },
  pendingBackgroundTasks: [],
  work: {
    kind: "subagent" as const,
    label: "Background reviewer",
    id: "turn-item:background-subagent",
  },
};

const devServer = {
  turnItem: {
    id: "turn-item:dev-server",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "command_execution",
    input: "vp run dev",
    status: "running",
    nativeItemRef: { driver, nativeId: "sh_dev", strength: "strong" },
  },
  pendingBackgroundTasks: [{ taskId: "sh_dev", kind: "command", description: "vp run dev" }],
  work: { kind: "shell" as const, label: "vp run dev", id: "turn-item:dev-server" },
};

const awaitedTaskBuild = {
  turnItem: {
    ...devServer.turnItem,
    id: "turn-item:awaited-build",
    input: "cargo build",
    nativeItemRef: { driver, nativeId: "sh_build", strength: "strong" },
  },
  pendingBackgroundTasks: [
    {
      taskId: "task-build",
      nativeItemId: "sh_build",
      kind: "command",
      description: "cargo build",
      awaited: true,
    },
  ],
  work: {
    kind: "shell" as const,
    label: "cargo build",
    id: "turn-item:awaited-build",
    awaited: true as const,
  },
};

it("requires matching saved native state and live session for an unfinished root run", () => {
  const projection = makeProjection();
  assert.equal(restartContinuationRun(projection, now)?.id, runId);
  for (const status of ["starting", "ready", "running", "waiting"]) {
    assert.equal(
      restartContinuationRun(
        {
          ...projection,
          providerSessions: [{ ...projection.providerSessions[0]!, status }],
        } as OrchestrationV2ThreadProjection,
        now,
      )?.id,
      runId,
    );
  }
  for (const invalid of [
    { ...projection, thread: { ...projection.thread, archivedAt: {} } },
    { ...projection, thread: { ...projection.thread, deletedAt: {} } },
    {
      ...projection,
      thread: { ...projection.thread, providerInstanceId: ProviderInstanceId.make("other") },
    },
    {
      ...projection,
      providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
    },
    {
      ...projection,
      providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" }],
    },
    { ...projection, providerTurns: [] },
    ...["queued", "preparing", "starting", "waiting", "completed", "cancelled", "failed"].map(
      (status) => ({ ...projection, runs: [{ ...projection.runs[0]!, status }] }),
    ),
  ]) {
    assert.isUndefined(restartContinuationRun(invalid as OrchestrationV2ThreadProjection, now));
  }
});

it.effect(
  "wakes a completed run whose awaited monitor was cancelled, with the note as prompt",
  () =>
    Effect.gen(function* () {
      const base = makeProjection();
      const projection = {
        ...base,
        runs: [
          {
            ...base.runs[0]!,
            status: "completed",
            restartCancelledBackgroundWork: [
              { kind: "monitor" as const, label: "Watch CI run 42", awaited: true as const },
              { kind: "shell" as const, label: "vp run dev" },
            ],
          },
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      } as unknown as OrchestrationV2ThreadProjection;
      const commands = yield* continuationDispatches(projection);
      assert.lengthOf(commands, 1);
      assert.equal(commands[0]!.restartContinuationOfRunId, runId);
      assert.include(commands[0]!.text, "- monitor: Watch CI run 42");
      assert.include(commands[0]!.text, "- shell: vp run dev");
    }),
);

it.effect.each([
  [false, undefined],
  [true, undefined],
  [false, true],
] as const)(
  "atomically records restart intent when opt-in is %s and project override is %s",
  ([enabled, projectOverride]) =>
    Effect.gen(function* () {
      const commits: Array<CommitInput> = [];
      const recovery = yield* makeRecovery({
        settings: {
          continueThreadsAfterServerUpdate: enabled,
          projectSettingsOverrides:
            projectOverride === undefined
              ? {}
              : {
                  [ProjectId.make("restart-project")]: {
                    continueThreadsAfterServerUpdate: projectOverride,
                  },
                },
        },
        eventSink: {
          commitCommand: (input) => {
            commits.push(input);
            return Effect.succeed({ committed: true, cancelledEffectCount: 1 } as never);
          },
        },
      });
      yield* recovery.reconcile("startup");
      const committed = commits[0]!;
      assert.isTrue(
        committed.events.some(
          (event) => event.type === "run.updated" && event.payload.status === "cancelled",
        ),
      );
      assert.lengthOf(committed.effects, (projectOverride ?? enabled) ? 1 : 0);
      if (projectOverride ?? enabled) {
        assert.deepEqual(committed.effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 1,
        });
      }
    }),
);

it.effect("lets a cut blocking delegate_task wake its parent like an async task", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const task = (id: string, completionWake: "settled_only" | "always", status: string) => ({
      id: NodeId.make(id),
      threadId,
      runId,
      origin: "app_owned",
      childThreadId: ThreadId.make(`thread:${id}`),
      driver,
      providerInstanceId: instanceId,
      completionWake,
      status,
    });
    const commits: Array<CommitInput> = [];
    const recovery = yield* makeRecovery({
      projection: {
        ...base,
        subagents: [
          task("task:waited", "settled_only", "running"),
          task("task:async", "always", "running"),
          task("task:finished", "settled_only", "completed"),
        ],
      } as unknown as OrchestrationV2ThreadProjection,
      eventSink: {
        commitCommand: (input) => {
          commits.push(input);
          return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
        },
      },
    });
    yield* recovery.reconcile("startup");
    assert.deepEqual(
      (commits[0]?.events ?? []).flatMap((event) =>
        event.type === "subagent.updated"
          ? [{ id: event.payload.id, completionWake: event.payload.completionWake }]
          : [],
      ),
      [{ id: NodeId.make("task:waited"), completionWake: "always" }],
    );
  }),
);

it.effect.each(["running", "waiting"] as const)(
  "wakes a %s run to restart the native subagent it waited on",
  (status) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const commits: Array<CommitInput> = [];
      const recovery = yield* makeRecovery({
        projection: {
          ...base,
          runs: [{ ...base.runs[0]!, status }],
          providerTurns: [
            { ...base.providerTurns[0]!, status: status === "waiting" ? "completed" : "running" },
          ],
          turnItems: [
            {
              id: "item:native",
              threadId,
              runId,
              nodeId: null,
              status: "running",
              type: "subagent",
              origin: "provider_native",
              providerThreadId: ProviderThreadId.make("provider-thread:child"),
              nativeItemRef: { driver, nativeId: "agent-1" },
              title: "Sleeper",
              childThreadId: ThreadId.make("thread:child"),
            },
            {
              id: "item:shell",
              threadId,
              runId,
              nodeId: null,
              status: "running",
              type: "command_execution",
              providerThreadId,
              input: "ls",
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection,
        eventSink: {
          commitCommand: (input) => {
            commits.push(input);
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        },
      });
      yield* recovery.reconcile("startup");
      const work = (commits[0]?.events ?? []).flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );
      assert.deepEqual(work, [
        {
          runId,
          restartCancelledBackgroundWork: [
            { kind: "subagent", label: "Sleeper (id agent-1)", id: "item:native" },
            ...(status === "waiting"
              ? [{ kind: "shell" as const, label: "ls", id: "item:shell" }]
              : []),
          ],
        },
      ]);
      assert.deepEqual(
        commits[0]?.effects.map((effect) => effect.request),
        [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }],
      );
    }),
);

it.effect("does not duplicate delivery and yields to newer user work or opt-out", () =>
  Effect.gen(function* () {
    let projection = cutMidTurn();
    const commands: Array<
      Parameters<ThreadManagementService.ThreadManagementService["Service"]["dispatch"]>[0]
    > = [];
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
        ...real,
        getThreadRecords: () => Effect.succeed(projection),
        recoverDelegatedTask: () => Effect.void,
        dispatch: (command) => {
          commands.push(command);
          if (command.type === "message.dispatch") {
            projection = { ...projection, messages: [{ id: command.messageId } as never] };
          }
          return Effect.succeed({} as never);
        },
      })),
    ).pipe(Layer.provide(makeRealRuntimeDeps()));
    const run = (enabled = true) =>
      continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            layerThreads,
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: enabled }),
          ),
        ),
      );
    yield* run();
    yield* run();
    assert.lengthOf(commands, 1);

    projection = {
      ...projection,
      messages: [],
      runs: [
        ...projection.runs,
        {
          ...projection.runs[0]!,
          id: RunId.make("run:user-newer"),
          ordinal: 2,
          status: "completed",
        },
      ],
    };
    yield* run();
    assert.lengthOf(commands, 1);

    projection = { ...projection, runs: [projection.runs[0]!] };
    yield* run(false);
    assert.lengthOf(commands, 1);
  }),
);

it.effect.each([
  [scratchProjectId, backgroundSubagent, true],
  [ProjectId.make("restart-project"), devServer, false],
  [ProjectId.make("restart-project"), awaitedTaskBuild, true],
] as const)(
  "cleans up background work of a completed run in project %s and wakes only when awaited",
  ([projectId, background, wakes]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const projection = {
        ...base,
        thread: { ...base.thread, projectId },
        runs: [{ ...base.runs[0]!, status: "completed" }],
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            pendingBackgroundTasks: background.pendingBackgroundTasks,
          },
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
        turnItems: [background.turnItem],
        subagents:
          background === backgroundSubagent
            ? [
                {
                  id: "subagent:background",
                  runId,
                  origin: "provider_native",
                  driver,
                  providerInstanceId: instanceId,
                  status: "running",
                },
              ]
            : [],
      } as unknown as OrchestrationV2ThreadProjection;
      const commits: Array<CommitInput> = [];
      const recovery = yield* makeRecovery({
        projection,
        eventSink: {
          commitCommand: (input) => {
            commits.push(input);
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        },
      });
      yield* recovery.reconcile("startup");
      assert.deepEqual(
        commits[0]!.effects.map((effect) => effect.request),
        wakes
          ? [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }]
          : [],
      );
      const note = commits[0]!.events.find(
        (event) => event.type === "run.background-work-cancelled",
      );
      assert.deepEqual(note?.payload.restartCancelledBackgroundWork, [background.work]);
    }),
);

it("does not wake a settled run for work left by a session that already stopped", () => {
  const base = makeProjection();
  const projection = {
    ...base,
    runs: [{ ...base.runs[0]!, status: "completed" }],
    providerThreads: [{ ...base.providerThreads[0]!, status: "idle" }],
    turnItems: [backgroundSubagent.turnItem],
  } as unknown as OrchestrationV2ThreadProjection;
  assert.equal(restartContinuationRun(projection, now)?.id, runId);
  for (const status of ["stopped", "error"]) {
    assert.isUndefined(
      restartContinuationRun(
        {
          ...projection,
          providerSessions: [{ ...projection.providerSessions[0]!, status }],
        } as OrchestrationV2ThreadProjection,
        now,
      ),
    );
  }
});

it.effect("does not cancel or resume a run that completes while shutdown intent commits", () =>
  Effect.gen(function* () {
    let projection = makeProjection();
    const commits: Array<CommitInput> = [];
    const recovery = yield* makeRecovery({
      getProjection: () => Effect.sync(() => projection),
      eventSink: {
        writeWithEffects: (input) =>
          Effect.sync(() => {
            assert.lengthOf(input.events, 0);
            projection = {
              ...projection,
              runs: [{ ...projection.runs[0]!, status: "completed" }],
            };
            return [];
          }),
        commitCommand: (input) => {
          commits.push(input);
          return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
        },
      },
    });
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    assert.isFalse(
      commits.some((commit) => commit.events.some((event) => event.type === "run.updated")),
    );
    assert.deepEqual(yield* continuationDispatches(projection), []);
  }),
);

it.effect.each([
  [3, "running"],
  [3, "completed"],
] as const)("persists recovery count for %s %s work", ([previousCount, status]) =>
  Effect.gen(function* () {
    const base = makeProjection();
    const source = RunId.make("run:previous-loss");
    const commits: Array<CommitInput> = [];
    const recovery = yield* makeRecovery({
      projection: {
        ...base,
        runs: [
          {
            ...base.runs[0]!,
            status,
            restartContinuationOfRunId: source,
            requestedAt: DateTime.subtract(now, { minutes: 22 }),
          },
        ],
        providerTurns: [
          { ...base.providerTurns[0]!, status: status === "running" ? "running" : "completed" },
        ],
        turnItems: status === "running" ? [] : [backgroundSubagent.turnItem],
      } as unknown as OrchestrationV2ThreadProjection,
      eventSink: {
        commitCommand: (input) => {
          commits.push(input);
          return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
        },
      },
      outbox: {
        get: (id) =>
          Effect.succeed(
            id === `effect:restart-continuation:${source}`
              ? Option.some({
                  request: {
                    type: "provider-runtime.continue",
                    sourceRunId: source,
                    processLossCount: previousCount,
                  },
                } as EffectOutbox.OrchestrationEffectV2)
              : Option.none(),
          ),
      },
    });
    yield* recovery.reconcile("startup");
    assert.deepEqual(commits[0]?.effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: status === "running" ? previousCount + 1 : 1,
    });
  }),
);

it.effect("continues a cut run past queued follow-ups and ignores runs stopped by user", () =>
  Effect.gen(function* () {
    const queuedFollowUp = {
      id: RunId.make("run:queued"),
      ordinal: 2,
      providerInstanceId: instanceId,
      providerThreadId,
      status: "queued",
      queueHeld: true,
    };
    const cut = cutMidTurn();
    const continued = yield* continuationDispatches({
      ...cut,
      runs: [...cut.runs, queuedFollowUp],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.lengthOf(continued, 1);
    assert.include(continued[0]!.text, "Continue where you left off");

    const stopped = yield* continuationDispatches({
      ...cut,
      turnItems: [{ id: "turn-item:interrupt", runId, type: "run_interrupt_request" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(stopped, []);

    const completedTurn = yield* continuationDispatches({
      ...cut,
      providerTurns: [{ ...cut.providerTurns[0]!, status: "completed" }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(completedTurn, []);
  }),
);

it("backs off twice from a continuation the provider never took, then lets it fail", () => {
  const base = makeProjection();
  const failedStart = (id: string, of: RunId) => ({
    ...base.runs[0]!,
    id: RunId.make(id),
    activeAttemptId: RunAttemptId.make(`attempt:${id}`),
    status: "failed" as const,
    restartContinuationOfRunId: of,
  });
  const first = failedStart("run:retry-1", runId);
  const second = failedStart("run:retry-2", first.id);
  const third = failedStart("run:retry-3", second.id);
  const projection = (failureClass = "provider_error", providerTurns = base.providerTurns) =>
    ({
      runs: [{ ...base.runs[0]!, status: "cancelled" }, first, second, third],
      providerTurns,
      turnItems: [first, second, third].map((run) => ({
        id: `error:${run.id}`,
        type: "error",
        status: "failed",
        runId: run.id,
        nodeId: run.rootNodeId,
        ordinal: 1,
        updatedAt: now,
        failure: { class: failureClass, message: "Failed.", code: null, retryable: null },
      })),
    }) as unknown as Parameters<typeof continuationStartRetryDelayMs>[1];
  assert.deepEqual(
    [first, second, third].map((run) => continuationStartRetryDelayMs(run, projection())),
    [60_000, 180_000, undefined],
  );
  for (const failureClass of ["usage_limit", "permission_error", "validation_error"]) {
    assert.isUndefined(continuationStartRetryDelayMs(first, projection(failureClass)));
  }
  assert.isUndefined(
    continuationStartRetryDelayMs(
      first,
      projection("provider_error", [
        { ...base.providerTurns[0]!, runAttemptId: first.activeAttemptId, status: "failed" },
      ] as never),
    ),
  );
});

it.effect.each([
  ["user_input", "pending", "live", false],
  ["user_input", "expired", "not_resumable", false],
  ["user_input", "resolved", "live", true],
  ["user_input", "pending", "message", true],
  ["dynamic_tool_call", "pending", "live", true],
] as const)(
  "a %s request that is %s with %s capability allows continuation: %s",
  ([kind, status, capability, shouldContinue]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const runtimeRequests = [
        {
          id: RuntimeRequestId.make("request:restart"),
          nodeId: NodeId.make("node:restart-question"),
          providerTurnId: base.providerTurns[0]!.id,
          kind,
          status,
          responseCapability:
            capability === "live"
              ? { type: capability, providerSessionId: sessionId }
              : capability === "not_resumable"
                ? { type: capability, reason: "The server restarted." }
                : { type: capability },
        },
      ];
      assert.equal(
        restartContinuationRun(
          { ...base, runtimeRequests } as unknown as OrchestrationV2ThreadProjection,
          now,
        ) !== undefined,
        shouldContinue,
      );
      const cut = {
        ...cutMidTurn(),
        runtimeRequests,
      } as unknown as OrchestrationV2ThreadProjection;
      assert.lengthOf(yield* continuationDispatches(cut), shouldContinue ? 1 : 0);
    }),
);

it.effect("isolates per-thread failures and waits for concurrent shutdown writes", () =>
  Effect.gen(function* () {
    const brokenThreadId = ThreadId.make("thread:broken");
    const writes: Array<WriteInput> = [];
    const isolated = yield* makeRecovery({
      threadIds: [brokenThreadId, threadId],
      getProjection: (id) =>
        id === brokenThreadId
          ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }))
          : Effect.succeed(makeProjection()),
      eventSink: {
        writeWithEffects: (input) =>
          Effect.sync(() => {
            writes.push(input);
            return [];
          }),
      },
    });
    yield* isolated.prepareForShutdown;
    assert.deepEqual(
      writes.map((write) => write.effects[0]?.request),
      [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 0 }],
    );

    const bothReading = yield* Deferred.make<void>();
    const bothWriting = yield* Deferred.make<void>();
    const committed = yield* Deferred.make<void>();
    let reads = 0;
    let writeCount = 0;
    const concurrent = yield* makeRecovery({
      threadIds: [threadId, ThreadId.make("thread:second")],
      getProjection: () =>
        Effect.gen(function* () {
          if (++reads === 2) yield* Deferred.succeed(bothReading, undefined);
          yield* Deferred.await(bothReading);
          return makeProjection();
        }),
      eventSink: {
        writeWithEffects: () =>
          Effect.gen(function* () {
            if (++writeCount === 2) yield* Deferred.succeed(bothWriting, undefined);
            yield* Deferred.await(committed);
            return [];
          }),
      },
    });
    const fiber = yield* concurrent.prepareForShutdown.pipe(Effect.forkChild);
    yield* Deferred.await(bothWriting);
    assert.isUndefined(fiber.pollUnsafe());
    yield* Deferred.succeed(committed, undefined);
    yield* Fiber.join(fiber);
  }),
);

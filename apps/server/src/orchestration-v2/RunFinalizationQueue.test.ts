import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  GitCommandError,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as CheckpointRollback from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderTurnControl from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequests from "./RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitles from "./ThreadTitleRegenerationService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";

const threadId = ThreadId.make("thread:finalization-queue");
const runId = RunId.make("run:finalization-queue");
const scopeId = CheckpointScopeId.make("scope:finalization-queue");
const captureEffect = {
  id: "effect:capture",
  commandId: CommandId.make("cmd:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};
const startEffect = {
  id: "effect:start",
  commandId: CommandId.make("cmd:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const makeWorker = (
  calls: string[],
  capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>,
) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "rfq-" }).pipe(
    Layer.provide(layerPlatform),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
    TaskFolderStore.layer,
    ProjectionMaintenance.layer,
  ).pipe(Layer.provide(layerDb), Layer.provide(layerPlatform));
  const layerEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDb)),
    Layer.provide(layerPlatform),
  );
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerGit = GitVcsDriver.layer.pipe(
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
  const layerEnrichment = ProjectEnrichment.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(CheProjectFileLoader.layer),
        Layer.provide(WorkspacePaths.layer),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerEnrichment,
        WorkspacePaths.layer,
        layerEventSink,
        IdAllocator.layer,
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink), Layer.provide(layerDb)),
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provide(layerDb),
    Layer.provide(layerSettings),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerPullRequests = PullRequestService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        PullRequestProviderRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
          ),
        ),
        PullRequestFilesViewed.layer.pipe(Layer.provide(layerDb)),
        PullRequestReadCache.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform)),
        layerSourceControl,
        SourceControlRateLimit.layer,
        RepositoryIdentityResolver.layer.pipe(Layer.provide(layerPlatform)),
        layerProjectService,
      ),
    ),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(layerPlatform),
  );
  const layerTestkitIsolated = Layer.effectContext(
    Layer.build(ProviderTurnStartServiceTestkit.layer),
  );
  const layerVcsStatus = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTestkitIsolated,
        BackgroundPolicy.layer.pipe(
          Layer.provide(layerSettings),
          Layer.provide(
            HostPowerMonitor.layer.pipe(Layer.provide(DesktopTelemetryReceiver.layerTest())),
          ),
        ),
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(
          Layer.provide(layerStores),
          Layer.provide(layerSettings),
        ),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerRuntime = RuntimeLayer.layer.pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(layerDb),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerSourceControl),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerInstances),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerTestkitIsolated),
    Layer.provide(layerPlatform),
  );
  const layerCheckpointService = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        CheckpointStore.layer.pipe(Layer.provide(layerVcs)),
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
  const layerCheckpointCapture = CheckpointCapture.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointService,
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerRuntimePolicy = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      WorkspaceFolders.layer.pipe(
        Layer.provide(layerStores),
        Layer.provide(layerGit),
        Layer.provide(TaskFolderStore.layer.pipe(Layer.provide(layerDb))),
      ),
    ),
    Layer.provide(AgentSourceControlEnvironment.layerNone),
    Layer.provide(layerStores),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerCheckpointRollback = CheckpointRollback.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerCheckpointService,
        layerEventSink,
        IdAllocator.layer,
        layerRuntime,
        layerRuntimePolicy,
        layerTestkitIsolated,
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerTurnControl = ProviderTurnControl.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerEventSink, McpAppModelContext.layerEmpty, layerStores, layerRuntime),
    ),
  );
  const layerRuntimeRequests = RuntimeRequests.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerRuntime)),
  );
  const layerThreadTitles = ThreadTitles.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRuntime,
        layerStores,
        TextGeneration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerInstances,
              layerSourceControl,
              layerSettings,
              ProviderInstallationGate.layer,
            ),
          ),
        ),
      ),
    ),
    Layer.provide(layerSettings),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerInstances,
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        layerGit,
      ),
    ),
  );
  const layerTurnStart = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        layerRuntime,
        ProviderAuthService.layer.pipe(
          Layer.provide(Layer.mergeAll(layerInstances, layerStores, layerRuntime)),
        ),
        RunExecutionService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              McpAppModelContext.layerEmpty,
              PreviewAgentActivity.layer,
              layerCheckpointService,
              layerEventSink,
              IdAllocator.layer,
              layerIngestor,
              layerStores,
              ThreadCommandExecutor.layer,
            ),
          ),
          Layer.provide(layerSettings),
        ),
        layerRuntimePolicy,
        layerThreadWorktreeRestore.pipe(
          Layer.provide(layerTestkitIsolated),
          Layer.provide(layerConfig),
          Layer.provide(layerSettings),
          Layer.provide(layerPlatform),
        ),
        layerTestkitIsolated,
      ),
    ),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );

  const projections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
      ...real,
      getCheckpointRefresh: () =>
        Effect.succeed({ scopes: [{ id: scopeId, cwd: "/repo", hasCheckpointForRun: false }] }),
      getThreadShell: () => Effect.succeed(null),
    })),
  ).pipe(Layer.provide(layerStores));
  const observer = Layer.fresh(RunFinalization.layerObserver).pipe(
    Layer.provide(
      Layer.mergeAll(
        projections,
        layerProjectService,
        layerEnrichment,
        Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          Effect.map(WorkspaceEntries.WorkspaceEntries, (real) => ({
            ...real,
            refresh: () => Effect.void,
          })),
        ).pipe(Layer.provide(layerWorkspaceEntries)),
        Layer.effect(
          PullRequestService.PullRequestService,
          Effect.map(PullRequestService.PullRequestService, (real) => ({
            ...real,
            refreshAfterTurn: () => Effect.void,
          })),
        ).pipe(Layer.provide(layerPullRequests)),
        Layer.effect(
          VcsStatusBroadcaster.VcsStatusBroadcaster,
          Effect.map(VcsStatusBroadcaster.VcsStatusBroadcaster, (real) => ({
            ...real,
            refreshLocalStatus: () =>
              Effect.sync(() => calls.push("refresh")).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "status",
                      command: "git",
                      cwd: "/repo",
                      detail: "timeout",
                    }),
                  ),
                ),
              ),
          })),
        ).pipe(Layer.provide(layerVcsStatus)),
      ),
    ),
  );
  const finalization = Layer.fresh(RunFinalization.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        projections,
        observer,
        Layer.effect(
          CheckpointCapture.CheckpointCaptureServiceV2,
          Effect.map(CheckpointCapture.CheckpointCaptureServiceV2, (real) => ({
            ...real,
            execute: () => Effect.sync(() => calls.push("capture")).pipe(Effect.andThen(capture)),
          })),
        ).pipe(Layer.provide(layerCheckpointCapture)),
      ),
    ),
  );
  const executor = Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(
      Layer.mergeAll(
        finalization,
        layerRuntime,
        layerTurnControl,
        Layer.effect(
          CheckpointRollback.CheckpointRollbackServiceV2,
          Effect.map(CheckpointRollback.CheckpointRollbackServiceV2, (real) => ({
            ...real,
            execute: () => Effect.sync(() => calls.push("rollback")).pipe(Effect.asVoid),
          })),
        ).pipe(Layer.provide(layerCheckpointRollback)),
        layerRuntimeRequests,
        layerThreadTitles,
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) => ({
            ...real,
            recoverDelegatedTask: () => Effect.void,
          })),
        ).pipe(Layer.provide(layerRuntime)),
        layerStores,
        layerSettings,
        Layer.effect(
          ProviderTurnStart.ProviderTurnStartServiceV2,
          Effect.map(ProviderTurnStart.ProviderTurnStartServiceV2, (real) => ({
            ...real,
            start: () => Effect.sync(() => calls.push("start")).pipe(Effect.asVoid),
          })),
        ).pipe(Layer.provide(layerTurnStart)),
      ),
    ),
  );
  return Layer.fresh(
    Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(Layer.merge(executor, layerStores)),
      Layer.provide(layerInstances),
      Layer.provide(layerGit),
      Layer.provide(layerVcs),
      Layer.provide(VcsProcess.layer),
      Layer.provide(FeatureFlags.layerTest()),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(layerSettings),
      Layer.provide(layerPlatform),
      Layer.orDie,
    ),
  );
};

it.effect.each([false, true])(
  "gates next turn on capture failure=%s, ignoring git refresh failures",
  (captureFails) => {
    const calls: string[] = [];
    const failure = new CheckpointCapture.CheckpointCaptureExecutionError({
      threadId,
      runId,
      scopeId,
      cause: "storage unavailable",
    });
    return Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* queue.enqueue([captureEffect, startEffect]);
      assert.equal(yield* worker.drain(2), captureFails ? 1 : 2);
      assert.equal(
        Option.getOrThrow(yield* queue.get("effect:start")).status,
        captureFails ? "pending" : "succeeded",
      );
      assert.deepEqual(calls, captureFails ? ["capture"] : ["capture", "refresh", "start"]);
    }).pipe(Effect.provide(makeWorker(calls, captureFails ? failure : Effect.void)));
  },
);

it.effect(
  "serializes next turn and file-restoring rollback behind capture, but not conversation-only rollback",
  () =>
    Effect.gen(function* () {
      const checkDuringCapture = (
        effect:
          | typeof startEffect
          | {
              readonly id: string;
              readonly commandId: CommandId;
              readonly threadId: ThreadId;
              readonly request: {
                readonly type: "provider-thread.rollback";
                readonly restoreFiles?: boolean;
                readonly providerThreadId: ProviderThreadId;
                readonly checkpointId: CheckpointId;
                readonly scopeId: CheckpointScopeId;
              };
            },
      ) => {
        const calls: string[] = [];
        return Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const queue = yield* EffectOutbox.EffectOutboxV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* queue.enqueue([captureEffect]);
            const draining = yield* Effect.forkChild(worker.drain(2));
            yield* Deferred.await(started);
            yield* queue.enqueue([effect]);
            const claimed = yield* queue.claimNext({ workerId: "slot-2" });
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(draining);
            return claimed;
          }).pipe(
            Effect.provide(
              makeWorker(
                calls,
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            ),
          );
        });
      };
      const rollback = (restoreFiles: boolean | undefined) => ({
        id: `rb:${restoreFiles}`,
        commandId: CommandId.make("cmd:rb"),
        threadId,
        request: {
          type: "provider-thread.rollback" as const,
          ...(restoreFiles === undefined ? {} : { restoreFiles }),
          providerThreadId: ProviderThreadId.make("pt"),
          checkpointId: CheckpointId.make("cp"),
          scopeId,
        },
      });
      assert.isTrue(Option.isNone(yield* checkDuringCapture(startEffect)));
      assert.isTrue(Option.isSome(yield* checkDuringCapture(rollback(false))));
      assert.isTrue(Option.isNone(yield* checkDuringCapture(rollback(undefined))));
    }),
);

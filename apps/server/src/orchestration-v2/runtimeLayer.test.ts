import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistryHydration from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as WorkflowAgentThreads from "../workflows/WorkflowAgentThreads.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { WorkflowForge, unavailable as unavailableForge } from "../workflows/WorkflowForge.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import { PullRequestProviderError } from "@cheche/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { PullRequestUnavailableError, SourceControlProviderKind } from "@cheche/contracts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { createOrchestrationV2TurnItemVisibility } from "@cheche/shared/orchestrationV2Timeline";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  type ApplicationStoredEvent,
  CheckpointId,
  CheckpointRef,
  CommandId,
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProjectId,
  type PullRequestDetail,
  PullRequestOperationError,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { createAttachmentId } from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ROLLBACK_FAILED_MESSAGE } from "./CheckpointRollbackService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { shellStreamItemFromThreadShell } from "./ShellStream.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";

const PR_REPO = "Oliver649453661/checode";
const PR_HOST = "github.com";
const prKey = (number: number) => ({ host: PR_HOST, repository: PR_REPO, number });
const prUrl = (number: number) => `https://${PR_HOST}/${PR_REPO}/pull/${number}`;
const BG_NOTIFICATION = {
  source: { kind: "background_task" as const },
  outcome: "updated" as const,
  summary: "Background activity updated",
};

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-orchestration-v2-runtime-layer-",
}).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const layerSourceControlTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
  ),
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    TestSourceControlHost.layer({
      process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
    }),
  ),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerPlatformTest = Layer.merge(
  Layer.effect(
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) => ({
      ...real,
      runForThread: () => Effect.succeed({ status: "no-script" }),
    })),
  ).pipe(Layer.provide(Layer.fresh(ProviderTurnStartServiceTestkit.layer))),
  layerSourceControlTest,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const layerHeadlessPtyAdapter = Layer.succeed(PtyAdapter.PtyAdapter, {
  spawn: () =>
    Effect.succeed({
      pid: 0,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => () => {},
      onExit: (cb) => {
        cb({ exitCode: 0, signal: null });
        return () => {};
      },
    }),
});

const makeRealSupportServices = (prefix: string) => {
  const layerTestkitIsolated = Layer.fresh(ProviderTurnStartServiceTestkit.layer);
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
    Layer.provide(layerPlatform),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layerFromApplicationReceipts.pipe(
      Layer.provide(RuntimeLayer.layerEventInfrastructure),
    ),
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
    TaskFolderStore.layer,
    RuntimeLayer.layerEventInfrastructure,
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
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatform),
  );
  const layerInstances = ProviderInstanceRegistry.layer<never>({ drivers: [], configMap: {} }).pipe(
    Layer.provide(
      Layer.merge(ModelManifest.layerTest, SecretResolver.layer.pipe(Layer.provide(layerSettings))),
    ),
  );
  const layerProviderRegistry = ProviderRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerInstances,
        ModelManifest.layerTest,
        ProviderLatestVersions.layer.pipe(Layer.provide(FetchHttpClient.layer)),
        layerConfig,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatform),
  );
  const layerTextGeneration = TextGeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerInstances,
        layerSourceControl,
        layerSettings,
        ProviderInstallationGate.layer,
      ),
    ),
  );
  const layerEnrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(CheProjectFileLoader.layer),
        Layer.provide(WorkspacePaths.layer),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerProjectService = Layer.fresh(ProjectService.layer).pipe(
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
  const layerPortDiscovery = PortScanner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProcessRunner.layer,
        BackgroundPolicy.layer.pipe(
          Layer.provide(layerSettings),
          Layer.provide(
            HostPowerMonitor.layer.pipe(Layer.provide(DesktopTelemetryReceiver.layerTest())),
          ),
        ),
        FetchHttpClient.layer,
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerTerminalManager = TerminalManager.layer(
    ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        layerHeadlessPtyAdapter,
        layerPortDiscovery,
        NativeTelemetryClient.layerTest(),
        layerSettings,
      ),
    ),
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
    Layer.provide(layerGit),
    Layer.provide(layerVcs),
    Layer.provide(VcsProcess.layer),
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerEnvironment = ServerEnvironment.layer.pipe(
    Layer.provide(layerSecrets),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerRuntime = Layer.fresh(RuntimeLayer.layer).pipe(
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
  const layerManagedFolders = ManagedProjectFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjectService, layerGit, layerTestkitIsolated)),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerPeerLinks = PeerLinks.layer.pipe(
    Layer.provide(Layer.mergeAll(layerDb, layerSecrets, layerEnvironment)),
    Layer.provide(layerSettings),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatform),
  );
  const layerPeerMcp = PeerMcpClient.layer.pipe(
    Layer.provide(Layer.mergeAll(layerPeerLinks, layerEnvironment)),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatform),
  );
  const layerSecretRequests = SecretRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSecrets,
        layerRuntime,
        SecretResolver.layer.pipe(Layer.provide(layerSettings)),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerCloneTracker = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provideMerge(layerGit),
        Layer.provideMerge(layerSourceControl),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerThreadLaunch = ThreadLaunchService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectService,
        WorktreeSetupTracker.layer,
        layerCloneTracker,
        layerTerminalManager,
        layerTestkitIsolated,
        CheckpointStore.layer.pipe(Layer.provide(layerVcs)),
        layerProviderRegistry,
        layerTextGeneration,
        layerStores,
        IdAllocator.layer,
        layerRuntime,
        layerEventSink,
        layerManagedFolders,
      ),
    ),
    Layer.provide(layerDb),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerThreadIssue = ThreadIssueService.layer.pipe(
    Layer.provide(layerRuntime),
    Layer.provide(layerDb),
    Layer.provide(layerPlatform),
  );
  return {
    layerPlatform,
    layerConfig,
    layerSettings,
    layerDb,
    layerStores,
    layerEventSink,
    layerProjectService,
    layerTerminalManager,
    layerPullRequests,
    layerProviderRegistry,
    layerEnvironment,
    layerRuntime,
    layerManagedFolders,
    layerPeerLinks,
    layerPeerMcp,
    layerSecretRequests,
    layerThreadLaunch,
    layerThreadIssue,
  };
};

const support = makeRealSupportServices("che-rl-support-");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");
const claudeInstanceId = ProviderInstanceId.make("claude_test");

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatformTest),
    ),
  ),
);
const layerGitWorkflowTest = Layer.merge(
  Layer.effect(
    GitWorkflow.GitWorkflowService,
    Effect.map(GitWorkflow.GitWorkflowService, (real) => ({
      ...real,
      pruneWorktrees: () => Effect.void,
      createWorktree: () => Effect.succeed({} as never),
    })),
  ).pipe(Layer.provide(Layer.fresh(ProviderTurnStartServiceTestkit.layer))),
  layerNoTaskFolders,
);
const layerProjectServiceTest = Layer.effect(
  ProjectService.ProjectService,
  Effect.map(ProjectService.ProjectService, (real) => ({
    ...real,
    getById: () => Effect.succeedNone,
  })),
).pipe(Layer.provide(Layer.fresh(ProviderTurnStartServiceTestkit.layer)));
const layerWorkspacePathsTest = Layer.effect(
  WorkspacePaths.WorkspacePaths,
  Effect.map(WorkspacePaths.WorkspacePaths, (real) => ({
    ...real,
    normalizeWorkspaceRoot: (r) => Effect.succeed(r),
  })),
).pipe(Layer.provide(WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer))));
const layerProjectEnrichmentTest = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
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
  },
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die(new Error("sessions are not used by lifecycle tests")),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const makeProviderInstance = (
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  continuationKey: string,
  displayName: string,
): ProviderInstance => ({
  instanceId,
  driverKind,
  continuationIdentity: { driverKind, continuationKey },
  displayName,
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: { ...orchestrationAdapter, instanceId, driver: driverKind },
  textGeneration: {} as ProviderInstance["textGeneration"],
});
const testProviderInstances = [
  makeProviderInstance(modelSelection.instanceId, driver, "codex:test", "Codex test"),
  makeProviderInstance(alternateInstanceId, driver, "codex:test:alternate", "Codex alternate test"),
  makeProviderInstance(
    claudeInstanceId,
    ProviderDriverKind.make("claudeAgent"),
    "claude:test",
    "Claude test",
  ),
];
const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(testProviderInstances.find((i) => id === i.instanceId)),
    listInstances: Effect.succeed(testProviderInstances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);
const makeRuntimeLayer = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  Layer.mergeAll(
    RuntimeLayer.layer,
    layerProjectionReplayTest,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
    Layer.provide(layerTestProviderInstanceRegistry),
    Layer.provide(layerGitWorkflowTest),
    Layer.provide(layerProjectServiceTest),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatformTest),
  );
const layerTest = makeRuntimeLayer();

const layerScheduledTasksTest = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ManagedPolicy.layerTest(),
      support.layerThreadLaunch,
      Layer.unwrap(
        ProjectionStore.ProjectionStoreV2.pipe(
          Effect.map(({ getThreadShell }) =>
            Layer.effect(
              ThreadManagementService.ThreadManagementService,
              Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
                ...real,
                getThreadShell: (id) => getThreadShell(id).pipe(Effect.orDie),
              })),
            ).pipe(Layer.provide(support.layerRuntime)),
          ),
        ),
      ).pipe(Layer.provide(ProjectionStore.layer)),
      support.layerSecretRequests,
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) => ({
          ...real,
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        })),
      ).pipe(Layer.provide(support.layerManagedFolders)),
      Scheduler.layer,
    ),
  ),
  Layer.orDie,
);
const bootedSimulatorReady: DeviceHost.DeviceHostAgentReady = {
  nodePath: process.execPath,
  hub: { origin: "http://device.test" },
  agentDevice: null,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  run: () => Effect.die(new Error("Thread cleanup must not run host commands")),
  releaseAgentSession: () => Effect.void,
  devices: {
    list: Effect.succeed({
      devices: [
        {
          id: "phone",
          name: "iPhone",
          platform: "ios",
          version: "26",
          booted: true,
          physical: false,
        },
      ],
      detail: undefined,
    }),
    boot: () => Effect.die(new Error("The simulator is already booted")),
    attach: () => Effect.void,
    shutdown: () => Effect.die(new Error("Thread cleanup must keep the simulator booted")),
    screenshot: () => Effect.die(new Error("unused screenshot")),
  },
};
const bootedSimulatorHost = DeviceHost.DeviceHost.of({
  id: "local",
  label: "Local",
  summary: Effect.succeed({
    id: "local",
    label: "Local",
    kind: "local",
    hubInstalled: true,
    agentDeviceInstalled: true,
    platforms: [{ platform: "ios", available: true }],
  }),
  platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
  ensureReady: () => Effect.succeed(bootedSimulatorReady),
  ensureAgentReady: () => Effect.succeed(bootedSimulatorReady),
  current: Effect.succeed(bootedSimulatorReady),
  stopAgent: Effect.void,
  stop: Effect.void,
});
const layerResourceCleanupTest = ResourceCleanupService.layer.pipe(
  Layer.provideMerge(layerScheduledTasksTest),
  Layer.provideMerge(
    Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map([[bootedSimulatorHost.id, bootedSimulatorHost]])),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      PreviewManager.layer.pipe(Layer.provide(NodeCrypto.layer)),
      Layer.effect(
        TerminalManager.TerminalManager,
        Effect.map(TerminalManager.TerminalManager, (real) => ({
          ...real,
          close: () => Effect.void,
        })),
      ).pipe(Layer.provide(support.layerTerminalManager)),
    ),
  ),
  Layer.orDie,
);
const layerProjectDeletionTest = Layer.mergeAll(
  RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  EffectOutbox.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(layerProjectEnrichmentTest),
  Layer.provide(layerWorkspacePathsTest),
  Layer.provideMerge(layerResourceCleanupTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provideMerge(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(layerPlatformTest),
);
const layerSharedApplicationDataPlaneTest = Layer.mergeAll(
  layerProjectionReplayTest,
  RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  EffectOutbox.layer,
).pipe(
  Layer.provide(layerWorkspacePathsTest),
  Layer.provide(layerProjectEnrichmentTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(layerPlatformTest),
);

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at?: string;
}): PullRequestDetail => {
  const at = input.at ?? "2026-10-02T12:00:00.000Z";
  return {
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: input.projectId,
    projectTitle: "Watch wake",
    workspaceRoot: "/workspace/watch",
    repository: PR_REPO,
    number: input.number,
    title: "Watched pull request",
    body: "",
    url: prUrl(input.number),
    author: { login: "agent-user", name: null, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feature",
    headSha: "abc1234def",
    baseBranch: "main",
    createdAt: at,
    updatedAt: at,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [{ name: "lint", status: "failure", description: null, url: null }],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewer: "agent-user",
  };
};
const makePullRequestServiceLayer = (
  service: Partial<PullRequestService.PullRequestService["Service"]>,
) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.effect(
      PullRequestService.PullRequestService,
      Effect.map(PullRequestService.PullRequestService, (real) => ({
        ...real,
        activity: () =>
          Effect.succeed({
            comments: [],
            commentCount: 0,
            commentsTruncated: false,
            reviewThreads: [],
            commits: [],
          }),
        watchFingerprint: () => Effect.succeed(null),
        ...service,
      })),
    ).pipe(Layer.provide(support.layerPullRequests)),
  ).pipe(Layer.orDie);
const seedProject = (i: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (p) =>
    p.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${i.projectId}`),
      aggregateKind: "project",
      aggregateId: i.projectId,
      occurredAt: i.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: { ...i, scripts: [], updatedAt: i.createdAt },
    }),
  );
const moveProject = (projectId: ProjectId, workspaceRoot: string, updatedAt: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (p) =>
    p.apply({
      sequence: 0,
      eventId: EventId.make(`move:${projectId}:${workspaceRoot}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: updatedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot, updatedAt },
    }),
  );
const createThread = (i: {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly commandId?: CommandId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
}) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (o) =>
    o.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: i.commandId ?? CommandId.make(`${i.threadId}:create`),
      threadId: i.threadId,
      projectId: i.projectId ?? ProjectId.make(`${i.threadId}:project`),
      title: i.title ?? i.threadId,
      modelSelection: i.modelSelection ?? modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: i.branch ?? null,
      worktreePath: i.worktreePath ?? null,
    }),
  );
const sendMessage = (i: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly text?: string;
  readonly mode?: "start_immediately" | "queue_after_active" | "defer_start";
  readonly modelSelection?: ModelSelection | null;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly createdBy?: "user" | "agent";
  readonly creationSource?: "web" | "server" | "provider" | "mcp";
  readonly notification?: Extract<
    Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0],
    { readonly type: "message.dispatch" }
  >["notification"];
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly taskIds: ReadonlyArray<NodeId>;
  };
  readonly restartContinuationOfRunId?: RunId;
  readonly outputSchema?: { readonly type: "object" };
  readonly freshContext?: boolean;
}) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (o) => {
    const id = `${i.threadId}:message:${i.key}`;
    return o.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId: i.threadId,
      messageId: MessageId.make(id),
      text: i.text ?? i.key,
      attachments: i.attachments ?? [],
      ...(i.modelSelection === null ? {} : { modelSelection: i.modelSelection ?? modelSelection }),
      dispatchMode: { type: i.mode ?? "start_immediately" },
      createdBy: i.createdBy ?? "user",
      creationSource: i.creationSource ?? "web",
      ...(i.notification === undefined ? {} : { notification: i.notification }),
      ...(i.scheduledTaskId === undefined ? {} : { scheduledTaskId: i.scheduledTaskId }),
      ...(i.delegatedCompletion === undefined
        ? {}
        : { delegatedCompletion: i.delegatedCompletion }),
      ...(i.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: i.restartContinuationOfRunId }),
      ...(i.outputSchema === undefined ? {} : { outputSchema: i.outputSchema }),
      ...(i.freshContext === undefined ? {} : { freshContext: i.freshContext }),
    });
  });
const writeRunError = Effect.fnUntraced(function* (i: {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly idSuffix?: string;
  readonly failureClass: "usage_limit" | "provider_error";
  readonly message?: string;
  readonly code?: string | null;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
  readonly markFailed?: boolean;
  readonly commandId?: CommandId;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const suffix = i.idSuffix ?? "error";
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${i.threadId}:${i.run.id}:${suffix}`),
      type: "turn-item.updated",
      threadId: i.threadId,
      runId: i.run.id,
      ...(i.run.rootNodeId === null ? {} : { nodeId: i.run.rootNodeId }),
      providerInstanceId: i.run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`${i.threadId}:${i.run.id}:${suffix}`),
        type: "error",
        threadId: i.threadId,
        runId: i.run.id,
        nodeId: i.run.rootNodeId,
        providerThreadId: i.run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed",
        title: i.failureClass === "usage_limit" ? "Usage limit reached" : "Provider failure",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        failure: {
          class: i.failureClass,
          message: i.message ?? "Provider failed.",
          code: i.code ?? null,
          retryable: i.retryable ?? null,
          ...(i.resetAt === undefined ? {} : { resetAt: i.resetAt }),
        },
      },
    },
  ];
  if (i.markFailed !== false)
    events.push({
      id: EventId.make(`${i.threadId}:${i.run.id}:${suffix}:failed`),
      type: "run.updated",
      threadId: i.threadId,
      runId: i.run.id,
      ...(i.run.rootNodeId === null ? {} : { nodeId: i.run.rootNodeId }),
      providerInstanceId: i.run.providerInstanceId,
      occurredAt: now,
      payload: { ...i.run, status: "failed", startedAt: now, completedAt: now },
    });
  yield* eventSink.write({
    ...(i.commandId === undefined ? {} : { commandId: i.commandId }),
    events,
  });
});
const writeRunStatus = Effect.fnUntraced(function* (
  threadId: ThreadId,
  run: OrchestrationV2Run,
  status: OrchestrationV2Run["status"],
  suffix = status,
  patch: Partial<OrchestrationV2Run> = {},
) {
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`${threadId}:${run.id}:${suffix}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...run,
          status,
          ...(status === "completed" ||
          status === "failed" ||
          status === "interrupted" ||
          status === "cancelled"
            ? { startedAt: run.startedAt ?? now, completedAt: now }
            : {}),
          ...patch,
        },
      },
    ],
  });
});
const reconcileRuns = Effect.fnUntraced(function* (
  threadId: ThreadId,
  commandId: string,
  mapRun: (run: OrchestrationV2Run, now: DateTime.Utc) => OrchestrationV2Run,
) {
  const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).commitCommand({
    commandId: CommandId.make(commandId),
    threadId,
    commandType: "provider-runtime.reconcile",
    acceptedAt: now,
    events: runs.map((run) => ({
      id: EventId.make(`${commandId}:${run.id}`),
      type: "run.updated" as const,
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: mapRun(run, now),
    })),
    effects: [],
  });
});
const notificationSummaries = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (o) =>
    Effect.map(o.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
      messages.flatMap((m) => m.notification?.summary ?? []),
    ),
  );
const setPrWatch = (
  threadId: ThreadId,
  number: number,
  watching: boolean,
  commandId: string,
  link?:
    | true
    | {
        readonly url: string;
        readonly repositoryWebUrl?: string;
        readonly source: "manual" | "agent";
      },
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (o) =>
    o.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(commandId),
      threadId,
      ...prKey(number),
      watching,
      ...(link === undefined
        ? {}
        : { link: link === true ? { url: prUrl(number), source: "agent" as const } : link }),
    }),
  );
const writeAcceptedTurn = Effect.fnUntraced(function* (
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`${threadId}:started`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      },
      {
        id: EventId.make(`${threadId}:accepted`),
        type: "provider-turn.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
});
const setupWatchedThread = Effect.fnUntraced(function* (i: {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly number: number;
  readonly worktreePath?: string | null;
  readonly skipSeedProject?: boolean;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projectId = i.projectId ?? ProjectId.make(`${i.threadId}:project`);
  if (!i.skipSeedProject)
    yield* seedProject({
      projectId,
      title: "Watch",
      workspaceRoot: `/workspace/${i.threadId}`,
      defaultModelSelection: null,
      createdAt: "2026-10-01T00:00:00.000Z",
    });
  yield* createThread({
    threadId: i.threadId,
    projectId,
    title: "Watch",
    worktreePath: i.worktreePath ?? null,
  });
  const key = prKey(i.number);
  yield* setPrWatch(i.threadId, i.number, true, `${i.threadId}:watch:${i.number}`, true);
  const watch = (yield* orchestrator.getThreadShell(i.threadId))?.pullRequests?.[0]?.watch;
  assert.isDefined(watch);
  return { projectId, key, watch };
});
const writeStoredRun = Effect.fnUntraced(function* (i: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly eventType?: "run.created" | "run.updated";
  readonly at?: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId | null;
  readonly nodeId?: NodeId | null;
  readonly activeAttemptId?: RunAttemptId | null;
  readonly userMessageId?: MessageId;
  readonly role?: "user" | "assistant";
  readonly text?: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly idleCompaction?: "beforeCacheExpires";
  readonly extraEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
}) {
  const at = i.at ?? (yield* DateTime.now);
  const done =
    i.status === "completed" ||
    i.status === "failed" ||
    i.status === "interrupted" ||
    i.status === "cancelled";
  const role = i.role ?? "user";
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`${i.runId}:run`),
        type: i.eventType ?? "run.created",
        threadId: i.threadId,
        runId: i.runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: at,
        payload: {
          id: i.runId,
          threadId: i.threadId,
          ordinal: i.ordinal,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: i.providerThreadId ?? null,
          userMessageId: i.userMessageId ?? i.messageId,
          rootNodeId: i.nodeId ?? null,
          activeAttemptId: i.activeAttemptId ?? null,
          status: i.status,
          requestedAt: at,
          startedAt: done ? at : null,
          completedAt: done ? at : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`${i.messageId}:message`),
        type: "message.updated",
        threadId: i.threadId,
        runId: i.runId,
        occurredAt: at,
        payload: {
          id: i.messageId,
          threadId: i.threadId,
          runId: i.runId,
          nodeId: i.nodeId ?? null,
          role,
          text: i.text ?? "",
          attachments: i.attachments ?? [],
          streaming: false,
          createdBy: role === "assistant" ? "agent" : "user",
          creationSource: role === "assistant" ? "provider" : "web",
          ...(i.idleCompaction === undefined ? {} : { idleCompaction: i.idleCompaction }),
          createdAt: at,
          updatedAt: at,
        },
      },
      ...(i.extraEvents ?? []),
    ],
  });
});
const writeHtmlRenderRun = Effect.fn("test.writeHtmlRenderRun")(function* (i: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly ordinal: number;
}) {
  const now = yield* DateTime.now;
  const runId = RunId.make(`html-fork-run:${i.key}`);
  const attachmentId = createAttachmentId(i.threadId, "html")!;
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const pagePath = (yield* Path.Path).join(attachmentsDir, `${attachmentId}.html`);
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* fs.writeFileString(pagePath, "<p>Page</p>");
  yield* writeStoredRun({
    threadId: i.threadId,
    runId,
    messageId: MessageId.make(`html-fork-message:${i.key}`),
    ordinal: i.ordinal,
    status: "completed",
    at: now,
    text: "Publish a page",
    extraEvents: [
      {
        id: EventId.make(`html-fork-item:${i.key}`),
        type: "turn-item.updated",
        threadId: i.threadId,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`html-fork-item:${i.key}`),
          type: "dynamic_tool",
          threadId: i.threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          toolName: "mcp__che-code__html_render",
          input: {},
          output: [
            {
              type: "text",
              text: JSON.stringify({ htmlRender: { attachmentId, title: "Page", height: 300 } }),
            },
          ],
        },
      },
    ],
  });
  return { runId, pagePath };
});
const seedPendingQuestion = Effect.fnUntraced(function* (
  threadId: ThreadId,
  runId: RunId | null,
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
  opts?: {
    readonly responseMode?: "message";
    readonly questions?: Extract<
      OrchestrationV2TurnItem,
      { readonly type: "user_input_request" }
    >["questions"];
  },
) {
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(`${threadId}:request`);
  const nodeId = NodeId.make(`${threadId}:node`);
  const itemId = TurnItemId.make(`${threadId}:item`);
  yield* (yield* EventSink.EventSinkV2).write({
    commandId: CommandId.make(`${threadId}:seed`),
    events: [
      {
        id: EventId.make(`${threadId}:node-event`),
        type: "node.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        id: EventId.make(`${threadId}:request-event`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability,
          createdAt: now,
          resolvedAt: null,
        },
      },
      {
        id: EventId.make(`${threadId}:item-event`),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: itemId,
          type: "user_input_request",
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          ...(opts?.responseMode === undefined ? {} : { responseMode: opts.responseMode }),
          questions: opts?.questions ?? [
            { id: "color", header: "Color", question: "Which color?", options: [] },
            {
              id: "sizes",
              header: "Sizes",
              question: "Which sizes?",
              options: [],
              multiSelect: true,
            },
            {
              id: "note",
              header: "Note",
              question: "Anything else?",
              options: [],
              required: false,
            },
          ],
        },
      },
    ],
  });
  return { requestId, nodeId, itemId };
});

it.layer(layerProjectDeletionTest)("project deletion during thread commands", (it) => {
  it.effect(
    "deleting a thread removes its thread-bound automations through the effect worker",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const projectId = ProjectId.make("automation-delete-project:thread");
        const threadId = ThreadId.make("automation-delete-thread:thread");
        const otherThreadId = ThreadId.make("automation-surviving-thread:thread");
        const otherProjectId = ProjectId.make("automation-other-project");
        yield* projects.create({
          commandId: CommandId.make("automation-create-project:thread"),
          projectId,
          title: "Automation lifecycle",
          workspaceRoot: "/work/automation-lifecycle/thread",
        });
        yield* createThread({ threadId, projectId });
        yield* createThread({ threadId: otherThreadId, projectId: otherProjectId });
        const save = (name: string, target: ThreadId | null, webhook = false) =>
          tasks.upsert({
            threadMode: target === null ? "new_thread" : "continue",
            id: ScheduledTaskId.make(`automation:thread:${name}`),
            title: name,
            prompt: "Check orchestration progress",
            enabled: !webhook,
            schedule: webhook ? { type: "webhook" } : { type: "interval", everyMs: 60_000 },
            projectId: target === otherThreadId ? otherProjectId : projectId,
            threadId: target,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
        const [{ task: bound }, { task: webhook }, { task: independent }] = [
          yield* save("bound", threadId),
          yield* save("webhook", threadId, true),
          yield* save("independent", null),
        ];
        yield* save("detached", threadId);
        const { task: detached } = yield* save("detached", null);
        yield* save("moved", threadId);
        const { task: moved } = yield* save("moved", otherThreadId);
        const { task: other } = yield* save("other", otherThreadId);
        const hookInput = {
          hookId: webhook.id,
          token: webhook.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: webhook.webhook!.path,
          query: "",
          headers: {},
          body: new Uint8Array(),
          bodyText: "",
        };
        yield* tasks.triggerWebhook(hookInput);
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 1);
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("automation-archive:thread"),
          threadId,
        });
        yield* worker.drain();
        assert.include(
          (yield* tasks.list()).tasks.map((t) => t.id),
          bound.id,
        );
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("automation-delete:thread"),
          threadId,
        });
        yield* worker.drain();
        const rem = (yield* tasks.list()).tasks.map((t) => t.id);
        assert.notInclude(rem, bound.id);
        assert.notInclude(rem, webhook.id);
        assert.includeMembers(rem, [independent.id, detached.id, moved.id, other.id]);
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 0);
        assert.equal(
          (yield* tasks.runNow({ id: bound.id }).pipe(Effect.flip)).message,
          "Schedule task not found.",
        );
        assert.equal((yield* tasks.triggerWebhook(hookInput))._tag, "not_found");
        yield* tasks.deleteForThread(threadId);
        assert.sameMembers(
          (yield* tasks.list()).tasks.map((t) => t.id),
          rem,
        );
      }),
  );

  it.effect.each(["archive", "thread delete", "project delete"] as const)(
    "%s releases the thread's devices and keeps them booted",
    (lifecycle) =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const devices = yield* DeviceService.DeviceService;
        yield* devices.configure({ enabled: true, agentAccessEnabled: true });
        const projectId = ProjectId.make(`device-cleanup-project:${lifecycle}`);
        const threadId = ThreadId.make(`device-cleanup-thread:${lifecycle}`);
        const otherThreadId = ThreadId.make(`device-surviving-thread:${lifecycle}`);
        yield* projects.create({
          commandId: CommandId.make(`device-cleanup-create-project:${lifecycle}`),
          projectId,
          title: "Device cleanup",
          workspaceRoot: `/work/device-cleanup/${lifecycle}`,
        });
        yield* createThread({ threadId, projectId });
        yield* createThread({
          threadId: otherThreadId,
          projectId: ProjectId.make("device-cleanup-other-project"),
        });
        for (const id of [threadId, otherThreadId])
          yield* devices.open({ threadId: id, deviceId: "phone", platform: "ios" });
        const otherSessions = yield* devices.sessionsForThread(otherThreadId);
        const commandId = CommandId.make(`device-cleanup:${lifecycle}`);
        yield* lifecycle === "project delete"
          ? projects.delete({ commandId, projectId, force: true })
          : orchestrator.dispatch({
              type: lifecycle === "archive" ? "thread.archive" : "thread.delete",
              commandId,
              threadId,
            });
        yield* worker.drain();
        assert.deepEqual(yield* devices.sessionsForThread(threadId), []);
        assert.deepEqual(yield* devices.sessionsForThread(otherThreadId), otherSessions);
        assert.isTrue((yield* devices.state).devices[0]?.booted);
      }),
  );

  it.effect("a queued edit's cleanup keeps a file earlier history and live forks show", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const threadId = ThreadId.make("queued-edit-shared-file-live-fork");
      const file = (name: string) =>
        ({
          type: "image",
          id: createAttachmentId(threadId)!,
          name: `${name}.png`,
          mimeType: "image/png",
          sizeBytes: 5,
        }) as const;
      const [shared, dropped] = [file("shared"), file("dropped")];
      const fp = (f: typeof shared) => path.join(config.attachmentsDir, `${f.id}.png`);
      yield* fs.writeFileString(fp(shared), "bytes");
      yield* fs.writeFileString(fp(dropped), "bytes");
      yield* createThread({
        threadId,
        projectId: ProjectId.make("queued-edit-shared-file-project"),
      });
      const writeRun = (
        name: string,
        ordinal: number,
        status: "completed" | "queued",
        attachments: ReadonlyArray<typeof shared>,
      ) => {
        const runId = RunId.make(`${threadId}:${name}`);
        return writeStoredRun({
          threadId,
          runId,
          messageId: MessageId.make(`${threadId}:${name}`),
          ordinal,
          status,
          text: `Send ${name} work`,
          attachments,
        }).pipe(Effect.as(runId));
      };
      const forkTo = (sourceRunId: RunId, targetThreadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`${threadId}:fork:${targetThreadId}`),
          sourceThreadId: threadId,
          targetThreadId,
          sourcePoint: { type: "run", runId: sourceRunId },
          createdBy: "user",
          creationSource: "web",
        });
      const sourceRunId = yield* writeRun("source", 1, "completed", [shared]);
      const firstForkId = ThreadId.make(`${threadId}:fork`);
      yield* forkTo(sourceRunId, firstForkId);
      const queuedRunId = yield* writeRun("queued", 2, "queued", [shared, dropped]);
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`${threadId}:edit`),
        threadId,
        runId: queuedRunId,
        text: "Send queued work without files",
        attachments: [],
      });
      yield* worker.drain();
      assert.isFalse(yield* fs.exists(fp(dropped)));
      assert.equal(yield* fs.readFileString(fp(shared)), "bytes");
      const laterRunId = yield* writeRun("later", 3, "completed", [shared]);
      const laterForkId = ThreadId.make(`${threadId}:later-fork`);
      yield* forkTo(laterRunId, laterForkId);
      for (const id of [threadId, laterForkId]) {
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`${threadId}:delete:${id}`),
          threadId: id,
        });
        yield* worker.drain();
        assert.equal(yield* fs.readFileString(fp(shared)), "bytes");
      }
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`${threadId}:delete-first-fork`),
        threadId: firstForkId,
      });
      yield* worker.drain();
      assert.isFalse(yield* fs.exists(fp(shared)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for an in-flight thread update before planning deletion", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-project-delete-concurrent");
      const threadId = ThreadId.make("runtime-thread-delete-concurrent");
      const updateCommandId = CommandId.make("runtime-thread-delete-concurrent-update");
      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-concurrent-create"),
        projectId,
        title: "Concurrent deletion",
        workspaceRoot: "/work/concurrent-deletion",
      });
      yield* createThread({ threadId, projectId, title: "Original title" });
      const [updateReady, releaseUpdate, deletionQueued] = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
      ];
      const { commitCommand } = eventSink;
      const { withLock } = executor;
      let lockReqs = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const lockSpy = vi
        .spyOn(executor, "withLock")
        .mockImplementation(((key, effect) =>
          key === threadId && ++lockReqs === 2
            ? Deferred.succeed(deletionQueued, undefined).pipe(
                Effect.andThen(withLock(key, effect)),
              )
            : withLock(key, effect)) as typeof executor.withLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: updateCommandId,
            threadId,
            title: "Updated before deletion",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(
              Effect.die(new Error("The update completed before reaching its commit barrier.")),
            ),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: CommandId.make("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(
              Effect.die(new Error("Project deletion bypassed the in-flight thread command.")),
            ),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect("deleted sources keep the html_render pages any live fork shows", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const fs = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("html-fork-project");
      const sourceThreadId = ThreadId.make("html-fork-source");
      const forkThreadId = ThreadId.make("html-fork-target");
      yield* projects.create({
        commandId: CommandId.make("html-fork-project"),
        projectId,
        title: "Page family",
        workspaceRoot: "/work/html-fork",
      });
      yield* createThread({ threadId: sourceThreadId, projectId, title: "Page source" });
      const inherited = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "inherited",
        ordinal: 1,
      });
      const fork = (from: ThreadId, runId: RunId, targetThreadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`html-fork:${targetThreadId}`),
          sourceThreadId: from,
          targetThreadId,
          sourcePoint: { type: "run", runId },
          createdBy: "user",
          creationSource: "web",
        });
      yield* fork(sourceThreadId, inherited.runId, forkThreadId);
      const forkPage = yield* writeHtmlRenderRun({
        threadId: forkThreadId,
        key: "fork",
        ordinal: 1,
      });
      const [first, second] = [ThreadId.make("html-fork-first"), ThreadId.make("html-fork-second")];
      yield* fork(forkThreadId, forkPage.runId, first);
      yield* TestClock.adjust("1 second");
      yield* fork(forkThreadId, forkPage.runId, second);
      const firstRun = yield* writeHtmlRenderRun({ threadId: first, key: "first", ordinal: 1 });
      const later = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "later",
        ordinal: 2,
      });
      const deleteThread = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`html-fork-delete:${threadId}`),
          threadId,
        });
      const pagesOnDisk = Effect.gen(function* () {
        yield* worker.drain();
        return yield* Effect.forEach([inherited, forkPage, later], (p) => fs.exists(p.pagePath));
      });
      yield* deleteThread(forkThreadId);
      yield* deleteThread(sourceThreadId);
      assert.deepEqual(yield* pagesOnDisk, [true, true, false]);
      const [firstPlanned, releaseFirst, blocked] = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Queue.unbounded<void>(),
      ];
      const readAtt = projections.getThreadAttachmentIds;
      const attSpy = vi.spyOn(projections, "getThreadAttachmentIds").mockImplementation((id) =>
        id === first
          ? readAtt(id).pipe(
              Effect.tap(() => Deferred.succeed(firstPlanned, undefined)),
              Effect.tap(() => Deferred.await(releaseFirst)),
            )
          : readAtt(id),
      );
      const deletionHeld = yield* Ref.make(false);
      const noteBlocked = (held: Effect.Effect<boolean>) =>
        Effect.all([Deferred.isDone(firstPlanned), held]).pipe(
          Effect.flatMap(([p, h]) => (p && h ? Queue.offer(blocked, undefined) : Effect.void)),
        );
      const { withLock, withDeletionLock } = executor;
      const lockSpy = vi
        .spyOn(executor, "withLock")
        .mockImplementation(((key, effect) =>
          noteBlocked(Effect.succeed(key === first)).pipe(
            Effect.andThen(withLock(key, effect)),
          )) as typeof executor.withLock);
      const delSpy = vi
        .spyOn(executor, "withDeletionLock")
        .mockImplementation(((effect) =>
          noteBlocked(Ref.get(deletionHeld)).pipe(
            Effect.andThen(
              withDeletionLock(
                Ref.set(deletionHeld, true).pipe(
                  Effect.andThen(effect),
                  Effect.ensuring(Ref.set(deletionHeld, false)),
                ),
              ),
            ),
          )) as typeof executor.withDeletionLock);
      const forkOfDeleted = yield* Effect.gen(function* () {
        const firstFiber = yield* deleteThread(first).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(firstPlanned);
        const forkFiber = yield* fork(first, firstRun.runId, ThreadId.make("html-fork-late")).pipe(
          Effect.match({
            onSuccess: () => "created",
            onFailure: (e) => ("cause" in e ? String(e.cause) : e._tag),
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(forkFiber));
        const projectFiber = yield* projects
          .delete({ commandId: CommandId.make("html-fork-project-delete"), projectId, force: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(projectFiber));
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(firstFiber);
        yield* Fiber.join(projectFiber);
        return yield* Fiber.join(forkFiber);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lockSpy.mockRestore();
            delSpy.mockRestore();
            attSpy.mockRestore();
          }),
        ),
      );
      assert.deepEqual(
        { afterLastForks: yield* pagesOnDisk, forkOfDeleted },
        { afterLastForks: [false, false, false], forkOfDeleted: `Thread ${first} was deleted.` },
      );
    }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  it.effect("projects a rollback that fails every attempt and clears it on the next one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-rollback-failure");
      yield* createThread({ threadId, worktreePath: `/tmp/che-${threadId}` });
      yield* sendMessage({ threadId, key: "message", text: "Seed checkpoint scope." });
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make(`${threadId}-checkpoint`);
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}-seed`),
        events: [
          {
            id: EventId.make(`${threadId}-checkpoint-event`),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId: scope.id,
              runId: null,
              nodeId: scope.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make(`refs/che/${threadId}`),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ],
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "not under test",
      });
      const rollback = (commandId: CommandId) =>
        orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
          restoreFiles: false,
        });
      const rollbackCommandId = CommandId.make("runtime-rollback-failure-rollback");
      yield* rollback(rollbackCommandId);
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      assert.equal((yield* outbox.listByCommandId(rollbackCommandId))[0]?.status, "failed");
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.rollbackFailure, {
        requestId: rollbackCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });
      yield* rollback(CommandId.make("runtime-rollback-failure-retry"));
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.rollbackFailure);
    }),
  );

  it.effect("captures and repeatedly rewinds non-Git conversations without losing run links", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-non-git-rewind-" });
      const threadId = ThreadId.make("runtime-non-git-rewind");
      const rollbackThread = vi.fn(
        ({ providerThread }: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
          Effect.succeed({
            providerThread: {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: "rewound-native-thread",
                strength: "strong" as const,
              },
            },
          }),
      );
      const sessionSpy = vi.spyOn(sessions, "open").mockReturnValue(
        Effect.succeed({
          rollbackThread,
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
      yield* createThread({ threadId, worktreePath: cwd });
      const completeMessage = (name: string) =>
        Effect.gen(function* () {
          yield* sendMessage({ threadId, key: name, text: name });
          const p = yield* orchestrator.getThreadProjection(threadId);
          const run = p.runs.find(
            (r) => r.userMessageId === MessageId.make(`${threadId}:message:${name}`),
          )!;
          const node = p.nodes.find((n) => n.id === run.rootNodeId)!;
          const now = yield* DateTime.now;
          const commandId = CommandId.make(`${name}-complete`);
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.start"],
            reason: "provider completion supplied by fixture",
          });
          yield* eventSink.writeWithEffects({
            commandId,
            events: [
              {
                id: EventId.make(`${name}-run`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "waiting", startedAt: now },
              },
              {
                id: EventId.make(`${name}-node`),
                type: "node.updated",
                threadId,
                runId: run.id,
                nodeId: node.id,
                occurredAt: now,
                payload: { ...node, status: "completed", completedAt: now },
              },
              {
                id: EventId.make(`${name}-turn`),
                type: "provider-turn.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make(`${name}-turn`),
                  providerThreadId: run.providerThreadId!,
                  nodeId: node.id,
                  runAttemptId: run.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: run.ordinal,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
            effects: [
              {
                id: `${name}-capture`,
                commandId,
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId: run.id,
                  scopeId: node.checkpointScopeId!,
                },
              },
            ],
          });
          yield* worker.drain();
          const captured = yield* orchestrator.getThreadProjection(threadId);
          const checkpoint = captured.checkpoints.find((c) => c.runId === run.id)!;
          assert.equal(captured.runs.find((r) => r.id === run.id)?.status, "completed");
          assert.equal(checkpoint.status, "missing");
          return { run, checkpoint };
        });
      const [first, second] = [
        yield* completeMessage("non-git-first"),
        yield* completeMessage("non-git-second"),
      ];
      const baseline = (yield* orchestrator.getThreadProjection(threadId)).checkpoints.find(
        (c) => c.ordinalWithinScope === 0,
      )!;
      assert.equal(baseline.status, "missing");
      const expectRejected = (id: string, checkpoint: typeof baseline, restoreFiles?: boolean) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(id);
          yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId,
              threadId,
              checkpointId: checkpoint.id,
              scopeId: checkpoint.scopeId,
              ...(restoreFiles === undefined ? {} : { restoreFiles }),
            })
            .pipe(Effect.flip);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        });
      for (const restoreFiles of [undefined, true])
        yield* expectRejected(`non-git-files-${restoreFiles}`, baseline, restoreFiles);
      assert.equal(rollbackThread.mock.calls.length, 0);
      const rewind = (name: string) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(name);
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId,
            threadId,
            checkpointId: baseline.id,
            scopeId: baseline.scopeId,
            restoreFiles: false,
          });
          yield* worker.drain();
          assert.deepEqual(
            (yield* outbox.listByCommandId(commandId)).map((e) => e.status),
            ["succeeded"],
          );
          const p = yield* orchestrator.getThreadProjection(threadId);
          assert.ok(p.runs.every((r) => r.status === "rolled_back"));
          assert.isNull(p.providerThreads[0]!.lastRunOrdinal);
          assert.equal(p.providerThreads[0]!.nativeThreadRef?.nativeId, "rewound-native-thread");
          assert.isNull(p.thread.rollbackFailure);
        });
      yield* rewind("non-git-rewind-first");
      assert.equal(rollbackThread.mock.calls[0]![0].target.type, "thread_start");
      assert.deepEqual(
        rollbackThread.mock.calls[0]![0].providerThreadTurns.map((t) => t.id),
        [ProviderTurnId.make("non-git-first-turn"), ProviderTurnId.make("non-git-second-turn")],
      );
      yield* expectRejected("non-git-discarded-target", second.checkpoint, false);
      assert.equal(rollbackThread.mock.calls.length, 1);
      const resent = yield* completeMessage("non-git-resent");
      assert.isAbove(resent.run.ordinal, first.run.ordinal);
      yield* rewind("non-git-rewind-again");
      assert.deepEqual(
        rollbackThread.mock.calls[1]![0].providerThreadTurns.map((t) => t.id),
        [ProviderTurnId.make("non-git-resent-turn")],
      );
    }).pipe(Effect.provide(Layer.merge(Layer.fresh(layerTest), NodeServices.layer))),
  );

  it.effect("rejects non-ready rollback targets before persisting events or effects", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-rollback-readiness");
      const projectId = ProjectId.make("runtime-rollback-readiness-project");
      yield* createThread({ threadId, projectId, worktreePath: process.cwd() });
      yield* sendMessage({ threadId, key: "message", text: "Seed checkpoint scope." });
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make("runtime-rollback-checkpoint");
      const seedStatus = (
        status: "missing" | "error" | "stale" | "ready",
        suffix: string = status,
      ) =>
        eventSink.write({
          commandId: CommandId.make(`runtime-rollback-${suffix}-seed`),
          events: [
            {
              id: EventId.make(`runtime-rollback-${suffix}-event`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: checkpointId,
                threadId,
                scopeId: scope.id,
                runId: null,
                nodeId: scope.nodeId,
                parentCheckpointId: null,
                ordinalWithinScope: 0,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`refs/che/runtime-rollback-${suffix}`),
                status,
                files: [],
                capturedAt: now,
              },
            },
          ],
        });
      const rollback = (commandId: CommandId, restoreFiles?: boolean) =>
        orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
          ...(restoreFiles === undefined ? {} : { restoreFiles }),
        });
      const expectRejected = (id: string, pattern: string | RegExp, restoreFiles?: boolean) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(id);
          const prevSeq = yield* orchestrator.getThreadEventSequence(threadId);
          const error = yield* rollback(commandId, restoreFiles).pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          if (typeof pattern === "string") assert.equal(error.cause, pattern);
          else assert.match(String(error.cause), pattern);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), prevSeq);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        });
      for (const status of ["missing", "error", "stale"] as const) {
        yield* seedStatus(status);
        yield* expectRejected(
          `runtime-rollback-${status}`,
          `Checkpoint ${checkpointId} is ${status} and cannot be restored.`,
        );
      }
      yield* seedStatus("error", "error-conv");
      const errConvCmd = CommandId.make("runtime-rollback-error-conversation");
      assert.deepEqual(
        (yield* rollback(errConvCmd, false)).storedEvents.map((s) => s.event.type),
        ["thread.metadata-updated", "checkpoint.rollback-requested"],
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(errConvCmd)).map((e) => e.request.type),
        ["provider-thread.rollback"],
      );
      yield* seedStatus("ready");
      const path = yield* Path.Path.pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* createThread({
        threadId: ThreadId.make("runtime-rollback-ancestor"),
        projectId,
        worktreePath: path.dirname(process.cwd()),
      });
      yield* expectRejected("runtime-rollback-overlap", /isolated worktree/);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-rollback-share"),
        threadId,
        worktreePath: null,
      });
      yield* expectRejected("runtime-rollback-shared", /isolated worktree/);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-rollback-delete"),
        threadId,
      });
      yield* expectRejected("runtime-rollback-deleted", `Thread ${threadId} is deleted.`, false);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("starts an idle thread's queued run while another thread's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const startRun = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* createThread({
          threadId,
          projectId: ProjectId.make("runtime-run-end-isolation-project"),
          worktreePath: process.cwd(),
        });
        yield* sendMessage({ threadId, key: "first" });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* writeRunStatus(threadId, run, "running");
        return run;
      });
      const [busyThreadId, idleThreadId] = [
        ThreadId.make("runtime-run-end-isolation-busy"),
        ThreadId.make("runtime-run-end-isolation-idle"),
      ];
      const [busyRun, idleRun] = [yield* startRun(busyThreadId), yield* startRun(idleThreadId)];
      yield* sendMessage({ threadId: idleThreadId, key: "queued", mode: "queue_after_active" });
      const queuedRun = (yield* orchestrator.getThreadProjection(idleThreadId)).runs.find(
        (r) => r.status === "queued",
      )!;
      const order: string[] = [];
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === queuedRun.id &&
            e.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle"))),
        Effect.forkScoped,
      );
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);
      yield* writeRunStatus(busyThreadId, busyRun, "completed");
      yield* writeRunStatus(idleThreadId, idleRun, "completed");
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      yield* Fiber.join(queuedRunStarted);
      assert.deepEqual(order, ["idle", "busy"]);
    }),
  );

  it.effect("starts a queued run once its predecessor's checkpoint capture gives up", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-capture-failure-queue");
      yield* createThread({ threadId, worktreePath: process.cwd() });
      yield* sendMessage({ threadId, key: "first" });
      yield* sendMessage({ threadId, key: "queued", mode: "queue_after_active" });
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((c) => c.status !== "queued")!;
      const queuedRun = runs.find((c) => c.status === "queued")!;
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === queuedRun.id &&
            e.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const captureSeenInFlight = yield* Deferred.make<void>();
      const { awaitSettled } = outbox;
      const settleSpy = vi
        .spyOn(outbox, "awaitSettled")
        .mockImplementation((effectId) =>
          (effectId === captureEffectId
            ? Deferred.succeed(captureSeenInFlight, undefined)
            : Effect.void
          ).pipe(Effect.andThen(awaitSettled(effectId))),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => settleSpy.mockRestore()));
      const now = yield* DateTime.now;
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${threadId}:completed`),
        events: [
          {
            id: EventId.make(`${threadId}:completed-event`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`${threadId}:capture`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
            availableAt: DateTime.makeUnsafe(0),
          },
        ],
      });
      yield* Deferred.await(captureSeenInFlight);
      const workerId = "runtime-capture-failure-worker";
      assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, captureEffectId);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find((c) => c.id === queuedRun.id)
          ?.status,
        "queued",
      );
      assert.isTrue(
        yield* outbox.fail({ effectId: captureEffectId, workerId, error: "checkpoint not saved" }),
      );
      yield* Fiber.join(queuedRunStarted);
    }),
  );

  it.effect("wakes an idle coordinator for its task's question while another's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
        yield* createThread({
          threadId: parentThreadId,
          projectId: ProjectId.make("runtime-question-wake-project"),
          worktreePath: process.cwd(),
        });
        yield* sendMessage({ threadId: parentThreadId, key: "first" });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Research the sources.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
        });
        const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId))
          .subagents[0]!.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const requestId = RuntimeRequestId.make(`${childThreadId}:question`);
        return {
          wakeMessageId: MessageId.make(
            `message:delegated-task-question:${parentThreadId}:${requestId}`,
          ),
          ask: eventSink.write({
            events: [
              {
                id: EventId.make(`${childThreadId}:question-event`),
                type: "runtime-request.updated",
                threadId: childThreadId,
                runId: childRun.id,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: childRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          }),
        };
      });
      yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
        Effect.flatMap((r) => r.start()),
        Effect.provide(DelegatedTaskQuestionReactor.layer),
      );
      const busyThreadId = ThreadId.make("runtime-question-wake-busy");
      const [busy, idle] = [
        yield* delegate(busyThreadId),
        yield* delegate(ThreadId.make("runtime-question-wake-idle")),
      ];
      const order: string[] = [];
      const idleWoken = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((e) => e.type === "message.updated" && e.payload.id === idle.wakeMessageId),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle"))),
        Effect.forkScoped,
      );
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);
      yield* busy.ask;
      yield* idle.ask;
      yield* Fiber.join(idleWoken);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      assert.deepEqual(order, ["idle", "busy"]);
    }),
  );

  it.effect.each([
    { trigger: "startup", scope: "run" },
    { trigger: "shutdown", scope: "session" },
  ] as const)(
    "recovers only reconstructable user questions and keeps their cards pending on $trigger ($scope)",
    ({ trigger, scope }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`runtime-recovered-question-${trigger}-${scope}`);
        yield* createThread({ threadId, worktreePath: process.cwd() });
        if (scope === "run") yield* sendMessage({ threadId, key: "message" });
        const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.id ?? null;
        const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, runId, {
          type: "live",
          providerSessionId: ProviderSessionId.make(`lost-session-${trigger}-${scope}`),
        });
        const original = yield* orchestrator.getThreadProjection(threadId);
        const request = original.runtimeRequests[0]!;
        const questionItem = original.turnItems.find((i) => i.type === "user_input_request")!;
        const [nativeThreadId, approvalId, missingTextId, nativeRequestId] = [
          ThreadId.make(`runtime-recovered-native-child-${trigger}-${scope}`),
          RuntimeRequestId.make(`runtime-recovered-approval-${trigger}-${scope}`),
          RuntimeRequestId.make(`runtime-recovered-missing-text-${trigger}-${scope}`),
          RuntimeRequestId.make(`runtime-recovered-native-request-${trigger}-${scope}`),
        ];
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`recovery-approval-${trigger}-${scope}`),
              type: "runtime-request.updated",
              threadId,
              occurredAt: now,
              payload: { ...request, id: approvalId, kind: "command" },
            },
            {
              id: EventId.make(`recovery-missing-text-${trigger}-${scope}`),
              type: "runtime-request.updated",
              threadId,
              occurredAt: now,
              payload: { ...request, id: missingTextId },
            },
            {
              id: EventId.make(`recovery-native-thread-${trigger}-${scope}`),
              type: "thread.created",
              threadId: nativeThreadId,
              occurredAt: now,
              payload: {
                ...original.thread,
                id: nativeThreadId,
                creationSource: "provider",
                lineage: {
                  parentThreadId: threadId,
                  rootThreadId: threadId,
                  relationshipToParent: "subagent",
                },
              },
            },
            {
              id: EventId.make(`recovery-native-request-${trigger}-${scope}`),
              type: "runtime-request.updated",
              threadId: nativeThreadId,
              occurredAt: now,
              payload: { ...request, id: nativeRequestId },
            },
            {
              id: EventId.make(`recovery-native-item-${trigger}-${scope}`),
              type: "turn-item.updated",
              threadId: nativeThreadId,
              occurredAt: now,
              payload: {
                ...questionItem,
                id: TurnItemId.make(`recovery-native-item-${trigger}-${scope}`),
                threadId: nativeThreadId,
                runId: null,
                requestId: nativeRequestId,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              },
            },
          ],
        });
        yield* recovery.reconcile(trigger);
        const closedStatus = trigger === "startup" ? "expired" : "cancelled";
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          scope === "run" ? recovered.runs[0]?.status : recovered.runs.length,
          scope === "run" ? "cancelled" : 0,
        );
        assert.deepEqual(
          recovered.runtimeRequests.find((r) => r.id === requestId),
          { ...request, responseCapability: { type: "message" } },
        );
        assert.equal(recovered.nodes.find((r) => r.id === nodeId)?.status, "waiting");
        assert.equal(recovered.turnItems.find((r) => r.id === itemId)?.status, "waiting");
        for (const id of [approvalId, missingTextId]) {
          const c = recovered.runtimeRequests.find((r) => r.id === id);
          assert.equal(c?.status, closedStatus);
          assert.equal(c?.responseCapability.type, "not_resumable");
        }
        assert.equal(
          (yield* orchestrator.getThreadProjection(nativeThreadId)).runtimeRequests[0]?.status,
          closedStatus,
        );
        yield* recovery.reconcile("shutdown");
        yield* recovery.reconcile("startup");
        const rerecovered = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(rerecovered.runtimeRequests, recovered.runtimeRequests);
        const runItems = rerecovered.turnItems.filter((i) => i.runId === runId);
        const notices = runItems.filter((i) => i.type === "system_notice");
        assert.lengthOf(notices, scope === "run" ? 1 : 0);
        if (scope === "run")
          assert.deepInclude(notices[0] as Record<string, unknown>, {
            title: "Server restarted",
            nodeId: recovered.runs[0]?.rootNodeId,
            ordinal: Math.max(...runItems.map((i) => i.ordinal)),
          });
        const answerCmd = CommandId.make(`recovery-answer-${trigger}-${scope}`);
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: answerCmd,
          threadId,
          requestId,
          answers: { color: "Blue", sizes: ["Small", "Large"] },
        });
        const answered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(answered.runtimeRequests.find((r) => r.id === requestId)?.status, "resolved");
        assert.equal(answered.nodes.find((r) => r.id === nodeId)?.status, "completed");
        assert.equal(answered.turnItems.find((r) => r.id === itemId)?.status, "completed");
        assert.equal(
          answered.messages.at(-1)?.text,
          "Which color?\nBlue\n\nWhich sizes?\nSmall, Large",
        );
        assert.deepEqual(
          (yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(answerCmd)).map(
            (e) => e.request.type,
          ),
          ["provider-turn.start"],
        );
      }),
  );

  it.effect(
    "answers an async question once, validates answers, preserves attached files, and blocks while departing",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("runtime-async-question");
        yield* createThread({ threadId, worktreePath: process.cwd() });
        const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, null, {
          type: "message",
        });
        const beforeInvalid = yield* orchestrator.getThreadProjection(threadId);
        const beforeSeq = yield* eventSink.latestSequence();
        for (const [idx, answers] of [
          { color: " ", sizes: ["Small"] },
          { color: "Blue", sizes: ["Small", " "] },
          { color: "Blue", sizes: ["Small"], extra: " " },
        ].entries()) {
          const commandId = CommandId.make(`runtime-async-question-invalid:${idx}`);
          assert.equal(
            (yield* orchestrator
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId,
                requestId,
                answers,
              })
              .pipe(Effect.result))._tag,
            "Failure",
          );
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), beforeInvalid);
          assert.equal(yield* eventSink.latestSequence(), beforeSeq);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }
        const command = {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make("runtime-async-question-answer"),
          threadId,
          requestId,
          answers: { color: "  Blue  ", sizes: [], note: "" },
        };
        const accepted = yield* orchestrator.dispatch(command);
        assert.equal((yield* orchestrator.dispatch(command)).sequence, accepted.sequence);
        const answered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(answered.runtimeRequests[0]?.status, "resolved");
        assert.equal(answered.nodes.find((n) => n.id === nodeId)?.status, "completed");
        assert.equal(answered.turnItems.find((i) => i.id === itemId)?.status, "completed");
        assert.equal(
          answered.messages[0]?.text,
          "Which color?\nBlue\n\nWhich sizes?\nNone selected",
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(command.commandId)).map((e) => e.request.type),
          ["provider-turn.start"],
        );
        assert.equal(
          (yield* orchestrator
            .dispatch({ ...command, commandId: CommandId.make("runtime-async-question-duplicate") })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).messages, 1);

        const fileThreadId = ThreadId.make("runtime-async-question-files");
        yield* createThread({ threadId: fileThreadId, worktreePath: process.cwd() });
        const fileQ = yield* seedPendingQuestion(fileThreadId, null, { type: "message" });
        const screenshot = {
          type: "image" as const,
          id: createAttachmentId(fileThreadId)!,
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("runtime-async-question-files-answer"),
          threadId: fileThreadId,
          requestId: fileQ.requestId,
          answers: { color: "", sizes: ["Small"], note: "" },
          attachmentsByQuestionId: { color: [screenshot] },
        });
        const fileAnswered = yield* orchestrator.getThreadProjection(fileThreadId);
        assert.equal(fileAnswered.messages[0]?.text, "Which color?\n\nWhich sizes?\nSmall");
        assert.deepEqual(fileAnswered.messages[0]?.attachments, [screenshot]);

        const mvId = ThreadId.make("runtime-async-question-moving");
        const mvProj = ProjectId.make("runtime-async-question-moving-project");
        yield* createThread({ threadId: mvId, projectId: mvProj, worktreePath: process.cwd() });
        const mvQ = yield* seedPendingQuestion(mvId, null, { type: "message" });
        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("async-question-moving-departing"),
          threadId: mvId,
          expected: null,
          handoff: {
            handoffId: "test-move",
            environmentId: EnvironmentId.make("box"),
            label: "Box",
            state: "departing",
            projectId: mvProj,
          },
        });
        const error = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("async-question-moving-answer"),
            threadId: mvId,
            requestId: mvQ.requestId,
            answers: { color: "Blue", sizes: [], note: "" },
          })
          .pipe(Effect.match({ onFailure: (err) => err, onSuccess: () => ({}) }));
        const { runs, runtimeRequests } = yield* orchestrator.getThreadProjection(mvId);
        assert.lengthOf(runs, 0);
        assert.include(error, {
          _tag: "OrchestratorThreadMovedError",
          state: "departing",
          label: "Box",
        });
        assert.strictEqual(runtimeRequests.find((r) => r.id === mvQ.requestId)?.status, "pending");
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("dismisses message-capable questions directly and while settling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seedQuestion = Effect.fnUntraced(function* (name: string) {
        const threadId = ThreadId.make(`${name}-thread`);
        yield* createThread({ threadId, worktreePath: process.cwd() });
        return {
          threadId,
          ...(yield* seedPendingQuestion(
            threadId,
            null,
            { type: "message" },
            {
              responseMode: "message",
              questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
            },
          )),
        };
      });
      const dismissed = yield* seedQuestion("runtime-dismiss-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-dismiss-question-command"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      const dp = yield* orchestrator.getThreadProjection(dismissed.threadId);
      assert.deepEqual(
        [
          dp.runtimeRequests[0]?.status,
          dp.runtimeRequests[0]?.decision,
          dp.nodes.find((n) => n.id === dismissed.nodeId)?.status,
          dp.turnItems.find((i) => i.id === dismissed.itemId)?.status,
          dp.messages.length,
        ],
        ["resolved", "cancel", "cancelled", "cancelled", 0],
      );
      const settled = yield* seedQuestion("runtime-settle-question");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-settle-question-command"),
        threadId: settled.threadId,
      });
      const sp = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.deepEqual(
        [
          sp.thread.settledOverride,
          sp.runtimeRequests[0]?.decision,
          sp.nodes.find((n) => n.id === settled.nodeId)?.status,
          sp.turnItems.find((i) => i.id === settled.itemId)?.status,
        ],
        ["settled", "cancel", "cancelled", "cancelled"],
      );
    }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect("deleting a thread deletes nested and archived subagent threads", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const [parentId, childId, grandchildId, otherId] = [
        "parent",
        "child",
        "grandchild",
        "other",
      ].map((s) => ThreadId.make(`runtime-delete-nested-${s}`)) as [
        ThreadId,
        ThreadId,
        ThreadId,
        ThreadId,
      ];
      yield* createThread({ threadId: parentId, title: "Parent" });
      const parent = (yield* orchestrator.getThreadProjection(parentId)).thread;
      const subagentOf = (id: ThreadId, parentThreadId: ThreadId, archived: boolean) => ({
        id: EventId.make(`runtime-delete-nested-${id}-created`),
        type: "thread.created" as const,
        threadId: id,
        occurredAt: now,
        payload: {
          ...parent,
          id,
          creationSource: "provider" as const,
          archivedAt: archived ? now : null,
          lineage: {
            parentThreadId,
            rootThreadId: parentId,
            relationshipToParent: "subagent" as const,
          },
        },
      });
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          subagentOf(childId, parentId, true),
          subagentOf(grandchildId, childId, false),
          subagentOf(otherId, ThreadId.make("runtime-delete-nested-sibling"), false),
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-delete-nested-delete"),
        threadId: parentId,
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(childId)).thread.deletedAt);
      assert.isNotNull((yield* orchestrator.getThreadProjection(grandchildId)).thread.deletedAt);
      assert.isNull((yield* orchestrator.getThreadProjection(otherId)).thread.deletedAt);
    }),
  );

  it.effect("applies lifecycle commands idempotently and emits archive/removal shell deltas", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const threadId = ThreadId.make("runtime-layer-lifecycle-thread");
      const projectId = ProjectId.make("runtime-layer-lifecycle-project");
      yield* seedProject({
        projectId,
        title: "Lifecycle project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        createdAt: "2026-09-07T00:00:00.000Z",
      });
      const create = {
        type: "thread.create" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        commandId: CommandId.make("runtime-layer-lifecycle-create"),
        threadId,
        projectId,
        title: "Lifecycle thread",
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
      };
      assert.equal(
        (yield* orchestrator.dispatch(create)).sequence,
        (yield* orchestrator.dispatch(create)).sequence,
      );
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-lifecycle-metadata"),
        threadId,
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/che-v2-worktree",
      });
      const expectErr = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
        eff.pipe(
          Effect.flip,
          Effect.tap((e) =>
            Effect.sync(() => assert.instanceOf(e, Orchestrator.OrchestratorDispatchError)),
          ),
        );
      yield* expectErr(
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-lifecycle-stale-workspace"),
          threadId,
          branch: "feature/stale",
          worktreePath: "/tmp/stale-worktree",
          expectedWorktreePath: null,
        }),
      );
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath,
        "/tmp/che-v2-worktree",
      );
      const prSnapshot = yield* orchestrator.getShellSnapshot();
      const pr = {
        projectId,
        repository: "owner/repository",
        number: 24,
        url: "https://github.com/owner/repository/pull/24",
      };
      const prSync = (commandId: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make(commandId),
          threadId,
          projectId,
          snapshotSequence: prSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/che-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: pr,
        });
      yield* moveProject(projectId, "/workspace/moved", "2026-09-07T00:01:00.000Z");
      yield* expectErr(prSync("lifecycle-pr-sync-stale-project"));
      yield* moveProject(projectId, "/workspace/project", "2026-09-07T00:02:00.000Z");
      yield* prSync("lifecycle-pr-sync");
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.branchPullRequest,
        pr,
      );
      const group = { id: "handoff", name: "Remote work" };
      const setGroup = (commandId: string, next = group) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(commandId),
          threadId,
          group: next,
          expectedGroup: null,
        });
      yield* expectErr(setGroup("lifecycle-group-off"));
      yield* settings.updateSettings({ threadGroupsEnabled: true });
      yield* setGroup("lifecycle-group");
      assert.isTrue((yield* setGroup("lifecycle-group")).replayed);
      yield* expectErr(setGroup("lifecycle-stale-group", { id: "other", name: "Review" }));
      yield* settings.updateSettings({ threadGroupsEnabled: false });
      const preAuto = (yield* orchestrator.getThreadProjection(threadId)).thread.updatedAt;
      yield* expectErr(
        orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("lifecycle-auto-settle-stale"),
          threadId,
          snapshotAt: DateTime.makeUnsafe(DateTime.toEpochMillis(preAuto) - 1),
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("lifecycle-auto-settle"),
        threadId,
        snapshotAt: preAuto,
      });
      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("lifecycle-pin-settled"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
        "active",
      );
      const expectRemoved = Effect.fnUntraced(function* (
        res: {
          readonly sequence: number;
          readonly storedEvents: ReadonlyArray<
            Parameters<typeof shellStreamItemFromThreadShell>[0]["stored"]
          >;
        },
        archived: boolean,
      ) {
        assert.deepEqual(
          shellStreamItemFromThreadShell({
            stored: res.storedEvents[0]!,
            shell: yield* orchestrator.getThreadShell(threadId),
          }),
          { kind: "thread.removed", sequence: res.sequence, location: "active", threadId },
        );
        const snap = yield* orchestrator.getShellSnapshot();
        assert.notInclude(
          snap.threads.map((t) => t.id),
          threadId,
        );
        if (archived)
          assert.include(
            snap.archivedThreads.map((t) => t.id),
            threadId,
          );
        else
          assert.notInclude(
            snap.archivedThreads.map((t) => t.id),
            threadId,
          );
      });
      yield* expectRemoved(
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("runtime-layer-lifecycle-archive"),
          threadId,
        }),
        true,
      );
      yield* expectRemoved(
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("runtime-layer-lifecycle-delete"),
          threadId,
        }),
        false,
      );
    }),
  );

  it.effect(
    "keeps the branch pull request when linking another and handles issue links idempotently",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("branch-pr-link");
        const projectId = ProjectId.make("branch-pr-project");
        yield* seedProject({
          projectId,
          title: "PR links",
          workspaceRoot: "/workspace/pr-links",
          defaultModelSelection: null,
          createdAt: "2026-09-17T00:00:00.000Z",
        });
        yield* createThread({ threadId, projectId, branch: "feature/pr-links" });
        const snapshot = yield* orchestrator.getShellSnapshot();
        yield* orchestrator.dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("branch-pr-discover"),
          threadId,
          projectId,
          snapshotSequence: snapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/pr-links",
            branch: "feature/pr-links",
            worktreePath: null,
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: { projectId, repository: PR_REPO, number: 1, url: prUrl(1) },
        });
        for (const [i, number] of [2, 2, 1, 3].entries())
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`branch-pr-link-${i}`),
            threadId,
            host: "GitHub.com",
            repository: "OLIVER649453661/CheCode",
            number,
            url: prUrl(number),
            source: "manual",
          });
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map((l) => l.number),
          [1, 2, 3],
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request.unlink",
          commandId: CommandId.make("branch-pr-unlink"),
          threadId,
          ...prKey(1),
        });
        assert.isTrue((yield* maintenance.rebuild).valid);
        const sources = () =>
          Effect.map(orchestrator.getThreadShell(threadId), (t) =>
            t?.pullRequests?.map((l) => `${l.number}:${l.source}`),
          );
        assert.deepEqual(yield* sources(), ["1:stack-dismissed", "2:manual", "3:manual"]);
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make("branch-pr-relink"),
          threadId,
          ...prKey(1),
          url: prUrl(1),
          source: "manual",
        });
        assert.deepEqual(yield* sources(), ["2:manual", "3:manual", "1:manual"]);

        const issueKey = {
          tracker: IssueTrackerKind.make("github"),
          host: "GitHub.com",
          scope: "OLIVER649453661/CheCode",
          key: "42",
        };
        yield* orchestrator.dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make("issue-link-1"),
          threadId,
          ...issueKey,
          projectId,
          url: "https://github.com/Oliver649453661/checode/issues/42",
          displayKey: "#42",
          title: "Issue links",
          source: "manual",
        });
        yield* orchestrator.dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make("issue-link-2"),
          threadId,
          ...issueKey,
          host: "github.com",
          scope: "Oliver649453661/checode",
          projectId,
          url: "https://github.com/Oliver649453661/checode/issues/42",
          displayKey: "#42",
          title: "Issue links, renamed",
          source: "agent",
        });
        yield* worker.drain();
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.issues?.map(
            ({ host, scope, key, source, title }) => ({ host, scope, key, source, title }),
          ),
          [
            {
              host: "github.com",
              scope: "OLIVER649453661/CheCode",
              key: "42",
              source: "manual",
              title: "Issue links",
            },
          ],
        );
        yield* orchestrator.dispatch({
          type: "thread.issue.unlink",
          commandId: CommandId.make("issue-unlink"),
          threadId,
          ...issueKey,
        });
        yield* worker.drain();
        assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      }),
  );

  it.effect("starts, records, stops, settles, and archives pull request watches", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      const { key, watch: started } = yield* setupWatchedThread({
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        number: 7,
        skipSeedProject: true,
      });
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (t) => t?.pullRequests?.[0]?.watch,
      );
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url: prUrl(7) },
      });
      assert.deepEqual(yield* watchOf, started);
      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, recorded);
      yield* setPrWatch(threadId, 7, false, "pr-watch-stop");
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("pr-watch-late-record"),
            threadId,
            ...key,
            startedAt: started.startedAt,
            watch: { ...recorded, wakes: 2 },
            wake: {
              messageId: MessageId.make("pr-watch-late-wake"),
              text: "Update",
              notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
            },
          })
          .pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
      assert.isUndefined(yield* watchOf);
      assert.deepEqual((yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages, []);
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* setPrWatch(threadId, 7, true, "pr-watch-client-start");
      assert.isTrue((yield* watchOf)?.checksPending);

      const sId = ThreadId.make("pr-watch-settle-manual");
      yield* createThread({ threadId: sId, projectId: ProjectId.make("pr-watch-settle-project") });
      for (const number of [7, 8])
        yield* setPrWatch(sId, number, true, `pr-watch-settle-start-${number}`, true);
      const before = yield* orchestrator.getThreadShell(sId);
      const sWatch = before?.pullRequests?.[0]?.watch;
      assert.isDefined(sWatch);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("pr-watch-settle-manual"),
        threadId: sId,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(sId))?.pullRequests,
        before!.pullRequests?.map(({ watch, ...l }) => ({ ...l, endedWatch: watch })),
      );
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.equal(
        (yield* setPrWatch(sId, 7, true, "pr-watch-settle-blocked").pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("pr-watch-settle-unsettle"),
        threadId: sId,
        reason: "user",
      });
      yield* setPrWatch(sId, 7, true, "pr-watch-settle-restart");
      assert.isDefined((yield* orchestrator.getThreadShell(sId))?.pullRequests?.[0]?.watch);

      const aId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* setupWatchedThread({ threadId: aId, number: 7, skipSeedProject: true });
      const aWatched = Effect.map(
        orchestrator.getThreadShell(aId),
        (t) => t?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId: aId,
      });
      assert.isFalse(yield* aWatched);
      assert.equal(
        (yield* setPrWatch(aId, 7, true, "pr-watch-archive-restart", true).pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId: aId,
      });
      assert.isFalse(yield* aWatched);
    }),
  );

  it.effect("automatic settlement refuses a held wake only within the queued-turn grace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("pr-watch-held-wake-auto-settle");
      const { key, watch: started } = yield* setupWatchedThread({
        threadId,
        number: 7,
        worktreePath: process.cwd(),
        skipSeedProject: true,
      });
      yield* sendMessage({ threadId, key: "active", text: "Merge it" });
      const wakeMessageId = MessageId.make("pr-watch-held-wake");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-held-wake-sync"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: { ...started, headSha: "merged", wakes: 1 },
        wake: {
          messageId: wakeMessageId,
          text: "Update",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7 merged" },
        },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs.find((r) => r.status === "starting")!;
      const wakeRun = before.runs.find((r) => r.userMessageId === wakeMessageId)!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:pr-watch-held-wake"),
        events: [
          {
            id: EventId.make("pr-watch-held-wake-completed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...activeRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("pr-watch-held-wake-hold"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...wakeRun, queueHeld: true },
          },
        ],
      });
      const autoSettle = (commandId: string) =>
        Effect.flatMap(orchestrator.getThreadShell(threadId), (sh) =>
          orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(commandId),
            threadId,
            snapshotAt: sh?.updatedAt ?? now,
          }),
        );
      assert.equal(
        (yield* autoSettle("pr-watch-held-wake-early").pipe(Effect.exit))._tag,
        "Failure",
      );
      yield* TestClock.adjust(Orchestrator.QUEUED_TURN_START_GRACE_MS);
      yield* autoSettle("pr-watch-held-wake-late");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(after.thread.settledAt);
      assert.equal(after.runs.find((r) => r.id === wakeRun.id)?.status, "cancelled");
    }),
  );

  it.effect.each(["failed", "cli-unauthenticated"] as const)(
    "handles repeated host read failures: %s",
    (reason) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`runtime-pull-request-watch-unreadable-${reason}`);
        const { projectId } = yield* setupWatchedThread({ threadId, number: 8 });
        let [disconnected, passed, genericFailure] = [false, false, false];
        const readFailure = () =>
          reason === "cli-unauthenticated"
            ? new PullRequestUnavailableError({
                reason,
                provider: SourceControlProviderKind.make("github"),
                requirement: "Run `gh auth login`.",
                cause: new Error("private subprocess output"),
              })
            : new PullRequestOperationError({
                operation: "detail",
                detail: "host read failed",
                cause: new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "detail",
                  reason,
                  detail: "host read failed",
                }),
              });
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            makePullRequestServiceLayer({
              watchFingerprint: () => Effect.succeed(null),
              detail: () =>
                genericFailure
                  ? Effect.die(new Error("host read failed"))
                  : disconnected
                    ? Effect.fail(readFailure())
                    : Effect.succeed({
                        ...watchedPullRequestDetail({ projectId, number: 8 }),
                        checks: [
                          {
                            name: "test",
                            status: passed ? ("success" as const) : ("pending" as const),
                            description: null,
                            url: null,
                            required: true,
                          },
                        ],
                      }),
            }),
          ),
        );
        const sweep = reactor.sweep.pipe(Effect.andThen(worker.drain()));
        yield* sweep;
        disconnected = true;
        for (let pass = 0; pass < 15; pass += 1) {
          genericFailure = reason === "failed" && (pass === 0 || (pass >= 2 && pass <= 8));
          yield* TestClock.adjust("2 minutes");
          yield* sweep;
        }
        const thread = yield* orchestrator.getThreadShell(threadId);
        if (reason === "cli-unauthenticated") {
          assert.isUndefined(thread?.pullRequests?.[0]?.watch);
          const stopped = (yield* orchestrator.getThreadRecords(threadId, [
            "messages",
          ])).messages.filter((m) => m.notification !== undefined);
          assert.deepEqual(
            stopped.map((m) => m.notification?.summary),
            ["#8: stopped watching, host not set up on the server"],
          );
          assert.include(stopped[0]?.text, "Run `gh auth login`.");
          assert.notInclude(stopped[0]?.text, "private subprocess output");
          return;
        }
        assert.isDefined(thread?.pullRequests?.[0]?.watch);
        disconnected = false;
        genericFailure = false;
        passed = true;
        yield* sweep;
        assert.deepEqual(yield* notificationSummaries(threadId), ["#8: checks passed"]);
        yield* setPrWatch(threadId, 8, false, `pr-watch-unreadable-stop-${reason}`);
        yield* worker.drain();
      }),
  );

  it.effect.each([
    { name: "completed", status: "completed", wakes: ["#20: closed, stopped watching"] },
    {
      name: "failed",
      status: "failed",
      wakes: ["#19: merged, stopped watching", "#20: closed, stopped watching"],
    },
  ] as const)(
    "ends a watch without a wake when the thread's own agent merged it ($name)",
    ({ name: key, status: ended, wakes: expected }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`runtime-pull-request-watch-own-merge-${key}`);
        const { projectId } = yield* setupWatchedThread({ threadId, number: 19 });
        yield* setPrWatch(threadId, 20, true, `${threadId}:watch:20`, true);
        const states = new Map<number, PullRequestDetail["state"]>([
          [19, "open"],
          [20, "open"],
        ]);
        const detailReads = yield* Queue.unbounded<number>();
        const agentRead = yield* Deferred.make<void>();
        const agentEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
        const host = Layer.mergeAll(
          makePullRequestServiceLayer({
            detail: (i) =>
              Effect.sync(() => states.get(i.number)!).pipe(
                Effect.tap(() => Queue.offer(detailReads, i.number)),
                Effect.tap((s) => (s === "open" ? Effect.sleep("1 second") : Effect.void)),
                Effect.map((s) => ({
                  ...watchedPullRequestDetail({ projectId, number: i.number }),
                  state: s,
                })),
              ),
            watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
            invalidate: () => Effect.void,
            changes: () => Stream.never,
          }),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            ...orchestrator,
            streamDomainEvents: Stream.fromPubSub(agentEvents),
          }),
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
              ...store,
              getThreadsWithPullRequests: (t?: ThreadId) =>
                store
                  .getThreadsWithPullRequests(t)
                  .pipe(
                    Effect.tap(() =>
                      t === undefined ? Effect.void : Deferred.succeed(agentRead, undefined),
                    ),
                  ),
            })),
          ),
        );
        const runId = RunId.make(`run:${threadId}:1`);
        const command = (status: "running" | typeof ended) =>
          Effect.map(DateTime.now, (at): OrchestrationV2DomainEvent => ({
            type: "turn-item.updated",
            id: EventId.make(`event:${threadId}:merge-${status}`),
            threadId,
            runId,
            occurredAt: at,
            payload: {
              id: TurnItemId.make(`item:${threadId}:merge`),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status,
              title: null,
              startedAt: at,
              completedAt: status === "completed" ? at : null,
              updatedAt: at,
              type: "command_execution",
              input: "gh pr merge 19 --squash",
            },
          }));
        const reactor = yield* PullRequestWatchReactor.make.pipe(Effect.provide(host));
        yield* reactor.start();
        yield* Queue.take(detailReads);
        yield* Queue.take(detailReads);
        yield* PubSub.publish(agentEvents, yield* command("running"));
        states.set(19, "merged");
        states.set(20, "closed");
        yield* PubSub.publish(agentEvents, yield* command(ended));
        yield* Deferred.await(agentRead);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(detailReads);
        yield* Queue.take(detailReads);
        yield* reactor.sweep;
        yield* worker.drain();
        assert.isTrue(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.every(
            (l) => l.watch === undefined,
          ),
        );
        assert.sameMembers(yield* notificationSummaries(threadId), [...expected]);
      }),
  );

  it.effect(
    "a pull request closed, reopened, and merged wakes once per end; quiet heads wake once without claiming passed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-reopened");
        const { projectId, key } = yield* setupWatchedThread({ threadId, number: 16 });
        let state: PullRequestDetail["state"] = "closed";
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            makePullRequestServiceLayer({
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({ projectId, number: 16 }),
                  state,
                  ...(state === "merged"
                    ? {
                        mergedAt: "2026-10-02T12:30:00.000Z",
                        mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                        mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                      }
                    : {}),
                  checks: [
                    { name: "lint", status: "pending" as const, description: null, url: null },
                  ],
                })),
            }),
          ),
        );
        const watching = Effect.map(
          orchestrator.getThreadShell(threadId),
          (t) => t?.pullRequests?.[0]?.watch !== undefined,
        );
        yield* reactor.sweep;
        assert.deepEqual(yield* notificationSummaries(threadId), ["#16: closed, stopped watching"]);
        assert.isFalse(yield* watching);
        state = "open";
        yield* setPrWatch(threadId, 16, true, "pr-watch-reopened-again");
        yield* TestClock.adjust("10 minutes");
        yield* reactor.sweep;
        assert.isTrue(yield* watching);
        state = "merged";
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("pr-watch-reopened-synced"),
          threadId,
          ...key,
          snapshot: {
            state: "merged",
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-10-02T12:30:00.000Z",
            mergedAt: "2026-10-02T12:30:00.000Z",
          },
          stack: null,
        });
        yield* TestClock.adjust("10 minutes");
        yield* reactor.sweep;
        assert.deepEqual(yield* notificationSummaries(threadId), [
          "#16: closed, stopped watching",
          "#16: merged, stopped watching",
        ]);
        assert.include(
          (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages
            .filter((m) => m.notification != null)
            .at(-1)!.text,
          "merged into main by juliusmarminge as 3b2f958",
        );
        assert.isFalse(yield* watching);

        const qId = ThreadId.make("runtime-pull-request-watch-no-checks");
        const q = yield* setupWatchedThread({ threadId: qId, number: 14 });
        let headSha = "6074dd48ff";
        let checks: PullRequestDetail["checks"] = [];
        let reads = 0;
        const qReactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            makePullRequestServiceLayer({
              watchFingerprint: () =>
                Effect.sync(() => ({
                  status: headSha === "6074dd48ff" ? "quiet" : "changed",
                  remarks: "none",
                })),
              invalidate: () => Effect.void,
              detail: () =>
                Effect.sync(() => {
                  reads += 1;
                  return {
                    ...watchedPullRequestDetail({ projectId: q.projectId, number: 14 }),
                    headSha,
                    checks,
                  };
                }),
            }),
          ),
        );
        const wakes = Effect.map(orchestrator.getThreadRecords(qId, ["messages"]), ({ messages }) =>
          messages.filter((m) => m.notification != null),
        );
        const sweep = qReactor.sweep.pipe(Effect.andThen(worker.drain()));
        yield* sweep;
        yield* TestClock.adjust("10 minutes");
        yield* sweep;
        assert.lengthOf(yield* wakes, 0);
        yield* TestClock.adjust("6 minutes");
        yield* sweep;
        const told = yield* wakes;
        assert.lengthOf(told, 1);
        assert.include(told[0]!.text, "after 16 minutes");
        assert.notMatch(told[0]!.text, /\bpass/i);
        assert.notEqual(told[0]!.notification?.outcome, "completed");
        const readsAfterNotice = reads;
        yield* TestClock.adjust("2 minutes");
        yield* sweep;
        assert.equal(reads, readsAfterNotice);
        headSha = "7777777777";
        checks = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        yield* TestClock.adjust("10 minutes");
        yield* sweep;
        checks = [];
        for (let pass = 0; pass < 3; pass++) {
          yield* TestClock.adjust("10 minutes");
          yield* sweep;
        }
        assert.lengthOf(yield* wakes, 1);
        yield* setPrWatch(qId, 14, false, "pr-watch-no-checks-end");
      }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const { projectId } = yield* setupWatchedThread({ threadId, number: 12 });
      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/Oliver649453661/checode/actions/runs/123";
      const host = makePullRequestServiceLayer({
        detail: () =>
          Effect.sync(() => ({
            ...watchedPullRequestDetail({ projectId, number: 12 }),
            headSha: "ad70160aaa",
            checks: ["lint", "test"].map((name) => ({
              name,
              status: name === "test" ? remainingStatus : ("success" as const),
              description: null,
              url: name === "test" ? `${runUrl}/job/7` : null,
              required: name === "lint",
            })),
          })),
      });
      const reactor = yield* PullRequestWatchReactor.make.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [runUrl] : ["test"],
      );
      const restarted = yield* PullRequestWatchReactor.make.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* notificationSummaries(threadId), []);
      yield* setPrWatch(threadId, 12, false, `${threadId}:stop`);
      yield* setPrWatch(threadId, 12, true, `${threadId}:again`);
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* notificationSummaries(threadId), ["#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* setPrWatch(threadId, 12, false, `${threadId}:end`);
    }),
  );

  it.effect("reads watched PRs on host events and on watch start, waking once per change", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
      const { projectId } = yield* setupWatchedThread({ threadId, number: 15 });
      let checks: PullRequestDetail["checks"] = [
        { name: "lint", status: "pending", description: null, url: null, required: true },
      ];
      let fingerprints = 0;
      const events = yield* Queue.unbounded<void>();
      const following = yield* Deferred.make<void>();
      const detailReads = yield* Queue.unbounded<void>();
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          makePullRequestServiceLayer({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({ projectId, number: 15 }),
                  headSha: "aaaaaaaaaa",
                  checks,
                }),
              ),
            watchFingerprint: () =>
              Effect.sync(() => ({ status: String(++fingerprints), remarks: "" })),
            invalidate: () => Effect.void,
            changes: () =>
              Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                Stream.concat(Stream.fromQueue(events)),
              ),
          }),
        ),
      );
      yield* reactor.start();
      yield* Deferred.await(following);
      yield* Queue.take(detailReads);
      checks = [{ name: "lint", status: "failure", description: null, url: null, required: true }];
      yield* Queue.offer(events, undefined);
      yield* Queue.take(detailReads);
      yield* Queue.offer(events, undefined);
      yield* Queue.take(detailReads);
      yield* reactor.sweep;
      yield* worker.drain();
      const summaries = yield* notificationSummaries(threadId);
      assert.lengthOf(summaries, 1);
      assert.include(summaries[0]!, "failed");
      yield* setPrWatch(threadId, 15, false, "pr-watch-host-event-end");

      const sTid = ThreadId.make("runtime-pull-request-watch-start-read");
      const sPid = ProjectId.make("pr-watch-start-read-project");
      yield* seedProject({
        projectId: sPid,
        title: "Watch start read",
        workspaceRoot: "/workspace/watch-start-read",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* createThread({ threadId: sTid, projectId: sPid });
      let sChecks: PullRequestDetail["checks"] = [
        { name: "lint", status: "pending", description: null, url: null, required: true },
      ];
      const [sReads, sListings, domainEvents] = [
        yield* Queue.unbounded<void>(),
        yield* Queue.unbounded<void>(),
        yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 }),
      ];
      const host = Layer.mergeAll(
        makePullRequestServiceLayer({
          detail: (i) =>
            (i.projectId === sPid ? Queue.offer(sReads, undefined) : Effect.void).pipe(
              Effect.as({
                ...watchedPullRequestDetail({ projectId: sPid, number: 16 }),
                headSha: "bbbbbbbbbb",
                checks: sChecks,
              }),
            ),
          invalidate: () => Effect.void,
          changes: () => Stream.never,
        }),
        Layer.succeed(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          streamDomainEvents: Stream.fromPubSub(domainEvents),
        }),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          ...projections,
          getThreadsWithPullRequests: (id) =>
            projections
              .getThreadsWithPullRequests(id)
              .pipe(Effect.tap(() => Queue.offer(sListings, undefined))),
        }),
      );
      const sReactor = yield* PullRequestWatchReactor.make.pipe(Effect.provide(host));
      yield* sReactor.start();
      yield* Queue.take(sListings);
      const started = yield* setPrWatch(sTid, 16, true, "pr-watch-start-read-start", true);
      yield* PubSub.publishAll(
        domainEvents,
        started.storedEvents.map((s) => s.event),
      );
      yield* Queue.take(sReads);
      sChecks = [{ name: "lint", status: "success", description: null, url: null, required: true }];
      yield* sReactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* notificationSummaries(sTid), ["#16: checks passed"]);
      yield* setPrWatch(sTid, 16, false, "pr-watch-start-read-end");
      yield* worker.drain();
    }),
  );

  it.effect.each(["new watch", "merged", "still watching", "reopened"] as const)(
    "revalidates a queued pull-request wake before promotion: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`pr-wake-queued-${mode}`);
        let { key, watch } = yield* setupWatchedThread({
          threadId,
          number: 7,
          worktreePath: process.cwd(),
          skipSeedProject: true,
        });
        const snapshotSyncedAt =
          mode === "reopened"
            ? DateTime.formatIso(yield* DateTime.now)
            : "2026-10-02T12:00:00.000Z";
        if (mode === "reopened") {
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}-end-watch`),
            threadId,
            ...key,
            startedAt: watch.startedAt,
            watch: null,
          });
          yield* TestClock.adjust("1 millis");
          yield* setPrWatch(threadId, 7, true, `${threadId}-rewatch`);
          const rewatched = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]
            ?.watch;
          assert.isDefined(rewatched);
          watch = rewatched;
        }
        const deliverable = mode !== "merged";
        yield* sendMessage({ threadId, key: "active", text: "Active work" });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        const recordedWatch = { ...watch, headSha: "abc123", wakes: 1 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: recordedWatch,
          wake: {
            messageId: wakeMessageId,
            text: "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "#7: checks failed",
            },
          },
        });
        yield* sendMessage({
          threadId,
          key: "user",
          text: "User follow-up",
          mode: "queue_after_active",
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((r) => r.status === "starting")!;
        const wakeRun = before.runs.find((r) => r.userMessageId === wakeMessageId)!;
        const userRun = before.runs.find(
          (r) => r.userMessageId === MessageId.make(`${threadId}:message:user`),
        )!;
        if (mode === "new watch") {
          yield* setPrWatch(threadId, 7, false, `${threadId}-unwatch`);
          yield* TestClock.adjust("1 millis");
          yield* setPrWatch(threadId, 7, true, `${threadId}-rewatch`);
          const restarted = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]
            ?.watch;
          assert.isDefined(restarted);
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}-same-head`),
            threadId,
            ...key,
            startedAt: restarted.startedAt,
            watch: { ...restarted, headSha: recordedWatch.headSha },
          });
        } else if (mode === "merged" || mode === "reopened") {
          yield* orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`${threadId}-snapshot`),
            threadId,
            ...key,
            snapshot: {
              state: mode === "merged" ? "merged" : "closed",
              title: "Watched pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: snapshotSyncedAt,
            },
            stack: null,
          });
        }
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* writeRunStatus(threadId, activeRun, "completed");
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (s) => s.event.type === "run.updated" && s.event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.runs.find((r) => r.id === wakeRun.id)?.status,
          deliverable ? "starting" : "cancelled",
        );
        assert.equal(
          after.runs.find((r) => r.id === userRun.id)?.status,
          deliverable ? "queued" : "starting",
        );
        if (!deliverable) assert.isFalse(after.turnItems.some((i) => i.runId === wakeRun.id));
      }),
  );

  it.effect("persists rejected command receipts and admits restart continuations once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const bad = {
        type: "thread.archive" as const,
        commandId: CommandId.make("runtime-layer-rejected-command"),
        threadId: ThreadId.make("runtime-layer-missing-thread"),
      };
      assert.equal(
        (yield* orchestrator.dispatch(bad).pipe(Effect.flip))._tag,
        "OrchestratorProjectionError",
      );
      assert.equal(
        (yield* orchestrator.dispatch(bad).pipe(Effect.flip))._tag,
        "OrchestratorCommandPreviouslyRejectedError",
      );

      const threadId = ThreadId.make("runtime-layer-restart-continuation");
      yield* createThread({ threadId, worktreePath: "/tmp/runtime-layer-restart" });
      yield* sendMessage({ threadId, key: "user", text: "Original work" });
      const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* eventSink.commitCommand({
        commandId: CommandId.make("restart-cancel"),
        threadId,
        commandType: "provider-runtime.reconcile",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("restart-cancel-event"),
            type: "run.updated",
            threadId,
            runId: original.id,
            occurredAt: now,
            payload: { ...original, status: "cancelled", completedAt: now },
          },
          {
            id: EventId.make("restart-cut-wake-event"),
            type: "run.created",
            threadId,
            runId: RunId.make("restart-cut-wake"),
            occurredAt: now,
            payload: {
              ...original,
              id: RunId.make("restart-cut-wake"),
              ordinal: 2,
              status: "cancelled",
              startedAt: null,
              completedAt: now,
            },
          },
        ],
        effects: [],
      });
      const opts = {
        threadId,
        key: "automatic",
        text: "Continue where you left off.",
        createdBy: "agent" as const,
        creationSource: "server" as const,
        notification: {
          source: { kind: "system" as const },
          outcome: "updated" as const,
          summary: "CheCode restarted and resumed this turn",
          detail: "Continue where you left off.",
        },
        restartContinuationOfRunId: original.id,
      };
      yield* sendMessage(opts);
      yield* sendMessage(opts);
      const admitted = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(admitted.runs, 3);
      assert.equal(admitted.runs[2]?.restartContinuationOfRunId, original.id);
      const items = admitted.turnItems.filter((i) => i.runId === admitted.runs[2]?.id);
      assert.isFalse(items.some((i) => i.type === "user_message"));
      assert.deepInclude(
        items.flatMap((i) => (i.type === "notification" ? [[i.summary, i.detail]] : [])),
        ["CheCode restarted and resumed this turn", "Continue where you left off."],
      );
      yield* sendMessage({ ...opts, key: "stale-race" });
      const raced = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(raced.runs, 3);
      assert.isFalse(raced.messages.some((m) => m.id.endsWith(":stale-race")));
    }),
  );

  it.effect("rejects settling while running and settles after own-agent request completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const aId = ThreadId.make("runtime-layer-active-settle-thread");
      yield* createThread({ threadId: aId, worktreePath: "/tmp/runtime-layer-active-settle" });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-active-settle-initial"),
        threadId: aId,
      });
      yield* sendMessage({ threadId: aId, key: "message", text: "Keep this run active." });
      assert.instanceOf(
        yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("runtime-layer-active-settle-empty-claim"),
            threadId: aId,
            worktreePath: "/tmp/reassigned-after-message",
            expectedEmpty: true,
          })
          .pipe(Effect.flip),
        Orchestrator.OrchestratorDispatchError,
      );
      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-layer-active-settle"),
          threadId: aId,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(error.cause, `Thread ${aId} is still running. Stop it before settling.`);
      assert.isNull((yield* orchestrator.getThreadProjection(aId)).thread.settledAt);

      const sId = ThreadId.make("runtime-layer-settle-after-run-thread");
      yield* createThread({ threadId: sId, worktreePath: "/tmp/runtime-layer-settle-after-run" });
      yield* sendMessage({ threadId: sId, key: "message", text: "Fix it and then settle." });
      const run = (yield* orchestrator.getThreadProjection(sId)).runs[0]!;
      const settled = yield* orchestrator
        .streamStoredEventsFrom({ threadId: sId, afterSequence: 0, eventType: "thread.settled" })
        .pipe(Stream.runHead, Effect.forkChild);
      assert.deepEqual(
        yield* threadManagement.settleThread({
          threadId: sId,
          commandId: CommandId.make("runtime-layer-settle-after-run-settle"),
          byOwnAgent: true,
        }),
        { settlesWhenTurnEnds: true },
      );
      assert.isNull((yield* orchestrator.getThreadProjection(sId)).thread.settledOverride);
      yield* writeRunStatus(sId, run, "completed");
      yield* Fiber.join(settled);
      assert.equal(
        (yield* orchestrator.getThreadProjection(sId)).thread.settledOverride,
        "settled",
      );
    }),
  );

  it.effect.each([
    { followUp: "unsettle" as const, expected: "active" as const },
    { followUp: "notification" as const, expected: "settled" as const },
  ])("after its own agent asks to settle, $followUp -> $expected", ({ followUp, expected }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(`runtime-layer-settle-then-${followUp}-thread`);
      const projectId = ProjectId.make(`runtime-layer-settle-then-${followUp}-project`);
      yield* createThread({ threadId, projectId, worktreePath: `/tmp/${threadId}` });
      yield* sendMessage({ threadId, key: "message", text: "Settle then continue." });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`${threadId}:unsettle-before`),
        threadId,
        reason: "user",
      });
      yield* TestClock.adjust("1 second");
      const pendingSettle = yield* threadManagement
        .settleAfterRun({ projectId, threadId, runId: run.id })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const wakeMessageId = MessageId.make(`${threadId}:message:wake`);
      if (followUp === "unsettle")
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make(`${threadId}:unsettle`),
          threadId,
          reason: "user",
        });
      else
        yield* sendMessage({
          threadId,
          key: "wake",
          text: "Monitor updated",
          mode: "queue_after_active",
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
        });
      const beforeCompletion = yield* orchestrator.getThreadEventSequence(threadId);
      yield* writeRunStatus(threadId, run, "completed");
      if (followUp === "notification") {
        const wakeStarted = yield* orchestrator
          .streamStoredEventsFrom({
            threadId,
            afterSequence: beforeCompletion,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (s) =>
                s.event.type === "run.updated" &&
                s.event.payload.userMessageId === wakeMessageId &&
                s.event.payload.status !== "queued",
            ),
            Stream.runHead,
          );
        if (Option.isNone(wakeStarted) || wakeStarted.value.event.type !== "run.updated")
          return yield* Effect.die(new Error("Wake run did not start."));
        yield* writeRunStatus(threadId, wakeStarted.value.event.payload, "completed", "wake-done");
      }
      yield* Fiber.join(pendingSettle);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
        expected,
      );
    }),
  );

  it.effect.each([
    { work: "subagent" as const, settles: false },
    { work: "command" as const, settles: true },
  ])("settling a completed turn that left $work running settles: $settles", ({ work, settles }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`runtime-layer-settle-background-${work}`);
      yield* createThread({ threadId, worktreePath: `/tmp/${threadId}` });
      yield* sendMessage({ threadId, key: "message", text: "Start background work." });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const pt = before.providerThreads[0]!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          work === "subagent"
            ? {
                id: EventId.make(`${threadId}:subagent`),
                type: "turn-item.updated" as const,
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`${threadId}:subagent`),
                  type: "subagent" as const,
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerThreadId: pt.id,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "running" as const,
                  title: "Review",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  subagentId: NodeId.make(`${threadId}:subagent`),
                  origin: "provider_native" as const,
                  driver: pt.driver,
                  providerInstanceId: pt.providerInstanceId,
                  childThreadId: null,
                  prompt: "Review the change",
                  result: null,
                },
              }
            : {
                id: EventId.make(`${threadId}:roster`),
                type: "provider-thread.updated" as const,
                threadId,
                occurredAt: now,
                payload: {
                  ...pt,
                  updatedAt: now,
                  pendingBackgroundTasks: [
                    { taskId: "background-command", kind: "command" as const },
                  ],
                },
              },
          {
            id: EventId.make(`${threadId}:completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      const settle = orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`${threadId}:settle`),
        threadId,
      });
      if (settles) {
        yield* settle;
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
          "settled",
        );
        return;
      }
      assert.equal((yield* settle.pipe(Effect.flip))._tag, "OrchestratorDispatchError");
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride);
    }),
  );

  it.effect("settles past held automatic messages but preserves a held user queue", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-settle-automatic-queued");
      yield* createThread({ threadId, worktreePath: "/tmp/runtime-layer-settle-automatic" });
      yield* sendMessage({ threadId, key: "active" });
      const queueMsg = (key: string, sender: "notification" | "agent" | "scheduled" | "user") =>
        sendMessage({
          threadId,
          key,
          mode: "queue_after_active",
          createdBy: sender === "notification" || sender === "agent" ? "agent" : "user",
          creationSource:
            sender === "notification" ? "provider" : sender === "agent" ? "mcp" : "web",
          ...(sender === "notification"
            ? { notification: BG_NOTIFICATION }
            : sender === "scheduled"
              ? { scheduledTaskId: ScheduledTaskId.make("settle-automatic-schedule") }
              : {}),
        });
      const holdQueue = (commandId: string) =>
        reconcileRuns(threadId, commandId, (r, now) =>
          r.status === "queued"
            ? { ...r, queueHeld: true }
            : r.status === "starting"
              ? { ...r, status: "cancelled", completedAt: now }
              : r,
        );
      yield* queueMsg("notification", "notification");
      yield* queueMsg("agent", "agent");
      yield* queueMsg("scheduled", "scheduled");
      yield* holdQueue("settle-automatic-restart");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const oldest = before.runs.reduce((a, b) => (a.ordinal < b.ordinal ? a : b));
      const latest = before.runs.reduce((a, b) => (a.ordinal > b.ordinal ? a : b));
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-automatic-stale"),
            threadId,
            expectedLatestRunId: oldest.id,
          })
          .pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-automatic-settle"),
        threadId,
        expectedLatestRunId: latest.id,
      });
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(settled.thread.settledAt);
      assert.isTrue(settled.runs.every((r) => r.status === "cancelled"));
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("settle-automatic-unsettle"),
        threadId,
        reason: "user",
      });
      yield* sendMessage({ threadId, key: "active-2" });
      yield* queueMsg("user-queued", "user");
      yield* queueMsg("agent-queued-2", "agent");
      yield* holdQueue("settle-automatic-restart-2");
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-automatic-settle-2"),
            threadId,
          })
          .pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
      const blocked = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(blocked.thread.settledAt);
      assert.deepEqual(
        blocked.runs.filter((r) => r.status === "queued").map((r) => r.userMessageId),
        [
          MessageId.make(`${threadId}:message:user-queued`),
          MessageId.make(`${threadId}:message:agent-queued-2`),
        ],
      );
    }),
  );

  it.effect(
    "rejects archiving an idle parent until delegated child completes, and cancels preparing work on archive",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const threadId = ThreadId.make("archive-delegated-parent");
        const projectId = ProjectId.make("archive-delegated-project");
        yield* seedProject({
          projectId,
          title: "Delegated archive",
          workspaceRoot: "/workspace/archive-delegated",
          defaultModelSelection: null,
          createdAt: "2026-09-07T00:00:00.000Z",
        });
        yield* createThread({ threadId, projectId });
        yield* sendMessage({ threadId, key: "message", text: "Delegate the work." });
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("archive-delegated-request"),
          parentThreadId: threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Keep working after the parent finishes.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        yield* writeRunStatus(threadId, parentRun, "completed");
        const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
        assert.instanceOf(
          yield* orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make("archive-delegated-blocked"),
              threadId,
            })
            .pipe(Effect.flip),
          Orchestrator.OrchestratorDispatchError,
        );
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
        const childThreadId = task.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("archive-delegated-child-run-completed"),
              type: "run.updated",
              threadId: childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
            {
              id: EventId.make("archive-delegated-child-completed"),
              type: "subagent.updated",
              threadId,
              nodeId: task.id,
              occurredAt: now,
              payload: { ...task, status: "completed", result: "Done", completedAt: now },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-delegated-allowed"),
          threadId,
        });
        assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);

        const pTid = ThreadId.make("runtime-layer-archive-preparing-thread");
        yield* createThread({ threadId: pTid });
        yield* sendMessage({
          threadId: pTid,
          key: "message",
          text: "Prepare my workspace.",
          mode: "defer_start",
        });
        const before = yield* orchestrator.getThreadProjection(pTid);
        const pRun = before.runs[0]!;
        const prep = before.turnItems.find((i) => i.type === "command_execution")!;
        assert.deepEqual([pRun.status, prep.status], ["preparing", "running"]);
        const archive = {
          type: "thread.archive" as const,
          commandId: CommandId.make("archive-preparing-archive"),
          threadId: pTid,
        };
        assert.equal(
          (yield* orchestrator.dispatch(archive)).sequence,
          (yield* orchestrator.dispatch(archive)).sequence,
        );
        const assertCancelled = Effect.gen(function* () {
          const p = yield* orchestrator.getThreadProjection(pTid);
          assert.deepEqual(
            [
              p.runs.find((c) => c.id === pRun.id)?.status,
              p.attempts[0]?.status,
              p.nodes[0]?.status,
              p.turnItems.find((c) => c.id === prep.id)?.status,
              yield* orchestrator.resumeQueuedRuns,
            ],
            ["cancelled", "cancelled", "cancelled", "cancelled", 0],
          );
        });
        yield* assertCancelled;
        assert.isTrue((yield* maintenance.rebuild).valid);
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("archive-preparing-unarchive"),
          threadId: pTid,
        });
        for (const cb of [
          { type: "prepared-run.progress", phase: "setup" },
          { type: "prepared-run.release" },
          {
            type: "prepared-run.fail",
            failure: { class: "validation_error", message: "Late", code: null, retryable: false },
          },
        ] as const) {
          assert.equal(
            (yield* orchestrator
              .dispatch({
                ...cb,
                commandId: CommandId.make(`archive-preparing-late:${cb.type}`),
                threadId: pTid,
                runId: pRun.id,
              })
              .pipe(Effect.flip))._tag,
            "OrchestratorDispatchError",
          );
        }
        yield* assertCancelled;
        assert.isTrue((yield* maintenance.rebuild).valid);
      }),
  );

  it.effect.each([false, true])(
    "promotes only one queued run after each terminal run (notification: %s)",
    (automatic) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-serialized-queue-thread-${automatic}`);
        yield* createThread({ threadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId, key: "active" });
        yield* sendMessage({
          threadId,
          key: "first",
          mode: "queue_after_active",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor updated",
                  detail: "Build is green",
                },
              }
            : {}),
        });
        yield* sendMessage({ threadId, key: "second", mode: "queue_after_active" });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((r) => r.status === "starting")!;
        const [firstQueuedRun, secondQueuedRun] = before.runs
          .filter((r) => r.status === "queued")
          .toSorted((a, b) => a.ordinal - b.ordinal);
        assert.isFalse(
          before.turnItems.some(
            (i) => i.type === "user_message" && i.messageId === firstQueuedRun!.userMessageId,
          ),
        );
        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((s) =>
            s.event.type === "run.updated" && s.event.payload.status === "starting"
              ? Queue.offer(promotedRunIds, s.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* writeRunStatus(threadId, activeRun, "completed");
        assert.equal(yield* Queue.take(promotedRunIds), firstQueuedRun!.id);
        const afterFirst = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterFirst.runs.find((r) => r.id === secondQueuedRun!.id)?.status, "queued");
        assert.equal(
          afterFirst.turnItems.find(
            (i) =>
              i.runId === firstQueuedRun!.id &&
              (i.type === "user_message" || i.type === "notification"),
          )?.type,
          automatic ? "notification" : "user_message",
        );
        yield* writeRunStatus(
          threadId,
          afterFirst.runs.find((r) => r.id === firstQueuedRun!.id)!,
          "completed",
        );
        assert.equal(yield* Queue.take(promotedRunIds), secondQueuedRun!.id);
      }),
  );

  const queueTestThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* createThread({ threadId, worktreePath: process.cwd() });
      const send = (key: string, createdBy: "user" | "agent", start: boolean) =>
        sendMessage({
          threadId,
          key,
          createdBy,
          creationSource: createdBy === "user" ? "web" : "server",
          mode: start ? "start_immediately" : "queue_after_active",
        });
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find(
            (c) => c.userMessageId === MessageId.make(`${threadId}:message:${key}`),
          );
          assert.isDefined(run);
          return run;
        });
      const startedRunIds = yield* Queue.unbounded<RunId>();
      const runUpdates: Array<OrchestrationV2Run> = [];
      yield* eventSink
        .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
        .pipe(
          Stream.runForEach((s) => {
            if (s.event.type !== "run.updated") return Effect.void;
            runUpdates.push(s.event.payload);
            return s.event.payload.status === "starting"
              ? Queue.offer(startedRunIds, s.event.payload.id)
              : Effect.void;
          }),
          Effect.forkScoped,
        );
      yield* Effect.yieldNow;
      const releasedAfter = (key: string, completedKey: string) =>
        Effect.gen(function* () {
          const [run, completed] = [yield* runFor(key), yield* runFor(completedKey)];
          assert.isAbove(
            runUpdates.findIndex((u) => u.id === run.id && u.queueHeld === false),
            runUpdates.findIndex((u) => u.id === completed.id && u.status === "completed"),
          );
        });
      const end = (
        key: string,
        status: "completed" | "failed",
        revision = "",
        patch: Partial<OrchestrationV2Run> = {},
      ) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          if (status === "failed")
            yield* writeRunError({
              threadId,
              run,
              failureClass: "provider_error",
              code: "provider_failed",
              markFailed: false,
            });
          yield* writeRunStatus(threadId, run, status, `${status}${revision}`, patch);
        });
      const awaitHeld = (key: string) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          yield* eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
            Stream.filter(
              (s) =>
                s.event.type === "run.updated" &&
                s.event.payload.id === run.id &&
                s.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
        });
      return { send, runFor, end, startedRunIds, releasedAfter, awaitHeld };
    });

  it.effect(
    "releases held agent messages once a later run completes, not the user's, unless worktree setup is unresolved",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-failed-queue-agent-messages");
        const { send, runFor, end, startedRunIds, releasedAfter, awaitHeld } =
          yield* queueTestThread(threadId);
        yield* send("earlier", "agent", true);
        yield* end("earlier", "completed");
        yield* send("active", "agent", true);
        yield* send("issue", "agent", false);
        yield* send("user", "user", false);
        yield* end("active", "failed");
        yield* awaitHeld("issue");
        yield* end("earlier", "completed", ":bookkeeping");
        yield* send("tick", "agent", true);
        yield* end("tick", "completed");
        assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("issue")).id);
        yield* releasedAfter("issue", "tick");
        assert.isTrue((yield* runFor("user")).queueHeld);
        yield* send("after-stop", "agent", false);
        const issue = yield* runFor("issue");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:issue:interrupt-request`),
              type: "turn-item.updated",
              threadId,
              runId: issue.id,
              nodeId: issue.rootNodeId!,
              providerInstanceId: issue.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:issue:interrupt-request`),
                type: "run_interrupt_request",
                threadId,
                runId: issue.id,
                nodeId: issue.rootNodeId,
                providerThreadId: issue.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "Interrupt requested",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                message: "Stopped by user",
              },
            },
          ],
        });
        yield* end("issue", "completed");
        yield* send("probe", "agent", true);
        yield* end("probe", "completed");
        assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("after-stop")).id);
        yield* releasedAfter("after-stop", "probe");

        const wtId = ThreadId.make("runtime-layer-held-queue-worktree");
        const dispatcher = yield* queueTestThread(wtId);
        const witness = yield* queueTestThread(ThreadId.make("runtime-layer-held-queue-witness"));
        yield* dispatcher.send("setup", "agent", true);
        yield* dispatcher.send("issue", "agent", false);
        yield* dispatcher.end("setup", "failed", "", {
          workspacePreparation: { type: "worktree", baseRef: "main" },
          startedAt: null,
        });
        yield* dispatcher.awaitHeld("issue");
        yield* dispatcher.send("tick", "agent", true);
        yield* witness.send("active", "agent", true);
        yield* witness.send("queued", "agent", false);
        const { thread } = yield* orchestrator.getThreadProjection(wtId);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${wtId}:worktree-missing`),
              type: "thread.metadata-updated",
              threadId: wtId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, worktreePath: null },
            },
          ],
        });
        yield* dispatcher.end("tick", "completed");
        yield* witness.end("active", "completed");
        assert.equal(
          yield* Queue.take(witness.startedRunIds),
          (yield* witness.runFor("queued")).id,
        );
        assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
        assert.include(
          String(
            (yield* orchestrator
              .dispatch({
                type: "queue.resume",
                commandId: CommandId.make(`${wtId}:resume`),
                threadId: wtId,
              })
              .pipe(Effect.flip)).cause,
          ),
          "Retry worktree setup",
        );
      }),
  );

  it.effect(
    "keeps queued user selections, pauses only limited provider, and holds through switch until reset passes",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-queue-provider-limit");
        const queuedSelection = {
          instanceId: alternateInstanceId,
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        yield* createThread({ threadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId, key: "0" });
        yield* sendMessage({ threadId, key: "1", mode: "queue_after_active" });
        yield* sendMessage({
          threadId,
          key: "2",
          mode: "queue_after_active",
          modelSelection: queuedSelection,
        });
        const [active, limited, available] = (yield* orchestrator.getThreadProjection(threadId))
          .runs;
        const now = yield* DateTime.now;
        yield* writeRunError({
          threadId,
          run: active!,
          failureClass: "usage_limit",
          code: "usage_limit",
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:other-session`),
              type: "provider-session.attached",
              threadId,
              providerInstanceId: alternateInstanceId,
              occurredAt: now,
              payload: {
                id: ProviderSessionId.make(`${threadId}:other-session`),
                driver,
                providerInstanceId: alternateInstanceId,
                status: "error",
                cwd: process.cwd(),
                model: queuedSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: "Unrelated session error on the other provider",
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-other`),
          threadId,
          modelSelection: queuedSelection,
        });
        yield* orchestrator.resumeQueuedRuns;
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.find((r) => r.id === limited!.id)
            ?.status,
          "queued",
        );
        assert.equal(
          (yield* orchestrator
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make(`${threadId}:blocked`),
              threadId,
            })
            .pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${threadId}:cancel-limited`),
          threadId,
          runId: limited!.id,
        });
        yield* writeRunStatus(threadId, available!, "queued", "hold-available", {
          queueHeld: true,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume-available`),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        const started = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.id === available!.id,
        );
        assert.equal(started?.status, "starting");
        assert.deepEqual(started?.modelSelection, queuedSelection);

        const sId = ThreadId.make("runtime-layer-queue-limit-switch-reset");
        const switchedSel = { instanceId: alternateInstanceId, model: "gpt-5.5" };
        yield* createThread({ threadId: sId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId: sId, key: "limited" });
        yield* sendMessage({ threadId: sId, key: "queued", mode: "queue_after_active" });
        const [lim, q] = (yield* orchestrator.getThreadProjection(sId)).runs;
        yield* writeRunError({
          threadId: sId,
          run: lim!,
          failureClass: "usage_limit",
          code: "usage_limit",
          resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
        });
        yield* sendMessage({ threadId: sId, key: "switch", modelSelection: switchedSel });
        const sw = (yield* orchestrator.getThreadProjection(sId)).runs.find(
          (r) => r.userMessageId === MessageId.make(`${sId}:message:switch`),
        )!;
        assert.equal(sw.status, "starting");
        yield* writeRunStatus(sId, sw, "completed", "switch-completed");
        yield* orchestrator.resumeQueuedRuns;
        assert.equal(
          (yield* orchestrator.getThreadProjection(sId)).runs.find((r) => r.id === q!.id)?.status,
          "queued",
        );
        yield* TestClock.adjust("61 minutes");
        yield* orchestrator.resumeQueuedRuns;
        const resumed = (yield* orchestrator.getThreadProjection(sId)).runs.find(
          (r) => r.id === q!.id,
        );
        assert.equal(resumed?.status, "starting");
        assert.deepEqual(resumed?.modelSelection, modelSelection);
      }),
  );

  it.effect.each(["server", "provider"] as const)(
    "delivers a queued monitor update from %s on the expected conversation",
    (creationSource) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(
          `runtime-layer-queue-current-conversation-${creationSource}`,
        );
        yield* createThread({ threadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId, key: "start", createdBy: "agent", creationSource });
        yield* sendMessage({
          threadId,
          key: "queued",
          mode: "queue_after_active",
          createdBy: "agent",
          creationSource,
          modelSelection: null,
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "PR update" },
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const [active, queued] = before.runs;
        const now = yield* DateTime.now;
        const current = {
          ...before.providerThreads[0]!,
          id: ProviderThreadId.make(`${threadId}:current`),
          updatedAt: now,
        };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-current`),
          threadId,
          modelSelection,
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:completed`),
              type: "run.updated",
              threadId,
              runId: active!.id,
              occurredAt: now,
              payload: { ...active!, status: "completed", completedAt: now },
            },
            {
              id: EventId.make(`${threadId}:conversation`),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: current,
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        const expectedThreadId =
          creationSource === "provider" ? queued!.providerThreadId : current.id;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((r) => r.id === queued!.id)!;
        assert.deepEqual(
          [delivered.status, delivered.providerThreadId, after.thread.activeProviderThreadId],
          ["starting", expectedThreadId, expectedThreadId],
        );
      }),
  );

  it.effect(
    "handles unpinned scheduled queue, continuation ordering, send-after-run-end, and edited queued run model",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const sTid = ThreadId.make("runtime-layer-queued-selection-scheduled-delivery");
        const sel = { instanceId: alternateInstanceId, model: "gpt-5.5" };
        yield* createThread({ threadId: sTid, worktreePath: process.cwd() });
        yield* sendMessage({ threadId: sTid, key: "active", text: "Busy" });
        const activeS = (yield* orchestrator.getThreadProjection(sTid)).runs[0]!;
        const qMsg = MessageId.make(`${sTid}:message:queued`);
        yield* sendMessage({
          threadId: sTid,
          key: "queued",
          mode: "queue_after_active",
          modelSelection: null,
          scheduledTaskId: ScheduledTaskId.make(`${sTid}:task`),
        });
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${sTid}:stop`),
          threadId: sTid,
          runId: activeS.id,
          holdQueue: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${sTid}:select-newer`),
          threadId: sTid,
          modelSelection: sel,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${sTid}:resume`),
          threadId: sTid,
        });
        yield* orchestrator.resumeQueuedRuns;
        const afterS = yield* orchestrator.getThreadProjection(sTid);
        const delS = afterS.runs.find((r) => r.userMessageId === qMsg)!;
        assert.equal(delS.status, "starting");
        assert.deepEqual(delS.modelSelection, sel);
        assert.equal(
          afterS.attempts.find((a) => a.id === delS.activeAttemptId)?.providerInstanceId,
          sel.instanceId,
        );
        assert.deepEqual(afterS.thread.modelSelection, sel);

        const cTid = ThreadId.make("runtime-layer-continuation-before-queue");
        const msgId = (k: string) => MessageId.make(`${cTid}:message:${k}`);
        const runFor = (k: string) =>
          Effect.map(orchestrator.getThreadProjection(cTid), ({ runs }) =>
            runs.find((c) => c.userMessageId === msgId(k))!,
          );
        yield* createThread({ threadId: cTid, worktreePath: process.cwd() });
        yield* sendMessage({ threadId: cTid, key: "active" });
        yield* sendMessage({ threadId: cTid, key: "first-queued", mode: "queue_after_active" });
        yield* sendMessage({ threadId: cTid, key: "second-queued", mode: "queue_after_active" });
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${cTid}:interrupt`),
          threadId: cTid,
          runId: (yield* runFor("active")).id,
          holdQueue: true,
        });
        yield* sendMessage({ threadId: cTid, key: "continue" });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${cTid}:resume`),
          threadId: cTid,
        });
        const started = yield* Queue.unbounded<RunId>();
        const afterSeq = yield* orchestrator.getThreadEventSequence(cTid);
        yield* eventSink.stream({ threadId: cTid, afterSequence: afterSeq }).pipe(
          Stream.runForEach((s) =>
            s.event.type === "run.updated" && s.event.payload.status === "starting"
              ? Queue.offer(started, s.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* writeRunStatus(cTid, yield* runFor("continue"), "completed");
        assert.equal(yield* Queue.take(started), (yield* runFor("first-queued")).id);
        yield* writeRunStatus(cTid, yield* runFor("first-queued"), "completed");
        assert.equal(yield* Queue.take(started), (yield* runFor("second-queued")).id);
        const keys = ["active", "continue", "first-queued", "second-queued"];
        const ordinals = (yield* Effect.forEach(keys, runFor)).map((r) => r.ordinal);
        assert.deepEqual(
          ordinals,
          ordinals.toSorted((a, b) => a - b),
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(cTid)).turnItems
            .filter((i) => i.type === "user_message")
            .map((i) => i.messageId),
          keys.map(msgId),
        );

        const rTid = ThreadId.make("runtime-layer-send-after-run-end-false");
        const rFor = (k: string) =>
          Effect.map(orchestrator.getThreadProjection(rTid), ({ runs }) =>
            runs.find((c) => c.userMessageId === MessageId.make(`${rTid}:message:${k}`))!,
          );
        yield* createThread({ threadId: rTid, worktreePath: process.cwd() });
        yield* sendMessage({
          threadId: rTid,
          key: "active",
          createdBy: "agent",
          creationSource: "server",
        });
        yield* sendMessage({
          threadId: rTid,
          key: "queued",
          createdBy: "agent",
          creationSource: "server",
          mode: "queue_after_active",
        });
        const activeR = yield* rFor("active");
        const [handlerHeld, releaseHandler, releaseAttempted] = [
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
        ];
        let [lockCalls, armed] = [0, false];
        const { withLock } = executor;
        const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(((key, effect) => {
          if (key !== rTid || !armed) return withLock(key, effect);
          return ++lockCalls === 1
            ? Deferred.succeed(handlerHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHandler)),
                Effect.andThen(withLock(key, effect)),
              )
            : lockCalls === 3
              ? withLock(key, effect).pipe(
                  Effect.ensuring(Deferred.succeed(releaseAttempted, undefined)),
                )
              : withLock(key, effect);
        }) as typeof executor.withLock);
        yield* Effect.gen(function* () {
          armed = true;
          yield* writeRunStatus(rTid, activeR, "completed");
          yield* Deferred.await(handlerHeld);
          yield* sendMessage({
            threadId: rTid,
            key: "newer",
            createdBy: "agent",
            creationSource: "server",
          });
          assert.equal((yield* rFor("newer")).status, "queued");
          yield* Deferred.succeed(releaseHandler, undefined);
          yield* Deferred.await(releaseAttempted);
          assert.notEqual((yield* rFor("queued")).status, "queued");
        }).pipe(Effect.ensuring(Effect.sync(() => lockSpy.mockRestore())));

        const eTid = ThreadId.make("queued-edit-model");
        const claudeSel = { instanceId: claudeInstanceId, model: "claude-test" };
        yield* createThread({
          threadId: eTid,
          modelSelection: claudeSel,
          worktreePath: process.cwd(),
        });
        yield* sendMessage({ threadId: eTid, key: "active", modelSelection: claudeSel });
        yield* sendMessage({ threadId: eTid, key: "edited", mode: "queue_after_active" });
        yield* sendMessage({ threadId: eTid, key: "next", mode: "queue_after_active" });
        const [eAct, eQ, eNext] = (yield* orchestrator.getThreadProjection(eTid)).runs;
        const editedSel = {
          instanceId: alternateInstanceId,
          model: "changed-model",
          options: [
            { id: "reasoningEffort", value: "medium" },
            { id: "fastMode", value: true },
          ],
        };
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${eTid}:edit`),
          threadId: eTid,
          runId: eQ!.id,
          text: "Edited",
          modelSelection: editedSel,
        });
        yield* writeRunStatus(eTid, eAct!, "completed");
        yield* orchestrator.resumeQueuedRuns;
        const afterE = yield* orchestrator.getThreadProjection(eTid);
        const startedE = afterE.runs.find((r) => r.id === eQ!.id)!;
        const instOf = (ptId: string | null | undefined) =>
          afterE.providerThreads.find((r) => r.id === ptId)?.providerInstanceId;
        assert.equal(startedE.status, "starting");
        assert.deepEqual(startedE.modelSelection, editedSel);
        assert.deepEqual(
          [
            instOf(startedE.providerThreadId),
            afterE.attempts.find((a) => a.id === startedE.activeAttemptId)?.providerInstanceId,
            instOf(afterE.runs.find((r) => r.id === eNext!.id)?.providerThreadId),
          ],
          [alternateInstanceId, alternateInstanceId, modelSelection.instanceId],
        );
      }),
  );

  it.effect.each([false, true, "retry"] as const)(
    "restarts a continuation that failed before its prompt, unless stopped (%s)",
    (stopped) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`runtime-layer-continuation-start-retry-${stopped}`);
        const runFor = (k: string) =>
          Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
            runs.find((c) => c.userMessageId === MessageId.make(`${threadId}:message:${k}`)),
          );
        yield* createThread({ threadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId, key: "cut", text: "Work that the restart cut" });
        const cut = (yield* runFor("cut"))!;
        yield* writeRunStatus(threadId, cut, "cancelled", "cut-cancelled");
        yield* eventSink.writeWithEffects({
          events: [],
          effects: [
            {
              id: `effect:restart-continuation:${cut.id}`,
              commandId: CommandId.make(`${threadId}:crash-recovery`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: cut.id,
                processLossCount: 2,
              },
            },
          ],
        });
        const continueRun = (key: string, restartContinuationOfRunId: RunId) =>
          sendMessage({
            threadId,
            key,
            text: "Continue where you left off.",
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId,
          });
        yield* continueRun("continuation", cut.id);
        yield* sendMessage({ threadId, key: "queued", mode: "queue_after_active" });
        const continuation = (yield* runFor("continuation"))!;
        const queued = (yield* runFor("queued"))!;
        const pt = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
          (c) => c.id === continuation.providerThreadId,
        )!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:provider-thread`),
              type: "provider-thread.updated",
              threadId,
              driver: pt.driver,
              providerInstanceId: pt.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...pt, providerSessionId: ProviderSessionId.make(`${threadId}:session`) },
            },
          ],
        });
        const loadEnded = yield* Deferred.make<RunId | undefined>();
        let loadRunId = continuation.id;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sessionSpy = vi.spyOn(sessions, "get").mockReturnValue(
          Effect.succeedSome({
            retryRestartLoad: ({ runId, retryRunId }) =>
              Effect.sync(() => {
                if (loadRunId === runId) loadRunId = retryRunId;
              }),
            endRestartLoad: ({ runId }) =>
              Effect.asVoid(Deferred.succeed(loadEnded, runId === loadRunId ? runId : undefined)),
          } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
        const held = yield* eventSink
          .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
          .pipe(
            Stream.filter(
              (s) =>
                s.event.type === "run.updated" &&
                s.event.payload.id === queued.id &&
                s.event.payload.queueHeld === true,
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        yield* writeRunError({
          threadId,
          run: continuation,
          failureClass: "provider_error",
          message: "Claude timed out while registering its MCP tools.",
        });
        yield* Fiber.join(held);
        const retriesOf = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.filter((r) => r.restartContinuationOfRunId === continuation.id),
        );
        yield* worker.drain();
        assert.deepEqual(yield* retriesOf, []);
        assert.deepEqual(
          Option.getOrUndefined(
            yield* (yield* EffectOutbox.EffectOutboxV2).get(
              `effect:restart-continuation:${continuation.id}`,
            ),
          )?.request,
          { type: "provider-runtime.continue", sourceRunId: continuation.id, processLossCount: 2 },
        );
        assert.isFalse(yield* Deferred.isDone(loadEnded));
        if (stopped === "retry") yield* continueRun("retry", continuation.id);
        if (stopped) {
          const [retry = continuation] = yield* retriesOf;
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${threadId}:stop`),
            threadId,
          });
          assert.equal(yield* Deferred.await(loadEnded), retry.id);
        }
        sessionSpy.mockRestore();
        yield* TestClock.adjust("61 seconds");
        yield* worker.drain();
        assert.lengthOf(yield* retriesOf, stopped === true ? 0 : 1);
      }),
  );

  it.effect.each([
    { trigger: "startup", started: true },
    { trigger: "shutdown", started: false },
  ] as const)(
    "preserves and holds queued messages across $trigger with started=$started until explicitly resumed",
    ({ trigger, started }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const threadId = ThreadId.make(`queue-hold-${trigger}-${started}`);
        yield* createThread({ threadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId, key: "0", text: "Active" });
        yield* sendMessage({
          threadId,
          key: "1",
          text: "First queued",
          mode: "queue_after_active",
        });
        yield* sendMessage({
          threadId,
          key: "2",
          text: "Second queued",
          mode: "queue_after_active",
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const source = before.runs[0]!;
        if (started) yield* writeAcceptedTurn(threadId, source);
        const queued = before.runs.filter((r) => r.status === "queued");
        yield* recovery.reconcile(trigger);
        yield* recovery.reconcile("startup");
        assert.isTrue((yield* maintenance.rebuild).valid);
        assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
        const held = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          held.runs.map((r) => r.status),
          [started ? "cancelled" : "queued", "queued", "queued"],
        );
        for (const run of queued)
          assert.deepInclude(
            held.runs.find((r) => r.id === run.id),
            { queueHeld: true, queueHoldReason: "restart" },
          );
        const first = queued[0]!;
        const second = started ? queued[1]! : source;
        if (started) {
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make(`${threadId}:edit`),
            threadId,
            runId: second.id,
            text: "Edited second message",
          });
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make(`${threadId}:reorder`),
            threadId,
            runId: second.id,
            beforeRunId: first.id,
          });
        }
        const resume = {
          type: "queue.resume" as const,
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        };
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          [
            resumed.runs.find((r) => r.id === second.id)?.status,
            resumed.runs.find((r) => r.id === first.id)?.status,
            resumed.runs.some((r) => r.status === "queued" && r.queueHeld),
            resumed.messages.find((r) => r.id === second.userMessageId)?.text,
            resumed.runs.length,
          ],
          ["starting", "queued", false, started ? "Edited second message" : "Active", 3],
        );
      }),
  );

  it.effect(
    "resends a cut delegated task prompt and starts a queued provider wake behind a failing run",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const parentThreadId = ThreadId.make("delegate-resend-startup");
        yield* createThread({ threadId: parentThreadId, worktreePath: process.cwd() });
        yield* sendMessage({ threadId: parentThreadId, key: "message", text: "Delegate a review" });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the diff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const threadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
          .childThreadId!;
        const before = yield* orchestrator.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const attempt = before.attempts.find((r) => r.id === run.activeAttemptId)!;
        const rootNode = before.nodes.find((r) => r.id === run.rootNodeId)!;
        const startedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:running:run`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: startedAt,
              payload: { ...run, status: "running", startedAt },
            },
            {
              id: EventId.make(`${threadId}:running:attempt`),
              type: "run-attempt.updated",
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...attempt, status: "running", startedAt },
            },
            {
              id: EventId.make(`${threadId}:running:node`),
              type: "node.updated",
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...rootNode, status: "running", startedAt },
            },
          ],
        });
        const expectResent = Effect.gen(function* () {
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).runs.map((r) => [
              r.id,
              r.status,
              r.startedAt,
            ]),
            [[run.id, "starting", null]],
          );
          assert.deepEqual(
            (yield* outbox.listByCommandId(CommandId.make(`command:restart-resend:${run.id}`)))
              .filter((e) => e.status === "pending")
              .map((e) => e.request),
            [{ type: "provider-turn.start", runId: run.id }],
          );
        });
        yield* recovery.reconcile("startup");
        yield* expectResent;
        yield* TestClock.adjust("1 second");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        yield* expectResent;
        assert.deepInclude((yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0], {
          status: "running",
          result: null,
        });

        const wTid = ThreadId.make("queue-hold-provider-wake-after-failure");
        yield* createThread({ threadId: wTid, worktreePath: process.cwd() });
        yield* sendMessage({ threadId: wTid, key: "active" });
        yield* sendMessage({ threadId: wTid, key: "queued", mode: "queue_after_active" });
        yield* sendMessage({
          threadId: wTid,
          key: "wake",
          mode: "queue_after_active",
          createdBy: "agent",
          creationSource: "provider",
          notification: BG_NOTIFICATION,
        });
        const { runs } = yield* orchestrator.getThreadProjection(wTid);
        const rFor = (k: string) =>
          runs.find((r) => r.userMessageId === MessageId.make(`${wTid}:message:${k}`))!;
        const [active, wake, queued] = [rFor("active"), rFor("wake"), rFor("queued")];
        const afterSeq = yield* orchestrator.getThreadEventSequence(wTid);
        const firstOf = (runId: RunId) =>
          eventSink.stream({ threadId: wTid, afterSequence: afterSeq }).pipe(
            Stream.filter((s) => s.event.type === "run.updated" && s.event.payload.id === runId),
            Stream.runHead,
            Effect.forkScoped,
          );
        const [wakeUpd, queuedUpd] = [yield* firstOf(wake.id), yield* firstOf(queued.id)];
        yield* writeRunError({
          threadId: wTid,
          run: active,
          failureClass: "provider_error",
          message: "HTTP 502",
        });
        const qEv = Option.getOrUndefined(yield* Fiber.join(queuedUpd))?.event;
        const wEv = Option.getOrUndefined(yield* Fiber.join(wakeUpd))?.event;
        assert.deepInclude(qEv?.type === "run.updated" ? qEv.payload : undefined, {
          status: "queued",
          queueHeld: true,
        });
        assert.equal(wEv?.type === "run.updated" ? wEv.payload.status : undefined, "starting");
        yield* writeRunStatus(wTid, wake, "completed");
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${wTid}:resume`),
          threadId: wTid,
        });
        assert.equal(
          (yield* orchestrator.getThreadProjection(wTid)).runs.find((r) => r.id === queued.id)
            ?.status,
          "starting",
        );
      }),
  );
});

const layerWorkflowAgentThreadsDependencies = Layer.mergeAll(
  support.layerConfig,
  support.layerThreadLaunch,
  support.layerThreadIssue,
  support.layerPeerLinks,
  support.layerPeerMcp,
  support.layerProviderRegistry,
  Layer.effect(
    ServerEnvironment.ServerEnvironment,
    Effect.map(ServerEnvironment.ServerEnvironment, (real) => ({
      ...real,
      getEnvironmentId: Effect.succeed(EnvironmentId.make("workflow-agents")),
    })),
  ).pipe(Layer.provide(support.layerEnvironment)),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(support.layerSettings), Layer.orDie);
const layerWorkflowAgentThreads = WorkflowAgentThreads.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerWorkflowAgentThreadsDependencies,
      Layer.succeed(WorkflowForge, unavailableForge),
    ),
  ),
);

it.layer(layerSharedApplicationDataPlaneTest)("workflow agent replies", (it) => {
  it.effect(
    "collects a step's reply without reading the rest of its thread and starts without waiting on issue tracker",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const sql = yield* SqlClient.SqlClient;
        const [projectId, threadId] = [
          ProjectId.make("workflow-reply"),
          ThreadId.make("workflow-reply"),
        ];
        yield* projects.create({
          commandId: CommandId.make(`${threadId}:project`),
          projectId,
          title: "Workflow reply",
          workspaceRoot: "/tmp/workflow-reply",
        });
        yield* createThread({ threadId, projectId });
        const now = yield* DateTime.now;
        const ptId = ProviderThreadId.make(`${threadId}:provider-thread`);
        const [earlier, step] = [RunId.make(`${threadId}:run:1`), RunId.make(`${threadId}:run:2`)];
        const [attemptId, nodeId, messageId] = [
          RunAttemptId.make(`${step}:attempt`),
          NodeId.make(`${step}:node`),
          MessageId.make(`${step}:reply`),
        ];
        yield* writeStoredRun({
          threadId,
          runId: step,
          messageId,
          userMessageId: MessageId.make(`${step}:prompt`),
          ordinal: 2,
          status: "completed",
          eventType: "run.updated",
          at: now,
          providerThreadId: ptId,
          nodeId,
          activeAttemptId: attemptId,
          role: "assistant",
          text: "This step's reply.",
          extraEvents: [
            {
              id: EventId.make(`${step}:item`),
              type: "turn-item.updated",
              threadId,
              runId: step,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${step}:item`),
                threadId,
                runId: step,
                nodeId,
                providerThreadId: ptId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 200,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId,
                text: "This step's reply.",
                streaming: false,
              },
            },
            {
              id: EventId.make(`${step}:provider-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: step,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${step}:provider-turn`),
                providerThreadId: ptId,
                nodeId,
                runAttemptId: attemptId,
                nativeTurnRef: null,
                ordinal: 2,
                status: "completed",
                startedAt: now,
                completedAt: now,
                model: "gpt-5.4-mini",
              },
            },
          ],
        });
        const at = DateTime.formatIso(now);
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES ('obsolete-reply', ${threadId}, ${earlier}, NULL, 'assistant', 0, ${at}, ${at}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, type, status, ordinal, updated_at, payload_json) VALUES ('obsolete-item', ${threadId}, ${earlier}, NULL, NULL, NULL, 'assistant_message', 'completed', 101, ${at}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json) VALUES ('obsolete-turn', ${threadId}, ${ptId}, 'obsolete-node', ${`${earlier}:attempt`}, 3, 'completed', '{"obsolete":true}')`;
        assert.deepEqual(
          yield* WorkflowAgents.pipe(
            Effect.flatMap((a) => a.result({ threadId, turnId: step })),
            Effect.provide(layerWorkflowAgentThreads),
          ),
          {
            ending: "completed",
            detail: "",
            reply:
              "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nThis step's reply.",
          },
        );

        const [iPid, iTid] = [ProjectId.make("workflow-issue"), ThreadId.make("workflow-issue")];
        yield* projects.create({
          commandId: CommandId.make(`${iTid}:project`),
          projectId: iPid,
          title: "Workflow issue",
          workspaceRoot: "/tmp/workflow-issue",
        });
        yield* createThread({ threadId: iTid, projectId: iPid });
        const [reading, gaveUp] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const hungTracker = Layer.succeed(WorkflowForge, {
          ...unavailableForge,
          issues: {
            ...unavailableForge.issues,
            read: () =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(gaveUp, undefined)),
              ),
          },
        });
        yield* Effect.gen(function* () {
          const turn = yield* (yield* WorkflowAgents).start({
            key: "run/fix/0",
            origin: { runId: "run", workflow: "triage", step: "fix" },
            title: "triage: fix",
            prompt: "Fix it.",
            outputSchema: undefined,
            model: undefined,
            project: undefined,
            environment: undefined,
            thread: iTid,
            issue: { project: iPid, url: "https://github.com/acme/app/issues/7" },
          });
          assert.equal(turn.threadId, iTid);
          yield* Deferred.await(reading);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(gaveUp);
        }).pipe(
          Effect.provide(
            WorkflowAgentThreads.layer.pipe(
              Layer.provide(Layer.mergeAll(layerWorkflowAgentThreadsDependencies, hungTracker)),
            ),
          ),
        );
      }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)(
  "pending provider interruption, output, visited, PR links, and data plane",
  (it) => {
    it.effect(
      "interrupts a pending start without provider work and keeps a rewindable baseline",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadManagement = yield* ThreadManagementService.ThreadManagementService;
          const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const [projectId, threadId] = [
            ProjectId.make("runtime-layer-pending-interrupt-project"),
            ThreadId.make("runtime-layer-pending-interrupt-thread"),
          ];
          yield* projects.create({
            commandId: CommandId.make(`${projectId}:create`),
            projectId,
            title: "Pending interrupt project",
            workspaceRoot: "/tmp/runtime-layer-pending-interrupt-project",
          });
          yield* createThread({ threadId, projectId });
          yield* sendMessage({ threadId, key: "message", text: "Do not reach the provider." });
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          assert.equal(run.status, "starting");
          assert.equal(
            (yield* threadManagement.interruptThread({
              projectId,
              commandId: CommandId.make(`${threadId}:interrupt`),
              threadId,
              runId: run.id,
              reason: "Cancelled before provider start",
            })).type,
            "interrupt_requested",
          );
          const interrupted = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(interrupted.runs[0]?.status, "interrupted");
          assert.deepEqual(
            interrupted.turnItems.filter((i) => i.runId === run.id).map((i) => i.type),
            ["user_message", "run_interrupt_request", "run_interrupt_result"],
          );
          yield* effectWorker.drain();
          const afterDrain = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(afterDrain.providerTurns, []);
          const baseline = afterDrain.checkpoints.find(
            (c) => c.ordinalWithinScope === 0 && c.appRunOrdinal === null,
          );
          assert.isDefined(baseline);
          const rollbackThread = vi.fn(() => Effect.die(new Error("no provider conversation")));
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sessionSpy = vi.spyOn(sessions, "open").mockReturnValue(
            Effect.succeed({
              rollbackThread,
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make(`${threadId}:rewind`),
            threadId,
            checkpointId: baseline.id,
            scopeId: baseline.scopeId,
            restoreFiles: false,
          });
          yield* effectWorker.drain();
          const rewound = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(rewound.thread.rollbackFailure);
          assert.equal(rewound.runs[0]?.status, "rolled_back");
          assert.equal(rollbackThread.mock.calls.length, 0);
        }),
    );

    it.effect("takes owed output after stop and marks unread before idle compaction", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const [oPid, oTid] = [
          ProjectId.make("runtime-layer-owed-output-project"),
          ThreadId.make("runtime-layer-owed-output-thread"),
        ];
        yield* projects.create({
          commandId: CommandId.make(`${oPid}:create`),
          projectId: oPid,
          title: "Owed output project",
          workspaceRoot: "/tmp/runtime-layer-owed-output-project",
        });
        yield* createThread({ threadId: oTid, projectId: oPid });
        const send = (
          key: string,
          outputSchema?: { readonly type: "object" },
          freshContext?: boolean,
        ) =>
          sendMessage({
            threadId: oTid,
            key,
            ...(outputSchema === undefined ? {} : { outputSchema }),
            ...(freshContext === undefined ? {} : { freshContext }),
          });
        const runOf = (key: string) =>
          Effect.map(orchestrator.getThreadProjection(oTid), ({ runs }) =>
            runs.find((r) => r.userMessageId === MessageId.make(`${oTid}:message:${key}`))!,
          );
        const complete = (key: string) =>
          Effect.flatMap(runOf(key), (r) => writeRunStatus(oTid, r, "completed"));
        const submit = (key: string) =>
          threadManagement.submitRunOutput({
            threadId: oTid,
            commandId: CommandId.make(`${oTid}:submit:${key}`),
            json: '{"head":"abc"}',
          });
        const refused = Effect.fnUntraced(function* (key: string) {
          assert.include((yield* submit(key).pipe(Effect.flip)).message, "not asked for a result");
        });
        yield* send("asked", { type: "object" });
        const asked = yield* runOf("asked");
        yield* complete("asked");
        yield* send("woken");
        assert.equal((yield* submit("asked")).runId, asked.id);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(oTid)).runs.find((r) => r.id === asked.id)
            ?.output?.value,
          { head: "abc" },
        );
        yield* complete("woken");
        yield* send("next", { type: "object" });
        assert.equal((yield* submit("asked")).runId, asked.id);
        assert.isUndefined((yield* runOf("next")).output);
        yield* complete("next");
        yield* send("correction", { type: "object" });
        yield* submit("correction");
        yield* complete("correction");
        yield* send("plain");
        yield* refused("plain");
        yield* complete("plain");
        yield* send("before-fresh", { type: "object" });
        yield* complete("before-fresh");
        yield* send("fresh", undefined, true);
        yield* refused("fresh");

        const vTid = ThreadId.make("runtime-layer-mark-unread-compacted");
        const turnDone = DateTime.makeUnsafe("2026-07-24T10:00:00.000Z");
        yield* createThread({ threadId: vTid });
        yield* writeStoredRun({
          threadId: vTid,
          runId: RunId.make(`${vTid}:run-0`),
          messageId: MessageId.make(`${vTid}:message-0`),
          ordinal: 1,
          status: "completed",
          at: turnDone,
          text: "Continue",
        });
        yield* writeStoredRun({
          threadId: vTid,
          runId: RunId.make(`${vTid}:run-1`),
          messageId: MessageId.make(`${vTid}:message-1`),
          ordinal: 2,
          status: "completed",
          at: DateTime.makeUnsafe("2026-07-24T11:00:00.000Z"),
          text: "/compact",
          idleCompaction: "beforeCacheExpires",
        });
        yield* orchestrator.dispatch({
          type: "thread.mark-unread",
          commandId: CommandId.make(`${vTid}:mark-unread`),
          threadId: vTid,
        });
        const expUnread = DateTime.subtract(turnDone, { milliseconds: 1 });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(vTid)).thread.lastVisitedAt,
          expUnread,
        );
        const vShell = yield* orchestrator.getThreadShell(vTid);
        assert.deepEqual(
          [vShell!.latestRunCompletedAt, vShell!.lastVisitedAt],
          [turnDone, expUnread],
        );
      }),
    );
  },
);

it.layer(Layer.fresh(layerSharedApplicationDataPlaneTest))(
  "shared application data plane",
  (it) => {
    it.effect("orders retained project transactions and V2 thread transactions in one source", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const [pId, tId] = [
          ProjectId.make("runtime-layer-shared-project"),
          ThreadId.make("runtime-layer-shared-thread"),
        ];
        const pInput = {
          commandId: CommandId.make("runtime-layer-shared-project-create"),
          projectId: pId,
          title: "Shared application source",
          workspaceRoot: "/tmp/runtime-layer-shared-project",
        };
        assert.deepEqual(yield* projects.create(pInput), yield* projects.create(pInput));
        const delivered = yield* Queue.unbounded<ApplicationStoredEvent>();
        yield* applicationEvents.streamApplicationEvents().pipe(
          Stream.take(2),
          Stream.runForEach((e) => Queue.offer(delivered, e)),
          Effect.forkScoped,
        );
        const projectEvent = yield* Queue.take(delivered);
        assert.isTrue("aggregateKind" in projectEvent && projectEvent.aggregateId === pId);
        const threadResult = yield* createThread({ threadId: tId, projectId: pId });
        const threadEvent = yield* Queue.take(delivered);
        assert.equal(threadEvent.sequence, threadResult.sequence);
        assert.isAbove(threadEvent.sequence, projectEvent.sequence);
        assert.isTrue("event" in threadEvent);
        assert.deepEqual(
          yield* sql<{
            readonly aggregate_kind: string;
            readonly aggregate_id: string;
          }>`SELECT aggregate_kind, aggregate_id FROM orchestration_command_receipts ORDER BY result_sequence ASC`,
          [
            { aggregate_kind: "project", aggregate_id: pId },
            { aggregate_kind: "thread", aggregate_id: tId },
          ],
        );
        const retired = yield* sql<{
          readonly count: number;
        }>`SELECT (SELECT COUNT(*) FROM orchestration_v2_events) + (SELECT COUNT(*) FROM orchestration_v2_command_receipts) AS count`;
        assert.equal(retired[0]?.count, 0);
      }),
    );
  },
);

it.layer(Layer.fresh(layerSharedApplicationDataPlaneTest))("PR link events", (it) => {
  it.effect("persists only the changed PR link and replays it without losing other links", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("compact-pr-sync");
      yield* createThread({ threadId, projectId: ProjectId.make("compact-pr-project") });
      for (const n of [1, 2])
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`compact-pr-link-${n}`),
          threadId,
          ...prKey(n),
          url: prUrl(n),
          source: "manual",
          ...(n === 2 ? { repositoryWebUrl: prUrl(2) } : {}),
        });
      const watchedLink = { url: prUrl(3), repositoryWebUrl: prUrl(3), source: "manual" as const };
      yield* setPrWatch(threadId, 3, true, "compact-pr-watch-new", watchedLink);
      yield* setPrWatch(threadId, 2, true, "compact-pr-watch-existing");
      const before = yield* orchestrator.getThreadShell(threadId);
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("compact-pr-sync"),
        threadId,
        ...prKey(2),
        snapshot: {
          state: "open",
          title: "Updated PR",
          headBranch: "feature/pr",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-13T12:00:00.000Z",
        },
        stack: {
          kind: "native",
          id: "updated",
          number: 2,
          url: prUrl(2),
          base: "main",
          layers: [],
        },
      });
      const rows = yield* sql<{
        event_type: string;
        payload_json: string;
      }>`SELECT event_type, payload_json FROM orchestration_events WHERE command_id = ${"compact-pr-sync"}`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.event_type, "thread.pull-request-link-updated");
      const payload = JSON.parse(rows[0]!.payload_json);
      assert.equal(payload.number, 2);
      assert.isUndefined(payload.pullRequests);
      const after = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(after?.pullRequests?.[0], before?.pullRequests?.[0]);
      assert.deepEqual(after?.pullRequests?.[2], before?.pullRequests?.[2]);
      assert.equal(after?.pullRequests?.[1]?.stack?.id, "updated");
      assert.deepInclude(after?.pullRequests?.[2], watchedLink);
      assert.isTrue((yield* maintenance.rebuild).valid);
    }),
  );
});

it.layer(layerTest)("snooze queued runs", (it) => {
  it.effect.each(["notification", "user", "limited-user"] as const)(
    "only user messages block snooze with a queued %s run, unless a usage limit holds them",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`snooze-queued:${kind}`);
        const snoozedUntil = "2099-07-25T09:00:00.000Z";
        yield* createThread({
          threadId,
          projectId: ProjectId.make("snooze-queued-project"),
          worktreePath: "/tmp/snooze-queued",
        });
        yield* sendMessage({ threadId, key: "active" });
        const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sendMessage({
          threadId,
          key: "queued",
          mode: "queue_after_active",
          createdBy: kind === "notification" ? "agent" : "user",
          creationSource: kind === "notification" ? "server" : "web",
          ...(kind === "notification" ? { notification: BG_NOTIFICATION } : {}),
        });
        if (kind === "limited-user")
          yield* writeRunError({
            threadId,
            run: activeRun,
            idSuffix: "limited",
            failureClass: "usage_limit",
            message: "Claude API rate limit reached.",
            code: "api_error_429",
            retryable: true,
            resetAt: null,
            markFailed: false,
          });
        yield* reconcileRuns(threadId, `recovery:${threadId}`, (r, now) =>
          r.status === "queued"
            ? kind === "limited-user"
              ? r
              : { ...r, queueHeld: true }
            : { ...r, status: kind === "limited-user" ? "failed" : "cancelled", completedAt: now },
        );
        const beforeSnooze = yield* orchestrator.getThreadProjection(threadId);
        const snooze = orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${threadId}`),
          threadId,
          snoozedUntil,
        });
        if (kind === "user") {
          assert.equal((yield* snooze.pipe(Effect.flip))._tag, "OrchestratorDispatchError");
          assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
          return;
        }
        yield* snooze;
        const snoozed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(DateTime.formatIso(snoozed.thread.snoozedUntil!), snoozedUntil);
        assert.deepEqual(snoozed.runs, beforeSnooze.runs);
        yield* orchestrator.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`unsnooze:${threadId}`),
          threadId,
          reason: "user",
        });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
      }),
  );

  it.effect.each(["notification", "user"] as const)(
    "a %s message on a snoozed thread keeps the snooze only when automatic",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`snooze-wake:${kind}`);
        const snoozedUntil = "2099-07-25T09:00:00.000Z";
        yield* createThread({
          threadId,
          projectId: ProjectId.make("snooze-wake-project"),
          worktreePath: "/tmp/snooze-wake",
        });
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${threadId}`),
          threadId,
          snoozedUntil,
        });
        yield* sendMessage({
          threadId,
          key: "wake",
          mode: "queue_after_active",
          createdBy: kind === "notification" ? "agent" : "user",
          creationSource: kind === "notification" ? "provider" : "web",
          ...(kind === "notification" ? { notification: BG_NOTIFICATION } : {}),
        });
        const until = (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil;
        assert.equal(
          until == null ? null : DateTime.formatIso(until),
          kind === "user" ? null : snoozedUntil,
        );
      }),
  );
});

const SCRATCH_ROOT = "/tmp/runtime-layer-promotion-scratch";
const SCRATCH_PROJECT_ID = ProjectId.make("runtime-layer-promotion-scratch");
const layerScratchPromotionTest = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) => ({
        ...real,
        scratchRoot: Effect.succeedSome(SCRATCH_ROOT),
        isScratchProject: (id) => Effect.succeed(id === SCRATCH_PROJECT_ID),
        namedProjectsRoot: "/projects",
      })),
    ).pipe(Layer.provide(support.layerManagedFolders)),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(layerProjectDeletionTest),
  Layer.orDie,
);

it.layer(layerScratchPromotionTest)("turning a No project thread into a project", (it) => {
  const setup = Effect.fnUntraced(function* (name: string) {
    const projects = yield* ProjectService.ProjectService;
    const folder = `${SCRATCH_ROOT}/2026-01-01-${name}`;
    if (Option.isNone(yield* projects.getById(SCRATCH_PROJECT_ID)))
      yield* projects.create({
        commandId: CommandId.make("promotion-scratch-create"),
        projectId: SCRATCH_PROJECT_ID,
        title: "No project",
        workspaceRoot: SCRATCH_ROOT,
      });
    const makeThread = (suffix: string, worktreePath: string) => {
      const threadId = ThreadId.make(`promotion-${name}-${suffix}`);
      return createThread({
        threadId,
        projectId: SCRATCH_PROJECT_ID,
        title: `${name} ${suffix}`,
        worktreePath,
      }).pipe(Effect.as(threadId));
    };
    return { folder, makeThread };
  });
  const shellOf = (threadId: ThreadId) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (o) => o.getThreadShell(threadId));

  it.effect("moves every thread in the folder and its bound tasks into one project", () =>
    Effect.gen(function* () {
      const promotion = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const { folder, makeThread } = yield* setup("moves");
      const [threadId, siblingId, otherId] = [
        yield* makeThread("main", folder),
        yield* makeThread("sibling", folder),
        yield* makeThread("other", `${SCRATCH_ROOT}/2026-01-01-elsewhere`),
      ];
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("promotion-moves-bound"),
        title: "Bound",
        prompt: "Check in",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: SCRATCH_PROJECT_ID,
        threadId: siblingId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("promotion-moves-sibling-archive"),
        threadId: siblingId,
      });
      const { projectId } = yield* promotion.promote({ threadId });
      assert.equal(
        Option.getOrUndefined(yield* projects.getById(projectId))?.workspaceRoot,
        folder,
      );
      for (const id of [threadId, siblingId]) {
        const sh = yield* shellOf(id);
        assert.equal(sh?.projectId, projectId);
        assert.isNull(sh?.worktreePath);
      }
      assert.equal((yield* shellOf(otherId))?.projectId, SCRATCH_PROJECT_ID);
      assert.equal((yield* tasks.list()).tasks.find((c) => c.id === task.id)?.projectId, projectId);
      assert.deepEqual(yield* promotion.promote({ threadId }), { projectId });
    }),
  );

  it.effect("moves a thread and its schedule and starts the next run in the destination", () =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const fs = yield* FileSystem.FileSystem;
      const destination = yield* fs.makeTempDirectoryScoped({ prefix: "che-thread-move-" });
      const newProjectId = ProjectId.make("move-thread-destination");
      yield* projects.create({
        commandId: CommandId.make("move-thread-project"),
        projectId: newProjectId,
        title: "Destination",
        workspaceRoot: destination,
      });
      const { folder, makeThread } = yield* setup("workspace-move");
      const threadId = yield* makeThread("main", folder);
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("move-thread-bound"),
        title: "Bound",
        prompt: "Check in",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: SCRATCH_PROJECT_ID,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      const target = { type: "project", projectId: newProjectId } as const;
      assert.deepEqual(yield* workspace.moveWorkspace({ threadId, target }), {
        projectId: newProjectId,
        cwd: destination,
      });
      assert.equal((yield* shellOf(threadId))?.projectId, newProjectId);
      assert.equal(
        (yield* tasks.list()).tasks.find((c) => c.id === task.id)?.projectId,
        newProjectId,
      );
      yield* sendMessage({ threadId, key: "send", text: "Continue in the destination." });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes.at(-1)?.cwd,
        destination,
      );
      assert.match(
        (yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.flip)).message,
        /Finish or stop/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("repairs after a pending checkpoint capture settles, even when archived", () =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const fs = yield* FileSystem.FileSystem;
      const [missing, replacement] = [
        yield* fs.makeTempDirectoryScoped({ prefix: "che-repair-missing-" }),
        yield* fs.makeTempDirectoryScoped({ prefix: "che-repair-replacement-" }),
      ];
      const prefix = "repair-capture";
      const projectId = ProjectId.make(`${prefix}-project`);
      yield* projects.create({
        commandId: CommandId.make(`${prefix}-project-create`),
        projectId,
        title: "Repair",
        workspaceRoot: missing,
      });
      const [failed, idle] = [ThreadId.make(`${prefix}-failed`), ThreadId.make(`${prefix}-idle`)];
      yield* createThread({ threadId: failed, projectId });
      yield* createThread({ threadId: idle, projectId });
      const providerSessionId = ProviderSessionId.make(`${prefix}-session`);
      yield* sendMessage({ threadId: idle, key: "send" });
      yield* sendMessage({ threadId: idle, key: "queue", mode: "queue_after_active" });
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(idle);
      const run = runs[0]!;
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const now = yield* DateTime.now;
      yield* outbox.cancelUnsettled({
        threadId: idle,
        effectTypes: ["provider-turn.start"],
        reason: "provider completion supplied by fixture",
      });
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${prefix}-session-seed`),
        events: [
          {
            id: EventId.make(`${prefix}-run-ended`),
            type: "run.updated",
            threadId: idle,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make(`${prefix}-session-attached`),
            type: "provider-session.attached",
            threadId: idle,
            driver,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "ready",
              cwd: missing,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`${prefix}-capture`),
            threadId: idle,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`${prefix}-cancel`),
        threadId: idle,
        runId: runs.find((c) => c.status === "queued")!.id,
      });
      yield* fs.remove(missing, { recursive: true });
      const target = { type: "project-directory", path: replacement } as const;
      const root = projects.getById(projectId).pipe(Effect.map(Option.getOrThrow));
      const session = orchestrator
        .getThreadProjection(idle)
        .pipe(
          Effect.map(({ providerSessions }) =>
            providerSessions.find(({ id }) => id === providerSessionId),
          ),
        );
      const assertBlocked = Effect.fnUntraced(function* (threadId: ThreadId) {
        const result = yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.result);
        assert.equal((yield* root).workspaceRoot, missing);
        assert.match(Option.getOrThrow(Result.getFailure(result)).message, /saving a checkpoint/);
      });
      yield* assertBlocked(failed);
      yield* assertBlocked(idle);
      assert.equal((yield* session)?.status, "ready");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`${prefix}-archive`),
        threadId: idle,
      });
      yield* assertBlocked(failed);
      assert.deepEqual(
        yield* outbox.cancelUnsettled({
          threadId: idle,
          effectTypes: ["checkpoint.capture"],
          reason: "checkpoint capture settled by fixture",
        }),
        [captureEffectId],
      );
      assert.deepEqual(yield* workspace.moveWorkspace({ threadId: failed, target }), {
        projectId,
        cwd: replacement,
      });
      assert.equal((yield* root).workspaceRoot, replacement);
      assert.isUndefined(yield* session);
    }).pipe(Effect.scoped),
  );
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  const seedLimitedThread = Effect.fnUntraced(function* (i: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly withQueued?: boolean;
    readonly resetAtOffsetMinutes?: number;
    readonly resetAt?: string;
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    yield* seedProject({
      projectId: i.projectId,
      title: "Recovery project",
      workspaceRoot: process.cwd(),
      defaultModelSelection: modelSelection,
      createdAt: DateTime.formatIso(now),
    });
    yield* createThread({ threadId: i.threadId, projectId: i.projectId });
    yield* sendMessage({ threadId: i.threadId, key: "start", mode: "defer_start" });
    if (i.withQueued)
      yield* sendMessage({ threadId: i.threadId, key: "queued", mode: "queue_after_active" });
    const runs = (yield* orchestrator.getThreadProjection(i.threadId)).runs;
    return {
      now,
      resetAt:
        i.resetAt ??
        DateTime.formatIso(DateTime.add(now, { minutes: i.resetAtOffsetMinutes ?? 1 })),
      source: runs[0]!,
      queued: runs[1],
    };
  });
  const shellOf = (threadId: ThreadId) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (o) =>
      Effect.map(o.getShellSnapshot(), (s) => s.threads.find((t) => t.id === threadId)!),
    );
  const dueResume = (threadId: ThreadId) =>
    Effect.flatMap(shellOf(threadId), (sh) =>
      Effect.map(DateTime.now, (now) =>
        limitRecoveryCommand(sh, true, DateTime.toEpochMillis(now)),
      ),
    );

  it.effect.each(["interrupted", "usage_limit"] as const)(
    "manually resumes an %s run ahead of its queued message only once",
    (reason) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`manual-resume:${reason}`);
        const { now, resetAt, source, queued } = yield* seedLimitedThread({
          threadId,
          projectId: ProjectId.make(`manual-resume:project:${reason}`),
          withQueued: true,
        });
        yield* writeRunStatus(threadId, queued!, "queued", "hold", { queueHeld: true });
        if (reason === "usage_limit")
          yield* writeRunError({
            threadId,
            run: source,
            failureClass: "usage_limit",
            message: "Plan limit reached.",
            code: "usageLimitExceeded",
            resetAt,
          });
        else yield* writeRunStatus(threadId, source, "interrupted", "stop");
        const scheduled =
          reason === "usage_limit"
            ? yield* orchestrator
                .dispatch(
                  limitRecoveryCommand(
                    yield* shellOf(threadId),
                    true,
                    DateTime.toEpochMillis(now),
                  )!,
                )
                .pipe(
                  Effect.andThen(shellOf(threadId)),
                  Effect.map((s) => limitRecoveryCommand(s, true, Date.parse(resetAt))),
                )
            : null;
        if (reason === "usage_limit") assert.isNotNull(scheduled);
        const resume = (suffix: string) => ({
          type: "message.dispatch" as const,
          commandId: CommandId.make(`manual-resume:${suffix}:${reason}`),
          threadId,
          messageId: MessageId.make(`manual-resume:${suffix}:${reason}`),
          manualContinuationOfRunId: source.id,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" as const },
          createdBy: "user" as const,
          creationSource: "web" as const,
        });
        yield* orchestrator.dispatch(resume("first"));
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((r) => r.status),
          [reason === "usage_limit" ? "failed" : "interrupted", "queued", "starting"],
        );
        assert.equal(after.runs[2]?.manualContinuationOfRunId, source.id);
        assert.equal(after.messages.find((m) => m.id === resume("first").messageId)?.text, "");
        assert.equal(
          (yield* orchestrator.dispatch(resume("second")).pipe(Effect.exit))._tag,
          "Failure",
        );
        if (scheduled !== null) {
          yield* TestClock.adjust("1 minute");
          yield* orchestrator.dispatch(scheduled);
        }
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
      }),
  );

  it.effect.each([
    "resume",
    "resume-started",
    "queued-resume",
    "snooze-race",
    "replacement",
    "stop-before-arm",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`recovery:${scenario}`);
      const {
        now,
        resetAt,
        source: run,
        queued,
      } = yield* seedLimitedThread({
        threadId,
        projectId: ProjectId.make(`recovery:project:${scenario}`),
        withQueued: scenario === "queued-resume",
      });
      yield* writeRunError({
        threadId,
        run,
        failureClass: "usage_limit",
        message: "Plan limit reached.",
        code: "usageLimitExceeded",
        resetAt,
        commandId: CommandId.make(`recovery:failure:${scenario}`),
      });
      if (scenario === "queued-resume") {
        yield* writeRunStatus(threadId, queued!, "queued", "held", { queueHeld: true });
        assert.equal(
          (yield* orchestrator
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make(`${threadId}:resume-held`),
              threadId,
            })
            .pipe(Effect.exit))._tag,
          "Failure",
        );
      }
      const shell = yield* shellOf(threadId);
      assert.isNull(limitRecoveryCommand(shell, false, DateTime.toEpochMillis(now)));
      const arm = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now), false);
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      if (scenario === "stop-before-arm") {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`${threadId}:stop`),
          threadId,
        });
        assert.isUndefined(
          (yield* projections.getLimitRecoveryCandidates({
            now,
            autoResume: true,
            snooze: false,
          })).find((r) => r.id === threadId),
        );
      }
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      if (scenario === "stop-before-arm") {
        assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery, {
          runId: run.id,
          resetAt,
          autoResume: false,
          snooze: false,
          requestId: CommandId.make(`${threadId}:stop`),
        });
        yield* orchestrator.dispatch({
          ...arm,
          commandId: CommandId.make(`${threadId}:explicit-rearm`),
        });
      }
      const armedShell = yield* shellOf(threadId);
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert.isNotNull(resume);
      if (scenario === "snooze-race") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`${threadId}:raced-snooze`),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
        });
        yield* orchestrator.dispatch(resume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        yield* TestClock.adjust("1 minute");
        const fresh = yield* dueResume(threadId);
        assert.isNotNull(fresh);
        assert.notEqual(fresh!.commandId, resume!.commandId);
        yield* orchestrator.dispatch(fresh!);
        yield* orchestrator.dispatch(fresh!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
        return;
      }
      if (scenario === "replacement") {
        const error = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
          (i) => i.type === "error",
        );
        if (error?.type !== "error") return yield* Effect.die(new Error("Expected error item."));
        yield* events.write({
          commandId: CommandId.make(`${threadId}:replacement`),
          events: [
            {
              id: EventId.make(`${threadId}:replacement`),
              type: "turn-item.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...error,
                failure: {
                  ...error.failure,
                  class: "provider_error",
                  message: "Replacement error.",
                },
              },
            },
          ],
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch(resume!);
      yield* orchestrator.dispatch(resume!);
      const after = yield* orchestrator.getThreadProjection(threadId);
      if (scenario === "resume" || scenario === "resume-started") {
        if (scenario === "resume-started") yield* writeAcceptedTurn(threadId, after.runs.at(-1)!);
        yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).reconcile(
          "startup",
        );
        const retry = yield* dueResume(threadId);
        if (scenario === "resume-started") assert.isNull(retry);
        else {
          assert(retry?.type === "message.dispatch");
          assert.notEqual(retry.commandId, resume!.commandId);
          yield* orchestrator.dispatch(retry);
          yield* orchestrator.dispatch(retry);
        }
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        const visible = createOrchestrationV2TurnItemVisibility({
          runs: resumed.runs,
          attempts: resumed.attempts,
          items: resumed.turnItems,
        });
        assert.deepEqual(
          resumed.turnItems.flatMap((i) =>
            i.type === "user_message" && visible(i) ? [i.runId] : [],
          ),
          [run.id, resumed.runs.at(-1)!.id],
        );
        assert.deepEqual(
          resumed.runs.map((r) => r.status),
          scenario === "resume" ? ["failed", "cancelled", "starting"] : ["failed", "cancelled"],
        );
      }
      assert.lengthOf(after.runs, before.runs.length + (scenario === "replacement" ? 0 : 1));
      if (scenario === "queued-resume") {
        assert.isTrue(after.runs[1]!.queueHeld);
        yield* writeRunStatus(threadId, after.runs[2]!, "completed", "continuation-completed");
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume-held-after-limit`),
          threadId,
        });
        assert.deepInclude((yield* orchestrator.getThreadProjection(threadId)).runs[2], {
          status: "starting",
          queueHeld: false,
        });
      }
    }),
  );
});

const queueResumeDisabledInstanceProjectId = ProjectId.make(
  "project:queue-resume-disabled-instance",
);
const layerQueueResumeDisabledInstanceTest = makeRuntimeLayer({
  providerInstances: { [alternateInstanceId]: { driver: "codex", enabled: true } },
  projectSettingsOverrides: {
    [queueResumeDisabledInstanceProjectId]: {
      providerInstances: { [alternateInstanceId]: { enabled: false } },
    },
  },
});

it.layer(layerQueueResumeDisabledInstanceTest)(
  "queue.resume on a project-disabled instance",
  (it) => {
    const seedDisabledQueued = Effect.fnUntraced(function* (
      threadId: ThreadId,
      endStatus: "completed" | "interrupted",
    ) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* createThread({ threadId, projectId: queueResumeDisabledInstanceProjectId });
      yield* sendMessage({ threadId, key: "active", mode: "defer_start" });
      yield* sendMessage({
        threadId,
        key: "queued",
        mode: "queue_after_active",
        modelSelection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const [activeRun, queuedRun] = [
        runs.find((r) => r.status !== "queued")!,
        runs.find((r) => r.status === "queued")!,
      ];
      yield* writeRunStatus(threadId, activeRun, endStatus);
      return queuedRun;
    });

    it.effect(
      "holds a queued run instead of starting it on an instance the project turned off",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadId = ThreadId.make("queue-resume-disabled-instance-thread");
          const queuedRun = yield* seedDisabledQueued(threadId, "completed");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (r) => r.id === queuedRun.id,
          );
          assert.deepEqual([resumed?.status, resumed?.queueHeld], ["queued", true]);
        }),
    );

    it.effect("rejects Send now on a queued run whose instance the project turned off", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("queued-run-start-disabled-instance-thread");
        const queuedRun = yield* seedDisabledQueued(threadId, "interrupted");
        const rejected = yield* orchestrator
          .dispatch({
            type: "queued-run.start",
            commandId: CommandId.make(`${threadId}:send-now`),
            threadId,
            runId: queuedRun.id,
          })
          .pipe(Effect.flip);
        assert.include(String(rejected.cause), alternateInstanceId);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (r) => r.id === queuedRun.id,
          )?.status,
          "queued",
        );
      }),
    );
  },
);

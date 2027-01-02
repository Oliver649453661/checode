import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryHydration from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "che-recreate-" }).pipe(
  Layer.provide(layerPlatform),
);
const layerSettings = ServerSettings.layerTest();
const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
const layerStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
  TaskFolderStore.layer,
).pipe(Layer.provide(layerDb), Layer.provide(layerPlatform));
const layerEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, layerDb)),
  Layer.provide(layerPlatform),
);
const layerVcs = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(layerPlatform),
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
);
const layerProjectEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(CheProjectFileLoader.layer),
      Layer.provide(WorkspacePaths.layer),
    ),
  ),
  Layer.provide(layerPlatform),
);
const layerProjectServiceReal = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerStores,
      layerProjectEnrichment,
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
const layerHeadlessPtyAdapter = Layer.succeed(PtyAdapter.PtyAdapter, {
  spawn: () =>
    Effect.succeed({
      pid: 0,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => () => {},
      onExit: (callback) => {
        callback({ exitCode: 0, signal: null });
        return () => {};
      },
    }),
});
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
const layerProjectSetupScriptRunnerReal = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerProjectServiceReal, layerStores, layerTerminalManager, layerSettings),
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
const layerPullRequestService = PullRequestService.layer.pipe(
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
      layerProjectServiceReal,
    ),
  ),
  Layer.provide(layerSettings),
  Layer.provide(layerPlatform),
);

const layerRealGitInternal = GitWorkflow.layer.pipe(
  Layer.provide(GitManager.layer),
  Layer.provide(
    Layer.mergeAll(
      layerSourceControl,
      layerTextGeneration,
      layerProviderRegistry,
      layerProjectSetupScriptRunnerReal,
      layerStores,
      layerPullRequestService,
      WorktreeSetupTracker.layer,
    ),
  ),
  Layer.provide(layerDb),
  Layer.provide(layerSettings),
  Layer.provide(FeatureFlags.layerTest()),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(layerVcs),
  Layer.orDie,
);

// Keep repository detection, branch selection and worktree creation on the real Git path.
export const layerRealGit = Layer.fresh(layerRealGitInternal);

const layerTaskFoldersReal = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerStores,
      LayoutCommandApprovals.layer.pipe(Layer.provide(layerDb)),
      ManagedPolicy.layerTest(),
      layerConfig,
    ),
  ),
  Layer.provide(layerRealGitInternal),
  Layer.provide(layerDb),
  Layer.provide(layerSettings),
  Layer.provide(FeatureFlags.layerTest()),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(layerPlatform),
  Layer.orDie,
);

const layerNoTaskFoldersInternal = Layer.effect(
  TaskFolders.TaskFolders,
  Effect.map(TaskFolders.TaskFolders, (real) => ({
    ...real,
    plan: () => Effect.succeed(null),
    find: () => Effect.succeed(null),
  })),
).pipe(Layer.provide(layerTaskFoldersReal), Layer.orDie);

// No project in these tests tracks a repository, so no thread works in a task folder.
export const layerNoTaskFolders = Layer.fresh(layerNoTaskFoldersInternal);

export const layer = Layer.fresh(
  Layer.mergeAll(
    Layer.effect(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) => ({
        ...real,
        runForThread: () => Effect.succeed({ status: "no-script" }),
      })),
    ).pipe(Layer.provide(layerProjectSetupScriptRunnerReal)),
    layerNoTaskFoldersInternal,
    Layer.effect(
      GitWorkflow.GitWorkflowService,
      Effect.map(GitWorkflow.GitWorkflowService, (real) => ({
        ...real,
        pruneWorktrees: () => Effect.void,
        createWorktree: () => Effect.succeed({} as never),
      })),
    ).pipe(Layer.provide(layerRealGitInternal)),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) => ({
        ...real,
        getById: () => Effect.succeedNone,
      })),
    ).pipe(Layer.provide(layerProjectServiceReal)),
  ).pipe(
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie,
  ),
);

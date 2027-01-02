import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  GitManagerError,
  MessageId,
  NodeId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2WorktreeThreadIds,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfigStreamEvent,
  ServerSettingsUpdateResult,
  ThreadId,
  TurnItemId,
  UsageLimitSourceId,
  VcsProcessSpawnError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  isListedThreadLineage,
  mcpClientScopes,
  serverConfigSnapshotDigest,
  type AuthAccessStreamEvent,
  type ManagedPolicySummary,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@cheche/contracts";
import * as AcpRegistryRuntimeCoordinator from "@cheche/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@cheche/provider-acp-registry/server/AcpRegistrySupport";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@cheche/shared/keybindings";
import * as RelayClient from "@cheche/shared/relayClient";
import { USAGE_LIMITS_COMMAND } from "@cheche/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { type Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  applyShellStreamEvents,
  mergeShellSnapshotProjects,
} from "../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerConfigModule from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as Keybindings from "./keybindings.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  makeMessage,
  makeProviderSession,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "./persistence/testkit/PersistenceFixtures.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as Ws from "./ws.ts";
import {
  WS_RPC_SERVER_OPTIONS,
  layerWsRpc,
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
} from "./ws.ts";

const NOW = "2026-10-27T00:00:00.000Z";
const AT = DateTime.makeUnsafe(NOW);
const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const insertOrchestrationEvent = (
  sql: SqlClient.SqlClient,
  input: {
    readonly sequence?: number;
    readonly eventId: string;
    readonly aggregateKind: "thread" | "project";
    readonly streamId: string;
    readonly streamVersion: number;
    readonly eventType: string;
    readonly occurredAt: string;
    readonly payload: unknown;
  },
) =>
  (input.sequence === undefined
    ? sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (${input.eventId}, ${input.aggregateKind}, ${input.streamId}, ${input.streamVersion},
          ${input.eventType}, ${input.occurredAt}, 'server', ${JSON.stringify(input.payload)}, '{}', 2)
        RETURNING sequence`
    : sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (${input.sequence}, ${input.eventId}, ${input.aggregateKind}, ${input.streamId}, ${input.streamVersion},
          ${input.eventType}, ${input.occurredAt}, 'server', ${JSON.stringify(input.payload)}, '{}', 2)
        RETURNING sequence`
  ).pipe(Effect.map(([row]) => row!.sequence));

const insertDetached = (
  sql: SqlClient.SqlClient,
  threadId: string,
  version: number,
  prefix = threadId,
) =>
  insertOrchestrationEvent(sql, {
    eventId: `${prefix}:${version}`,
    aggregateKind: "thread",
    streamId: threadId,
    streamVersion: version,
    eventType: "provider-session.detached",
    occurredAt: NOW,
    payload: { providerSessionId: `session:${prefix}`, detachedAt: NOW },
  });

const setPrunedThrough = (sql: SqlClient.SqlClient, throughSequence: number) => sql`
  INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
  VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${throughSequence}, ${NOW})`;

const publishSequenceRange = (
  store: OrchestrationEventStore.OrchestrationEventStore["Service"],
  afterSequence: number,
  throughSequence: number,
) =>
  store
    .readApplicationEvents({ afterSequence, throughSequence })
    .pipe(Stream.runCollect, Effect.flatMap(store.publishCommitted));

const makeEmptyThreadProjection = (
  thread: OrchestrationV2AppThread,
): OrchestrationV2ThreadProjection => ({
  thread,
  runs: [],
  attempts: [],
  nodes: [],
  messages: [],
  turnItems: [],
  visibleTurnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  plans: [],
  subagents: [],
  runtimeRequests: [],
  contextHandoffs: [],
  contextTransfers: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  updatedAt: thread.updatedAt,
});

const makeTestServerProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-25T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeSelectOption = (
  id: string,
  label: string,
  choices: ReadonlyArray<string>,
): ProviderOptionDescriptor => ({
  id,
  label,
  type: "select",
  currentValue: choices[0]!,
  options: choices.map((choice, index) => ({
    id: choice.toLowerCase(),
    label: choice,
    ...(index === 0 ? { isDefault: true } : {}),
  })),
});

const pickRpcGroup = <
  const Tags extends ReadonlyArray<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES>,
>(
  tags: Tags,
) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  );

const makeEmptyProjectEnrichment = () =>
  PubSub.unbounded().pipe(
    Effect.tap(PubSub.shutdown),
    Effect.map(
      (changes) =>
        ({
          subscribeChanges: PubSub.subscribe(changes),
        }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
    ),
  );

const provideShellTestServices = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  services: {
    readonly threadManagement: Partial<ThreadManagement.ThreadManagementService["Service"]>;
    readonly projectStore?: Partial<ProjectStore.ProjectStoreV2["Service"]>;
    readonly projectService?: Partial<ProjectService.ProjectService["Service"]>;
    readonly projectEnrichment?: Partial<ProjectEnrichment.ProjectEnrichmentService["Service"]>;
    readonly eventStore?: OrchestrationEventStore.OrchestrationEventStore["Service"];
  },
) =>
  Effect.gen(function* () {
    const enrichment = services.projectEnrichment ?? (yield* makeEmptyProjectEnrichment());
    return yield* effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            ThreadManagement.ThreadManagementService,
            services.threadManagement as unknown as ThreadManagement.ThreadManagementService["Service"],
          ),
          Layer.succeed(
            ProjectStore.ProjectStoreV2,
            (services.projectStore ?? {
              listShells: () => Effect.succeed([]),
            }) as unknown as ProjectStore.ProjectStoreV2["Service"],
          ),
          Layer.succeed(
            ProjectService.ProjectService,
            (services.projectService ?? {}) as unknown as ProjectService.ProjectService["Service"],
          ),
          Layer.succeed(
            ProjectEnrichment.ProjectEnrichmentService,
            enrichment as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
          ),
          ...(services.eventStore
            ? [Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, services.eventStore)]
            : []),
        ),
      ),
    );
  });

const makeTestProjectShell = (id: string, title = id): OrchestrationProjectShell => ({
  id: ProjectId.make(id),
  title,
  workspaceRoot: `/tmp/${id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
});

const makeReplyFixtures = (
  threadId: ThreadId,
  messageId: MessageId,
  itemId: TurnItemId,
  baseAt = AT,
) => ({
  reply: (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
    makeMessage(threadId, messageId, baseAt, { text, streaming, updatedAt }),
  replyItem: (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
    makeTurnItem(threadId, itemId, updatedAt, {
      type: "assistant_message",
      status: streaming ? "running" : "completed",
      startedAt: baseAt,
      messageId,
      text,
      streaming,
    }),
  tool: (id: string, ordinal: number, updatedAt: DateTime.Utc = baseAt) =>
    makeTurnItem(threadId, TurnItemId.make(id), updatedAt, {
      type: "command_execution",
      ordinal,
      title: `Check ${ordinal}`,
      input: "pwd",
      exitCode: 0,
    }),
});

const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({ detect: () => Effect.succeed(null) }),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerDefaultWsRpcServices = Layer.mergeAll(
  layerUnusedConfigRpcServices,
  Layer.mock(ExternalLauncher.ExternalLauncher)({
    resolveAvailableEditors: () => Effect.succeed([]),
    resolveSettledAvailableEditors: () => Effect.succeed([]),
    resolveFileManagerRevealKind: () => Effect.undefined,
    resolveSettledFileManagerRevealKind: () => Effect.undefined,
  }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
    streamChanges: Stream.never,
  }),
  Layer.mock(UsageLimitSources.UsageLimitSources)({
    current: Effect.succeed([]),
    streamChanges: Stream.make([]),
    refresh: Effect.void,
  }),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
    resolveTargets: () => Effect.succeed([]),
    resolveSettledTargets: () => Effect.succeed([]),
  }),
  Layer.mock(DirectEndpoints.DirectEndpoints)({
    resolveAvailable: () => Effect.succeed([]),
    resolve: () => Effect.succeed([]),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    scratchRoot: Effect.succeedNone,
    namedProjectsRoot: process.cwd(),
  }),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("ws-test"),
      label: "WS test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    getDescriptor: () =>
      Effect.succeed({
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "ws-test-session",
      }),
  }),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "che-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerWsRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

const makeWsRpcLayer = <A, E, R>(
  services: Layer.Layer<A, E, R>,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [],
  browser?: ServerBrowser.ServerBrowser["Service"],
  sessionId = "ws-test",
) =>
  Effect.map(ServerBrowser.ServerBrowser, (defaultBrowser) => {
    const base = layerWsRpc(
      {
        sessionId: AuthSessionId.make(sessionId),
        subject: sessionId,
        method: "browser-session-cookie",
        scopes: [...scopes],
      },
      {},
      browser ?? defaultBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(Layer.mergeAll(layerDefaultWsRpcServices, services)));
    return Layer.merge(base, RpcAuthorization.layer(scopes));
  });

const startConfigServer = <A, E, R, Rpcs extends Rpc.Any>(
  services: Layer.Layer<A, E, R>,
  group: RpcGroup.RpcGroup<Rpcs>,
) =>
  Effect.gen(function* () {
    type RequestMessage = Extract<RpcMessage.FromClient<Rpcs>, { readonly _tag: "Request" }>;
    const responses = yield* Queue.unbounded<unknown>();
    const rpcLayer = yield* makeWsRpcLayer(services);
    const server = yield* RpcServer.makeNoSerialization(group, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
              discard: true,
            })
          : response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : Effect.void,
    }).pipe(Effect.provide(rpcLayer));
    const send = (id: string, tag: RequestMessage["tag"], payload: RequestMessage["payload"]) =>
      server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId(id),
        tag,
        payload,
        headers: Headers.empty,
      });
    const ack = (id: string) =>
      server.write(0, { _tag: "Ack", requestId: RpcMessage.RequestId(id) });
    const interrupt = (id: string) =>
      server.write(0, { _tag: "Interrupt", requestId: RpcMessage.RequestId(id), interruptors: [] });
    return { server, responses, send, ack, interrupt };
  });

type WsRpcRequest = Extract<
  RpcMessage.FromClient<RpcGroup.Rpcs<typeof WsRpcGroup>>,
  { readonly _tag: "Request" }
>;

const sendRpcAndAwaitExit = <A, E, R>(
  services: Layer.Layer<A, E, R>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  requests: ReadonlyArray<{
    readonly id: string;
    readonly tag: WsRpcRequest["tag"];
    readonly payload: WsRpcRequest["payload"];
  }>,
) =>
  Effect.gen(function* () {
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const rpcLayer = yield* makeWsRpcLayer(services, scopes);
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(Effect.provide(rpcLayer));
    const out: Array<Exit.Exit<unknown, unknown>> = [];
    for (const req of requests) {
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId(req.id),
        tag: req.tag,
        payload: req.payload,
        headers: Headers.empty,
      });
      out.push(yield* Queue.take(exits));
    }
    return out;
  }).pipe(Effect.scoped);

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base = makeTestServerProvider({
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-10-25T00:00:00.000Z",
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
    },
    versionAdvisory: {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateCommand: null,
      canUpdate: false,
      checkedAt: null,
      message: null,
    },
    workspaceSnapshots: [
      { cwd: "/repo", checkedAt: "2026-10-25T00:00:00.000Z", slashCommands: [], skills: [] },
    ],
  });
  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: { ...base.usageLimits!, checkedAt: "2026-10-25T00:05:00.000Z" },
          versionAdvisory: { ...base.versionAdvisory!, checkedAt: "2026-10-25T00:05:00.000Z" },
        },
      ],
    ),
  );
  for (const mutated of [
    { ...base, status: "warning" as const },
    {
      ...base,
      usageLimits: {
        ...base.usageLimits!,
        windows: [{ id: "session", kind: "session" as const, label: "Session", usedPercent: 30 }],
      },
    },
    { ...base, versionAdvisory: { ...base.versionAdvisory!, latestVersion: "1.1.0" } },
    {
      ...base,
      workspaceSnapshots: [
        { cwd: "/repo", checkedAt: "2026-10-25T00:05:00.000Z", slashCommands: [], skills: [] },
      ],
    },
  ]) {
    assert.isFalse(sameProvidersIgnoringCheckedAt([base], [mutated]));
  }
});

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:replay");
    const project = makeTestProjectShell("project:replay", "Replay");
    const insert = (version: number, unknown = false) =>
      insertOrchestrationEvent(sql, {
        eventId: `replay:${version}`,
        aggregateKind: scope === "thread" ? "thread" : "project",
        streamId: scope === "thread" ? threadId : project.id,
        streamVersion: version,
        eventType: unknown
          ? "future.event"
          : scope === "thread"
            ? "provider-session.detached"
            : "project.meta-updated",
        occurredAt: NOW,
        payload:
          scope === "thread"
            ? { providerSessionId: "session:replay", detachedAt: NOW }
            : { projectId: project.id, updatedAt: NOW },
      });
    const before = yield* insert(0);
    yield* insert(1, true);
    const after = yield* insert(2);
    const highWater = yield* insert(3, true);
    const updates = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    let liveSequence = 0;

    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          item.kind === "synchronized"
            ? insert(4).pipe(
                Effect.tap((seq) =>
                  Effect.sync(() => {
                    liveSequence = seq;
                  }),
                ),
                Effect.flatMap((seq) => publishSequenceRange(store, highWater, seq)),
              )
            : Effect.void,
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );

    const items = yield* provideShellTestServices(
      Effect.gen(function* () {
        return scope === "thread"
          ? yield* subscribeOrchestrationV2Thread({
              threadId,
              afterSequence: before,
              requestCompletionMarker: true,
            }).pipe(Effect.flatMap(consume))
          : yield* subscribeOrchestrationV2Shell({
              afterSequence: before,
              requestCompletionMarker: true,
            }).pipe(Effect.flatMap(consume));
      }),
      {
        threadManagement: {
          ensureLegacyTranscript: () => Effect.void,
          getShellSnapshot: () => Effect.die(new Error("shell resume must not load full snapshot")),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: (input) => {
            assert.equal(input?.afterSequence, highWater);
            return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
              Stream.orDie,
              Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
            );
          },
        },
        projectService: { getShell: () => Effect.succeedSome(project) },
        projectEnrichment: { subscribeChanges: PubSub.subscribe(updates) },
      },
    );

    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);
// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const insert = (version: number, text: string, streaming: boolean) =>
      insertOrchestrationEvent(sql, {
        eventId: `streaming-replay:${version}`,
        aggregateKind: "thread",
        streamId: threadId,
        streamVersion: version,
        eventType: "message.updated",
        occurredAt: NOW,
        payload: makeMessage(threadId, MessageId.make("message:streaming-replay"), AT, {
          creationSource: "web",
          text,
          streaming,
        }),
      });
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const latest = yield* insert(2, "Hello", true);
    const completed = yield* insert(3, "Hello!", false);
    const items = yield* provideShellTestServices(
      subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
      }).pipe(Effect.flatMap(Stream.runCollect)),
      {
        threadManagement: {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () =>
            Stream.unwrap(
              insert(4, "Next", false).pipe(
                Effect.orDie,
                Effect.map(() =>
                  store.readAgentEvents({ threadId, afterSequence: completed }).pipe(Stream.orDie),
                ),
              ),
            ),
        },
      },
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [[latest, "Hello"], [completed, "Hello!"], ["synchronized"], [completed + 1, "Next"]],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const project = makeTestProjectShell("project:group");
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      insertOrchestrationEvent(sql, {
        eventId: `shell-group:${streamId}:${version}`,
        aggregateKind,
        streamId,
        streamVersion: version,
        eventType:
          aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated",
        occurredAt: NOW,
        payload:
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: NOW }
            : { projectId: streamId, updatedAt: NOW },
      });
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      provideShellTestServices(
        subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.takeUntil((item) => item.kind === "synchronized"),
              Stream.runCollect,
            ),
          ),
        ),
        {
          threadManagement: {
            listActiveSubagentThreadIds: () => Effect.succeed([]),
            getShellSnapshot: (options) =>
              Effect.suspend(() => {
                shellReads.push(options?.threadIds);
                return batchFails
                  ? Effect.fail(
                      new Orchestrator.OrchestratorProjectionError({
                        threadId: ThreadId.make("thread:batch"),
                        cause: "batch failed",
                      }),
                    )
                  : Effect.succeed({
                      schemaVersion: 1,
                      snapshotSequence: Number.MAX_SAFE_INTEGER,
                      threads: [shell("thread:active")],
                      archivedThreads: [shell("thread:archived", NOW)],
                    });
              }),
            getThreadShell: (threadId) =>
              Effect.sync(() => {
                shellReads.push([`scalar:${threadId}`]);
                return threadId === "thread:missing"
                  ? null
                  : shell(threadId, threadId === "thread:archived" ? NOW : null);
              }),
          },
          projectService: { getShell: () => Effect.succeedSome(project) },
        },
      );
    const summarize = (items: ReadonlyArray<any>) =>
      items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      );
    const expected = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(summarize(yield* collect(after)), expected);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);
    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(summarize(yield* collect(after)), expected);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);

    let longGapHead = 0;
    for (let version = 2; version < 1_200; version++)
      longGapHead = yield* insert("thread", "thread:active", version);
    yield* publishSequenceRange(store, 0, longGapHead);
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(summarize(longGapItems), [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.removed", missing, "thread:missing"],
      ["thread.updated", longGapHead, "thread:active"],
    ]);
    assert.deepEqual(longGapItems.at(-1), { kind: "synchronized", throughSequence: longGapHead });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "shell replay certifies highWater on synchronized so filtered gaps do not force a reload",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const subagentId = ThreadId.make("thread:filtered-subagent");
      const project = makeTestProjectShell("project:filtered-replay", "Filtered");
      let nextVersion = 0;
      const insertProject = (sequence?: number, id: ProjectId = project.id) =>
        insertOrchestrationEvent(sql, {
          ...(sequence === undefined ? {} : { sequence }),
          eventId: `filtered-replay:${id}:${nextVersion}`,
          aggregateKind: "project",
          streamId: id,
          streamVersion: id === project.id ? nextVersion++ : (nextVersion++, 0),
          eventType: "project.meta-updated",
          occurredAt: NOW,
          payload: { projectId: id, updatedAt: NOW },
        });
      const insertFiltered = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              last = yield* insertOrchestrationEvent(sql, {
                eventId: `filtered-replay:subagent:${version}`,
                aggregateKind: "thread",
                streamId: subagentId,
                streamVersion: version,
                eventType: "message.updated",
                occurredAt: NOW,
                payload: makeMessage(
                  subagentId,
                  MessageId.make(`message:filtered:${version}`),
                  AT,
                  { creationSource: "web", text: "delta", streaming: true },
                ),
              });
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      const afterFiltered = yield* insertFiltered(900);
      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
          ...store,
          streamProjectedApplicationEvents: () => Stream.empty,
        },
      ) =>
        provideShellTestServices(
          subscribeOrchestrationV2Shell(input).pipe(Effect.flatMap(Stream.runCollect)),
          {
            eventStore,
            threadManagement: {
              listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
              listActiveShellIndex: () => Effect.succeed([]),
              readShellSnapshot: () =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 2,
                    snapshotSequence: afterFiltered,
                    threads: [],
                    archivedThreads: [],
                  }),
                ),
            },
            projectService: { getShell: () => Effect.succeedSome(project) },
          },
        );

      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: baseline,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ),
        [{ kind: "synchronized", throughSequence: 10_900 }],
      );
      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: afterFiltered,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ),
        [{ kind: "synchronized" }],
      );
      assert.deepEqual(
        Array.from(yield* runShell({ afterSequence: baseline, httpSnapshotFallback: true })),
        [],
      );

      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFiltered(100);
      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: afterFiltered,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ).map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: afterSecondGap },
        ],
      );
      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: baseline,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ),
        [{ kind: "snapshot-required" }],
      );

      const emitted: Array<unknown> = [];
      const failExit = yield* provideShellTestServices(
        subscribeOrchestrationV2Shell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }).pipe(
          Effect.flatMap(Stream.runForEach((item) => Effect.sync(() => void emitted.push(item)))),
        ),
        {
          eventStore: { ...store, streamProjectedApplicationEvents: () => Stream.empty },
          threadManagement: { listActiveSubagentThreadIds: () => Effect.succeed([subagentId]) },
          projectService: { getShell: () => Effect.fail("project read failed") as never },
        },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failExit));
      assert.deepEqual(emitted, []);

      yield* publishSequenceRange(store, baseline - 1, afterSecondGap);
      const afterLongFiltered = yield* insertFiltered(1_050);
      yield* publishSequenceRange(store, afterSecondGap, afterLongFiltered);
      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
        getReplayStats: () => Effect.succeed({ eventCount: 1, rawPayloadBytes: 9 * 1024 * 1024 }),
      };
      assert.deepEqual(
        Array.from(
          yield* runShell(
            {
              afterSequence: afterSecondGap,
              httpSnapshotFallback: true,
              requestCompletionMarker: true,
            },
            oversizeStore,
          ),
        ),
        [{ kind: "synchronized", throughSequence: afterLongFiltered }],
      );

      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++)
            last = yield* insertProject(undefined, ProjectId.make(`project:evict:${index}`));
          return last;
        }),
      );
      yield* publishSequenceRange(store, afterLongFiltered, evictedHead);
      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: baseline,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ),
        [{ kind: "snapshot-required" }],
      );
      assert.deepEqual(
        Array.from(
          yield* runShell(
            {
              afterSequence: afterLongFiltered,
              httpSnapshotFallback: true,
              requestCompletionMarker: true,
            },
            oversizeStore,
          ),
        ),
        [{ kind: "snapshot-required" }],
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live.each(["events", "changes", "live-compact-deltas"] as const)(
  "a nested child that wakes after filtered events reaches its root on the client (%s)",
  (mode) =>
    Effect.gen(function* () {
      const compactDeltas = mode === "live-compact-deltas";
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const versions = new Map<string, number>();
      const insert = (threadId: ThreadId, transcript = false) => {
        const version = versions.get(threadId) ?? 0;
        versions.set(threadId, version + 1);
        return insertOrchestrationEvent(sql, {
          eventId: `wake:${threadId}:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          streamVersion: version,
          eventType: transcript ? "message.updated" : "provider-session.detached",
          occurredAt: NOW,
          payload: transcript
            ? makeMessage(threadId, MessageId.make(`message:wake:${version}`), AT, {
                creationSource: "web",
                text: "Working",
                streaming: true,
              })
            : { providerSessionId: "session:wake", detachedAt: NOW },
        });
      };
      const shell = (id: string, parent: string | null, title: string | null = null) =>
        ({
          id: ThreadId.make(id),
          projectId: ProjectId.make("project:wake"),
          title: title ?? id,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          pinnedAt: null,
          snoozedUntil: null,
          lineage: {
            parentThreadId: parent === null ? null : ThreadId.make(parent),
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: ThreadId.make("thread:root"),
          },
          status: "completed",
          activityRunStatus: title === null ? null : "running",
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
        }) as unknown as OrchestrationV2ThreadShell;
      const root = shell("thread:root", null);
      const middle = shell("thread:middle", "thread:root");
      let child = shell("thread:child", "thread:middle");
      const rows = () => [root, middle, child];
      const work = (title: string) =>
        Effect.suspend(() => {
          child = shell("thread:child", "thread:middle", title);
          return insert(child.id);
        });

      const cursor = yield* insert(root.id);
      for (let index = 0; index < (mode === "changes" ? 1_100 : 10); index++)
        yield* insert(child.id, true);
      let wake = compactDeltas ? 0 : yield* work("Working");
      const highWater = yield* store.latestApplicationSequence;
      yield* publishSequenceRange(store, 0, highWater);

      let again = 0;
      const items = yield* provideShellTestServices(
        subscribeOrchestrationV2Shell({
          afterSequence: cursor,
          requestCompletionMarker: true,
          omitIdleSubagents: true,
          omitOlderSettled: true,
          ...(compactDeltas
            ? { compactShell: true, compactIds: true, acceptShellDeltas: true }
            : {}),
        }).pipe(
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.tap((item) =>
                Effect.gen(function* () {
                  if (compactDeltas && item.kind === "synchronized") {
                    wake = yield* work("Working");
                    yield* publishSequenceRange(
                      store,
                      highWater,
                      yield* store.latestApplicationSequence,
                    );
                  } else if (
                    again === 0 &&
                    wake > 0 &&
                    (item.kind === "snapshot" || ("sequence" in item && item.sequence >= wake))
                  ) {
                    const before = yield* store.latestApplicationSequence;
                    again = yield* work("Still working");
                    yield* publishSequenceRange(
                      store,
                      before,
                      yield* store.latestApplicationSequence,
                    );
                  }
                }),
              ),
              Stream.takeUntil((item) => "sequence" in item && item.sequence === again),
              Stream.runCollect,
            ),
          ),
        ),
        {
          threadManagement: {
            listActiveSubagentThreadIds: () => Effect.succeed([middle.id, child.id]),
            getThreadShell: (threadId) =>
              Effect.sync(() => rows().find((row) => row.id === threadId) ?? null),
            getShellSnapshot: (options) =>
              Effect.sync(() => ({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
                archivedThreads: [],
              })),
            listActiveShellIndex: () =>
              Effect.sync(() =>
                rows().map((row) => ({
                  ...row,
                  mayBeLive: row.activityRunStatus !== null,
                  hasRemoteTasks: false,
                })),
              ),
            readShellSnapshot: (options) =>
              Effect.succeed(
                Effect.sync(() => ({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
                  archivedThreads: [],
                })),
              ),
          },
        },
      );

      let held: OrchestrationV2ShellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: cursor,
        projects: [],
        threads: [root],
        archivedThreads: [],
      };
      for (const item of items) {
        if (item.kind === "snapshot") held = mergeShellSnapshotProjects(held, item.snapshot);
        else if (item.kind === "synchronized" && item.throughSequence !== undefined)
          held = {
            ...held,
            snapshotSequence: Math.max(held.snapshotSequence, item.throughSequence),
          };
        else if ("sequence" in item) held = applyShellStreamEvents(held, [item]);
      }
      const byId = new Map(held.threads.map((thread) => [thread.id, thread] as const));
      let listed = byId.get(child.id);
      while (listed?.lineage.parentThreadId != null && !isListedThreadLineage(listed.lineage))
        listed = byId.get(listed.lineage.parentThreadId);
      assert.equal(listed?.id, root.id);
      assert.equal(byId.get(child.id)?.title, "Still working");
      assert.deepEqual(
        items.map((item) =>
          item.kind === "thread.updated"
            ? `${item.thread.id}@${item.sequence}`
            : item.kind === "thread.patched"
              ? `patch:${item.threadId}@${item.sequence}`
              : item.kind,
        ),
        compactDeltas
          ? ["synchronized", "snapshot", `patch:${child.id}@${again}`]
          : ["snapshot", "synchronized", `${child.id}@${again}`],
      );
      if (compactDeltas) {
        assert.deepEqual(items[0], { kind: "synchronized", throughSequence: highWater });
        assert.isTrue(
          items[1]?.kind === "snapshot" &&
            items[1].compactShell === true &&
            items[1].idTable === true,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: messageUpdatedEvent(
          "event:shared-live:message",
          makeMessage(threadId, messageId, AT, { text: "Done" }),
        ),
      },
      {
        sequence: 2,
        commandId: null,
        event: turnItemUpdatedEvent(
          "event:shared-live:reply",
          makeTurnItem(threadId, TurnItemId.make("item:shared-live:reply"), AT, {
            type: "assistant_message",
            messageId,
            text: "Done",
            streaming: false,
          }),
        ),
      },
    ] as ReadonlyArray<OrchestrationV2StoredEvent>);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const subscribe = (acceptDedupedBodies: boolean) =>
      provideShellTestServices(
        subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
        ),
        {
          threadManagement: {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(live),
          },
        },
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);
    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    assert.deepInclude(deduped![1]?.kind === "event" ? deduped![1].event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      0,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
      root = parent ?? id,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(root),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
      shell("chain-middle", "parent", null),
      shell("chain-leaf", "chain-middle", "running", null, "parent"),
      shell("nested-root", null, null, 50),
      shell("nested-middle", "nested-root", null),
      shell("nested-leaf", "nested-middle", null, null, "nested-root"),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      provideShellTestServices(
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
          Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        ),
        {
          threadManagement: {
            listActiveShellIndex: () =>
              Effect.succeed(
                threads.map((thread) => ({
                  ...thread,
                  pinnedAt: null,
                  snoozedUntil: null,
                  mayBeLive: thread.activityRunStatus !== null,
                  hasRemoteTasks: thread.id.startsWith("remote-"),
                })),
              ),
            readShellSnapshot: (options) =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: threads.filter(
                    (thread) => options?.threadIds?.includes(thread.id) ?? true,
                  ),
                  archivedThreads: [],
                }),
              ),
          },
          projectService: { getShell: () => Effect.succeedNone },
        },
      );

    const expectedFiltered = [
      "parent",
      "live",
      ...threads.slice(3, 28).map((thread) => thread.id),
      "old",
      "remote-parent",
      "remote-child-parent",
      "chain-middle",
      "chain-leaf",
      "nested-root",
    ];
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    assert.deepEqual(
      (yield* firstSnapshot({ omitIdleSubagents: true }))?.threads.map((thread) => thread.id),
      expectedFiltered,
    );
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      expectedFiltered.filter((id) => id !== "old"),
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 3 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("a thread subscription that reads a corrupt database reports the recovery advice", () =>
  Effect.gen(function* () {
    const cause = Object.assign(new Error("database disk image is malformed"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 11,
    });
    const error = yield* subscribeOrchestrationV2Thread({
      threadId: ThreadId.make("thread-corrupt"),
    }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getThreadSnapshot: (threadId: ThreadId) =>
          Effect.fail(
            new Orchestrator.OrchestratorProjectionError({
              threadId,
              cause: new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause) }),
            }),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.flip,
    );
    assert.include(error.message, "SQLITE_CORRUPT");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "" },
  { subject: "one-time-token", extensions: "permessage-deflate" },
])("negotiates compression for $subject sessions", ({ subject, extensions }) =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(
      layerDefaultWsRpcServices,
      Layer.mock(ServerBrowser.ServerBrowser)({
        profileReporter: Effect.succeed(() => Effect.void),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("compression-test"),
            subject,
            method: "bearer-access-token",
            scopes: [],
          }),
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "compression-test",
        legacyCookieName: undefined,
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
      Layer.mock(AnalyticsService.AnalyticsService)({ recordOwners: () => Effect.void }),
      Layer.mock(VcsProcess.VcsProcess)({
        run: (input) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              cause: "unused",
            }),
          ),
      }),
      ProviderInstallationGate.layer,
      FetchHttpClient.layer,
    );
    const context = yield* Layer.build(
      HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provide(Layer.mergeAll(services, layerConfigSources)),
      ),
    );
    const origin = HttpServer.formatAddress(
      Context.get(context, HttpServer.HttpServer).address,
    ).replace(/^http/, "ws");
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
            { origin: "checode://app" },
          ),
      ),
      (ws) => Effect.sync(() => ws.terminate()),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        }),
    );
    assert.equal(socket.extensions, extensions);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "settings-race",
  "direct-reversed-completion",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const settingsSaved = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const availableStarted = yield* Deferred.make<void>();
      const finishAvailable = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const tailnet = { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" };
      const endpoints = [...bound, tailnet];
      const mergedEndpoints = [
        ...bound,
        { kind: "lan" as const, httpBaseUrl: "http://192.168.1.20:3773/" },
        tailnet,
      ];

      const { responses, send, ack, interrupt } = yield* startConfigServer(
        Layer.mergeAll(
          Layer.mock(ExternalLauncher.ExternalLauncher)({
            resolveAvailableEditors: () =>
              Deferred.succeed(discoveryStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishDiscovery)),
                Effect.as(["file-manager"] as const),
              ),
            resolveSettledAvailableEditors: () =>
              Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
            resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
            resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          }),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
            resolveTargets: () =>
              Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
                Effect.andThen(direct ? Effect.void : Deferred.await(finishRemoteDiscovery)),
                Effect.as(targets),
              ),
            resolveSettledTargets: () =>
              (direct ? Effect.void : Deferred.await(finishRemoteDiscovery)).pipe(
                Effect.as(targets),
              ),
          }),
          Layer.mock(DirectEndpoints.DirectEndpoints)({
            resolveAvailable: () =>
              discovery === "direct-reversed-completion"
                ? Deferred.succeed(availableStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishAvailable)),
                    Effect.as(bound),
                  )
                : Effect.succeed(bound),
            resolve: () =>
              direct
                ? Deferred.succeed(directStarted, undefined).pipe(
                    Effect.andThen(
                      discovery === "direct-reversed-completion"
                        ? Deferred.await(availableStarted)
                        : Deferred.await(finishDirect),
                    ),
                    Effect.andThen(
                      discovery === "direct-failed"
                        ? Effect.die(new Error("probe failed"))
                        : Effect.succeed(
                            discovery === "direct-reversed-completion"
                              ? mergedEndpoints
                              : endpoints,
                          ),
                    ),
                    Effect.tap(() =>
                      discovery === "direct-reversed-completion"
                        ? Deferred.succeed(finishAvailable, undefined)
                        : Effect.void,
                    ),
                    Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                  )
                : Effect.succeed(bound),
          }),
          Layer.succeed(Keybindings.Keybindings, {
            ...keybindings,
            streamChanges: Stream.unwrap(keybindingsChanges),
            subscribeChanges: keybindingsChanges,
          }),
          Layer.succeed(ServerSettings.ServerSettingsService, {
            ...settings,
            getSettings:
              discovery === "settings-race"
                ? Deferred.await(settingsSaved).pipe(Effect.andThen(settings.getSettings))
                : settings.getSettings,
            streamChanges: Stream.unwrap(settingsChanges),
            subscribeChanges: settingsChanges,
          }),
        ),
        RpcGroup.make(WsSubscribeServerConfigRpc),
      );
      yield* send("config", WS_METHODS.subscribeServerConfig, {});
      const earlySettings = [];
      if (discovery === "settings-race") {
        yield* Deferred.await(settingsSubscribed);
        earlySettings.push(yield* settings.updateSettings({ keepScreenOn: true }));
        earlySettings.push(yield* settings.updateSettings({ backgroundCompactionEnabled: true }));
        yield* Deferred.succeed(settingsSaved, undefined);
      }
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));
      const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
      if (snapshot.type !== "snapshot")
        return yield* Effect.die(new Error("Missing initial snapshot"));
      assert.deepEqual(snapshot.config.availableEditors, []);
      assert.deepEqual(snapshot.config.remoteOpenTargets, direct ? targets : []);
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-reversed-completion" ? mergedEndpoints : bound,
      );
      assert.deepEqual(snapshot.config.keybindings, initialKeybindings);

      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* ack("config");
      yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [...earlySettings, duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = [duringAck.keybindings, latestKeybindings.keybindings];
      const total = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < total; i++) {
        const event = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        if (event.type === "settingsUpdated")
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        else if (event.type === "keybindingsUpdated")
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
        else return yield* Effect.die(new Error("Unexpected config event"));
        yield* ack("config");
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);

      if (discovery === "pending") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        assert.deepEqual(
          resolved.type === "snapshot" ? resolved.config.remoteOpenTargets : null,
          targets,
        );
        yield* ack("config");
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          assert.equal(
            ((yield* Queue.take(responses)) as ServerConfigStreamEvent).type,
            "settingsUpdated",
          );
          yield* ack("config");
        }
      }
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
      assert.deepEqual(
        resolvedEditors.type === "snapshot" ? resolvedEditors.config.availableEditors : null,
        ["file-manager"],
      );
      yield* ack("config");
      yield* interrupt("config");
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect("subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events", () =>
  Effect.gen(function* () {
    const finishEditors = yield* Deferred.make<void>();
    const finishRemote = yield* Deferred.make<void>();
    const finishDirect = yield* Deferred.make<void>();
    const targets = [{ kind: "mdns" as const, host: "test.local" }];
    const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
    const endpoints = [...bound, { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" }];
    const { responses, send, ack, interrupt } = yield* startConfigServer(
      Layer.mergeAll(
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
          resolveSettledTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed(bound),
          resolve: () => Deferred.await(finishDirect).pipe(Effect.as(endpoints)),
        }),
      ),
      RpcGroup.make(WsSubscribeServerConfigRpc),
    );
    yield* send("config-delta", WS_METHODS.subscribeServerConfig, { discoveryDeltas: true });
    const snapshotBytes = JSON.stringify(yield* Queue.take(responses)).length;
    yield* ack("config-delta");
    yield* Deferred.succeed(finishRemote, undefined);
    const remoteEvent = yield* Queue.take(responses);
    assert.deepEqual(remoteEvent, {
      version: 1,
      type: "discoveryUpdated",
      payload: { remoteOpenTargets: targets },
    });
    yield* ack("config-delta");
    yield* Deferred.succeed(finishDirect, undefined);
    const directEvent = yield* Queue.take(responses);
    assert.deepEqual(directEvent, {
      version: 1,
      type: "discoveryUpdated",
      payload: { directEndpoints: endpoints },
    });
    yield* ack("config-delta");
    yield* Deferred.succeed(finishEditors, undefined);
    const editorsEvent = yield* Queue.take(responses);
    assert.deepEqual(editorsEvent, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["file-manager"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "file-explorer",
      },
    });
    assert.isBelow(
      JSON.stringify([remoteEvent, directEvent, editorsEvent]).length,
      snapshotBytes * 0.25,
    );
    yield* interrupt("config-delta");
  }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const rpcLayer = yield* makeWsRpcLayer(
      Layer.mergeAll(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          listPairingLinks: () => Effect.succeed([]),
          listConnectDevices: () => Effect.succeed([]),
          listClientSessions: () =>
            PubSub.publish(sessionChanges, {
              type: "clientRemoved",
              sessionId: revokedElsewhere,
            }).pipe(Effect.as([])),
        }),
        Layer.mock(PairingGrantStore.PairingGrantStore)({
          streamChanges: subscribe(pairingChanges),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "auth-access-test",
          legacyCookieName: undefined,
          streamChanges: subscribe(sessionChanges),
        }),
      ),
      [AuthAccessReadScope],
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              { discard: true },
            )
          : Effect.void,
    }).pipe(Effect.provide(rpcLayer));
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    assert.equal((yield* Queue.take(responses)).type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider = makeTestServerProvider({
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    });
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const instance = () =>
      (scansCwd
        ? { instanceId, snapshotForCwd: () => Effect.die(new Error("unused")) }
        : { instanceId }) as never;
    const { responses, send, ack, interrupt } = yield* startConfigServer(
      Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => registryProviders),
          streamChanges: Stream.fromQueue(providerChanges).pipe(
            Stream.tap(() => Queue.offer(pulled, undefined)),
          ),
          refresh: () => Effect.sync(() => registryProviders),
          refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
        }),
        Layer.mock(ProjectService.ProjectService)({
          workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.sync(() => [instance()]),
          getInstance: () => Effect.sync(instance),
        }),
      ),
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
    );
    const pushProviders = (next: ReadonlyArray<ServerProvider>) =>
      Queue.offer(providerChanges, next).pipe(
        Effect.andThen(Queue.take(pulled)),
        Effect.andThen(TestClock.adjust("1 second")),
      );

    yield* send("config", WS_METHODS.subscribeServerConfig, {
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die(new Error("Missing snapshot"));
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    yield* ack("config");

    yield* pushProviders([
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* pushProviders([
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.deepEqual(
      update.type === "providerStatuses" ? update.payload.providers[0]?.slashCommands : null,
      [{ name: "machine-command" }, { name: USAGE_LIMITS_COMMAND.name }],
    );
    yield* ack("config");

    scansCwd = false;
    yield* pushProviders([{ ...provider, status: "warning" }]);
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.deepEqual(
      replaced.type === "providerStatuses" ? replaced.payload.providers[0]?.slashCommands : null,
      provider.slashCommands,
    );

    scansCwd = true;
    yield* send("refresh-failed-scan", WS_METHODS.serverRefreshProviders, {
      instanceId,
      cwd: "/c",
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(fallback.providers[0]?.workspaceSnapshots?.[0]?.slashCommandsPending, true);
    yield* interrupt("config");

    const heavy: ServerProvider = {
      ...provider,
      slashCommands: Array.from({ length: 250 }, (_, index) => ({
        name: `command-${index}`,
        description: "d".repeat(400),
      })),
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    yield* send("light-config", WS_METHODS.subscribeServerConfig, {
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die(new Error("Missing light snapshot"));
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* ack("light-config");

    yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
    yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.deepEqual(
      delta.type === "providerStatusDeltas"
        ? [
            delta.payload.providers[0]?.checkedAt,
            delta.payload.providers[0]?.catalogDigest,
            delta.payload.providers[0]?.skills,
          ]
        : null,
      ["2026-10-25T00:10:00.000Z", digest, undefined],
    );
    yield* ack("light-config");

    yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
    const backward = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.equal(
      backward.type === "providerStatusDeltas" && backward.payload.providers[0]?.checkedAt,
      "2026-10-25T00:09:00.000Z",
    );
    yield* ack("light-config");

    yield* pushProviders([
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.isTrue(
      redescribed.type === "providerStatusDeltas" &&
        redescribed.payload.providers[0]?.catalogDigest !== digest,
    );
    yield* ack("light-config");

    yield* send("refresh-omitted", WS_METHODS.serverRefreshProviders, {
      workspaceSnapshotsOnDemand: true,
      omitProviders: true,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });
    yield* interrupt("light-config");
  }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect(
  "subscribeServerConfig with checkStampDeltas emits compact deltas without resending catalogs",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const hubId = UsageLimitSourceId.make("hub");
      const initialProvider = makeTestServerProvider({
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        slashCommands: Array.from({ length: 80 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(200),
        })),
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
        },
      });
      const initialSource: UsageLimitSourceSnapshot = {
        id: hubId,
        kind: "cliproxy",
        label: "Team Hub",
        origin: "http://hub.test:8317",
        endpoint: "http://hub.test:8317",
        checkedAt: "2026-10-25T00:00:00.000Z",
        accounts: [
          {
            id: "acc-1",
            driver: ProviderDriverKind.make("codex"),
            email: "first@example.com",
            plan: "Pro",
            models: Array.from({ length: 50 }, (_, i) => `gpt-${i}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("claudeAgent"),
            email: "second@example.com",
            plan: "Max",
            models: Array.from({ length: 50 }, (_, i) => `claude-${i}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      };
      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const providerPulled = yield* Queue.unbounded<void>();
      const sourceChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      const { responses, send, ack, interrupt } = yield* startConfigServer(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([initialProvider]),
            streamChanges: Stream.fromQueue(providerChanges).pipe(
              Stream.tap(() => Queue.offer(providerPulled, undefined)),
            ),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([
              { instanceId, snapshotForCwd: () => Effect.undefined } as unknown as ProviderInstance,
            ]),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([initialSource]),
            get streamChanges() {
              return Stream.unwrap(
                Effect.map(PubSub.subscribe(sourceChanges), (sub) =>
                  Stream.concat(Stream.make([initialSource]), Stream.fromSubscription(sub)),
                ),
              );
            },
          }),
        ),
        RpcGroup.make(WsSubscribeServerConfigRpc),
      );
      yield* send("check-stamps", WS_METHODS.subscribeServerConfig, {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
        usageLimitSources: true,
        discoveryDeltas: true,
        checkStampDeltas: true,
      });
      assert.equal(((yield* Queue.take(responses)) as ServerConfigStreamEvent).type, "snapshot");
      yield* ack("check-stamps");
      const fullSourceBytes = JSON.stringify(yield* Queue.take(responses)).length;
      yield* ack("check-stamps");

      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: "2026-10-25T00:05:00.000Z" },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const providerStamp = yield* Queue.take(responses);
      assert.deepEqual(providerStamp, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          providers: [
            {
              instanceId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(providerStamp).length, 256);
      yield* ack("check-stamps");

      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:05:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                ...initialSource.accounts[0]!.usageLimits,
                checkedAt: "2026-10-25T00:05:00.000Z",
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const sourceStamp = yield* Queue.take(responses);
      assert.deepEqual(sourceStamp, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          usageLimitSources: [
            {
              id: hubId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(sourceStamp).length, fullSourceBytes * 0.2);
      yield* ack("check-stamps");

      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:10:00.000Z",
          usageLimits: {
            checkedAt: "2026-10-25T00:10:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const realDelta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
      assert.isTrue(
        realDelta.type === "providerStatusDeltas" &&
          realDelta.payload.providers[0]?.slashCommands === undefined &&
          realDelta.payload.providers[0]?.usageLimits?.windows[0]?.usedPercent === 25,
      );
      yield* interrupt("check-stamps");
    }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect(
  "worktree requests run a project's layout commands only for a session that may run commands",
  () =>
    Effect.gen(function* () {
      const requested = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        Effect.gen(function* () {
          const seen: TaskFolders.ProjectCommandsNow[] = [];
          const exits = yield* sendRpcAndAwaitExit(
            Layer.mergeAll(
              Layer.mock(TaskFolders.TaskFolders)({
                createForProjectFolder: (_input, options) =>
                  Effect.sync(() => seen.push(options.projectCommands)).pipe(
                    Effect.as({
                      worktree: { path: "/repo-worktrees/feature", refName: "feature" },
                    }),
                  ),
                removeWorktree: (input) => Effect.sync(() => seen.push(input.projectCommands)),
              }),
              Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
                refreshStatus: () => Effect.die(new Error("unused")),
              }),
            ),
            scopes,
            [
              {
                id: "create",
                tag: WS_METHODS.vcsCreateWorktree,
                payload: { cwd: "/repo", refName: "main", newRefName: "feature", path: null },
              },
              {
                id: "remove",
                tag: WS_METHODS.vcsRemoveWorktree,
                payload: { cwd: "/repo", path: "/repo-worktrees/feature" },
              },
            ],
          );
          assert.deepEqual(
            exits.map((exit) => exit._tag),
            ["Success", "Success"],
          );
          return seen;
        });

      assert.deepEqual(yield* requested([AuthSourceControlWriteScope]), [
        "request-not-permitted",
        "request-not-permitted",
      ]);
      assert.deepEqual(
        yield* requested([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
        ["permitted", "permitted"],
      );
      assert.deepEqual(yield* requested([AuthSourceControlWriteScope, AuthTerminalOperateScope]), [
        "permitted",
        "permitted",
      ]);
    }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect(
  "a project's layout command is approved only from a session that may use the terminal",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:layout");
      const approval = { kind: "create", command: "make worktree" } as const;
      const requested = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        Effect.gen(function* () {
          const recorded: unknown[] = [];
          const [exit] = yield* sendRpcAndAwaitExit(
            Layer.mergeAll(
              Layer.mock(TaskFolders.TaskFolders)({
                layoutCommands: () =>
                  Effect.succeed({ commands: [{ ...approval, approved: true }] }),
              }),
              Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({
                setMany: ({ projectId, approvals }) =>
                  Effect.sync(() =>
                    recorded.push(...approvals.map((item) => ({ projectId, ...item }))),
                  ),
              }),
            ),
            scopes,
            [
              {
                id: "approve",
                tag: WS_METHODS.workspaceApproveLayoutCommands,
                payload: { projectId, approvals: [approval] },
              },
            ],
          );
          return { exit: exit!._tag, recorded };
        });

      assert.deepEqual(yield* requested(mcpClientScopes("full-access")), {
        exit: "Failure",
        recorded: [],
      });
      assert.deepEqual(
        yield* requested(
          AuthEnvironmentScope.literals.filter((scope) => scope !== AuthTerminalOperateScope),
        ),
        { exit: "Failure", recorded: [] },
      );
      assert.deepEqual(yield* requested([AuthTerminalOperateScope]), {
        exit: "Success",
        recorded: [{ projectId, ...approval }],
      });
    }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshed = yield* Deferred.make<string>();
    const [exit] = yield* sendRpcAndAwaitExit(
      Layer.mergeAll(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          runStackedAction: () => Effect.fail(failure),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus: (cwd) =>
            Deferred.succeed(refreshed, cwd).pipe(
              Effect.andThen(
                Effect.fail(
                  new GitManagerError({
                    operation: "refresh",
                    cwd: "/repo",
                    detail: "refresh failed",
                  }),
                ),
              ),
            ),
        }),
      ),
      [AuthSourceControlWriteScope],
      [
        {
          id: "git",
          tag: WS_METHODS.gitRunStackedAction,
          payload: { actionId: "action", cwd: "/repo", action: "commit_push" },
        },
      ],
    );
    assert.deepEqual(Exit.isFailure(exit!) ? Cause.squash(exit!.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }).pipe(Effect.provide(layerWsRpcTest)),
);

it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:pruned");
      const first = yield* insertDetached(sql, threadId, 0, "pruned");
      const second = yield* insertDetached(sql, threadId, 1, "pruned");
      yield* insertDetached(sql, threadId, 2, "pruned");
      yield* setPrunedThrough(sql, second);
      const exit = yield* provideShellTestServices(
        Effect.gen(function* () {
          return scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first }).pipe(
                Effect.flatMap(Stream.runCollect),
              )
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: first,
                ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
              }).pipe(Effect.flatMap(Stream.runCollect));
        }),
        {
          threadManagement: {
            ensureLegacyTranscript: () => Effect.void,
            getThreadSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveShellIndex: () => Effect.die(new Error("snapshot")),
            readShellSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveSubagentThreadIds: () => Effect.die(new Error("replay")),
          },
        },
      ).pipe(Effect.exit);
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : [...exit.value],
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : new Error("snapshot"),
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:deleted-resume");
    yield* insertDetached(sql, threadId, 0, "deleted-resume");
    yield* insertOrchestrationEvent(sql, {
      eventId: "deleted-resume:1",
      aggregateKind: "thread",
      streamId: threadId,
      streamVersion: 1,
      eventType: "thread.deleted",
      occurredAt: NOW,
      payload: makeThread(threadId, AT, {
        projectId: ProjectId.make("project:deleted-resume"),
        title: "Deleted",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
        runtimeMode: "approval-required",
        deletedAt: AT,
      }),
    });
    const items = yield* provideShellTestServices(
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
        Effect.flatMap(Stream.runCollect),
      ),
      {
        threadManagement: {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.empty,
        },
      },
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const later = DateTime.makeUnsafe("2026-10-27T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const { reply, replyItem, tool } = makeReplyFixtures(threadId, messageId, itemId);
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      {
        sequence: 1,
        commandId: null,
        event: messageUpdatedEvent("delta:1", reply("Hel", true, AT)),
      },
      {
        sequence: 2,
        commandId: null,
        event: turnItemUpdatedEvent("delta:2", replyItem("Hel", true, AT)),
      },
      {
        sequence: 3,
        commandId: null,
        event: turnItemUpdatedEvent("delta:3", tool("item:tool-1", 2)),
      },
      {
        sequence: 4,
        commandId: null,
        event: messageUpdatedEvent("delta:4", reply("Hello", true, later)),
      },
      {
        sequence: 5,
        commandId: null,
        event: turnItemUpdatedEvent("delta:5", replyItem("Hello", true, later)),
      },
      {
        sequence: 6,
        commandId: null,
        event: turnItemUpdatedEvent("delta:6", tool("item:tool-2", 3)),
      },
      {
        sequence: 7,
        commandId: null,
        event: messageUpdatedEvent("delta:7", reply("Hello!", false, later)),
      },
      {
        sequence: 8,
        commandId: null,
        event: turnItemUpdatedEvent("delta:8", replyItem("Hello!", false, later)),
      },
    ];
    const collect = (acceptTextDeltas: boolean) =>
      provideShellTestServices(
        subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
        ),
        {
          threadManagement: {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(liveEvents),
          },
        },
      );
    assert.deepEqual(
      (yield* collect(false)).map((item) => item.kind),
      liveEvents.map(() => "event"),
    );
    const deltaItems = yield* collect(true);
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "settled reasoning keeps its final chunk as a delta before compaction, live and on replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const later = DateTime.makeUnsafe("2026-10-27T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
        makeTurnItem(threadId, itemId, updatedAt, {
          type: "reasoning",
          status: streaming ? "running" : "completed",
          startedAt: AT,
          text,
          streaming,
        });
      const events = [
        { occurredAt: AT, payload: reasoning(streamedText, true, AT) },
        { occurredAt: later, payload: reasoning(`${streamedText}Final tail.`, false, later) },
      ];
      const subscribe = (live: ReadonlyArray<OrchestrationV2StoredEvent>) =>
        provideShellTestServices(
          subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: 0,
            acceptDedupedBodies: true,
            acceptTextDeltas: true,
            acceptCompactItemBodies: true,
          }).pipe(
            Effect.flatMap(Stream.runCollect),
            Effect.map((items) => Array.from(items)),
          ),
          {
            threadManagement: {
              ensureLegacyTranscript: () => Effect.void,
              streamStoredEventsFrom: () => Stream.fromIterable(live),
            },
          },
        );
      const finalDelta = (sequence: number) => ({
        kind: "text-delta" as const,
        sequence,
        target: "turn-item" as const,
        id: itemId,
        offset: streamedText.length,
        chunk: "Final tail.",
        occurredAt: later,
        done: true as const,
      });
      assert.deepEqual(
        (yield* subscribe(
          events.map((event, index) => ({
            sequence: index + 1,
            commandId: null,
            event: {
              id: EventId.make(`reasoning-delta:${index}`),
              threadId,
              type: "turn-item.updated" as const,
              ...event,
            },
          })),
        )).at(-1),
        finalDelta(2),
      );
      let lastSequence = 0;
      for (const [version, event] of events.entries()) {
        lastSequence = yield* insertOrchestrationEvent(sql, {
          eventId: `reasoning-replay:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          streamVersion: version,
          eventType: "turn-item.updated",
          occurredAt: DateTime.formatIso(event.occurredAt),
          payload: event.payload,
        });
      }
      assert.deepEqual((yield* subscribe([])).at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [t0, t1, t2, t3, t4] = [0, 1, 2, 3, 4].map((s) =>
        DateTime.makeUnsafe(`2026-10-27T00:00:0${s}.000Z`),
      );
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const { reply, replyItem, tool } = makeReplyFixtures(
        threadId,
        MessageId.make("message:text-deltas-resume"),
        TurnItemId.make("item:text-deltas-resume"),
        t0!,
      );
      let version = 0;
      const persist = (
        eventType: "message.updated" | "turn-item.updated",
        at: DateTime.Utc,
        payload: unknown,
      ) =>
        insertOrchestrationEvent(sql, {
          eventId: `resume-delta:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          streamVersion: version++,
          eventType,
          occurredAt: DateTime.formatIso(at),
          payload,
        });

      yield* persist("message.updated", t0!, reply("Hel", true, t0!));
      yield* persist("turn-item.updated", t0!, replyItem("Hel", true, t0!));
      const initialHighWater = yield* persist(
        "turn-item.updated",
        t0!,
        tool("item:resume-tool-1", 2, t0!),
      );
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: messageUpdatedEvent("resume-delta:3", reply("Hello", true, t1!)),
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: turnItemUpdatedEvent("resume-delta:4", replyItem("Hello", true, t1!)),
        },
      ];
      const subscribe = (
        afterSequence: number,
        live: ReadonlyArray<OrchestrationV2StoredEvent>,
        acceptTextDeltas: boolean,
      ) =>
        provideShellTestServices(
          subscribeOrchestrationV2Thread({
            threadId,
            afterSequence,
            requestCompletionMarker: true,
            acceptDedupedBodies: true,
            ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
          }).pipe(
            Effect.flatMap(Stream.runCollect),
            Effect.map((items) => Array.from(items)),
          ),
          {
            threadManagement: {
              ensureLegacyTranscript: () => Effect.void,
              streamStoredEventsFrom: (input) =>
                Stream.fromIterable(
                  live.filter((event) => event.sequence > (input?.afterSequence ?? 0)),
                ),
            },
          },
        );

      const preDropItems = yield* subscribe(0, preDropLive, true);
      yield* persist("message.updated", t1!, reply("Hello", true, t1!));
      const dropSequence = yield* persist("turn-item.updated", t1!, replyItem("Hello", true, t1!));
      yield* persist("message.updated", t2!, reply("Hello, ", true, t2!));
      yield* persist("turn-item.updated", t2!, replyItem("Hello, ", true, t2!));
      yield* persist("turn-item.updated", t2!, tool("item:resume-tool-2", 3, t2!));
      yield* persist("message.updated", t3!, reply("Hello, world", true, t3!));
      yield* persist("turn-item.updated", t3!, replyItem("Hello, world", true, t3!));
      const replayEndSequence = yield* persist(
        "turn-item.updated",
        t3!,
        tool("item:resume-tool-3", 4, t3!),
      );
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: messageUpdatedEvent("resume-delta:live-msg", reply("Hello, world!", false, t4!)),
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: turnItemUpdatedEvent(
            "resume-delta:live-item",
            replyItem("Hello, world!", false, t4!),
          ),
        },
      ];
      const resumedItems = yield* subscribe(dropSequence, liveTail, true);
      const legacyItems = yield* subscribe(0, liveTail, false);
      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const roundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: makeEmptyThreadProjection(
          makeThread(threadId, t0!, {
            projectId: ProjectId.make("project:text-deltas-resume"),
            title: "Resume delta test",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
            runtimeMode: "approval-required",
          }),
        ),
      });
      const afterDrop = roundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const afterResume = roundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = roundTrip(legacyItems).reduce(applyThreadStreamItem, seed);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      assert.isTrue(
        resumedItems.some((item) => item.kind === "text-delta" && "done" in item && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:prune-race");
      const first = yield* insertDetached(sql, threadId, 0, "prune-race");
      const second = yield* insertDetached(sql, threadId, 1, "prune-race");
      yield* insertDetached(sql, threadId, 2, "prune-race");
      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const fiber = yield* provideShellTestServices(
        Effect.gen(function* () {
          return scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first })
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: first,
                requestCompletionMarker: true,
              });
        }),
        {
          threadManagement: {
            ensureLegacyTranscript: () => Effect.void,
            getThreadSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveShellIndex: () => Effect.die(new Error("snapshot")),
            readShellSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveSubagentThreadIds: () => Effect.succeed([]),
          },
        },
      ).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(readStarted);
      yield* setPrunedThrough(sql, second);
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit,
        new Error("snapshot"),
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const threadId = ThreadId.make("thread:idle");
      const last = yield* insertDetached(sql, threadId, 0, "idle");
      yield* setPrunedThrough(sql, last + 10);
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/che/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:che/idle",
            },
          } as const)
        : null;
      const project = makeTestProjectShell("project:idle", "Idle");
      const exit = yield* provideShellTestServices(
        Effect.gen(function* () {
          return scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: last }).pipe(
                Effect.as([]),
              )
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: last,
                requestCompletionMarker: true,
                ...(knowsIdentities
                  ? {
                      knownProjectIdentities: projectIdentitiesDigest([
                        { ...project, repositoryIdentity: identity },
                      ]),
                    }
                  : {}),
              }).pipe(
                Effect.flatMap((stream) =>
                  stream.pipe(
                    Stream.takeUntil((item) => item.kind === "synchronized"),
                    Stream.map((item) => item.kind),
                    Stream.runCollect,
                  ),
                ),
              );
        }),
        {
          eventStore: {
            ...events,
            readApplicationEvents: () =>
              Stream.die(new Error("A cursor at the head has no events to replay")),
          },
          threadManagement: {
            ensureLegacyTranscript: () => Effect.void,
            getThreadSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveShellIndex: () => Effect.die(new Error("snapshot")),
            readShellSnapshot: () => Effect.die(new Error("snapshot")),
            listActiveSubagentThreadIds: () => Effect.succeed([]),
            streamStoredEventsFrom: () => Stream.empty,
          },
          projectStore: { listShells: () => Effect.succeed([project]) },
          projectEnrichment: {
            subscribeChanges: PubSub.subscribe(
              yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>(),
            ),
            getAvailable: () =>
              Effect.succeed({
                repositoryIdentity: identity,
                faviconPath: null,
                repositoryIdentityResolved: true,
              }),
          },
        },
      ).pipe(Effect.exit);
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpThreadId = (sessionId: string) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
const acpSessionRpcs = pickRpcGroup([
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
  WS_METHODS.serverPrepareAcpRegistryAgent,
]);
const acpStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const seedAcpThread = Effect.fn(function* (
  sessionId: string,
  state: { readonly imported: boolean; readonly ran: boolean; readonly nativeId?: string },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const threadId = acpThreadId(sessionId);
  const thread = makeThread(threadId, now, {
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    runtimeMode: "approval-required",
    activeProviderThreadId: null,
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(`${threadId}:created`, thread),
  ];
  if (state.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${threadId}:provider`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${threadId}:provider`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: state.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (state.ran) {
    events.push({
      id: EventId.make(`${threadId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: RunId.make(`${threadId}:run`),
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${threadId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect("ACP session RPCs list a thread missing its history and repair it on import", () =>
  Effect.gen(function* () {
    const otherProjectId = ProjectId.make("project:acp-other");
    let ownerRoot = "/workspace/acp";
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
    const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
    const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
    const owned = yield* seedAcpThread("existing-che-thread", {
      imported: false,
      ran: true,
      nativeId: "owned-session",
    });
    const crossProject = yield* seedAcpThread("existing-pending-thread", {
      imported: false,
      ran: false,
      nativeId: "cross-project",
    });
    const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
    const deleted: Array<string> = [];
    const instance = {
      driverKind: acpDriver,
      snapshot: {
        getSnapshot: Effect.succeed({
          nativeSessions: { canList: true, canLoad: true, canDelete: true },
        }),
      },
      acpSessionManagement: {
        listSessions: ({ cwd }: { readonly cwd: string }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? ["new", "pending", "complete", "ran", "owned-session", "cross-project"].map(
                    (sessionId) => ({
                      sessionId,
                      cwd: "/workspace/acp",
                      additionalDirectories: [],
                      title: null,
                      updatedAt: null,
                      importedThreadId: null,
                    }),
                  )
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }: { readonly sessionId: string }) =>
          Effect.sync(() => void deleted.push(sessionId)),
      },
    } as unknown as ProviderInstance;
    const services = AcpRegistrySessions.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDefaultWsRpcServices,
          Layer.fresh(layerConfigSources),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: "ACP",
                workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-23T00:00:00.000Z",
                updatedAt: "2026-10-23T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed(instance),
          }),
          Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
            withSessionMutation: (effect) => effect,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getShellSnapshot: (options) =>
              projections.getShellSnapshot(options).pipe(
                Effect.mapError(
                  (cause) =>
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: options?.threadIds?.[0] ?? ThreadId.make("acp:list"),
                      cause,
                    }),
                ),
              ),
            getThreadShell: (threadId) =>
              projections
                .getThreadShell(threadId)
                .pipe(
                  Effect.mapError(
                    (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
                  ),
                ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(AgentSessionImporter.AgentSessionImporter)({
            importNativeHistory: ({ threadId, workspaceRoot }) =>
              Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
          }),
          Layer.succeed(SqlClient.SqlClient, sql),
        ),
      ),
    );
    const rpcLayer = yield* makeWsRpcLayer(
      services,
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      undefined,
      "acp-test",
    );
    const client = yield* RpcTest.makeClient(acpSessionRpcs).pipe(Effect.provide(rpcLayer));
    assert.deepEqual(
      (yield* client[WS_METHODS.serverListAcpRegistrySessions]({
        instanceId: acpInstanceId,
        projectId: acpProjectId,
      })).sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
        sessionId,
        importedThreadId,
        nativeHistoryPending,
      ]),
      [
        ["new", null, undefined],
        ["pending", pending, true],
        ["complete", complete, undefined],
        ["ran", ran, undefined],
        ["owned-session", owned, undefined],
        ["cross-project", crossProject, true],
      ],
    );
    assert.deepEqual(
      yield* client[WS_METHODS.serverImportAcpRegistrySession]({
        instanceId: acpInstanceId,
        projectId: acpProjectId,
        sessionId: "pending",
      }),
      { threadId: pending, imported: true },
    );
    assert.deepEqual(
      yield* client[WS_METHODS.serverImportAcpRegistrySession]({
        instanceId: acpInstanceId,
        projectId: acpProjectId,
        sessionId: "owned-session",
      }),
      { threadId: owned, imported: false },
    );
    assert.isTrue(
      Exit.isFailure(
        yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "owned-session",
        }).pipe(Effect.exit),
      ),
    );
    assert.deepEqual(deleted, []);
    ownerRoot = "/workspace/moved";
    assert.strictEqual(
      (yield* client[WS_METHODS.serverListAcpRegistrySessions]({
        instanceId: acpInstanceId,
        projectId: otherProjectId,
      })).sessions.find(({ sessionId }) => sessionId === "cross-project")?.nativeHistoryPending,
      true,
    );
    assert.deepEqual(
      yield* client[WS_METHODS.serverImportAcpRegistrySession]({
        instanceId: acpInstanceId,
        projectId: otherProjectId,
        sessionId: "cross-project",
      }),
      { threadId: crossProject, imported: true },
    );
    assert.deepEqual(repaired, [
      { threadId: pending, workspaceRoot: "/workspace/acp" },
      { threadId: crossProject, workspaceRoot: "/workspace/acp" },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EventSink.layer.pipe(Layer.provideMerge(acpStores)),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const scopedWorkspaceRpcs = pickRpcGroup([
  WS_METHODS.pullRequestsArtifacts,
  WS_METHODS.pullRequestsCheckLogs,
  WS_METHODS.pullRequestsRerunChecks,
  WS_METHODS.previewSetDefaultProfile,
  WS_METHODS.threadForkLatest,
  WS_METHODS.threadSendAllQueued,
  WS_METHODS.secretsStorePasted,
]);

const makeScopedWorkspaceClient = Effect.fn("test.makeScopedWorkspaceClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: unknown[],
) {
  const defaultBrowser = yield* ServerBrowser.ServerBrowser;
  const rpcLayer = yield* makeWsRpcLayer(
    Layer.mergeAll(
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: (command) =>
          command.type === "thread.fork"
            ? Effect.fail(
                new Orchestrator.OrchestratorProjectionError({
                  threadId: command.sourceThreadId,
                  cause: "Thread unavailable",
                }),
              )
            : Effect.sync(() => {
                calls.push(command);
                return { sequence: 21, storedEvents: [] };
              }),
      }),
      Layer.mock(SecretRequests.SecretRequests)({
        savePasted: ({ requestNamespace, requestKey, threadId, value }) =>
          Effect.sync(() => {
            calls.push({ requestNamespace, threadId, value });
            return "/isolated/secrets/files/" + requestKey;
          }),
      }),
      Layer.mock(PullRequestService.PullRequestService)({
        withRoutingCredential: (_, operation) => operation,
        artifacts: () =>
          Effect.succeed({
            items: [
              {
                number: 7,
                name: "report",
                type: "generic",
                author: null,
                commitSha: null,
                markdown: null,
                html: "<h1>untrusted</h1>",
                updatedAt: "new",
                body: "private",
                truncated: false,
              },
            ],
            hasNextPage: false,
          }),
        rerunChecks: ({ check }) =>
          Effect.succeed([{ name: check ?? "all", rerun: true, detail: null }]),
        checkLogs: ({ tailLines }) =>
          Effect.succeed([
            { name: "test", url: null, log: String(tailLines), detail: null, truncated: false },
          ]),
      }),
    ),
    scopes,
    {
      ...defaultBrowser,
      setDefaultProfile: (profileId) => Effect.sync(() => void calls.push({ profileId })),
    },
    "scoped-client",
  );
  return yield* RpcTest.makeClient(scopedWorkspaceRpcs).pipe(Effect.provide(rpcLayer));
});

it.effect(
  "enforces scopes, redacts pasted secrets and unrequested artifact HTML, and maps dispatch failures",
  () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const reader = yield* makeScopedWorkspaceClient([AuthOrchestrationReadScope], calls);
      const ref = {
        projectId: ProjectId.make("project"),
        host: "github.com",
        repository: "acme/web",
        number: 1,
      };
      const secretInput = { threadId: ThreadId.make("composer-draft"), value: "synthetic-value" };
      const fork = {
        commandId: CommandId.make("fork-latest"),
        threadId: ThreadId.make("source"),
        targetThreadId: ThreadId.make("target"),
      };
      const batch = {
        commandId: CommandId.make("send-all"),
        threadId: ThreadId.make("source"),
        targetRunId: RunId.make("active"),
        queuedRunIds: [RunId.make("send-first"), RunId.make("send-second")],
      };

      const expectAuthDenied = <A, E extends { readonly _tag: string }, R>(
        effect: Effect.Effect<A, E, R>,
      ) =>
        Effect.flip(effect).pipe(
          Effect.tap((err) =>
            Effect.sync(() => assert.equal(err._tag, "EnvironmentAuthorizationError")),
          ),
        );
      yield* expectAuthDenied(reader[WS_METHODS.secretsStorePasted](secretInput));
      yield* expectAuthDenied(reader[WS_METHODS.pullRequestsRerunChecks](ref));
      yield* expectAuthDenied(reader[WS_METHODS.previewSetDefaultProfile]({ profileId: null }));
      yield* expectAuthDenied(reader[WS_METHODS.threadForkLatest](fork));
      yield* expectAuthDenied(reader[WS_METHODS.threadSendAllQueued](batch));
      assert.deepEqual(calls, []);
      assert.isUndefined(
        (yield* reader[WS_METHODS.pullRequestsArtifacts]({ ...ref, page: 1 })).html,
      );
      assert.isUndefined(
        (yield* reader[WS_METHODS.pullRequestsArtifacts]({
          ...ref,
          page: 1,
          html: { number: 7, updatedAt: "old" },
        })).html,
      );
      assert.equal(
        (yield* reader[WS_METHODS.pullRequestsArtifacts]({
          ...ref,
          page: 1,
          html: { number: 7, updatedAt: "new" },
        })).html,
        "<h1>untrusted</h1>",
      );
      assert.equal((yield* reader[WS_METHODS.pullRequestsCheckLogs](ref))[0]?.log, "200");

      const operator = yield* makeScopedWorkspaceClient([AuthOrchestrationOperateScope], calls);
      const first = yield* operator[WS_METHODS.secretsStorePasted](secretInput);
      const second = yield* operator[WS_METHODS.secretsStorePasted](secretInput);
      assert.notEqual(first.file, second.file);
      assert.match(first.file, /^\/isolated\/secrets\/files\/[a-f0-9-]+$/);
      assert.deepEqual(Object.keys(first), ["file"]);
      assert.equal(
        (yield* operator[WS_METHODS.threadForkLatest](fork).pipe(Effect.flip))._tag,
        "OrchestrationV2DispatchCommandError",
      );
      assert.deepEqual(yield* operator[WS_METHODS.threadSendAllQueued](batch), { sequence: 21 });

      yield* (yield* makeScopedWorkspaceClient([AuthPreviewOperateScope], calls))[
        WS_METHODS.previewSetDefaultProfile
      ]({ profileId: null });
      assert.deepEqual(calls.at(-1), { profileId: null });
      assert.deepEqual(
        yield* (yield* makeScopedWorkspaceClient([AuthSourceControlWriteScope], calls))[
          WS_METHODS.pullRequestsRerunChecks
        ]({ ...ref, host: "bitbucket.org", repository: "acme/repo", number: 2, check: "ci" }),
        [{ name: "ci", rerun: true, detail: null }],
      );
    }).pipe(Effect.provide(layerWsRpcTest), Effect.scoped),
);

it.effect("preparing an ACP Registry agent follows the policy's allowed providers", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const makeClient = (managedPolicy?: ManagedPolicySummary) =>
      makeWsRpcLayer(
        Layer.mergeAll(
          ServerSettings.layerTest({}, managedPolicy),
          Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
            prepare: ({ agentId }) =>
              Effect.sync(() => calls.push(`prepare:${agentId}`)).pipe(
                Effect.as({
                  agentId,
                  version: "1.0.0",
                  distribution: "npx",
                  prepared: true,
                } as const),
              ),
          }),
        ),
        [AuthOrchestrationReadScope, AuthProvidersManageScope],
        undefined,
        "acp-policy-test",
      ).pipe(
        Effect.flatMap((layer) => RpcTest.makeClient(acpSessionRpcs).pipe(Effect.provide(layer))),
      );
    const policy = (...allowedDrivers: ReadonlyArray<string>): ManagedPolicySummary => ({
      organization: "Example Corp",
      lockedSettings: [],
      limits: {
        providers: {
          allowedDrivers: [
            ProviderDriverKind.make("codex"),
            ...allowedDrivers.map((d) => ProviderDriverKind.make(d)),
          ],
          lockedInstanceFields: {},
        },
      },
    });
    const refusedClient = yield* makeClient(policy());
    const refused = yield* refusedClient[WS_METHODS.serverPrepareAcpRegistryAgent]({
      agentId: "example-agent",
    }).pipe(Effect.flip);
    assert.strictEqual(
      refused._tag === "AcpRegistryOperationError" ? refused.message : refused._tag,
      "Example Corp's policy does not allow the ACP Registry provider.",
    );
    assert.deepEqual(calls, []);
    yield* (yield* makeClient(policy("acpRegistry")))[WS_METHODS.serverPrepareAcpRegistryAgent]({
      agentId: "example-agent",
    });
    yield* (yield* makeClient())[WS_METHODS.serverPrepareAcpRegistryAgent]({
      agentId: "example-agent",
    });
    assert.deepEqual(calls, ["prepare:example-agent", "prepare:example-agent"]);
  }).pipe(Effect.provide(layerWsRpcTest), Effect.scoped),
);

it.effect("a session that can only read sees a workflow run but cannot steer it", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const rpcLayer = yield* makeWsRpcLayer(
      Layer.mock(Workflows.Workflows)({
        get: (runId) =>
          Effect.succeed({
            run: {
              runId,
              workflow: "release",
              version: 1,
              title: "Release 1.2",
              status: "paused",
              detail: "build failed: exit 1",
              result: null,
              pauses: 1,
              retired: false,
              resumesAt: null,
              parentRunId: null,
              parentStep: null,
              startedAt: "2026-11-01T00:00:00.000Z",
              updatedAt: "2026-11-01T00:01:00.000Z",
              endedAt: null,
            },
            steps: [],
            references: [],
            questions: [],
          }),
        answer: () => Effect.sync(() => void calls.push("answer")),
        resume: () => Effect.sync(() => void calls.push("resume")),
        cancel: () => Effect.sync(() => void calls.push("cancel")),
      }),
      [AuthOrchestrationReadScope],
      undefined,
      "workflow-test",
    );
    const client = yield* RpcTest.makeClient(
      pickRpcGroup([
        WS_METHODS.workflowsGet,
        WS_METHODS.workflowsAnswer,
        WS_METHODS.workflowsResume,
        WS_METHODS.workflowsCancel,
      ]),
    ).pipe(Effect.provide(rpcLayer));
    assert.equal((yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" })).run.runId, "run-1");
    const refused = yield* Effect.all([
      client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "yes" }).pipe(
        Effect.flip,
      ),
      client[WS_METHODS.workflowsResume]({ runId: "run-1" }).pipe(Effect.flip),
      client[WS_METHODS.workflowsCancel]({ runId: "run-1" }).pipe(Effect.flip),
    ]);
    assert.deepEqual(
      refused.map((error) => error._tag),
      [
        "EnvironmentAuthorizationError",
        "EnvironmentAuthorizationError",
        "EnvironmentAuthorizationError",
      ],
    );
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(layerWsRpcTest), Effect.scoped),
);

const omittableShellTags = [
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
] as const;
const omittableShellRpcs = pickRpcGroup(omittableShellTags);
const omittableShellStores = Layer.mergeAll(
  EventStore.layer,
  OrchestrationEventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)));
const decodeWireThreadFamily = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadFamily),
);
const decodeWireWorktreeThreadIds = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2WorktreeThreadIds),
);
const layerOmittableShellTest = Layer.mergeAll(
  EventSink.layer.pipe(Layer.provideMerge(Layer.fresh(omittableShellStores))),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

const seedOmittableShellThread = Effect.fn("test.seedOmittableShellThread")(function* (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const parentThreadId = input.parentThreadId ?? null;
  const baseThread = makeThread(input.id, now, {
    projectId: input.projectId,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    worktreePath: input.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(`${input.id}:created`, baseThread),
  ];
  if (input.archived)
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  if (input.deleted)
    events.push({
      id: EventId.make(`${input.id}:deleted`),
      type: "thread.deleted",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, deletedAt: now },
    });
  yield* sink.write({ events });
});

const makeOmittableShellWireCaller = Effect.fn("test.makeOmittableShellWireCaller")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projectionError = (cause: unknown) =>
    new Orchestrator.OrchestratorProjectionError({
      threadId: ThreadId.make("thread:shell"),
      cause,
    });
  const rpcLayer = yield* makeWsRpcLayer(
    Layer.mergeAll(
      Layer.fresh(layerConfigSources),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        readShellSnapshot: (options) =>
          projections
            .readShellSnapshot(options)
            .pipe(Effect.mapError(projectionError), Effect.map(Effect.mapError(projectionError))),
      }),
      Layer.mock(TaskFolders.TaskFolders)({
        worktreeThreadIds: (worktreePath) =>
          projections.getThreadWorktreePaths({ includeArchived: true }).pipe(
            Effect.orDie,
            Effect.flatMap((bindings) => TaskFolders.findWorktreeThreadIds(bindings, worktreePath)),
            Effect.provide(NodeServices.layer),
          ),
      }),
      Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
      Layer.succeed(SqlClient.SqlClient, sql),
    ),
    [AuthOrchestrationReadScope],
    undefined,
    "omittable-shell-test",
  );
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));
  yield* RpcServer.make(omittableShellRpcs, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(rpcLayer),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );
  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callOmittableShellWire")(function* (
    tag: (typeof omittableShellTags)[number],
    payload: unknown,
  ) {
    yield* write(0, { _tag: "Request", id: String(nextRequestId++), tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    if (response._tag !== "Exit" || response.exit._tag !== "Success")
      return yield* Effect.die(new Error(`RPC ${tag} failed: ${JSON.stringify(response)}`));
    return response.exit.value;
  });
});

it.effect("getThreadFamily compacts active family threads and excludes archived ones", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:family-compact");
    const instanceId = ProviderInstanceId.make("codex-family-instance");
    const rootId = ThreadId.make("thread:family-root");
    const activeChildId = ThreadId.make("thread:family-active-child");
    yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
    yield* seedOmittableShellThread({
      id: activeChildId,
      projectId,
      instanceId,
      parentThreadId: rootId,
      rootThreadId: rootId,
    });
    yield* seedOmittableShellThread({
      id: ThreadId.make("thread:family-archived-child"),
      projectId,
      instanceId,
      parentThreadId: rootId,
      rootThreadId: rootId,
      archived: true,
    });
    yield* seedOmittableShellThread({
      id: ThreadId.make("thread:unrelated-root"),
      projectId,
      instanceId,
    });
    const call = yield* makeOmittableShellWireCaller();
    const plainWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
      threadId: rootId,
    })) as Record<string, unknown>;
    const compactWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
      threadId: activeChildId,
      compactShell: true,
      compactIds: true,
    })) as Record<string, unknown>;
    assert.strictEqual(compactWire.compactShell, true);
    assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);
    const compactDecoded = yield* decodeWireThreadFamily(compactWire);
    assert.deepEqual(compactDecoded, yield* decodeWireThreadFamily(plainWire));
    assert.deepEqual(
      compactDecoded.threads.map((thread) => thread.id).toSorted(),
      [activeChildId, rootId].toSorted(),
    );
  }).pipe(Effect.provide(Layer.fresh(layerOmittableShellTest)), Effect.scoped),
);

it.effect("getWorktreeThreadIds returns active and archived owners including symlink aliases", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmp = yield* fs.makeTempDirectoryScoped();
    const worktree = `${tmp}/feature`;
    const alias = `${tmp}/feature-alias`;
    yield* fs.makeDirectory(worktree);
    yield* fs.symlink(worktree, alias);
    const projectId = ProjectId.make("project:worktree-owners");
    const instanceId = ProviderInstanceId.make("codex-worktree-instance");
    const activeOwnerId = ThreadId.make("thread:worktree-active");
    const archivedOwnerId = ThreadId.make("thread:worktree-archived");
    const aliasOwnerId = ThreadId.make("thread:worktree-alias-owner");
    yield* seedOmittableShellThread({
      id: activeOwnerId,
      projectId,
      instanceId,
      worktreePath: worktree,
    });
    yield* seedOmittableShellThread({
      id: archivedOwnerId,
      projectId,
      instanceId,
      worktreePath: worktree,
      archived: true,
    });
    yield* seedOmittableShellThread({
      id: aliasOwnerId,
      projectId,
      instanceId,
      worktreePath: alias,
      archived: true,
    });
    yield* seedOmittableShellThread({
      id: ThreadId.make("thread:worktree-deleted"),
      projectId,
      instanceId,
      worktreePath: worktree,
      deleted: true,
    });
    const call = yield* makeOmittableShellWireCaller();
    const result = yield* decodeWireWorktreeThreadIds(
      yield* call(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, { worktreePath: worktree }),
    );
    assert.deepEqual(
      result.threadIds.toSorted(),
      [activeOwnerId, aliasOwnerId, archivedOwnerId].toSorted(),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(Layer.fresh(layerOmittableShellTest), NodeServices.layer)),
    Effect.scoped,
  ),
);

const serverConfigEventJsonCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigEventJson = Schema.encodeSync(serverConfigEventJsonCodec);
const decodeServerConfigEventJson = Schema.decodeUnknownSync(serverConfigEventJsonCodec);
const serverSettingsUpdateResultJsonCodec = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResultJson = Schema.encodeSync(serverSettingsUpdateResultJsonCodec);
const decodeServerSettingsUpdateResultJson = Schema.decodeUnknownSync(
  serverSettingsUpdateResultJsonCodec,
);
const compactConfigRpcs = pickRpcGroup([
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
  WS_METHODS.serverRemoveKeybinding,
]);
type CompactConfigRpcError = Rpc.ErrorExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;

const makeCompactConfigResponseHandler =
  (
    streamQueues: ReadonlyMap<
      RpcMessage.RequestId,
      Queue.Queue<ServerConfigStreamEvent, CompactConfigRpcError>
    >,
    unaryReplies: Queue.Queue<readonly [string, unknown], CompactConfigRpcError>,
  ) =>
  (
    response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
  ): Effect.Effect<void> => {
    if (response._tag === "Chunk") {
      const target = streamQueues.get(response.requestId);
      return target
        ? Effect.forEach(
            response.values,
            (event) => Queue.offer(target, event as ServerConfigStreamEvent),
            { discard: true },
          )
        : Effect.void;
    }
    if (response._tag === "Exit") {
      const target = streamQueues.get(response.requestId);
      if (target)
        return Queue.failCause(
          target,
          response.exit._tag === "Failure"
            ? response.exit.cause
            : Cause.die(new Error(`Subscription ended`)),
        ).pipe(Effect.asVoid);
      return response.exit._tag === "Success"
        ? Queue.offer(unaryReplies, [String(response.requestId), response.exit.value]).pipe(
            Effect.asVoid,
          )
        : Queue.failCause(unaryReplies, response.exit.cause).pipe(Effect.asVoid);
    }
    if (response._tag === "Defect") {
      const cause = Cause.die(response.defect);
      return Effect.forEach(streamQueues.values(), (queue) => Queue.failCause(queue, cause), {
        discard: true,
      }).pipe(Effect.andThen(Queue.failCause(unaryReplies, cause)), Effect.asVoid);
    }
    return Effect.void;
  };

const makeCompactTestProviders = (
  claudeCount = 10,
  claudeCheckedAt = "2026-11-01T00:00:00.000Z",
) => {
  const build = (
    id: string,
    count: number,
    optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
    checkedAt = "2026-11-01T00:00:00.000Z",
  ) =>
    makeTestServerProvider({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make(id),
      checkedAt,
      models: Array.from({ length: count }, (_, index) => ({
        slug: `${id}-model-${index}`,
        name: `${id} Model ${index}`,
        isCustom: false,
        capabilities: { optionDescriptors },
      })),
    });
  return [
    build(
      "claudeAgent",
      claudeCount,
      [
        makeSelectOption("effort", "Effort", ["Low", "Medium", "High", "Max"]),
        { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
        makeSelectOption("contextWindow", "Context window", ["200K", "1M"]),
      ],
      claudeCheckedAt,
    ),
    build("codex", 8, [
      makeSelectOption("reasoningEffort", "Reasoning effort", ["Low", "Medium", "High", "XHigh"]),
      makeSelectOption("serviceTier", "Service tier", ["Default", "Fast"]),
    ]),
    build("antigravity", 8, [
      makeSelectOption("thought_level", "Thinking level", ["Minimal", "Low", "Medium", "High"]),
    ]),
  ];
};

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit bytes with legacy parity and safe digest fallback",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      let currentProviders = makeCompactTestProviders();
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const providerSubscribed = yield* Queue.unbounded<void>();
      const providerPulled = yield* Queue.unbounded<void>();
      const legacyEvents = yield* Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const compactEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const mismatchedEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, unknown],
        CompactConfigRpcError
      >();
      const legacyId = RpcMessage.RequestId("legacy-config");
      const compactId = RpcMessage.RequestId("compact-config");
      const mismatchedId = RpcMessage.RequestId("mismatched-digest-config");
      const streamQueues = new Map([
        [legacyId, legacyEvents],
        [compactId, compactEvents],
        [mismatchedId, mismatchedEvents],
      ]);
      const rpcLayer = yield* makeWsRpcLayer(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => currentProviders),
          streamChanges: Stream.unwrap(
            PubSub.subscribe(providerChanges).pipe(
              Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
              Effect.map((sub) =>
                Stream.fromSubscription(sub).pipe(
                  Stream.tap(() => Queue.offer(providerPulled, undefined)),
                ),
              ),
            ),
          ),
        }),
        [AuthOrchestrationReadScope, AuthSettingsWriteScope],
        undefined,
        "compact-test",
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(Effect.provide(rpcLayer));
      type CompactConfigRequest = Extract<
        RpcMessage.FromClient<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
        { readonly _tag: "Request" }
      >;
      const req = (
        id: RpcMessage.RequestId | string,
        tag: CompactConfigRequest["tag"],
        payload: CompactConfigRequest["payload"],
      ) =>
        server.write(0, {
          _tag: "Request",
          id: typeof id === "string" ? RpcMessage.RequestId(id) : id,
          tag,
          payload,
          headers: Headers.empty,
        });
      const ackBoth = () =>
        Effect.all([
          server.write(0, { _tag: "Ack", requestId: legacyId }),
          server.write(0, { _tag: "Ack", requestId: compactId }),
          server.write(0, { _tag: "Ack", requestId: mismatchedId }),
        ]);

      yield* req(legacyId, WS_METHODS.subscribeServerConfig, {});
      yield* req(compactId, WS_METHODS.subscribeServerConfig, {
        keybindingsOverridesOnly: true,
        keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        modelCapabilityProfiles: true,
        sparseSettings: true,
        settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        providerStatusDeltas: true,
      });
      yield* req(mismatchedId, WS_METHODS.subscribeServerConfig, {
        keybindingsOverridesOnly: true,
        keybindingsDefaultsDigest: "0000000000000000",
        modelCapabilityProfiles: true,
        sparseSettings: true,
        settingsDefaultsDigest: "ffffffffffffffff",
        knownConfigDigest: "stale-config",
      });
      const legacyBootstrap = yield* Queue.take(legacyEvents);
      const compactBootstrap = yield* Queue.take(compactEvents);
      const mismatchedBootstrap = yield* Queue.take(mismatchedEvents);
      if (
        legacyBootstrap.type !== "snapshot" ||
        compactBootstrap.type !== "compactSnapshot" ||
        mismatchedBootstrap.type !== "compactSnapshot"
      )
        return yield* Effect.die(new Error("Missing bootstrap snapshots"));
      const decodedCompact = decodeServerConfigEventJson(
        JSON.parse(JSON.stringify(encodeServerConfigEventJson(compactBootstrap))),
      );
      if (decodedCompact.type !== "compactSnapshot")
        return yield* Effect.die(new Error("Expected compactSnapshot"));
      const expandedBootstrap = {
        ...expandCompactServerConfig(decodedCompact.config),
        keybindings: mergeWithDefaultKeybindings(decodedCompact.config.keybindings),
      };
      const { serverTime: _eTime, ...expandedWithoutTime } = expandedBootstrap;
      const { serverTime: _lTime, ...legacyWithoutTime } = legacyBootstrap.config;
      assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactBootstrap))),
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacyBootstrap))) * 0.3,
      );
      assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
      assert.deepEqual(mismatchedBootstrap.config.settings, legacyBootstrap.config.settings);

      const reconnectId = RpcMessage.RequestId("compact-reconnect");
      const reconnectEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      streamQueues.set(reconnectId, reconnectEvents);
      yield* req(reconnectId, WS_METHODS.subscribeServerConfig, {
        sparseSettings: true,
        settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        knownConfigDigest: serverConfigSnapshotDigest(expandedBootstrap),
      });
      const unchanged = yield* Queue.take(reconnectEvents);
      assert.equal(unchanged.type, "snapshotUnchanged");
      assert.notProperty(unchanged, "config");
      yield* server.write(0, { _tag: "Interrupt", requestId: reconnectId, interruptors: [] });
      yield* ackBoth();

      yield* req("update-compact", WS_METHODS.serverUpdateSettings, {
        patch: { enableProviderUpdateChecks: false },
        sparseResult: true,
        settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
      });
      const [, compactReplyValue] = yield* Queue.take(unaryReplies);
      const legacySettingsEvent = yield* Queue.take(legacyEvents);
      const compactSettingsEvent = yield* Queue.take(compactEvents);
      assert.equal((yield* Queue.take(mismatchedEvents)).type, "settingsUpdated");
      if (
        legacySettingsEvent.type !== "settingsUpdated" ||
        compactSettingsEvent.type !== "settingsPatched"
      )
        return yield* Effect.die(new Error("Expected settings update events"));
      assert.deepEqual(
        applyServerSettingsWirePatch(expandedBootstrap.settings, compactSettingsEvent.payload),
        legacySettingsEvent.payload.settings,
      );
      const compactReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(compactReplyValue as never),
      );
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
        legacySettingsEvent.payload.settings,
      );
      assert.isAtMost(
        Buffer.byteLength(compactReplyWire) +
          Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent))),
        (Buffer.byteLength(
          JSON.stringify(
            encodeServerSettingsUpdateResultJson(legacySettingsEvent.payload.settings),
          ),
        ) +
          Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent)))) *
          0.25,
      );
      yield* ackBoth();

      yield* req("update-mismatched", WS_METHODS.serverUpdateSettings, {
        patch: { defaultAutoPull: true },
        sparseResult: true,
        settingsDefaultsDigest: "ffffffffffffffff",
      });
      const [, fallbackReply] = yield* Queue.take(unaryReplies);
      yield* Queue.take(legacyEvents);
      yield* Queue.take(compactEvents);
      yield* Queue.take(mismatchedEvents);
      const replyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(fallbackReply as never)),
      ) as Record<string, unknown>;
      assert.isUndefined(replyWire._tag);
      assert.equal(replyWire.defaultAutoPull, true);
      yield* ackBoth();

      yield* req("upsert-kb", WS_METHODS.serverUpsertKeybinding, {
        key: "mod+d",
        command: "diff.toggle",
        when: "false",
        replace: { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
        overridesOnly: true,
        keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
      });
      yield* Queue.take(unaryReplies);
      yield* Queue.take(legacyEvents);
      const compactKbEvent = yield* Queue.take(compactEvents);
      yield* Queue.take(mismatchedEvents);
      assert.isTrue(
        compactKbEvent.type === "keybindingsUpdated" &&
          compactKbEvent.payload.overridesOnly === true &&
          mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length ===
            DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      yield* ackBoth();

      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      const updatedProviders = makeCompactTestProviders(11, "2026-11-01T00:05:00.000Z");
      currentProviders = updatedProviders;
      yield* PubSub.publish(providerChanges, updatedProviders);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const legacyProviderEvent = yield* Queue.take(legacyEvents);
      const compactProviderEvent = yield* Queue.take(compactEvents);
      if (
        legacyProviderEvent.type !== "providerStatuses" ||
        compactProviderEvent.type !== "providerStatusDeltas"
      )
        return yield* Effect.die(new Error("Expected provider status events"));
      assert.deepEqual(
        applyServerProviderDeltas(
          expandedBootstrap.providers,
          expandProviderModelCapabilities(
            compactProviderEvent.payload.providers,
            compactProviderEvent.payload.modelCapabilityProfiles,
          ),
        ),
        legacyProviderEvent.payload.providers,
      );
      for (const id of [legacyId, compactId, mismatchedId])
        yield* server.write(0, { _tag: "Interrupt", requestId: id, interruptors: [] });
    }).pipe(Effect.provide(layerWsRpcTest), Effect.scoped),
);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and strips checkpoint files",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-targeted-projection");
      const deletedThreadId = ThreadId.make("thread-targeted-deleted");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const thread = makeThread(threadId, AT, {
        projectId: ProjectId.make("project-targeted-projection"),
        title: "Targeted",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
      });
      const session = makeProviderSession(ProviderSessionId.make("session-targeted"), AT, {
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
      });
      const subagentId = NodeId.make("subagent-b");
      const scopeId = CheckpointScopeId.make("scope-root");
      const checkpoint = {
        id: CheckpointId.make("checkpoint-1"),
        threadId,
        scopeId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/che/1"),
        status: "ready" as const,
        files: [{ path: "src/index.ts", kind: "modified" as const, additions: 10, deletions: 2 }],
        capturedAt: AT,
      };
      const checkpointItem = makeTurnItem(threadId, TurnItemId.make("item-checkpoint-1"), AT, {
        type: "checkpoint",
        nodeId: NodeId.make("node-root"),
        ordinal: 2,
        checkpointId: checkpoint.id,
        scopeId,
        files: checkpoint.files,
      });
      const fullProjection: OrchestrationV2ThreadProjection = {
        ...makeEmptyThreadProjection(thread),
        subagents: [
          {
            id: subagentId,
            threadId,
            runId: RunId.make("run-1"),
            parentNodeId: NodeId.make("node-root"),
            origin: "provider_native",
            createdBy: "agent",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Second",
            title: null,
            model: null,
            result: null,
            status: "running",
            startedAt: AT,
            completedAt: null,
            updatedAt: AT,
          },
        ],
        providerSessions: [session],
        messages: [
          makeMessage(threadId, MessageId.make("msg-1"), AT, { role: "user", text: "msg" }),
        ],
        turnItems: [checkpointItem],
        checkpointScopes: [
          {
            id: scopeId,
            threadId,
            runId: null,
            nodeId: NodeId.make("node-root"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/workspace/targeted",
            createdAt: AT,
          },
        ],
        checkpoints: [checkpoint],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: checkpointItem.id,
            item: checkpointItem,
          },
        ],
      };
      const recordCalls: Array<{
        readonly fields: ReadonlyArray<string>;
        readonly filter: unknown;
      }> = [];
      let snapshotWindowCalls = 0;
      const rpcLayer = yield* makeWsRpcLayer(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: (requestedThreadId, fields, filter) =>
            Effect.sync(() => {
              recordCalls.push({ fields, filter });
              return (
                requestedThreadId === deletedThreadId
                  ? { ...fullProjection, thread: { ...thread, id: deletedThreadId, deletedAt: AT } }
                  : fullProjection
              ) as never;
            }),
          getThreadSnapshotWindow: () =>
            Effect.sync(() => {
              snapshotWindowCalls += 1;
              return {
                schemaVersion: 1,
                snapshotSequence: 1,
                projection: fullProjection,
                historyCursor: null,
                hasMoreHistory: false,
                latestLocalTurnOrdinal: null,
              };
            }),
        }),
        [AuthOrchestrationReadScope],
        undefined,
        "targeted-projection-test",
      );
      const client = yield* RpcTest.makeClient(
        pickRpcGroup([ORCHESTRATION_V2_WS_METHODS.getThreadProjection]),
      ).pipe(Effect.provide(rpcLayer));
      const expectedFilesTotal = { count: 1, additions: 10, deletions: 2 };
      const light = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["checkpoints", "subagents"],
        subagentId,
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 0);
      assert.deepEqual(light.checkpoints[0]?.files, []);
      assert.deepEqual(light.checkpoints[0]?.filesTotal, expectedFilesTotal);
      assert.deepEqual(light.messages, []);
      assert.deepEqual(recordCalls, [
        { fields: ["checkpoints", "subagents"], filter: { subagentIds: [subagentId] } },
      ]);
      assert.strictEqual(
        (yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: deletedThreadId,
          fields: [],
        }).pipe(Effect.flip))._tag,
        "OrchestrationV2GetThreadProjectionError",
      );
      const sliced = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["turnItems"],
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 1);
      assert.deepEqual(sliced.messages, []);
      assert.isTrue(
        sliced.turnItems[0]?.type === "checkpoint" &&
          sliced.turnItems[0].filesOmitted === true &&
          sliced.turnItems[0].filesTotal?.additions === 10,
      );
    }).pipe(Effect.provide(layerWsRpcTest), Effect.scoped),
);

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  GitCommandError,
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  WORKSPACE_MISSING_ERROR_CODE,
  missingWorkspaceMessage,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ComposerContext from "@cheche/shared/composerContextReferences";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  ThreadWorktreeRestore,
  layerThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import { withInlineContext } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import { layerNoTaskFolders, layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);
const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const CODEX = ProviderDriverKind.make("codex");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");

const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};

const notFoundError = (module: string, method: string, pathOrDescriptor: string) =>
  PlatformError.systemError({ _tag: "NotFound", module, method, pathOrDescriptor });

const layerTurnPositions = TurnItemPositionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerWorktreeLocation = (worktreesDir?: string, baseDir?: string) =>
  Layer.mergeAll(
    worktreesDir === undefined ? Path.layer : NodePath.layer,
    NodeCrypto.layer,
    Layer.effect(
      ServerConfig.ServerConfig,
      ServerConfig.ServerConfig.pipe(
        Effect.map((cfg) => ({
          ...cfg,
          worktreesDir: worktreesDir ?? managedWorktreesDir,
          stateDir: "/tmp/provider-turn-start-state",
          ...(baseDir === undefined ? {} : { baseDir }),
        })),
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "turn-start-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
    ServerSettings.layerTest(),
  );

const layerGitAndProject = (opts: {
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly workspaceRoot?: string;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly updateWorktreeSubmodules?: GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"];
}) =>
  Layer.mergeAll(
    opts.gitWorkflow === undefined
      ? Layer.effect(
          GitWorkflow.GitWorkflowService,
          Effect.map(GitWorkflow.GitWorkflowService, (real) => ({
            ...real,
            pruneWorktrees: () => Effect.void,
            listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
            createWorktree: opts.createWorktree ?? (() => Effect.succeed({} as never)),
            updateWorktreeSubmodules: opts.updateWorktreeSubmodules ?? (() => Effect.void),
          })),
        ).pipe(Layer.provide(ProviderTurnStartServiceTestkit.layer))
      : Layer.succeed(GitWorkflow.GitWorkflowService, opts.gitWorkflow),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) => ({
        ...real,
        getById: () =>
          Effect.succeedSome({
            workspaceRoot: opts.workspaceRoot ?? "/tmp/native-account-project",
          } as never),
      })),
    ).pipe(Layer.provide(ProviderTurnStartServiceTestkit.layer)),
  );

const makeRestoreLayer = (opts: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly baseDir?: string;
  readonly workspaceRoot?: string;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
}) =>
  layerThreadWorktreeRestore.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoTaskFolders,
        layerGitAndProject({
          workspaceRoot: opts.workspaceRoot ?? "/tmp/provider-turn-start-project",
          ...(opts.createWorktree === undefined ? {} : { createWorktree: opts.createWorktree }),
        }),
      ),
    ),
    Layer.provide(layerWorktreeLocation(undefined, opts.baseDir)),
    Layer.provide(Layer.succeed(FileSystem.FileSystem, opts.fileSystem)),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
  );

const makeTurnStartContext = (projection: OrchestrationV2ThreadProjection) => ({
  ...projection,
  routableSubagents: (projection.subagents ?? [])
    .filter((s) => s.origin === "provider_native" && s.status === "completed")
    .map(({ childThreadId, providerThreadId }) => ({ childThreadId, providerThreadId })),
  hasConversation: projection.messages.some(
    (m) =>
      m.role === "user" && (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
  ),
});

const makeBaseLayerInfra = (prefix: string) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
    Layer.provide(layerPlatform),
  );
  const layerSettings = ServerSettings.layerTest();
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
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerInstances = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Layer.provide(
      Layer.merge(ModelManifest.layerTest, SecretResolver.layer.pipe(Layer.provide(layerSettings))),
    ),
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
  return {
    layerPlatform,
    layerDb,
    layerConfig,
    layerSettings,
    layerStores,
    layerEventSink,
    layerGit,
    layerVcs,
    layerInstances,
    layerCheckpointService,
  };
};

function makeHarness(input: {
  readonly text?: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly startNativeTurn?: boolean;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly openFailure?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterV2Error;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly missingWorktree?: { readonly realPaths?: Record<string, string> };
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly supersededTurn?: boolean;
  };
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const events: Array<OrchestrationV2DomainEvent> = [];
  const threadId = ThreadId.make("thread-turn-start");
  const runId = RunId.make("run-turn-start");
  const rootNodeId = NodeId.make("root-turn-start");
  const attemptId = RunAttemptId.make("attempt-turn-start");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-turn-start");
  const messageId = MessageId.make("message-turn-start");
  const baseRun: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: CODEX,
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef:
      input.resumeFailure !== undefined
        ? { driver: CODEX, nativeId: "native-resume-thread", strength: "strong" }
        : null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const baseMsg: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text ?? "Continue",
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-turn-start"),
      runtimeMode: input.sideChat?.threadRuntimeMode ?? "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...baseRun,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      baseRun,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ANTIGRAVITY,
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ANTIGRAVITY,
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [baseMsg],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/turn-start",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };

  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: CODEX,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const makeParentTurn = (ordinal: number, rId: RunId) => {
    const attId = RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`);
    return {
      attempt: {
        ...projection.attempts[0]!,
        id: attId,
        runId: rId,
        providerThreadId: parentProviderThread.id,
        status: "completed" as const,
      },
      turn: {
        id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
        providerThreadId: parentProviderThread.id,
        nodeId: rootNodeId,
        runAttemptId: attId,
        nativeTurnRef: {
          driver: CODEX,
          nativeId: `side-chat-parent-native-turn-${ordinal}`,
          strength: "strong" as const,
        },
        ordinal,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      },
    };
  };
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [makeParentTurn(1, parentRunId), makeParentTurn(2, parentRolledBackRunId)];
  const parentRecords: OrchestrationV2ThreadProjection = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...baseRun,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status: "completed",
        completedAt: now,
      },
      {
        ...baseRun,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back",
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...baseRun,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };

  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...baseRun,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              baseRun,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
    if (input.sideChat.unsentResume) {
      const origMsgId = MessageId.make("original-unsent-message");
      projection = {
        ...projection,
        runs: [
          {
            ...baseRun,
            id: RunId.make("stopped-run"),
            manualContinuationOfRunId: undefined,
            userMessageId: origMsgId,
            status: "interrupted",
            ordinal: 1,
          },
          ...projection.runs,
        ],
        messages: [{ ...baseMsg, id: origMsgId, text: "Original request" }, ...projection.messages],
      };
    }
    if (input.sideChat.acceptedResume) {
      const acceptedId = RunAttemptId.make("accepted-original");
      projection = {
        ...projection,
        attempts: [
          ...projection.attempts,
          {
            ...projection.attempts[0]!,
            id: acceptedId,
            runId: RunId.make("stopped-run"),
            providerThreadId: oldProviderThreadId,
            status: "interrupted",
          },
        ],
        providerTurns: [
          ...projection.providerTurns,
          {
            id: ProviderTurnId.make("accepted-original-turn"),
            runAttemptId: acceptedId,
            providerThreadId: oldProviderThreadId,
            nodeId: rootNodeId,
            ordinal: 1,
            nativeTurnRef: null,
            status: "interrupted",
            startedAt: now,
            completedAt: now,
          },
        ],
      };
    }
  }

  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const prevRunId = RunId.make("previous-failed-run");
    const prevAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const isSuperseded = input.previousTurn.supersededTurn === true;
    projection = {
      ...projection,
      attempts: [
        {
          id: prevAttemptId,
          runId: prevRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: isSuperseded ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(isSuperseded
          ? [
              {
                id: steeredAttemptId,
                runId: prevRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...baseRun,
          id: prevRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId: NodeId.make(isSuperseded ? "previous-steered-root" : "previous-root"),
          activeAttemptId: isSuperseded ? steeredAttemptId : prevAttemptId,
          completedAt: now,
        },
        baseRun,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: CODEX,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        ...(isSuperseded
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: prevAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }

  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    input.previousTurn.liveSession !== false;
  let worktreeExists = input.missingWorktree === undefined;
  const realPaths = input.missingWorktree?.realPaths ?? {
    [managedWorktreesDir]: managedWorktreesDir,
    [`${managedWorktreesDir}/project`]: `${managedWorktreesDir}/project`,
  };
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };

  const interruptTurn = vi.fn((req: ProviderAdapter.ProviderAdapterV2InterruptInput) => {
    expect(req.providerTurnId).toBe(previousTurnId);
    if (input.previousTurn?.interruptFailure) {
      return Effect.fail(
        new ProviderAdapter.ProviderAdapterInterruptError({
          driver: CODEX,
          providerThreadId,
          providerTurnId: req.providerTurnId,
          cause: "interrupt failed",
        }),
      );
    }
    providerBusy = false;
    return Effect.void;
  });
  const providerSession = {
    id: providerSessionId,
    driver: CODEX,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/turn-start",
    model: null,
    capabilities: {
      ...CodexProviderCapabilitiesV2,
      threads: {
        ...CodexProviderCapabilitiesV2.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilitiesV2.threads.canForkWhileSourceRunning,
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: { driver: CODEX, nativeId: "side-chat-native", strength: "strong" as const },
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.void);
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const open = vi.fn(() => {
    if (input.sideChat !== undefined || input.startNativeTurn) {
      return Effect.succeed({
        driver: CODEX,
        providerSession,
        ensureThread: () => Effect.succeed(sideChatThread),
        resumeThread: () => Effect.succeed(sideChatThread),
        forkThread,
        startTurn,
        resumeTurn: input.nativeResumeUnsupported
          ? undefined
          : (i: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
              startTurn(ProviderAdapter.resumeTurnInput(i)),
      } as never);
    }
    if (input.resumeFailure !== undefined) {
      return Effect.succeed({
        driver: CODEX,
        providerSession,
        resumeThread: () => Effect.fail(input.resumeFailure!),
        ensureThread: fallbackEnsureThread,
      } as never);
    }
    if ("openFailure" in input) {
      return Effect.fail(
        new ProviderSessionManager.ProviderSessionOpenError({
          instanceId: newInstanceId,
          providerSessionId,
          cause: input.openFailure,
        }),
      );
    }
    if (input.failReadsAfterRunning || input.previousTurn !== undefined) {
      return Effect.succeed({
        driver: CODEX,
        providerSession,
        ensureThread: () => Effect.succeed(providerThread),
        resumeThread: () => Effect.succeed(projection.providerThreads[0]),
      } as never);
    }
    return Effect.die(new Error("A local command must not open a native session."));
  });
  const startRootRun = vi.fn<
    (
      runInput: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined || input.startNativeTurn
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning ||
          input.previousTurn !== undefined ||
          input.missingWorktree !== undefined
        ? Effect.suspend(() =>
            providerBusy
              ? Effect.die(new Error("Previous provider turn still running."))
              : Effect.void,
          )
        : Effect.die(new Error("A local command must not start a native turn.")),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      Effect.sync(() => {
        const current = projection.runs.find((c) => c.id === runId);
        const committed =
          current !== undefined &&
          current.activeAttemptId === activeAttemptId &&
          current.status === expectedStatus;
        if (committed) {
          for (const event of incoming) {
            expect(isDomainEvent(event)).toBe(true);
            events.push(event);
            projection = ProjectionStore.applyToProjection(projection, event);
          }
        }
        return { committed, storedEvents: [] };
      }),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning && projection.runs.find((c) => c.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "db unavailable" }),
        )
      : Effect.void,
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.sync(() => {
      worktreeExists = true;
      return {} as never;
    }),
  );
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const tryHandlePromptCommand = vi.fn(() => Effect.succeed(input.missingWorktree === undefined));
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/turn-start",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const getTurnStartContext = vi.fn(() => Effect.succeed(makeTurnStartContext(projection)));

  const {
    layerPlatform,
    layerConfig: layerBaseConfig,
    layerSettings,
    layerStores,
    layerEventSink: layerEventSinkBase,
    layerGit,
    layerInstances,
    layerCheckpointService,
  } = makeBaseLayerInfra("turn-start-base-");
  const layerIngestor = ProviderEventIngestor.layer.pipe(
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
  const layerSessionManagerBase = ProviderSessionManager.layerWithOptions({
    configureMcp: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSinkBase, layerStores))),
        ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
          Layer.provide(Layer.merge(layerInstances, ModelManifest.layerTest)),
        ),
        layerEventSinkBase,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpSessionRegistryTestkit.layer,
        layerIngestor,
        layerStores,
        ProviderInstallationGate.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(layerPlatform),
  );
  const layerRunExecutionBase = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        PreviewAgentActivity.layer,
        layerCheckpointService,
        layerEventSinkBase,
        IdAllocator.layer,
        layerIngestor,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provide(layerSettings),
  );
  const layerAuthBase = ProviderAuthService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerInstances, layerStores, layerSessionManagerBase)),
  );
  const layerRestoreBase = layerThreadWorktreeRestore.pipe(
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerBaseConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );

  const layer = Layer.fresh(
    ProviderTurnStart.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            ContextHandoffService.ContextHandoffServiceV2,
            Effect.map(ContextHandoffService.ContextHandoffServiceV2, (real) => ({
              ...real,
              prepareProviderHandoff: (handoff) =>
                Effect.succeed({
                  ...handoff,
                  id: ContextHandoffId.make(
                    input.startNativeTurn ? "retry-context" : "side-chat-fork-context",
                  ),
                  createdByProviderInstanceId: handoff.toProviderInstanceId,
                  status: "ready",
                  summaryMessageId: null,
                  summaryText: "PARENT_HISTORY",
                  updatedAt: handoff.createdAt,
                }),
            })),
          ).pipe(Layer.provide(ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)))),
          Layer.effect(
            EventSink.EventSinkV2,
            Effect.map(EventSink.EventSinkV2, (real) => ({
              ...real,
              writeIfRunCurrent,
              write: ({ events: incoming }) =>
                Effect.sync(() => {
                  for (const event of incoming) {
                    events.push(event);
                    projection = ProjectionStore.applyToProjection(projection, event);
                  }
                  return [];
                }),
            })),
          ).pipe(Layer.provide(layerEventSinkBase)),
          IdAllocator.layer,
          layerTurnPositions,
          Layer.effect(
            ProjectSetupScriptRunner.ProjectSetupScriptRunner,
            Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) => ({
              ...real,
              runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
            })),
          ).pipe(Layer.provide(ProviderTurnStartServiceTestkit.layer)),
          Layer.effect(
            ThreadWorktreeRestore,
            Effect.map(ThreadWorktreeRestore, (real) => ({
              ...real,
              markSetupPending,
              setupDone,
              runSetupOnce: (_path, setup) => setup,
              pendingSetup: () =>
                Effect.sync(() => {
                  if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
                  recreatedBeforeDispatch.pending = false;
                  return {
                    project: {
                      workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                    } as never,
                    worktreePath: input.worktreePath,
                  };
                }),
            })),
          ).pipe(Layer.provide(layerRestoreBase)),
          layerNoTaskFolders,
          layerGitAndProject({
            ...(input.gitWorkflow === undefined ? {} : { gitWorkflow: input.gitWorkflow }),
            ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
            createWorktree,
          }),
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
              ...real,
              getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((r) => r.id)),
              getHandoffItems: (id) =>
                Effect.succeed((id === parentThreadId ? parentRecords : projection).turnItems),
              getThreadRecords,
              getTurnStartContext,
              getTurnItem: () => Effect.succeed(null),
              getInheritedBackgroundTurnItems: (params) =>
                input.missingWorktree !== undefined
                  ? Effect.fail(
                      new ProjectionStore.ProjectionStoreReadError({
                        threadId,
                        cause: "simulated failure",
                      }),
                    )
                  : Effect.as(
                      failReadIfRunning,
                      RunExecutionService.selectInheritedBackgroundTurnItems({
                        threadId: params.threadId,
                        currentProviderThreadId: params.currentProviderThreadId,
                        currentRunOrdinal: params.currentRunOrdinal,
                        runs: projection.runs,
                        turnItems: projection.turnItems,
                      }),
                    ),
              getThread: () => Effect.as(failReadIfRunning, projection.thread),
              getRun: (_tId, id) =>
                Effect.as(
                  failReadIfRunning,
                  projection.runs.find((c) => c.id === id),
                ),
              getTurnStartHistory: (_id, runIds) =>
                Effect.succeed(
                  projection.turnItems.filter((item) => item.runId && runIds?.includes(item.runId)),
                ),
            })),
          ).pipe(Layer.provide(layerStores)),
          Layer.effect(
            ProviderSessionManager.ProviderSessionManagerV2,
            Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (real) => ({
              ...real,
              open,
              get: () =>
                Effect.succeed(
                  input.previousTurn?.liveSession === false
                    ? Option.none()
                    : Option.some({
                        driver: CODEX,
                        providerSessionId,
                        interruptTurn,
                      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
                ),
            })),
          ).pipe(Layer.provide(layerSessionManagerBase)),
          Layer.effect(
            ProviderAuthService.ProviderAuthService,
            Effect.map(ProviderAuthService.ProviderAuthService, (real) => ({
              ...real,
              tryHandlePromptCommand,
            })),
          ).pipe(Layer.provide(layerAuthBase)),
          Layer.effect(
            RunExecutionService.RunExecutionServiceV2,
            Effect.map(RunExecutionService.RunExecutionServiceV2, (real) => ({
              ...real,
              startRootRun,
              forkBaseline: () => Effect.succeed(Effect.void),
            })),
          ).pipe(Layer.provide(layerRunExecutionBase)),
          Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
            runStarted: () => Effect.void,
            turnCompleted: () => Effect.void,
            runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
          }),
          Layer.succeed(RuntimePolicy.RuntimePolicyV2, { resolve: resolveRuntimePolicy }),
        ),
      ),
      Layer.provide(layerWorktreeLocation(input.worktreesDir)),
      Layer.provide(
        input.fileSystem === undefined
          ? FileSystem.layerNoop({
              exists: () => Effect.succeed(worktreeExists),
              realPath: (target: string) => {
                const resolved = realPaths[normalize(target)];
                return resolved === undefined
                  ? Effect.fail(notFoundError("FileSystem", "realPath", target))
                  : Effect.succeed(resolved);
              },
            })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
      ),
      Layer.provide(layerPlatform),
      Layer.orDie,
    ),
  );
  const runStart = (willRetry?: boolean) =>
    Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        ...(willRetry ? { willRetry: true } : {}),
      });
    }).pipe(Effect.provide(layer));
  return {
    layer,
    settledRuns,
    events,
    attemptId,
    oldInstanceId,
    getThreadRecords,
    getTurnStartContext,
    resolveRuntimePolicy,
    createWorktree,
    markSetupPending,
    setupDone,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    interruptTurn,
    tryHandlePromptCommand,
    projection: () => projection,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    start: runStart(false),
    startWithRetry: runStart(true),
  };
}

function layerStartEffectWorker(harness: ReturnType<typeof makeHarness>) {
  const {
    layerPlatform,
    layerConfig,
    layerSettings,
    layerDb,
    layerStores,
    layerEventSink,
    layerVcs,
    layerGit,
    layerInstances,
    layerCheckpointService,
  } = makeBaseLayerInfra("turn-start-wk-");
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
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerPlatform),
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
  const layerFinalization = RunFinalizationService.layer.pipe(
    Layer.provide(
      Layer.merge(
        CheckpointCaptureService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerCheckpointService,
              layerEventSink,
              IdAllocator.layer,
              layerStores,
              ThreadCommandExecutor.layer,
            ),
          ),
        ),
        layerStores,
      ),
    ),
  );
  const layerRollback = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerCheckpointService,
        layerEventSink,
        IdAllocator.layer,
        layerRuntime,
        layerRuntimePolicy,
        ProviderTurnStartServiceTestkit.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );
  const layerTurnControl = ProviderTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerEventSink, McpAppModelContext.layerEmpty, layerStores, layerRuntime),
    ),
  );
  const layerRuntimeRequests = RuntimeRequestService.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerRuntime)),
  );
  const layerThreadTitles = ThreadTitleRegenerationService.layer.pipe(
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
  const executor = Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        layerRuntime,
        layerTurnControl,
        layerFinalization,
        layerRollback,
        layerRuntimeRequests,
        layerThreadTitles,
        layerStores,
        layerSettings,
      ),
    ),
  );
  return EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
    Layer.provideMerge(Layer.merge(executor, layerStores)),
    Layer.provide(layerInstances),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
    Layer.orDie,
  );
}

effectIt.effect.each([
  {
    label: "<managed>/<repo>/<branch>",
    worktreePath: `${managedWorktreesDir}/project/feature-restore`,
    recreated: true,
  },
  {
    label: "the real path of a symlinked managed folder",
    worktreePath: "/real-worktrees/project/feature-restore",
    realPaths: { [managedWorktreesDir]: "/real-worktrees", "/real-worktrees": "/real-worktrees" },
    recreated: true,
  },
  {
    label: "a symlink inside the managed folder that leads out",
    worktreePath: `${managedWorktreesDir}/project/hooks`,
    realPaths: {
      [managedWorktreesDir]: managedWorktreesDir,
      [`${managedWorktreesDir}/project`]: "/tmp/provider-turn-start-project/.git",
    },
    recreated: false,
  },
  {
    label: "a folder nested below a worktree",
    worktreePath: `${managedWorktreesDir}/project/feature-restore/link/hooks`,
    recreated: false,
  },
  {
    label: "'..' out of the managed folder",
    worktreePath: `${managedWorktreesDir}/project/../../outside`,
    recreated: false,
  },
])("recreates a missing worktree only at the managed location: $label", (input) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      worktreePath: input.worktreePath,
      workspaceRoot: "/tmp/provider-turn-start-project",
      missingWorktree: input.realPaths === undefined ? {} : { realPaths: input.realPaths },
    });
    yield* Effect.flip(harness.startWithRetry);
    expect(harness.createWorktree).toHaveBeenCalledTimes(input.recreated ? 1 : 0);
  }),
);

effectIt.effect("restores a missing worktree before a send only under the workspace lease", () =>
  Effect.gen(function* () {
    const exists = vi.fn(() => Effect.succeed(false));
    const createWorktree = vi.fn(() => Effect.succeed({} as never));
    const files = new Set<string>();
    const fs = FileSystem.makeNoop({
      exists: (target) => (files.has(target) ? Effect.succeed(true) : exists()),
      realPath: (target) => Effect.succeed(normalize(target)),
      makeDirectory: () => Effect.void,
      writeFileString: (target) => Effect.sync(() => void files.add(target)),
      remove: (target) =>
        files.delete(target)
          ? Effect.void
          : Effect.fail(notFoundError("FileSystem", "remove", target)),
    });
    const layer = makeRestoreLayer({ fileSystem: fs, createWorktree });
    const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
    const projectId = ProjectId.make("project_send_restore_lease");
    const { restore } = yield* ThreadWorktreeRestore.pipe(Effect.provide(layer));
    yield* withWorkspaceLease(
      worktreePath,
      Effect.gen(function* () {
        const restoring = yield* restore({
          id: ThreadId.make("thread_send_restore_lease"),
          projectId,
          worktreePath,
          branch: "feature/restore",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        expect(exists).not.toHaveBeenCalled();
        return restoring;
      }),
    ).pipe(Effect.flatMap(Fiber.join));
    expect(createWorktree).toHaveBeenCalledTimes(1);
    const { pendingSetup, setupDone } = yield* ThreadWorktreeRestore.pipe(Effect.provide(layer));
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }),
);

effectIt.effect("hands a checkout left by a failed recreate to the next restore for setup", () => {
  const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
  let checkedOut = false;
  const markers = new Set<string>();
  const createWorktree = vi.fn(() => {
    checkedOut = true;
    return Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: "/tmp/provider-turn-start-project",
        detail: "post-checkout hook failed",
      }),
    );
  });
  const fs = FileSystem.makeNoop({
    exists: (target) =>
      Effect.sync(() => (target.startsWith(worktreePath) ? checkedOut : markers.has(target))),
    realPath: (target) => Effect.succeed(normalize(target)),
    readFileString: (target) => Effect.fail(notFoundError("FileSystem", "readFileString", target)),
    makeDirectory: () => Effect.void,
    writeFileString: (target) => Effect.sync(() => void markers.add(target)),
    remove: (target) => Effect.sync(() => void markers.delete(target)),
  });
  return Effect.gen(function* () {
    const { restore, pendingSetup, setupDone } = yield* ThreadWorktreeRestore;
    const projectId = ProjectId.make("project_failed_hook_restore");
    const retry = {
      id: ThreadId.make("thread_failed_hook_restore"),
      projectId,
      worktreePath,
      branch: "feature/restore",
    };
    expect((yield* restore(retry).pipe(Effect.flip))._tag).toBe("WorktreeRecreateError");
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
    yield* restore(retry);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    yield* restore(retry);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(Effect.provide(makeRestoreLayer({ fileSystem: fs, createWorktree })));
});

effectIt.effect.each([
  { label: "directly in the scratch root", folder: "/tmp/che-home/scratch/notes", recreated: true },
  {
    label: "in another project",
    folder: "/tmp/elsewhere/notes",
    workspaceRoot: "/tmp/elsewhere",
    recreated: false,
  },
])("recreates a pruned No project folder only $label", (input) => {
  const makeDirectory = vi.fn(() => Effect.void);
  const fs = FileSystem.makeNoop({
    exists: () => Effect.succeed(false),
    realPath: (t) => Effect.succeed(t),
    makeDirectory,
  });
  return Effect.gen(function* () {
    const { restore } = yield* ThreadWorktreeRestore;
    yield* restore({
      id: ThreadId.make("thread_scratch_restore"),
      projectId: ProjectId.make("project_scratch_restore"),
      worktreePath: input.folder,
      branch: null,
    });
    expect(makeDirectory).toHaveBeenCalledTimes(input.recreated ? 1 : 0);
  }).pipe(
    Effect.provide(
      makeRestoreLayer({
        fileSystem: fs,
        baseDir: "/tmp/che-home",
        workspaceRoot: input.workspaceRoot ?? "/tmp/che-home/scratch",
      }),
    ),
  );
});

effectIt.effect(
  "settles an exhausted start effect without claiming an external turn stopped",
  () => {
    const harness = makeHarness({ missingProviderSession: true });
    const proj = harness.projection();
    const prevAttempt = {
      ...proj.attempts[0]!,
      id: RunAttemptId.make("superseded-attempt"),
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
    };
    const externalTurn = {
      id: ProviderTurnId.make("still-running-provider-turn"),
      providerThreadId: proj.providerThreads[0]!.id,
      nodeId: prevAttempt.rootNodeId,
      runAttemptId: prevAttempt.id,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: proj.updatedAt,
      completedAt: null,
    };
    harness.setProjection({
      ...proj,
      attempts: [
        prevAttempt,
        { ...proj.attempts[0]!, attemptOrdinal: 2, reason: "steering_restart" },
      ],
      providerTurns: [externalTurn],
    });
    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const run = harness.projection().runs.at(-1)!;
      yield* outbox.enqueue([
        {
          id: "effect:failed-start",
          commandId: CommandId.make("command:failed-start"),
          threadId: run.threadId,
          request: { type: "provider-turn.start", runId: run.id },
        },
      ]);
      const stored = outbox.get("effect:failed-start").pipe(Effect.map(Option.getOrThrow));
      expect(yield* worker.drain()).toBe(1);
      expect(yield* stored).toMatchObject({ status: "pending", attemptCount: 1 });
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      const after = yield* stored;
      expect(after).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems).toMatchObject([{ type: "error", status: "failed" }]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.projection().providerTurns).toEqual([externalTurn]);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect(
  "recovers the local or newest pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-recreate-repo-" });
      const workspaceRoot = path.join(root, "project");
      const originRoot = path.join(root, "origin.git");
      const publishRoot = path.join(root, "publish.git");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fs.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.worktreeRecovery", cwd, args })
          .pipe(Effect.map((r) => r.stdout.trim()));
      const cfg = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fs.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      const newerTip = yield* git(workspaceRoot, [
        "commit-tree",
        `${threadTip}^{tree}`,
        "-p",
        threadTip,
        "-m",
        "newer",
      ]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "project.txt"), "new project code");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);
      const cases = {
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        "pushed-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        "pushed-newer-primary": {
          tip: newerTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      } as const;
      for (const scenario of Object.keys(cases) as Array<keyof typeof cases>) {
        const expected = cases[scenario];
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${baseTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-newer-primary") {
          yield* git(workspaceRoot, ["push", "origin", `${newerTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["remote", "remove", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `+${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "detached-no-remote")
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        yield* fs.remove(worktreePath, { recursive: true });
        if (scenario === "leftover")
          yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
        if (scenario !== "retained" && scenario !== "leftover") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        const harness = makeHarness({
          workspaceRoot,
          worktreePath,
          worktreesDir,
          fileSystem: fs,
          gitWorkflow,
          failReadsAfterRunning: true,
        });
        const origOpen = harness.open.getMockImplementation()!;
        harness.open.mockImplementation(() =>
          Effect.gen(function* () {
            expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
            expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(expected.tip);
            for (const file of ["thread.txt", "project.txt"]) {
              expect(yield* fs.exists(path.join(worktreePath, file))).toBe(file === expected.file);
            }
            expect(yield* cfg("merge")).toBe(
              expected.upstream === null ? "" : "refs/heads/feature/restore",
            );
            if (expected.upstream !== null) {
              expect(
                yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
              ).toBe(expected.upstream);
            }
            expect(yield* cfg("che-merge-base")).toBe(expected.base);
            return yield* origOpen();
          }).pipe(Effect.orDie),
        );
        yield* harness.start;
        expect(harness.open).toHaveBeenCalledOnce();
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
      }
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.effect("leaves a managed worktree folder without .git that holds user files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-leftover-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    yield* fs.writeFileString(path.join(worktreePath, "notes.md"), "keep me");
    const harness = makeHarness({
      worktreePath,
      worktreesDir,
      fileSystem: fs,
      failReadsAfterRunning: true,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(yield* fs.readFileString(path.join(worktreePath, "notes.md"))).toBe("keep me");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each([
  { async: false, exitCode: 0 },
  { async: false, exitCode: 1 },
  { async: true, exitCode: 0 },
])("restored setup respects async=$async, exitCode=$exitCode", (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-restore-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const started = yield* Deferred.make<void>();
    const done = yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
    const observed = yield* Deferred.make<void>();
    const harness = makeHarness({
      worktreesDir,
      worktreePath,
      fileSystem: fs,
      failReadsAfterRunning: true,
      runSetup: () =>
        withWorkspaceLease(worktreePath, Deferred.succeed(started, undefined)).pipe(
          Effect.as({
            status: "started",
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "setup",
            terminalId: "setup-test",
            cwd: worktreePath,
            async: input.async,
            completion: Deferred.await(done).pipe(
              Effect.tap(() => Deferred.succeed(observed, undefined)),
            ),
          }),
        ),
    });
    harness.createWorktree.mockImplementation(() =>
      fs
        .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
        .pipe(Effect.as({} as never), Effect.orDie),
    );
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    if (input.async) yield* Fiber.join(startup);
    else expect(harness.open).not.toHaveBeenCalled();
    yield* Deferred.succeed(done, { exitCode: input.exitCode, durationMs: 0 });
    yield* Deferred.await(observed);
    yield* Fiber.join(startup);
    const failed = !input.async && input.exitCode !== 0;
    expect(harness.markSetupPending).toHaveBeenCalledWith(worktreePath);
    expect(harness.setupDone).toHaveBeenCalledTimes(failed ? 0 : 1);
    expect(harness.open).toHaveBeenCalledTimes(failed ? 0 : 1);
    expect(harness.projection().runs.at(-1)?.status).toBe(failed ? "failed" : "running");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect("runs setup for a worktree a send recreated before dispatch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-sent-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fs.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeHarness({
      worktreesDir,
      worktreePath,
      fileSystem: fs,
      failReadsAfterRunning: true,
      recreatedBeforeDispatch: true,
      runSetup,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(runSetup).toHaveBeenCalledWith(expect.objectContaining({ worktreePath }));
    expect(harness.open).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "preserves recreation interrupts and retries, then fails the final attempt before provider start",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-recreate-failure-" });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const harness = makeHarness({
        worktreesDir,
        worktreePath,
        fileSystem: fs,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementationOnce(() => Effect.interrupt);
      harness.createWorktree.mockImplementation(() =>
        Effect.fail(
          new GitCommandError({
            operation: "worktree-add",
            command: "git worktree add",
            cwd: "/tmp/native-account-project",
            detail: "fatal: private git diagnostic",
          }),
        ),
      );
      const interrupted = yield* Effect.exit(harness.start);
      expect(interrupted._tag === "Failure" && Cause.hasInterruptsOnly(interrupted.cause)).toBe(
        true,
      );
      expect(harness.events).toEqual([]);
      const retry = yield* Effect.result(harness.startWithRetry);
      expect(retry).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderTurnStartError" } });
      expect(harness.events).toEqual([]);
      yield* harness.start;
      expect(harness.createWorktree).toHaveBeenCalledTimes(3);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          failure: {
            code: WORKSPACE_MISSING_ERROR_CODE,
            message: missingWorkspaceMessage(worktreePath),
          },
        },
      ]);
      expect(JSON.stringify(harness.events)).not.toContain("private git diagnostic");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect.each([
  {
    name: "an abandoned failed turn",
    previousTurn: { runStatus: "failed" as const, turnStatus: "running" as const },
  },
  {
    name: "a running turn on a superseded attempt",
    previousTurn: {
      runStatus: "interrupted" as const,
      turnStatus: "running" as const,
      supersededTurn: true,
    },
  },
])("recovers $name before continuing its native conversation", ({ previousTurn }) =>
  Effect.gen(function* () {
    const harness = makeHarness({ previousTurn });
    yield* harness.start;
    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(
      harness
        .projection()
        .providerTurns.find((t) => t.id === ProviderTurnId.make("previous-provider-turn")),
    ).toMatchObject({ status: "interrupted", completedAt: expect.anything() });
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    expect(harness.startRootRun).toHaveBeenCalledOnce();
  }),
);

const ran = { status: "completed", checkpoint: "ready" };
const removed = { status: "cancelled", checkpoint: null };
const steeredInto = (ordinal: number) => ({ ...removed, steeredInto: `run-${ordinal}` });
effectIt.effect.each([
  { label: "a queued message steered into it", runs: [ran, steeredInto(1)], source: 1 },
  { label: "a removed queued message", runs: [ran, removed], source: undefined },
  { label: "a queued message that ran", runs: [ran, ran], source: undefined },
  {
    label: "a message steered into the starting run",
    runs: [ran, steeredInto(3)],
    source: undefined,
  },
  {
    label: "a turn whose checkpoint was not captured",
    runs: [{ ...ran, checkpoint: "error" }, steeredInto(1)],
    source: undefined,
  },
  {
    label: "a failed run",
    runs: [{ ...ran, status: "failed" }, steeredInto(1)],
    source: undefined,
  },
])("starts a turn from the last turn's checkpoint after $label", (input) =>
  Effect.gen(function* () {
    const ordinal = input.runs.length + 1;
    const runs = [
      ...input.runs.map((r, i) => ({
        ...r,
        id: `run-${i + 1}`,
        userMessageId: `message-${i + 1}`,
        ordinal: i + 1,
        checkpointId: r.checkpoint === null ? null : `checkpoint-${i + 1}`,
      })),
      {
        id: `run-${ordinal}`,
        userMessageId: "message-starting",
        ordinal,
        status: "starting",
        checkpoint: null,
        checkpointId: null,
      },
    ];
    const source = yield* ProviderTurnStart.findBaselineSourceOrdinal(
      runs as unknown as Parameters<typeof ProviderTurnStart.findBaselineSourceOrdinal>[0],
      { ordinal },
      (messageId) => {
        const queued = runs.find((r) => r.userMessageId === messageId);
        return Effect.succeed(
          queued !== undefined && "steeredInto" in queued
            ? ({
                type: "user_message",
                inputIntent: "promoted_queued_to_steer",
                runId: queued.steeredInto,
              } as OrchestrationV2TurnItem)
            : null,
        );
      },
      (checkpointId) => {
        const owner = runs.find((r) => r.checkpointId === checkpointId);
        return Effect.succeed({
          checkpoints:
            owner === undefined
              ? []
              : [
                  {
                    id: checkpointId,
                    runId: owner.id,
                    appRunOrdinal: owner.ordinal,
                    status: owner.checkpoint,
                  } as OrchestrationV2Checkpoint,
                ],
        });
      },
    );
    expect(source).toBe(input.source);
  }),
);

effectIt.effect("sends new steering text when restarting a manual continuation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      text: "New steering instruction",
      manualContinuation: true,
      steeringRestart: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("New steering instruction");
    expect(harness.startRootRun.mock.calls[0]?.[0].resume).toBe(false);
  }),
);

effectIt.effect("refuses unsupported resume instead of manufacturing a user prompt", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      text: "",
      manualContinuation: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn).not.toHaveBeenCalled();
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(harness.projection().turnItems).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "error" })]),
    );
  }),
);

effectIt.effect.each([
  { contextRun: "current", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "failed", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "", unsentResume: true },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    acceptedResume: true,
  },
  {
    contextRun: "current",
    threadRuntimeMode: "approval-required",
    runtimeMode: "approval-required",
    context: "SIDE_CHAT_CONTEXT",
  },
] as const)(
  "sends side chat context inline once, for the first turn that reaches the provider: %j",
  ({ runtimeMode, context, ...sideChat }) =>
    Effect.gen(function* () {
      const harness = makeHarness({ text: "", manualContinuation: true, sideChat });
      yield* harness.start;
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ runtimeMode }) }),
      );
      const resendsOriginal = "unsentResume" in sideChat && !("acceptedResume" in sideChat);
      const texts = harness.startTurn.mock.calls.map(([turn]) => turn.message.text);
      expect(texts).toHaveLength(1);
      if (resendsOriginal || context === "") {
        expect(texts[0]).toBe(
          withInlineContext(context, resendsOriginal ? "Original request" : ""),
        );
      } else {
        const prefix = withInlineContext(context, "");
        expect(texts[0]?.startsWith(prefix)).toBe(true);
        expect(texts[0]?.slice(prefix.length).trim()).not.toBe("");
      }
      expect(harness.startTurn.mock.calls[0]?.[0].resume === true).toBe(
        context === "" && !resendsOriginal,
      );
      expect(harness.projection().contextHandoffs).toMatchObject([
        {
          id: "side-chat-context",
          toProviderThreadId: "new-provider-thread",
          delivery: { nativeThreadId: "side-chat-native", status: "inline" },
        },
      ]);
    }),
);

effectIt.effect.each([
  {
    nativeForkFrom: "idle",
    canForkWhileSourceRunning: false,
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: true,
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: false,
    forks: false,
    transferStatus: "resolved_portable",
    handoffIds: ["side-chat-fork-context"],
  },
] as const)(
  "runs a planned native side chat fork when parent is $nativeForkFrom and canFork=$canForkWhileSourceRunning",
  ({ nativeForkFrom, canForkWhileSourceRunning, forks, transferStatus, handoffIds }) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        text: "What is the main thread doing?",
        sideChat: { contextRun: "current", nativeForkFrom },
        canForkWhileSourceRunning,
      });
      yield* harness.start;
      expect(harness.forkThread).toHaveBeenCalledTimes(forks ? 1 : 0);
      expect(harness.forkThread.mock.calls[0]?.[0].sourceProviderTurns?.map((t) => t.id)).toEqual(
        forks ? ["side-chat-parent-turn-1"] : undefined,
      );
      expect(harness.projection().contextTransfers).toMatchObject([
        { id: "side-chat-fork", status: transferStatus },
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text.includes("PARENT_HISTORY")).toBe(
        !forks,
      );
      expect(harness.projection().providerThreads[0]?.handoffIds).toEqual(handoffIds);
    }),
);

effectIt.effect.each([
  { runStatus: "failed", turnStatus: "completed" },
  { runStatus: "failed", turnStatus: "running", liveSession: false },
] as const)("continues without interrupting when recovery does not apply: %j", (previousTurn) =>
  Effect.gen(function* () {
    const harness = makeHarness({ previousTurn });
    yield* harness.start;
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
  }),
);

effectIt.effect("leaves delegated children to their own runs when the parent starts a turn", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });
    const proj = harness.projection();
    const child = (origin: "provider_native" | "app_owned") => ({
      id: NodeId.make(`node:${origin}`),
      threadId: proj.thread.id,
      runId: proj.runs[0]!.id,
      parentNodeId: NodeId.make(`node:${origin}:parent`),
      origin,
      createdBy: "agent" as const,
      driver: CODEX,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: ProviderThreadId.make(`provider-thread:${origin}`),
      childThreadId: ThreadId.make(`thread:${origin}`),
      nativeTaskRef: null,
      prompt: "work",
      title: null,
      model: null,
      status: "completed" as const,
      result: "done",
      startedAt: null,
      completedAt: null,
      updatedAt: proj.updatedAt,
    });
    harness.setProjection({ ...proj, subagents: [child("provider_native"), child("app_owned")] });
    yield* harness.start;
    expect(harness.startRootRun.mock.calls[0]?.[0]).toMatchObject({
      relatedThreadIds: [ThreadId.make("thread:provider_native")],
      relatedProviderThreadIds: [ProviderThreadId.make("provider-thread:provider_native")],
    });
  }),
);

effectIt.effect("does not start another turn when abandoned-turn cleanup fails", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      previousTurn: { runStatus: "failed", turnStatus: "running", interruptFailure: true },
    });
    yield* harness.start;
    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-start-" });
      const worktreePath = path.join(root, "project", "worktree");
      yield* fs.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        worktreePath,
        worktreesDir: root,
        fileSystem: fs,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        fs
          .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
          .pipe(Effect.as({} as never), Effect.orDie),
      );
      const origOpen = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.gen(function* () {
          expect(yield* fs.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* origOpen();
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          else expect(harness.projection().runs.at(-1)?.status).toBe("running");
          yield* fs.remove(worktreePath, { recursive: true, force: true });
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          { cwd: "/tmp/native-account-project", refName: "feature/restore", path: worktreePath },
          expect.anything(),
        );
      }
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ cwd: worktreePath }) }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
effectIt.effect.each([
  {
    overlap: "project checkout",
    restorePath: "/tmp/native-account-project",
    worktreePath: undefined,
  },
  {
    overlap: "subdirectory inside restoring checkout",
    restorePath: "/tmp/restore-overlap/checkout",
    worktreePath: "/tmp/restore-overlap/checkout/packages/app",
  },
] as const)(
  "does not start provider work in $overlap until the restore finishes",
  ({ restorePath, worktreePath }) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const release = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const fs = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        realPath: (c) => Effect.succeed(c),
      });
      const harness = makeHarness({
        ...(worktreePath === undefined ? {} : { worktreePath }),
        fileSystem: fs,
        failReadsAfterRunning: true,
      });
      const origOpen = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.sync(() => void order.push("opened")).pipe(Effect.andThen(origOpen())),
      );
      const restore = yield* withCheckpointRestoreReservation(
        fs,
        yield* Path.Path,
        restorePath,
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.sync(() => void order.push("restored"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(restore);
      yield* Fiber.join(startup);
      expect(order).toEqual(["restored", "opened"]);
    }).pipe(Effect.provide(Path.layer)),
);

effectIt.effect("reads current startup state after waiting for the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-fresh-state";
    const release = yield* Deferred.make<void>();
    const readEntered = yield* Deferred.make<void>();
    const harness = makeHarness({ worktreePath, failReadsAfterRunning: true });
    harness.getThreadRecords.mockImplementationOnce(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(harness.projection())),
    );
    const holder = yield* withWorkspaceLease(worktreePath, Deferred.await(release)).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(readEntered);
    expect(harness.getTurnStartContext).not.toHaveBeenCalled();
    harness.setProjection({
      ...harness.projection(),
      runs: harness.projection().runs.map((r) => ({ ...r, status: "running" })),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(startup);
    expect(harness.open).not.toHaveBeenCalled();
  }),
);

// regression: #15784 superseded provider startups kept running
effectIt.effect.each([
  { boundary: "policy resolution", loss: "replaced" },
  { boundary: "session opening", loss: "interrupted" },
])("does not continue startup when $loss during $boundary", ({ boundary, loss }) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const gate = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const harness = makeHarness({});
    const pt = harness.projection().providerThreads[0]!;
    const ensureThread = vi.fn(() => Effect.succeed(pt));
    harness.open.mockReturnValue(
      (boundary === "session opening" ? gate : Effect.void).pipe(
        Effect.as({
          driver: CODEX,
          ensureThread,
          resumeThread: ensureThread,
          forkThread: ensureThread,
        } as never),
      ),
    );
    if (boundary === "policy resolution")
      harness.resolveRuntimePolicy.mockReturnValue(
        gate.pipe(Effect.as({ cwd: "/tmp/turn-start" } as never)),
      );
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(entered);
    const current = harness.projection();
    const replacementId = RunAttemptId.make("replacement-attempt");
    const updated = {
      ...current,
      runs: current.runs.map((r) =>
        loss === "replaced"
          ? { ...r, activeAttemptId: replacementId }
          : { ...r, status: "interrupted" as const, completedAt: current.updatedAt },
      ),
      attempts:
        loss === "replaced"
          ? [...current.attempts, { ...current.attempts[0]!, id: replacementId, attemptOrdinal: 2 }]
          : current.attempts,
    };
    harness.setProjection(updated);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(startup);
    expect(ensureThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection()).toEqual(updated);
  }),
);

effectIt.effect("starts another provider in the same checkout while a turn is pending", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-shared-checkout";
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = makeHarness({ worktreePath, failReadsAfterRunning: true });
    const second = makeHarness({ worktreePath, failReadsAfterRunning: true });
    first.startRootRun.mockImplementation(() =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    const pending = yield* first.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(entered);
    yield* second.start;
    expect(second.startRootRun).toHaveBeenCalledOnce();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(pending);
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ openFailure: new Error("DESCRIPTION is not valid ACP JSON") });
    yield* harness.start;
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ activeAttemptId: harness.attemptId, expectedStatus: "starting" }),
    );
    expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: { class: "provider_error", message: "DESCRIPTION is not valid ACP JSON" },
      },
    ]);
  }),
);

effectIt.effect("leaves the run starting when a session-open failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ openFailure: new Error("provider session rejected") });
    expect((yield* harness.startWithRetry.pipe(Effect.flip))._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("fails the run without a retry when the provider needs sign-in", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ANTIGRAVITY,
        providerSessionId: ProviderSessionId.make("new-provider-session"),
        requiresSignIn: true,
      }),
    });
    yield* harness.startWithRetry;
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      { type: "error", status: "failed", failure: { class: "provider_error" } },
    ]);
  }),
);

effectIt.effect("settles setup/model errors on attempt 1; retries AcpTransportError", () =>
  Effect.gen(function* () {
    const open = (cause: unknown) =>
      makeHarness({
        openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: ANTIGRAVITY,
          providerSessionId: ProviderSessionId.make("s"),
          cause,
        }),
      });
    const ag = ProviderInstanceId.make("ag");
    const setup = new ProviderSetupError({ instanceId: ag, operation: "openSession", detail: "x" });
    for (const cause of [
      { _tag: "AcpModelSelectionError", model: "gemini-removed", message: "Model rejected." },
      setup,
      new EffectAcpErrors.AcpTransportError({ detail: setup.detail, cause: setup }),
    ]) {
      const h = open(cause);
      yield* h.startWithRetry;
      expect([h.projection().runs.at(-1)?.status, h.settledRuns]).toEqual(["failed", ["failed"]]);
    }
    const inv = EffectAcpErrors.AcpRequestError.invalidParams("Unknown model ID: x");
    const t = open(new EffectAcpErrors.AcpTransportError({ detail: "Catalog.", cause: inv }));
    const err = yield* t.startWithRetry.pipe(Effect.flip);
    const status = t.projection().runs.at(-1)?.status;
    expect([err._tag, status]).toEqual(["ProviderTurnStartError", "starting"]);
    expect(t.writeIfRunCurrent).not.toHaveBeenCalled();
  }),
);

effectIt.effect("fails the run instead of replacing a native thread another client holds", () =>
  Effect.gen(function* () {
    const detail = "This conversation is open in another Codex client.";
    const harness = makeHarness({
      resumeFailure: new ProviderAdapter.ProviderAdapterThreadInUseError({
        driver: CODEX,
        providerThreadId: ProviderThreadId.make("new-provider-thread"),
        detail,
        cause: new Error("active writer"),
      }),
    });
    yield* harness.start;
    expect(harness.fallbackEnsureThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().providerThreads.at(-1)?.nativeThreadRef?.nativeId).toBe(
      "native-resume-thread",
    );
    expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(harness.projection().turnItems).toMatchObject([
      { type: "error", failure: { class: "provider_error", message: detail } },
    ]);
  }),
);

effectIt.effect("projects an unhandled slash command once for the auth check and delivery", () =>
  Effect.gen(function* () {
    const text = "/review [example](che-context://v1/file/ref)";
    const harness = makeHarness({ text, startNativeTurn: true });
    harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
    using project = vi.spyOn(ComposerContext, "projectComposerContextForProvider");
    yield* harness.start;
    const sent = harness.startTurn.mock.calls[0]?.[0].message.text;
    expect(sent).toContain("[File: example; ref=ref]");
    expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith(
      expect.objectContaining({ text: sent }),
    );
    expect(project).toHaveBeenCalledOnce();
  }),
);

effectIt.effect(
  "signs out the existing native provider before opening the newly selected provider",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness({ text: "/logout", previousNativeSession: true });
      yield* harness.start;
      yield* harness.start;
      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("completed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "command_execution", status: "completed" },
      ]);
      expect(
        harness.projection().providerThreads.find((t) => t.id === "new-provider-thread")?.status,
      ).toBe("not_loaded");
    }),
);

effectIt.effect.each([
  { name: "an agent", createdBy: "agent" as const },
  { name: "a scheduled task", scheduledTaskId: ScheduledTaskId.make("task") },
])("does not let $name sign a provider out", ({ name: _name, ...sender }) =>
  Effect.gen(function* () {
    const harness = makeHarness({ text: "/logout", previousNativeSession: true, ...sender });
    yield* harness.start;
    expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sentByPerson: false }),
    );
  }),
);

effectIt.effect.each([
  "failed",
  "completed",
  "budget",
  "limit",
  "stopped handoff",
  "stopped retry",
] as const)(
  "reserves and validates only unanswered files on provider switches and retries (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const stopped = scenario === "stopped handoff" || scenario === "stopped retry";
      const harness = makeHarness({ previousNativeSession: true, startNativeTurn: true });
      const prev = harness.projection();
      const target = prev.runs[1]!;
      const source = {
        ...prev.runs[0]!,
        ...(scenario === "stopped retry"
          ? {
              providerThreadId: target.providerThreadId,
              providerInstanceId: target.providerInstanceId,
            }
          : {}),
        status: stopped ? "interrupted" : scenario === "completed" ? "completed" : "failed",
        userMessageId: MessageId.make("voice-note"),
      } as const;
      const audio = {
        type: "file" as const,
        id: "voice-id",
        name: "voice.webm",
        mimeType: "audio/webm",
        sizeBytes: 1200,
      };
      const count =
        scenario === "budget" ? 22 : scenario === "limit" ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS : 1;
      const files = Array.from({ length: count }, (_, i) => ({ ...audio, id: `voice-${i}` }));
      const current =
        scenario === "limit" || scenario === "budget"
          ? [
              { ...files[0]!, name: "newer.webm" },
              { ...audio, id: "current" },
            ]
          : [];
      const message = {
        ...prev.messages[0]!,
        id: source.userMessageId,
        runId: source.id,
        text: "Transcribe this",
        attachments: files,
      };
      const note: OrchestrationV2TurnItem = {
        id: TurnItemId.make("voice-item"),
        type: "user_message",
        inputIntent: stopped ? "promoted_queued_to_steer" : "turn_start",
        messageId: message.id,
        threadId: source.threadId,
        runId: source.id,
        providerThreadId: source.providerThreadId,
        providerTurnId: null,
        nodeId: null,
        parentItemId: null,
        nativeItemRef: null,
        status: stopped ? "cancelled" : "completed",
        ordinal: 1,
        title: null,
        createdBy: "user",
        creationSource: "web",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        text: message.text,
        attachments: message.attachments,
      };
      harness.setProjection({
        ...prev,
        runs: [source, target],
        messages: [message, { ...prev.messages[0]!, attachments: current }],
        turnItems: [note, { ...note, id: TurnItemId.make("same-note-retry"), ordinal: 2 }],
        contextHandoffs:
          scenario === "stopped retry"
            ? []
            : [
                {
                  id: ContextHandoffId.make("switch"),
                  threadId: target.threadId,
                  transferId: null,
                  targetRunId: target.id,
                  fromProviderThreadIds: [source.providerThreadId!],
                  toProviderThreadId: target.providerThreadId!,
                  coveredRunOrdinals: { from: 1, to: 1 },
                  strategy: "full_thread_summary",
                  status: "ready",
                  summaryMessageId: null,
                  summaryText: "Handoff".repeat(1000),
                  createdByProviderInstanceId: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
      });
      yield* harness.start;
      if (scenario === "limit") {
        expect(harness.startTurn).not.toHaveBeenCalled();
        expect(harness.events).toContainEqual(
          expect.objectContaining({
            type: "turn-item.updated",
            payload: expect.objectContaining({ type: "error" }),
          }),
        );
        return;
      }
      const sent = harness.startTurn.mock.calls[0]?.[0].message;
      expect(sent?.attachments).toEqual(
        stopped || scenario === "completed"
          ? []
          : scenario === "budget"
            ? [...files.slice(1), ...current]
            : files,
      );
      expect(sent?.text.includes("HandoffHandoff")).toBe(
        scenario !== "budget" && scenario !== "stopped retry",
      );
    }),
);

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  missingWorkspaceMessage,
  type McpServerProjectOverrides,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2TurnItem,
  type Project,
  type ProviderSessionId,
  type ServerSettings as ServerSettingsType,
  type ThreadToolOverrides,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@cheche/provider-core/server/failure";
import type * as McpProviderSession from "@cheche/provider-core/server/mcpSession";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  CodexProviderCapabilitiesV2,
  normalizeCodexThreadLoadModelSelection,
} from "./Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerDb = SqlitePersistence.layerMemory;
const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerDb),
);
const layerSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(layerStores, layerDb)));
const layerInstances = ProviderInstanceRegistry.layer<never>({ drivers: [], configMap: {} }).pipe(
  Layer.provide(SecretResolver.layer.pipe(Layer.provide(ServerSettings.layerTest()))),
);
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "psm-git-" })),
);
const isReleaseStatus = (e: OrchestrationV2DomainEvent) =>
  e.type === "provider-session.updated" &&
  (e.payload.status === "stopped" || e.payload.status === "error");
const wrapEventSink = (
  transform: (d: EventSink.EventSinkV2["Service"]) => EventSink.EventSinkV2["Service"],
) =>
  Layer.effect(EventSink.EventSinkV2, Effect.map(EventSink.EventSinkV2, transform)).pipe(
    Layer.provide(layerSink),
  );
const layerFailingReleaseSink = wrapEventSink((d) =>
  EventSink.EventSinkV2.of({
    ...d,
    write: (i) =>
      i.events.some(isReleaseStatus)
        ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: i.events.length }))
        : d.write(i),
  }),
);
interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session">;
  readonly failures: Queue.Queue<void>;
}
const layerFlakyReleaseSink = (f: FlakyReleaseWrites) =>
  wrapEventSink((d) =>
    EventSink.EventSinkV2.of({
      ...d,
      write: (i) =>
        Ref.get(f.failing).pipe(
          Effect.flatMap((m) =>
            m !== "none" && i.events.some(isReleaseStatus)
              ? Queue.offer(f.failures, undefined).pipe(
                  Effect.andThen(Effect.die(new Error("simulated commit failure"))),
                )
              : d.write(i),
          ),
        ),
    }),
  );
const layerPausingAttachSink = (p: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  wrapEventSink((d) =>
    EventSink.EventSinkV2.of({
      ...d,
      write: (i) =>
        i.events.some((e) => e.type === "provider-session.attached")
          ? Ref.getAndSet(p.armed, false).pipe(
              Effect.flatMap((a) =>
                a
                  ? Deferred.succeed(p.paused, undefined).pipe(Effect.andThen(Effect.never))
                  : d.write(i),
              ),
            )
          : d.write(i),
    }),
  );
const layerReleaseRecordedSink = (recorded: Deferred.Deferred<void>) =>
  wrapEventSink((d) =>
    EventSink.EventSinkV2.of({
      ...d,
      write: (i) =>
        d
          .write(i)
          .pipe(
            Effect.tap(() =>
              i.events.some(isReleaseStatus) ? Deferred.succeed(recorded, undefined) : Effect.void,
            ),
          ),
    }),
  );
const layerPausingReleaseSink = (p: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  wrapEventSink((d) =>
    EventSink.EventSinkV2.of({
      ...d,
      write: (i) =>
        i.events.some(isReleaseStatus)
          ? Deferred.succeed(p.paused, undefined).pipe(
              Effect.flatMap((first) => (first ? Deferred.await(p.resume) : Effect.void)),
              Effect.andThen(d.write(i)),
            )
          : d.write(i),
    }),
  );
const layerRecordingMcpGateway = (revoked: Array<string>) =>
  Layer.effect(
    McpGateway.McpGateway,
    Effect.map(McpGateway.McpGateway, (real) => ({
      ...real,
      route: (i) => Effect.succeed(i.tools),
      forgetThread: () => Effect.void,
      revokeCredential: (id) => Effect.sync(() => void revoked.push(id)),
    })),
  ).pipe(
    Layer.provide(
      McpGateway.layer.pipe(
        Layer.provide(McpClientOAuth.layer),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "psm-mcp-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
const layerPortDiscovery = (
  listening: Ref.Ref<ReadonlySet<ThreadId>>,
  probes: Queue.Queue<boolean>,
) =>
  Layer.effect(
    PortScanner.PortDiscovery,
    Effect.map(PortScanner.PortDiscovery, (real) => ({
      ...real,
      trackAgent: () => () => undefined,
      hasAgentServerForThreads: (ids) =>
        Ref.get(listening).pipe(
          Effect.map((a) => [...ids].some((id) => a.has(id))),
          Effect.tap((found) => Queue.offer(probes, found)),
        ),
    })),
  ).pipe(
    Layer.provide(
      PortScanner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ProcessRunner.layer,
            BackgroundPolicy.layer.pipe(
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                HostPowerMonitor.layer.pipe(Layer.provide(DesktopTelemetryReceiver.layerTest())),
              ),
            ),
            FetchHttpClient.layer,
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.orDie,
  );

const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};
interface TestState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}
const emptyState: TestState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};
const CODEX = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;
const unimplemented = (detail: string) =>
  Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver: CODEX, detail }));

const makeProviderSession = (
  providerSessionId: ProviderSessionId,
  now: DateTime.Utc,
  capabilities?: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderSession => ({
  id: providerSessionId,
  driver: CODEX,
  providerInstanceId: modelSelection.instanceId,
  status: "ready",
  cwd: process.cwd(),
  model: "gpt-5.4",
  capabilities: capabilities ?? CodexProviderCapabilitiesV2,
  createdAt: now,
  updatedAt: now,
  lastError: null,
});
const makeThreadEvent = Effect.fnUntraced(function* (input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  const projectId =
    input.projectId ?? (yield* input.idAllocator.allocate.project({ fixtureName: "psm" }));
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId,
    title: "PSM",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.idAllocator.derive.providerThread({
      driver: CODEX,
      nativeThreadId: "native-thread",
    }),
    lineage:
      input.delegatedBy === undefined
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
        : {
            parentThreadId: input.delegatedBy,
            relationshipToParent: "subagent",
            rootThreadId: input.delegatedBy,
          },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
  };
  return {
    id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
    type: "thread.created" as const,
    threadId: input.threadId,
    occurredAt: input.now,
    payload: thread,
  };
});
const makeProviderThread = (
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
  now: DateTime.Utc,
  nativeThreadId = "native-thread",
): OrchestrationV2ProviderThread => ({
  id: idAllocator.derive.providerThread({ driver: CODEX, nativeThreadId }),
  driver: CODEX,
  providerInstanceId: modelSelection.instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: CODEX, nativeId: nativeThreadId, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});
const startSimpleTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  threadId: ThreadId,
  providerThread: OrchestrationV2ProviderThread,
  ordinal = 1,
  opts?: {
    readonly selection?: ModelSelection;
    readonly text?: string;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
  },
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const runId = ids.derive.run({ threadId, ordinal });
  return yield* runtime.startTurn({
    appThread: (yield* projections.getThreadProjection(threadId)).thread,
    threadId,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
    rootNodeId: ids.derive.rootNode({ runId }),
    providerThread,
    message: {
      createdBy: opts?.createdBy ?? "user",
      creationSource: opts?.creationSource ?? "web",
      messageId: yield* ids.allocate.message({ threadId, ordinal }),
      text: opts?.text ?? "turn",
      attachments: [],
    },
    modelSelection: opts?.selection ?? modelSelection,
    runtimePolicy,
  });
});
const offerTerminal = (
  state: Ref.Ref<TestState>,
  providerSessionId: ProviderSessionId,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  nativeTurnId: string,
  runOrdinal = 1,
) =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
    yield* Queue.offer(queue, {
      type: "turn.terminal",
      driver: CODEX,
      providerThreadId,
      providerTurnId: ids.derive.providerTurn({ driver: CODEX, nativeTurnId }),
      runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
  });
const makeRunCreated = (
  id: OrchestrationV2DomainEvent["id"],
  runId: ReturnType<IdAllocator.IdAllocatorV2["Service"]["derive"]["run"]>,
  threadId: ThreadId,
  rootNodeId: NodeId | null,
  providerThreadId: OrchestrationV2ProviderThread["id"] | null,
  userMessageId: MessageId,
  status: "running" | "completed",
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id,
  type: "run.created",
  threadId,
  runId,
  ...(rootNodeId === null ? {} : { nodeId: rootNodeId }),
  driver: CODEX,
  occurredAt: now,
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId,
    userMessageId,
    rootNodeId,
    activeAttemptId: null,
    status,
    ...(status === "running" ? { queuePosition: null } : {}),
    requestedAt: now,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  },
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-psm")),
  getDescriptor: Effect.die(new Error("unused")),
});
const layerMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

interface AdapterOpts {
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (s: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: () => Effect.Effect<void>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly interruptTurn?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly retired?: Deferred.Deferred<void>;
  readonly sessionRetirement?: ProviderAdapter.ProviderSessionRetirement;
}
const makeAdapter = Effect.fnUntraced(function* (state: Ref.Ref<TestState>, opts: AdapterOpts) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (c) => ({ ...c, closeCount: c.closeCount + 1 })).pipe(
      Effect.andThen(opts.unloads === undefined ? Effect.void : Queue.offer(opts.unloads, "close")),
    ),
  );
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: modelSelection.instanceId,
    driver: CODEX,
    getCapabilities: () => Effect.succeed(opts.capabilities ?? CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (opts.spawnBeforeOpen) yield* countClose;
        const recordMcp = () =>
          opts.mcpConfigs === undefined
            ? Effect.void
            : mcpSessions
                .read(input.threadId)
                .pipe(Effect.flatMap((cfg) => Ref.update(opts.mcpConfigs!, (cs) => [...cs, cfg])));
        if (opts.spawnBeforeOpen) yield* recordMcp();
        if (opts.beforeOpen !== undefined) yield* opts.beforeOpen();
        if (!opts.spawnBeforeOpen) yield* recordMcp();
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession(input.providerSessionId, now, opts.capabilities),
          ...(opts.startupPhase === undefined ? {} : { startupPhase: opts.startupPhase }),
        };
        yield* Ref.update(state, (c) => {
          const eventQueues = new Map(c.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return { ...c, openCount: c.openCount + 1, eventQueues };
        });
        if (!opts.spawnBeforeOpen) yield* countClose;
        return {
          instanceId: modelSelection.instanceId,
          driver: CODEX,
          providerSessionId: input.providerSessionId,
          ...(opts.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: opts.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          events: opts.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((e) =>
                  Effect.sync(() => {
                    if (e.type === "provider_session.updated") session = e.providerSession;
                  }),
                ),
                Stream.ensuring(
                  opts.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(opts.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(opts.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(opts.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: opts.canResumeAfterRestart }),
          ...(opts.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: opts.runtimeIdleTimeoutMs }),
          ...(opts.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: opts.hasPendingBackgroundWork }),
          ensureThread: () => unimplemented("ensureThread unused"),
          resumeThread: (i) =>
            Ref.update(state, (c) => ({ ...c, resumeCount: c.resumeCount + 1 })).pipe(
              Effect.as(i.providerThread),
            ),
          startTurn: () => opts.startTurn ?? Effect.void,
          resumeTurn: () => opts.startTurn ?? Effect.void,
          compactThread: () => opts.startTurn ?? Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (c) => ({ ...c, interruptCount: c.interruptCount + 1 })).pipe(
              Effect.andThen(opts.interruptTurn ?? Effect.void),
            ),
          unloadThread: ({ providerThread, archive }) =>
            Ref.update(state, (c) => ({
              ...c,
              unloadedNativeThreadIds: [
                ...c.unloadedNativeThreadIds,
                providerThread.nativeThreadRef?.nativeId ?? "",
              ],
            })).pipe(
              Effect.andThen(
                opts.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      opts.unloads,
                      `${archive ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive ? (opts.archive ?? Effect.void) : Effect.void),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("unused"),
          rollbackThread: () => unimplemented("unused"),
          forkThread: () => unimplemented("unused"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

interface LayerTestOpts extends AdapterOpts {
  readonly state: Ref.Ref<TestState>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
}
const layerTest = (opts: LayerTestOpts) => {
  const sink =
    opts.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseSink(opts.flakyReleaseWrites)
      : opts.pauseAttachWrite !== undefined
        ? layerPausingAttachSink(opts.pauseAttachWrite)
        : opts.failReleaseEventWrites
          ? layerFailingReleaseSink
          : opts.releaseRecorded !== undefined
            ? layerReleaseRecordedSink(opts.releaseRecorded)
            : opts.pauseReleaseStatusWrite !== undefined
              ? layerPausingReleaseSink(opts.pauseReleaseStatusWrite)
              : layerSink;
  const registry = Layer.unwrap(
    makeAdapter(opts.state, opts).pipe(
      Effect.map((a) =>
        ProviderAdapterRegistry.layerSingle({
          ...a,
          ...(opts.retired === undefined ? {} : { retired: Deferred.await(opts.retired) }),
          ...(opts.sessionRetirement === undefined
            ? {}
            : { sessionRetirement: Effect.succeed(opts.sessionRetirement) }),
        }),
      ),
    ),
  );
  const ingestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerInstances,
        sink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        layerGit,
      ),
    ),
  );
  const baseDeps = Layer.mergeAll(
    registry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
    CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(sink, layerStores))),
    sink,
    IdAllocator.layer,
    ingestor,
    layerMcpRegistry,
    layerStores,
    ProviderInstallationGate.layer,
    ThreadCommandExecutor.layer,
  );
  const deps = Layer.mergeAll(
    baseDeps,
    opts.serverSettingsLayer ?? Layer.empty,
    opts.projectServiceLayer ?? Layer.empty,
    opts.portDiscoveryLayer ?? Layer.empty,
  );
  return Layer.mergeAll(
    layerDb,
    layerStores,
    sink,
    EffectOutbox.layer.pipe(Layer.provide(layerDb)),
    IdAllocator.layer,
    layerMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    ProviderSessionManager.layerWithOptions({
      ...(opts.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: opts.idleTimeoutMs }),
      ...(opts.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: opts.maxIdlePinMs }),
    }).pipe(Layer.provide(deps)),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
};

const makeBrowserProject = (id: ProjectId): Project => ({
  id,
  title: "Browser",
  workspaceRoot: process.cwd(),
  repositoryIdentity: null,
  faviconPath: null,
  projectIcon: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});
const runAccessScenario = (input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly projectExists?: boolean;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
}) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-psm-access");
    const threadId = ThreadId.make("thread-psm-access");
    const layerProject = Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) => ({
        ...real,
        getById: (id) =>
          Effect.succeed(
            input.projectExists === false ? Option.none() : Option.some(makeBrowserProject(id)),
          ),
      })),
    ).pipe(
      Layer.provide(
        ProjectService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ProjectStore.layer,
              ProjectionStore.layer,
              layerSink,
              IdAllocator.layer,
              LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerSink)),
              ThreadCommandExecutor.layer,
              WorkspacePaths.layer,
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
              ServerSettings.layerTest(),
              ServerConfig.layerTest(process.cwd(), { prefix: "psm-project-" }),
            ),
          ),
          Layer.provide(Layer.mergeAll(layerDb, NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Layer.orDie,
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadEvent({
            idAllocator: ids,
            threadId,
            now: yield* DateTime.now,
            projectId,
          }),
        ],
      });
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          projectServiceLayer: layerProject,
          serverSettingsLayer: ServerSettings.layerTest({
            enableAgentBrowserAccess: input.enableAgentBrowserAccess,
            ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
            ...(input.enableAgentDeviceAccess === undefined
              ? {}
              : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
            ...(input.enableDeviceSupport === undefined
              ? {}
              : { enableDeviceSupport: input.enableDeviceSupport }),
            projectSettingsOverrides: {
              [projectId]: {
                enableAgentBrowserAccess: input.projectOverride,
                ...(input.deviceOverride === undefined
                  ? {}
                  : { enableAgentDeviceAccess: input.deviceOverride }),
                ...(input.projectMcpServers === undefined
                  ? {}
                  : { mcpServers: input.projectMcpServers }),
              },
            },
          }),
        }),
      ),
    );
    return (yield* Ref.get(mcpConfigs))[0];
  });

const makePendingRequest = Effect.fnUntraced(function* (input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}) {
  const requestId = yield* input.idAllocator.allocate.runtimeRequest({
    driver: CODEX,
    nativeRequestId: "pending-approval",
  });
  const nodeId = input.idAllocator.derive.approvalNode({ requestId });
  const node = {
    id: nodeId,
    threadId: input.threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "approval_request" as const,
    status: "waiting" as const,
    countsForRun: false,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: requestId,
    checkpointScopeId: null,
    startedAt: input.now,
    completedAt: null,
  };
  const request = {
    id: requestId,
    nodeId,
    providerTurnId: null,
    nativeRequestRef: { driver: CODEX, nativeId: "pending-approval", strength: "strong" as const },
    kind: "command" as const,
    status: "pending" as const,
    responseCapability: { type: "live" as const, providerSessionId: input.providerSessionId },
    createdAt: input.now,
    resolvedAt: null,
  };
  const turnItem = {
    id: input.idAllocator.derive.approvalTurnItem({ requestId }),
    threadId: input.threadId,
    runId: null,
    nodeId,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting" as const,
    title: null,
    startedAt: input.now,
    completedAt: null,
    updatedAt: input.now,
    type: "approval_request" as const,
    requestId,
    requestKind: "command" as const,
  };
  const ev = (
    type: OrchestrationV2DomainEvent["type"],
    payload: OrchestrationV2DomainEvent["payload"],
  ) =>
    input.idAllocator.allocate
      .event({ threadId: input.threadId, providerSessionId: input.providerSessionId })
      .pipe(
        Effect.map(
          (id) =>
            ({
              id,
              type,
              threadId: input.threadId,
              nodeId,
              driver: CODEX,
              occurredAt: input.now,
              payload,
            }) as OrchestrationV2DomainEvent,
        ),
      );
  const events = yield* Effect.all([
    ev("node.updated", node),
    ev("runtime-request.updated", request),
    ev("turn-item.updated", turnItem),
  ]);
  const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
    {
      type: "runtime_request.updated",
      driver: CODEX,
      threadId: input.threadId,
      runtimeRequest: request,
    },
    { type: "node.updated", driver: CODEX, node },
    { type: "turn_item.updated", driver: CODEX, turnItem },
  ];
  return { events, providerEvents, requestId, nodeId };
});

const makeNativeChildFixture = Effect.fnUntraced(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sink = yield* EventSink.EventSinkV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const parentThreadId = ThreadId.make("native-parent");
  const childThreadId = ThreadId.make("native-child");
  const providerSessionId = ids.derive.providerSession({
    providerInstanceId: modelSelection.instanceId,
  });
  const childEv = yield* makeThreadEvent({ idAllocator: ids, threadId: childThreadId, now });
  const childPt = makeProviderThread(
    ids,
    childThreadId,
    providerSessionId,
    now,
    "native-child-thread",
  );
  const parentRunId = ids.derive.run({ threadId: parentThreadId, ordinal: 1 });
  yield* sink.write({
    events: [
      yield* makeThreadEvent({ idAllocator: ids, threadId: parentThreadId, now }),
      {
        ...childEv,
        payload: {
          ...childEv.payload,
          createdBy: "agent",
          creationSource: "provider",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
        },
      },
      {
        id: yield* ids.allocate.event({ threadId: childThreadId }),
        type: "provider-thread.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: childPt,
      },
      {
        id: yield* ids.allocate.event({ threadId: parentThreadId }),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: ids.derive.nodeFromProviderItem({ driver: CODEX, nativeItemId: "native-child-task" }),
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId: ids.derive.rootNode({ runId: parentRunId }),
          origin: "provider_native",
          createdBy: "agent",
          driver: CODEX,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: childPt.id,
          childThreadId,
          nativeTaskRef: { driver: CODEX, nativeId: "native-child-task", strength: "strong" },
          prompt: "Reply READY",
          title: "Native child",
          model: null,
          status: "completed",
          result: "READY",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  const parent = { threadId: parentThreadId, providerSessionId };
  const runtime = yield* manager.open({ ...parent, modelSelection, runtimePolicy });
  return {
    manager,
    parent,
    runtime,
    resumeChild: runtime.resumeThread({
      providerThread: childPt,
      threadId: childThreadId,
      modelSelection,
      runtimePolicy,
    }),
  };
});

const openWithBackgroundCommand = (fixtureName: string) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = yield* ids.allocate.thread({
      fixtureName,
      projectId: yield* ids.allocate.project({ fixtureName }),
    });
    const providerSessionId = yield* ids.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const otherSessionId = yield* ids.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const pendingBackgroundTasks = [
      { taskId: "dev-server", kind: "command", description: "python3 -m http.server" },
    ] as const;
    const providerThreads = [
      { ...makeProviderThread(ids, threadId, providerSessionId, now), pendingBackgroundTasks },
      {
        ...makeProviderThread(ids, threadId, otherSessionId, now, "native-thread-other-session"),
        pendingBackgroundTasks,
      },
    ];
    yield* sink.write({ events: [yield* makeThreadEvent({ idAllocator: ids, threadId, now })] });
    for (const payload of providerThreads) {
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            driver: CODEX,
            occurredAt: now,
            payload,
          },
        ],
      });
    }
    const call = (
      nativeId: string,
      pt: OrchestrationV2ProviderThread,
      status: "running" | "completed",
      startedAt: DateTime.Utc,
    ): OrchestrationV2TurnItem => ({
      id: ids.derive.turnItemFromProviderItem({ driver: CODEX, nativeItemId: nativeId }),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: pt.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status,
      title: null,
      startedAt,
      completedAt: status === "completed" ? startedAt : null,
      updatedAt: startedAt,
      type: "dynamic_tool",
      toolName: "mcp__che-code__che_worktree_handoff",
      input: {},
    });
    const cutOffNodeId = ids.derive.nodeFromProviderItem({
      driver: CODEX,
      nativeItemId: "cut-off",
    });
    const seededToolCalls = {
      cutOff: { ...call("cut-off", providerThreads[0]!, "running", now), nodeId: cutOffNodeId },
      finished: call("finished", providerThreads[0]!, "completed", now),
      otherSession: call("other-session", providerThreads[1]!, "running", now),
      replacement: call(
        "replacement",
        providerThreads[0]!,
        "running",
        DateTime.add(now, { hours: 1 }),
      ),
    };
    const writeToolCall = (payload: OrchestrationV2TurnItem) =>
      ids.allocate.event({ threadId }).pipe(
        Effect.flatMap((id) =>
          sink.write({
            events: [
              {
                id,
                type: "turn-item.updated",
                threadId,
                driver: CODEX,
                occurredAt: now,
                payload,
              },
            ],
          }),
        ),
      );
    yield* sink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "node.updated",
          threadId,
          nodeId: cutOffNodeId,
          driver: CODEX,
          occurredAt: now,
          payload: {
            id: cutOffNodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: cutOffNodeId,
            kind: "tool_call",
            status: "running",
            countsForRun: true,
            providerThreadId: providerThreads[0]!.id,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* Effect.forEach(Object.values(seededToolCalls), writeToolCall);
    const nativeSubagentRunId = ids.derive.run({ threadId, ordinal: 1 });
    const nativeSubagentId = ids.derive.nodeFromProviderItem({
      driver: CODEX,
      nativeItemId: "background-agent",
    });
    yield* sink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nativeSubagentId,
            threadId,
            runId: nativeSubagentRunId,
            parentNodeId: ids.derive.rootNode({ runId: nativeSubagentRunId }),
            origin: "provider_native",
            createdBy: "agent",
            driver: CODEX,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: { driver: CODEX, nativeId: "background-agent", strength: "strong" },
            prompt: "sleep 150",
            title: "Bg agent",
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ],
    });
    yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
    const getProj = projections.getThreadProjection(threadId);
    return {
      threadId,
      providerSessionId,
      providerThreads,
      seededToolCalls,
      writeToolCall,
      rosters: getProj.pipe(
        Effect.map((p) =>
          providerThreads.map((s) =>
            (p.providerThreads.find((t) => t.id === s.id)?.pendingBackgroundTasks ?? []).map(
              (task) => task.taskId,
            ),
          ),
        ),
      ),
      toolCalls: getProj.pipe(
        Effect.map((p) => ({
          cutOff: p.turnItems.find((i) => i.id === seededToolCalls.cutOff.id)?.status,
          finished: p.turnItems.find((i) => i.id === seededToolCalls.finished.id)?.status,
          otherSession: p.turnItems.find((i) => i.id === seededToolCalls.otherSession.id)?.status,
          replacement: p.turnItems.find((i) => i.id === seededToolCalls.replacement.id)?.status,
        })),
      ),
      nativeSubagentStatus: getProj.pipe(
        Effect.map((p) => p.subagents.find((s) => s.id === nativeSubagentId)?.status),
      ),
      cutOffNodeStatus: getProj.pipe(
        Effect.map((p) => p.nodes.find((n) => n.id === cutOffNodeId)?.status),
      ),
    };
  });

const seedAndOpen = Effect.fnUntraced(function* (names: ReadonlyArray<string>, shared?: boolean) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const sharedSessionId = shared
    ? ids.derive.providerSession({ providerInstanceId: modelSelection.instanceId })
    : undefined;
  const entries = [];
  for (const name of names) {
    const threadId = ThreadId.make(name);
    const providerSessionId =
      sharedSessionId ??
      (yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      }));
    yield* sink.write({ events: [yield* makeThreadEvent({ idAllocator: ids, threadId, now })] });
    entries.push({ threadId, providerSessionId });
  }
  return { sink, ids, manager, now, entries };
});

it.effect("opens independent sessions concurrently and single-flights duplicate opens", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const started = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const second = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-conc-a", "psm-conc-b"]);
      const [a, b] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const f1 = yield* manager
        .open({ ...a, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(first);
      const dup = yield* manager
        .open({ ...a, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      const f2 = yield* manager
        .open({ ...b, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(second);
      assert.equal(yield* Ref.get(started), 2);
      yield* Deferred.succeed(release, undefined);
      const [ra, rDup, rb] = yield* Effect.all([Fiber.join(f1), Fiber.join(dup), Fiber.join(f2)]);
      assert.strictEqual(ra, rDup);
      assert.notStrictEqual(ra, rb);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Ref.updateAndGet(started, (n) => n + 1).pipe(
              Effect.tap((n) => Deferred.succeed(n === 1 ? first : second, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
        }),
      ),
    );
  }),
);

it.effect("otherWorkingThreads reads only the unfinished runs of threads sharing the process", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const providerSessionId = ids.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const [stopped, finished, working] = ["stopped", "finished", "working"].map((n) =>
        ThreadId.make(`thread-shared-${n}`),
      ) as [ThreadId, ThreadId, ThreadId];
      for (const threadId of [stopped, finished, working]) {
        yield* sink.write({
          events: [yield* makeThreadEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      }
      const runId = ids.derive.run({ threadId: working, ordinal: 1 });
      yield* sink.write({
        events: [
          makeRunCreated(
            yield* ids.allocate.event({ threadId: working }),
            runId,
            working,
            null,
            null,
            MessageId.make(`m:${runId}`),
            "running",
            now,
          ),
        ],
      });
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES ('obsolete-run', ${finished}, 1, 'codex', 'completed', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      assert.deepEqual(
        yield* manager.otherWorkingThreads({ providerSessionId, threadId: stopped }),
        [working],
      );
    }).pipe(Effect.provide(layerTest({ state })));
  }),
);

it.effect("closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const ended = yield* Queue.unbounded<ProviderSessionId>();
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-logout-a", "psm-logout-b"]);
      for (const e of entries) yield* manager.open({ ...e, modelSelection, runtimePolicy });
      yield* manager.closeInstance(modelSelection.instanceId);
      for (const e of entries)
        assert.isTrue(Option.isNone(yield* manager.get(e.providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      assert.sameMembers(
        [yield* Queue.take(ended), yield* Queue.take(ended)],
        entries.map((e) => e.providerSessionId),
      );
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded: ended })));
  }),
);

it.effect("releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const ended = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-retired"]);
      const target = entries[0]!;
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      assert.isTrue(yield* manager.isLive(target.providerSessionId));
      yield* Deferred.succeed(retired, undefined);
      assert.equal(yield* Queue.take(ended), target.providerSessionId);
      assert.isFalse(yield* manager.isLive(target.providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded: ended, retired }),
      ),
    );
  }),
);

it.effect(
  "defers retiring a switched account through delivery and rechecks after last subscriber closes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const changes = yield* Queue.unbounded<void>();
      const deferred = yield* Deferred.make<void>();
      const ended = yield* Queue.unbounded<ProviderSessionId>();
      let switched = false;
      let switchDuringProbe = false;
      yield* Effect.gen(function* () {
        const { manager, entries } = yield* seedAndOpen(["psm-acct-delivery"]);
        const target = entries[0]!;
        const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
        const sub = yield* runtime.subscribeEvents!;
        switched = true;
        yield* Queue.offer(changes, undefined);
        yield* Deferred.await(deferred);
        const reopen = manager.open({
          ...target,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, environment: { GH_TOKEN: Redacted.make("rotated") } },
        });
        assert.equal((yield* reopen.pipe(Effect.flip))._tag, "ProviderSessionOpenError");
        switched = false;
        switchDuringProbe = true;
        assert.equal((yield* reopen.pipe(Effect.flip))._tag, "ProviderSessionOpenError");
        assert.isTrue(switched);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* sub.close;
        assert.equal(yield* Queue.take(ended), target.providerSessionId);
        assert.isFalse(yield* manager.isLive(target.providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            eventStreamsEnded: ended,
            hasPendingBackgroundWork: Effect.sync(() => {
              if (switchDuringProbe) switched = true;
              return false;
            }),
            sessionRetirement: {
              changes: Stream.fromQueue(changes),
              evaluate: ({ delivering }) =>
                !switched
                  ? Effect.succeed("keep" as const)
                  : delivering
                    ? Deferred.succeed(deferred, undefined).pipe(Effect.as("defer" as const))
                    : Effect.succeed("retire" as const),
            },
          }),
        ),
      );
    }),
);

it.effect("cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const started = yield* Deferred.make<void>();
    const hold = yield* Ref.make(true);
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-int-open"]);
      const target = entries[0]!;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const opening = yield* manager
        .open({ ...target, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const token = (yield* Ref.get(mcpConfigs))
        .at(-1)!
        .authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token));
      yield* Fiber.interrupt(opening);
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token));
      assert.isUndefined(yield* mcpSessions.read(target.threadId));
      yield* Ref.set(hold, false);
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const nextToken = (yield* Ref.get(mcpConfigs))
        .at(-1)!
        .authorizationHeader.replace(/^Bearer\s+/, "");
      assert.notEqual(nextToken, token);
      yield* manager.close(target.providerSessionId);
      assert.isUndefined(yield* registry.resolve(nextToken));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          spawnBeforeOpen: true,
          beforeOpen: () =>
            Ref.get(hold).pipe(
              Effect.flatMap((h) =>
                h
                  ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
        }),
      ),
    );
  }),
);

// regression: #15571
it.effect("keeps a shared session busy when a stopped start still ends its turn", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const hold = yield* Ref.make(false);
    const held = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(
        ["psm-stopped-a", "psm-stopped-b"],
        true,
      );
      const [a, b] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const runtime = yield* manager.open({ ...a, modelSelection, runtimePolicy });
      yield* manager.open({ ...b, modelSelection, runtimePolicy });
      const ptA = makeProviderThread(
        ids,
        a.threadId,
        a.providerSessionId,
        now,
        `native-${a.threadId}`,
      );
      yield* startSimpleTurn(
        runtime,
        b.threadId,
        makeProviderThread(ids, b.threadId, b.providerSessionId, now, `native-${b.threadId}`),
      );
      yield* Ref.set(hold, true);
      const startingA = yield* startSimpleTurn(runtime, a.threadId, ptA).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      yield* Fiber.interrupt(startingA);
      yield* offerTerminal(state, a.providerSessionId, ptA.id, "turn-stopped-a");
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isSome(yield* manager.get(a.providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          startTurn: Ref.get(hold).pipe(
            Effect.flatMap((h) =>
              h
                ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          ),
        }),
      ),
    );
  }),
);

it.effect("gives up on a provider that never confirms a Stop", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(["psm-stop-timeout"]);
      const target = entries[0]!;
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const stopping = yield* runtime
        .interruptTurn({
          providerThread: makeProviderThread(ids, target.threadId, target.providerSessionId, now),
          providerTurnId: ids.derive.providerTurn({ driver: CODEX, nativeTurnId: "t" }),
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
      assert.equal((yield* Fiber.join(stopping))._tag, "ProviderAdapterInterruptTimeoutError");
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, interruptTurn: Effect.never })),
    );
  }),
);

it.effect("resumes a thread natively again after its start failed", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(["psm-failed-resume"]);
      const target = entries[0]!;
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const pt = makeProviderThread(
        ids,
        target.threadId,
        target.providerSessionId,
        now,
        `native-${target.threadId}`,
      );
      const resume = runtime.resumeThread({
        providerThread: pt,
        threadId: target.threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* resume;
      yield* resume;
      assert.equal((yield* Ref.get(state)).resumeCount, 1);
      yield* startSimpleTurn(runtime, target.threadId, pt).pipe(Effect.flip);
      yield* resume;
      assert.equal((yield* Ref.get(state)).resumeCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, startTurn: unimplemented("ended early") }),
      ),
    );
  }),
);

it.effect("keeps a shared session a sibling is busy on when releasing", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(
        ["psm-rel-stop", "psm-rel-sib"],
        true,
      );
      const [stopping, sibling] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const runtime = yield* manager.open({ ...stopping, modelSelection, runtimePolicy });
      yield* manager.open({ ...sibling, modelSelection, runtimePolicy });
      const ptSib = makeProviderThread(
        ids,
        sibling.threadId,
        sibling.providerSessionId,
        now,
        `native-${sibling.threadId}`,
      );
      const ptStop = makeProviderThread(
        ids,
        stopping.threadId,
        stopping.providerSessionId,
        now,
        `native-${stopping.threadId}`,
      );
      yield* startSimpleTurn(runtime, sibling.threadId, ptSib);
      const release = (own: OrchestrationV2ProviderThread) =>
        manager.releaseUnlessBusy({
          providerSessionId: stopping.providerSessionId,
          ownProviderThreadIds: [own.id],
          throughRunOrdinal: 1,
          reason: "manual_shutdown",
        });
      assert.isFalse(yield* release(ptStop));
      assert.isTrue(yield* manager.isLive(stopping.providerSessionId));
      assert.isTrue(yield* release(ptSib));
      assert.isFalse(yield* manager.isLive(stopping.providerSessionId));
      assert.equal(
        (yield* startSimpleTurn(runtime, stopping.threadId, ptStop).pipe(Effect.flip))._tag,
        "ProviderAdapterTurnStartError",
      );
      yield* manager.open({ ...sibling, modelSelection, runtimePolicy });
      assert.equal(
        (yield* startSimpleTurn(runtime, stopping.threadId, ptStop).pipe(Effect.flip))._tag,
        "ProviderAdapterTurnStartError",
      );
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
  }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "custom idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "releases an idle session with $resume after $minutes minutes",
  ({ supportsNativeResume, canResumeAfterRestart, runtimeIdleTimeoutMs, minutes }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, entries } = yield* seedAndOpen(["psm-idle-policy"]);
        const target = entries[0]!;
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(target.providerSessionId));
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(target.providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: {
              ...CodexProviderCapabilitiesV2,
              turns: { ...CodexProviderCapabilitiesV2.turns, supportsNativeResume },
            },
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect.each(["compactThread", "resumeTurn"] as const)(
  "keeps a session through a %s that outlasts the idle timeout",
  (start) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { ids, manager, now, entries } = yield* seedAndOpen([`psm-${start}`]);
        const target = entries[0]!;
        const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
        const subscriber = yield* runtime.subscribeEvents!;
        const terminal = yield* subscriber.events.pipe(
          Stream.filter((e) => e.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        const pt = makeProviderThread(
          ids,
          target.threadId,
          target.providerSessionId,
          now,
          `native-${target.threadId}`,
        );
        const runId = ids.derive.run({ threadId: target.threadId, ordinal: 1 });
        const base = {
          appThread: (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
            target.threadId,
          )).thread,
          threadId: target.threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: ids.derive.rootNode({ runId }),
          providerThread: pt,
          modelSelection,
          runtimePolicy,
        };
        const messageId = yield* ids.allocate.message({ threadId: target.threadId, ordinal: 1 });
        yield* start === "compactThread"
          ? runtime.compactThread!({
              ...base,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId,
                text: "/compact",
                attachments: [],
              },
            })
          : runtime.resumeTurn!({ ...base, messageId });
        yield* TestClock.adjust("2 seconds");
        assert.isTrue(yield* manager.isLive(target.providerSessionId));
        yield* offerTerminal(state, target.providerSessionId, pt.id, `t-${start}`);
        yield* Fiber.join(terminal);
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(target.providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect.each(["session metadata", "session status changes", "provider work"] as const)(
  "expires idle sessions according to %s",
  (activity) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { ids, manager, now, entries } = yield* seedAndOpen(["psm-meta-idle"]);
        const target = entries[0]!;
        const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
        const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* (yield* runtime.subscribeEvents!).events.pipe(
          Stream.runForEach((e) => Queue.offer(observed, e)),
          Effect.ignore,
          Effect.forkScoped,
        );
        const q = (yield* Ref.get(state)).eventQueues.get(String(target.providerSessionId))!;
        const waiting = { ...runtime.providerSession, status: "waiting" as const };
        yield* Queue.offer(q, {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: waiting,
        });
        yield* Queue.take(observed);
        for (const text of ["W1", "W2"]) {
          yield* TestClock.adjust("300 millis");
          yield* Queue.offer(q, {
            type: "provider_session.updated",
            driver: CODEX,
            providerSession: { ...waiting, extensionStatuses: [{ key: "w", text }] },
          });
          yield* Queue.take(observed);
        }
        yield* TestClock.adjust("300 millis");
        yield* Queue.offer(
          q,
          activity === "provider work"
            ? {
                type: "provider_thread.updated",
                driver: CODEX,
                providerThread: makeProviderThread(
                  ids,
                  target.threadId,
                  target.providerSessionId,
                  now,
                ),
              }
            : {
                type: "provider_session.updated",
                driver: CODEX,
                providerSession: {
                  ...waiting,
                  status: activity === "session status changes" ? "ready" : "waiting",
                  extensionStatuses: [{ key: "w", text: "W3" }],
                },
              },
        );
        yield* Queue.take(observed);
        yield* TestClock.adjust("100 millis");
        assert.equal(
          yield* manager.isLive(target.providerSessionId),
          activity !== "session metadata",
        );
        if (activity !== "session metadata") yield* TestClock.adjust("900 millis");
        assert.isTrue(Option.isNone(yield* manager.get(target.providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { ids, manager, now, entries } = yield* seedAndOpen(["psm-baseline"]);
        const target = entries[0]!;
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        const done = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            {
              providerSessionId: target.providerSessionId,
              providerThreadId: makeProviderThread(
                ids,
                target.threadId,
                target.providerSessionId,
                now,
              ).id,
              runOrdinal: 1,
            },
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(done))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(target.providerSessionId));
        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(done, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(target.providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect("interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-shutdown-sub"]);
      const target = entries[0]!;
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const buffered = yield* runtime.subscribeEvents!;
      const active = yield* runtime.subscribeEvents!;
      yield* Queue.offer(
        (yield* Ref.get(state)).eventQueues.get(String(target.providerSessionId))!,
        {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: runtime.providerSession,
        },
      );
      assert.isTrue(Option.isSome(yield* active.events.pipe(Stream.runHead)));
      yield* manager.shutdown;
      const exit = yield* buffered.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(["psm-provider-stop"]);
      const target = entries[0]!;
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const collected = yield* (yield* runtime.subscribeEvents!).events.pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      const q = (yield* Ref.get(state)).eventQueues.get(String(target.providerSessionId))!;
      yield* Queue.offerAll(q, [
        {
          type: "turn.terminal",
          driver: CODEX,
          providerThreadId: ids.derive.providerThread({ driver: CODEX, nativeThreadId: "ps-t" }),
          providerTurnId: ids.derive.providerTurn({ driver: CODEX, nativeTurnId: "ps-turn" }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
        {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        },
      ]);
      yield* Queue.end(q);
      assert.deepEqual(
        (yield* Fiber.join(collected)).map((e) => e.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(target.providerSessionId)));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect("fails a turn whose provider retry never resumes", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const interrupted = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { sink, ids, manager, now, entries } = yield* seedAndOpen(["psm-retry-stall"]);
      const target = entries[0]!;
      const pt = makeProviderThread(ids, target.threadId, target.providerSessionId, now);
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: target.threadId }),
            type: "provider-thread.updated",
            threadId: target.threadId,
            occurredAt: now,
            payload: pt,
          },
        ],
      });
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const published = yield* Queue.unbounded<void>();
      const collected = yield* (yield* runtime.subscribeEvents!).events.pipe(
        Stream.tap((e) =>
          e.type === "turn_item.updated" ? Queue.offer(published, undefined) : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const q = (yield* Ref.get(state)).eventQueues.get(String(target.providerSessionId))!;
      const turnId = ids.derive.providerTurn({ driver: CODEX, nativeTurnId: "retry-stall-turn" });
      const failure = makeProviderFailure({
        message: "Rate limit exceeded",
        code: "rate_limited",
        class: "usage_limit",
        retryable: true,
      });
      const retryItem = (status: "running" | "interrupted") =>
        makeProviderRetryTurnItem({
          driver: CODEX,
          threadId: target.threadId,
          runId: null,
          nodeId: null,
          providerThreadId: pt.id,
          providerTurnId: turnId,
          itemOrdinal: 3,
          failure,
          retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 },
          status,
          startedAt: now,
          updatedAt: now,
        });
      yield* Queue.offer(q, {
        type: "turn_item.updated",
        driver: CODEX,
        turnItem: retryItem("running"),
      });
      yield* Queue.take(published);
      const output = (tId: ThreadId) =>
        Queue.offer(q, {
          type: "turn_item.updated",
          driver: CODEX,
          turnItem: {
            id: ids.derive.turnItemFromProviderItem({ driver: CODEX, nativeItemId: `out-${tId}` }),
            threadId: tId,
            runId: null,
            nodeId: null,
            providerThreadId: pt.id,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            type: "compaction",
            driver: CODEX,
            status: "running",
            title: "Compact",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        }).pipe(Effect.andThen(Queue.take(published)));
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      yield* output(target.threadId);
      yield* TestClock.adjust("1 minute");
      yield* output(ThreadId.make("psm-retry-stall-other"));
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(interrupted);
      yield* Queue.offerAll(q, [
        { type: "turn_item.updated", driver: CODEX, turnItem: retryItem("interrupted") },
        {
          type: "provider_turn.updated",
          driver: CODEX,
          threadId: target.threadId,
          providerTurn: {
            id: turnId,
            providerThreadId: pt.id,
            nodeId: ids.derive.rootNode({
              runId: ids.derive.run({ threadId: target.threadId, ordinal: 1 }),
            }),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "interrupted",
            startedAt: now,
            completedAt: now,
          },
        },
        {
          type: "turn.terminal",
          driver: CODEX,
          providerThreadId: pt.id,
          providerTurnId: turnId,
          runOrdinal: 1,
          status: "interrupted",
          failure: null,
          threadDisposition: "reusable",
        },
        {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        },
      ]);
      yield* Queue.end(q);
      const events = yield* Fiber.join(collected);
      assert.equal(
        events.find((e) => e.type === "provider_turn.updated")?.providerTurn.status,
        "failed",
      );
      assert.equal(events.find((e) => e.type === "turn.terminal")?.status, "failed");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60 * 60_000,
          interruptTurn: Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
        }),
      ),
    );
  }),
);

it.effect("issues MCP credentials (including delegated subagent flag) and revokes on close", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const { sink, ids, manager, now } = yield* seedAndOpen([]);
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("psm-mcp");
      const childId = ThreadId.make("psm-mcp-child");
      const s1 = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const s2 = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: childId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadEvent({ idAllocator: ids, threadId, now }),
          yield* makeThreadEvent({
            idAllocator: ids,
            threadId: childId,
            now,
            delegatedBy: threadId,
          }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId: s1, modelSelection, runtimePolicy });
      yield* manager.open({
        threadId: childId,
        providerSessionId: s2,
        modelSelection,
        runtimePolicy,
      });
      const [rootCfg, childCfg] = yield* Ref.get(mcpConfigs);
      const rootTok = rootCfg!.authorizationHeader.replace(/^Bearer\s+/, "");
      const childTok = childCfg!.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.deepEqual(
        (yield* registry.resolve(rootTok))?.capabilities,
        new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
      );
      assert.equal((yield* registry.resolve(childTok))?.thread.subagent, true);
      yield* manager.close(s1);
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isUndefined(yield* registry.resolve(rootTok));
      yield* manager.close(s2);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect(
  "enforces browser/device access settings independently and honors device support off",
  () =>
    Effect.gen(function* () {
      assert.isFalse(
        (yield* runAccessScenario({ enableAgentBrowserAccess: false, projectOverride: false }))
          ?.browserToolsAvailable,
      );
      assert.isFalse(
        (yield* runAccessScenario({ enableAgentBrowserAccess: true, projectOverride: false }))
          ?.browserToolsAvailable,
      );
      const deviceOn = yield* runAccessScenario({
        enableAgentBrowserAccess: false,
        projectOverride: false,
        deviceOverride: true,
        enableDeviceSupport: true,
      });
      assert.isTrue(deviceOn?.capabilities?.has("device"));
      assert.isFalse(deviceOn?.browserToolsAvailable);
      assert.isFalse(
        (yield* runAccessScenario({
          enableAgentBrowserAccess: false,
          projectOverride: false,
          deviceOverride: true,
          enableDeviceSupport: true,
          projectExists: false,
        }))?.capabilities?.has("device"),
      );
      assert.isFalse(
        (yield* runAccessScenario({
          enableAgentBrowserAccess: false,
          projectOverride: false,
          enableAgentDeviceAccess: true,
          deviceOverride: true,
          enableDeviceSupport: false,
        }))?.capabilities?.has("device"),
      );
    }),
);

it.effect("fills MCP servers' environment variables and omits servers with missing vars", () =>
  Effect.gen(function* () {
    const captured = yield* runAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      mcpServers: {
        linear: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/${LINEAR_PATH:-mcp}",
            headers: [{ name: "Authorization", value: "Bearer ${LINEAR_TOKEN}", sensitive: false }],
          },
        },
        tracker: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "tracker-mcp",
            args: [],
            env: [{ name: "TOKEN", value: "${env:TRACKER_TOKEN}", sensitive: false }],
          },
        },
      },
    }).pipe(
      Effect.provideService(HostProcess.Environment, { LINEAR_TOKEN: "lin-123" }),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    assert.deepEqual(captured?.tools?.servers, [
      {
        name: "linear",
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", value: "Bearer lin-123", sensitive: false }],
        },
      },
    ]);
  }),
);

it.effect("revokes MCP credentials when release persistence fails", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-mcp-fail"]);
      const target = entries[0]!;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const token = (yield* Ref.get(mcpConfigs))[0]!.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.equal(
        (yield* manager.close(target.providerSessionId).pipe(Effect.flip))._tag,
        "ProviderSessionCloseError",
      );
      assert.isUndefined(yield* mcpSessions.read(target.threadId));
      assert.isUndefined(yield* registry.resolve(token));
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs, failReleaseEventWrites: true }),
      ),
    );
  }),
);

it.effect("duplicate detach preserves replacement MCP credentials", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const revoked: Array<string> = [];
    yield* Effect.gen(function* () {
      const { ids, manager, entries } = yield* seedAndOpen(["psm-dup-detach"]);
      const { threadId, providerSessionId: oldId } = entries[0]!;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const newId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* manager.open({ threadId, providerSessionId: oldId, modelSelection, runtimePolicy });
      const original = (yield* Ref.get(mcpConfigs)).at(-1)!;
      yield* manager.detach({ providerSessionId: oldId, threadId });
      assert.deepStrictEqual([...new Set(revoked)], [original.providerSessionId]);
      yield* manager.open({ threadId, providerSessionId: newId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1)!;
      const token = replacement.authorizationHeader.replace(/^Bearer\s+/, "");
      yield* manager.detach({ providerSessionId: oldId, threadId });
      assert.equal(
        (yield* mcpSessions.read(threadId))?.providerSessionId,
        replacement.providerSessionId,
      );
      assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
      assert.deepStrictEqual([...new Set(revoked)], [original.providerSessionId]);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          capabilities: ExclusiveCapabilities,
          mcpConfigs,
        }).pipe(Layer.provide(layerRecordingMcpGateway(revoked))),
      ),
    );
  }),
);

it.effect("keeps MCP credential across shared detach/re-attach, revokes on terminal detach", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-stable-mcp"]);
      const target = entries[0]!;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const orig = (yield* Ref.get(mcpConfigs)).at(-1)!;
      const tok = orig.authorizationHeader.replace(/^Bearer\s+/, "");
      yield* manager.detach({ ...target, detail: "Moved" });
      assert.equal((yield* registry.resolve(tok))?.thread.threadId, target.threadId);
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      assert.equal(
        (yield* mcpSessions.read(target.threadId))?.providerSessionId,
        orig.providerSessionId,
      );
      yield* manager.detach({ ...target, detail: "Deleted", revokeMcpCredential: true });
      assert.isUndefined(yield* registry.resolve(tok));
      assert.isUndefined(yield* mcpSessions.read(target.threadId));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect("ends a reused credential's gateway route when re-attaching fails", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const armed = yield* Ref.make(false);
    const paused = yield* Deferred.make<void>();
    const revoked: Array<string> = [];
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-reattach-fail"]);
      const target = entries[0]!;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const orig = (yield* Ref.get(mcpConfigs)).at(-1)!;
      const tok = orig.authorizationHeader.replace(/^Bearer\s+/, "");
      yield* manager.detach(target);
      revoked.length = 0;
      yield* Ref.set(armed, true);
      const fiber = yield* manager
        .open({ ...target, modelSelection, runtimePolicy })
        .pipe(Effect.forkChild);
      yield* Deferred.await(paused);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(revoked, [orig.providerSessionId]);
      assert.equal((yield* registry.resolve(tok))?.thread.threadId, target.threadId);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          pauseAttachWrite: { armed, paused },
        }).pipe(Layer.provide(layerRecordingMcpGateway(revoked))),
      ),
    );
  }),
);

// regression: #15993, #22971, #36548
it.effect.each(["detach", "stream failure", "provider stop", "early close"] as const)(
  "clears background work after queued events drain on %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const {
          threadId,
          providerSessionId,
          rosters,
          toolCalls,
          seededToolCalls,
          writeToolCall,
          nativeSubagentStatus,
          cutOffNodeStatus,
        } = yield* openWithBackgroundCommand("psm-detach-roster");
        const runtime = Option.getOrThrow(yield* manager.get(providerSessionId));
        const consuming = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const consumer = yield* (yield* runtime.subscribeEvents!).events.pipe(
          Stream.tap(() =>
            Deferred.succeed(consuming, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(writeToolCall(seededToolCalls.cutOff)),
            ),
          ),
          (events) => (release === "early close" ? events.pipe(Stream.take(1)) : events),
          Stream.runDrain,
          Effect.exit,
          Effect.forkScoped,
        );
        const q = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        yield* Queue.offer(q, {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: runtime.providerSession,
        });
        yield* Deferred.await(consuming);
        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
        const afterSequence = yield* sink.latestSequence({ threadId });
        if (release === "detach" || release === "early close")
          yield* manager.detach({ providerSessionId, threadId, detail: "Moved." });
        else {
          if (release === "provider stop")
            yield* Queue.offer(q, {
              type: "provider_session.updated",
              driver: CODEX,
              providerSession: { ...runtime.providerSession, status: "stopped" },
            });
          yield* Queue.end(q);
        }
        const waitInterrupts = (n: number) =>
          sink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.id === seededToolCalls.cutOff.id &&
                event.payload.status === "interrupted",
            ),
            Stream.take(n),
            Stream.runDrain,
          );
        yield* waitInterrupts(1);
        yield* Deferred.succeed(resume, undefined);
        const consumed = yield* Fiber.join(consumer);
        assert.equal(
          Exit.isFailure(consumed),
          release !== "provider stop" && release !== "early close",
        );
        assert.equal(
          Exit.isFailure(consumed)
            ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                .detachedThreadId
            : undefined,
          release === "detach" ? threadId : undefined,
        );
        assert.equal(
          Exit.isFailure(consumed)
            ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                .raisedByChe
            : undefined,
          Exit.isFailure(consumed) ? true : undefined,
        );
        yield* waitInterrupts(2);
        assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
        assert.deepStrictEqual(yield* toolCalls, {
          cutOff: "interrupted",
          finished: "completed",
          otherSession: "running",
          replacement: "running",
        });
        assert.equal(yield* cutOffNodeStatus, "interrupted");
        assert.notInclude(["pending", "running", "waiting"], yield* nativeSubagentStatus);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect.each(["outliving", "server shutdown"] as const)(
  "keeps background work after the release of %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { providerSessionId, rosters, toolCalls } =
          yield* openWithBackgroundCommand("psm-outliving");
        yield* release === "server shutdown"
          ? manager.release({ providerSessionId, reason: "server_shutdown" })
          : manager.close(providerSessionId);
        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
        assert.equal((yield* toolCalls).cutOff, "running");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(release === "server shutdown" ? {} : { backgroundTasksEndWithProcess: false }),
          }),
        ),
      );
    }),
);

// regression: #40147
it.effect.each(["stream failure", "detach"] as const)(
  "notes and wakes the run whose background work a %s cancels",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { threadId, providerSessionId, providerThreads, seededToolCalls } =
          yield* openWithBackgroundCommand("psm-exit-note");
        const now = yield* DateTime.now;
        const runId = ids.derive.run({ threadId, ordinal: 1 });
        const rootNodeId = ids.derive.rootNode({ runId });
        yield* sink.write({
          events: [
            makeRunCreated(
              yield* ids.allocate.event({ threadId }),
              runId,
              threadId,
              rootNodeId,
              providerThreads[0]!.id,
              MessageId.make("m:exit-note"),
              "completed",
              now,
            ),
          ],
        });
        const afterSequence = yield* sink.latestSequence({ threadId });
        const expectedWork: ReadonlyArray<OrchestrationV2RestartCancelledBackgroundWork> = [
          { kind: "shell", label: "python3 -m http.server (id dev-server)", id: "dev-server" },
          {
            kind: "task",
            label: "mcp__che-code__che_worktree_handoff",
            id: seededToolCalls.cutOff.id,
          },
        ];
        const continuation = outbox.get(`effect:restart-continuation:${runId}`);
        if (release === "detach") {
          yield* manager.detach({ providerSessionId, threadId, detail: "Moved." });
          assert.isTrue(Option.isNone(yield* continuation));
        } else {
          yield* Queue.end((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!);
          yield* sink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.background-work-cancelled" &&
                event.payload.restartCancelledBackgroundWork.length === expectedWork.length,
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          assert.deepStrictEqual(Option.getOrUndefined(yield* continuation)?.request, {
            type: "provider-runtime.continue",
            sourceRunId: runId,
            cause: "provider_exit",
          });
        }
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        assert.deepStrictEqual(
          runs.find((r) => r.id === runId)?.restartCancelledBackgroundWork,
          release === "detach" ? undefined : expectedWork,
        );
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect("does not idle-release a session that turns busy during the pending-work check", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const first = yield* Ref.make(true);
    const entered = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(["psm-busy-check"]);
      const target = entries[0]!;
      const pt = makeProviderThread(ids, target.threadId, target.providerSessionId, now);
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(entered);
      const turn = yield* startSimpleTurn(runtime, target.threadId, pt).pipe(Effect.forkDetach);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(turn);
      assert.isTrue(Option.isSome(yield* manager.get(target.providerSessionId)));
      yield* offerTerminal(state, target.providerSessionId, pt.id, "t-busy");
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(target.providerSessionId)));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          hasPendingBackgroundWork: Effect.uninterruptible(
            Ref.getAndSet(first, false).pipe(
              Effect.flatMap((f) =>
                f
                  ? Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Deferred.await(gate)),
                      Effect.as(false),
                    )
                  : Effect.succeed(false),
              ),
            ),
          ),
        }),
      ),
    );
  }),
);

it.effect("releases sessions when provider event streams fail", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const recorded = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-stream-err"]);
      const target = entries[0]!;
      const runtime = yield* manager.open({ ...target, modelSelection, runtimePolicy });
      yield* runtime.events.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      yield* Deferred.await(recorded);
      assert.isTrue(Option.isNone(yield* manager.get(target.providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      const last = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
        target.threadId,
      )).providerSessions.at(-1);
      assert.equal(last?.status, "error");
      assert.isString(last?.lastError);
      assert.isUndefined(last?.startupPhase);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          failEventStream: true,
          startupPhase: "launch",
          releaseRecorded: recorded,
        }),
      ),
    );
  }),
);

it.effect(
  "marks pending runtime requests non-live on release and retries failed release writes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const flaky: FlakyReleaseWrites = {
        failing: yield* Ref.make<"none" | "session">("session"),
        failures: yield* Queue.unbounded<void>(),
      };
      yield* Effect.gen(function* () {
        const { sink, ids, manager, now, entries } = yield* seedAndOpen(["psm-req-retry"]);
        const target = entries[0]!;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const pt = makeProviderThread(ids, target.threadId, target.providerSessionId, now);
        const req = yield* makePendingRequest({
          idAllocator: ids,
          threadId: target.threadId,
          providerSessionId: target.providerSessionId,
          providerThread: pt,
          now,
        });
        yield* sink.write({ events: req.events });
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(target.providerSessionId))));
        yield* Queue.take(flaky.failures);
        const afterClose = yield* projections.getThreadProjection(target.threadId);
        assert.equal(afterClose.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
        assert.equal(afterClose.providerSessions.at(-1)?.status, "ready");
        yield* TestClock.adjust("1 second");
        yield* Queue.take(flaky.failures);
        yield* Ref.set(flaky.failing, "none");
        const stopped = yield* sink
          .stream({
            threadId: target.threadId,
            afterSequence: yield* sink.latestSequence({ threadId: target.threadId }),
            eventType: "provider-session.updated",
          })
          .pipe(Stream.runHead, Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(stopped);
        assert.equal(
          (yield* projections.getThreadProjection(target.threadId)).providerSessions.at(-1)?.status,
          "stopped",
        );
      }).pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
      );
    }),
);

it.effect("a release status write in flight does not overwrite a replacement", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const pause = { paused: yield* Deferred.make<void>(), resume: yield* Deferred.make<void>() };
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-rel-inflight"]);
      const target = entries[0]!;
      const open = manager.open({ ...target, modelSelection, runtimePolicy });
      const status = (yield* ProjectionStore.ProjectionStoreV2)
        .getThreadProjection(target.threadId)
        .pipe(Effect.map((p) => p.providerSessions.at(-1)?.status));
      yield* open;
      const closing = yield* manager.close(target.providerSessionId).pipe(Effect.forkChild);
      yield* Deferred.await(pause.paused);
      yield* open;
      yield* Deferred.succeed(pause.resume, undefined);
      yield* Fiber.join(closing);
      assert.equal((yield* Ref.get(state)).openCount, 2);
      assert.isTrue(yield* manager.isLive(target.providerSessionId));
      assert.equal(yield* status, "ready");
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, pauseReleaseStatusWrite: pause })),
    );
  }),
);

it.effect.each(["manual_shutdown", "server_shutdown"] as const)(
  "preserves questions only for server shutdown (%s)",
  (reason) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { sink, ids, manager, now, entries } = yield* seedAndOpen(["psm-preserve-q"]);
        const target = entries[0]!;
        const pt = makeProviderThread(ids, target.threadId, target.providerSessionId, now);
        const req = yield* makePendingRequest({
          idAllocator: ids,
          threadId: target.threadId,
          providerSessionId: target.providerSessionId,
          providerThread: pt,
          now,
        });
        yield* sink.write({
          events: req.events.map((e): OrchestrationV2DomainEvent =>
            e.type === "turn-item.updated"
              ? ({
                  ...e,
                  payload: {
                    ...e.payload,
                    type: "user_input_request",
                    questions: [{ id: "color", header: "Color", question: "Which?", options: [] }],
                  },
                } as unknown as OrchestrationV2DomainEvent)
              : e.type === "runtime-request.updated"
                ? { ...e, payload: { ...e.payload, kind: "user_input" } }
                : e,
          ),
        });
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        yield* manager.release({ providerSessionId: target.providerSessionId, reason });
        const proj = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
          target.threadId,
        );
        const preserved = reason === "server_shutdown";
        assert.equal(proj.runtimeRequests.at(-1)?.status, preserved ? "pending" : "cancelled");
        assert.equal(
          proj.runtimeRequests.at(-1)?.responseCapability.type,
          preserved ? "live" : "not_resumable",
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect("persists session-scoped requests and recovered commands without a run", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { sink, ids, manager, now, entries } = yield* seedAndOpen([
        "psm-session-req",
        "psm-session-other",
      ]);
      const [main, other] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const pt = makeProviderThread(ids, main.threadId, main.providerSessionId, now);
      yield* manager.open({ ...main, modelSelection, runtimePolicy });
      const req = yield* makePendingRequest({
        idAllocator: ids,
        threadId: main.threadId,
        providerSessionId: main.providerSessionId,
        providerThread: pt,
        now,
      });
      const cmd: OrchestrationV2TurnItem = {
        id: ids.derive.turnItemFromProviderItem({ driver: CODEX, nativeItemId: "sh_rec" }),
        threadId: main.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: pt.id,
        providerTurnId: null,
        nativeItemRef: { driver: CODEX, nativeId: "sh_rec", strength: "strong" },
        parentItemId: null,
        ordinal: 0,
        status: "running",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "echo ok",
        output: "ok",
      };
      const afterSequence = yield* sink.latestSequence({ threadId: main.threadId });
      const persisted = yield* sink.stream({ threadId: main.threadId, afterSequence }).pipe(
        Stream.filter(
          (s) =>
            s.event.type === "runtime-request.updated" ||
            s.event.type === "node.updated" ||
            (s.event.type === "turn-item.updated" && s.event.payload.type === "approval_request"),
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Queue.offerAll(
        (yield* Ref.get(state)).eventQueues.get(String(main.providerSessionId))!,
        [
          { type: "turn_item.updated", driver: CODEX, turnItem: cmd, sessionScoped: true },
          {
            type: "turn_item.updated",
            driver: CODEX,
            turnItem: { ...cmd, status: "completed", output: "ok\ndone", completedAt: now },
            sessionScoped: true,
          },
          {
            type: "turn_item.updated",
            driver: CODEX,
            turnItem: { ...cmd, threadId: other.threadId },
            sessionScoped: true,
          },
          ...req.providerEvents,
        ],
      );
      assert.sameMembers(
        (yield* Fiber.join(persisted)).map((s) => s.event.type),
        ["runtime-request.updated", "node.updated", "turn-item.updated"],
      );
      const proj = yield* projections.getThreadProjection(main.threadId);
      assert.deepInclude(
        proj.turnItems.find((i) => i.id === cmd.id),
        { runId: null, status: "completed", output: "ok\ndone" },
      );
      assert.isEmpty(proj.runs);
      assert.isEmpty((yield* projections.getThreadProjection(other.threadId)).turnItems);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "opens one shared runtime, broadcasts events, and reloads/detaches independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      yield* Effect.gen(function* () {
        const { sink, ids, manager, now, entries } = yield* seedAndOpen(
          ["psm-shared-a", "psm-shared-b"],
          true,
        );
        const [first, second] = entries as [(typeof entries)[0], (typeof entries)[1]];
        const ptA = makeProviderThread(ids, first.threadId, first.providerSessionId, now);
        const ptB = makeProviderThread(
          ids,
          second.threadId,
          second.providerSessionId,
          now,
          "native-second",
        );
        const runA = ids.derive.run({ threadId: first.threadId, ordinal: 1 });
        yield* sink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId: first.threadId }),
              type: "provider-thread.updated",
              threadId: first.threadId,
              driver: CODEX,
              occurredAt: now,
              payload: ptA,
            },
            {
              id: yield* ids.allocate.event({ threadId: first.threadId }),
              type: "provider-turn.updated",
              threadId: first.threadId,
              runId: runA,
              driver: CODEX,
              occurredAt: now,
              payload: {
                id: ids.derive.providerTurn({ driver: CODEX, nativeTurnId: "t-a" }),
                providerThreadId: ptA.id,
                nodeId: ids.derive.rootNode({ runId: runA }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const r1 = yield* manager.open({ ...first, modelSelection, runtimePolicy });
        const r2 = yield* manager.open({ ...second, modelSelection, runtimePolicy });
        assert.strictEqual(r1, r2);
        const sel = (effort: string): ModelSelection => ({
          ...modelSelection,
          options: [{ id: "reasoningEffort", value: effort }],
        });
        yield* r2.resumeThread({
          providerThread: ptB,
          threadId: second.threadId,
          modelSelection: sel("medium"),
          runtimePolicy,
        });
        yield* r2.resumeThread({
          providerThread: ptB,
          threadId: second.threadId,
          modelSelection: sel("medium"),
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let expected = 1;
        for (const [i, effort] of ["medium", "high"].entries()) {
          yield* r2.resumeThread({
            providerThread: ptB,
            threadId: second.threadId,
            modelSelection: sel(effort),
            runtimePolicy,
          });
          yield* startSimpleTurn(r2, second.threadId, ptB, i + 1, { selection: sel(effort) });
          const sub = yield* r2.subscribeEvents!;
          const term = yield* sub.events.pipe(
            Stream.filter((e) => e.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* offerTerminal(state, second.providerSessionId, ptB.id, `t-eff-${i}`, i + 1);
          yield* Fiber.join(term);
          if (normalizeThreadLoadModelSelection === undefined && i > 0) expected++;
          assert.equal((yield* Ref.get(state)).resumeCount, expected);
        }
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* r2.resumeThread({
          providerThread: ptB,
          threadId: second.threadId,
          modelSelection: sel("medium"),
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++expected);
        yield* manager.detach(first);
        assert.isTrue(Option.isSome(yield* manager.get(first.providerSessionId)));
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        yield* manager.detach(second);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            ...(normalizeThreadLoadModelSelection === undefined
              ? {}
              : { normalizeThreadLoadModelSelection }),
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }),
        ),
      );
    }),
);

it.effect("invalidates only errored threads and keeps reusable session errors cached", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { ids, manager, now, entries } = yield* seedAndOpen(["idle-failed", "idle-sib"], true);
      const [failed, sibling] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const openCached = Effect.fnUntraced(function* (entry: typeof failed) {
        const runtime = yield* manager.open({ ...entry, modelSelection, runtimePolicy });
        const pt = makeProviderThread(
          ids,
          entry.threadId,
          entry.providerSessionId,
          now,
          entry.threadId,
        );
        const resume = runtime.resumeThread({
          providerThread: pt,
          threadId: entry.threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resume;
        return { runtime, pt, resume };
      });
      const f = yield* openCached(failed);
      const s = yield* openCached(sibling);
      const q = (yield* Ref.get(state)).eventQueues.get(String(failed.providerSessionId))!;
      const publish = (e: ProviderAdapter.ProviderAdapterV2Event) =>
        f.runtime.subscribeEvents!.pipe(
          Effect.flatMap((sub) =>
            Queue.offer(q, e).pipe(Effect.andThen(sub.events.pipe(Stream.runHead))),
          ),
        );
      const resumes = (c: typeof f) =>
        Ref.get(state).pipe(
          Effect.flatMap((b) =>
            c.resume.pipe(
              Effect.andThen(Ref.get(state)),
              Effect.map((a) => a.resumeCount - b.resumeCount),
            ),
          ),
        );
      yield* publish({
        type: "provider_session.updated",
        driver: CODEX,
        providerSession: { ...f.runtime.providerSession, status: "error", lastError: "reusable" },
      });
      assert.deepEqual([yield* resumes(f), yield* resumes(s)], [0, 0]);
      yield* publish({
        type: "provider_thread.updated",
        driver: CODEX,
        providerThread: { ...f.pt, status: "error" },
      });
      assert.deepEqual([yield* resumes(s), yield* resumes(f), yield* resumes(f)], [0, 1, 0]);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
  }),
);

it.effect(
  "keeps an attached native child loaded on parent detach and unloads unattached ones when idle",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, parent, resumeChild } = yield* makeNativeChildFixture();
        yield* resumeChild;
        yield* manager.detach(parent);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
        yield* resumeChild;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })), Effect.scoped);
      const state2 = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const ids = yield* IdAllocator.IdAllocatorV2;
        const { parent, runtime } = yield* makeNativeChildFixture();
        const pt = makeProviderThread(
          ids,
          parent.threadId,
          parent.providerSessionId,
          yield* DateTime.now,
        );
        yield* startSimpleTurn(runtime, parent.threadId, pt, 1, {
          creationSource: "server",
          text: "Spawn.",
        });
        const sub = yield* runtime.subscribeEvents!;
        yield* offerTerminal(state2, parent.providerSessionId, pt.id, "native-parent-turn");
        yield* sub.events.pipe(Stream.runHead);
        yield* TestClock.adjust("1 second");
        assert.deepEqual((yield* Ref.get(state2)).unloadedNativeThreadIds, [
          "native-thread",
          "native-child-thread",
        ]);
      }).pipe(
        Effect.provide(
          layerTest({
            state: state2,
            idleTimeoutMs: 1_000,
            hasPendingBackgroundWork: Effect.succeed(true),
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect.each([
  { keptOpen: true, archive: "succeeds" },
  { keptOpen: false, archive: "succeeds" },
  { keptOpen: false, archive: "fails" },
  { keptOpen: false, archive: "hangs" },
] as const)(
  "archives an idle delegated child once parent has result (keptOpen=$keptOpen, archive=$archive)",
  ({ keptOpen, archive }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const { sink, ids, manager, now } = yield* seedAndOpen(["psm-arch-parent"]);
        const parentId = ThreadId.make("psm-arch-parent");
        const parentRunId = ids.derive.run({ threadId: parentId, ordinal: 1 });
        const sessionId = ids.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        let deliverPending: OrchestrationV2DomainEvent | undefined;
        for (const delivery of ["pending", "delivered"] as const) {
          const threadId = ThreadId.make(`psm-arch-${delivery}`);
          const runId = ids.derive.run({ threadId, ordinal: 1 });
          const taskId = ids.derive.rootNode({ runId });
          const pt = makeProviderThread(ids, threadId, sessionId, now, `native-${delivery}`);
          const created = yield* makeThreadEvent({
            idAllocator: ids,
            threadId,
            now,
            delegatedBy: parentId,
          });
          const taskEvent = (s: "pending" | "delivered") =>
            ids.allocate.event({ threadId: parentId }).pipe(
              Effect.map((id) => ({
                id,
                type: "subagent.updated" as const,
                threadId: parentId,
                nodeId: taskId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: parentId,
                  runId: parentRunId,
                  parentNodeId: ids.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned" as const,
                  createdBy: "agent" as const,
                  driver: CODEX,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: threadId,
                  nativeTaskRef: null,
                  prompt: "work",
                  title: null,
                  model: null,
                  completionDelivery: { state: s, observedByRunId: null },
                  status: "completed" as const,
                  result: "Done.",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              })),
            );
          if (delivery === "pending") deliverPending = yield* taskEvent("delivered");
          yield* sink.write({
            events: [
              {
                ...created,
                payload: { ...created.payload, forkedFrom: { type: "node", nodeId: taskId } },
              },
              yield* taskEvent(delivery),
            ],
          });
          const runtime = yield* manager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* startSimpleTurn(runtime, threadId, pt, 1, {
            createdBy: "agent",
            creationSource: "server",
          });
          const sub = yield* runtime.subscribeEvents!;
          yield* offerTerminal(state, sessionId, pt.id, `t-${delivery}`);
          yield* sub.events.pipe(Stream.runHead);
        }
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "archive:native-delivered");
        if (archive !== "succeeds") {
          if (archive === "hangs") yield* TestClock.adjust("10 seconds");
          assert.equal(yield* Queue.take(unloads), "unload:native-delivered");
          return;
        }
        yield* sink.write({ events: [deliverPending!] });
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "archive:native-pending");
        if (!keptOpen) assert.equal(yield* Queue.take(unloads), "close");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            unloads,
            ...(archive === "fails"
              ? { archive: unimplemented("refused") }
              : archive === "hangs"
                ? { archive: Effect.never }
                : {}),
            hasPendingBackgroundWork: Effect.succeed(keptOpen),
          }),
        ),
      );
    }),
);

it.effect("detaches an idle-unloaded thread so later session updates skip it", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventStore = yield* EventStore.EventStoreV2;
      const { ids, manager, now, entries } = yield* seedAndOpen(
        ["psm-idle-det-a", "psm-idle-det-b"],
        true,
      );
      const [finished, live] = entries as [(typeof entries)[0], (typeof entries)[1]];
      const runtime = yield* manager.open({ ...finished, modelSelection, runtimePolicy });
      yield* manager.open({ ...live, modelSelection, runtimePolicy });
      const pt = makeProviderThread(
        ids,
        finished.threadId,
        finished.providerSessionId,
        now,
        "native-idle-det",
      );
      yield* startSimpleTurn(runtime, finished.threadId, pt, 1, { creationSource: "server" });
      const sub = yield* runtime.subscribeEvents!;
      yield* offerTerminal(state, finished.providerSessionId, pt.id, "t-idle-det");
      yield* sub.events.pipe(Stream.runHead);
      yield* TestClock.adjust("1 second");
      assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-idle-det"]);
      const updates = yield* runtime.subscribeEvents!;
      yield* Queue.offer(
        (yield* Ref.get(state)).eventQueues.get(String(finished.providerSessionId))!,
        {
          type: "provider_session.updated",
          driver: CODEX,
          providerSession: { ...runtime.providerSession, startupPhase: "mcp", updatedAt: now },
        },
      );
      yield* updates.events.pipe(Stream.runHead);
      const count = (threadId: ThreadId, eventType: OrchestrationV2DomainEvent["type"]) =>
        eventStore.read({ threadId, eventType }).pipe(
          Stream.runCollect,
          Effect.map((e) => e.length),
        );
      assert.equal(yield* count(finished.threadId, "provider-session.detached"), 1);
      assert.equal(yield* count(finished.threadId, "provider-session.updated"), 0);
      assert.equal(yield* count(live.threadId, "provider-session.updated"), 1);
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 1_000, hasPendingBackgroundWork: Effect.succeed(true) }),
      ),
    );
  }),
);

it.effect(
  "rejects a second thread on an exclusive runtime and reopens on env/settings change",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      yield* Effect.gen(function* () {
        const { manager, entries } = yield* seedAndOpen(["psm-excl-a", "psm-excl-b"]);
        const [a, b] = entries as [(typeof entries)[0], (typeof entries)[1]];
        yield* manager.open({ ...a, modelSelection, runtimePolicy });
        assert.equal(
          (yield* manager
            .open({
              threadId: b.threadId,
              providerSessionId: a.providerSessionId,
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.flip))._tag,
          "ProviderSessionOpenError",
        );
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* manager.open({ ...a, modelSelection, runtimePolicy });
        assert.equal((yield* Ref.get(state)).openCount, 2);
        const reopen = (v: string) =>
          manager.open({
            ...a,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, environment: { GH_TOKEN: Redacted.make(v) } },
          });
        yield* reopen("work");
        yield* reopen("work");
        yield* reopen("rotated");
        assert.equal((yield* Ref.get(state)).openCount, 4);
        assert.equal((yield* Ref.get(state)).closeCount, 3);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (ws) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = `${yield* fs.makeTempDirectoryScoped()}/workspace`;
      if (ws === "file") yield* fs.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, entries } = yield* seedAndOpen([`psm-ws-${ws}`]);
        const target = entries[0]!;
        const err = yield* manager
          .open({ ...target, modelSelection, runtimePolicy: { ...runtimePolicy, cwd } })
          .pipe(Effect.flip);
        assert.instanceOf(err, ProviderWorkspaceMissingError);
        assert.equal(err.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #49432
it.effect("keeps silent process-bound background work past the pin cap", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const pending = yield* Ref.make(true);
    const probes = yield* Queue.unbounded<boolean>();
    const ended = yield* Queue.unbounded<ProviderSessionId>();
    yield* Effect.gen(function* () {
      const { manager, entries } = yield* seedAndOpen(["psm-pin-cap"]);
      const target = entries[0]!;
      yield* manager.open({ ...target, modelSelection, runtimePolicy });
      const next = TestClock.adjust("1 minute").pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(probes).pipe(Effect.as("probed" as const)),
            Queue.take(ended).pipe(Effect.as("released" as const)),
          ),
        ),
      );
      for (let m = 0; m < 5 * 60; m += 1) assert.equal(yield* next, "probed");
      assert.isTrue(yield* manager.isLive(target.providerSessionId));
      yield* Ref.set(pending, false);
      assert.equal(yield* next, "probed");
      assert.equal(yield* Queue.take(ended), target.providerSessionId);
      assert.isFalse(yield* manager.isLive(target.providerSessionId));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Ref.get(pending).pipe(
            Effect.tap((v) => Queue.offer(probes, v)),
          ),
          eventStreamsEnded: ended,
        }),
      ),
      Effect.scoped,
    );
  }),
);

// regression: #41178
it.effect(
  "defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listening = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const ended = yield* Queue.unbounded<ProviderSessionId>();
      yield* Effect.gen(function* () {
        const { manager, entries } = yield* seedAndOpen(["psm-dev-srv"]);
        const target = entries[0]!;
        yield* Ref.set(listening, new Set([target.threadId]));
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        const next = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(ended).pipe(Effect.as("released" as const)),
            ),
          ),
        );
        for (let m = 0; m < 5; m += 1) assert.equal(yield* next, "probed");
        assert.isTrue(yield* manager.isLive(target.providerSessionId));
        yield* Ref.set(listening, new Set());
        assert.equal(yield* next, "probed");
        assert.equal(yield* Queue.take(ended), target.providerSessionId);
        yield* Ref.set(listening, new Set([target.threadId]));
        yield* manager.open({ ...target, modelSelection, runtimePolicy });
        yield* manager.detach({ ...target, detail: "Settled." });
        assert.isFalse(yield* manager.isLive(target.providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded: ended,
            portDiscoveryLayer: layerPortDiscovery(listening, probes),
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "keeps an idle thread loaded in a shared session while it has a listening agent server",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listening = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const { ids, manager, now, entries } = yield* seedAndOpen(
          ["psm-shared-srv-a", "psm-shared-srv-b"],
          true,
        );
        const [a, b] = entries as [(typeof entries)[0], (typeof entries)[1]];
        const ptA = makeProviderThread(
          ids,
          a.threadId,
          a.providerSessionId,
          now,
          "native-shared-a",
        );
        const ptB = makeProviderThread(
          ids,
          b.threadId,
          b.providerSessionId,
          now,
          "native-shared-b",
        );
        yield* Ref.set(listening, new Set([a.threadId]));
        const runtime = yield* manager.open({ ...a, modelSelection, runtimePolicy });
        yield* manager.open({ ...b, modelSelection, runtimePolicy });
        yield* startSimpleTurn(runtime, a.threadId, ptA, 1, { creationSource: "server" });
        yield* startSimpleTurn(runtime, b.threadId, ptB, 1, { creationSource: "server" });
        const sub = yield* runtime.subscribeEvents!;
        yield* offerTerminal(state, a.providerSessionId, ptA.id, "t-shared-a");
        yield* sub.events.pipe(
          Stream.filter((e) => e.type === "turn.terminal"),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 minute");
        assert.isTrue(yield* Queue.take(probes));
        assert.isTrue(Option.isNone(yield* Queue.poll(unloads)));
        yield* Ref.set(listening, new Set());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Queue.take(probes));
        assert.equal(yield* Queue.take(unloads), "unload:native-shared-a");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            unloads,
            portDiscoveryLayer: layerPortDiscovery(listening, probes),
          }),
        ),
        Effect.scoped,
      );
    }),
);

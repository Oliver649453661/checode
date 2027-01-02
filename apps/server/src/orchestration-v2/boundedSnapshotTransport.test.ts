import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { boundedSnapshotProjection } from "@cheche/shared/orchestrationV2BoundedSnapshot";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Etag, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as OrchestrationHttp from "./http.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const decodeBounded = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);
const decodeStreamItem = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);
const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));

const provider = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: provider, model: "gpt-5.4" };
const projectId = ProjectId.make("project:compact-transport");
const LONG = ThreadId.make("thread:compact-transport:long");
const BODIES = ThreadId.make("thread:compact-transport:bodies");
const longRun = RunId.make("run:compact-transport:long");
const bodiesRun = RunId.make("run:compact-transport:bodies");

const threadCreated = (id: ThreadId, at: DateTime.Utc): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${id}:created`),
  type: "thread.created",
  threadId: id,
  occurredAt: at,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title: String(id),
    providerInstanceId: provider,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const runCreated = (
  threadId: ThreadId,
  runId: RunId,
  at: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${runId}:created`),
  type: "run.created",
  threadId,
  runId,
  nodeId: NodeId.make(`node:${runId}`),
  driver: ProviderDriverKind.make("codex"),
  occurredAt: at,
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: provider,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    activeAttemptId: null,
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  },
});

const baseItem = (
  threadId: ThreadId,
  runId: RunId,
  key: string,
  ordinal: number,
  at: DateTime.Utc,
) => ({
  id: TurnItemId.make(`turn-item:${threadId}:${key}`),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: key,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});

const bodiesSubagent = (at: DateTime.Utc): OrchestrationV2Subagent => ({
  id: NodeId.make(`node:${BODIES}:task`),
  threadId: BODIES,
  runId: bodiesRun,
  parentNodeId: NodeId.make(`node:${bodiesRun}`),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: provider,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Find the failing import.",
  title: null,
  model: null,
  status: "completed",
  result: "It was src/index.ts.",
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});

const bodiesEvents = (at: DateTime.Utc): OrchestrationV2DomainEvent[] => {
  const files = [{ path: "src/index.ts", kind: "modified", additions: 4, deletions: 2 }];
  return [
    threadCreated(BODIES, at),
    runCreated(BODIES, bodiesRun, at),
    {
      id: EventId.make(`ev:${BODIES}:reply-msg`),
      type: "message.updated",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: {
        id: MessageId.make(`message:${BODIES}:reply`),
        threadId: BODIES,
        runId: bodiesRun,
        nodeId: null,
        role: "assistant",
        text: "Fixed the import.",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: at,
        updatedAt: at,
      },
    },
    {
      id: EventId.make(`ev:${BODIES}:reply-item`),
      type: "turn-item.updated",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: {
        ...baseItem(BODIES, bodiesRun, "reply", 1, at),
        type: "assistant_message",
        messageId: MessageId.make(`message:${BODIES}:reply`),
        text: "Fixed the import.",
        streaming: false,
      },
    },
    {
      id: EventId.make(`ev:${BODIES}:sub`),
      type: "subagent.updated",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: bodiesSubagent(at),
    },
    {
      id: EventId.make(`ev:${BODIES}:sub-item`),
      type: "turn-item.updated",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: {
        ...baseItem(BODIES, bodiesRun, "task", 2, at),
        type: "subagent",
        subagentId: bodiesSubagent(at).id,
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: provider,
        childThreadId: null,
        prompt: bodiesSubagent(at).prompt,
        result: bodiesSubagent(at).result,
      },
    },
    {
      id: EventId.make(`ev:${BODIES}:cp`),
      type: "checkpoint.captured",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: {
        id: CheckpointId.make(`cp:${BODIES}`),
        threadId: BODIES,
        scopeId: CheckpointScopeId.make(`scope:${BODIES}`),
        runId: bodiesRun,
        nodeId: NodeId.make(`node:${bodiesRun}`),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make(`refs/che/${BODIES}`),
        status: "ready",
        files,
        capturedAt: at,
      },
    },
    {
      id: EventId.make(`ev:${BODIES}:cp-item`),
      type: "turn-item.updated",
      threadId: BODIES,
      runId: bodiesRun,
      occurredAt: at,
      payload: {
        ...baseItem(BODIES, bodiesRun, "cp", 3, at),
        type: "checkpoint",
        checkpointId: CheckpointId.make(`cp:${BODIES}`),
        scopeId: CheckpointScopeId.make(`scope:${BODIES}`),
        files,
      },
    },
  ];
};

const bodiesLiveTail = (): OrchestrationV2StoredEvent[] => {
  const at = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
  const events = bodiesEvents(at);
  return [
    events[2]!,
    events[3]!,
    {
      ...events[4]!,
      id: EventId.make(`ev:${BODIES}:progress`),
      payload: { ...bodiesSubagent(at), progress: "Checked." },
    } as OrchestrationV2DomainEvent,
  ].map((event, index) => ({ sequence: 1_000 + index, commandId: null, event }));
};

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerPlatform = Layer.merge(
  layerNode,
  ServerConfig.layerTest(process.cwd(), { prefix: "che-bounded-snapshot-" }).pipe(
    Layer.provide(layerNode),
  ),
);
const layerSettings = ServerSettings.layerTest();
const layerVcs = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
  Layer.provideMerge(
    Layer.mergeAll(VcsProcess.layer, GitVcsDriver.layer).pipe(Layer.provideMerge(layerPlatform)),
  ),
);
const layerSourceControl = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(
    ServerSourceControlHost.layer.pipe(
      Layer.provide(SecretResolverLayer.layer.pipe(Layer.provide(layerSettings))),
      Layer.provide(layerSettings),
      Layer.provide(layerVcs),
    ),
  ),
  Layer.provide(layerSettings),
  Layer.provide(layerVcs),
  Layer.provide(layerPlatform),
);
const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(layerPlatform));
const layerProjectEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      RepositoryIdentityResolver.layer.pipe(
        Layer.provide(ProcessRunner.layer),
        Layer.provide(layerSourceControl),
      ),
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(Layer.mergeAll(layerWorkspacePaths, CheProjectFileLoader.layer)),
      ),
    ),
  ),
  Layer.provide(layerPlatform),
);
const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "compact-transport" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  ),
);
const layerBaseThreads = ThreadManagementService.layer.pipe(
  Layer.provide(layerHarness),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
);
const store = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  OrchestrationEventStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);
const TestLayer = Layer.mergeAll(
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        ensureLegacyTranscript: () => Effect.void,
        getThreadSnapshot: (id) => projections.getThreadSnapshot(id).pipe(Effect.orDie),
        getThreadSnapshotWindow: (id, options) =>
          projections.getThreadSnapshotWindow(id, options).pipe(Effect.orDie),
        getThreadHistoryPage: (id, cursor, throughEntryId, conversationOnly) =>
          projections
            .getThreadHistoryPage(id, cursor, throughEntryId, conversationOnly)
            .pipe(Effect.orDie),
        streamStoredEventsFrom: (input) =>
          input?.threadId === BODIES ? Stream.fromIterable(bodiesLiveTail()) : Stream.empty,
      });
    }),
  ).pipe(Layer.provide(layerBaseThreads)),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("compact-transport")),
  }),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const at = yield* DateTime.now;
      const longItems: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`ev:${LONG}:req`),
          type: "turn-item.updated",
          threadId: LONG,
          runId: longRun,
          occurredAt: at,
          payload: {
            ...baseItem(LONG, longRun, "request", 1, at),
            type: "run_interrupt_request",
            message: "req",
          } as OrchestrationV2TurnItem,
        },
        ...Array.from({ length: 90 }, (_, i) => ({
          id: EventId.make(`ev:${LONG}:t:${i}`),
          type: "turn-item.updated" as const,
          threadId: LONG,
          runId: longRun,
          occurredAt: at,
          payload: {
            ...baseItem(LONG, longRun, `tool-${i}`, i + 2, at),
            type: "command_execution" as const,
            input: "echo",
            output: "out",
            exitCode: 0,
          },
        })),
        {
          id: EventId.make(`ev:${LONG}:res`),
          type: "turn-item.updated",
          threadId: LONG,
          runId: longRun,
          occurredAt: at,
          payload: {
            ...baseItem(LONG, longRun, "result", 92, at),
            type: "run_interrupt_result",
            message: "res",
          } as OrchestrationV2TurnItem,
        },
      ];
      for (const event of [
        threadCreated(LONG, at),
        runCreated(LONG, longRun, at),
        ...longItems,
        ...bodiesEvents(at),
      ]) {
        yield* projections.apply(event);
      }
    }),
  ),
  layerProjectEnrichment,
).pipe(Layer.provideMerge(store));

class OrchestrationApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}
const auth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
  effect.pipe(
    Effect.provideService(EnvironmentAuthenticatedPrincipal, {
      sessionId: AuthSessionId.make("compact-transport"),
      subject: "compact-transport",
      method: "browser-session-cookie",
      scopes: new Set([AuthOrchestrationReadScope]),
    }),
  ),
);
const withHttp = <A>(use: (get: (path: string) => Promise<Response>) => Promise<A>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<Layer.Success<typeof TestLayer>>();
    const appLayer = HttpApiBuilder.layer(OrchestrationApi).pipe(
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(auth),
      Layer.provide(Layer.succeedContext(context)),
      Layer.provide(NodeHttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(appLayer, { disableLogger: true })),
      ({ handler }) =>
        Effect.promise(() =>
          use((path) =>
            handler(
              new Request(`http://environment.test${path}`, {
                headers: {
                  [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
                },
              }),
            ),
          ),
        ),
      ({ dispose }) => Effect.promise(() => dispose()),
    );
  });

const firstSnapshot = (input: Parameters<typeof subscribeOrchestrationV2Thread>[0]) =>
  subscribeOrchestrationV2Thread(input).pipe(
    Effect.flatMap((stream) => Stream.runHead(stream)),
    Effect.map((head) => {
      if (head._tag !== "Some" || head.value.kind !== "snapshot") throw new Error("No snapshot");
      const decoded = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(head.value))));
      if (decoded.kind !== "snapshot") throw new Error("No snapshot");
      return { raw: head.value, decoded };
    }),
  );

it.layer(TestLayer)("compact bounded snapshot transport", (it) => {
  it.effect("HTTP: keeps compactTurnItems, compactIds, and history pages opt-in and lossless", () =>
    withHttp(async (get) => {
      const base = `/api/orchestration/threads/${encodeURIComponent(LONG)}/bounded`;
      const legacyBody = await (await get(base)).text();
      const compactBody = await (await get(`${base}?compactTurnItems=1`)).text();
      const tableBody = await (await get(`${base}?compactTurnItems=1&compactIds=1`)).text();
      assert.strictEqual(await (await get(`${base}?compactTurnItems=yes`)).text(), legacyBody);
      assert.notInclude(legacyBody, "turnItemsOmitLocalVisible");
      assert.isBelow(compactBody.length, legacyBody.length);
      assert.isBelow(tableBody.length, compactBody.length);
      const legacy = decodeBounded(legacyBody);
      const compact = decodeBounded(compactBody);
      const tabled = decodeBounded(tableBody);
      assert.deepStrictEqual(boundedSnapshotProjection(compact), legacy.projection);
      assert.deepStrictEqual(tabled, compact);
      assert.isTrue(legacy.hasMoreHistory);
      assert.strictEqual(legacy.projection.turnItems.at(-1)?.id, `turn-item:${LONG}:request`);

      const history = `/api/orchestration/threads/${encodeURIComponent(LONG)}/history?cursor=${encodeURIComponent(tabled.historyCursor!)}`;
      const plainPage = decodeHistoryPage(await (await get(history)).text());
      const tablePage = decodeHistoryPage(await (await get(`${history}&compactIds=1`)).text());
      assert.isAbove(tablePage.items.length, 0);
      assert.deepStrictEqual(tablePage, plainPage);
    }),
  );

  it.effect("WS: keeps bounded snapshots, ID tables, and deduped bodies opt-in and lossless", () =>
    Effect.gen(function* () {
      const legacy = yield* firstSnapshot({ threadId: LONG, acceptBoundedSnapshot: true });
      const compact = yield* firstSnapshot({
        threadId: LONG,
        acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true,
      });
      const table = yield* firstSnapshot({
        threadId: LONG,
        acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true,
        acceptCompactIds: true,
      });
      assert.isUndefined(legacy.decoded.turnItemsOmitLocalVisible);
      assert.notProperty(encodeStreamItem(compact.raw), "ids");
      assert.property(encodeStreamItem(table.raw), "ids");
      assert.deepStrictEqual(boundedSnapshotProjection(compact.decoded), legacy.decoded.projection);
      assert.deepStrictEqual(table.decoded, compact.decoded);

      const subscribe = (opts: Partial<Parameters<typeof subscribeOrchestrationV2Thread>[0]>) =>
        subscribeOrchestrationV2Thread({ threadId: BODIES, ...opts }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) =>
            Array.from(items, (item) =>
              decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(item)))),
            ),
          ),
        );
      const [plainSnap, ...plainTail] = yield* subscribe({
        acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true,
      });
      const [dedupedSnap, ...dedupedTail] = yield* subscribe({
        acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true,
        acceptDedupedBodies: true,
      });
      if (plainSnap?.kind !== "snapshot" || dedupedSnap?.kind !== "snapshot")
        throw new Error("No snapshot");
      assert.deepStrictEqual(
        boundedSnapshotProjection(dedupedSnap),
        boundedSnapshotProjection(plainSnap),
      );
      const payloads = (tail: typeof plainTail) =>
        tail.map((i) => (i.kind === "event" ? i.event.payload : null));
      const [reply, replyItem, progress] = payloads(plainTail);
      assert.deepStrictEqual(payloads(dedupedTail), [
        reply,
        { ...replyItem, text: "", textOmitted: true },
        { ...progress, prompt: "", promptOmitted: true, result: null, resultOmitted: true },
      ]);
    }),
  );

  describe("HTTP deduped bodies", () => {
    it.effect("blanks repeated bodies when opted in and restores identically with ID table", () =>
      withHttp(async (get) => {
        const base = `/api/orchestration/threads/${encodeURIComponent(BODIES)}/bounded`;
        const compactBody = await (await get(`${base}?compactTurnItems=1`)).text();
        const dedupedBody = await (await get(`${base}?compactTurnItems=1&dedupeBodies=1`)).text();
        const tabledBody = await (
          await get(`${base}?compactTurnItems=1&dedupeBodies=1&compactIds=1`)
        ).text();
        for (const marker of ["textOmitted", "filesOmitted", "promptOmitted", "resultOmitted"]) {
          assert.notInclude(compactBody, marker);
          assert.include(dedupedBody, marker);
        }
        assert.deepStrictEqual(
          boundedSnapshotProjection(decodeBounded(dedupedBody)),
          boundedSnapshotProjection(decodeBounded(compactBody)),
        );
        assert.deepStrictEqual(
          boundedSnapshotProjection(decodeBounded(tabledBody)),
          boundedSnapshotProjection(decodeBounded(compactBody)),
        );
      }),
    );
  });
});

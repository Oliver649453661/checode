import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestStreamEvent,
  MessageId,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  guestSessionCookieName,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter } from "effect/http";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import { encodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GuestShareService from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";

const decodeGuestStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: ({ providerSessionId }) =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("codex"),
        providerSessionId,
      }),
    ),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeGuestHttpLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "che-guest-http-" });
  const layerPlatform = Layer.mergeAll(
    NodeHttpPlatform.layer,
    NodeServices.layer,
    NodeCrypto.layer,
  );
  const layerSettings = ServerSettings.layerTest({ guestSharingEnabled: true });
  const layerCleanup = Layer.effect(
    ResourceCleanupService.ResourceCleanupService,
    Effect.gen(function* () {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      return {
        cleanupScheduledTasks: () => Effect.void,
        cleanupTerminals: () => Effect.void,
        cleanupPreviews: () => Effect.void,
        cleanupDevices: () => Effect.void,
        cleanupAttachments: (attachmentIds) =>
          Effect.forEach(
            attachmentIds,
            (attachmentId) => {
              const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
              return path === null ? Effect.void : fileSystem.remove(path).pipe(Effect.orDie);
            },
            { discard: true },
          ),
      };
    }),
  ).pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform));
  const layerOrchestration = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "guest-http" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  const layerConnect = Layer.succeed(
    CloudManagedEndpointRuntime,
    CloudManagedEndpointRuntime.of({
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: Effect.succeed({
        pid: 1,
        readyConnections: 1,
        hostname: "env.che.test",
        origin: null,
        protocol: "http2",
      }),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );
  const layerProviders = ProviderRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layer<never>({ drivers: [], configMap: {} }).pipe(
          Layer.provide(
            Layer.merge(
              ModelManifest.layerTest,
              SecretResolver.layer.pipe(Layer.provide(layerSettings)),
            ),
          ),
        ),
        ModelManifest.layerTest,
        ProviderLatestVersions.layer.pipe(Layer.provide(FetchHttpClient.layer)),
        layerConfig,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerPlatform),
  );
  const layerGuestShares = GuestShareService.layer;
  return layerGuestShares.pipe(
    Layer.provideMerge(
      CommandOutputHub.layer.pipe(
        Layer.provideMerge(layerOrchestration.pipe(Layer.provide(layerCleanup))),
      ),
    ),
    Layer.provide(layerProviders),
    Layer.provideMerge(layerSettings),
    Layer.provide(layerConnect),
    Layer.provide(
      AnalyticsService.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      ),
    ),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerPlatform),
  );
};

it.live("negotiates compact guest SSE snapshots and history pages on the wire", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:guest-compact");
      const runId = RunId.make("run:guest-compact");
      const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
      const layerGuest = makeGuestHttpLayer();
      const context = yield* Layer.build(layerGuest);
      const orchestrator = yield* Orchestrator.OrchestratorV2.pipe(Effect.provide(context));
      const eventSink = yield* EventSink.EventSinkV2.pipe(Effect.provide(context));
      const guestShares = yield* GuestShareService.GuestShareService.pipe(Effect.provide(context));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:guest-compact"),
        title: "Compact guest",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:guest-compact-item"),
            type: "turn-item.updated",
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:guest-1"),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "assistant_message",
              status: "completed",
              title: null,
              messageId: MessageId.make("msg:guest-1"),
              text: "Compact guest wire check",
              streaming: false,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      const { share, url } = yield* guestShares.create({ threadId });
      const shareId = share.id;
      const { token } = yield* guestShares.redeem({
        credential: url.slice(url.indexOf("#") + 1),
        name: "Sam",
      });
      const layerApp = GuestHttp.layer.pipe(
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const cookie = `${guestSessionCookieName(shareId)}=${token}`;

      const readFirstSse = (query: string) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://localhost${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${shareId}${query}`,
                { headers: { cookie } },
              ),
            ),
          );
          assert.strictEqual(response.status, 200);
          assert.strictEqual(response.headers.get("cache-control"), "no-store, no-transform");
          const reader = response.body!.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (true) {
            const chunk = yield* Effect.promise(() => reader.read());
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const line = buffer
              .split("\n")
              .find((entry) => entry.startsWith("data: ") && entry.includes('"type":"thread"'));
            if (line !== undefined) {
              yield* Effect.promise(() => reader.cancel());
              return line.slice("data: ".length);
            }
          }
          return assert.fail("Expected a thread SSE event.");
        });

      const defaultRawJson = yield* readFirstSse("");
      assert.isUndefined(
        (JSON.parse(defaultRawJson) as { readonly item: { readonly ids?: ReadonlyArray<string> } })
          .item.ids,
      );
      const defaultDecodedEvent = decodeGuestStreamEvent(defaultRawJson);
      assert.strictEqual(defaultDecodedEvent.type, "thread");
      if (defaultDecodedEvent.type === "thread" && defaultDecodedEvent.item.kind === "snapshot") {
        assert.isUndefined(defaultDecodedEvent.item.turnItemsOmitLocalVisible);
        assert.strictEqual(defaultDecodedEvent.item.projection.turnItems.length, 1);
      }

      const compactRawJson = yield* readFirstSse("&compactTurnItems=1&dedupeBodies=1&compactIds=1");
      assert.isArray(
        (JSON.parse(compactRawJson) as { readonly item: { readonly ids?: ReadonlyArray<string> } })
          .item.ids,
      );
      const decodedEvent = decodeGuestStreamEvent(compactRawJson);
      assert.strictEqual(decodedEvent.type, "thread");
      if (decodedEvent.type === "thread" && decodedEvent.item.kind === "snapshot") {
        assert.strictEqual(decodedEvent.item.turnItemsOmitLocalVisible, true);
        assert.strictEqual(decodedEvent.item.projection.turnItems.length, 0);
        assert.strictEqual(
          decodedEvent.item.projection.visibleTurnItems[0]?.item.id,
          TurnItemId.make("item:guest-1"),
        );
      }

      const historyCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item:guest-1"),
        position: 0,
      });
      const defaultHistoryResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=${encodeURIComponent(historyCursor)}`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultHistoryResponse.status, 200);
      assert.isUndefined(
        (
          (yield* Effect.promise(() => defaultHistoryResponse.json())) as {
            readonly ids?: ReadonlyArray<string>;
          }
        ).ids,
      );

      const historyResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=${encodeURIComponent(historyCursor)}&compactIds=1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(historyResponse.status, 200);
      const rawHistory = (yield* Effect.promise(() => historyResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isArray(rawHistory.ids);
      const decodedHistory = decodeHistoryPage(rawHistory);
      assert.isArray(decodedHistory.items);
    }),
  ),
);

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  ServerConfigStreamEvent,
  type ServerConfigStreamEvent as ServerConfigStreamEventType,
  ServerProvider,
  WS_METHODS,
  UsageLimitSourceId,
  compactProviderModelCapabilities,
  diffServerSettingsWire,
  encodeSparseServerSettings,
  serverConfigSnapshotDigest,
  serverConfigSnapshotUnchangedEvent,
} from "@cheche/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@cheche/shared/keybindings";
import { DEFAULT_SOCKET_ACK_WINDOW, splitSocketFrame } from "@cheche/shared/socketFrameParts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { makeEnvironmentServerConfigState } from "../state/server.ts";
import * as RpcSession from "./session.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketListener = (event: {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
}) => void;

class TestWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = TestWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly url: string;
  readonly sentChanges: Queue.Queue<void>;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();
  constructor(url: string, sentChanges: Queue.Queue<void>) {
    this.url = url;
    this.sentChanges = sentChanges;
  }
  addEventListener(type: SocketEventType, listener: SocketListener) {
    const set = this.listeners.get(type) ?? new Set<SocketListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string) {
    this.sent.push(data);
    Queue.offerUnsafe(this.sentChanges, undefined);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === TestWebSocket.CLOSED) return;
    this.readyState = TestWebSocket.CLOSED;
    for (const l of this.listeners.get("close") ?? []) l({ code, reason, type: "close" });
  }
  open() {
    this.readyState = TestWebSocket.OPEN;
    for (const l of this.listeners.get("open") ?? []) l({ type: "open" });
  }
  serverMessage(data: string) {
    for (const l of this.listeners.get("message") ?? []) l({ data, type: "message" });
  }
}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws?wsTicket=test",
  httpAuthorization: null,
  target: TARGET,
};
const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "che_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
});
const RpcAck = Schema.TaggedStruct("Ack", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
});
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRpcRequest = Schema.is(RpcRequest);
const isRpcAck = Schema.is(RpcAck);
const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const ENCODED_SERVER_CONFIG = encodeServerConfig(SERVER_CONFIG);
const THEME_SERVER_CONFIG: ServerConfigType = {
  ...SERVER_CONFIG,
  environment: {
    ...SERVER_CONFIG.environment,
    capabilities: { ...SERVER_CONFIG.environment.capabilities, environmentThemes: true },
  },
};
const SOURCE_SERVER_CONFIG: ServerConfigType = {
  ...THEME_SERVER_CONFIG,
  environment: {
    ...THEME_SERVER_CONFIG.environment,
    capabilities: { ...THEME_SERVER_CONFIG.environment.capabilities, usageLimitSources: true },
  },
};
const PROVIDER = Schema.decodeSync(ServerProvider)({
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
  slashCommands: [{ name: "compact" }],
});
const COMPACT_PROVIDER: ServerConfigType["providers"][number] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [{ slug: "gpt-a", name: "GPT A", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const sentAcks = (socket: TestWebSocket, requestId: string | number) =>
  socket.sent
    .map((m) => decodeJson(m))
    .filter(isRpcAck)
    .filter((a) => String(a.requestId) === String(requestId));

const makeFactory = Effect.fn("TestRpcSessionFactory.make")(function* (
  options: RpcSession.RpcSessionOptions = {},
) {
  const sentChanges = yield* Queue.unbounded<void>();
  const sockets = Object.assign([] as TestWebSocket[], { changes: yield* Queue.unbounded<void>() });
  const layer = RpcSession.layer(options).pipe(
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, (url) => {
        const socket = new TestWebSocket(url, sentChanges);
        sockets.push(socket);
        Queue.offerUnsafe(sockets.changes, undefined);
        return socket as unknown as globalThis.WebSocket;
      }),
    ),
  );
  return { factory: yield* RpcSession.RpcSessionFactory.pipe(Effect.provide(layer)), sockets };
});
const awaitSocket = Effect.fn("awaitSocket")(function* (
  sockets: ReadonlyArray<TestWebSocket> & { readonly changes: Queue.Queue<void> },
  index = 0,
) {
  while (!sockets[index]) yield* Queue.take(sockets.changes);
  return sockets[index]!;
});
const awaitRequest = Effect.fn("awaitRequest")(function* (socket: TestWebSocket, index = 0) {
  for (;;) {
    const req = socket.sent.map((m) => decodeJson(m)).filter(isRpcRequest)[index];
    if (req) return req;
    yield* Queue.take(socket.sentChanges);
  }
});
const completeInitialConfig = Effect.fn("completeInitialConfig")(function* (
  socket: TestWebSocket,
  config: unknown = ENCODED_SERVER_CONFIG,
  payload: unknown = {},
) {
  const req = yield* awaitRequest(socket);
  expect(req).toMatchObject({ _tag: "Request", tag: WS_METHODS.subscribeServerConfig, payload });
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: req.id,
      values: [{ version: 1, type: "snapshot", config }],
    }),
  );
});
const publishConfigEvents = Effect.fn("publishConfigEvents")(function* (
  socket: TestWebSocket,
  events: ReadonlyArray<ServerConfigStreamEventType>,
) {
  const req = yield* awaitRequest(socket);
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: req.id,
      values: events.map((e) => encodeServerConfigStreamEvent(e)),
    }),
  );
});
const openSession = Effect.fn("openSession")(function* (params?: {
  readonly options?: RpcSession.RpcSessionOptions;
  readonly prepared?: PreparedConnection;
  readonly config?: unknown;
  readonly expectedPayload?: unknown;
}) {
  const { factory, sockets } = yield* makeFactory(params?.options);
  const session = yield* factory.connect(params?.prepared ?? PREPARED);
  const ready = yield* Effect.forkChild(session.ready);
  const socket = yield* awaitSocket(sockets);
  socket.open();
  yield* completeInitialConfig(socket, params?.config, params?.expectedPayload);
  yield* Fiber.join(ready);
  return { factory, sockets, session, socket };
});
const makeMemoryCacheStore = (initialConfig?: ServerConfigType) => {
  const configs = new Map<EnvironmentId, ServerConfigType>(
    initialConfig ? [[initialConfig.environment.environmentId, initialConfig]] : [],
  );
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: (id) => Effect.sync(() => Option.fromUndefinedOr(configs.get(id))),
    saveServerConfig: (id, config) => Effect.sync(() => void configs.set(id, config)),
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: (id) => Effect.sync(() => void configs.delete(id)),
  });
};

describe("RpcSessionFactory", () => {
  it.effect.each([true, false])(
    "reuses cached config digest only for matching environmentId (same: %s)",
    (same) =>
      Effect.gen(function* () {
        const cached = {
          ...SERVER_CONFIG,
          environment: same
            ? SERVER_CONFIG.environment
            : { ...SERVER_CONFIG.environment, environmentId: EnvironmentId.make("other") },
          settings: { ...SERVER_CONFIG.settings, keepScreenOn: true },
        };
        const { factory, sockets } = yield* makeFactory({ sparseSettings: true }).pipe(
          Effect.provide(
            Layer.succeed(Persistence.EnvironmentCacheStore, makeMemoryCacheStore(cached)),
          ),
        );
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        const req = yield* awaitRequest(socket);
        if (!same) {
          expect(req.payload).not.toHaveProperty("knownConfigDigest");
          yield* completeInitialConfig(socket, ENCODED_SERVER_CONFIG, {
            sparseSettings: true,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          });
          yield* Fiber.join(ready);
          expect((yield* session.initialConfig).settings.keepScreenOn).toBe(false);
          return;
        }
        expect(req.payload).toMatchObject({
          knownConfigDigest: serverConfigSnapshotDigest(cached),
        });
        yield* publishConfigEvents(socket, [serverConfigSnapshotUnchangedEvent(cached)]);
        yield* Fiber.join(ready);
        expect((yield* session.initialConfig).settings.keepScreenOn).toBe(true);
        const changes = yield* session.subscribeServerConfig({ sparseSettings: true }).pipe(
          Stream.filter((e) => e.type === "settingsUpdated"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* publishConfigEvents(socket, [
          {
            version: 1,
            type: "settingsPatched",
            payload: diffServerSettingsWire(cached.settings, {
              ...cached.settings,
              backgroundCompactionEnabled: true,
            }),
          },
        ]);
        expect(Option.getOrThrow(yield* Fiber.join(changes))).toMatchObject({
          type: "settingsUpdated",
          payload: { settings: { keepScreenOn: true, backgroundCompactionEnabled: true } },
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects invalid config, mismatched environmentId, and server-interrupted config streams",
    () =>
      Effect.gen(function* () {
        const bad = yield* makeFactory();
        const badSession = yield* bad.factory.connect(PREPARED);
        const badReady = yield* badSession.ready.pipe(Effect.exit, Effect.forkChild);
        const badSock = yield* awaitSocket(bad.sockets);
        badSock.open();
        yield* completeInitialConfig(badSock, { ...ENCODED_SERVER_CONFIG, cwd: 42 });
        expect(yield* Fiber.join(badReady)).toMatchObject({
          _tag: "Failure",
          cause: { reasons: [{ _tag: "Fail", error: { reason: "unsupported" } }] },
        });

        const mismatch = yield* makeFactory();
        const mSession = yield* mismatch.factory.connect(PREPARED);
        const mReady = yield* Effect.forkChild(Effect.flip(mSession.ready));
        const mSock = yield* awaitSocket(mismatch.sockets);
        mSock.open();
        yield* completeInitialConfig(mSock, {
          ...ENCODED_SERVER_CONFIG,
          environment: { ...ENCODED_SERVER_CONFIG.environment, environmentId: "environment-2" },
        });
        expect(yield* Fiber.join(mReady)).toMatchObject({ reason: "configuration" });

        const { session, socket } = yield* openSession();
        const closed = yield* Effect.forkChild(Effect.flip(session.closed));
        const req = yield* awaitRequest(socket);
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: req.id,
            exit: {
              _tag: "Failure",
              cause: [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "EnvironmentAuthorizationError",
                    message: "denied",
                    requiredScope: "orchestration:read",
                  },
                },
              ],
            },
          }),
        );
        const err = yield* Fiber.join(closed);
        expect(err).toBeInstanceOf(ConnectionBlockedError);
        expect(err).toMatchObject({ reason: "permission" });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reassembles split UTF-8 snapshots, tracks socket lifecycle, and keeps reading after full-buffer close",
    () =>
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        expect(socket.url).toBe(
          `${PREPARED.socketUrl}&frameParts=1&ackWindow=${DEFAULT_SOCKET_ACK_WINDOW}`,
        );
        socket.open();
        const req = yield* awaitRequest(socket);
        const config = { ...SERVER_CONFIG, cwd: "/" + "é€😀x".repeat(8 * 1024) };
        const frame = encodeJson({
          _tag: "Chunk",
          requestId: req.id,
          values: [{ version: 1, type: "snapshot", config: encodeServerConfig(config) }],
        });
        for (const part of splitSocketFrame(frame)) socket.serverMessage(part);
        yield* Fiber.join(ready);
        expect(yield* session.initialConfig).toEqual(config);

        const probe = yield* session.probe.pipe(Effect.withSpan("caller"), Effect.forkChild);
        const probeReq = yield* awaitRequest(socket, 1);
        expect(yield* session.awaitingReply).toBe(true);
        const rawProbe = decodeJson(socket.sent.at(-1)!) as Record<string, unknown>;
        expect(typeof rawProbe.traceId).toBe("string");
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: probeReq.id,
            exit: { _tag: "Success", value: {} },
          }),
        );
        yield* Fiber.join(probe);
        expect(yield* session.awaitingReply).toBe(false);

        socket.close(1012, "restart");
        expect(yield* Effect.flip(session.closed)).toBeInstanceOf(ConnectionTransientError);
      }).pipe(Effect.scoped),
  );

  it.effect("handles idle pings, throttled timer wakes, and timeout closure", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock;
      let extraDelay = 0;
      const clock: Clock.Clock = {
        ...baseClock,
        sleep: (d) => {
          const ms = Duration.toMillis(d);
          if (extraDelay > 0 && Number.isFinite(ms)) {
            const e = extraDelay;
            extraDelay = 0;
            return baseClock.sleep(Duration.millis(ms + e));
          }
          return baseClock.sleep(d);
        },
      };
      const { factory, sockets } = yield* makeFactory({ pingInterval: "10 seconds" });
      const session = yield* factory
        .connect(PREPARED)
        .pipe(Effect.provideService(Clock.Clock, clock));
      const ready = yield* Effect.forkChild(session.ready);
      const closed = yield* Effect.forkChild(Effect.flip(session.closed));
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(ready);
      const pings = () => socket.sent.filter((f) => f === '{"_tag":"Ping"}').length;
      yield* TestClock.adjust("7 seconds");
      socket.serverMessage(encodeJson({ _tag: "Pong" }));
      extraDelay = 16_000;
      yield* TestClock.adjust("3 seconds");
      expect(pings()).toBe(0);
      yield* TestClock.adjust("23 seconds");
      expect(pings()).toBe(1);
      expect(closed.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(closed)).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "transport",
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("batches windowed Acks from chunk 1 while keeping terminal streams 1-for-1", () =>
    Effect.gen(function* () {
      const ackConfig = {
        ...ENCODED_SERVER_CONFIG,
        environment: {
          ...ENCODED_SERVER_CONFIG.environment,
          capabilities: { ...ENCODED_SERVER_CONFIG.environment.capabilities, wsAckWindow: 4 },
        },
      };
      const { session, socket } = yield* openSession({
        prepared: {
          ...PREPARED,
          descriptor: {
            ...SERVER_CONFIG.environment,
            capabilities: { ...SERVER_CONFIG.environment.capabilities, wsAckWindow: 4 },
          },
        },
        config: ackConfig,
      });
      yield* TestClock.adjust(0);
      const req0 = yield* awaitRequest(socket, 0);
      const observed = yield* Queue.unbounded<ServerConfigStreamEventType>();
      const sub = yield* session.subscribeServerConfig({}).pipe(
        Stream.runForEach((e) => Queue.offer(observed, e)),
        Effect.forkChild,
      );
      yield* Queue.take(observed);
      for (let i = 0; i < 3; i++) {
        yield* publishConfigEvents(socket, [
          { version: 1, type: "keybindingsUpdated", payload: { keybindings: [], issues: [] } },
        ]);
        yield* Queue.take(observed);
      }
      yield* TestClock.adjust(0);
      expect(sentAcks(socket, req0.id)).toHaveLength(1);
      yield* Fiber.interrupt(sub);

      const termOut = yield* Queue.unbounded<unknown>();
      const termFib = yield* session.client[WS_METHODS.terminalAttach]({
        threadId: "t1",
        terminalId: "default",
      }).pipe(
        Stream.runForEach((e) => Queue.offer(termOut, e)),
        Effect.forkChild,
      );
      const termReq = yield* awaitRequest(socket, 1);
      socket.serverMessage(
        encodeJson({
          _tag: "Chunk",
          requestId: termReq.id,
          values: [{ type: "output", threadId: "t1", terminalId: "default", data: "hi" }],
        }),
      );
      yield* Queue.take(termOut);
      yield* TestClock.adjust(0);
      expect(sentAcks(socket, termReq.id)).toHaveLength(1);
      yield* Fiber.interrupt(termFib);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "expands compactSnapshot, modelCapabilityProfiles, settingsPatched, and keybinding overrides",
    () =>
      Effect.gen(function* () {
        const descriptors = [
          {
            id: "effort",
            label: "Effort",
            type: "select" as const,
            currentValue: "high",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ];
        const fullProviders = [
          {
            ...COMPACT_PROVIDER,
            models: [
              {
                slug: "gpt-a",
                name: "GPT A",
                isCustom: false,
                capabilities: { optionDescriptors: descriptors },
              },
              {
                slug: "gpt-b",
                name: "GPT B",
                isCustom: false,
                capabilities: { optionDescriptors: descriptors },
              },
            ],
          },
        ];
        const compacted = compactProviderModelCapabilities(fullProviders);
        const initialSettings = { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const };
        const { factory, sockets } = yield* makeFactory({
          keybindingsOverridesOnly: true,
          modelCapabilityProfiles: true,
          sparseSettings: true,
        });
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        const req = yield* awaitRequest(socket);
        expect(req.payload).toMatchObject({
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          workspaceSnapshotsOnDemand: true,
        });
        const { settings: _s, ...base } = SERVER_CONFIG;
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: req.id,
            values: [
              encodeServerConfigStreamEvent({
                version: 1,
                type: "compactSnapshot",
                config: {
                  ...base,
                  keybindingsOverridesOnly: true,
                  providers: compacted.providers,
                  ...(compacted.modelCapabilityProfiles
                    ? { modelCapabilityProfiles: compacted.modelCapabilityProfiles }
                    : {}),
                  sparseSettings: encodeSparseServerSettings(initialSettings),
                },
              }),
            ],
          }),
        );
        yield* Fiber.join(ready);
        const init = yield* session.initialConfig;
        expect(init.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
        expect(init.providers).toEqual(fullProviders);
        expect(init.settings).toEqual(initialSettings);
        const overrideRule = compileResolvedKeybindingsConfig([
          { key: "mod+alt+k", command: "terminal.toggle" },
        ]);
        const started = yield* Deferred.make<void>();
        const eventsFib = yield* session
          .subscribeServerConfig({
            keybindingsOverridesOnly: true,
            modelCapabilityProfiles: true,
            sparseSettings: true,
          })
          .pipe(
            Stream.tap(() => Deferred.succeed(started, undefined)),
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          );
        yield* Deferred.await(started);
        yield* publishConfigEvents(socket, [
          {
            version: 1,
            type: "keybindingsUpdated",
            payload: { keybindings: overrideRule, issues: [], overridesOnly: true },
          },
        ]);
        const received = Array.from(yield* Fiber.join(eventsFib));
        expect(
          received[1]?.type === "keybindingsUpdated"
            ? received[1].payload.keybindings.filter((r) => r.command === "terminal.toggle")
            : [],
        ).toEqual(overrideRule);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back on missing delta baseline, replays discovery/checkStamp deltas, and scopes environmentThemes",
    () =>
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory({
          providerStatusDeltas: true,
          modelCapabilityProfiles: true,
          usageLimitSources: true,
        });
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        const firstReq = yield* awaitRequest(socket, 0);
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: firstReq.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: encodeServerConfig({ ...SOURCE_SERVER_CONFIG, providers: [] }),
              },
            ],
          }),
        );
        yield* Fiber.join(ready);

        const recovered =
          yield* Deferred.make<ReadonlyArray<ServerConfigType["providers"][number]>>();
        const sub = yield* session
          .subscribeServerConfig({
            providerStatusDeltas: true,
            modelCapabilityProfiles: true,
            usageLimitSources: true,
          })
          .pipe(
            Stream.runForEach((e) =>
              e.type === "snapshot" && e.config.providers.length === 1
                ? Deferred.succeed(recovered, e.config.providers).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkChild,
          );
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: firstReq.id,
            values: [
              {
                version: 1,
                type: "checkStampsUpdated",
                payload: {
                  providers: [
                    { instanceId: PROVIDER.instanceId, checkedAt: "2026-04-10T00:05:00.000Z" },
                  ],
                },
              },
            ],
          }),
        );
        const replacementReq = yield* awaitRequest(socket, 1);
        expect(replacementReq.payload).not.toHaveProperty("providerStatusDeltas");
        expect(replacementReq.payload).not.toHaveProperty("checkStampDeltas");
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: replacementReq.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: encodeServerConfig({ ...SOURCE_SERVER_CONFIG, providers: [PROVIDER] }),
              },
            ],
          }),
        );
        expect((yield* Deferred.await(recovered)).map((p) => p.instanceId)).toEqual([
          PROVIDER.instanceId,
        ]);
        yield* Fiber.interrupt(sub);

        const remoteTarget = new RelayConnectionTarget({
          environmentId: EnvironmentId.make("environment-remote"),
          label: "Remote",
        });
        const remotePrepared: PreparedConnection = {
          ...PREPARED,
          environmentId: remoteTarget.environmentId,
          label: remoteTarget.label,
          target: remoteTarget,
        };
        const scoped = yield* makeFactory({
          environmentThemes: (t) => t._tag === "PrimaryConnectionTarget",
        });
        const remoteSession = yield* scoped.factory.connect(remotePrepared);
        const rReady = yield* Effect.forkChild(remoteSession.ready);
        const rSock = yield* awaitSocket(scoped.sockets, 0);
        rSock.open();
        const rReq = yield* awaitRequest(rSock);
        expect(Object.hasOwn(rReq.payload as Record<string, unknown>, "environmentThemes")).toBe(
          false,
        );
        rSock.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: rReq.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: {
                  ...ENCODED_SERVER_CONFIG,
                  environment: {
                    ...ENCODED_SERVER_CONFIG.environment,
                    environmentId: remoteTarget.environmentId,
                  },
                },
              },
            ],
          }),
        );
        yield* Fiber.join(rReady);
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: remoteTarget,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(remoteSession)),
          prepared: yield* SubscriptionRef.make(Option.some(remotePrepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const state = yield* makeEnvironmentServerConfigState({
          environmentThemes: (t) => t._tag === "PrimaryConnectionTarget",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, makeMemoryCacheStore()),
        );
        expect(
          Option.isSome(
            yield* SubscriptionRef.changes(state).pipe(
              Stream.filter(Option.isSome),
              Stream.runHead,
            ),
          ),
        ).toBe(true);
        void UsageLimitSourceId;
        void Cause;
        void Exit;
      }).pipe(Effect.scoped),
  );
});

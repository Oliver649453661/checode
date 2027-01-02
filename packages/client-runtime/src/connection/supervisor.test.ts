import {
  AuthStandardClientScopes,
  EnvironmentId,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@cheche/contracts";
import {
  RelayAccessTokenType,
  RelayEnvironmentConnectScope,
  RelayPublicClientId,
} from "@cheche/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import { RelayClientTracer } from "@cheche/shared/relayTracing";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { fetchEnvironmentSessionState } from "../state/session.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import { presentConnectionState } from "./presentation.ts";
import { connectionRouteId, entryWithRoutes, isLearned, mergeLearnedRoutes } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});
const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY_TARGET,
  profile: Option.none(),
  enabled: true,
};
const SSH_ENTRY: ConnectionCatalogEntry = {
  target: new SshConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId: "ssh-connection",
  }),
  profile: Option.none(),
  enabled: true,
};
const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};
const PROBE_CAPABLE_CONFIG = {
  environment: { capabilities: { connectionProbe: true } },
} as ServerConfig;

const bearerRoute = (connectionId: string, httpBaseUrl: string, network?: "tailscale") => ({
  target: new BearerConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId,
  }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      ...(network ? { network } : {}),
    }),
  ),
});
const LAN_ROUTE = bearerRoute("bearer:lan", "http://192.168.1.10:3773/");
const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};
const LAN_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  ...LAN_ENTRY,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
};

const preparedFor = (target: ConnectionTarget): PreparedConnection => ({
  ...PREPARED_CONNECTION,
  target,
});
const transient = (detail = "Connection failed.") =>
  new ConnectionTransientError({ reason: "transport", detail });
const blocked = (detail = "Authentication required.") =>
  new ConnectionBlockedError({ reason: "authentication", detail });
const hostRefusal = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    detail: "Invalid credential.",
    hop: "server",
  });
const failingReplacement = (attempt: number, target: ConnectionTarget) =>
  attempt === 2
    ? Effect.fail(transient("Replacement failed."))
    : Effect.succeed(preparedFor(target));
const awaitState = (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (v: SupervisorConnectionState) => boolean,
) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly readNetworkStatus?: Effect.Effect<NetworkStatus>;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly configEvents?: Stream.Stream<ServerConfigStreamEvent>;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly checkHost?: (prepared: PreparedConnection) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly preflight?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RoutePreflight>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({ sequence: 0, reason: "application-active" });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);
  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (p: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const attemptP = yield* Ref.updateAndGet(prepareCount, (c) => c + 1);
    const prepared = options?.prepare
      ? yield* options.prepare(attemptP, target)
      : PREPARED_CONNECTION;
    yield* reportProgress({ stage: "opening", prepared });
    const attempt = yield* Ref.updateAndGet(sessionCount, (c) => c + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (s) => [...s, closed]);
    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: {} as WsRpcProtocolClient,
        initialConfig: options?.initialConfig?.(attempt) ?? Effect.never,
        subscribeServerConfig: () =>
          options?.configEvents ??
          Stream.fromEffect(
            (options?.initialConfig?.(attempt) ?? Effect.never).pipe(Effect.orDie),
          ).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          ),
        ready: options?.ready?.(attempt) ?? Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: options?.inboundFrames ?? Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(attempt) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (c) => c + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );
    yield* reportProgress({ stage: "synchronizing", prepared, session });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, {
      status: options?.readNetworkStatus ?? SubscriptionRef.get(networkStatus),
      changes: SubscriptionRef.changes(networkStatus),
    }),
    Layer.succeed(ConnectionWakeups.ConnectionWakeups, {
      changes: SubscriptionRef.changes(wakeups).pipe(
        Stream.drop(1),
        Stream.map((e) => e.reason),
      ),
    }),
    Layer.succeed(ConnectionDriver.ConnectionDriver, {
      connect: (entry, reportProgress) =>
        reportProgress({ stage: "preparing" }).pipe(
          Effect.andThen(
            ConnectionDriver.connectOverRoutes(entry, checkRoute, (r) =>
              connectRoute(r.target, reportProgress),
            ),
          ),
        ),
      preflight: (_entry, route) =>
        options?.preflight?.(route) ??
        checkRoute(route).pipe(
          Effect.map((c): ConnectionDriver.RoutePreflight => (c === "answered" ? "ready" : c)),
        ),
      checkHost: (prepared) =>
        options?.checkHost?.(prepared) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
    }),
  );
  return {
    dependencies,
    start: (entry: ConnectionCatalogEntry) =>
      EnvironmentSupervisor.make(entry, { initiallyDesired: true }).pipe(
        Effect.provide(dependencies),
      ),
    prepareCount,
    sessionCount,
    releaseCount,
    setNetworkStatus: (s: NetworkStatus) => SubscriptionRef.set(networkStatus, s),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (e) => ({ sequence: e.sequence + 1, reason })),
    closeLatestSession: (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) =>
      Ref.get(closedSessions).pipe(
        Effect.flatMap((s) => (s.at(-1) ? Deferred.done(s.at(-1)!, exit) : Effect.void)),
      ),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect(
    "allows offline retry and primary connect, and cancels relay setup on disconnect or offline without a second network read",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ networkStatus: "offline" });
        const relay = yield* h.start(RELAY_ENTRY);
        yield* awaitState(relay.state, (s) => s.phase === "offline");
        expect(yield* Ref.get(h.prepareCount)).toBe(0);
        yield* h.setNetworkStatus("online");
        yield* awaitState(relay.state, (s) => s.phase === "connected");

        const retryH = yield* makeHarness({
          networkStatus: "offline",
          prepare: () => Effect.sleep("1 second").pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const retrySup = yield* retryH.start(RELAY_ENTRY);
        yield* awaitState(retrySup.state, (s) => s.phase === "offline");
        yield* retrySup.connect;
        yield* retrySup.retryNow;
        yield* TestClock.adjust("1 second");
        const retried = yield* awaitState(
          retrySup.state,
          (s) => s.phase === "connected" || s.phase === "offline",
        );
        expect(retried.phase).toBe("connected");

        const primaryH = yield* makeHarness({ networkStatus: "offline" });
        const primary = yield* primaryH.start(TARGET_ENTRY);
        const connected = yield* awaitState(primary.state, (s) => s.phase === "connected");
        expect(connected.network).toBe("unknown");

        for (const phase of ["available", "offline"]) {
          const reads = yield* Queue.unbounded<NetworkStatus>();
          yield* Queue.offer(reads, "online");
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<PreparedConnection>();
          const cancelH = yield* makeHarness({
            readNetworkStatus: Queue.take(reads),
            prepare: () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
          });
          const cancelSup = yield* cancelH.start(RELAY_ENTRY);
          yield* Deferred.await(started);
          if (phase === "offline") {
            yield* cancelH.setNetworkStatus("offline");
            yield* TestClock.adjust("1 second");
          } else {
            yield* cancelSup.disconnect;
          }
          yield* Deferred.succeed(release, PREPARED_CONNECTION);
          const state = yield* awaitState(cancelSup.state, (s) => s.phase === phase);
          expect(state.attempt).toBe(phase === "offline" ? 1 : 0);
          expect(yield* Ref.get(cancelH.sessionCount)).toBe(0);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "polls approval-pending at 4s without backoff, converts defects, and honors blocked + wakeup signals",
    () =>
      Effect.gen(function* () {
        const pending = new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Code K7QM-2XFD.",
        });
        const approvalH = yield* makeHarness({
          prepare: (attempt) => Effect.fail(attempt <= 3 ? pending : transient("down")),
        });
        const approvalSup = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(approvalH.dependencies));
        for (let attempt = 1; attempt <= 3; attempt++) {
          const w = yield* awaitState(
            approvalSup.state,
            (s) => s.phase === "backoff" && s.attempt === attempt,
          );
          expect((w.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBe(4_000);
          yield* TestClock.adjust("4 seconds");
        }
        const failed = yield* awaitState(
          approvalSup.state,
          (s) => s.phase === "backoff" && s.attempt === 4,
        );
        expect((failed.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBeLessThanOrEqual(2_000);

        const logs: unknown[] = [];
        const defectH = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1 ? Effect.die(new Error("boom")) : Effect.succeed(PREPARED_CONNECTION),
        });
        const defectSup = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              defectH.dependencies,
              Logger.layer(
                [
                  Logger.make(({ message, fiber }) => {
                    logs.push([message, fiber.getRef(References.CurrentLogAnnotations)]);
                  }),
                ],
                { mergeWithExisting: false },
              ),
            ),
          ),
        );
        yield* awaitState(defectSup.state, (s) => s.phase === "backoff");
        expect(logs).toHaveLength(1);
        yield* TestClock.adjust("3 seconds");
        yield* awaitState(defectSup.state, (s) => s.phase === "connected");

        const blockedH = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
        });
        const blockedSup = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(blockedH.dependencies));
        yield* awaitState(blockedSup.state, (s) => s.phase === "blocked");
        yield* TestClock.adjust("1 hour");
        expect(yield* Ref.get(blockedH.prepareCount)).toBe(1);
        yield* blockedH.wake("credentials-changed");
        yield* awaitState(blockedSup.state, (s) => s.phase === "connected");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "ignores wakeups during in-flight setup, handles slow SSH preparation, and reconnects on close without false failure",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          prepare: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const sup = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(h.dependencies));
        yield* Deferred.await(started);
        yield* Effect.all([h.wake("credentials-changed"), h.wake("application-active")], {
          concurrency: "unbounded",
        });
        yield* Effect.yieldNow;
        expect(yield* Ref.get(h.prepareCount)).toBe(1);
        yield* TestClock.adjust("15 seconds");
        expect(
          (yield* awaitState(sup.state, (s) => s.phase === "backoff")).lastFailure?.reason,
        ).toBe("timeout");

        const prepErr = new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "curl timed out",
        });
        const sshH = yield* makeHarness({
          prepare: () => Effect.sleep("4 minutes").pipe(Effect.andThen(Effect.fail(prepErr))),
        });
        const ssh = yield* EnvironmentSupervisor.make(SSH_ENTRY, { initiallyDesired: true }).pipe(
          Effect.provide(sshH.dependencies),
        );
        const f = yield* awaitState(ssh.state, (s) => s.phase === "backoff").pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("4 minutes");
        expect(yield* Fiber.join(f)).toMatchObject({
          lastFailure: { reason: "remote-unavailable" },
        });

        const recH = yield* makeHarness();
        const rec = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(recH.dependencies));
        yield* awaitState(rec.state, (s) => s.phase === "connected");
        yield* recH.closeLatestSession();
        const waiting = yield* awaitState(rec.state, (s) => s.phase === "backoff");
        expect(presentConnectionState(waiting)).toEqual({
          phase: "reconnecting",
          error: null,
          traceId: null,
        });
        yield* TestClock.adjust("250 millis");
        yield* awaitState(rec.state, (s) => s.phase === "connected" && s.generation === 2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("pipelines Shell only after taking over a pending resume socket", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        ready: (n) => (n === 2 ? Deferred.await(gate) : Effect.void),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
      });
      const s = yield* h.start(LAN_ENTRY);
      yield* awaitState(s.state, (state) => state.phase === "connected");
      yield* h.wake("application-active-long");
      yield* TestClock.adjust(200);
      expect(yield* Ref.get(h.sessionCount)).toBe(2);
      expect(Option.isNone(yield* SubscriptionRef.get(s.openingSession!))).toBe(true);
      yield* TestClock.adjust(1_400);
      const pending = yield* SubscriptionRef.get(s.openingSession!);
      expect(Option.isSome(pending)).toBe(true);
      expect(Option.isNone(yield* SubscriptionRef.get(s.session))).toBe(true);
      yield* Deferred.succeed(gate, undefined);
      yield* awaitState(s.state, (state) => state.phase === "connected" && state.generation === 2);
      expect(yield* SubscriptionRef.get(s.session)).toEqual(pending);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces silent LAN sockets on probe, keeps live sockets, and honors disconnect", () =>
    Effect.gen(function* () {
      const makeSilent = (opts?: {
        probe?: (a: number) => Effect.Effect<void, ConnectionAttemptError>;
        checkHost?: (n: number) => ConnectionDriver.RouteCheck;
        replacement?: "fails";
      }) =>
        Effect.gen(function* () {
          const checks = yield* Ref.make<ReadonlyArray<string>>([]);
          const h = yield* makeHarness({
            prepare:
              opts?.replacement === "fails"
                ? failingReplacement
                : (_a, t) => Effect.succeed(preparedFor(t)),
            initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
            probe: opts?.probe ?? ((a) => (a === 1 ? Effect.never : Effect.void)),
            awaitingReply: (a) => Effect.succeed(a === 1),
            checkHost: (p) =>
              Ref.updateAndGet(checks, (c) => [...c, p.target._tag]).pipe(
                Effect.map((c) => opts?.checkHost?.(c.length) ?? "answered"),
              ),
          });
          return { ...h, checks };
        });

      const lanH = yield* makeSilent({ replacement: "fails" });
      const lan = yield* EnvironmentSupervisor.make(LAN_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(lanH.dependencies),
      );
      yield* awaitState(lan.state, (s) => s.phase === "connected");
      yield* lanH.wake("application-active-probe");
      yield* TestClock.adjust("499 millis");
      expect(yield* Ref.get(lanH.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 millis");
      yield* awaitState(lan.state, (s) => s.phase === "connected" && s.generation === 2);

      const probeCount = yield* Ref.make(0);
      const retryProbeH = yield* makeHarness({
        probe: () => Ref.update(probeCount, (c) => c + 1).pipe(Effect.andThen(Effect.never)),
      });
      const retryProbe = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(retryProbeH.dependencies));
      yield* awaitState(retryProbe.state, (s) => s.phase === "connected");
      yield* retryProbeH.wake("application-active");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(retryProbe.state, (s) => s.phase === "connected" && s.generation === 2);
      expect(yield* Ref.get(probeCount)).toBe(2);

      const dcH = yield* makeHarness();
      const dc = yield* dcH.start(TARGET_ENTRY);
      yield* awaitState(dc.state, (s) => s.phase === "connected");
      yield* Effect.all(
        [dc.disconnect, dcH.wake("credentials-changed"), dcH.wake("application-active")],
        { concurrency: "unbounded" },
      );
      yield* awaitState(dc.state, (s) => s.phase === "available");
      expect(Option.isNone(yield* SubscriptionRef.get(dc.session))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces silent remote sockets after 1s when host is instant and caps at 2.5s when host is slow",
    () =>
      Effect.gen(function* () {
        const fastChecks = yield* Ref.make<ReadonlyArray<string>>([]);
        const fastH = yield* makeHarness({
          prepare: failingReplacement,
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (a) => (a === 1 ? Effect.never : Effect.void),
          awaitingReply: (a) => Effect.succeed(a === 1),
          checkHost: (p) =>
            Ref.updateAndGet(fastChecks, (c) => [...c, p.target._tag]).pipe(
              Effect.as("answered" as const),
            ),
        });
        const fast = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(fastH.dependencies));
        yield* awaitState(fast.state, (s) => s.phase === "connected");
        yield* fastH.wake("application-active-probe");
        yield* TestClock.adjust("999 millis");
        expect(yield* Ref.get(fastH.sessionCount)).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* awaitState(fast.state, (s) => s.phase === "connected" && s.generation === 2);
        expect(yield* Ref.get(fastChecks)).toEqual([
          "RelayConnectionTarget",
          "RelayConnectionTarget",
        ]);

        const slowChecks = yield* Ref.make<ReadonlyArray<string>>([]);
        const slowH = yield* makeHarness({
          prepare: failingReplacement,
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (a) => (a === 1 ? Effect.never : Effect.void),
          awaitingReply: (a) => Effect.succeed(a === 1),
          checkHost: (p) =>
            Effect.sleep("350 millis").pipe(
              Effect.andThen(Ref.updateAndGet(slowChecks, (c) => [...c, p.target._tag])),
              Effect.as("answered" as const),
            ),
        });
        const slow = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(slowH.dependencies));
        yield* awaitState(slow.state, (s) => s.phase === "connected");
        yield* slowH.wake("application-active-probe");
        yield* TestClock.adjust("2499 millis");
        expect(yield* Ref.get(slowH.sessionCount)).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* awaitState(slow.state, (s) => s.phase === "connected" && s.generation === 2);
        expect(yield* Ref.get(slowChecks)).toEqual([
          "RelayConnectionTarget",
          "RelayConnectionTarget",
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reconnects relay on credential change and refreshes DPoP HTTP auth without replacing active session",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const relayH = yield* makeHarness({
          prepare: () => Effect.succeed(preparedFor(RELAY_TARGET)),
        });
        const relaySup = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(relayH.dependencies),
          Effect.provideService(
            RelayClientTracer,
            Option.some(
              Tracer.make({
                span(opts) {
                  const s = new Tracer.NativeSpan(opts);
                  spans.push(s);
                  return s;
                },
              }),
            ),
          ),
        );
        yield* awaitState(relaySup.state, (s) => s.phase === "connected");
        yield* relayH.wake("credentials-changed");
        yield* awaitState(relaySup.state, (s) => s.phase === "connected" && s.generation === 2);
        expect(spans.filter((s) => s.name === "relay.connection.attempt")).toHaveLength(2);
        expect(spans[0]?.attributes.has("environment.label")).toBe(false);

        const endpoint = {
          httpBaseUrl: TARGET.httpBaseUrl,
          wsBaseUrl: TARGET.wsBaseUrl,
          providerKind: "cloudflare_tunnel" as const,
        };
        const token = yield* Ref.make(
          Option.some(
            new TokenStore.RemoteDpopAccessToken({
              environmentId: TARGET.environmentId,
              accountId: "test-account",
              label: TARGET.label,
              endpoint,
              accessToken: "access-token-1",
              expiresAtEpochMs: 3_600_000,
              dpopThumbprint: "test-thumbprint",
            }),
          ),
        );
        let bootstrapFails = false;
        let bootstrapCalls = 0;
        const authHeaders: Array<string | null> = [];
        const enc = (v: unknown) =>
          btoa(JSON.stringify(v)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
        const clerkToken = `${enc({ alg: "RS256" })}.${enc({ sub: "test-account" })}.sig`;
        const fetchFn = ((input, init) => {
          const req = new Request(input, init);
          const url = new URL(req.url);
          if (url.origin === "https://relay.example.test") {
            if (url.pathname === "/v1/client/dpop-token")
              return Promise.resolve(
                Response.json({
                  access_token: "relay-dpop-token",
                  issued_token_type: RelayAccessTokenType,
                  token_type: "DPoP",
                  expires_in: 3_600,
                  scope: RelayEnvironmentConnectScope,
                }),
              );
            if (url.pathname === `/v1/environments/${TARGET.environmentId}/connect`) {
              bootstrapCalls += 1;
              return Promise.resolve(
                bootstrapFails
                  ? Response.json({ message: "timeout" }, { status: 504 })
                  : Response.json({
                      environmentId: TARGET.environmentId,
                      endpoint,
                      credential: "relay-bootstrap",
                      expiresAt: "2026-09-04T01:00:00.000Z",
                    }),
              );
            }
          }
          if (url.pathname === "/.well-known/che/environment")
            return Promise.resolve(
              Response.json({
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              }),
            );
          if (url.pathname === "/oauth/token")
            return Promise.resolve(
              Response.json({
                access_token: "access-token-2",
                issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                token_type: "DPoP",
                expires_in: 3_600,
                scope: AuthStandardClientScopes.join(" "),
              }),
            );
          if (url.pathname === "/api/auth/websocket-ticket/rpc")
            return Promise.resolve(
              Response.json({ ticket: "ws-ticket", expiresAt: "2026-09-04T01:00:00.000Z" }),
            );
          if (url.pathname === "/api/auth/session") {
            const auth = req.headers.get("authorization");
            authHeaders.push(auth);
            return Promise.resolve(
              Response.json({
                authenticated: auth === "DPoP access-token-2",
                auth: {
                  policy: "loopback-browser",
                  bootstrapMethods: ["one-time-token"],
                  sessionMethods: ["dpop-access-token"],
                  sessionCookieName: "che_session_test",
                },
                scopes: AuthStandardClientScopes,
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected ${req.url}`));
        }) satisfies typeof fetch;
        const signer = ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("test-thumbprint"),
          createProof: () => Effect.succeed("test-proof"),
        });
        const layerHttp = RpcHttp.layerRemoteHttpClient(fetchFn);
        const layerSigner = Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer);
        const layerRelay = ManagedRelay.layer({
          relayUrl: "https://relay.example.test",
          clientId: RelayPublicClientId.make("che-web"),
        }).pipe(Layer.provide(Layer.merge(layerSigner, layerHttp)));
        const remoteAuth = yield* RemoteEnvironmentAuthorization.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerHttp,
              layerSigner,
              layerRelay,
              Layer.succeed(ClientCapabilities.CloudSession, {
                identity: Effect.succeedSome({ accountId: "test-account" }),
                clerkToken: Effect.succeed(clerkToken),
              }),
              Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
                deviceId: Effect.succeedNone,
              }),
              Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, {
                get: () => Ref.get(token),
                put: (v) => Ref.set(token, Option.some(v)),
                remove: () => Ref.set(token, Option.none()),
              }),
              Layer.succeed(ClientCapabilities.ClientPresentation, {
                metadata: { label: "Test", deviceType: "desktop" },
              }),
              ConnectionCredentialStore.layerMemory(),
            ),
          ),
        );
        const h = yield* makeHarness({
          prepare: () =>
            remoteAuth
              .authorizeDpop({ expectedEnvironmentId: TARGET.environmentId })
              .pipe(Effect.map((p) => ({ ...p, target: RELAY_TARGET }))),
        });
        const sup = yield* EnvironmentSupervisor.make(RELAY_ENTRY, { initiallyDesired: true }).pipe(
          Effect.provide(h.dependencies),
        );
        yield* awaitState(sup.state, (s) => s.phase === "connected");
        const session = Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
        const prepared = Option.getOrThrow(yield* SubscriptionRef.get(sup.prepared));
        const readSession = fetchEnvironmentSessionState({
          prepared,
          signer: Option.some(signer),
          remoteAuthorization: Option.some(remoteAuth),
        }).pipe(Effect.provide(layerHttp));
        yield* TestClock.adjust("2 hours");
        expect((yield* readSession).authenticated).toBe(true);
        expect(authHeaders).toEqual(["DPoP access-token-2"]);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(sup.session))).toBe(session);
        yield* TestClock.adjust("2 hours");
        bootstrapFails = true;
        expect((yield* Effect.flip(readSession))._tag).toBe("RemoteEnvironmentAuthFetchError");
        expect(bootstrapCalls).toBe(2);
        expect(yield* Ref.get(h.releaseCount)).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect(
    "prefers responsive LAN, falls back past slow/blocked/silent LAN, and recovers on network change",
    () =>
      Effect.gen(function* () {
        const lanAlive = yield* Ref.make(false);
        const lanRefuses = yield* Ref.make(true);
        const checkRoute = (route: ConnectionRoute) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanAlive).pipe(
                Effect.map((ok): ConnectionDriver.RouteCheck => (ok ? "answered" : "silent")),
              )
            : Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
        const h = yield* makeHarness({
          checkRoute,
          preflight: (route) =>
            ConnectionDriver.preflightRoute(
              checkRoute(route),
              Ref.get(lanRefuses).pipe(
                Effect.flatMap((ref) =>
                  ref && route.target._tag === "BearerConnectionTarget"
                    ? Effect.fail(hostRefusal())
                    : Effect.succeed(preparedFor(route.target)),
                ),
              ),
            ),
          prepare: (_a, target) => Effect.succeed(preparedFor(target)),
        });
        const sup = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(h.dependencies));
        const initial = yield* awaitState(sup.state, (s) => s.phase === "connected");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(sup.prepared)).target._tag).toBe(
          "RelayConnectionTarget",
        );

        yield* Ref.set(lanAlive, true);
        yield* h.wake("network-changed");
        expect(
          (yield* awaitState(sup.state, (s) => s.refusedRouteIds.length > 0)).refusedRouteIds,
        ).toEqual([LAN_ROUTE.target.connectionId]);

        yield* Ref.set(lanRefuses, false);
        yield* h.wake("network-changed");
        const onLan = yield* awaitState(
          sup.state,
          (s) => s.phase === "connected" && s.generation > initial.generation,
        );
        expect(
          connectionRouteId(Option.getOrThrow(yield* SubscriptionRef.get(sup.prepared)).target),
        ).toBe(LAN_ROUTE.target.connectionId);
        expect(onLan.refusedRouteIds).toEqual([]);

        const blockedH = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_a, t) =>
            t._tag === "BearerConnectionTarget"
              ? Effect.fail(blocked("bad token"))
              : Effect.succeed(preparedFor(t)),
        });
        const blockedSup = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(blockedH.dependencies));
        yield* awaitState(blockedSup.state, (s) => s.phase === "connected");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(blockedSup.prepared)).target._tag).toBe(
          "RelayConnectionTarget",
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["initial", "late-delta", "withdrawn", "omitted", "retry"] as const)(
    "learns %s direct endpoints over relay",
    (discovery) =>
      Effect.gen(function* () {
        const relayEntry: ConnectionCatalogEntry =
          discovery === "withdrawn" || discovery === "omitted"
            ? {
                ...LAN_ENTRY,
                profile: Option.some(
                  new BearerConnectionProfile({
                    ...Option.getOrThrow(LAN_ROUTE.profile),
                    learned: true,
                    authorization: "che-connect",
                  }),
                ),
                alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
              }
            : RELAY_ENTRY;
        const done = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const attempts = yield* Ref.make(0);
        const learned = yield* Ref.make<ReadonlyArray<string>>([]);
        const lateAddress = "https://fixture.tail1234.ts.net/";
        const h = yield* makeHarness({
          ...(discovery === "initial"
            ? {}
            : {
                configEvents:
                  discovery === "omitted"
                    ? Stream.make({
                        version: 1 as const,
                        type: "snapshot" as const,
                        config: {} as unknown as ServerConfig,
                      }).pipe(Stream.ensuring(Deferred.succeed(done, undefined)))
                    : Stream.concat(
                        Stream.make({
                          version: 1 as const,
                          type: "snapshot" as const,
                          config: { directEndpoints: [] } as unknown as ServerConfig,
                        }),
                        Stream.fromEffect(
                          Deferred.await(release).pipe(
                            Effect.as(
                              discovery === "late-delta"
                                ? ({
                                    version: 1 as const,
                                    type: "discoveryUpdated" as const,
                                    payload: {
                                      directEndpoints: [
                                        { kind: "tailnet" as const, httpBaseUrl: lateAddress },
                                      ],
                                    },
                                  } satisfies ServerConfigStreamEvent)
                                : {
                                    version: 1 as const,
                                    type: "snapshot" as const,
                                    config: {
                                      directEndpoints: [
                                        { kind: "tailnet", httpBaseUrl: lateAddress },
                                      ],
                                    } as unknown as ServerConfig,
                                  },
                            ),
                          ),
                        ),
                      ).pipe(
                        Stream.concat(discovery === "retry" ? Stream.never : Stream.empty),
                        Stream.ensuring(Deferred.succeed(done, undefined)),
                      ),
              }),
          checkRoute: (r) =>
            Effect.succeed(r.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked"),
          prepare: (_a, t) => Effect.succeed(preparedFor(t)),
          initialConfig: () =>
            Effect.succeed({
              directEndpoints:
                discovery === "initial"
                  ? [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }]
                  : [],
            } as unknown as ServerConfig),
        });
        const current = yield* Ref.make(relayEntry);
        const sup = yield* EnvironmentSupervisor.make(relayEntry, {
          initiallyDesired: true,
          learnRoutes: ({ activeRoute, reported }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              const entry = yield* Ref.get(current);
              const routes = mergeLearnedRoutes({
                entry,
                activeRoute,
                reported,
                allowInsecure: true,
              });
              if (routes === null) return Option.none();
              if (discovery === "retry" && (yield* Ref.updateAndGet(attempts, (c) => c + 1)) <= 2)
                return yield* transient("disk busy");
              const next = entryWithRoutes(entry, routes);
              yield* Ref.set(current, next);
              yield* Ref.update(learned, (all) => [
                ...all,
                ...routes.filter(isLearned).map((r) => connectionRouteId(r.target)),
              ]);
              return Option.some(next);
            }),
        }).pipe(Effect.provide(h.dependencies));
        if (discovery === "omitted") {
          yield* Deferred.await(done);
          expect(yield* Ref.get(learned)).toEqual([]);
          return;
        }
        yield* Deferred.await(started);
        yield* Deferred.succeed(release, undefined);
        if (discovery === "retry") {
          yield* TestClock.adjust("5 seconds");
          expect(yield* Ref.get(learned)).toContain(
            `learned:${TARGET.environmentId}:https://fixture.tail1234.ts.net`,
          );
          return;
        }
        if (discovery === "withdrawn") {
          yield* Deferred.await(done);
          expect(yield* Ref.get(learned)).toContain(
            `learned:${TARGET.environmentId}:https://fixture.tail1234.ts.net`,
          );
          return;
        }
        yield* awaitState(sup.state, (s) => s.phase === "connected" && s.generation === 2);
        expect(yield* Ref.get(learned)).toEqual([
          `learned:${TARGET.environmentId}:${discovery === "initial" ? "http://192.168.1.10:3773" : "https://fixture.tail1234.ts.net"}`,
        ]);
      }),
  );

  it.effect(
    "switches to backup route on silent HTTP origin and recovers after connectivity stream dies",
    () =>
      Effect.gen(function* () {
        const dnsAlive = yield* Ref.make(true);
        const entry: ConnectionCatalogEntry = {
          ...bearerRoute("bearer:dns", "https://old.ts.net/", "tailscale"),
          alternateRoutes: [bearerRoute("bearer:ip", "http://100.100.1.2:3773/", "tailscale")],
          enabled: true,
        };
        const h = yield* makeHarness({
          checkRoute: (r) =>
            connectionRouteId(r.target) === "bearer:dns"
              ? Ref.get(dnsAlive).pipe(Effect.map((ok) => (ok ? "answered" : "silent")))
              : Effect.succeed("answered"),
          checkHost: (p) =>
            connectionRouteId(p.target) === "bearer:dns"
              ? Ref.get(dnsAlive).pipe(Effect.map((ok) => (ok ? "answered" : "silent")))
              : Effect.succeed("answered"),
          prepare: (_a, t) => Effect.succeed(preparedFor(t)),
        });
        const sup = yield* EnvironmentSupervisor.make(entry, { initiallyDesired: true }).pipe(
          Effect.provide(h.dependencies),
        );
        yield* awaitState(sup.state, (s) => s.phase === "connected" && s.generation === 1);
        yield* Ref.set(dnsAlive, false);
        yield* sup.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* awaitState(sup.state, (s) => s.phase === "connected" && s.generation === 2);
        expect(
          connectionRouteId(Option.getOrThrow(yield* SubscriptionRef.get(sup.prepared)).target),
        ).toBe("bearer:ip");

        const status = yield* SubscriptionRef.make<NetworkStatus>("offline");
        const subs = yield* Ref.make(0);
        const dying = Connectivity.Connectivity.of({
          status: SubscriptionRef.get(status),
          changes: Stream.unwrap(
            Ref.updateAndGet(subs, (c) => c + 1).pipe(
              Effect.map((c) =>
                c === 1 ? Stream.die(new Error("dead")) : SubscriptionRef.changes(status),
              ),
            ),
          ),
        });
        const netH = yield* makeHarness();
        const netSup = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provideService(Connectivity.Connectivity, dying),
          Effect.provide(netH.dependencies),
        );
        yield* TestClock.adjust("10 minutes");
        expect((yield* SubscriptionRef.get(netSup.state)).phase).toBe("offline");
        yield* SubscriptionRef.set(status, "online");
        yield* TestClock.adjust("10 minutes");
        expect((yield* SubscriptionRef.get(netSup.state)).phase).toBe("connected");
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as TokenStore from "../authorization/tokenStore.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCredential,
  type ConnectionProfile,
  type ConnectionRoute,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import { adoptDiscoveredEnvironments, watchDiscoveredCompatibility } from "./layer.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  makePullRequestRoutingPermissions,
  PullRequestRoutingPermissions,
  type StoredPullRequestRoutingPermission,
} from "./pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRouteId, connectionRoutes, isRelayLearnedRoute } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const SECOND_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-2"),
  label: "Second environment",
  httpBaseUrl: "https://environment-2.example.test",
  wsBaseUrl: "wss://environment-2.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};
const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay"),
  label: "Relay environment",
});
const SECOND_RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay-2"),
  label: "Second relay environment",
});
const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-bearer"),
  label: "Bearer environment",
  connectionId: "bearer-connection",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: BEARER_TARGET.environmentId,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://bearer.example.test",
  wsBaseUrl: "wss://bearer.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({ token: "bearer-token" });
const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "test",
  hostname: "test.example.test",
  username: "developer",
  port: 22,
};
const SSH_CONNECTION = new SshConnectionTarget({
  environmentId: EnvironmentId.make("environment-ssh"),
  label: "SSH environment",
  connectionId: "ssh-connection",
});
const SSH_PROFILE = new SshConnectionProfile({
  connectionId: SSH_CONNECTION.connectionId,
  environmentId: SSH_CONNECTION.environmentId,
  label: SSH_CONNECTION.label,
  target: SSH_TARGET,
});
const CACHED_SNAPSHOT: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, snapshotSequence: 1 };

const routesOf = (targets: ReadonlyArray<ConnectionTarget>, id: EnvironmentId) =>
  targets.filter((t) => t.environmentId === id);
const hasRoutes = (targets: ReadonlyArray<ConnectionTarget>, id: EnvironmentId) =>
  routesOf(targets, id).length > 0;
const replaceRoutes = (
  cur: ReadonlyArray<ConnectionTarget>,
  id: EnvironmentId,
  routes: ReadonlyArray<ConnectionTarget>,
) => {
  const first = cur.findIndex((t) => t.environmentId === id);
  const others = cur.filter((t) => t.environmentId !== id);
  const at =
    first === -1 ? others.length : cur.slice(0, first).filter((t) => t.environmentId !== id).length;
  return [...others.slice(0, at), ...routes, ...others.slice(at)];
};
const awaitState = (
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  id: EnvironmentId,
  pred: (s: SupervisorConnectionState) => boolean,
) =>
  registry
    .state(id)
    .pipe(
      Effect.filterOrElse(pred, () =>
        registry
          .stateChanges(id)
          .pipe(Stream.filter(pred), Stream.runHead, Effect.map(Option.getOrThrow)),
      ),
    );

const makeHarness = Effect.fn("makeHarness")(function* (
  initialTargets: ReadonlyArray<ConnectionTarget>,
  initialProfiles: ReadonlyArray<ConnectionProfile> = [],
  initialCredentials: ReadonlyArray<readonly [string, ConnectionCredential]> = [],
  options?: {
    readonly beforeSessionConnect?: (id: EnvironmentId) => Effect.Effect<void>;
    readonly beforeRegistrationRemove?: (
      id: EnvironmentId,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeCredentialPut?: (id: string) => Effect.Effect<void, ConnectionTransientError>;
    readonly beforePrepareRoute?: (
      target: ConnectionTarget,
    ) => Effect.Effect<ConnectionBlockedError | undefined>;
    readonly initialDisabled?: ReadonlyArray<EnvironmentId>;
    readonly initialPinned?: ReadonlyArray<EnvironmentId>;
    readonly directEndpoints?: ServerConfig["directEndpoints"];
    readonly configEvents?: Stream.Stream<ServerConfigStreamEvent>;
  },
) {
  const storedTargets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>(initialTargets);
  const shellCache = yield* Ref.make(new Map([[TARGET.environmentId, CACHED_SNAPSHOT]]));
  const cacheClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const ownedDataClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const sessions = yield* Ref.make<
    ReadonlyArray<{ readonly closed: Deferred.Deferred<never, ConnectionTransientError> }>
  >([]);
  const releasedSessions = yield* Ref.make(0);
  const storedProfiles = yield* Ref.make(new Map(initialProfiles.map((p) => [p.connectionId, p])));
  const storedCredentials = yield* Ref.make(new Map(initialCredentials));
  const storedRemoteTokens = yield* Ref.make(
    new Map([
      [
        SSH_CONNECTION.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: SSH_CONNECTION.environmentId,
          label: SSH_CONNECTION.label,
          endpoint: {
            httpBaseUrl: "https://ssh.example.test",
            wsBaseUrl: "wss://ssh.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "cached-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint",
        }),
      ],
    ]),
  );
  const disconnectedSshTargets = yield* Ref.make<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);
  const storedDisabled = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialDisabled ?? []),
  );
  const storedRemoved = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const storedPinned = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialPinned ?? []),
  );
  const networkStatus = yield* SubscriptionRef.make<"unknown" | "offline" | "online">("online");

  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (id) =>
      Ref.get(storedCredentials).pipe(Effect.map((m) => Option.fromUndefinedOr(m.get(id)))),
    put: (id, c) =>
      (options?.beforeCredentialPut?.(id) ?? Effect.void).pipe(
        Effect.andThen(Ref.update(storedCredentials, (m) => new Map(m).set(id, c))),
      ),
    remove: (id) =>
      Ref.update(storedCredentials, (m) => {
        const n = new Map(m);
        n.delete(id);
        return n;
      }),
  });
  const connectRoute = (route: ConnectionRoute) =>
    Effect.gen(function* () {
      const target = route.target;
      const cred =
        target._tag === "BearerConnectionTarget"
          ? yield* credentialStore.get(target.connectionId)
          : Option.none();
      const prepared: PreparedConnection = {
        ...PREPARED,
        environmentId: target.environmentId,
        label: target.label,
        target,
        httpAuthorization:
          Option.isSome(cred) && cred.value._tag === "BearerConnectionCredential"
            ? { _tag: "Bearer", token: cred.value.token }
            : null,
      };
      const heldError = options?.beforePrepareRoute
        ? yield* options.beforePrepareRoute(target)
        : undefined;
      if (heldError) return yield* heldError;
      yield* options?.beforeSessionConnect?.(target.environmentId) ?? Effect.void;
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      yield* Ref.update(sessions, (s) => [...s, { closed }]);
      const session = yield* Effect.acquireRelease(
        Effect.succeed({
          client: {} as RpcSession.RpcSession["client"],
          initialConfig: options?.directEndpoints
            ? Effect.succeed({ directEndpoints: options.directEndpoints } as ServerConfig)
            : Effect.never,
          subscribeServerConfig: () =>
            options?.configEvents ??
            (options?.directEndpoints
              ? Stream.make({
                  version: 1 as const,
                  type: "snapshot" as const,
                  config: { directEndpoints: options.directEndpoints } as ServerConfig,
                })
              : Stream.never),
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Deferred.await(closed),
        } satisfies RpcSession.RpcSession),
        () => Ref.update(releasedSessions, (c) => c + 1),
      );
      return { prepared, session };
    });

  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Persistence.ConnectionTargetStore, {
          list: Ref.get(storedTargets),
          listDisabled: Ref.get(storedDisabled).pipe(Effect.map((s) => [...s])),
          listRemoved: Ref.get(storedRemoved).pipe(Effect.map((s) => [...s])),
          listPinned: Ref.get(storedPinned).pipe(Effect.map((s) => [...s])),
        }),
        Layer.succeed(Persistence.ConnectionRegistrationStore, {
          register: (reg, routes) =>
            Effect.gen(function* () {
              yield* Ref.update(storedRemoved, (s) => {
                const n = new Set(s);
                n.delete(reg.target.environmentId);
                return n;
              });
              yield* Ref.update(storedTargets, (c) =>
                replaceRoutes(c, reg.target.environmentId, routes),
              );
              if (
                reg._tag === "BearerConnectionRegistration" ||
                reg._tag === "SshConnectionRegistration"
              ) {
                yield* Ref.update(storedProfiles, (m) =>
                  new Map(m).set(reg.profile.connectionId, reg.profile),
                );
                yield* Ref.update(storedCredentials, (m) =>
                  new Map(m).set(reg.target.connectionId, reg.credential),
                );
              }
            }),
          setRoutes: (id, routes) => Ref.update(storedTargets, (c) => replaceRoutes(c, id, routes)),
          remove: (id, opts) =>
            Effect.gen(function* () {
              yield* options?.beforeRegistrationRemove?.(id) ?? Effect.void;
              yield* Ref.update(storedRemoved, (s) => new Set(s).add(id));
              const removed = (yield* Ref.get(storedTargets)).filter((t) => t.environmentId === id);
              yield* Ref.update(storedTargets, (c) => c.filter((t) => t.environmentId !== id));
              for (const t of removed) {
                if (t._tag === "BearerConnectionTarget" || t._tag === "SshConnectionTarget") {
                  yield* Ref.update(storedProfiles, (m) => {
                    const n = new Map(m);
                    n.delete(t.connectionId);
                    return n;
                  });
                  yield* Ref.update(storedCredentials, (m) => {
                    const n = new Map(m);
                    n.delete(t.connectionId);
                    return n;
                  });
                }
              }
              yield* Ref.update(storedRemoteTokens, (m) => {
                const n = new Map(m);
                n.delete(id);
                return n;
              });
              if (!opts?.preservePin)
                yield* Ref.update(storedPinned, (s) => {
                  const n = new Set(s);
                  n.delete(id);
                  return n;
                });
            }),
          setEnabled: (id, enabled) =>
            Ref.update(storedDisabled, (s) => {
              const n = new Set(s);
              if (enabled) n.delete(id);
              else n.add(id);
              return n;
            }),
          forgetRemoved: Ref.set(storedRemoved, new Set()),
          setPinned: (id, pinned) =>
            Ref.update(storedPinned, (s) => {
              const n = new Set(s);
              if (pinned) n.add(id);
              else n.delete(id);
              return n;
            }),
        }),
        Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, {
          get: (id) =>
            Ref.get(storedProfiles).pipe(Effect.map((m) => Option.fromUndefinedOr(m.get(id)))),
          put: (p) => Ref.update(storedProfiles, (m) => new Map(m).set(p.connectionId, p)),
          remove: (id) =>
            Ref.update(storedProfiles, (m) => {
              const n = new Map(m);
              n.delete(id);
              return n;
            }),
        }),
        Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, {
          get: (id) =>
            Ref.get(storedRemoteTokens).pipe(Effect.map((m) => Option.fromUndefinedOr(m.get(id)))),
          put: (t) => Ref.update(storedRemoteTokens, (m) => new Map(m).set(t.environmentId, t)),
          remove: (id) =>
            Ref.update(storedRemoteTokens, (m) => {
              const n = new Map(m);
              n.delete(id);
              return n;
            }),
        }),
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
          provision: () =>
            Effect.fail(new ConnectionBlockedError({ reason: "configuration", detail: "unused" })),
          prepare: () =>
            Effect.fail(new ConnectionBlockedError({ reason: "configuration", detail: "unused" })),
          disconnect: (t) => Ref.update(disconnectedSshTargets, (a) => [...a, t]),
        }),
        Layer.succeed(Connectivity.Connectivity, {
          status: SubscriptionRef.get(networkStatus),
          changes: SubscriptionRef.changes(networkStatus),
        }),
        Layer.succeed(ConnectionWakeups.ConnectionWakeups, { changes: Stream.never }),
        Layer.succeed(ConnectionDriver.ConnectionDriver, {
          connect: (entry, report) =>
            report({ stage: "preparing" }).pipe(
              Effect.andThen(
                ConnectionDriver.connectOverRoutes(
                  entry,
                  () => Effect.succeed("unchecked"),
                  connectRoute,
                ),
              ),
            ),
          preflight: () => Effect.succeed("unchecked"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
        Layer.succeed(Persistence.EnvironmentCacheStore, {
          loadShell: (id) =>
            Ref.get(shellCache).pipe(Effect.map((m) => Option.fromUndefinedOr(m.get(id)))),
          saveShell: (id, snap) => Ref.update(shellCache, (m) => new Map(m).set(id, snap)),
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: (id) =>
            Ref.update(shellCache, (m) => {
              const n = new Map(m);
              n.delete(id);
              return n;
            }).pipe(Effect.andThen(Ref.update(cacheClears, (a) => [...a, id]))),
        }),
        Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, {
          clear: (id) => Ref.update(ownedDataClears, (a) => [...a, id]),
        }),
      ),
    ),
  );
  return {
    layer,
    storedTargets,
    shellCache,
    cacheClears,
    ownedDataClears,
    sessions,
    releasedSessions,
    storedProfiles,
    storedCredentials,
    storedRemoteTokens,
    storedDisabled,
    storedPinned,
    disconnectedSshTargets,
    networkStatus,
  };
});

describe("EnvironmentRegistry", () => {
  it.effect(
    "starts environments independently, preserves cache on failure, and clears cache/SSH state on removal",
    () =>
      Effect.gen(function* () {
        const both = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const count = yield* Ref.make(0);
        const h = yield* makeHarness([TARGET, SECOND_TARGET], [], [], {
          beforeSessionConnect: () =>
            Ref.updateAndGet(count, (c) => c + 1).pipe(
              Effect.tap((c) => (c === 2 ? Deferred.succeed(both, undefined) : Effect.void)),
              Effect.andThen(Deferred.await(release)),
            ),
        });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          const start = yield* Effect.forkChild(reg.start);
          yield* Deferred.await(both).pipe(Effect.timeout("1 second"));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(start);
          yield* awaitState(reg, TARGET.environmentId, (s) => s.phase === "connected");
          const active = (yield* Ref.get(h.sessions))[0]!;
          const retry = yield* Effect.forkChild(
            awaitState(reg, TARGET.environmentId, (s) => s.phase === "backoff"),
          );
          yield* Effect.yieldNow;
          yield* Deferred.fail(
            active.closed,
            new ConnectionTransientError({ reason: "transport", detail: "down" }),
          );
          yield* Fiber.join(retry);
          expect((yield* Ref.get(h.shellCache)).get(TARGET.environmentId)).toEqual(CACHED_SNAPSHOT);
          yield* reg.remove(TARGET.environmentId);
          expect((yield* Ref.get(h.shellCache)).has(TARGET.environmentId)).toBe(false);
          expect(yield* Ref.get(h.cacheClears)).toEqual([TARGET.environmentId]);
        }).pipe(Effect.provide(h.layer), Effect.scoped);

        const sshH = yield* makeHarness(
          [SSH_CONNECTION],
          [SSH_PROFILE],
          [[SSH_CONNECTION.connectionId, new BearerConnectionCredential({ token: "tmp" })]],
        );
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* reg.start;
          yield* reg.remove(SSH_CONNECTION.environmentId);
          expect((yield* Ref.get(sshH.storedProfiles)).size).toBe(0);
          expect((yield* Ref.get(sshH.storedCredentials)).size).toBe(0);
          expect((yield* Ref.get(sshH.storedRemoteTokens)).size).toBe(0);
          expect(yield* Ref.get(sshH.disconnectedSshTargets)).toEqual([SSH_TARGET]);
        }).pipe(Effect.provide(sshH.layer));
      }),
  );

  it.effect(
    "adopts discovered environments, reconnects on cleared compatibility, and keeps disabled/unsupported flags",
    () =>
      Effect.gen(function* () {
        const { environmentId, label } = RELAY_TARGET;
        const rejection = yield* Ref.make<ConnectionBlockedError | undefined>(
          new ConnectionBlockedError({ reason: "unsupported", detail: "old" }),
        );
        const h = yield* makeHarness([RELAY_TARGET], [], [], {
          beforePrepareRoute: () => Ref.get(rejection),
        });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* reg.start;
          yield* awaitState(reg, environmentId, (s) => !s.desired && s.phase === "available");
          expect(yield* Ref.get(h.storedDisabled)).toEqual(new Set());
          yield* Ref.set(rejection, undefined);
          const endpoint = {
            httpBaseUrl: "https://relay.example.test",
            wsBaseUrl: "wss://relay.example.test",
            providerKind: "manual" as const,
          };
          const checkedAt = "2026-09-15T00:00:00Z";
          yield* watchDiscoveredCompatibility().pipe(
            Effect.provideService(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, {
              state:
                yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
                  {
                    ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                    environments: new Map([
                      [
                        environmentId,
                        {
                          environment: { environmentId, label, endpoint, linkedAt: checkedAt },
                          availability: "online",
                          status: Option.some({
                            environmentId,
                            endpoint,
                            status: "online",
                            checkedAt,
                            descriptor: {
                              environmentId,
                              label,
                              platform: { os: "linux", arch: "x64" },
                              serverVersion: "1.0.0",
                              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                              capabilities: { repositoryIdentity: true },
                            },
                          }),
                          error: Option.none(),
                        },
                      ],
                    ]),
                  },
                ),
              refresh: Effect.void,
            }),
            Effect.forkScoped,
          );
          yield* awaitState(reg, environmentId, (s) => s.phase === "connected");
          yield* reg.setEnabled(environmentId, false);
          yield* reg.setCompatibility(
            environmentId,
            new ConnectionBlockedError({ reason: "unsupported", detail: "old" }),
          );
          yield* reg.setCompatibility(environmentId, null);
          expect((yield* SubscriptionRef.get(reg.entries)).get(environmentId)?.enabled).toBe(false);
          expect((yield* Ref.get(h.storedDisabled)).has(environmentId)).toBe(true);
        }).pipe(Effect.provide(h.layer), Effect.scoped);

        const discH = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        );
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          const state =
            yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
              RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
            );
          const sub = yield* Deferred.make<void>();
          yield* adoptDiscoveredEnvironments().pipe(
            Effect.provideService(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, {
              state,
              refresh: Deferred.succeed(sub, undefined),
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(sub);
          const entryOf = (id: EnvironmentId) =>
            [
              id,
              {
                environment: {
                  environmentId: id,
                  label: id,
                  endpoint: {
                    httpBaseUrl: "https://r.test",
                    wsBaseUrl: "wss://r.test",
                    providerKind: "manual" as const,
                  },
                  linkedAt: "2026-09-15T00:00:00Z",
                },
                availability: "online" as const,
                status: Option.none(),
                error: Option.none(),
              },
            ] as const;
          const list = (...entries: ReadonlyArray<ReturnType<typeof entryOf>>) =>
            SubscriptionRef.set(state, {
              ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
              refreshing: true,
            }).pipe(
              Effect.andThen(
                SubscriptionRef.set(state, {
                  ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                  listed: true,
                  environments: new Map(entries),
                }),
              ),
            );
          yield* list(entryOf(BEARER_TARGET.environmentId), entryOf(RELAY_TARGET.environmentId));
          yield* SubscriptionRef.changes(reg.entries).pipe(
            Stream.filter((e) => e.has(RELAY_TARGET.environmentId)),
            Stream.runHead,
          );
          expect(
            connectionRoutes(
              (yield* SubscriptionRef.get(reg.entries)).get(BEARER_TARGET.environmentId)!,
            ),
          ).toHaveLength(1);
          yield* reg.remove(RELAY_TARGET.environmentId);
          yield* list(
            entryOf(RELAY_TARGET.environmentId),
            entryOf(SECOND_RELAY_TARGET.environmentId),
          );
          yield* SubscriptionRef.changes(reg.entries).pipe(
            Stream.filter((e) => e.has(SECOND_RELAY_TARGET.environmentId)),
            Stream.runHead,
          );
          expect((yield* SubscriptionRef.get(reg.entries)).has(RELAY_TARGET.environmentId)).toBe(
            false,
          );
        }).pipe(Effect.provide(discH.layer), Effect.scoped);
      }),
  );

  it.effect(
    "moves durable streams across replacement supervisors and updates bearer tokens in place",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        );
        const replacementCred = new BearerConnectionCredential({ token: "replacement-token" });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          const first = yield* Deferred.make<void>();
          const second = yield* Deferred.make<void>();
          const tokens = yield* Ref.make<ReadonlyArray<string>>([]);
          yield* reg.start;
          const sub = yield* Effect.forkChild(
            reg
              .followStream(
                BEARER_TARGET.environmentId,
                Stream.unwrap(
                  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                    Effect.map((s) => SubscriptionRef.changes(s.prepared)),
                  ),
                ),
              )
              .pipe(
                Stream.filterMap((p) =>
                  Option.isSome(p) && p.value.httpAuthorization?._tag === "Bearer"
                    ? Result.succeed(p.value.httpAuthorization.token)
                    : Result.failVoid,
                ),
                Stream.changes,
                Stream.runForEach((t) =>
                  Ref.update(tokens, (a) => [...a, t]).pipe(
                    Effect.andThen(
                      Deferred.succeed(t === replacementCred.token ? second : first, undefined),
                    ),
                  ),
                ),
              ),
          );
          yield* Deferred.await(first);
          yield* reg.register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget(BEARER_TARGET),
              profile: new BearerConnectionProfile(BEARER_PROFILE),
              credential: replacementCred,
            }),
          );
          yield* Deferred.await(second);
          yield* Fiber.interrupt(sub);
          expect(yield* Ref.get(tokens)).toEqual([BEARER_CREDENTIAL.token, replacementCred.token]);
        }).pipe(Effect.provide(h.layer), Effect.scoped);

        const platH = yield* makeHarness(
          [new RelayConnectionTarget({ environmentId: TARGET.environmentId, label: "Shadowed" })],
          [],
          [],
        );
        const perms = yield* makePullRequestRoutingPermissions({
          read: Effect.succeed([]),
          write: () => Effect.void,
        });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* reg.reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })]);
          expect(hasRoutes(yield* Ref.get(platH.storedTargets), TARGET.environmentId)).toBe(false);
          expect((yield* Effect.flip(reg.remove(TARGET.environmentId)))._tag).toBe(
            "PlatformEnvironmentRemovalError",
          );
          yield* reg.register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({
                environmentId: TARGET.environmentId,
                label: "Shadowed",
              }),
            }),
          );
          expect(
            (yield* SubscriptionRef.get(reg.entries)).get(TARGET.environmentId)?.target,
          ).toEqual(TARGET);
        }).pipe(
          Effect.provide(platH.layer),
          Effect.provideService(PullRequestRoutingPermissions, perms),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "removes only relay-owned data on sign-out and preserves pins across platform takeover",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness(
          [RELAY_TARGET, SECOND_RELAY_TARGET, BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
          { initialPinned: [SECOND_TARGET.environmentId] },
        );
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* reg.removeRelayEnvironments();
          const targets = yield* Ref.get(h.storedTargets);
          expect(hasRoutes(targets, RELAY_TARGET.environmentId)).toBe(false);
          expect(hasRoutes(targets, SECOND_RELAY_TARGET.environmentId)).toBe(false);
          expect(routesOf(targets, BEARER_TARGET.environmentId)).toEqual([BEARER_TARGET]);
        }).pipe(Effect.provide(h.layer), Effect.scoped);

        const pinH = yield* makeHarness([TARGET, SECOND_TARGET], [], [], {
          initialPinned: [SECOND_TARGET.environmentId],
        });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* reg.start;
          yield* reg.setPinned(TARGET.environmentId, true);
          expect((yield* Ref.get(pinH.storedPinned)).has(TARGET.environmentId)).toBe(true);
          yield* reg.reconcilePlatform([
            new PrimaryConnectionRegistration({
              target: new PrimaryConnectionTarget({ ...TARGET, label: "Takeover" }),
            }),
          ]);
          expect((yield* SubscriptionRef.get(reg.entries)).get(TARGET.environmentId)?.pinned).toBe(
            true,
          );
          yield* reg.remove(SECOND_TARGET.environmentId);
          expect((yield* Ref.get(pinH.storedPinned)).has(SECOND_TARGET.environmentId)).toBe(false);
        }).pipe(Effect.provide(pinH.layer), Effect.scoped);
        void TestClock;
      }),
  );
});

describe("EnvironmentRegistry routes", () => {
  const LAN_TARGET = new BearerConnectionTarget({
    environmentId: RELAY_TARGET.environmentId,
    label: RELAY_TARGET.label,
    connectionId: "bearer:lan",
  });
  const LAN_PROFILE = new BearerConnectionProfile({
    connectionId: LAN_TARGET.connectionId,
    environmentId: LAN_TARGET.environmentId,
    label: LAN_TARGET.label,
    httpBaseUrl: "http://192.168.1.10:3773/",
    wsBaseUrl: "ws://192.168.1.10:3773/",
  });
  const lanReg = (target = LAN_TARGET, profile = LAN_PROFILE) =>
    new BearerConnectionRegistration({ target, profile, credential: BEARER_CREDENTIAL });

  it.effect(
    "orders paired LAN ahead of relay, revokes routing trust on add, and keeps it on reorder",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness([RELAY_TARGET]);
        let stored: ReadonlyArray<StoredPullRequestRoutingPermission> = [];
        const perms = yield* makePullRequestRoutingPermissions({
          read: Effect.sync(() => stored),
          write: (next) => Effect.sync(() => void (stored = next)),
        });
        yield* Effect.gen(function* () {
          const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
          const cur = () =>
            SubscriptionRef.get(reg.entries).pipe(
              Effect.map((e) => e.get(RELAY_TARGET.environmentId)!),
            );
          yield* perms.set(yield* cur(), "read");
          yield* reg.register(lanReg());
          expect(routesOf(yield* Ref.get(h.storedTargets), LAN_TARGET.environmentId)).toEqual([
            LAN_TARGET,
            RELAY_TARGET,
          ]);
          expect(yield* perms.get(yield* cur())).toBe("off");
          yield* perms.set(yield* cur(), "read");
          yield* reg.reorderRoutes(LAN_TARGET.environmentId, ["relay", LAN_TARGET.connectionId]);
          expect(yield* perms.get(yield* cur())).toBe("read");
          yield* reg.removeRoute(LAN_TARGET.environmentId, LAN_TARGET.connectionId);
          yield* reg.removeRoute(LAN_TARGET.environmentId, "relay");
          expect(hasRoutes(yield* Ref.get(h.storedTargets), LAN_TARGET.environmentId)).toBe(false);
          expect(yield* Ref.get(h.cacheClears)).toEqual([LAN_TARGET.environmentId]);
        }).pipe(
          Effect.provide(h.layer),
          Effect.provideService(PullRequestRoutingPermissions, perms),
          Effect.scoped,
        );
      }),
  );

  it.effect("keeps LAN routes on relay sign-out and rejects stale direct pairings", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness([RELAY_TARGET], [], [], {
        directEndpoints: [{ kind: "lan", httpBaseUrl: LAN_PROFILE.httpBaseUrl }],
      });
      yield* Effect.gen(function* () {
        const reg = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* reg.start;
        const discover = SubscriptionRef.changes(reg.entries).pipe(
          Stream.map(
            (e) =>
              e.get(LAN_TARGET.environmentId) &&
              connectionRoutes(e.get(LAN_TARGET.environmentId)!).find(isRelayLearnedRoute),
          ),
          Stream.filter((r) => r !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        const route = yield* discover;
        const gen = yield* reg.relayGeneration;
        yield* reg.removeRelayEnvironments();
        yield* reg.register(new RelayConnectionRegistration({ target: RELAY_TARGET }));
        const freshRoute = yield* discover;
        expect(
          yield* reg.register(lanReg(), {
            directPairing: { generation: gen, routeId: connectionRouteId(route.target) },
          }),
        ).toBe(false);
        expect((yield* Ref.get(h.storedCredentials)).size).toBe(0);
        expect(
          yield* reg.register(lanReg(), {
            directPairing: {
              generation: yield* reg.relayGeneration,
              routeId: connectionRouteId(freshRoute.target),
            },
          }),
        ).toBe(true);
        yield* reg.removeRelayEnvironments();
        expect(routesOf(yield* Ref.get(h.storedTargets), LAN_TARGET.environmentId)).toEqual([
          LAN_TARGET,
        ]);
      }).pipe(Effect.provide(h.layer), Effect.scoped);
    }),
  );
});

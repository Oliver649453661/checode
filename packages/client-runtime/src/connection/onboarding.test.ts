import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthEnvironmentScope,
} from "@cheche/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { fetchRemoteSessionState } from "../authorization/remote.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import { prepareBearerConnectionUpdate, preparePairingRegistration } from "./onboarding.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const presentationLayer = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: { label: "CheCode Test", deviceType: "desktop", os: "Test OS" },
  }),
);
const PAIRED_ID = EnvironmentId.make("environment-paired");
const PAIRING_INPUT = { host: "remote.example.test", pairingCode: "pairing-token" };
const PAIRED_PROFILE = new BearerConnectionProfile({
  connectionId: "bearer:environment-paired:https://remote.example.test",
  environmentId: PAIRED_ID,
  label: "Paired environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
});
const SSH_TARGET = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};
const UNSUPPORTED = new ConnectionBlockedError({
  reason: "unsupported",
  detail: "Incompatible protocol.",
});

const replaceRoutes = (
  cur: ReadonlyArray<ConnectionTarget>,
  envId: EnvironmentId,
  routes: ReadonlyArray<ConnectionTarget>,
) => {
  const idx = cur.findIndex((t) => t.environmentId === envId);
  const others = cur.filter((t) => t.environmentId !== envId);
  const at =
    idx === -1 ? others.length : cur.slice(0, idx).filter((t) => t.environmentId !== envId).length;
  return [...others.slice(0, at), ...routes, ...others.slice(at)];
};

const makePersistence = Effect.fn("TestOnboarding.persistence")(function* (seed?: {
  readonly targets?: ReadonlyArray<ConnectionTarget>;
  readonly profiles?: ReadonlyArray<ConnectionProfile>;
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
}) {
  const targets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>(seed?.targets ?? []);
  const disabled = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const removed = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const pinned = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const profiles = new Map((seed?.profiles ?? []).map((p) => [p.connectionId, p]));
  const credentials = new Map<string, ConnectionCredential>(seed?.credentials ?? []);
  const shellCache = new Map<string, unknown>();
  const threadCache = new Map<string, unknown>();
  const configCache = new Map<string, unknown>();
  const vcsCache = new Map<string, unknown>();
  const memoryCache = Persistence.EnvironmentCacheStore.of({
    loadShell: (k) => Effect.sync(() => Option.fromUndefinedOr(shellCache.get(k) as never)),
    saveShell: (k, v) => Effect.sync(() => void shellCache.set(k, v)),
    loadThread: (e, t) =>
      Effect.sync(() => Option.fromUndefinedOr(threadCache.get(`${e}:${t}`) as never)),
    saveThread: (e, v) =>
      Effect.sync(() => void threadCache.set(`${e}:${v.projection.thread.id}`, v)),
    removeThread: (e, t) => Effect.sync(() => void threadCache.delete(`${e}:${t}`)),
    loadServerConfig: (k) => Effect.sync(() => Option.fromUndefinedOr(configCache.get(k) as never)),
    saveServerConfig: (k, v) => Effect.sync(() => void configCache.set(k, v)),
    loadVcsRefs: (e, p) =>
      Effect.sync(() => Option.fromUndefinedOr(vcsCache.get(`${e}:${p}`) as never)),
    saveVcsRefs: (e, p, v) => Effect.sync(() => void vcsCache.set(`${e}:${p}`, v)),
    removeVcsRefs: (e, p) => Effect.sync(() => void vcsCache.delete(`${e}:${p}`)),
    clearVcsRefs: (e) =>
      Effect.sync(() => {
        for (const k of vcsCache.keys()) if (k.startsWith(`${e}:`)) vcsCache.delete(k);
      }),
    clear: (e) =>
      Effect.sync(() => {
        shellCache.delete(e);
        configCache.delete(e);
        for (const k of threadCache.keys()) if (k.startsWith(`${e}:`)) threadCache.delete(k);
        for (const k of vcsCache.keys()) if (k.startsWith(`${e}:`)) vcsCache.delete(k);
      }),
  });
  return {
    profiles,
    credentials,
    layer: Layer.mergeAll(
      Layer.succeed(
        Persistence.ConnectionTargetStore,
        Persistence.ConnectionTargetStore.of({
          list: Ref.get(targets),
          listDisabled: Ref.get(disabled).pipe(Effect.map((s) => [...s])),
          listRemoved: Ref.get(removed).pipe(Effect.map((s) => [...s])),
          listPinned: Ref.get(pinned).pipe(Effect.map((s) => [...s])),
        }),
      ),
      Layer.succeed(
        Persistence.ConnectionRegistrationStore,
        Persistence.ConnectionRegistrationStore.of({
          register: (reg, routes) =>
            Effect.gen(function* () {
              yield* Ref.update(removed, (s) => {
                const n = new Set(s);
                n.delete(reg.target.environmentId);
                return n;
              });
              yield* Ref.update(targets, (c) => replaceRoutes(c, reg.target.environmentId, routes));
              if (
                reg._tag === "BearerConnectionRegistration" ||
                reg._tag === "SshConnectionRegistration"
              ) {
                profiles.set(reg.profile.connectionId, reg.profile);
                credentials.set(reg.target.connectionId, reg.credential);
              }
            }),
          setRoutes: (id, routes) => Ref.update(targets, (c) => replaceRoutes(c, id, routes)),
          remove: (id, opts) =>
            Effect.gen(function* () {
              yield* Ref.update(removed, (s) => new Set(s).add(id));
              for (const t of yield* Ref.get(targets))
                if (
                  t.environmentId === id &&
                  (t._tag === "BearerConnectionTarget" || t._tag === "SshConnectionTarget")
                ) {
                  profiles.delete(t.connectionId);
                  credentials.delete(t.connectionId);
                }
              yield* Ref.update(targets, (c) => c.filter((t) => t.environmentId !== id));
              if (!opts?.preservePin)
                yield* Ref.update(pinned, (s) => {
                  const n = new Set(s);
                  n.delete(id);
                  return n;
                });
            }),
          setEnabled: (id, en) =>
            Ref.update(disabled, (s) => {
              const n = new Set(s);
              if (en) n.delete(id);
              else n.add(id);
              return n;
            }),
          forgetRemoved: Ref.set(removed, new Set()),
          setPinned: (id, p) =>
            Ref.update(pinned, (s) => {
              const n = new Set(s);
              if (p) n.add(id);
              else n.delete(id);
              return n;
            }),
        }),
      ),
      Layer.succeed(Persistence.EnvironmentCacheStore, memoryCache),
      Layer.succeed(
        ConnectionProfileStore.ConnectionProfileStore,
        ConnectionProfileStore.ConnectionProfileStore.of({
          get: (id) => Effect.sync(() => Option.fromUndefinedOr(profiles.get(id))),
          put: (p) => Effect.sync(() => void profiles.set(p.connectionId, p)),
          remove: (id) => Effect.sync(() => void profiles.delete(id)),
        }),
      ),
      Layer.succeed(
        ConnectionCredentialStore.ConnectionCredentialStore,
        ConnectionCredentialStore.ConnectionCredentialStore.of({
          get: (id) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(id))),
          put: (id, c) => Effect.sync(() => void credentials.set(id, c)),
          remove: (id) => Effect.sync(() => void credentials.delete(id)),
        }),
      ),
    ),
  };
});

const sshGateway = (provision?: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"]) =>
  ClientCapabilities.SshEnvironmentGateway.of({
    provision:
      provision ??
      (() =>
        Effect.fail(
          new ConnectionBlockedError({ reason: "configuration", detail: "SSH unavailable." }),
        )),
    prepare: () =>
      Effect.fail(
        new ConnectionBlockedError({ reason: "configuration", detail: "SSH unavailable." }),
      ),
    disconnect: () => Effect.void,
  });

const layerOnboarding = (
  opts?: {
    readonly failExchange?: boolean;
    readonly protocolVersion?: number;
    readonly selfUpdate?: boolean;
    readonly grantScopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly accessTokenRenewal?: boolean;
  },
  calls: Array<{ readonly url: string; readonly init: RequestInit }> = [],
  provision?: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"],
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const grantScopes = opts?.grantScopes ?? AuthStandardClientScopes;
      let sessionScopes: ReadonlyArray<string> = [];
      const fetchFn = ((input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith("/.well-known/che/environment")) {
          return Promise.resolve(
            Response.json({
              environmentId: "environment-paired",
              label: "Paired environment",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              orchestrationProtocolVersion: opts?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
              capabilities: {
                repositoryIdentity: true,
                ...(opts?.selfUpdate ? { serverSelfUpdate: "boot-service" } : {}),
                ...(opts?.accessTokenRenewal ? { accessTokenRenewal: true } : {}),
              },
            }),
          );
        }
        if (url.endsWith("/oauth/token")) {
          if (opts?.failExchange)
            return Promise.resolve(
              Response.json(
                {
                  _tag: "EnvironmentAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_credential",
                  traceId: "trace-pairing-test",
                },
                { status: 401 },
              ),
            );
          const body =
            init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : String(init.body);
          const reqScope = new URLSearchParams(body).get("scope");
          sessionScopes = reqScope === null ? grantScopes : reqScope.split(" ");
          const dpop = new Headers(init.headers).has("dpop");
          return Promise.resolve(
            Response.json({
              access_token: dpop ? "dpop-token" : "bearer-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: dpop ? "DPoP" : "Bearer",
              expires_in: 3600,
              scope: sessionScopes.join(" "),
            }),
          );
        }
        if (url.endsWith("/api/auth/session"))
          return Promise.resolve(
            Response.json({
              authenticated: true,
              auth: {
                policy: "remote-reachable",
                bootstrapMethods: ["one-time-token"],
                sessionMethods: ["bearer-access-token"],
                sessionCookieName: "che_session",
              },
              scopes: sessionScopes,
              sessionMethod: "bearer-access-token",
            }),
          );
        return Promise.reject(new Error(`Unexpected request: ${url}`));
      }) satisfies typeof fetch;
      const persistence = yield* makePersistence();
      const deps = Layer.mergeAll(
        presentationLayer,
        RpcHttp.layerRemoteHttpClient(fetchFn),
        persistence.layer,
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, sshGateway(provision)),
        Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
        Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: () => Effect.never,
            preflight: () => Effect.succeed("unchecked"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        ),
        ConnectionWakeups.layer({ changes: Stream.never }),
      );
      return Onboarding.layer.pipe(
        Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(deps))),
      );
    }),
  );

const registerSwitchedOff = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const reg = new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ID,
      connectionId: PAIRED_PROFILE.connectionId,
      label: "Old label",
    }),
    profile: new BearerConnectionProfile({ ...PAIRED_PROFILE, label: "Old label" }),
    credential: new BearerConnectionCredential({ token: "old-token" }),
  });
  yield* registry.register(reg);
  yield* registry.setEnabled(PAIRED_ID, false);
  yield* registry.setCompatibility(PAIRED_ID, UNSUPPORTED);
  return { entries: yield* SubscriptionRef.get(registry.entries), target: reg.target };
});

describe("connection onboarding", () => {
  it.effect(
    "prepares bearer registration, re-enables on re-pair, and leaves platform-managed/failed pairings untouched",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const reg = yield* preparePairingRegistration(PAIRING_INPUT).pipe(
          Effect.provide(layerOnboarding(undefined, calls)),
        );
        expect(reg).toMatchObject({
          _tag: "BearerConnectionRegistration",
          target: { environmentId: "environment-paired", label: "Paired environment" },
          credential: { token: "bearer-token" },
        });
        expect(calls.map((c) => c.url)).toEqual([
          "https://remote.example.test/.well-known/che/environment",
          "https://remote.example.test/oauth/token",
        ]);

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          yield* registerSwitchedOff;
          expect(yield* onboarding.registerPairing(PAIRING_INPUT)).toBe(PAIRED_ID);
          expect((yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ID)).toMatchObject({
            enabled: true,
            profile: Option.some(PAIRED_PROFILE),
          });
          yield* onboarding.registerPairing({
            host: "lan.example.test",
            pairingCode: "pairing-token",
            expectedEnvironmentId: PAIRED_ID,
          });
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ID);
          expect(entry ? connectionRoutes(entry).map(routeHttpBaseUrl) : []).toEqual(
            expect.arrayContaining(["https://remote.example.test/", "https://lan.example.test/"]),
          );
        }).pipe(Effect.provide(layerOnboarding()));

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          const { entries: before } = yield* registerSwitchedOff;
          expect(yield* onboarding.registerPairing(PAIRING_INPUT).pipe(Effect.flip)).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            traceId: "trace-pairing-test",
          });
          expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
        }).pipe(Effect.provide(layerOnboarding({ failExchange: true })));

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          yield* registry.reconcilePlatform([
            new PrimaryConnectionRegistration({
              target: new PrimaryConnectionTarget({
                environmentId: PAIRED_ID,
                label: "Host",
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
              }),
            }),
          ]);
          yield* registry.setCompatibility(PAIRED_ID, UNSUPPORTED);
          const before = yield* SubscriptionRef.get(registry.entries);
          yield* onboarding.registerPairing(PAIRING_INPUT);
          expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
        }).pipe(Effect.provide(layerOnboarding()));
      }),
  );

  it.effect(
    "enforces environment identity pinning, protocol compatibility, read-only grants, DPoP negotiation, and SSH claim release",
    () =>
      Effect.gen(function* () {
        const attackerCalls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          const { entries: before } = yield* registerSwitchedOff;
          expect(
            yield* onboarding
              .registerPairing({ host: "attacker.example.test", pairingCode: "pairing-token" })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
          expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
          expect(attackerCalls.map((c) => c.url)).toEqual([
            "https://attacker.example.test/.well-known/che/environment",
          ]);
        }).pipe(Effect.provide(layerOnboarding(undefined, attackerCalls)));

        const incompatCalls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        expect(
          yield* preparePairingRegistration(PAIRING_INPUT).pipe(
            Effect.provide(
              layerOnboarding(
                { protocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 },
                incompatCalls,
              ),
            ),
            Effect.flip,
          ),
        ).toMatchObject({ reason: "unsupported" });
        expect(incompatCalls).toHaveLength(1);

        yield* Effect.gen(function* () {
          const reg = yield* preparePairingRegistration(PAIRING_INPUT);
          assert(reg.credential._tag === "BearerConnectionCredential");
          expect(
            (yield* fetchRemoteSessionState({
              httpBaseUrl: reg.profile.httpBaseUrl,
              bearerToken: reg.credential.token,
            })).scopes,
          ).toEqual(["orchestration:read"]);
        }).pipe(Effect.provide(layerOnboarding({ grantScopes: ["orchestration:read"] })));

        for (const [renews, signer, dpop] of [
          [true, true, true],
          [true, false, false],
          [false, true, false],
        ] as const) {
          const reg = yield* preparePairingRegistration(PAIRING_INPUT).pipe(
            Effect.provide(
              Layer.merge(
                layerOnboarding({ accessTokenRenewal: renews }),
                signer
                  ? Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
                      thumbprint: Effect.succeed("dk"),
                      createProof: (p) => Effect.succeed(`proof:${p.url}`),
                    })
                  : Layer.empty,
              ),
            ),
          );
          expect(reg.credential._tag).toBe(
            dpop ? "DpopConnectionCredential" : "BearerConnectionCredential",
          );
        }

        const settlements: boolean[] = [];
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          const { target: saved } = yield* registerSwitchedOff;
          expect(
            (yield* onboarding
              .registerSsh({ target: SSH_TARGET, expectedEnvironmentId: PAIRED_ID })
              .pipe(Effect.flip))._tag,
          ).toBe("ConnectionBlockedError");
          assert.deepStrictEqual(
            connectionRoutes((yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ID)!).map(
              (r) => r.target,
            ),
            [saved],
          );
          expect(settlements).toEqual([false]);
        }).pipe(
          Effect.provide(
            layerOnboarding(undefined, [], () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("different"),
                label: "Devbox",
                bootstrap: {
                  target: SSH_TARGET,
                  httpBaseUrl: "http://127.0.0.1:3201",
                  wsBaseUrl: "ws://127.0.0.1:3201",
                  pairingToken: "t",
                },
                bearerToken: "b",
                finishTunnelClaim: (r) => Effect.sync(() => void settlements.push(r)),
              }),
            ),
          ),
        );

        const updated = yield* prepareBearerConnectionUpdate({
          input: { environmentId: PAIRED_ID, httpBaseUrl: "http://100.65.180.100:3773/path" },
          entry: Option.some({
            target: new BearerConnectionTarget({
              environmentId: PAIRED_ID,
              label: "Old",
              connectionId: "bearer:environment-paired",
            }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "bearer:environment-paired",
                environmentId: PAIRED_ID,
                label: "Old",
                httpBaseUrl: "http://old.example.test/",
                wsBaseUrl: "ws://old.example.test/",
              }),
            ),
            enabled: true,
          }),
          credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
        });
        expect(updated.profile).toMatchObject({
          label: "Old",
          httpBaseUrl: "http://100.65.180.100:3773/",
          wsBaseUrl: "ws://100.65.180.100:3773/",
        });
      }),
  );
});

describe("pairing directly over Cheche Connect", () => {
  const RELAY = new RelayConnectionTarget({
    environmentId: PAIRED_ID,
    label: "Paired environment",
  });
  const LEARNED_ID = "learned:environment-paired:http://192.168.1.10:3773";
  const LEARNED_PROFILE = new BearerConnectionProfile({
    connectionId: LEARNED_ID,
    environmentId: PAIRED_ID,
    label: "Paired environment",
    httpBaseUrl: "http://192.168.1.10:3773/",
    wsBaseUrl: "ws://192.168.1.10:3773/",
    learned: true,
    authorization: "che-connect",
  });
  const LEARNED_TARGET = new BearerConnectionTarget({
    environmentId: PAIRED_ID,
    label: "Paired environment",
    connectionId: LEARNED_ID,
  });
  const MANUAL_TARGET = new BearerConnectionTarget({
    environmentId: PAIRED_ID,
    label: "Paired environment",
    connectionId: "bearer:manual",
  });
  const MANUAL_PROFILE = new BearerConnectionProfile({
    connectionId: "bearer:manual",
    environmentId: PAIRED_ID,
    label: "Paired environment",
    httpBaseUrl: "https://paired.example.test/",
    wsBaseUrl: "wss://paired.example.test/",
  });
  const desc = (environmentId: string, sessionKeyPairing: boolean) => ({
    environmentId: EnvironmentId.make(environmentId),
    label: "Paired environment",
    platform: { os: "linux" as const, arch: "x64" as const },
    serverVersion: "0.0.0-test",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      repositoryIdentity: true,
      accessTokenRenewal: true,
      ...(sessionKeyPairing ? { sessionKeyPairing: true } : {}),
    },
  });

  const runDirect = (opts: {
    readonly calls: Array<{ readonly url: string; readonly body: unknown }>;
    readonly answersAs?: string;
    readonly sessionKeyPairing?: boolean;
    readonly activeTarget?: ConnectionTarget;
    readonly failDpopProof?: boolean;
    readonly gate?: { readonly reached: () => void; readonly release: Promise<void> };
  }) =>
    Effect.gen(function* () {
      const persistence = yield* makePersistence({
        targets: [RELAY, LEARNED_TARGET, MANUAL_TARGET],
        profiles: [LEARNED_PROFILE, MANUAL_PROFILE],
        credentials: [[MANUAL_TARGET.connectionId, new BearerConnectionCredential({ token: "m" })]],
      });
      const prepared: PreparedConnection = {
        environmentId: PAIRED_ID,
        label: "Paired environment",
        httpBaseUrl: "https://tunnel.example.test/",
        socketUrl: "wss://tunnel.example.test/ws",
        httpAuthorization: null,
        target: opts.activeTarget ?? RELAY,
        descriptor: desc("environment-paired", opts.sessionKeyPairing ?? true),
      };
      const driver = ConnectionDriver.ConnectionDriver.of({
        connect: () =>
          Effect.succeed({
            prepared,
            session: {
              client: {} as RpcSession.RpcSession["client"],
              initialConfig: Effect.never,
              subscribeServerConfig: () => Stream.never,
              ready: Effect.void,
              probe: Effect.void,
              inboundFrames: Effect.succeed(0),
              awaitingReply: Effect.succeed(false),
              closed: Effect.never,
            },
            refusedRouteIds: [],
          }),
        preflight: () => Effect.succeed("unchecked"),
        checkHost: () => Effect.succeed("unchecked"),
      });
      const fetchFn = ((input, init = {}) => {
        const url = String(input);
        const text =
          init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body;
        opts.calls.push({
          url,
          body: typeof text === "string" && text.startsWith("{") ? JSON.parse(text) : undefined,
        });
        if (url.endsWith("/.well-known/che/environment")) {
          const res = Response.json(desc(opts.answersAs ?? "environment-paired", true));
          if (!opts.gate) return Promise.resolve(res);
          opts.gate.reached();
          return opts.gate.release.then(() => res);
        }
        if (url.endsWith("/api/auth/pairing-token"))
          return Promise.resolve(
            Response.json({
              id: "link-1",
              credential: "bound-code",
              expiresAt: "2030-01-01T00:00:00.000Z",
            }),
          );
        if (url.endsWith("/api/auth/pairing-links/revoke"))
          return Promise.resolve(Response.json({ revoked: true }));
        if (url.endsWith("/oauth/token")) {
          const dpop = new Headers(init.headers).has("dpop");
          return Promise.resolve(
            Response.json({
              access_token: dpop ? "direct-token" : "bearer-fallback",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: dpop ? "DPoP" : "Bearer",
              expires_in: 3600,
              scope: AuthStandardClientScopes.join(" "),
            }),
          );
        }
        return Promise.reject(new Error(`Unexpected: ${url}`));
      }) satisfies typeof fetch;
      const deps = Layer.mergeAll(
        presentationLayer,
        RpcHttp.layerRemoteHttpClient(fetchFn),
        persistence.layer,
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, sshGateway()),
        Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
        Layer.succeed(ConnectionDriver.ConnectionDriver, driver),
        ConnectionWakeups.layer({ changes: Stream.never }),
      );
      const layer = Onboarding.layer.pipe(
        Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(deps))),
        Layer.provideMerge(
          Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
            thumbprint: Effect.succeed("dk"),
            createProof: (p) =>
              opts.failDpopProof
                ? Effect.fail(
                    new ManagedRelay.ManagedRelayDpopProofCreationError({
                      method: p.method,
                      url: p.url,
                      cause: new Error("fail"),
                    }),
                  )
                : Effect.succeed(`proof:${p.url}`),
          }),
        ),
      );
      return yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registry.start;
        if ((yield* registry.state(PAIRED_ID)).phase !== "connected")
          yield* registry.stateChanges(PAIRED_ID).pipe(
            Stream.filter((s) => s.phase === "connected"),
            Stream.runHead,
          );
        const error = yield* onboarding
          .pairDirectly({ environmentId: PAIRED_ID, routeId: LEARNED_ID })
          .pipe(Effect.flip, Effect.option);
        const key = `bearer:${PAIRED_ID}:http://192.168.1.10:3773`;
        return {
          error,
          savedProfile: persistence.profiles.get(key),
          savedCredential: persistence.credentials.get(key),
        };
      }).pipe(Effect.provide(layer), Effect.scoped);
    });

  it.effect(
    "saves key-bound DPoP credentials and revokes minted codes on mismatch, manual/non-binding sessions, DPoP failure, or interrupt",
    () =>
      Effect.gen(function* () {
        const okCalls: Array<{ readonly url: string; readonly body: unknown }> = [];
        const ok = yield* runDirect({ calls: okCalls });
        expect(Option.isNone(ok.error)).toBe(true);
        expect(okCalls[0]?.body).toEqual({ bindToSessionKey: true });
        expect(ok.savedCredential).toMatchObject({
          _tag: "DpopConnectionCredential",
          accessToken: "direct-token",
        });
        expect(ok.savedProfile).toMatchObject({ pairedOver: "che-connect" });

        for (const [opts, expectedUrls] of [
          [
            { answersAs: "other" },
            [
              "/api/auth/pairing-token",
              "/.well-known/che/environment",
              "/api/auth/pairing-links/revoke",
            ],
          ],
          [{ activeTarget: MANUAL_TARGET }, []],
          [{ sessionKeyPairing: false }, []],
          [
            { failDpopProof: true },
            [
              "/api/auth/pairing-token",
              "/.well-known/che/environment",
              "/oauth/token",
              "/api/auth/pairing-links/revoke",
            ],
          ],
        ] as const) {
          const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
          const r = yield* runDirect({ calls, ...opts });
          expect(Option.isSome(r.error)).toBe(true);
          expect(r.savedCredential).toBeUndefined();
          expect(calls.map((c) => new URL(c.url).pathname)).toEqual(expectedUrls);
        }

        const intCalls: Array<{ readonly url: string; readonly body: unknown }> = [];
        let reached!: () => void, release!: () => void;
        const reachedP = new Promise<void>((r) => {
          reached = r;
        });
        const releaseP = new Promise<void>((r) => {
          release = r;
        });
        const fiber = yield* Effect.forkChild(
          runDirect({ calls: intCalls, gate: { reached, release: releaseP } }),
        );
        yield* Effect.promise(() => reachedP);
        yield* Fiber.interrupt(fiber);
        release();
        expect(intCalls.map((c) => new URL(c.url).pathname)).toEqual([
          "/api/auth/pairing-token",
          "/.well-known/che/environment",
          "/api/auth/pairing-links/revoke",
        ]);
      }),
  );
});

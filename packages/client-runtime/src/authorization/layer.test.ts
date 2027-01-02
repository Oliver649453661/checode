import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@cheche/contracts";
import {
  RelayEnvironmentConnectScope,
  type RelayEnvironmentConnectResponse,
} from "@cheche/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  DpopConnectionCredential,
  type ConnectionCredential,
  type ConnectionProfile,
} from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import { BearerConnectionTarget, ConnectionBlockedError } from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as RemoteEnvironmentAuthorization from "./service.ts";
import * as TokenStore from "./tokenStore.ts";

const ENV_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
  providerKind: "cloudflare_tunnel" as const,
};
const DESC = {
  environmentId: ENV_ID,
  label: "Remote",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
};
const BOOTSTRAP: RelayEnvironmentConnectResponse = {
  environmentId: ENV_ID,
  endpoint: ENDPOINT,
  credential: "relay-bootstrap",
  expiresAt: "2026-06-06T01:00:00.000Z",
};
type RecRes = Response | ((init: RequestInit) => Response | Promise<Response>);
const paired = { ...ENDPOINT, expectedEnvironmentId: ENV_ID, connectionId: "direct-1" };
const deviceKey = (accessToken: string, expiresAtEpochMs = Number.MAX_SAFE_INTEGER) =>
  [paired.connectionId, new DpopConnectionCredential({ accessToken, expiresAtEpochMs })] as const;
const wsTicket = (ticket: string) =>
  Response.json({ ticket, expiresAt: "2026-06-06T01:00:00.000Z" });
const tokRes = (token: string, scope = AuthStandardClientScopes.join(" ")) =>
  Response.json({
    access_token: token,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "DPoP",
    expires_in: 3_600,
    scope,
  });
const authInvalid = () =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-auth",
    },
    { status: 401 },
  );
const persisted = (over?: {
  readonly environmentId?: EnvironmentId;
  readonly accessToken?: string;
  readonly expiresAtEpochMs?: number;
}) =>
  new TokenStore.RemoteDpopAccessToken({
    environmentId: over?.environmentId ?? ENV_ID,
    accountId: "account-1",
    label: DESC.label,
    endpoint: ENDPOINT,
    accessToken: over?.accessToken ?? "cached-access-token",
    expiresAtEpochMs: over?.expiresAtEpochMs ?? Number.MAX_SAFE_INTEGER,
    dpopThumbprint: "thumbprint-1",
  });

const makeHarness = Effect.fn("TestRemoteAuth.make")(function* (input: {
  readonly initialToken?: TokenStore.RemoteDpopAccessToken;
  readonly responses: ReadonlyArray<RecRes>;
  readonly descriptor?: object;
  readonly bootstrap?: RelayEnvironmentConnectResponse;
  readonly beforeBootstrap?: Effect.Effect<void, "transient">;
  readonly beforePut?: Effect.Effect<void>;
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly directWebSocketHeaders?: boolean;
}) {
  const tokens = yield* Ref.make(
    new Map(input.initialToken ? [[input.initialToken.environmentId, input.initialToken]] : []),
  );
  const bootstrapCalls = yield* Ref.make(0);
  const session = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
    Option.some({ accountId: "account-1" }),
  );
  const tokenReads = yield* Queue.unbounded<EnvironmentId>();
  const proofs = yield* Ref.make<ReadonlyArray<string>>([]);
  const calls: Array<readonly [RequestInfo | URL, RequestInit]> = [];
  let idx = 0;
  const fetchFn = ((url, init) => {
    calls.push([url, init ?? {}]);
    if (input.descriptor && String(url).endsWith("/.well-known/che/environment"))
      return Promise.resolve(Response.json(input.descriptor));
    const r = input.responses[idx++];
    return r
      ? Promise.resolve(typeof r === "function" ? r(init ?? {}) : r)
      : Promise.reject(new Error(`Unexpected fetch: ${String(url)}`));
  }) satisfies typeof fetch;
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint-1"),
    createProof: (p) => Ref.update(proofs, (a) => [...a, p.url]).pipe(Effect.as(`proof:${p.url}`)),
  });
  const relayHttp = HttpClient.make((req) =>
    Effect.gen(function* () {
      const p = new URL(req.url).pathname;
      if (p === "/v1/client/dpop-token")
        return HttpClientResponse.fromWeb(
          req,
          Response.json({
            access_token: "relay-dpop",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentConnectScope,
          }),
        );
      if (p.endsWith("/connect")) {
        yield* Ref.update(bootstrapCalls, (c) => c + 1);
        if (yield* (input.beforeBootstrap ?? Effect.void).pipe(Effect.isFailure))
          return HttpClientResponse.fromWeb(
            req,
            Response.json({ message: "unavailable" }, { status: 503 }),
          );
        return HttpClientResponse.fromWeb(req, Response.json(input.bootstrap ?? BOOTSTRAP));
      }
      return HttpClientResponse.fromWeb(req, new Response("nf", { status: 404 }));
    }),
  );
  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (id) =>
      Ref.get(tokens).pipe(
        Effect.map((m) => Option.fromUndefinedOr(m.get(id))),
        Effect.tap(() => Queue.offer(tokenReads, id)),
      ),
    put: (t) =>
      (input.beforePut ?? Effect.void).pipe(
        Effect.andThen(Ref.update(tokens, (m) => new Map(m).set(t.environmentId, t))),
      ),
    remove: (id) =>
      Ref.update(tokens, (m) => {
        const n = new Map(m);
        n.delete(id);
        return n;
      }),
  });
  const layer = RemoteEnvironmentAuthorization.layerWithOptions({
    directWebSocketHeaders: input.directWebSocketHeaders ?? false,
    directDpopNetwork: () => "test-network",
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RpcHttp.layerRemoteHttpClient(fetchFn),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
        ManagedRelay.layer({ relayUrl: "https://relay.example.test", clientId: "che-mobile" }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, relayHttp),
              Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
            ),
          ),
        ),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Ref.get(session),
          clerkToken: Effect.succeed("clerk-session"),
        }),
        Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("device-1"),
        }),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        ConnectionCredentialStore.layerMemory(input.credentials),
        Layer.succeed(ClientCapabilities.ClientPresentation, {
          metadata: { label: "CheCode Test", deviceType: "mobile", os: "test" },
        }),
      ),
    ),
  );
  return { layer, tokens, bootstrapCalls, proofs, calls, session, tokenReads };
});

const prepareBearer = (h: Effect.Success<ReturnType<typeof makeHarness>>, times: number) =>
  Effect.gen(function* () {
    const target = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: DESC.label,
      connectionId: "direct-1",
    });
    const entry = {
      target,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: target.connectionId,
          environmentId: ENV_ID,
          label: target.label,
          httpBaseUrl: ENDPOINT.httpBaseUrl,
          wsBaseUrl: ENDPOINT.wsBaseUrl,
        }),
      ),
      enabled: true,
    };
    const stored = new Map<string, ConnectionProfile>();
    const resolver = yield* ConnectionResolver.ConnectionResolver.pipe(
      Effect.provide(
        ConnectionResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              h.layer,
              Layer.succeed(
                ConnectionProfileStore.ConnectionProfileStore,
                ConnectionProfileStore.make({
                  get: (id) => Effect.sync(() => Option.fromNullishOr(stored.get(id))),
                  put: (p) => Effect.sync(() => void stored.set(p.connectionId, p)),
                  remove: (id) => Effect.sync(() => void stored.delete(id)),
                }),
              ),
              Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
                bearerToken: Effect.succeedNone,
              }),
              Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
                provision: () =>
                  Effect.fail(
                    new ConnectionBlockedError({ reason: "configuration", detail: "no" }),
                  ),
                prepare: () =>
                  Effect.fail(
                    new ConnectionBlockedError({ reason: "configuration", detail: "no" }),
                  ),
                disconnect: () =>
                  Effect.fail(
                    new ConnectionBlockedError({ reason: "configuration", detail: "no" }),
                  ),
              }),
            ),
          ),
        ),
      ),
    );
    return yield* Effect.forEach(Array.from({ length: times }), () =>
      resolver.prepare(entry).pipe(Effect.result),
    );
  });

describe("RemoteEnvironmentAuthorization", () => {
  it.effect.each([false, true])(
    "prepares direct bearer connection (headers=%s) and blocks identity change",
    (headers) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          credentials: [["direct-1", new BearerConnectionCredential({ token: "bt" })]],
          responses: [
            Response.json({
              ...DESC,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
            ...(headers ? [] : [wsTicket("t1")]),
            Response.json({
              ...DESC,
              environmentId: "other",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
          ],
          ...(headers ? { directWebSocketHeaders: true } : {}),
        });
        const [first, second] = yield* prepareBearer(h, 2);
        expect(first?._tag).toBe("Success");
        if (headers && first?._tag === "Success")
          expect(first.success.socketHeaders).toEqual({ authorization: "Bearer bt" });
        if (!headers && first?._tag === "Success")
          expect(first.success.socketUrl).toContain("wsTicket=t1");
        expect(second).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
        });
      }),
  );

  it.effect("sends the proof only to the checked socket and keeps preflights on tickets", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        descriptor: { ...DESC, capabilities: { ...DESC.capabilities, accessTokenRenewal: true } },
        credentials: [deviceKey("bound-token")],
        responses: [wsTicket("check")],
      });
      const auth = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const dial = remote.authorizeDirectDpop(paired);
        const opening = yield* dial.pipe(
          Effect.provideService(RemoteEnvironmentAuthorization.OpeningDirectSocket, true),
        );
        expect(h.calls).toHaveLength(1);
        expect((yield* dial).socketUrl).toContain("wsTicket=check");
        return opening;
      }).pipe(Effect.provide(h.layer));
      expect(auth.socketHeaders).toEqual({
        authorization: "DPoP bound-token",
        dpop: `proof:${ENDPOINT.httpBaseUrl}/ws`,
        "x-che-network": "test-network",
      });
      expect(auth.socketUrl).not.toMatch(/bound-token|wsTicket=|dpop=/);
    }),
  );

  it.effect(
    "renews direct DPoP token, reuses checked descriptors while fresh, and times out LAN faster than remote",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          descriptor: DESC,
          credentials: [deviceKey("old", 0)],
          responses: [tokRes("renewed"), wsTicket("dt")],
        });
        const [auth, stored] = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const creds = yield* ConnectionCredentialStore.ConnectionCredentialStore;
          return [
            yield* remote.authorizeDirectDpop(paired),
            yield* creds.get(paired.connectionId),
          ] as const;
        }).pipe(Effect.provide(h.layer));
        expect(auth.httpAuthorization).toMatchObject({ _tag: "Dpop", accessToken: "renewed" });
        expect(Option.getOrThrow(stored)).toMatchObject({ accessToken: "renewed" });

        const desc = {
          ...DESC,
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        } as ExecutionEnvironmentDescriptor;
        const dh = yield* makeHarness({
          responses: [wsTicket("reused"), Response.json(desc), wsTicket("fresh")],
        });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const go = r.authorizeBearer({
            expectedEnvironmentId: ENV_ID,
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
            bearerToken: "bt",
            connectionMethod: "direct",
          });
          yield* r.rememberCheckedDescriptor(ENDPOINT.httpBaseUrl, Option.some(desc), true);
          yield* go;
          yield* go;
        }).pipe(Effect.provide(dh.layer));
        expect(dh.calls.map(([u]) => new URL(String(u)).pathname)).toEqual([
          "/api/auth/websocket-ticket/rpc",
          "/.well-known/che/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);

        const silent = () => new Promise<Response>(() => {});
        const th = yield* makeHarness({ responses: [silent, silent] });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const lan = yield* r
            .authorizeBearer({
              expectedEnvironmentId: ENV_ID,
              httpBaseUrl: "http://192.168.1.2:3773",
              wsBaseUrl: "ws://192.168.1.2:3773",
              bearerToken: "b",
              connectionMethod: "direct",
            })
            .pipe(Effect.flip, Effect.forkChild);
          const tail = yield* r
            .authorizeBearer({
              expectedEnvironmentId: ENV_ID,
              httpBaseUrl: "http://100.101.102.103:3773",
              wsBaseUrl: "ws://100.101.102.103:3773",
              bearerToken: "b",
              connectionMethod: "direct",
            })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("3 seconds");
          expect(lan.pollUnsafe()).toBeDefined();
          expect(tail.pollUnsafe()).toBeUndefined();
        }).pipe(Effect.provide(th.layer));
      }),
  );

  it.effect(
    "reuses cached/direct tokens, blocks mismatched direct machines, evicts auth-invalid/503 tokens, and guards stale evictions",
    () =>
      Effect.gen(function* () {
        const h1 = yield* makeHarness({
          initialToken: persisted(),
          descriptor: DESC,
          responses: [wsTicket("ct")],
        });
        expect(
          (yield* Effect.flatMap(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            (r) => r.authorizeDpop({ expectedEnvironmentId: ENV_ID }),
          ).pipe(Effect.provide(h1.layer))).socketUrl,
        ).toContain("wsTicket=ct");
        expect(yield* Ref.get(h1.bootstrapCalls)).toBe(0);

        const h2 = yield* makeHarness({
          initialToken: persisted(),
          responses: [Response.json({ ...DESC, environmentId: EnvironmentId.make("wrong") })],
        });
        expect(
          yield* Effect.flatMap(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            (r) =>
              r.authorizeDpop({
                expectedEnvironmentId: ENV_ID,
                directEndpoint: {
                  httpBaseUrl: "http://192.168.1.10:3773/",
                  wsBaseUrl: "ws://192.168.1.10:3773/",
                },
              }),
          ).pipe(Effect.provide(h2.layer), Effect.flip),
        ).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect((yield* Ref.get(h2.tokens)).get(ENV_ID)?.accessToken).toBe("cached-access-token");

        for (const bad of [authInvalid(), new Response("down", { status: 503 })]) {
          const h = yield* makeHarness({
            initialToken: persisted({ accessToken: "bad" }),
            descriptor: DESC,
            responses: [bad, tokRes("rep"), wsTicket("rt")],
          });
          expect(
            (yield* Effect.flatMap(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              (r) => r.authorizeDpop({ expectedEnvironmentId: ENV_ID }),
            ).pipe(Effect.provide(h.layer))).socketUrl,
          ).toContain("wsTicket=rt");
          expect(yield* Ref.get(h.bootstrapCalls)).toBe(1);
        }

        const lateH = yield* makeHarness({
          initialToken: persisted(),
          responses: [Response.json(DESC), tokRes("rep")],
        });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const init = yield* r.authorizeDpopHttp({ expectedEnvironmentId: ENV_ID });
          const retry = {
            expectedEnvironmentId: ENV_ID,
            rejectedAccessToken: init.httpAuthorization.accessToken,
          };
          const a = yield* r.authorizeDpopHttp(retry);
          const b = yield* r.authorizeDpopHttp(retry);
          expect([a.httpAuthorization.accessToken, b]).toEqual(["rep", a]);
        }).pipe(Effect.provide(lateH.layer));
        expect(yield* Ref.get(lateH.bootstrapCalls)).toBe(1);
      }),
  );

  it.effect(
    "shares concurrent renewals, handles logout/account switch/wrong bootstrap env, and survives waiter interrupt",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          initialToken: persisted({ expiresAtEpochMs: 0 }),
          beforeBootstrap: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
          responses: [Response.json(DESC), tokRes("shared")],
        });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const f = yield* Effect.all(
            Array.from({ length: 4 }, () => r.authorizeDpopHttp({ expectedEnvironmentId: ENV_ID })),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* Queue.takeN(h.tokenReads, 4);
          yield* Deferred.await(started);
          yield* Deferred.succeed(release, undefined);
          expect((yield* Fiber.join(f)).map((x) => x.httpAuthorization.accessToken)).toEqual([
            "shared",
            "shared",
            "shared",
            "shared",
          ]);
        }).pipe(Effect.provide(h.layer));
        expect(yield* Ref.get(h.bootstrapCalls)).toBe(1);

        const s2 = yield* Deferred.make<void>();
        const r2 = yield* Deferred.make<void>();
        const lo = yield* makeHarness({
          beforeBootstrap: Deferred.succeed(s2, undefined).pipe(Effect.andThen(Deferred.await(r2))),
          responses: [],
        });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const p = yield* r
            .authorizeDpopHttp({ expectedEnvironmentId: ENV_ID })
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(s2);
          yield* Ref.set(lo.session, Option.none());
          yield* Deferred.succeed(r2, undefined);
          expect(yield* Fiber.join(p)).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
          });
        }).pipe(Effect.provide(lo.layer));
        expect((yield* Ref.get(lo.tokens)).size).toBe(0);

        const sw = yield* makeHarness({
          initialToken: persisted(),
          responses: [Response.json(DESC), tokRes("acc-2")],
        });
        yield* Ref.set(sw.session, Option.some({ accountId: "account-2" }));
        expect(
          (yield* Effect.flatMap(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            (r) => r.authorizeDpopHttp({ expectedEnvironmentId: ENV_ID }),
          ).pipe(Effect.provide(sw.layer))).httpAuthorization.accessToken,
        ).toBe("acc-2");

        const wrong = yield* makeHarness({
          responses: [],
          bootstrap: { ...BOOTSTRAP, environmentId: EnvironmentId.make("wrong") },
        });
        expect(
          yield* Effect.flatMap(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            (r) => r.authorizeDpopHttp({ expectedEnvironmentId: ENV_ID }),
          ).pipe(Effect.provide(wrong.layer), Effect.flip),
        ).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(wrong.calls).toHaveLength(0);

        const s3 = yield* Deferred.make<void>();
        const r3 = yield* Deferred.make<void>();
        const ih = yield* makeHarness({
          beforeBootstrap: Deferred.succeed(s3, undefined).pipe(Effect.andThen(Deferred.await(r3))),
          responses: [Response.json(DESC), tokRes("kept")],
        });
        yield* Effect.gen(function* () {
          const r = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const f1 = yield* r
            .authorizeDpopHttp({ expectedEnvironmentId: ENV_ID })
            .pipe(Effect.forkChild);
          yield* Deferred.await(s3);
          const f2 = yield* r
            .authorizeDpopHttp({ expectedEnvironmentId: ENV_ID })
            .pipe(Effect.forkChild);
          yield* Queue.takeN(ih.tokenReads, 2);
          yield* Fiber.interrupt(f1);
          yield* Deferred.succeed(r3, undefined);
          expect((yield* Fiber.join(f2)).httpAuthorization.accessToken).toBe("kept");
        }).pipe(Effect.provide(ih.layer));
      }),
  );
});

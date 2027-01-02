// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@cheche/contracts";
import {
  RelayApi,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayEnvironmentAuth,
  type RelayClientDeviceRecord,
} from "@cheche/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@cheche/shared/relayJwt";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import { vi } from "vite-plus/test";

import * as Devices from "../agentActivity/Devices.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as RelayHttpApi from "./Api.ts";
import {
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  unlinkEnvironmentRecord,
  verifyEnvironmentTunnelRecoveryProof,
  verifyRelayClientBearerToken,
} from "./Api.ts";

const mintKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const clerkKeyPair = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const clerkPublicJwk = {
  ...clerkKeyPair.publicKey.export({ format: "jwk" }),
  kid: "clerk-test-kid",
  alg: "RS256",
  use: "sig",
};
const signClerkJwt = (payload: object) => {
  const h = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: clerkPublicJwk.kid, cat: "cl_B7d4PD111AAA" }),
  ).toString("base64url");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${b}.${NodeCrypto.sign("sha256", Buffer.from(`${h}.${b}`), clerkKeyPair.privateKey).toString("base64url")}`;
};

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "t",
    keyId: "k",
    privateKey: Redacted.make("pk"),
    bundleId: "com.example.che",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: `pk_live_${Buffer.from("clerk.example.test$").toString("base64url")}`,
  clerkJwtAudience: "che-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-secret"),
  cloudMintPrivateKey: Redacted.make(mintKeyPair.privateKey),
  cloudMintPublicKey: mintKeyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};
const linkedRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
} as const;
const makeNoopLinks = (over?: Partial<EnvironmentLinks.EnvironmentLinks["Service"]>) =>
  EnvironmentLinks.EnvironmentLinks.of({
    upsert: () => Effect.void,
    listDeliveryUsersForEnvironment: () => Effect.succeed([]),
    listForUser: () => Effect.succeed([]),
    getForUser: () => Effect.succeed(null),
    findActiveManagedForEnvironment: () => Effect.succeed([]),
    updateLiveActivityPreference: () => Effect.succeed(false),
    setHoldWebhooksWhileOffline: () => Effect.void,
    revokeForUser: () => Effect.succeed(false),
    ...over,
  });
const makeNoopCreds = (over?: Partial<EnvironmentCredentials.EnvironmentCredentials["Service"]>) =>
  EnvironmentCredentials.EnvironmentCredentials.of({
    create: () => Effect.succeed("t3env_1"),
    authenticate: () => Effect.succeedNone,
    revokeForEnvironmentPublicKey: () => Effect.succeed(false),
    ...over,
  });
const makeNoopProvider = (
  over?: Partial<ManagedEndpointProvider.ManagedEndpointProvider["Service"]>,
) =>
  ManagedEndpointProvider.ManagedEndpointProvider.of({
    provision: () =>
      Effect.succeed({
        endpoint: linkedRecord.endpoint,
        runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      }),
    reconcileOrigin: () => Effect.succeed("ready"),
    prepareDeprovision: () => Effect.succeed(null),
    deprovision: () => Effect.succeed(false),
    release: () => Effect.succeed(false),
    ...over,
  });
const makeNoopAllocations = (
  over?: Partial<ManagedEndpointAllocations.ManagedEndpointAllocations["Service"]>,
) =>
  ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    get: () => Effect.succeed(null),
    getByTunnelName: () => Effect.succeed(null),
    reserve: (i) =>
      Effect.succeed({
        ...i,
        tunnelId: null,
        dnsRecordId: null,
        readyAt: null,
        origin: null,
        updatedAt: "",
        generation: 0,
        tunnelReleasedAt: null,
        recoveryEnabled: false,
      }),
    recordTunnel: () => Effect.succeed(1),
    recordDns: () => Effect.succeed(2),
    markReady: () => Effect.succeed(true),
    enableRecovery: () => Effect.succeed(true),
    listByTunnelNames: () => Effect.succeed([]),
    claimRelease: () => Effect.succeed(null),
    withClaimedTunnel: () => Effect.succeedNone,
    claimDeprovision: () => Effect.succeed(null),
    removeClaimed: () => Effect.succeed(false),
    ...over,
  });
const makeNoopDevices = (over?: Partial<Devices.Devices["Service"]>) =>
  Devices.Devices.of({
    register: () => Effect.void,
    unregister: () => Effect.void,
    listForUser: () => Effect.succeed([]),
    ...over,
  });
const makeNoopHostRequests = (over?: Partial<HostRequests.HostRequests["Service"]>) =>
  HostRequests.HostRequests.of({
    create: () =>
      Effect.succeed({
        requestId: "r1",
        environmentId: "env-1",
        status: "pending",
        expiresAt: "2026-12-08T00:00:00.000Z",
        challenge: null,
        cloudUserId: null,
      }),
    poll: () => Effect.fail(new HostRequests.HostRequestNotFound()),
    cancel: () => Effect.fail(new HostRequests.HostRequestNotFound()),
    list: () => Effect.succeed([]),
    approve: () => Effect.fail(new HostRequests.HostRequestNotFound()),
    reject: () => Effect.fail(new HostRequests.HostRequestNotFound()),
    link: () => Effect.fail(new HostRequests.HostRequestNotFound()),
    pruneExpired: Effect.succeed(0),
    ...over,
  });
const makeMemoryInbox = (clear?: HookInbox.HookInbox["Service"]["clear"]) => {
  const held = new Map<string, Array<{ readonly baseUrl: string; readonly hook: unknown }>>();
  return HookInbox.HookInbox.of({
    hold: ({ endpointKey, baseUrl, hook }) =>
      Effect.sync(() => {
        const list = held.get(endpointKey) ?? [];
        list.push({ baseUrl, hook });
        held.set(endpointKey, list);
        return true;
      }),
    wake: ({ endpointKey }) =>
      Effect.sync(() => {
        const list = held.get(endpointKey);
        if (!list || list.length === 0) return false;
        held.delete(endpointKey);
        return true;
      }),
    clear:
      clear ??
      (({ endpointKey }) =>
        Effect.sync(() => {
          held.delete(endpointKey);
        })),
  });
};

const layerClientApi = (over?: {
  readonly devices?: Devices.Devices["Service"];
  readonly linker?: EnvironmentLinker.EnvironmentLinker["Service"];
}) => {
  const links = makeNoopLinks();
  const provider = makeNoopProvider();
  return RelayHttpApi.layerClientApi.pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, makeNoopCreds()),
        Layer.succeed(EnvironmentLinks.EnvironmentLinks, links),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, provider),
        Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (e) => e }),
        Layer.succeed(HookInbox.HookInbox, makeMemoryInbox()),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        RelayTokens.layer.pipe(
          Layer.provide(CloudMintSigner.layer),
          Layer.provide(Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings)),
          Layer.provide(NodeCryptoLayer.layer),
        ),
        Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
        NodeCryptoLayer.layer,
        Layer.succeed(
          EnvironmentLinker.EnvironmentLinker,
          over?.linker ?? {
            link: () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("env-1"),
                endpoint: linkedRecord.endpoint,
                endpointRuntime: null,
                environmentCredential: "t3env_test",
              }),
          },
        ),
        Layer.succeed(EnvironmentLinks.EnvironmentLinks, links),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, provider),
        Layer.succeed(Devices.Devices, over?.devices ?? makeNoopDevices()),
        Layer.succeed(ManagedTunnelLimits.ManagedTunnelLimits, {
          withCapacity: (_i, r) => r,
          getQuota: () => Effect.succeed({ defaultMaxTunnels: 10 }),
        }),
        Layer.succeed(HostRequests.HostRequests, makeNoopHostRequests()),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(RelayClientAuth, {
        clientBearer: (e) =>
          Effect.provideService(e, RelayClientPrincipal, { userId: "user-1", token: "test-token" }),
      }),
    ),
  );
};

const withWebApp = <A, E, E2, R2>(
  layer: Layer.Layer<A, E, HttpRouter.HttpRouter | Layer.Success<typeof HttpServer.layerServices>>,
  run: (handler: (req: Request) => Promise<Response>) => Effect.Effect<void, E2, R2>,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(layer.pipe(Layer.provide(HttpServer.layerServices)), {
        disableLogger: true,
      }),
    ),
    (app) => Effect.promise(() => app.dispose()),
  ).pipe(
    Effect.flatMap((app) => run(app.handler)),
    Effect.scoped,
  );

const layerUnlink = (opts?: {
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly clearInbox?: HookInbox.HookInbox["Service"]["clear"];
  readonly enableRecovery?: ManagedEndpointAllocations.ManagedEndpointAllocations["Service"]["enableRecovery"];
}) =>
  Layer.mergeAll(
    Layer.succeed(HookInbox.HookInbox, makeMemoryInbox(opts?.clearInbox)),
    Layer.succeed(RelayDb.RelayTransactions, {
      withTransaction: opts?.withTransaction ?? ((e) => e),
    }),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      makeNoopLinks({
        ...(opts?.getForUser ? { getForUser: opts.getForUser } : {}),
        ...(opts?.revokeForUser ? { revokeForUser: opts.revokeForUser } : {}),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      makeNoopCreds(
        opts?.revokeCredential
          ? { revokeForEnvironmentPublicKey: opts.revokeCredential }
          : undefined,
      ),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      makeNoopProvider({
        ...(opts?.provision ? { provision: opts.provision } : {}),
        ...(opts?.reconcileOrigin ? { reconcileOrigin: opts.reconcileOrigin } : {}),
        ...(opts?.prepareDeprovision ? { prepareDeprovision: opts.prepareDeprovision } : {}),
        ...(opts?.deprovision ? { deprovision: opts.deprovision } : {}),
      }),
    ),
    Layer.succeed(
      ManagedEndpointAllocations.ManagedEndpointAllocations,
      makeNoopAllocations(
        opts?.enableRecovery ? { enableRecovery: opts.enableRecovery } : undefined,
      ),
    ),
  );

describe("relay HTTP API security and compatibility", () => {
  it.effect(
    "keeps v1 devices iOS-only, returns all platforms on v2, and forwards Cloudflare retry-after",
    () => {
      const iphone: RelayClientDeviceRecord = {
        deviceId: "i",
        label: "iPhone",
        platform: "ios",
        iosMajorVersion: 18,
        appVersion: "1.0.0",
        notifications: {
          enabled: true,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        },
        liveActivities: { enabled: true },
        updatedAt: "2026-09-09T00:00:00.000Z",
      };
      const android: RelayClientDeviceRecord = {
        ...iphone,
        deviceId: "a",
        label: "Android",
        platform: "android",
        iosMajorVersion: null,
        androidApiLevel: 36,
      };
      const clientLayer = HttpApiBuilder.layer(
        HttpApi.make("RelayApi").add(RelayApi.groups.client),
      ).pipe(
        Layer.provide(
          layerClientApi({
            devices: makeNoopDevices({ listForUser: () => Effect.succeed([iphone, android]) }),
          }),
        ),
      );
      return Effect.gen(function* () {
        yield* withWebApp(clientLayer, (handler) =>
          Effect.gen(function* () {
            for (const [v, devices] of [
              ["v1", [iphone]],
              ["v2", [iphone, android]],
            ] as const) {
              const res = yield* Effect.promise(() =>
                handler(
                  new Request(`https://relay.example.test/${v}/client/devices`, {
                    headers: { authorization: "Bearer test-token" },
                  }),
                ),
              );
              expect([res.status, res.headers.get("cache-control")]).toEqual([200, "no-store"]);
              expect(yield* Effect.promise(() => res.json())).toEqual({ devices });
            }
          }),
        );
        const failLayer = (cause?: unknown) =>
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(
              layerClientApi({
                linker: {
                  link: () =>
                    Effect.fail(
                      new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
                        userId: "user-1",
                        environmentId: "env-1",
                        stage: "ensure-tunnel",
                        ...(cause
                          ? {
                              cause: new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                                operation: "list",
                                cause,
                              }),
                            }
                          : {}),
                      }),
                    ),
                },
              }),
            ),
          );
        for (const [cause, expected] of [
          [new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 24_100 }), "25"],
          [undefined, null],
        ] as const) {
          yield* withWebApp(failLayer(cause), (handler) =>
            Effect.gen(function* () {
              const res = yield* Effect.promise(() =>
                handler(
                  new Request("https://relay.example.test/v1/client/environment-links", {
                    method: "POST",
                    headers: {
                      authorization: "Bearer test-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      proof: "p",
                      notificationsEnabled: true,
                      liveActivitiesEnabled: true,
                      managedTunnelsEnabled: true,
                    }),
                  }),
                ),
              );
              expect([res.status, res.headers.get("retry-after")]).toEqual([503, expected]);
            }),
          );
        }
      });
    },
  );

  it.effect(
    "verifies Clerk session JWTs, falls back to OAuth tokens, and surfaces persistence errors as internal",
    () =>
      Effect.gen(function* () {
        const fixedNowMs = Date.parse("2026-07-28T00:00:00.000Z");
        using _now = vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
        const seen: string[] = [];
        using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          seen.push(url);
          if (url === "https://api.clerk.com/v1/jwks")
            return Response.json({ keys: [clerkPublicJwk] });
          if (url === "https://api.clerk.com/oauth_applications/access_tokens/verify") {
            return Response.json({
              id: "oat_1",
              object: "clerk_idp_oauth_access_token",
              client_id: "c",
              type: "oauth_token",
              subject: "user_oauth",
              scopes: [],
              revoked: false,
              expired: false,
              created_at: 0,
              updated_at: 0,
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        });
        const now = Math.floor(fixedNowMs / 1_000);
        expect(
          yield* verifyRelayClientBearerToken(
            relaySettings,
            signClerkJwt({
              sub: "user_session",
              aud: relaySettings.clerkJwtAudience,
              iat: now - 10,
              nbf: now - 10,
              exp: now + 60,
            }),
          ),
        ).toEqual({ sub: "user_session", mode: "clerk_session_bearer" });
        expect(yield* verifyRelayClientBearerToken(relaySettings, "oat_oauth-token")).toEqual({
          sub: "user_oauth",
          mode: "clerk_oauth_bearer",
        });
        expect(seen).toEqual([
          "https://api.clerk.com/v1/jwks",
          "https://api.clerk.com/oauth_applications/access_tokens/verify",
        ]);

        const err = yield* Effect.flatMap(RelayEnvironmentAuth, (auth) =>
          Effect.flip(
            auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
              credential: Redacted.make("c"),
              endpoint: {} as never,
              group: {} as never,
            }),
          ),
        ).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
          ),
          Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
          Effect.provideService(HttpRouter.RouteContext, { params: {}, route: {} as never }),
          Effect.provide(
            RelayHttpApi.layerEnvironmentAuth.pipe(
              Layer.provide(
                Layer.succeed(
                  EnvironmentCredentials.EnvironmentCredentials,
                  makeNoopCreds({
                    authenticate: () =>
                      Effect.fail(
                        new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError(
                          { stage: "lookup-credential", cause: "db down" },
                        ),
                      ),
                  }),
                ),
              ),
            ),
          ),
          Effect.scoped,
        );
        expect(Predicate.isTagged(err, "RelayInternalError") && err.reason).toBe(
          "persistence_failed",
        );
      }),
  );

  it.effect(
    "binds managed tunnel recovery proofs to owner, origin, and action and rejects mismatched keys",
    () =>
      Effect.gen(function* () {
        const kp = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const sign = (action: "recover" | "register") =>
          signRelayJwt({
            privateKey: kp.privateKey,
            typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
            payload: {
              iss: "che-env:environment-1",
              aud: "https://relay.example.test",
              sub: "environment-1",
              jti: `j-${action}`,
              iat: issuedAt,
              exp: issuedAt + 60,
              action,
              environmentId: "environment-1",
              cloudUserId: "user-1",
              ...(action === "register" ? { tunnelId: "existing-tunnel" } : {}),
              origin,
            },
          });
        const recoverProof = yield* sign("recover");
        const req = {
          action: "recover" as const,
          proof: recoverProof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: kp.publicKey,
          origin,
        };
        yield* verifyEnvironmentTunnelRecoveryProof(req);
        expect(
          yield* Effect.flip(verifyEnvironmentTunnelRecoveryProof({ ...req, userId: "user-2" })),
        ).toMatchObject({ _tag: "Unauthorized" });
        expect(
          yield* Effect.flip(
            verifyEnvironmentTunnelRecoveryProof({
              ...req,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
            }),
          ),
        ).toMatchObject({ _tag: "Unauthorized" });
        expect(
          yield* Effect.flip(
            verifyEnvironmentTunnelRecoveryProof({
              action: "register",
              proof: recoverProof,
              userId: "user-1",
              environmentId: "environment-1",
              environmentPublicKey: kp.publicKey,
              tunnelId: "existing-tunnel",
              origin,
            }),
          ),
        ).toMatchObject({ _tag: "Unauthorized" });
        expect(
          yield* Effect.flip(
            verifyEnvironmentTunnelRecoveryProof({
              action: "register",
              proof: yield* sign("register"),
              userId: "user-1",
              environmentId: "environment-1",
              environmentPublicKey: kp.publicKey,
              tunnelId: "existing-tunnel",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
            }),
          ),
        ).toMatchObject({ _tag: "Unauthorized" });

        let provisioned = false;
        let enabledFor: unknown = null;
        const runtime = {
          providerKind: "cloudflare_tunnel" as const,
          connectorToken: "rep-token",
          tunnelId: "rep-tunnel",
        };
        expect(
          yield* registerEnvironmentTunnelRecovery({
            userId: "user-1",
            environmentId: "environment-1",
            environmentPublicKey: "public-key",
            tunnelId: "existing-tunnel",
            origin,
          }).pipe(
            Effect.provide(
              layerUnlink({
                getForUser: () => Effect.succeed(linkedRecord),
                provision: () =>
                  Effect.sync(() => {
                    provisioned = true;
                    return { endpoint: linkedRecord.endpoint, runtime };
                  }),
                enableRecovery: (i) =>
                  Effect.sync(() => {
                    enabledFor = i;
                    return true;
                  }),
              }),
            ),
          ),
        ).toEqual({ status: "ready" });
        expect(provisioned).toBe(false);
        expect(enabledFor).toMatchObject({
          tunnelId: "existing-tunnel",
          environmentPublicKey: "public-key",
        });
        expect(
          yield* registerEnvironmentTunnelRecovery({
            userId: "user-1",
            environmentId: "environment-1",
            environmentPublicKey: "public-key",
            tunnelId: "gone",
            origin,
          }).pipe(
            Effect.provide(
              layerUnlink({
                getForUser: () => Effect.succeed(linkedRecord),
                reconcileOrigin: () => Effect.succeed("recovery_required"),
              }),
            ),
          ),
        ).toEqual({ status: "recovery_required" });
        expect(
          yield* Effect.flip(
            registerEnvironmentTunnelRecovery({
              userId: "user-1",
              environmentId: "environment-1",
              environmentPublicKey: "wrong",
              tunnelId: "existing-tunnel",
              origin,
            }).pipe(
              Effect.provide(layerUnlink({ getForUser: () => Effect.succeed(linkedRecord) })),
            ),
          ),
        ).toMatchObject({ _tag: "Unauthorized" });
        expect(
          yield* recoverEnvironmentTunnelRecord({
            userId: "user-1",
            environmentId: "environment-1",
            environmentPublicKey: "public-key",
            origin,
          }).pipe(
            Effect.provide(
              layerUnlink({
                getForUser: () => Effect.succeed(linkedRecord),
                provision: () => Effect.succeed({ endpoint: linkedRecord.endpoint, runtime }),
              }),
            ),
          ),
        ).toEqual({ endpoint: linkedRecord.endpoint, endpointRuntime: runtime });
        expect(
          yield* Effect.flip(
            recoverEnvironmentTunnelRecord({
              userId: "user-1",
              environmentId: "environment-1",
              environmentPublicKey: "wrong",
              origin,
            }).pipe(
              Effect.provide(layerUnlink({ getForUser: () => Effect.succeed(linkedRecord) })),
            ),
          ),
        ).toMatchObject({ _tag: "Unauthorized" });
      }).pipe(
        Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
        Effect.provide(NodeCryptoLayer.layerSignature),
      ),
  );

  it.effect(
    "clears held webhooks before unlink teardown, commits DB revocation first, and rate-limits host request creation",
    () =>
      Effect.gen(function* () {
        const cleared: string[] = [];
        const endpointKey = "0123456789abcdef";
        const target = {
          userId: "user-1",
          environmentId: "environment-1",
          hostname: "dev-0123456789abcdef.example.test",
          tunnelId: "t1",
          tunnelName: `checoderelay-managedendpoint-dev-${endpointKey}`,
          dnsRecordId: "d1",
          readyAt: "2026-07-28T00:00:00.000Z",
          tunnelReleasedAt: null,
          origin: null,
          updatedAt: "2026-07-28T00:00:00.000Z",
          generation: 1,
        };
        const unlink = (clearFails: boolean, teardownFails = false, log?: string[]) =>
          unlinkEnvironmentRecord({
            userId: "user-1",
            environmentId: "environment-1",
            managedEndpointNamespace: "dev",
          }).pipe(
            Effect.provide(
              layerUnlink({
                withTransaction: (e) =>
                  Effect.sync(() => void log?.push("tx")).pipe(Effect.andThen(e)),
                getForUser: () =>
                  Effect.sync(() => {
                    log?.push("lookup");
                    return linkedRecord;
                  }),
                revokeForUser: () =>
                  Effect.sync(() => {
                    log?.push("link");
                    return true;
                  }),
                revokeCredential: () =>
                  Effect.sync(() => {
                    log?.push("cred");
                    return true;
                  }),
                prepareDeprovision: () =>
                  Effect.sync(() => {
                    log?.push("prepare");
                    return target;
                  }),
                clearInbox: (i) =>
                  clearFails
                    ? Effect.fail(
                        new HookInbox.HookInboxError({
                          operation: "clear",
                          endpointKey: i.endpointKey,
                          cause: new Error("down"),
                        }),
                      )
                    : Effect.sync(() => void cleared.push(i.endpointKey)),
                deprovision: (i) =>
                  teardownFails
                    ? Effect.fail(
                        new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
                          userId: i.userId,
                          environmentId: i.environmentId,
                          stage: "delete-tunnel",
                          cause: new Error("down"),
                        }),
                      )
                    : Effect.sync(() => {
                        log?.push("deprovision");
                        return true;
                      }),
              }),
            ),
          );
        const order: string[] = [];
        expect(yield* unlink(false, false, order)).toBe(true);
        expect(order).toEqual(["prepare", "lookup", "tx", "link", "cred", "deprovision"]);
        expect(yield* unlink(true)).toBe(true);
        yield* unlink(false, true).pipe(Effect.flip);
        expect(cleared).toEqual([endpointKey, endpointKey]);

        let createCalls = 0;
        const hostLayer = HttpApiBuilder.layer(
          HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment),
        ).pipe(
          Layer.provide(
            RelayHttpApi.layerHostEnrollmentApi.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
                  Layer.succeed(
                    HostRequests.HostRequests,
                    makeNoopHostRequests({
                      create: () =>
                        Effect.sync(() => {
                          createCalls++;
                          throw new Error("blocked");
                        }),
                    }),
                  ),
                  Layer.succeed(HostRequests.HostRequestRateLimiter, {
                    allowCreate: (key) => {
                      expect(key).toBe("203.0.113.10");
                      return Effect.succeed(false);
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        yield* withWebApp(hostLayer, (handler) =>
          Effect.gen(function* () {
            const res = yield* Effect.promise(() =>
              handler(
                new Request("https://relay.example.test/v1/host-requests", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "cf-connecting-ip": "203.0.113.10",
                  },
                  body: JSON.stringify({ proof: "p" }),
                }),
              ),
            );
            expect([res.status, res.headers.get("retry-after"), createCalls]).toEqual([
              429,
              String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
              0,
            ]);
          }),
        );
      }),
  );
});

// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import type {
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkRequest,
} from "@cheche/contracts/relay";
import { RELAY_LINK_PROOF_TYP } from "@cheche/shared/relayJwt";
import { verifyDpopProof } from "@cheche/shared/dpop";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

const relayKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const environmentKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.cheche.checode.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "che-code-relay",
  cloudMintPrivateKey: Redacted.make(relayKeyPair.privateKey),
  cloudMintPublicKey: relayKeyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});
const isEnvironmentLinkProofInvalid = Schema.is(EnvironmentLinker.EnvironmentLinkProofInvalid);

function signTestJwt(payload: object, typ: string, privateKey: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ })).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${encodedPayload}`;
  return `${signingInput}.${NodeCrypto.sign(null, Buffer.from(signingInput), privateKey).toString("base64url")}`;
}

const makeRequest = (options?: {
  readonly jtiPrefix?: string;
  readonly managedTunnelsEnabled?: boolean;
  readonly endpoint?: RelayEnvironmentLinkProofPayload["endpoint"];
  readonly scopes?: RelayEnvironmentLinkProofPayload["scopes"];
}) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { minutes: 5 });
    const managedTunnelsEnabled = options?.managedTunnelsEnabled ?? true;
    const prefix = options?.jtiPrefix === undefined ? "" : `${options.jtiPrefix}-`;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const challenge = yield* relayTokens.issueLinkChallenge({
      userId: "user_123",
      request: {
        notificationsEnabled: true,
        liveActivitiesEnabled: true,
        managedTunnelsEnabled,
      },
      jti: `${prefix}challenge-jti`,
      issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
    });
    const payload = {
      iss: "che-env:env-link-test",
      aud: "https://relay.example.test",
      sub: "env-link-test",
      jti: `${prefix}link-proof-jti`,
      iat: Math.floor(now.epochMilliseconds / 1_000),
      exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
      challenge,
      environmentId: "env-link-test" as RelayEnvironmentLinkProofPayload["environmentId"],
      descriptor: {
        environmentId: "env-link-test" as RelayEnvironmentLinkProofPayload["environmentId"],
        label: "Link Test Environment",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      },
      environmentPublicKey: environmentKeyPair.publicKey.trim(),
      endpoint: options?.endpoint ?? {
        httpBaseUrl: "https://env.example.test/",
        wsBaseUrl: "wss://env.example.test/",
        providerKind: "manual",
      },
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      scopes: options?.scopes ?? ["agent_activity_notifications", "managed_tunnels"],
    } satisfies RelayEnvironmentLinkProofPayload;
    return {
      request: {
        proof: signTestJwt(payload, RELAY_LINK_PROOF_TYP, environmentKeyPair.privateKey),
        notificationsEnabled: true,
        liveActivitiesEnabled: true,
        managedTunnelsEnabled: false,
      } satisfies RelayEnvironmentLinkRequest,
      payload,
    };
  });

function layerTest(input?: {
  readonly upsert?: EnvironmentLinks.EnvironmentLinks["Service"]["upsert"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly consume?: DpopProofs.DpopProofReplay["Service"]["consume"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
}) {
  const consumed = new Set<string>();
  const storedLinks = new Map<string, EnvironmentLinks.RelayLinkedEnvironmentRecord>();
  const credentials = new Map<string, EnvironmentCredentials.EnvironmentCredentialPrincipal>();
  const consume: DpopProofs.DpopProofReplay["Service"]["consume"] =
    input?.consume ??
    ((entry) =>
      Effect.sync(() => {
        const key = `${entry.thumbprint}:${entry.jti}`;
        if (consumed.has(key)) return false;
        consumed.add(key);
        return true;
      }));
  return EnvironmentLinker.layer.pipe(
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provide(CloudMintSigner.layer))),
    Layer.provide(
      Layer.mergeAll(
        RelayConfiguration.layer(config),
        Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect }),
        Layer.succeed(
          DpopProofs.DpopProofReplay,
          DpopProofs.DpopProofReplay.of({
            verifyAndConsume: (entry) =>
              Effect.gen(function* () {
                const verified = verifyDpopProof({
                  proof: entry.proof,
                  method: entry.method,
                  url: entry.url,
                  nowEpochSeconds: Math.floor(entry.now.epochMilliseconds / 1_000),
                  ...(entry.expectedThumbprint
                    ? { expectedThumbprint: entry.expectedThumbprint }
                    : {}),
                  ...(entry.expectedAccessToken
                    ? { expectedAccessToken: entry.expectedAccessToken }
                    : {}),
                });
                if (!verified.ok) {
                  return yield* new DpopProofs.DpopProofRejected({ code: verified.code });
                }
                const ok = yield* consume({
                  thumbprint: verified.thumbprint,
                  jti: verified.jti,
                  iat: verified.iat,
                  expiresAt: DateTime.makeUnsafe((verified.iat + 301) * 1_000),
                });
                if (!ok) return yield* new DpopProofs.DpopProofRejected({ code: "replayed" });
                return verified.thumbprint;
              }),
            consume,
            pruneExpired: Effect.sync(() => void consumed.clear()),
          }),
        ),
        Layer.succeed(
          EnvironmentLinks.EnvironmentLinks,
          EnvironmentLinks.EnvironmentLinks.of({
            upsert:
              input?.upsert ??
              ((entry) =>
                Effect.sync(() => {
                  storedLinks.set(`${entry.userId}:${entry.proof.environmentId}`, {
                    environmentId: entry.proof.environmentId,
                    label: entry.proof.descriptor.label,
                    endpoint: entry.endpoint,
                    environmentPublicKey: entry.proof.environmentPublicKey,
                    linkedAt: "2026-01-01T00:00:00.000Z",
                  });
                })),
            listDeliveryUsersForEnvironment: () => Effect.succeed([]),
            listForUser: ({ userId }) =>
              Effect.succeed(
                [...storedLinks.entries()]
                  .filter(([key]) => key.startsWith(`${userId}:`))
                  .map(([, link]) => link),
              ),
            getForUser:
              input?.getForUser ??
              (({ userId, environmentId }) =>
                Effect.succeed(storedLinks.get(`${userId}:${environmentId}`) ?? null)),
            findActiveManagedForEnvironment: () => Effect.succeed([]),
            updateLiveActivityPreference: ({ userId, environmentId }) =>
              Effect.succeed(storedLinks.has(`${userId}:${environmentId}`)),
            setHoldWebhooksWhileOffline: () => Effect.void,
            revokeForUser: ({ userId, environmentId }) =>
              Effect.sync(() => storedLinks.delete(`${userId}:${environmentId}`)),
          }),
        ),
        Layer.succeed(
          EnvironmentCredentials.EnvironmentCredentials,
          EnvironmentCredentials.EnvironmentCredentials.of({
            create: ({ environmentId, environmentPublicKey }) =>
              Effect.sync(() => {
                const token =
                  credentials.size === 0
                    ? "t3env_credential_secret"
                    : `t3env_credential_secret_${credentials.size + 1}`;
                credentials.set(token, {
                  credentialId: token,
                  environmentId,
                  environmentPublicKey,
                });
                return token;
              }),
            authenticate: (token) =>
              Effect.sync(() => Option.fromNullishOr(credentials.get(token))),
            revokeForEnvironmentPublicKey: ({ environmentId, environmentPublicKey }) =>
              Effect.sync(() => {
                let removed = false;
                for (const [token, entry] of credentials) {
                  if (
                    entry.environmentId === environmentId &&
                    entry.environmentPublicKey === environmentPublicKey
                  ) {
                    credentials.delete(token);
                    removed = true;
                  }
                }
                return removed;
              }),
          }),
        ),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, {
          reconcileOrigin: () => Effect.succeed("ready"),
          prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
          deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
          release: () => Effect.succeed(true),
          provision: () =>
            Effect.succeed({
              endpoint: {
                httpBaseUrl: "https://managed.example.test/",
                wsBaseUrl: "wss://managed.example.test/ws",
                providerKind: "cloudflare_tunnel",
              },
              runtime: { providerKind: "cloudflare_tunnel", connectorToken: "connector-token" },
            }),
        }),
      ),
    ),
    Layer.provideMerge(EffectNodeCrypto.layerSignature),
  );
}

describe("EnvironmentLinker", () => {
  it.effect("uses verified JWT claims when linking an environment", () => {
    let persistedEnvironmentId: string | null = null;
    return Effect.gen(function* () {
      const { request, payload } = yield* makeRequest();
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const result = yield* linker.link({ userId: "user_123", request });
      expect(result.environmentId).toBe(payload.environmentId);
      expect(result.environmentCredential).toBe("t3env_credential_secret");
      expect(persistedEnvironmentId).toBe(payload.environmentId);
    }).pipe(
      Effect.provide(
        layerTest({
          upsert: (input) =>
            Effect.sync(() => {
              persistedEnvironmentId = input.proof.environmentId;
            }),
        }),
      ),
    );
  });

  it.effect("links a publish-only environment with a non-secure nominal endpoint", () => {
    let persistedEndpoint: string | null = null;
    let deprovisionedEnvironmentId: string | null = null;
    return Effect.gen(function* () {
      const { request } = yield* makeRequest({
        jtiPrefix: "publish-only",
        managedTunnelsEnabled: false,
        endpoint: {
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          providerKind: "manual",
        },
        scopes: ["agent_activity_notifications"],
      });
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const result = yield* linker.link({ userId: "user_123", request });
      expect(result.environmentCredential).toBe("t3env_credential_secret");
      expect(result.endpointRuntime).toBeNull();
      expect(persistedEndpoint).toBe("http://127.0.0.1:3773/");
      expect(deprovisionedEnvironmentId).toBe("env-link-test");
    }).pipe(
      Effect.provide(
        layerTest({
          upsert: (input) =>
            Effect.sync(() => {
              persistedEndpoint = input.endpoint.httpBaseUrl;
            }),
          deprovision: (input) =>
            Effect.sync(() => {
              deprovisionedEnvironmentId = input.environmentId;
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("rejects a tampered compact proof before persistence", () => {
    let persisted = false;
    return Effect.gen(function* () {
      const { request } = yield* makeRequest();
      const segments = request.proof.split(".");
      const signature = segments[2]!;
      segments[2] = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
      const tampered = { ...request, proof: segments.join(".") };
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const result = yield* Effect.result(linker.link({ userId: "user_123", request: tampered }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(isEnvironmentLinkProofInvalid(result.failure)).toBe(true);
        if (isEnvironmentLinkProofInvalid(result.failure)) {
          expect(result.failure).toMatchObject({
            userId: "user_123",
            environmentId: "env-link-test",
            reason: "invalid_signature_or_scope",
            stage: "verify_proof",
            cause: { _tag: "RelayJwtError" },
          });
        }
      }
      expect(persisted).toBe(false);
    }).pipe(
      Effect.provide(
        layerTest({
          upsert: () =>
            Effect.sync(() => {
              persisted = true;
            }),
        }),
      ),
    );
  });

  it.effect("refuses to move an active link to a different environment key", () => {
    const touched: Array<string> = [];
    const activeLink = (environmentPublicKey: string) => ({
      environmentId: "env-link-test" as RelayEnvironmentLinkProofPayload["environmentId"],
      label: "Link Test Environment",
      endpoint: {
        httpBaseUrl: "https://managed.example.test/",
        wsBaseUrl: "wss://managed.example.test/ws",
        providerKind: "cloudflare_tunnel" as const,
      },
      environmentPublicKey,
      linkedAt: "2026-01-01T00:00:00.000Z",
    });
    let linkedKey = "another-environment-key";
    return Effect.gen(function* () {
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const refused = yield* linker
        .link({
          userId: "user_123",
          request: (yield* makeRequest({ jtiPrefix: "refused" })).request,
        })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({
        _tag: "EnvironmentLinkProofInvalid",
        reason: "environment_key_mismatch",
      });
      expect(touched).toEqual([]);

      linkedKey = environmentKeyPair.publicKey.trim();
      yield* linker.link({
        userId: "user_123",
        request: (yield* makeRequest({ jtiPrefix: "accepted" })).request,
      });
      expect(touched).toEqual(["deprovision", "upsert"]);
    }).pipe(
      Effect.provide(
        layerTest({
          getForUser: () => Effect.succeed(activeLink(linkedKey)),
          upsert: () => Effect.sync(() => void touched.push("upsert")),
          deprovision: () => Effect.sync(() => touched.push("deprovision") > 0),
        }),
      ),
    );
  });

  it.effect("finishes a failed unlink teardown before a new managed-tunnel link", () => {
    const touched: Array<string> = [];
    let tornDown = false;
    return Effect.gen(function* () {
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const link = (jtiPrefix: string) =>
        Effect.gen(function* () {
          const { request } = yield* makeRequest({ jtiPrefix });
          return yield* linker.link({
            userId: "user_123",
            request: { ...request, managedTunnelsEnabled: true },
          });
        });
      expect((yield* link("before-teardown").pipe(Effect.flip))._tag).toBe(
        "ManagedEndpointDeprovisioningFailed",
      );
      expect(touched).toEqual(["force-deprovision"]);

      tornDown = true;
      yield* link("after-teardown");
      expect(touched).toEqual(["force-deprovision", "force-deprovision", "upsert"]);
    }).pipe(
      Effect.provide(
        layerTest({
          prepareDeprovision: () =>
            Effect.succeed({
              userId: "user_123",
              environmentId: "env-link-test",
              hostname: "managed.example.test",
              tunnelId: "left-behind-tunnel",
              tunnelName: "left-behind",
              dnsRecordId: null,
              readyAt: null,
              origin: null,
              updatedAt: "2026-01-01T00:00:00.000Z",
              generation: 1,
              tunnelReleasedAt: null,
            }),
          deprovision: (input) =>
            Effect.sync(
              () =>
                touched.push(input.forceDisconnect ? "force-deprovision" : "deprovision") > 0 &&
                tornDown,
            ),
          upsert: () => Effect.sync(() => void touched.push("upsert")),
        }),
      ),
    );
  });

  it.effect("rejects replayed JWT ids", () =>
    Effect.gen(function* () {
      const { request } = yield* makeRequest();
      const linker = yield* EnvironmentLinker.EnvironmentLinker;
      const result = yield* Effect.result(linker.link({ userId: "user_123", request }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(isEnvironmentLinkProofInvalid(result.failure)).toBe(true);
        if (isEnvironmentLinkProofInvalid(result.failure)) {
          expect(result.failure).toMatchObject({
            userId: "user_123",
            environmentId: "env-link-test",
            reason: "replayed_nonce",
            stage: "consume_proof_nonce",
          });
        }
      }
    }).pipe(Effect.provide(layerTest({ consume: () => Effect.succeed(false) }))),
  );
});

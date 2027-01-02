// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@cheche/contracts";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@cheche/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientError, HttpClientResponse, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const makeCloudLinkHarnessDeps = <ES, RS, EP, RP>(options: {
  readonly layerSecrets: Layer.Layer<ServerSecretStore.ServerSecretStore, ES, RS>;
  readonly policy: Layer.Layer<ManagedPolicy.ManagedPolicy, EP, RP>;
  readonly applyConfig: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["applyConfig"];
  readonly onHttpRequest?: (
    url: string,
    secrets: ServerSecretStore.ServerSecretStore["Service"],
  ) => Effect.Effect<Response>;
  readonly connectCredentialRequests?: Array<
    Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
  >;
}) => {
  const layerIdentity = Layer.succeed(
    ServerEnvironment.ServerEnvironmentIdentity,
    ServerEnvironment.ServerEnvironmentIdentity.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
    }),
  );
  const layerEnv = Layer.mergeAll(
    layerIdentity,
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("environment-1"),
          label: "test-host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
    ),
  );
  const layerAuthBase = EnvironmentAuth.layer.pipe(
    Layer.provide(options.policy),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(options.layerSecrets),
    Layer.provideMerge(layerEnv),
  );
  const layerAuth = options.connectCredentialRequests
    ? Layer.effect(
        EnvironmentAuth.EnvironmentAuth,
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          return {
            ...auth,
            issueConnectCredential: (input) =>
              Effect.sync(() => {
                options.connectCredentialRequests!.push(input);
                return {
                  credential: "pairing-credential",
                  expiresAt: DateTime.makeUnsafe(120_000),
                };
              }),
          };
        }),
      ).pipe(Layer.provide(layerAuthBase))
    : layerAuthBase;
  return Layer.mergeAll(
    ServerSettings.ServerSettingsService.layerTest(),
    options.layerSecrets,
    options.policy,
    layerEnv,
    layerAuth,
    Layer.succeed(
      AgentAwarenessRelay.AgentAwarenessRelay,
      AgentAwarenessRelay.AgentAwarenessRelay.of({
        publishThread: () => Effect.void,
        drain: Effect.void,
        requestCatchUp: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ManagedEndpointRuntime.CloudManagedEndpointRuntime,
      ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
        withLinkStateLock: (effect) => effect,
        applyConfig: options.applyConfig,
        inspectConnector: Effect.succeed(null),
        readinessChanged: Stream.empty,
        recoveryRequests: Stream.empty,
        requestRecovery: () => Effect.void,
        restartConnector: () => Effect.succeed(false),
        tunnelConnected: Stream.empty,
      }),
    ),
    Layer.succeed(
      ConnectReachability.ConnectReachability,
      ConnectReachability.ConnectReachability.of({
        check: Effect.succeed({
          status: "unreachable",
          checkedAt: "1970-01-01T00:00:00.000Z",
          cause: "not_linked",
          reason: "Not linked in test harness.",
          hint: null,
          fix: "Link the environment.",
        }),
        latest: Effect.succeedNone,
      }),
    ),
    Layer.succeed(
      CliTokenManager.CloudCliTokenManager,
      (() => {
        let token: CliTokenManager.PersistedToken | null = null;
        return CliTokenManager.CloudCliTokenManager.of({
          get: Effect.fail(
            new CliTokenManager.CloudCliCredentialRefreshError({
              cause: new Error("Not signed in in test harness."),
              status: 401,
            }),
          ),
          getExisting: Effect.sync(() => Option.fromNullishOr(token)),
          hasCredential: Effect.sync(() => token !== null),
          store: (next) =>
            Effect.sync(() => {
              token = next;
            }),
          clear: Effect.sync(() => {
            token = null;
          }),
        });
      })(),
    ),
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
      }),
    ),
    Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        return HttpClient.make((request) =>
          options.onHttpRequest
            ? options
                .onHttpRequest(request.url, secrets)
                .pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)))
            : Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    description: "Unexpected relay call in CloudLink test.",
                  }),
                }),
              ),
        );
      }),
    ).pipe(Layer.provide(options.layerSecrets)),
  );
};

const withService = <A, E>(
  options: {
    readonly failWriteOf?: string;
    readonly relayFails?: boolean;
    readonly onHttpRequest?: (
      url: string,
      secrets: ServerSecretStore.ServerSecretStore["Service"],
    ) => Effect.Effect<Response>;
  },
  body: (input: {
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly unlink: CloudLink.CloudLink["Service"]["unlink"];
    readonly applyRelayConfig: CloudLink.CloudLink["Service"]["applyRelayConfig"];
    readonly linkFromHostRequest: CloudLink.CloudLink["Service"]["linkFromHostRequest"];
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly relayCalls: Array<boolean>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const relayCalls: Array<boolean> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const fetch: typeof globalThis.fetch = Object.assign(
      (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { holdWebhooksWhileOffline: boolean };
        relayCalls.push(payload.holdWebhooksWhileOffline);
        return options.relayFails
          ? Promise.resolve(new Response("unavailable", { status: 503 }))
          : Promise.resolve(Response.json(payload));
      },
      { preconnect: () => {} },
    );
    const layerBase = ServerConfig.layerTest(process.cwd(), { prefix: "che-cloud-link-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    );
    const layerSecrets = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.gen(function* () {
        const real = yield* ServerSecretStore.ServerSecretStore;
        for (const [name, value] of [
          [RELAY_URL_SECRET, "https://relay.test"],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential"],
          [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "false"],
          [PUBLISH_AGENT_ACTIVITY_SECRET, "false"],
          [CLOUD_MINT_PUBLIC_KEY, cloudMintKeys.publicKey],
          [CLOUD_LINKED_USER_ID, "cloud-user-1"],
        ] as const) {
          yield* real.set(name, encode(value));
        }
        return {
          ...real,
          set: (name, value) =>
            name === options.failWriteOf
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("read-only"),
                  }),
                )
              : real.set(name, value),
        };
      }),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerDependencies = makeCloudLinkHarnessDeps({
      layerSecrets,
      policy: ManagedPolicy.layerTest(),
      applyConfig: () => Effect.succeed({ status: "disabled" as const }),
      connectCredentialRequests,
      ...(options.onHttpRequest === undefined ? {} : { onHttpRequest: options.onHttpRequest }),
    });
    const layerAll = CloudLink.layer.pipe(
      Layer.provideMerge(layerSecrets),
      Layer.provide(EnvironmentKeys.layer.pipe(Layer.provide(layerSecrets))),
      Layer.provideMerge(layerDependencies),
      Layer.provideMerge(layerBase),
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      return yield* body({
        preferences: { update: link.updatePreferences },
        mintCredential: link.mintCredential,
        unlink: link.unlink,
        applyRelayConfig: link.applyRelayConfig,
        linkFromHostRequest: link.linkFromHostRequest,
        secrets,
        relayCalls,
        connectCredentialRequests,
      });
    }).pipe(Effect.provide(layerAll), Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.scoped);

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, secrets, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(
        new TextDecoder().decode(
          Option.getOrThrow(yield* secrets.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        ),
        "true",
      );
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, secrets }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(
        new TextDecoder().decode(
          Option.getOrThrow(yield* secrets.get(PUBLISH_AGENT_ACTIVITY_SECRET)),
        ),
        "false",
      );
      assert.equal(
        new TextDecoder().decode(
          Option.getOrThrow(yield* secrets.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        ),
        "false",
      );
    }),
  ),
);

it.effect("mints a Cheche Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, secrets }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const before = new Set(yield* fs.readDirectory(secrets.directory!));
      const proof = yield* signRelayJwt({
        privateKey: cloudMintKeys.privateKey,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: "https://relay.test",
          aud: "che-env:environment-1",
          sub: "cloud-user-1",
          // Longer than a file name can be, and not one: the marker is named by a digest.
          jti: "../mint-jti-1".padEnd(300, "x"),
          iat: 0,
          exp: 60,
          environmentId: "environment-1",
          clientProofKeyThumbprint: "client-jkt",
          cnf: { jkt: "client-jkt" },
          nonce: "mint-nonce-1",
          scope: ["environment:connect"],
        },
      }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));
      yield* mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        { proofKeyThumbprint: "client-jkt", requireApproval: false },
      ]);
      const markers = (yield* fs.readDirectory(secrets.directory!))
        .filter((name) => !before.has(name))
        .toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}\.bin$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}\.bin$/);
    }),
  ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const appliedConfigs: Array<unknown> = [];
    const layerBase = ServerConfig.layerTest(process.cwd(), { prefix: "che-cloud-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    );
    const layerSecrets = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.gen(function* () {
        const real = yield* ServerSecretStore.ServerSecretStore;
        yield* real.set(CLOUD_LINKED_USER_ID, encode("user-1"));
        yield* real.set(RELAY_URL_SECRET, encode("https://relay.test"));
        return real;
      }),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerDependencies = makeCloudLinkHarnessDeps({
      layerSecrets,
      policy: ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
      applyConfig: (config) =>
        Effect.sync(() => {
          appliedConfigs.push(config);
          return { status: "disabled" as const };
        }),
    });
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
      assert.deepEqual(appliedConfigs, [null]);

      const applyError = yield* link.applyRelayConfig({} as never).pipe(Effect.flip);
      const mintError = yield* link.mintCredential({} as never).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow Cheche Connect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          Layer.provide(EnvironmentKeys.layer.pipe(Layer.provide(layerSecrets))),
          Layer.provideMerge(layerSecrets),
          Layer.provideMerge(layerDependencies),
          Layer.provideMerge(layerBase),
        ),
      ),
    );
  }),
);

it.effect("clears and cancels pending host enrollment on unlink and skips stale host links", () => {
  const seenUrls: Array<string> = [];
  return withService(
    {
      onHttpRequest: (url, secrets) =>
        Effect.gen(function* () {
          seenUrls.push(url);
          if (url.endsWith("/link")) {
            // Simulate CLI `che connect unlink` removing the request while `/link` is in flight.
            yield* secrets.remove(CLOUD_HOST_REQUEST_SECRET).pipe(Effect.orDie);
            return Response.json({
              ok: true,
              environmentId: "environment-1",
              cloudUserId: "cloud-user-2",
              endpoint: {
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
                providerKind: "manual",
              },
              endpointRuntime: null,
              relayIssuer: "https://relay.test",
              environmentCredential: "t3env_new_credential",
              cloudMintPublicKey: cloudMintKeys.publicKey,
            });
          }
          return Response.json({
            requestId: "hr_pending_1",
            status: "cancelled",
            expiresAt: "2026-12-12T00:00:00.000Z",
            challenge: null,
          });
        }),
    },
    ({ unlink, linkFromHostRequest, secrets }) =>
      Effect.gen(function* () {
        const makeRecord = (requestId: string) =>
          encode(
            JSON.stringify({
              requestId,
              relayUrl: "https://relay.test",
              hostKeyThumbprint: "thumbprint",
              maskedAddress: "t***@example.com",
              status: "approved",
              expiresAt: "2026-12-12T00:00:00.000Z",
              lastError: null,
            }),
          );
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_1"));
        yield* unlink();
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_HOST_REQUEST_SECRET)));
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // An in-flight host enrollment step that lost the race to unlink must not contact the relay.
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_1",
            challenge: "stale-challenge",
          }),
        );
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // If unlink removes the request while `/link` is in flight, local credentials must not be installed.
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_2"));
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_2",
            challenge: "in-flight-challenge",
          }),
        );
        assert.deepEqual(seenUrls, [
          "https://relay.test/v1/host-requests/hr_pending_1/cancel",
          "https://relay.test/v1/host-requests/hr_pending_2/link",
        ]);
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
        assert.isTrue(Option.isNone(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      }),
  );
});

it.effect("keeps a new link retryable when the tunnel config cannot be saved", () =>
  withService({ failWriteOf: CLOUD_ENDPOINT_RUNTIME_CONFIG }, ({ applyRelayConfig, secrets }) =>
    Effect.gen(function* () {
      for (const name of [
        RELAY_URL_SECRET,
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
        PUBLISH_AGENT_ACTIVITY_SECRET,
        CLOUD_MINT_PUBLIC_KEY,
        CLOUD_LINKED_USER_ID,
      ]) {
        yield* secrets.remove(name);
      }
      const error = yield* applyRelayConfig({
        relayUrl: "https://relay.test",
        cloudUserId: "cloud-user-2",
        environmentCredential: "t3env_new_credential",
        cloudMintPublicKey: cloudMintKeys.publicKey,
        endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "test-token" },
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "CloudLinkInternalError");
      assert.isTrue(Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
    }),
  ),
);

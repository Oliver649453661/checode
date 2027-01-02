// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - Local mock OAuth server validates the browser callback boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@cheche/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import { subscribeChatGptHandoff } from "./CodexChatGptHandoff.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

const assertSameCallback = (actual: string | null, expected: string | null) => {
  const left = new URL(actual!);
  const right = new URL(expected!);
  assert.strictEqual(left.protocol, right.protocol);
  assert.strictEqual(left.hostname, right.hostname);
  assert.strictEqual(left.pathname, right.pathname);
};

const environmentIds = new WeakMap<ServerSecretStore.ServerSecretStore["Service"], EnvironmentId>();
const instanceId = ProviderInstanceId.make("managed-codex-test");

const makeSecretStore = Effect.gen(function* () {
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "che-chatgpt-auth-" });
  const ctx = yield* Layer.build(
    ServerSecretStore.layer.pipe(
      Layer.provideMerge(configLayer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    ),
  );
  return Context.get(ctx, ServerSecretStore.ServerSecretStore);
});

const makeHarnessFor = Effect.fnUntraced(function* (
  targetInstanceId: ProviderInstanceId,
  existingSecrets?: ServerSecretStore.ServerSecretStore["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secrets = existingSecrets ?? (yield* makeSecretStore);
  const environmentId = environmentIds.get(secrets) ?? EnvironmentId.make(NodeCrypto.randomUUID());
  environmentIds.set(secrets, environmentId);
  const environment = ServerEnvironment.ServerEnvironmentIdentity.of({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const signingKeyFor = (kid: string) => {
    const pair = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    return {
      kid,
      privateKey: pair.privateKey,
      publicJwk: { ...pair.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
    };
  };
  let signingKey = signingKeyFor("test");
  let jwksRequests = 0;
  const untrustedKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signIdToken = (claims: Record<string, unknown>, privateKey: NodeCrypto.KeyObject) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signingInput = `${encode({ alg: "RS256", kid: signingKey.kid })}.${encode(claims)}`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), privateKey);
    return `${signingInput}.${signature.toString("base64url")}`;
  };

  let authorize: URL | undefined;
  let refreshes = 0;
  let revoked = false;
  let refreshError: string | undefined;
  let codeError: string | undefined;
  const revocations: URLSearchParams[] = [];
  let transient = false;
  let identityFailure: "nonce" | "issuer" | "audience" | "signature" | undefined;
  let mismatchedState = false;
  let callbackClientId: string | undefined;
  let subject = "user-test";
  let email = "hidden@example.test";
  let grantScope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  let origin = "";
  const exchanges: URLSearchParams[] = [];
  const authorizationRequests: URL[] = [];
  const callbackResponses: { body: string; headers: Headers }[] = [];
  let returnUrl = "http://localhost:7001/welcome";

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const httpServer = NodeHttp.createServer(async (request, response) => {
            response.setHeader("content-type", "application/json");
            if (request.url === "/discovery") {
              response.end(
                JSON.stringify({
                  issuer: origin,
                  authorization_endpoint: `${origin}/authorize`,
                  token_endpoint: `${origin}/token`,
                  jwks_uri: `${origin}/jwks`,
                  revocation_endpoint: `${origin}/revoke`,
                }),
              );
              return;
            }
            if (request.url === "/jwks") {
              jwksRequests += 1;
              response.end(JSON.stringify({ keys: [signingKey.publicJwk] }));
              return;
            }
            if (request.url === "/revoke") {
              let text = "";
              for await (const chunk of request) text += chunk.toString();
              revocations.push(new URLSearchParams(text));
              response.statusCode = 200;
              response.end();
              return;
            }
            if (request.url === "/token") {
              let text = "";
              for await (const chunk of request) text += chunk.toString();
              assert.strictEqual(
                request.headers["content-type"],
                "application/x-www-form-urlencoded",
              );
              assert.isUndefined(request.headers.authorization);
              const body = new URLSearchParams(text);
              assert.isFalse(body.has("client_secret"));
              assert.strictEqual(body.get("resource"), `${origin}/v1`);
              exchanges.push(body);
              if (body.get("grant_type") === "refresh_token") {
                refreshes++;
                if (transient) {
                  response.statusCode = 503;
                  response.end(JSON.stringify({ error: "temporarily_unavailable" }));
                  return;
                }
                if (revoked || refreshError) {
                  response.statusCode = 400;
                  response.end(JSON.stringify({ error: refreshError ?? "invalid_grant" }));
                  return;
                }
                response.end(
                  JSON.stringify({
                    access_token: `access-${refreshes}`,
                    refresh_token: `refresh-${refreshes}`,
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: grantScope,
                  }),
                );
                return;
              }
              if (codeError) {
                response.statusCode = 400;
                response.end(JSON.stringify({ error: codeError }));
                return;
              }
              if (!authorize) {
                response.statusCode = 400;
                response.end("{}");
                return;
              }
              assertSameCallback(
                body.get("redirect_uri"),
                authorize.searchParams.get("redirect_uri"),
              );
              assert.strictEqual(
                NodeCrypto.createHash("sha256")
                  .update(body.get("code_verifier")!)
                  .digest("base64url"),
                authorize.searchParams.get("code_challenge"),
              );
              const token = signIdToken(
                {
                  nonce:
                    identityFailure === "nonce" ? "incorrect" : authorize.searchParams.get("nonce"),
                  email,
                  iss: identityFailure === "issuer" ? "https://untrusted-issuer.test" : origin,
                  aud:
                    identityFailure === "audience"
                      ? "oaiapp_untrusted_audience"
                      : body.get("client_id")!,
                  sub: subject,
                  exp: 4_102_444_800,
                },
                identityFailure === "signature" ? untrustedKeys.privateKey : signingKey.privateKey,
              );
              response.end(
                JSON.stringify({
                  access_token: "initial-access",
                  refresh_token: "initial-refresh",
                  id_token: token,
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: grantScope,
                }),
              );
              return;
            }
            response.statusCode = 404;
            response.end("{}");
          });
          httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
        }),
    ),
    (httpServer) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            httpServer.closeAllConnections();
            httpServer.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock address");
  origin = `http://127.0.0.1:${address.port}`;

  const authLayer = Layer.mergeAll(
    Layer.succeed(ServerSecretStore.ServerSecretStore, secrets),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, environment),
  );
  const auth = yield* makeCodexChatGptAuth({
    instanceId: targetInstanceId,
    discoveryUrl: `${origin}/discovery`,
    resource: `${origin}/v1`,
  }).pipe(Effect.provide(authLayer));

  const phase = (target: string) =>
    auth.controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === target),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const prepareCallback = (waiting: { authorizationUrl: string | null }) => {
    authorize = new URL(waiting.authorizationUrl!);
    authorizationRequests.push(authorize);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({
      code: "authorization-code",
      state: mismatchedState ? "unmatched-state" : authorize.searchParams.get("state")!,
      ...(callbackClientId
        ? { client_id: callbackClientId }
        : authorize.searchParams.get("client_id") === "dynamic_agent_client"
          ? { client_id: "oaiapp_test" }
          : {}),
    }).toString();
    return callback;
  };
  const startRemote = (methodId?: string) =>
    Effect.gen(function* () {
      yield* auth.controller.start("owner", Effect.void, methodId, returnUrl, "client");
      const waiting = yield* phase("waiting");
      return { waiting, callbackUrl: prepareCallback(waiting).toString() };
    });
  const signInWithMethod = (methodId?: string) =>
    Effect.gen(function* () {
      yield* auth.controller.start("owner", Effect.void, methodId, returnUrl);
      const waiting = yield* phase("waiting");
      assert.strictEqual(waiting.interaction?.type, "browser");
      const callback = prepareCallback(waiting);
      yield* Effect.promise(async () => {
        const response = await fetch(callback);
        callbackResponses.push({ body: await response.text(), headers: response.headers });
      });
    });
  const seedExpired = Effect.gen(function* () {
    const record = Option.getOrThrow(yield* auth.read);
    const store = yield* ProviderCredentialStore.make("codex-chatgpt", targetInstanceId).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    yield* store.set(new TextEncoder().encode(JSON.stringify({ ...record, expiresAt: 0 })));
  });
  const storedRecords = () =>
    Effect.gen(function* () {
      const dir = secrets.directory!;
      const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as string[]));
      const records: Array<any> = [];
      for (const entry of entries.toSorted()) {
        if (entry.endsWith(".tmp")) continue;
        const parsed = JSON.parse(yield* fs.readFileString(path.join(dir, entry)));
        records.push(...(parsed.sessions ?? [parsed]));
      }
      return records;
    });
  const rewriteRegistrationFiles = (
    transform: (parsed: Record<string, unknown>) => Record<string, unknown> | undefined,
  ) =>
    Effect.gen(function* () {
      const dir = secrets.directory!;
      const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as string[]));
      for (const entry of entries) {
        if (entry.endsWith(".tmp")) continue;
        const full = path.join(dir, entry);
        const parsed = JSON.parse(yield* fs.readFileString(full));
        const next = transform(parsed);
        if (next !== undefined) {
          yield* fs.writeFileString(full, JSON.stringify(next));
        }
      }
    });

  return {
    auth,
    secrets,
    environmentId,
    jwksRequests: () => jwksRequests,
    rotateSigningKey: () => {
      signingKey = signingKeyFor("rotated");
    },
    handoff: (profile: Parameters<typeof subscribeChatGptHandoff>[0]["profile"]) =>
      subscribeChatGptHandoff(
        {
          instanceId: targetInstanceId,
          environmentId,
          attemptId: "test-handoff",
          returnUrl,
          profile,
        },
        "owner",
        { discoveryUrl: `${origin}/discovery`, resource: `${origin}/v1` },
      ),
    finishCallback: (state: { authorizationUrl: string | null }) =>
      Effect.promise(() => fetch(prepareCallback(state))),
    destination: Effect.gen(function* () {
      const destSecrets = yield* makeSecretStore;
      const destAuth = yield* makeCodexChatGptAuth({
        instanceId: targetInstanceId,
        discoveryUrl: `${origin}/discovery`,
        resource: `${origin}/v1`,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ServerSecretStore.ServerSecretStore, destSecrets),
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, environment),
          ),
        ),
      );
      return { auth: destAuth, secrets: destSecrets };
    }),
    bindProfile: (expectedProfileKey: string) =>
      makeCodexChatGptAuth({
        instanceId: targetInstanceId,
        expectedProfileKey,
        discoveryUrl: `${origin}/discovery`,
        resource: `${origin}/v1`,
      }).pipe(Effect.provide(authLayer)),
    recreateAuth: makeCodexChatGptAuth({
      instanceId: targetInstanceId,
      discoveryUrl: `${origin}/discovery`,
      resource: `${origin}/v1`,
    }).pipe(Effect.provide(authLayer)),
    startRemote,
    signIn: signInWithMethod(),
    changeAccount: signInWithMethod("chatgpt-change-account"),
    reconnectProfile: (clientId: string) => signInWithMethod(`chatgpt-profile:${clientId}`),
    phase,
    seedExpired,
    exchanges,
    authorizationRequests,
    callbackResponses,
    setReturnUrl: (value: string) => {
      returnUrl = value;
    },
    origin,
    storedRecords,
    rewriteRegistrationFiles,
    revocations,
    setRefreshError: (value: string | undefined) => {
      refreshError = value;
    },
    setCodeError: (value: string | undefined) => {
      codeError = value;
    },
    refreshes: () => refreshes,
    setRevoked: () => {
      revoked = true;
    },
    setTransient: (value: boolean) => {
      transient = value;
    },
    setIdentityFailure: (value: "nonce" | "issuer" | "audience" | "signature") => {
      identityFailure = value;
    },
    mismatchCallbackState: (value = true) => {
      mismatchedState = value;
    },
    setCallbackClientId: (value: string) => {
      callbackClientId = value;
    },
    setIdentity: (newSubject: string, newEmail: string) => {
      subject = newSubject;
      email = newEmail;
    },
    declineSharing: () => {
      grantScope = "openid profile email";
    },
  };
});

const makeHarness = makeHarnessFor(instanceId);
const provision = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer, NodePlatformCrypto.layer),
    ),
  );

it.effect(
  "changing account registers a new user-owned client and then reuses that registration",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        h.setCallbackClientId("oaiapp_other_account");
        h.setIdentity("other-user", "other@example.test");
        yield* h.changeAccount;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[1]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        const saved = Option.getOrThrow(yield* h.auth.read);
        assert.strictEqual(saved.clientId, "oaiapp_other_account");
        assert.strictEqual(saved.subject, "other-user");
        const redirectUri = h.authorizationRequests[1]!.searchParams.get("redirect_uri");
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("client_id"),
          "oaiapp_other_account",
        );
        assertSameCallback(
          h.authorizationRequests[2]!.searchParams.get("redirect_uri"),
          redirectUri,
        );
      }),
    ),
);

it.effect.each(["identity", "sharing"] as const)(
  "failed account change preserves the original credentials and registration: %s",
  (failure) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const before = yield* h.storedRecords();
        h.setCallbackClientId("oaiapp_other_account");
        if (failure === "identity") h.setIdentityFailure("nonce");
        else h.declineSharing();
        yield* h.changeAccount;
        yield* h.phase("failed");
        if (failure === "sharing") {
          assert.deepEqual(
            Option.getOrThrow(yield* h.auth.read),
            before.find((record) => record.accessToken),
          );
          assert.lengthOf((yield* h.storedRecords()).find((record) => record.profiles).profiles, 2);
        } else {
          assert.deepEqual(yield* h.storedRecords(), before);
        }
      }),
    ),
);

it.effect(
  "separate Codex accounts register independently and disconnect only their own tokens",
  () =>
    provision(
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSecretStore;
        const personal = yield* makeHarnessFor(
          ProviderInstanceId.make("codex_personal"),
          sharedSecrets,
        );
        const work = yield* makeHarnessFor(ProviderInstanceId.make("codex_work"), sharedSecrets);
        yield* personal.signIn;
        yield* personal.phase("succeeded");
        const personalCredentials = Option.getOrThrow(yield* personal.auth.read);
        assert.isTrue(Option.isNone(yield* work.auth.read));
        yield* work.signIn;
        yield* work.phase("succeeded");
        assert.strictEqual(
          work.authorizationRequests[0]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        assert.notStrictEqual(
          personal.auth.controller.credentialBinding?.key,
          work.auth.controller.credentialBinding?.key,
        );
        yield* work.auth.controller.logout(Effect.void);
        assert.isTrue(Option.isNone(yield* work.auth.read));
        assert.deepEqual(Option.getOrThrow(yield* personal.auth.read), personalCredentials);
      }),
    ),
);

it.effect(
  "emits PKCE authorization params, reuses registration, clears id_token_hint on logout, and rotates JWKS",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const first = h.authorizationRequests[0]!;
        assert.strictEqual(first.searchParams.get("client_id"), "dynamic_agent_client");
        assert.strictEqual(first.searchParams.get("code_challenge_method"), "S256");
        assert.strictEqual(
          first.searchParams.get("ext_agent_host_id"),
          `urn:uuid:${h.environmentId}`,
        );
        for (const key of ["state", "nonce", "code_challenge"]) {
          assert.match(first.searchParams.get(key)!, /^[A-Za-z0-9_-]{43}$/u);
        }
        assert.notStrictEqual(first.searchParams.get("state"), first.searchParams.get("nonce"));

        const originalIdToken = Option.getOrThrow(yield* h.auth.read).idToken;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const second = h.authorizationRequests[1]!;
        assert.strictEqual(second.searchParams.get("client_id"), "oaiapp_test");
        assert.strictEqual(second.searchParams.get("login_hint"), "hidden@example.test");
        assert.strictEqual(second.searchParams.get("id_token_hint"), originalIdToken);
        for (const key of ["state", "nonce", "code_challenge"]) {
          assert.notStrictEqual(first.searchParams.get(key), second.searchParams.get(key));
        }

        assert.strictEqual(h.jwksRequests(), 1);
        h.rotateSigningKey();
        yield* h.auth.controller.logout(Effect.void);
        yield* h.signIn;
        yield* h.phase("succeeded");
        const reconnect = h.authorizationRequests[2]!;
        assert.strictEqual(reconnect.searchParams.get("client_id"), "oaiapp_test");
        assert.isFalse(reconnect.searchParams.has("id_token_hint"));
        assert.strictEqual(h.jwksRequests(), 2);
      }),
    ),
);

it.effect(
  "sets security headers and strips secrets on callback redirect, and blocks open redirects on failure",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.setReturnUrl(
          "http://localhost:7001/settings/providers?instanceId=codex_work&code=secret-code",
        );
        yield* h.signIn;
        const ok = h.callbackResponses[0]!;
        assert.strictEqual(ok.headers.get("cache-control"), "no-store");
        assert.strictEqual(ok.headers.get("referrer-policy"), "no-referrer");
        assert.include(ok.headers.get("content-security-policy")!, "default-src 'none'");
        assert.include(
          ok.body,
          'content="1;url=http://localhost:7001/settings/providers?instanceId=codex_work"',
        );
        for (const secret of [
          "secret-code",
          "authorization-code",
          "initial-access",
          "hidden@example.test",
        ]) {
          assert.notInclude(ok.body, secret);
        }

        const untrusted = yield* makeHarness;
        untrusted.setReturnUrl("https://attacker.example/welcome");
        untrusted.setIdentityFailure("nonce");
        yield* untrusted.signIn;
        yield* untrusted.phase("failed");
        const bad = untrusted.callbackResponses[0]!;
        assert.notInclude(bad.body, 'http-equiv="refresh"');
        assert.notInclude(bad.body, "attacker.example");
        assert.isTrue(Option.isNone(yield* untrusted.auth.read));
      }),
    ),
);

it.effect("single-flights rotating refresh before expiry and reuses the renewed token", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      yield* TestClock.adjust("3480 seconds");
      const records = yield* Effect.all([h.auth.access, h.auth.access], {
        concurrency: "unbounded",
      });
      assert.strictEqual(h.refreshes(), 1);
      assert.strictEqual(records[0].accessToken, "access-1");
      assert.strictEqual(records[1].refreshToken, "refresh-1");
      assert.isNull(h.exchanges[1]?.get("scope"));
      assert.strictEqual((yield* h.auth.access).accessToken, "access-1");
      assert.strictEqual(h.refreshes(), 1);
    }),
  ),
);

it.effect(
  "retains identity after declined sharing, denies inference, and requests consent on retry",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.declineSharing();
        yield* h.signIn;
        yield* h.phase("failed");
        assert.isTrue(Option.isSome(yield* h.auth.read));
        assert.strictEqual((yield* h.auth.access.pipe(Effect.result))._tag, "Failure");
        assert.strictEqual(h.refreshes(), 0);

        yield* h.reconnectProfile("oaiapp_test");
        yield* h.phase("failed");
        assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("prompt"), "consent");
        assert.isFalse(h.authorizationRequests[1]!.searchParams.has("force_reconsent"));
        assert.include(
          h.authorizationRequests[1]!.searchParams.get("scope")!,
          "chatgpt.tokens.use.direct",
        );
      }),
    ),
);

it.effect(
  "preserves credentials on transient failure, returns unexpired bearer inside margin, and rejects denials and revocations",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const initial = Option.getOrThrow(yield* h.auth.read);
        yield* TestClock.adjust("58 minutes");
        h.setTransient(true);
        assert.strictEqual((yield* h.auth.access).accessToken, initial.accessToken);
        assert.isTrue(Option.isSome(yield* h.auth.read));

        h.setTransient(false);
        for (const code of ["access_denied", "invalid_token"]) {
          h.setRefreshError(code);
          assert.strictEqual((yield* Effect.flip(h.auth.access)).operation, "refresh");
          assert.isTrue(Option.isSome(yield* h.auth.read));
        }

        h.setRefreshError(undefined);
        h.setRevoked();
        assert.strictEqual((yield* Effect.flip(h.auth.access)).operation, "refresh");
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);

it.effect("rejects mismatched callback state and keeps waiting for the real redirect", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.mismatchCallbackState();
      yield* h.signIn;
      assert.strictEqual(h.exchanges.length, 0);
      assert.deepEqual(yield* h.storedRecords(), []);
      assert.isTrue(Option.isNone(yield* h.auth.read));
      h.mismatchCallbackState(false);
      yield* h.finishCallback(yield* h.phase("waiting"));
      yield* h.phase("succeeded");
      assert.strictEqual(h.exchanges.length, 1);
    }),
  ),
);

it.effect.each(["nonce", "issuer", "audience", "signature"] as const)(
  "rejects ID token %s verification before saving tokens or registration",
  (invalidClaim) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.setIdentityFailure(invalidClaim);
        yield* h.signIn;
        yield* h.phase("failed");
        assert.strictEqual(h.exchanges.length, 1);
        assert.deepEqual(yield* h.storedRecords(), []);
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);

it.effect(
  "rejects conflicting callback client ID on reauthorization without changing account",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const before = yield* h.storedRecords();
        h.setCallbackClientId("oaiapp_untrusted_callback");
        yield* h.signIn;
        yield* h.phase("failed");
        assert.strictEqual(h.exchanges.length, 1);
        assert.deepEqual(yield* h.storedRecords(), before);
      }),
    ),
);

it.effect("completes remote sign-in and reuses its exact callback for reauthorization", () =>
  provision(
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const first = yield* harness.startRemote();
      assert.isTrue(
        first.waiting.interaction?.type === "browser" && first.waiting.interaction.acceptsCallback,
      );
      yield* harness.auth.controller.complete("owner", {
        flowId: first.waiting.flowId!,
        callbackUrl: first.callbackUrl,
      });
      yield* harness.phase("succeeded");
      const second = yield* harness.startRemote();
      assertSameCallback(second.callbackUrl, first.callbackUrl);
      assert.strictEqual(
        new URL(second.waiting.authorizationUrl!).searchParams.get("client_id"),
        "oaiapp_test",
      );
      yield* harness.auth.controller.complete("owner", {
        flowId: second.waiting.flowId!,
        callbackUrl: second.callbackUrl,
      });
      yield* harness.phase("succeeded");
      assert.strictEqual(harness.exchanges.length, 2);
    }),
  ),
);

it.effect(
  "rejects foreign clients and malformed remote callbacks without consuming the owner's sign-in",
  () =>
    provision(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const { waiting, callbackUrl } = yield* harness.startRemote();
        yield* Effect.flip(
          harness.auth.controller.complete("other-client", {
            flowId: waiting.flowId!,
            callbackUrl,
          }),
        );
        const wrongPort = new URL(callbackUrl);
        wrongPort.port = wrongPort.port === "65535" ? "65534" : "65535";
        for (const invalid of [
          wrongPort.toString(),
          callbackUrl.replace("/auth/callback", "/other"),
          callbackUrl + "&state=foreign",
          callbackUrl + "&code=duplicate",
          callbackUrl.replace("127.0.0.1", "attacker.example"),
        ]) {
          yield* Effect.flip(
            harness.auth.controller.complete("owner", {
              flowId: waiting.flowId!,
              callbackUrl: invalid,
            }),
          );
        }
        assert.strictEqual(harness.exchanges.length, 0);
        yield* harness.auth.controller.complete("owner", { flowId: waiting.flowId!, callbackUrl });
        yield* harness.phase("succeeded");
      }),
    ),
);

it.effect("reconnects after logout and restart and keeps multiple profiles isolated", () =>
  provision(
    Effect.gen(function* () {
      const secrets = yield* makeSecretStore;
      const first = yield* makeHarnessFor(instanceId, secrets);
      yield* first.signIn;
      yield* first.phase("succeeded");
      const redirectUri = first.authorizationRequests[0]!.searchParams.get("redirect_uri");
      first.setIdentity("other-user", "other@example.test");
      first.setCallbackClientId("oaiapp_other_account");
      yield* first.changeAccount;
      const changed = yield* first.phase("succeeded");
      assert.isTrue(changed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_test"));
      assert.isTrue(
        changed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_other_account"),
      );
      yield* first.auth.controller.logout(Effect.void);

      const restarted = yield* makeHarnessFor(instanceId, secrets);
      yield* restarted.reconnectProfile("oaiapp_test");
      yield* restarted.phase("succeeded");
      assert.strictEqual(
        restarted.authorizationRequests[0]!.searchParams.get("client_id"),
        "oaiapp_test",
      );
      assertSameCallback(
        restarted.authorizationRequests[0]!.searchParams.get("redirect_uri"),
        redirectUri,
      );
      assert.strictEqual(Option.getOrThrow(yield* restarted.auth.read).subject, "user-test");
    }),
  ),
);

it.effect("rejects a different verified identity during saved-profile reauth", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const before = yield* h.storedRecords();
      h.setIdentity("another-user", "another@example.test");
      yield* h.signIn;
      yield* h.phase("failed");
      assert.deepEqual(yield* h.storedRecords(), before);
    }),
  ),
);

it.effect(
  "migrates a legacy registration and retains its verified identity when credentials are cleared",
  () =>
    provision(
      Effect.gen(function* () {
        const secrets = yield* makeSecretStore;
        const first = yield* makeHarnessFor(instanceId, secrets);
        yield* first.signIn;
        yield* first.phase("succeeded");
        const redirectUri = first.authorizationRequests[0]!.searchParams.get("redirect_uri");
        yield* first.rewriteRegistrationFiles((saved) =>
          saved.profiles ? { clientId: "oaiapp_test", redirectUri } : undefined,
        );
        yield* first.auth.revoke;
        assert.deepEqual(yield* first.storedRecords(), [
          {
            profiles: [
              {
                clientId: "oaiapp_test",
                connectionLabel: "Connection 1",
                redirectUri,
                subject: "user-test",
                email: "hidden@example.test",
              },
            ],
            lastClientId: "oaiapp_test",
          },
        ]);
        const restarted = yield* makeHarnessFor(instanceId, secrets);
        restarted.setIdentity("another-user", "another@example.test");
        yield* restarted.signIn;
        yield* restarted.phase("failed");
        assert.isTrue(Option.isNone(yield* restarted.auth.read));
      }),
    ),
);

it.effect.each(["invalid_grant", "invalid_client", "invalid_token"])(
  "refresh recovery follows the machine-readable code: %s",
  (code) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        yield* h.seedExpired;
        h.setRefreshError(code);
        yield* Effect.flip(h.auth.access);
        assert.strictEqual(Option.isNone(yield* h.auth.read), code === "invalid_grant");
      }),
    ),
);

it.effect("logout revokes the latest refresh token with the selected client", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      yield* h.seedExpired;
      yield* h.auth.access;
      yield* h.auth.controller.logout(Effect.void);
      assert.deepEqual(Array.from(h.revocations[0]!), [
        ["token", "refresh-1"],
        ["token_type_hint", "refresh_token"],
        ["client_id", "oaiapp_test"],
      ]);
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);

it.effect("removes only the selected incomplete connection across restart", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const credentials = yield* h.auth.read;
      h.setCallbackClientId("oaiapp_failed");
      h.setCodeError("invalid_grant");
      yield* h.changeAccount;
      yield* h.phase("failed");
      const methodId = "chatgpt-profile:oaiapp_failed";
      const { waiting } = yield* h.startRemote(methodId);
      yield* Effect.flip(h.auth.controller.removeMethod!(methodId));
      yield* h.auth.controller.cancel("owner", waiting.flowId!);
      const removed = yield* h.auth.controller.removeMethod!(methodId);
      assert.isFalse(removed.methods!.some((method) => method.id === methodId));
      assert.deepEqual(yield* h.auth.read, credentials);
      yield* Effect.flip(h.auth.controller.removeMethod!("chatgpt-profile:oaiapp_test"));

      const restarted = yield* h.recreateAuth;
      yield* restarted.controller.refreshMethods!;
      const state = yield* restarted.controller.subscribe("owner").pipe(Stream.runHead);
      assert.deepEqual(Option.getOrThrow(state).methods, removed.methods);
    }),
  ),
);

it.effect("primary completes OAuth and destination imports and owns the refresh session", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const destination = yield* h.destination;
      const before = yield* h.storedRecords();
      const waiting = yield* Deferred.make<{ authorizationUrl: string | null }>();
      const transferred = yield* h.handoff(null).pipe(
        Stream.tap((state) =>
          state.phase === "auth" && state.state.phase === "waiting"
            ? Deferred.succeed(waiting, state.state)
            : Effect.void,
        ),
        Stream.filter((state) => state.phase === "finished"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkChild,
      );
      yield* h.finishCallback(yield* Deferred.await(waiting));
      const result = yield* Fiber.join(transferred);
      assert.strictEqual(result.phase, "finished");
      if (result.phase !== "finished") return;
      assert.deepEqual(yield* h.storedRecords(), before);
      assert.isTrue(Option.isNone(yield* h.auth.read));
      let stopped = false;
      const imported = yield* destination.auth.controller.importProfile!(
        result.profile,
        Effect.sync(() => {
          stopped = true;
        }),
      );
      assert.isTrue(stopped);
      assert.strictEqual(imported.phase, "succeeded");
      const saved = Option.getOrThrow(yield* destination.auth.read);
      const reconnect = yield* destination.auth.controller.reconnectProfile!("chatgpt");
      assert.strictEqual(reconnect?.idTokenHint, result.profile.credentials.idToken);
      assert.isFalse("refreshToken" in reconnect!);

      const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, destination.secrets),
      );
      yield* store.set(new TextEncoder().encode(JSON.stringify({ ...saved, expiresAt: 0 })));
      yield* destination.auth.access;
      assert.strictEqual(
        h.exchanges.filter((entry) => entry.get("grant_type") === "authorization_code").length,
        1,
      );
      assert.strictEqual(
        h.exchanges.filter((entry) => entry.get("grant_type") === "refresh_token").length,
        1,
      );
    }),
  ),
);

it.effect("transferred profiles reject mismatched identities without overwriting credentials", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const profile = yield* h.auth.exportProfile;
      const destination = yield* h.destination;
      yield* destination.auth.controller.importProfile!(profile, Effect.void);
      const original = Option.getOrThrow(yield* destination.auth.read);
      for (const credentials of [
        { ...profile.credentials, subject: "wrong-user" },
        { ...profile.credentials, clientId: "oaiapp_wrong" },
        { ...profile.credentials, idToken: "not-a-jwt" },
        { ...profile.credentials, scopes: ["openid"] },
        { ...profile.credentials, expiresAt: 0 },
      ]) {
        assert.strictEqual(
          (yield* destination.auth.controller.importProfile!(
            { ...profile, credentials },
            Effect.void,
          ).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.deepEqual(Option.getOrThrow(yield* destination.auth.read), original);
      }
    }),
  ),
);

it.effect("a running session renews its bound profile but refuses a replacement sign-in", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const profileKey = yield* h.auth.profileKey(Option.getOrThrow(yield* h.auth.read));
      const first = yield* h.bindProfile(profileKey);
      const second = yield* h.bindProfile(profileKey);
      yield* h.seedExpired;
      const renewed = yield* Effect.all([first.access, second.access], {
        concurrency: "unbounded",
      });
      assert.equal(h.refreshes(), 1);
      assert.deepEqual(renewed[0], renewed[1]);

      yield* h.reconnectProfile("oaiapp_test");
      yield* h.phase("succeeded");
      yield* h.seedExpired;
      assert.equal((yield* first.access.pipe(Effect.flip)).operation, "access");
      assert.equal(h.refreshes(), 1);
      yield* h.auth.revoke;
      assert.equal((yield* second.access.pipe(Effect.flip)).operation, "access");
    }),
  ),
);

const makeRenewalBroker = Effect.gen(function* () {
  const oauthEntered = yield* Deferred.make<void>();
  const oauthRelease = yield* Deferred.make<void>();
  let pauseOAuth = false;
  const refreshTokens: string[] = [];
  const credentials = {
    clientId: "oaiapp_broker",
    subject: "broker-user",
    idToken: "broker-sign-in",
    email: null,
    accessToken: "expired-access",
    refreshToken: "single-use-refresh",
    expiresAt: 0,
    earliestRefreshAt: null,
    scopes: ["chatgpt.tokens.use.direct"],
  };
  const environmentId = EnvironmentId.make("00000000-0000-4000-8000-000000000001");
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.url.endsWith("openid-configuration")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            issuer: "https://auth.openai.com",
            authorization_endpoint: "https://auth.openai.com/authorize",
            token_endpoint: "https://auth.openai.com/token",
            jwks_uri: "https://auth.openai.com/jwks",
          }),
        );
      }
      assert.equal(request.body._tag, "Uint8Array");
      if (request.body._tag !== "Uint8Array") {
        return yield* Effect.die(new Error("Missing refresh body"));
      }
      const body = new URLSearchParams(new TextDecoder().decode(request.body.body));
      refreshTokens.push(body.get("refresh_token")!);
      yield* Deferred.succeed(oauthEntered, undefined);
      if (pauseOAuth) yield* Deferred.await(oauthRelease);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          access_token: "renewed-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "chatgpt.tokens.use.direct",
        }),
      );
    }),
  );
  return yield* Effect.gen(function* () {
    const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
    yield* store.set(new TextEncoder().encode(JSON.stringify(credentials)));
    const auth = yield* makeCodexChatGptAuth({ instanceId });
    const profileKey = yield* auth.profileKey(credentials);
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
    const context = yield* Layer.buildWithScope(CodexManagedTokenBroker.layer, scope);
    const broker = Context.get(context, CodexManagedTokenBroker.CodexManagedTokenBroker);
    const endpoint = yield* broker.endpoint;
    yield* Effect.addFinalizer(() => Deferred.succeed(oauthRelease, undefined));
    return {
      auth,
      store,
      broker,
      endpoint,
      refreshTokens,
      request: { version: 1, instanceId, environmentId, profileKey },
      oauthEntered,
      oauthRelease,
      pause: () => {
        pauseOAuth = true;
      },
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSecretStore.layer,
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
});

const brokerClient = (endpoint: string, request: unknown) =>
  Effect.acquireRelease(
    Effect.callback<{ socket: NodeNet.Socket; response: Promise<string> }, Error>((resume) => {
      const socket = NodeNet.createConnection(endpoint);
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
      });
      const response = new Promise<string>((resolve) => socket.once("close", () => resolve(text)));
      socket.on("error", () => {});
      socket.once("error", (error) => resume(Effect.fail(error)));
      socket.once("connect", () => {
        socket.write(JSON.stringify(request) + "\n");
        resume(Effect.succeed({ socket, response }));
      });
      return Effect.sync(() => {
        if (socket.connecting) socket.destroy();
      });
    }),
    ({ socket }) => Effect.sync(() => socket.destroy()),
  );

const provideBroker = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "che-renewal-test-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      ),
    ),
  );

// regression: #16132 a renewal must outlive the Codex helper that asked for it.
it.effect("server-owned renewal persists rotated credentials after the helper disconnects", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      h.pause();
      const client = yield* brokerClient(h.endpoint, h.request);
      yield* Deferred.await(h.oauthEntered);
      client.socket.destroy();
      yield* Effect.promise(() => client.response);
      assert.equal(Option.getOrThrow(yield* h.auth.read).refreshToken, "single-use-refresh");
      yield* Deferred.succeed(h.oauthRelease, undefined);
      yield* h.broker.awaitIdle;
      assert.equal(Option.getOrThrow(yield* h.auth.read).refreshToken, "rotated-refresh");
      assert.equal((yield* h.auth.access).accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
    }),
  ),
);

it.live("the private broker refuses another environment, instance, or sign-in profile", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      yield* Effect.forEach(
        [
          {
            ...h.request,
            environmentId: EnvironmentId.make("00000000-0000-4000-8000-000000000002"),
          },
          { ...h.request, instanceId: ProviderInstanceId.make("another-instance") },
          { ...h.request, profileKey: "0".repeat(64) },
        ],
        (request) =>
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* brokerClient(h.endpoint, request);
              assert.equal(yield* Effect.promise(() => client.response), "");
            }),
          ),
      );
      yield* h.broker.awaitIdle;
      assert.deepEqual(h.refreshTokens, []);
      const client = yield* brokerClient(h.endpoint, h.request);
      assert.deepEqual(JSON.parse(yield* Effect.promise(() => client.response)), {
        token: "renewed-access",
      });
    }),
  ),
);

it.effect("anchors expiresAt before exchange latency and respects earliest_refresh_at", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      const before = yield* Clock.currentTimeMillis;
      h.pause();
      const refreshFiber = yield* Effect.forkChild(h.auth.access);
      yield* Deferred.await(h.oauthEntered);
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(h.oauthRelease, undefined);
      const renewed = yield* Fiber.join(refreshFiber);
      assert.equal(renewed.expiresAt, before + 3_600_000);

      const now = yield* Clock.currentTimeMillis;
      yield* h.store.set(
        new TextEncoder().encode(
          JSON.stringify({ ...renewed, expiresAt: now + 120_000, earliestRefreshAt: now + 60_000 }),
        ),
      );
      assert.equal((yield* h.auth.access).accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
      yield* TestClock.adjust("60 seconds");
      assert.equal((yield* h.auth.access).accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh", "rotated-refresh"]);

      const nonRenewableNow = yield* Clock.currentTimeMillis;
      yield* h.store.set(
        new TextEncoder().encode(
          JSON.stringify({
            ...renewed,
            refreshToken: null,
            expiresAt: nonRenewableNow + 120_000,
            earliestRefreshAt: null,
          }),
        ),
      );
      assert.equal((yield* h.auth.access).accessToken, "renewed-access");
      yield* TestClock.adjust("120 seconds");
      assert.strictEqual((yield* Effect.flip(h.auth.access)).operation, "refresh");
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);

it.effect(
  "keeps invalid_grant removal outside the 20 s exchange timeout and rejects malformed or expired renewals",
  () =>
    provideBroker(
      Effect.gen(function* () {
        const edgeInstanceId = ProviderInstanceId.make("codex-renewal-edge");
        const environmentId = EnvironmentId.make("00000000-0000-4000-8000-000000000002");
        const oauthEntered = yield* Deferred.make<void>();
        const oauthRelease = yield* Deferred.make<void>();
        const removeEntered = yield* Deferred.make<void>();
        const removeRelease = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(oauthRelease, undefined));
        yield* Effect.addFinalizer(() => Deferred.succeed(removeRelease, undefined));
        const goodDiscovery = () =>
          Response.json({
            issuer: "https://auth.openai.com",
            authorization_endpoint: "https://auth.openai.com/authorize",
            token_endpoint: "https://auth.openai.com/token",
            jwks_uri: "https://auth.openai.com/jwks",
          });
        let discoveryResponse: () => Response = goodDiscovery;
        let tokenResponse: () => Response = () => Response.json({});
        let pauseOAuth = false;
        let pauseRemove = false;

        const http = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("openid-configuration")) {
              return HttpClientResponse.fromWeb(request, discoveryResponse());
            }
            if (pauseOAuth) {
              yield* Deferred.succeed(oauthEntered, undefined);
              yield* Deferred.await(oauthRelease);
            }
            return HttpClientResponse.fromWeb(request, tokenResponse());
          }),
        );

        const slowRemoveSecrets = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.gen(function* () {
            const base = yield* ServerSecretStore.make;
            return {
              ...base,
              remove: (name: string) =>
                Effect.gen(function* () {
                  if (pauseRemove) {
                    yield* Deferred.succeed(removeEntered, undefined);
                    yield* Deferred.await(removeRelease);
                  }
                  return yield* base.remove(name);
                }),
            };
          }),
        );

        yield* Effect.gen(function* () {
          const store = yield* ProviderCredentialStore.make("codex-chatgpt", edgeInstanceId);
          const auth = yield* makeCodexChatGptAuth({ instanceId: edgeInstanceId });
          const seedNearExpiry = (expiresInMs: number) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.set(
                new TextEncoder().encode(
                  JSON.stringify({
                    clientId: "oaiapp_edge",
                    subject: "edge-user",
                    idToken: "edge-sign-in",
                    email: null,
                    accessToken: "still-valid-access",
                    refreshToken: "single-use-refresh",
                    expiresAt: now + expiresInMs,
                    earliestRefreshAt: null,
                    scopes: ["chatgpt.tokens.use.direct"],
                  }),
                ),
              );
            });

          yield* seedNearExpiry(120_000);
          discoveryResponse = () => new Response("forbidden", { status: 403 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          discoveryResponse = () => Response.json({});
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          discoveryResponse = () => new Response("unavailable", { status: 503 });
          assert.strictEqual((yield* auth.access).accessToken, "still-valid-access");
          discoveryResponse = goodDiscovery;

          yield* seedNearExpiry(120_000);
          tokenResponse = () => Response.json({ error: "access_denied" }, { status: 429 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          tokenResponse = () => Response.json({}, { status: 429 });
          assert.strictEqual((yield* auth.access).accessToken, "still-valid-access");
          tokenResponse = () => Response.json({ access_token: 123 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");

          yield* seedNearExpiry(10_000);
          yield* TestClock.adjust("10 seconds");
          tokenResponse = () =>
            Response.json({ error: "temporarily_unavailable" }, { status: 503 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");

          yield* seedNearExpiry(120_000);
          pauseOAuth = true;
          tokenResponse = () =>
            Response.json({
              access_token: "already-stale-access",
              refresh_token: "rotated-refresh",
              expires_in: 10,
              token_type: "Bearer",
              scope: "chatgpt.tokens.use.direct",
            });
          const shortLivedFiber = yield* Effect.forkChild(auth.access);
          yield* Deferred.await(oauthEntered);
          yield* TestClock.adjust("15 seconds");
          yield* Deferred.succeed(oauthRelease, undefined);
          assert.strictEqual(
            (yield* Effect.flip(Fiber.join(shortLivedFiber))).operation,
            "refresh",
          );
          assert.strictEqual(Option.getOrThrow(yield* auth.read).refreshToken, "rotated-refresh");

          pauseOAuth = false;
          pauseRemove = true;
          yield* seedNearExpiry(120_000);
          tokenResponse = () => Response.json({ error: "invalid_grant" }, { status: 400 });
          const revokedFiber = yield* Effect.forkChild(auth.access);
          yield* Deferred.await(removeEntered);
          yield* TestClock.adjust("25 seconds");
          yield* Deferred.succeed(removeRelease, undefined);
          assert.strictEqual((yield* Effect.flip(Fiber.join(revokedFiber))).operation, "refresh");
          assert.isTrue(Option.isNone(yield* auth.read));
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              slowRemoveSecrets,
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(environmentId),
              }),
            ),
          ),
        );
      }),
    ),
);

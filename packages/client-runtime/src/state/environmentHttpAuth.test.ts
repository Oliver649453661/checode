import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadTranscript,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadHistoryPage,
} from "@cheche/contracts";
import { RelayEnvironmentConnectScope, RelayWebClientId } from "@cheche/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { DpopConnectionCredential, type ConnectionCredential } from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import * as BoundedThreadSnapshotHttp from "./boundedThreadSnapshotHttp.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./boundedThreadSnapshotHttp.ts";
import { resolveDeviceHubAccess } from "./deviceHubAccess.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "./environmentHttpAuth.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState, sessionDeniesScope } from "./session.ts";
import { fetchEnvironmentShellSnapshot } from "./shellSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";

const encodeBoundedSnapshot = Schema.encodeSync(OrchestrationV2ThreadBoundedSnapshot);
const encodeThreadTranscript = Schema.encodeSync(OrchestrationV2ThreadTranscript);

const RELAY_URL = "https://relay.example.test";
const TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://previous.example.test",
  socketUrl: "wss://previous.example.test/ws",
  httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
  target: TARGET,
};
const CURRENT_ORIGIN = "https://current.example.test";
const RENEWED_ORIGIN = "https://renewed.example.test";
const RENEWED_ENDPOINT = {
  httpBaseUrl: RENEWED_ORIGIN,
  wsBaseUrl: "wss://renewed.example.test",
  providerKind: "cloudflare_tunnel" as const,
};
const DESCRIPTOR = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
};
const DIFF = {
  projectId: ProjectId.make("project-1"),
  repository: "owner/repository",
  number: 42,
};
const DIFF_RESULT = { patch: "diff --git a/file.ts b/file.ts", truncated: false, nextCursor: null };
const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["dpop-access-token"],
  sessionCookieName: "che_session",
} satisfies AuthSessionState["auth"];
const SESSION = {
  authenticated: true,
  auth: AUTH,
  scopes: ["orchestration:read", "orchestration:operate"],
  sessionMethod: "dpop-access-token",
} satisfies AuthSessionState;
const UNAUTHENTICATED_SESSION = { authenticated: false, auth: AUTH } satisfies AuthSessionState;
const SHELL = {
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads: [],
  archivedThreads: [],
} satisfies OrchestrationV2ShellSnapshot;
const THREAD = {
  snapshotSequence: 2,
  projection: v2Projection,
} satisfies OrchestrationV2ThreadDetailSnapshot;
const TRANSCRIPT = {
  threadId: v2Projection.thread.id,
  title: v2Projection.thread.title,
  updatedAt: v2Projection.updatedAt,
  items: v2Projection.visibleTurnItems,
} satisfies OrchestrationV2ThreadTranscript;
const BOUNDED_THREAD = {
  ...THREAD,
  historyCursor: "older-page",
  hasMoreHistory: true,
  latestLocalTurnOrdinal: 3,
} satisfies OrchestrationV2ThreadBoundedSnapshot;
const THREAD_HISTORY = {
  snapshotSequence: 2,
  items: [],
  nextCursor: null,
  hasMoreHistory: false,
} satisfies OrchestrationV2ThreadHistoryPage;

const tokenResponse = (accessToken: string, scope: string) =>
  Response.json({
    access_token: accessToken,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "DPoP",
    expires_in: 3_600,
    scope,
  });

const credentialRejectedResponse = (reason = "invalid_credential") =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason,
      traceId: "trace-rejected",
    },
    { status: 401 },
  );

const cachedToken = (accessToken = "current-token") =>
  new TokenStore.RemoteDpopAccessToken({
    environmentId: TARGET.environmentId,
    accountId: "account-1",
    label: TARGET.label,
    endpoint: {
      httpBaseUrl: CURRENT_ORIGIN,
      wsBaseUrl: "wss://current.example.test",
      providerKind: "cloudflare_tunnel",
    },
    accessToken,
    expiresAtEpochMs: 3_600_000,
    dpopThumbprint: "test-thumbprint",
  });

const makeHarness = Effect.fn("TestEnvironmentHttpAuth.makeHarness")(function* (
  reply: (requestNumber: number) => Response | Promise<Response>,
  options: {
    readonly initialToken?: TokenStore.RemoteDpopAccessToken | null;
    readonly onRelayToken?: () => Response | Promise<Response>;
    readonly onDirectToken?: () => Response | Promise<Response>;
    readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  } = {},
) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const renewalCalls: Array<string> = [];
  const removedTokens: Array<EnvironmentId> = [];
  const proofs: Array<ManagedRelay.ManagedRelayDpopProofInput> = [];
  const tokens = yield* Ref.make(
    new Map(
      options.initialToken === null
        ? []
        : [[TARGET.environmentId, options.initialToken ?? cachedToken()]],
    ),
  );
  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (environmentId) =>
      Ref.get(tokens).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
      ),
    put: (token) =>
      Ref.update(tokens, (current) => new Map(current).set(token.environmentId, token)),
    remove: (environmentId) =>
      Effect.sync(() => removedTokens.push(environmentId)).pipe(
        Effect.andThen(
          Ref.update(tokens, (current) => {
            const next = new Map(current);
            next.delete(environmentId);
            return next;
          }),
        ),
      ),
  });
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("test-thumbprint"),
    createProof: (input) =>
      Effect.sync(() => {
        proofs.push(input);
        return `proof-${proofs.length}`;
      }),
  });
  const fetchFn: typeof fetch = async (request, init) => {
    const url = String(request);
    const parsed = new URL(url);
    if (parsed.origin === RELAY_URL) {
      renewalCalls.push(url);
      if (parsed.pathname === "/v1/client/dpop-token") {
        if (options.onRelayToken !== undefined) return options.onRelayToken();
        return tokenResponse("relay-token", RelayEnvironmentConnectScope);
      }
      if (parsed.pathname === `/v1/environments/${TARGET.environmentId}/connect`) {
        return Response.json({
          environmentId: TARGET.environmentId,
          endpoint: RENEWED_ENDPOINT,
          credential: "relay-bootstrap",
          expiresAt: "2026-06-06T01:00:00.000Z",
        });
      }
    }
    if (parsed.origin === RENEWED_ORIGIN && parsed.pathname === "/.well-known/che/environment") {
      return Response.json(DESCRIPTOR);
    }
    if (parsed.origin === RENEWED_ORIGIN && parsed.pathname === "/oauth/token") {
      return tokenResponse("renewed-token", SESSION.scopes.join(" "));
    }
    if (parsed.origin === PREPARED.httpBaseUrl && parsed.pathname === "/oauth/token") {
      return options.onDirectToken !== undefined
        ? options.onDirectToken()
        : tokenResponse("renewed-direct-token", SESSION.scopes.join(" "));
    }
    calls.push({ url, init: init ?? {} });
    return reply(calls.length);
  };
  const httpLayer = RpcHttp.layerRemoteHttpClient(fetchFn);
  const relayLayer = ManagedRelay.layer({ relayUrl: RELAY_URL, clientId: RelayWebClientId }).pipe(
    Layer.provide(
      Layer.merge(httpLayer, Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer)),
    ),
  );
  const authLayer = RemoteEnvironmentAuthorization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        httpLayer,
        relayLayer,
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        ConnectionCredentialStore.layerMemory(options.credentials),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.succeedSome({ accountId: "account-1" }),
          clerkToken: Effect.succeed("clerk-session"),
        }),
        Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("device-1"),
        }),
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: { label: "CheCode Test", deviceType: "desktop", os: "test" },
          }),
        ),
      ),
    ),
  );
  const authContext = yield* Layer.build(authLayer);
  const remoteAuthorization =
    yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.pipe(
      Effect.provide(authContext),
    );

  return {
    calls,
    renewalCalls,
    removedTokens,
    proofs,
    remoteAuthorization,
    input: {
      prepared: PREPARED,
      signer: Option.some(signer),
      remoteAuthorization: Option.some(remoteAuthorization),
    },
    httpLayer,
  };
});

// Resolves "settled" instead of hanging when the load finishes without sending another request.
function nextRequestOrSettled(requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) {
  return Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );
}

type HttpInput = Effect.Success<ReturnType<typeof makeHarness>>["input"];
const LOADERS: ReadonlyArray<{
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: HttpInput,
  ) => Effect.Effect<
    unknown,
    RemoteEnvironmentRequestError | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
}> = [
  {
    name: "PR diff",
    method: "POST",
    path: "/api/pull-requests/diff",
    response: DIFF_RESULT,
    expected: DIFF_RESULT,
    load: (input: HttpInput) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff: DIFF }),
  },
  {
    name: "session permissions",
    method: "GET",
    path: "/api/auth/session",
    response: SESSION,
    expected: SESSION,
    load: fetchEnvironmentSessionState,
  },
  {
    name: "shell snapshot",
    method: "GET",
    path: "/api/orchestration/shell",
    response: SHELL,
    expected: SHELL,
    load: fetchEnvironmentShellSnapshot,
  },
  {
    name: "thread transcript",
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    response: encodeThreadTranscript(TRANSCRIPT),
    expected: TRANSCRIPT,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  {
    name: "bounded thread snapshot",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input: HttpInput) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
    response: THREAD_HISTORY,
    expected: THREAD_HISTORY,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadHistoryPage({
        ...input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }),
  },
];

describe("authenticated environment HTTP requests", () => {
  it.effect.each(LOADERS)("uses current relay authorization and endpoint for $name", (loader) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Response.json(loader.response));
      const result = yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(loader.expected);
      expect(harness.calls).toHaveLength(1);
      expect(harness.renewalCalls).toEqual([]);
      const call = harness.calls[0]!;
      const url = new URL(call.url);
      expect(url.origin).toBe(CURRENT_ORIGIN);
      expect(url.pathname).toBe(loader.path);
      expect(call.init.method).toBe(loader.method);
      expect(new Headers(call.init.headers).get("authorization")).toBe("DPoP current-token");
      expect(new Headers(call.init.headers).get("dpop")).toBe("proof-1");
      expect(call.init.credentials).toBeUndefined();
      if (loader.path.startsWith("/api/orchestration/")) {
        expect(new Headers(call.init.headers).get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
      }
      // The proof signs exactly the URL sent; signers drop the query for `htu`.
      expect(harness.proofs).toEqual([
        { method: loader.method, url: call.url, accessToken: "current-token" },
      ]);
      if (loader.name === "older thread history") {
        expect(url.searchParams.get("cursor")).toBe("older-page");
      }
      expect(PREPARED.httpAuthorization).toMatchObject({ accessToken: "expired-token" });
    }),
  );

  // MCP-created thread ids contain ":", which the request path percent-encodes.
  // The DPoP proof must sign the URL that is actually sent, or the environment
  // rejects it as a URL mismatch.
  it.effect(
    "signs the sent URL for a bounded thread snapshot of a thread id needing encoding",
    () =>
      Effect.gen(function* () {
        const mcpThreadId = ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355");
        const harness = yield* makeHarness(() =>
          Response.json(encodeBoundedSnapshot(BOUNDED_THREAD)),
        );
        yield* fetchEnvironmentBoundedThreadSnapshot({
          ...harness.input,
          threadId: mcpThreadId,
        }).pipe(Effect.provide(harness.httpLayer));

        const sent = harness.calls[0]!.url;
        expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
        expect(harness.proofs.map((proof) => proof.url)).toEqual([sent]);
      }),
  );

  it.effect("retries a rejected diff once with a new token, endpoint, and proof", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? credentialRejectedResponse() : Response.json(DIFF_RESULT),
      );
      const result = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(DIFF_RESULT);
      expect(harness.removedTokens).toEqual([TARGET.environmentId]);
      expect(harness.renewalCalls).toEqual([
        `${RELAY_URL}/v1/client/dpop-token`,
        `${RELAY_URL}/v1/environments/${TARGET.environmentId}/connect`,
      ]);
      expect(harness.calls.map((call) => call.url)).toEqual([
        `${CURRENT_ORIGIN}/api/pull-requests/diff`,
        `${RENEWED_ORIGIN}/api/pull-requests/diff`,
      ]);
      expect(
        harness.calls.map((call) => new Headers(call.init.headers).get("authorization")),
      ).toEqual(["DPoP current-token", "DPoP renewed-token"]);
      expect(harness.proofs.at(-1)).toEqual({
        method: "POST",
        url: `${RENEWED_ORIGIN}/api/pull-requests/diff`,
        accessToken: "renewed-token",
      });
      expect(harness.calls[1]!.init.body).toEqual(harness.calls[0]!.init.body);
    }),
  );

  it.effect("renews credentials captured by the bounded snapshot loader", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1
          ? credentialRejectedResponse()
          : Response.json(encodeBoundedSnapshot(BOUNDED_THREAD)),
      );
      const layerLoader = BoundedThreadSnapshotHttp.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            harness.httpLayer,
            Layer.succeed(
              ManagedRelay.ManagedRelayDpopSigner,
              Option.getOrThrow(harness.input.signer),
            ),
            Layer.succeed(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              harness.remoteAuthorization,
            ),
          ),
        ),
      );
      const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader.pipe(
        Effect.provide(layerLoader),
      );
      const result = yield* loader.load(PREPARED, THREAD.projection.thread.id);
      expect(result).toEqual({
        _tag: "present",
        snapshot: { ...THREAD, latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal },
        history: {
          historyCursor: BOUNDED_THREAD.historyCursor,
          hasMoreHistory: true,
          latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
        },
      });
      expect(harness.calls).toHaveLength(2);
      expect(new Headers(harness.calls[1]!.init.headers).get("authorization")).toBe(
        "DPoP renewed-token",
      );
    }),
  );

  it.effect("preserves the credential rejection after the one recovery attempt fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => credentialRejectedResponse());
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "PullRequestDiffCredentialRejectedError",
        traceId: "trace-rejected",
      });
      expect(harness.calls).toHaveLength(2);
      expect(harness.removedTokens).toEqual([TARGET.environmentId]);
    }),
  );

  it.effect.each([
    {
      name: "insufficient scope",
      reply: () =>
        Response.json(
          {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          },
          { status: 403 },
        ),
      errorTag: "EnvironmentScopeRequiredError",
    },
    {
      name: "missing credential",
      reply: () => credentialRejectedResponse("missing_credential"),
      errorTag: "EnvironmentAuthInvalidError",
    },
  ])("does not renew or retry on $name", ({ reply, errorTag }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(reply);
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error._tag).toBe(errorTag);
      expect(harness.calls).toHaveLength(1);
      expect(harness.renewalCalls).toEqual([]);
    }),
  );

  it.effect("recovers a session's unauthenticated 200 response before checking permissions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        Response.json(requestNumber === 1 ? UNAUTHENTICATED_SESSION : SESSION),
      );
      const result = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
      );

      expect(result).toEqual(SESSION);
      expect(harness.removedTokens).toEqual([TARGET.environmentId]);
      expect(harness.calls).toHaveLength(2);
    }),
  );

  it.effect(
    "waits longer for session permissions after the environment is too slow to answer",
    () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<number>();
        let answer: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const harness = yield* makeHarness((requestNumber) => {
          Queue.offerUnsafe(requests, requestNumber);
          return requestNumber === 1
            ? new Promise<Response>(() => {})
            : answered.then(() => Response.json(SESSION));
        });
        const load = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
          signer: Option.none(),
          timeoutMs: 1_000,
        }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

        yield* Queue.take(requests);
        yield* TestClock.adjust("1 second");
        expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
        yield* TestClock.adjust("1500 millis");
        answer();

        expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(SESSION));
        expect(harness.calls).toHaveLength(2);
      }),
  );

  it.effect("reports persistent session rejection instead of showing missing permissions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
      const error = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "The environment rejected the renewed session authorization.",
      });
      expect(harness.calls).toHaveLength(2);
      const rejectedLookup = AsyncResult.failure<AuthSessionState, typeof error>(Cause.fail(error));
      expect(sessionDeniesScope(rejectedLookup, "orchestration:read")).toBe(true);
    }),
  );

  it.effect.each([
    { name: "cookie", authorization: null },
    { name: "bearer", authorization: { _tag: "Bearer", token: "bearer-token" } },
  ] satisfies ReadonlyArray<{ name: string; authorization: PreparedHttpAuthorization | null }>)(
    "leaves $name sessions unchanged without relay services",
    ({ authorization }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
        const result = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: authorization },
          signer: Option.none(),
        }).pipe(Effect.provide(harness.httpLayer));

        expect(result).toEqual(UNAUTHENTICATED_SESSION);
        expect(harness.calls).toHaveLength(1);
        expect(harness.renewalCalls).toEqual([]);
        expect(new Headers(harness.calls[0]!.init.headers).get("authorization")).toBe(
          authorization === null ? null : "Bearer bearer-token",
        );
        expect(harness.calls[0]!.init.credentials).toBe(
          authorization === null ? "include" : undefined,
        );
      }),
  );

  // Hosts from before the `/:use` ticket route answer 404 there but still issue bare tickets.
  it.effect(
    "falls back to the bare ticket path for relay media streams on a host without the audience route",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness((requestNumber) =>
          requestNumber === 1
            ? Response.json({ message: "Not Found" }, { status: 404 })
            : Response.json({ ticket: "bare-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
        );
        const access = yield* resolveDeviceHubAccess({
          prepared: {
            ...PREPARED,
            httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
          },
          hubBasePath: "/api/preview-stream",
        }).pipe(
          Effect.provide(harness.httpLayer),
          Effect.provideService(
            ManagedRelay.ManagedRelayDpopSigner,
            Option.getOrThrow(harness.input.signer),
          ),
          Effect.provideService(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            harness.remoteAuthorization,
          ),
        );

        expect(access.query).toEqual({ wsTicket: "bare-ticket" });
        expect(harness.calls.map((call) => call.url)).toEqual([
          `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
          `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
        ]);
        expect(harness.calls.map((call) => new Headers(call.init.headers).get("dpop"))).toEqual([
          "proof-1",
          "proof-2",
        ]);
        expect(harness.proofs.map((proof) => proof.url)).toEqual(
          harness.calls.map((call) => call.url),
        );
      }),
  );

  it.effect("reports renewal failure without sending the expired prepared token", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Response.json(SESSION), {
        initialToken: null,
        onRelayToken: () => new Response("Service Unavailable", { status: 503 }),
      });
      const error = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "Could not authorize the environment request.",
      });
      expect(harness.calls).toEqual([]);
      expect(harness.renewalCalls).toEqual([`${RELAY_URL}/v1/client/dpop-token`]);
    }),
  );

  it.effect(
    "checks the HTTP origin when a request cannot reach it, not on HTTP status responses or failed credential renewal",
    () =>
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const prepared: PreparedConnection = {
          ...PREPARED,
          httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: PREPARED.target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
          checkHttpOrigin: Ref.update(checks, (count) => count + 1),
        });
        const runSession = (respond: () => Response | Promise<Response>) =>
          fetchEnvironmentSessionState({
            prepared,
            signer: Option.none(),
            timeoutMs: 1_000,
          }).pipe(
            Effect.provide(RpcHttp.layerRemoteHttpClient(async () => respond())),
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
          );

        // An HTTP 500 proves the origin answered: do not trigger failover.
        yield* runSession(() => Response.json({ message: "boom" }, { status: 500 }));
        expect(yield* Ref.get(checks)).toBe(0);

        // A network/DNS transport failure on a direct caller triggers an HTTP origin check.
        yield* runSession(() => Promise.reject(new TypeError("Failed to fetch")));
        expect(yield* Ref.get(checks)).toBe(1);

        // A stalled DPoP renewal hitting the outer timeout never reached the environment origin.
        const renewalHarness = yield* makeHarness(() => Response.json(SESSION), {
          initialToken: null,
          onRelayToken: () => new Promise<Response>(() => {}),
        });
        const dpopSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          ...supervisor,
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        });
        const renewalFiber = yield* executeConnectedEnvironmentHttpRequest({
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(renewalHarness.httpLayer),
          Effect.provideService(
            ManagedRelay.ManagedRelayDpopSigner,
            Option.getOrThrow(renewalHarness.input.signer),
          ),
          Effect.provideService(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            renewalHarness.remoteAuthorization,
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, dpopSupervisor),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(renewalFiber))._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        expect(renewalHarness.calls).toEqual([]);
        expect(yield* Ref.get(checks)).toBe(1);

        // A failed direct renewal belongs to the HTTP operation and must never replace the socket.
        const directConnection = {
          connectionId: "dpop:direct-1",
          httpBaseUrl: PREPARED.httpBaseUrl,
        };
        const directPrepared: PreparedConnection = {
          ...PREPARED,
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "expired-direct-token",
            expiresAtEpochMs: 0,
            directConnection,
          },
        };
        const directSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          ...supervisor,
          prepared: yield* SubscriptionRef.make(Option.some(directPrepared)),
        });
        const runDirectRenewal = (onDirectToken: () => Response | Promise<Response>) =>
          Effect.gen(function* () {
            const directHarness = yield* makeHarness(() => Response.json(SESSION), {
              initialToken: null,
              onDirectToken,
              credentials: [
                [
                  directConnection.connectionId,
                  new DpopConnectionCredential({
                    accessToken: "expired-direct-token",
                    expiresAtEpochMs: 0,
                  }),
                ],
              ],
            });
            return yield* executeConnectedEnvironmentHttpRequest({
              method: "GET",
              url: (urls) => urls.session(),
              timeoutMs: 1_000,
              group: "auth",
              request: ({ client, headers }) => client.session({ headers }),
            }).pipe(
              Effect.provide(directHarness.httpLayer),
              Effect.provideService(
                ManagedRelay.ManagedRelayDpopSigner,
                Option.getOrThrow(directHarness.input.signer),
              ),
              Effect.provideService(
                RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
                directHarness.remoteAuthorization,
              ),
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, directSupervisor),
              Effect.flip,
            );
          });

        yield* runDirectRenewal(() => credentialRejectedResponse());
        expect(yield* Ref.get(checks)).toBe(1);

        const directTimeoutFiber = yield* runDirectRenewal(
          () => new Promise<Response>(() => {}),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(directTimeoutFiber))._tag).toBe(
          "RemoteEnvironmentAuthTimeoutError",
        );
        expect(yield* Ref.get(checks)).toBe(1);

        // A blocked registry lease lock must not delay the caller's timeout, and the detached lookup is bounded.
        const lookupStarted = yield* Deferred.make<void>();
        const lookupInterrupted = yield* Deferred.make<void>();
        const blockedRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run: () =>
            Deferred.succeed(lookupStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(lookupInterrupted, undefined)),
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const blockedTimeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          signer: Option.none(),
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(RpcHttp.layerRemoteHttpClient(() => new Promise<Response>(() => {}))),
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, blockedRegistry),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(blockedTimeoutFiber))._tag).toBe(
          "RemoteEnvironmentAuthTimeoutError",
        );
        yield* Deferred.await(lookupStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(lookupInterrupted);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

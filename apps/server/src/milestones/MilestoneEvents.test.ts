import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  type MilestoneEvent,
  MilestoneId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MilestoneHub from "./MilestoneHub.ts";

const environmentId = EnvironmentId.make("environment-milestone-events-test");
const clientToken = "clientTokenWithoutDots";
const threadToken = "threadTokenWithoutDots";
const hostToken = "hostTokenWithoutDots";
const scopes: Record<string, McpInvocationContext.McpInvocationScope> = {
  [clientToken]: {
    environmentId,
    requestNamespace: "client-session",
    thread: undefined,
    client: { sessionId: "client-session", label: "Bot", access: "read-only" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  },
  [threadToken]: {
    environmentId,
    requestNamespace: "provider-session",
    thread: {
      threadId: ThreadId.make("thread-agent"),
      providerSessionId: "provider-session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  },
  // A script on the host: signed in as no outside client.
  [hostToken]: {
    environmentId,
    requestNamespace: "host",
    thread: undefined,
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  },
};

// The Standard Webhooks example secret: base64 of 24 bytes.
const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";

/** The Standard Webhooks check a receiver runs: any `v1,` signature over id, timestamp and body. */
const signedBy = Effect.fnUntraced(function* (
  secretValue: string,
  headers: Readonly<Record<string, string | undefined>>,
  body: string,
) {
  const mac = yield* Mac.Mac;
  const bytes = Base64.decode(secretValue.slice("whsec_".length));
  if (bytes._tag === "Failure") return false;
  const key = yield* Mac.key(Mac.hmacSha256, bytes.success);
  const tag = yield* mac.sign(
    key,
    new TextEncoder().encode(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`),
  );
  return (headers["webhook-signature"] ?? "").split(" ").includes(`v1,${Base64.encode(tag)}`);
}, Effect.orDie);

interface Delivery {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly raw: string;
  readonly body: Record<string, any>;
  readonly reply: Deferred.Deferred<Answer>;
}

/** `open` sends the body and never ends it. */
interface Answer {
  readonly status: number;
  readonly body?: string;
  readonly open?: boolean;
}

const settled = (
  id: string,
  options: { readonly project?: string; readonly at?: string } = {},
): MilestoneEvent => ({
  id: MilestoneId.make(id),
  type: "thread.run_settled",
  occurredAt: options.at ?? "1970-01-01T00:00:00.000Z",
  projectId: ProjectId.make(options.project ?? "project:a"),
  threadId: ThreadId.make(`thread:${id}`),
  parentThreadId: null,
  actor: { type: "agent" },
  isSubagentChild: false,
  runId: RunId.make(`run:${id}`),
  outcome: "completed",
});

type JsonRpcResponse = {
  readonly result?: Record<string, any>;
  readonly error?: { readonly code: number; readonly data?: unknown };
};

const serve = Effect.gen(function* () {
  const sessionStore = yield* SessionStore.SessionStore;
  const issuedSession = yield* sessionStore.issue({
    subject: "milestone-events-client",
    method: "bearer-access-token",
    scopes: [...AuthStandardClientScopes],
    client: { label: "Bot", deviceType: "bot" },
  });
  const tokenScopes = new Map<string, McpInvocationContext.McpInvocationScope>([
    [
      clientToken,
      {
        ...scopes[clientToken]!,
        requestNamespace: issuedSession.sessionId,
        client: { sessionId: issuedSession.sessionId, label: "Bot", access: "read-only" },
      },
    ],
    [threadToken, scopes[threadToken]!],
    [hostToken, scopes[hostToken]!],
  ]);
  const deliveries = yield* Queue.unbounded<Delivery>();
  const replies = new Set<Delivery["reply"]>();
  // The webhook receiver: each POST waits for the test to answer it.
  const receiver = HttpRouter.add(
    "POST",
    "/hook",
    Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
      const raw = yield* request.text;
      const reply = yield* Deferred.make<Answer>();
      replies.add(reply);
      yield* Queue.offer(deliveries, {
        headers: request.headers,
        raw,
        body: JSON.parse(raw),
        reply,
      });
      const answer = yield* Deferred.await(reply);
      return answer.open === true
        ? HttpServerResponse.stream(
            Stream.make(new TextEncoder().encode(answer.body)).pipe(Stream.concat(Stream.never)),
            { status: answer.status, contentType: "application/json" },
          )
        : HttpServerResponse.text(answer.body ?? "", { status: answer.status });
    }, Effect.orDie),
  );
  yield* HttpRouter.serve(
    Layer.merge(McpHttpServer.layerMcpTransport(McpHttpServer.layerMilestoneEvents), receiver).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { [McpWebhookTransport.ALLOWED_HOSTS_ENV]: "127.0.0.1" },
          }),
        ),
      ),
      Layer.provide(ServerSettings.layerTest({ workflowsEnabled: true })),
      Layer.provide(
        Layer.succeed(
          McpSessionRegistry.McpSessionRegistry,
          McpSessionRegistry.McpSessionRegistry.of({
            issue: (request) =>
              Effect.sync(() => {
                const providerSessionId = `issued-${tokenScopes.size + 1}`;
                const token = `tok-${tokenScopes.size + 1}`;
                tokenScopes.set(token, {
                  environmentId,
                  requestNamespace: providerSessionId,
                  thread: {
                    threadId: request.threadId,
                    providerSessionId,
                    providerInstanceId: request.providerInstanceId,
                  },
                  client: undefined,
                  capabilities: new Set(request.capabilities ?? ["orchestration"]),
                  issuedAt: 1,
                });
                return {
                  config: {
                    environmentId,
                    threadId: request.threadId,
                    providerSessionId,
                    providerInstanceId: request.providerInstanceId,
                    endpoint: "http://127.0.0.1/mcp",
                    authorizationHeader: `Bearer ${token}`,
                    browserToolsAvailable: request.browserToolsAvailable ?? true,
                  },
                };
              }),
            resolve: (presented) =>
              Effect.sync(
                () =>
                  tokenScopes.get(presented) as
                    | McpInvocationContext.McpThreadInvocationScope
                    | undefined,
              ),
            touch: () => Effect.void,
            revokeProviderSession: (providerSessionId) =>
              Effect.sync(() => {
                for (const [token, scope] of tokenScopes) {
                  if (scope.thread?.providerSessionId === providerSessionId) {
                    tokenScopes.delete(token);
                  }
                }
              }),
            revokeThread: (threadId) =>
              Effect.sync(() => {
                for (const [token, scope] of tokenScopes) {
                  if (scope.thread?.threadId === threadId) tokenScopes.delete(token);
                }
              }),
            revokeAll: Effect.sync(() => {
              tokenScopes.clear();
            }),
          }),
        ),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = yield* HttpClient.HttpClient;
  const post = (
    method: string,
    params: Record<string, unknown> = {},
    options: { readonly token?: string; readonly name?: string | null; readonly id?: number } = {},
  ) => {
    const name = options.name === undefined ? params.name : options.name;
    return http.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${options.token ?? clientToken}`,
        "mcp-method": method,
        "mcp-protocol-version": "2026-07-28",
        ...(typeof name === "string" ? { "mcp-name": name } : {}),
      },
      body: HttpBody.text(
        JSON.stringify({
          jsonrpc: "2.0",
          id: options.id ?? 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/events": {} },
              },
              "io.modelcontextprotocol/clientInfo": { name: "bot", version: "1.0.0" },
            },
          },
        }),
        "application/json",
      ),
    });
  };
  const call = (...args: Parameters<typeof post>) =>
    post(...args).pipe(
      Effect.flatMap((response) => response.json),
      Effect.map((body) => body as JsonRpcResponse),
    );
  const poll = (args: Record<string, unknown>) =>
    call("events/poll", { name: "thread.run_settled", ...args }).pipe(
      Effect.map(({ result }) => ({
        cursor: result!.cursor as string,
        truncated: result!.truncated as boolean,
        hasMore: result!.hasMore as boolean,
        ids: (result!.events as ReadonlyArray<{ data: { id: string } }>).map(
          (event) => event.data.id,
        ),
      })),
    );
  const stream = (args: Record<string, unknown>, id = 7) =>
    post("events/stream", { name: "thread.run_settled", ...args }, { id }).pipe(
      Effect.flatMap((response) =>
        response.stream.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter((line) => line.startsWith("data: ")),
          Stream.map(
            (line) =>
              JSON.parse(line.slice("data: ".length)) as {
                readonly method: string;
                readonly params: Record<string, any>;
              },
          ),
          Stream.toQueue({ capacity: "unbounded" }),
        ),
      ),
    );
  // Shutting the server down waits for open requests, so a test that stops early answers them.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(replies, (reply) => Deferred.succeed(reply, { status: 503 }), { discard: true }),
  );
  const hookUrl = `${HttpServer.formatAddress((yield* HttpServer.HttpServer).address)}/hook`;
  const answer = (delivery: Delivery, status: number, body?: string, open = false) =>
    Deferred.succeed(delivery.reply, body === undefined ? { status } : { status, body, open });
  const subscribeParams = (params: Record<string, unknown> = {}) => ({
    name: "thread.run_settled",
    delivery: { mode: "webhook", url: hookUrl, secret },
    cursor: null,
    ...params,
  });
  // Subscribes; a first subscription to the URL is verified, so this echoes the challenge.
  const subscribe = Effect.fnUntraced(function* (params: Record<string, unknown> = {}) {
    const pending = yield* Effect.forkChild(call("events/subscribe", subscribeParams(params)));
    const verification = yield* Queue.take(deliveries);
    expect(verification.body.type).toBe("verification");
    expect(yield* signedBy(secret, verification.headers, verification.raw)).toBe(true);
    yield* answer(verification, 200, JSON.stringify({ challenge: verification.body.challenge }));
    return { verification, response: yield* Fiber.join(pending) };
  });
  return {
    post,
    call,
    poll,
    stream,
    revoke: sessionStore.revoke(issuedSession.sessionId).pipe(Effect.asVoid),
    deliveries,
    answer,
    subscribeParams,
    subscribe,
  };
});

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "che-milestones-" }).pipe(
  Layer.provideMerge(layerPlatform),
);
const layerSession = SessionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(layerConfig),
);
const layerTest = Layer.mergeAll(
  MilestoneHub.layer,
  NodeHttpServer.layerTest,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  layerSession,
);

it.effect("polls from now, then pages forward and says when a cursor fell behind", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const { poll } = yield* serve;
    yield* hub.publish(settled("before"));

    // A null cursor starts from now: nothing earlier is replayed.
    const bootstrap = yield* poll({ cursor: null });
    expect(bootstrap).toMatchObject({ ids: [], truncated: false, hasMore: false });

    yield* hub.publish(settled("a"));
    yield* hub.publish(settled("b", { project: "project:b" }));
    yield* hub.publish(settled("c"));
    const first = yield* poll({
      cursor: bootstrap.cursor,
      arguments: { projectIds: ["project:a"] },
      maxEvents: 1,
    });
    expect(first).toMatchObject({ ids: ["a"], hasMore: true, truncated: false });
    const rest = yield* poll({ cursor: first.cursor, arguments: { projectIds: ["project:a"] } });
    expect(rest).toMatchObject({ ids: ["c"], hasMore: false });
    expect(yield* poll({ cursor: rest.cursor })).toMatchObject({ ids: [] });

    // A cursor from before a restart replays what is kept, and says some may be missing.
    expect(yield* poll({ cursor: "previous-boot.3" })).toMatchObject({
      ids: ["before", "a", "b", "c"],
      truncated: true,
    });
    yield* TestClock.adjust("10 minutes");
    yield* hub.publish(settled("fresh", { at: "1970-01-01T00:10:00.000Z" }));
    expect(yield* poll({ cursor: bootstrap.cursor, maxAgeMs: 60_000 })).toMatchObject({
      ids: ["fresh"],
      truncated: true,
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("rejects mismatched event names, unauthorized subscriptions and unsafe callbacks", () =>
  Effect.gen(function* () {
    const { post, call } = yield* serve;
    const params = { name: "thread.run_settled", cursor: null };
    const missing = yield* post("events/poll", params, { name: null });
    expect(missing.status).toBe(400);
    expect(((yield* missing.json) as JsonRpcResponse).error?.code).toBe(-32020);
    const mismatched = yield* post("events/poll", params, { name: "thread.needs_input" });
    expect(mismatched.status).toBe(400);
    const subscribe = (delivery: Record<string, unknown>, token = clientToken) =>
      call("events/subscribe", { name: "thread.run_settled", delivery }, { token }).pipe(
        Effect.map((response) => response.error),
      );
    const valid = { mode: "webhook", url: "https://example.com/hook", secret };
    // Webhooks need an outside client's sign-in; threads cannot see events at all.
    expect(yield* subscribe(valid, hostToken)).toMatchObject({ code: -32024 });
    expect(yield* subscribe(valid, threadToken)).toMatchObject({ code: -32023 });
    expect(yield* subscribe({ ...valid, secret: "whsec_c2hvcnQ=" })).toMatchObject({
      code: -32602,
    });
    // Plain http and private addresses are refused unless allowlisted.
    expect(yield* subscribe({ ...valid, url: "http://example.com/hook" })).toMatchObject({
      code: -32602,
    });
    expect(yield* subscribe({ ...valid, url: "https://10.0.0.1/hook" })).toMatchObject({
      code: -32602,
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("delivers only live events and terminates on session revocation", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const { stream, revoke } = yield* serve;
    yield* hub.publish(settled("a"));

    const live = yield* stream({ cursor: null });
    const active = yield* Queue.take(live);
    expect(active).toMatchObject({
      method: "notifications/events/active",
    });
    yield* hub.publish(settled("b", { project: "project:b" }));
    const event = yield* Queue.take(live);
    expect(event).toMatchObject({
      method: "notifications/events/event",
      params: {
        name: "thread.run_settled",
        data: { id: "b", projectId: "project:b" },
        _meta: { "io.modelcontextprotocol/subscriptionId": 7 },
      },
    });
    yield* revoke;
    // It says why, then closes.
    expect(yield* Queue.take(live)).toMatchObject({
      method: "notifications/events/terminated",
      params: { error: { code: -32024 } },
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("verifies a webhook endpoint and refuses one that does not echo the challenge", () =>
  Effect.gen(function* () {
    const { call, deliveries, answer, subscribe, subscribeParams } = yield* serve;
    const at = (url: string) =>
      call(
        "events/subscribe",
        subscribeParams({ delivery: { mode: "webhook", url, secret } }),
      ).pipe(Effect.forkChild);
    const wrongUrl = `${subscribeParams().delivery.url}?wrong`;
    const failing = yield* at(wrongUrl);
    const wrong = yield* Queue.take(deliveries);
    yield* answer(wrong, 200, JSON.stringify({ challenge: "not-it" }));
    expect((yield* Fiber.join(failing)).error).toMatchObject({
      code: -32027,
      data: { reason: "challenge_failed" },
    });
    // At most 8 KiB of the answer is read: exactly that passes, and one byte more fails at
    // once, even from an endpoint that never ends its answer.
    const echoOfLength = (challenge: string, length: number) => {
      const bare = JSON.stringify({ challenge, padding: "" });
      return JSON.stringify({ challenge, padding: "x".repeat(length - bare.length) });
    };
    const exact = yield* at(`${subscribeParams().delivery.url}?exact`);
    const fits = yield* Queue.take(deliveries);
    yield* answer(fits, 200, echoOfLength(fits.body.challenge, 8_192));
    expect((yield* Fiber.join(exact)).error).toBeUndefined();
    const long = yield* at(`${subscribeParams().delivery.url}?long`);
    const padded = yield* Queue.take(deliveries);
    yield* answer(padded, 200, echoOfLength(padded.body.challenge, 8_193), true);
    expect((yield* Fiber.join(long)).error).toMatchObject({
      code: -32027,
      data: { reason: "challenge_failed" },
    });

    const { verification, response } = yield* subscribe();
    expect(verification.headers["webhook-id"]).toMatch(/^msg_verification_[\w-]+$/);
    expect(verification.headers["x-mcp-subscription-id"]).toBe(response.result!.id);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("delivers one signed event at a time and advances the cursor once each resolves", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const { call, deliveries, answer, subscribe, subscribeParams } = yield* serve;
    const { response } = yield* subscribe({ ttlMs: 600_000 });
    const subscribed = response.result!;
    const refresh = (params: Record<string, unknown> = {}) =>
      call("events/subscribe", subscribeParams({ ttlMs: 600_000, ...params })).pipe(
        Effect.map((refreshed) => refreshed.result!),
      );

    yield* hub.publish(settled("a"));
    yield* hub.publish(settled("b"));
    const first = yield* Queue.take(deliveries);
    expect(first.body).toMatchObject({ data: { id: "a" }, name: "thread.run_settled" });
    expect(first.headers["webhook-id"]).toBe(first.body.eventId);
    expect(first.headers["x-mcp-subscription-id"]).toBe(subscribed.id);
    expect(yield* signedBy(secret, first.headers, first.raw)).toBe(true);
    yield* answer(first, 500);
    // Unresolved, so the refresh still reports where the subscription started.
    expect(yield* refresh()).toMatchObject({
      id: subscribed.id,
      cursor: subscribed.cursor,
      deliveryStatus: { active: true, lastError: "http_5xx" },
    });

    // "b" waits for "a": the next POST is its retry, which keeps its webhook-id with a fresh
    // timestamp and signature.
    yield* TestClock.adjust("30 seconds");
    const retry = yield* Queue.take(deliveries);
    expect(retry.body.data.id).toBe("a");
    expect(retry.headers["webhook-id"]).toBe(first.headers["webhook-id"]);
    expect(retry.headers["webhook-timestamp"]).not.toBe(first.headers["webhook-timestamp"]);
    expect(yield* signedBy(secret, retry.headers, retry.raw)).toBe(true);
    yield* answer(retry, 200);

    // Only after "a" resolved does "b" go out; a 410 gives it up without a retry.
    const second = yield* Queue.take(deliveries);
    expect(second.body.data.id).toBe("b");
    expect(yield* refresh()).toMatchObject({
      cursor: first.body.cursor,
      deliveryStatus: { lastError: null, lastDeliveryAt: expect.any(String) },
    });
    yield* answer(second, 410);
    // A new secret signs alongside the old one for a grace period.
    const rotated = "whsec_" + Buffer.alloc(32, 7).toString("base64");
    yield* refresh({
      delivery: { mode: "webhook", url: subscribeParams().delivery.url, secret: rotated },
    });
    yield* hub.publish(settled("c"));
    const third = yield* Queue.take(deliveries);
    expect(third.body.data.id).toBe("c");
    expect(yield* signedBy(secret, third.headers, third.raw)).toBe(true);
    expect(yield* signedBy(rotated, third.headers, third.raw)).toBe(true);
    expect(
      (yield* refresh({
        delivery: { mode: "webhook", url: subscribeParams().delivery.url, secret: rotated },
      })).cursor,
    ).toBe(second.body.cursor);
    yield* answer(third, 200);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("ends a webhook subscription with terminated when the client's session is revoked", () =>
  Effect.gen(function* () {
    const { deliveries, answer, subscribe, revoke } = yield* serve;
    yield* subscribe();
    yield* revoke;
    const terminated = yield* Queue.take(deliveries);
    expect(terminated.headers["webhook-id"]).toMatch(/^msg_terminated_/);
    expect(terminated.body).toMatchObject({ type: "terminated", error: { code: -32024 } });
    yield* answer(terminated, 200);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

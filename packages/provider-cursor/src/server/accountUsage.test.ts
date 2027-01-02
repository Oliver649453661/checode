import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@cheche/contracts";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as CursorAccountReader from "./CursorAccountReader.ts";
import * as CursorUsageAccounts from "./CursorUsageAccounts.ts";

import { makeCursorAccountUsageReader } from "./accountUsage.ts";
import {
  CURSOR_ACCOUNT_CACHE_FILE_NAME,
  decodeCursorAccountCaches,
  type CursorCredentialSource,
} from "./accountCache.ts";

interface DashboardRequest {
  readonly url: string;
  readonly init: RequestInit;
  readonly page: number;
  readonly headers: Headers;
}

const dashboard = (
  answer: (request: DashboardRequest) => Response | Promise<Response>,
  membership = { userId: 1, teamIds: [] as number[] },
) =>
  HttpClient.make((request, url, signal, fiber) =>
    Effect.tryPromise({
      try: async () => {
        const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        if (
          url.pathname === "/auth/exchange_user_api_key" &&
          request.headers.authorization?.startsWith("Bearer header.")
        ) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ accessToken: request.headers.authorization.slice(7) }),
          );
        }
        if (url.pathname.endsWith("/GetMe")) {
          return HttpClientResponse.fromWeb(request, Response.json({ userId: membership.userId }));
        }
        if (url.pathname.endsWith("/GetTeams")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ teams: membership.teamIds.map((id) => ({ id })) }),
          );
        }
        const response = await answer({
          url: url.toString(),
          init: { ...init, signal, body },
          page: JSON.parse(body).page,
          headers: new Headers(request.headers),
        });
        return HttpClientResponse.fromWeb(request, response);
      },
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        }),
    }),
  );

const readAccountUsage = (
  credentialSource: CursorCredentialSource,
  sinceMs: number,
  endDate: number,
  answer: (request: DashboardRequest) => Response | Promise<Response>,
  membership?: { userId: number; teamIds: number[] },
) =>
  makeCursorAccountUsageReader.pipe(
    Effect.flatMap((read) => read(credentialSource, sinceMs, endDate)),
    Effect.provideService(HttpClient.HttpClient, dashboard(answer, membership)),
  );

describe("Cursor account history", () => {
  it.effect(
    "reads paginated Cursor account history including headless calls with separate cache tokens",
    () =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo", exp: 4102444800 })).toString("base64url")}.signature`;
        const credential = { kind: "apiKey", apiKey: accessToken } as const;
        const pages: number[] = [];
        const signals: AbortSignal[] = [];
        const request = ({ url, init, headers, page }: DashboardRequest) => {
          assert.strictEqual(
            url,
            "https://api2.cursor.sh/aiserver.v1.DashboardService/GetFilteredUsageEvents",
          );
          assert.strictEqual(init.redirect, "error");
          assert.strictEqual(headers.get("connect-protocol-version"), "1");
          assert.strictEqual(headers.get("content-type"), "application/json");
          assert.strictEqual(headers.get("authorization"), `Bearer ${accessToken}`);
          const body = { page };
          pages.push(body.page);
          if (init.signal) signals.push(init.signal);
          return Response.json({
            totalUsageEventsCount: 1001,
            usageEventsDisplay: Array.from({ length: body.page === 1 ? 1000 : 1 }, (_, index) => ({
              timestamp: String(1780000000000 + ((body.page - 1) * 1000 + index) * 1000),
              model: "claude-sonnet-4-5",
              conversationId: `conversation-${body.page}`,
              isHeadless: body.page === 2,
              chargedCents: 0,
              tokenUsage: {
                inputTokens: 10,
                outputTokens: 5,
                cacheReadTokens: 30,
                cacheWriteTokens: 2,
                totalCents: 25,
              },
            })),
          });
        };
        const result = yield* readAccountUsage(credential, 0, 1781000000000, request);
        assert.isNull(result.error);
        assert.deepStrictEqual(pages, [1, 2]);
        assert.lengthOf(signals, 2);
        assert.notStrictEqual(signals[0], signals[1]);
        assert.strictEqual(result.records.length, 1001);
        assert.strictEqual(result.records.at(-1)?.sessionId, "conversation-2");
        assert.deepStrictEqual(result.records[0]?.totals, {
          uncachedInputTokens: 10,
          cachedInputTokens: 30,
          cacheCreationTokens: 2,
          outputTokens: 5,
          reasoningTokens: 0,
        });
        assert.strictEqual(result.records[0]?.reportedCostUsd, 0.25);
        assert.strictEqual(
          result.records[0]?.dedupeKey,
          "cursor-account:2188c26da759c4fae3aa0252fc6d725eff0922ef0b022551e6f0987d02bfab33:3149aaf8419ad6b66ef7330853d8fe85e6f2e9876e2ad5e85f88bee8c8d6d133:0",
        );
        assert.isFalse(result.accountKey?.includes("demo") ?? true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("includes each team's own-user history alongside personal history", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const scopes: unknown[] = [];
      const result = yield* readAccountUsage(
        { kind: "apiKey", apiKey: accessToken },
        0,
        1781000000000,
        async ({ init }) => {
          const body = JSON.parse(String(init.body));
          scopes.push([body.teamId, body.userId]);
          const team = body.teamId !== undefined;
          return Response.json({
            totalUsageEventsCount: 1,
            usageEventsDisplay: [
              {
                timestamp: "1780000000000",
                model: "gpt-5",
                conversationId: "same-conversation",
                tokenUsage: { cacheReadTokens: team ? 5_000_000 : 10 },
              },
            ],
          });
        },
        { userId: 42, teamIds: [7, 8, 7] },
      );
      assert.isNull(result.error);
      assert.deepStrictEqual(scopes, [
        [undefined, undefined],
        [7, 42],
        [8, 42],
      ]);
      assert.strictEqual(
        result.records.reduce((sum, row) => sum + row.totals.cachedInputTokens, 0),
        10_000_010,
      );
      assert.strictEqual(new Set(result.records.map((row) => row.dedupeKey)).size, 3);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reuses discovery for 5 minutes, invalidates rejected auth, and isolates API keys",
    () =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
        const requests: string[] = [];
        let rejected = false;
        const client = dashboard(
          () => (rejected ? new Response(null, { status: 401 }) : Response.json({})),
          { userId: 42, teamIds: [7] },
        ).pipe(
          HttpClient.mapRequest((request) => {
            requests.push(request.url.split("/").at(-1)!);
            return request;
          }),
        );
        yield* Effect.gen(function* () {
          const reader = yield* CursorAccountReader.CursorAccountReader;
          const credential = { kind: "apiKey", apiKey: accessToken } as const;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          requests.length = 0;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          assert.deepStrictEqual(requests, ["GetFilteredUsageEvents", "GetFilteredUsageEvents"]);
          rejected = true;
          assert.isNotNull((yield* reader.read(credential, 0, 1781000000000)).error);
          rejected = false;
          requests.length = 0;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          assert.include(requests, "GetTeams");
          requests.length = 0;
          yield* TestClock.adjust("5 minutes");
          yield* reader.read(credential, 0, 1781000000000);
          assert.include(requests, "GetTeams");
          requests.length = 0;
          yield* reader.read({ ...credential, apiKey: accessToken + "other" }, 0, 1781000000000);
          assert.include(requests, "GetTeams");
        }).pipe(
          Effect.provide(
            CursorAccountReader.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("accepts confirmed empty Cursor usage but rejects error envelopes", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const credential = { kind: "apiKey", apiKey: accessToken } as const;
      for (const body of [
        {},
        { totalUsageEventsCount: 0 },
        { totalUsageEventsCount: 0, usageEventsDisplay: [] },
      ]) {
        const result = yield* readAccountUsage(credential, 0, 1781000000000, async () =>
          Response.json(body),
        );
        assert.isNull(result.error);
        assert.deepStrictEqual(result.records, []);
        assert.isFalse(result.missing);
      }
      for (const body of [
        { error: "upstream error" },
        { detail: "unknown error envelope" },
        { totalUsageEventsCount: 0, error: "upstream error" },
        null,
        [],
        "invalid",
        0,
      ]) {
        const result = yield* readAccountUsage(credential, 0, 1781000000000, async () =>
          Response.json(body),
        );
        assert.isNotNull(result.error);
        assert.deepStrictEqual(result.records, []);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "does not present truncated Cursor account pages or authentication failures as complete history",
    () =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo", exp: 4102444800 })).toString("base64url")}.signature`;
        const credential = { kind: "apiKey", apiKey: accessToken } as const;
        const event = {
          timestamp: "1780000000000",
          model: "gpt-5",
          tokenUsage: { inputTokens: 1 },
        };
        for (const listedOnReread of [false, true]) {
          let requests = 0;
          const read = yield* Effect.forkChild(
            readAccountUsage(credential, 0, 1781000000000, () =>
              Response.json({
                totalUsageEventsCount: 2,
                usageEventsDisplay: ++requests > 1 && listedOnReread ? [event, event] : [event],
              }),
            ),
          );
          yield* TestClock.adjust("2 seconds");
          const result = yield* Fiber.join(read);
          assert.strictEqual(requests, 2);
          assert.strictEqual(result.error === null, listedOnReread);
          assert.lengthOf(result.records, listedOnReread ? 2 : 0);
        }
        const denied = yield* readAccountUsage(
          credential,
          0,
          1781000000000,
          async () => new Response(accessToken, { status: 401 }),
        );
        assert.isNotNull(denied.error);
        assert.isFalse(denied.error?.includes(accessToken) ?? true);
        assert.deepStrictEqual(denied.records, []);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("readCursorAccountUsage", () => {
  it.effect("reads an API key's account history through Cursor's API", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const requests: Array<readonly [string, string | null]> = [];
      const result = yield* readAccountUsage(
        { kind: "apiKey", apiKey: "api-key" },
        0,
        1781000000000,
        ({ url, headers }) => {
          requests.push([url, headers.get("authorization")]);
          return url.endsWith("/auth/exchange_user_api_key")
            ? Response.json({ accessToken })
            : Response.json({
                totalUsageEventsCount: 1,
                usageEventsDisplay: [
                  { timestamp: "1780000000000", model: "gpt-5", tokenUsage: { outputTokens: 4 } },
                ],
              });
        },
      );
      assert.isNull(result.error);
      assert.deepStrictEqual(requests, [
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetFilteredUsageEvents",
          `Bearer ${accessToken}`,
        ],
      ]);
      assert.strictEqual(result.records[0]?.totals.outputTokens, 4);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("stops waiting for an API key exchange that never answers", () =>
    Effect.gen(function* () {
      const read = yield* Effect.forkChild(
        readAccountUsage(
          { kind: "apiKey", apiKey: "api-key" },
          0,
          1781000000000,
          () => new Promise<Response>(() => {}),
        ),
      );
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(read);
      assert.strictEqual(result.error, "Cursor account usage could not be read.");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reads concurrent pages in order with bounded concurrency", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      let inFlight = 0;
      let mostInFlight = 0;
      const client = dashboard(
        async ({ page }) => {
          inFlight++;
          mostInFlight = Math.max(mostInFlight, inFlight);
          for (let turn = page; turn < 9; turn++) await Promise.resolve();
          inFlight--;
          return Response.json({
            totalUsageEventsCount: 8001,
            usageEventsDisplay: Array.from({ length: page === 9 ? 1 : 1000 }, (_, index) => ({
              timestamp: String(1780000000000 + (page - 1) * 1000 + index),
              model: "gpt-5",
              tokenUsage: { inputTokens: 1 },
            })),
          });
        },
        { userId: 42, teamIds: [] },
      );
      const result = yield* makeCursorAccountUsageReader.pipe(
        Effect.flatMap((reader) =>
          reader({ kind: "apiKey", apiKey: accessToken }, 0, 1781000000000),
        ),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.isNull(result.error);
      assert.strictEqual(mostInFlight, 6);
      assert.deepStrictEqual(
        result.records.map((record) => record.timestampMs),
        Array.from({ length: 8001 }, (_, index) => 1780000000000 + index),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("debounces catch-up cache persistence and prunes removed credential keys", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(4 * 86_400_000);
      let [reads, writes] = [0, 0];
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const read: CursorAccountReader.CursorAccountReader["Service"]["read"] = ({ apiKey }) =>
        Effect.sync(() =>
          ++reads === 1
            ? { accountKey: null, missing: false, error: "timeout", records: [] }
            : { accountKey: `acct:${apiKey}`, missing: false, error: null, records: [] },
        );
      const countingFs = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) => {
          if (to.endsWith(CURSOR_ACCOUNT_CACHE_FILE_NAME)) writes += 1;
          return fs.rename(from, to);
        },
      });
      const layer = CursorUsageAccounts.layer.pipe(
        Layer.provideMerge(TestProviderHost.layer()),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(CursorAccountReader.CursorAccountReader, { read }),
            countingFs,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const accounts = yield* CursorUsageAccounts.CursorUsageAccounts;
        const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
        const scan = (CURSOR_API_KEY: string) =>
          accounts.scan({
            instances: [
              { instanceId: ProviderInstanceId.make("c"), environment: { CURSOR_API_KEY } },
            ],
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
          });
        yield* scan("key-a");
        yield* TestClock.adjust("61 seconds");
        yield* scan("key-a");
        yield* TestClock.adjust("1999 millis");
        assert.deepStrictEqual([reads, writes], [3, 0]);
        yield* TestClock.adjust("1 millis");
        yield* accounts.awaitPersisted;
        assert.strictEqual(writes, 1);
        yield* scan("key-b");
        yield* accounts.awaitPersisted;
        const cache = JSON.parse(
          yield* fs.readFileString(path.join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME)),
        );
        assert.deepStrictEqual(
          [...decodeCursorAccountCaches(cache).values()].map((c) => c.accountKey),
          ["acct:key-b"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

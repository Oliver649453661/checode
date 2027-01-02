// @effect-diagnostics nodeBuiltinImport:off - seeds and grows real transcript trees on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  SecretProviderId,
  UsageDay,
  type UsageSummary,
  type UsageSummaryInput,
} from "@cheche/contracts";
import { totalTokens } from "@cheche/provider-core/server/usage";
import * as CursorAccountReader from "@cheche/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@cheche/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@cheche/provider-muse/server";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  HttpClient,
  type HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";
import * as UsageService from "./UsageService.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const jsonl = (lines: readonly unknown[]) => lines.map((l) => encodeJson(l)).join("\n") + "\n";
const totalOutputTokens = (s: { buckets: readonly { totals: { outputTokens: number } }[] }) =>
  s.buckets.reduce((sum, b) => sum + b.totals.outputTokens, 0);
const totalCost = (s: UsageSummary) => s.buckets.reduce((sum, b) => sum + b.costUsd, 0);
const claudeLine = (
  id: number,
  outputTokens: number,
  model = "claude-fable-5",
  sessionId = "session-1",
  timestamp = "2026-08-01T10:00:00Z",
) =>
  encodeJson({
    type: "assistant",
    timestamp,
    requestId: `req_${id}`,
    sessionId,
    message: { id: `msg_${id}`, model, usage: { input_tokens: 10, output_tokens: outputTokens } },
  }) + "\n";
const claudeCopy = (usage: Readonly<Record<string, number>>) =>
  encodeJson({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: "req_1",
    sessionId: "session-1",
    message: { id: "msg_1", model: "claude-fable-5", usage },
  }) + "\n";

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};
const HOURLY: UsageSummaryInput = {
  ...WINDOW,
  resolution: "hour",
  sinceTime: "2026-08-01T09:00:00Z",
  untilTime: "2026-08-01T11:00:00Z",
};
const PARTIAL_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 1097,
  cache_read_input_tokens: 67934,
  output_tokens: 3,
};
const COMPLETE_USAGE = { ...PARTIAL_USAGE, output_tokens: 264 };
const COPY_RATES = {
  "claude-fable-5": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 1.25e-5,
  },
};
const COMPLETE_COST_USD = 2 * 1e-5 + 67934 * 1e-6 + 1097 * 1.25e-5 + 264 * 5e-5;
const ASTRA_RATES = {
  "gpt-6-astra": {
    input_cost_per_token: 0,
    output_cost_per_token: 1,
    input_cost_per_token_priority: 0,
    output_cost_per_token_priority: 2,
    input_cost_per_token_ultrafast: 0,
    output_cost_per_token_ultrafast: 6,
  },
};
const OLD_MTIME = Date.parse("2026-08-01T10:00:00Z") / 1000;
const seedOldTranscript = async (file: string, id: number, tokens: number, model?: string) => {
  await NodeFSP.writeFile(file, claudeLine(id, tokens, model));
  await NodeFSP.utimes(file, OLD_MTIME, OLD_MTIME);
};
const withDefaultInstances = <S extends { readonly providerInstances: object }>(
  s: S,
  ...drivers: ReadonlyArray<string>
): S => ({
  ...s,
  providerInstances: {
    ...Object.fromEntries(
      drivers.map((d) => [ProviderInstanceId.make(d), { driver: ProviderDriverKind.make(d) }]),
    ),
    ...s.providerInstances,
  },
});
const grantUsageAccess = (
  s: Parameters<typeof ServerSettings.layerTest>[0],
): Parameters<typeof ServerSettings.layerTest>[0] => {
  if (s?.providerInstances === undefined) return s;
  type InstanceMap = NonNullable<
    NonNullable<Parameters<typeof ServerSettings.layerTest>[0]>["providerInstances"]
  >;
  const providerInstances: Record<ProviderInstanceId, InstanceMap[ProviderInstanceId]> = {};
  for (const [id, inst] of Object.entries(s.providerInstances)) {
    providerInstances[ProviderInstanceId.make(id)] = {
      enabled: true,
      usageAccess: "allowed",
      ...inst,
    };
  }
  return { ...s, providerInstances };
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: NodePath.join(home, "claude") },
        },
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { homePath: NodePath.join(home, "codex") },
        },
      },
    },
  };
});

const layerCursorUsageAccounts = <E, R>(
  reader: Layer.Layer<CursorAccountReader.CursorAccountReader, E, R>,
) => Layer.fresh(CursorUsageAccounts.layer).pipe(Layer.provide(reader));
const makeWithCursor = (read: CursorAccountReader.CursorAccountReader["Service"]["read"]) =>
  Effect.gen(function* () {
    const ctx = yield* Layer.build(
      layerCursorUsageAccounts(Layer.succeed(CursorAccountReader.CursorAccountReader, { read })),
    );
    const service = yield* UsageService.make.pipe(Effect.provideContext(ctx));
    return {
      ...service,
      awaitPersisted: Effect.andThen(
        service.awaitPersisted,
        Context.get(ctx, CursorUsageAccounts.CursorUsageAccounts).awaitPersisted,
      ),
    };
  });

const layerService = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly ratesDocument?: unknown;
  readonly ratesResponse?: (
    req: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}) =>
  layerCursorUsageAccounts(CursorAccountReader.layer).pipe(
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(
      Layer.succeed(MuseUsageHome.MuseUsageHome, {
        resolve: () => Effect.succeedSome(NodePath.join(input.home, "muse")),
      }),
    ),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(BackgroundPolicy.layer),
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, input.platform ?? "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "usage-test-host")),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(ServerSettings.layerTest(grantUsageAccess(input.settings))),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((req) =>
          (input.ratesResponse
            ? input.ratesResponse(req)
            : Effect.succeed(Response.json(input.ratesDocument ?? {}))
          ).pipe(Effect.map((r) => HttpClientResponse.fromWeb(req, r))),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        HOME: input.home,
        GROK_HOME: NodePath.join(input.home, "grok"),
        PI_CODING_AGENT_DIR: NodePath.join(input.home, "pi"),
        OPENCODE_DATA_DIR: NodePath.join(input.home, "opencode"),
        ANTIGRAVITY_DATA_DIR: NodePath.join(input.home, "antigravity"),
        XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
        APPDATA: NodePath.join(input.home, "config"),
        ...input.environment,
      }),
    ),
  );

const seedCodexHistory = (input: {
  id: string;
  sessionId?: string;
  options?: readonly { id: string; value: string | boolean }[];
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { id } = input;
    const selection = {
      instanceId: "codex",
      model: "gpt-6-astra",
      options: input.options ?? [{ id: "serviceTier", value: "priority" }],
    };
    const run = {
      id: `run-${id}`,
      activeAttemptId: `attempt-${id}`,
      status: "running",
      modelSelection: selection,
    };
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({ attempt_id: run.activeAttemptId, thread_id: `thread-${id}`, run_id: run.id, attempt_ordinal: 1, root_node_id: `node-${id}`, provider: "codex", provider_thread_id: `provider-thread-${id}`, provider_turn_id: `turn-${id}`, status: "completed", payload_json: encodeJson({ nativeThreadId: input.sessionId ?? "session" }) })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({ provider_turn_id: `turn-${id}`, thread_id: `thread-${id}`, provider_thread_id: `provider-thread-${id}`, node_id: `node-${id}`, run_attempt_id: run.activeAttemptId, ordinal: 1, status: "completed", payload_json: encodeJson({ nativeTurnRef: { driver: "codex", nativeId: id, strength: "strong" } }) })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({ run_id: run.id, thread_id: `thread-${id}`, ordinal: 1, provider: "codex", provider_thread_id: `provider-thread-${id}`, status: "completed", requested_at: "2026-08-01T10:00:00Z", payload_json: encodeJson({ ...run, status: "completed", modelSelection: { ...selection, options: [] } }) })}`;
    const changed = { ...selection, options: [{ id: "serviceTier", value: "ultrafast" }] };
    for (const [i, payload] of [
      { ...run, activeAttemptId: "earlier", modelSelection: changed },
      { ...run, status: "queued", modelSelection: changed },
      run,
      { ...run, modelSelection: changed },
    ].entries()) {
      yield* sql`INSERT INTO orchestration_events ${sql.insert({ event_id: `event-${id}-${i}`, aggregate_kind: "thread", stream_id: `thread-${id}`, stream_version: i + 1, event_type: "run.updated", occurred_at: "2026-08-01T10:00:00Z", actor_kind: "system", metadata_json: "{}", application_event_version: 2, payload_json: encodeJson(payload) })}`;
    }
  });

describe("Codex usage history", () => {
  it.effect("resolves each attempt from its first running selection", () =>
    Effect.gen(function* () {
      yield* seedCodexHistory({ id: "fast" });
      yield* seedCodexHistory({
        id: "ultrafast",
        options: [{ id: "serviceTier", value: "ultrafast" }],
      });
      yield* seedCodexHistory({ id: "legacy-option", options: [{ id: "fastMode", value: true }] });
      yield* seedCodexHistory({ id: "standard", options: [] });
      const requests = ["fast", "ultrafast", "legacy-option", "standard", "fast"].map(
        (nativeTurnId) => ({ sessionId: "session", nativeTurnId, model: "gpt-6-astra" }),
      );
      const resolved = yield* (yield* CodexUsageHistory.CodexUsageHistory).resolve(requests);
      assert.deepStrictEqual(
        requests.map((r) => resolved.get(r)),
        ["fast", "ultrafast", "fast", "standard", "fast"],
      );
    }).pipe(Effect.provide(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
  );
});

describe("UsageService", () => {
  it.effect(
    "counts compressed Codex rollouts, repairs initial tiers after retry, and keeps native tiers",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const usage = (output_tokens: number, timestamp = "2026-08-01T10:00:00Z") => ({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10, output_tokens } },
          },
        });
        const compressedPath = NodePath.join(sessions, "compressed.jsonl.zst");
        const compressed = jsonl([
          { type: "session_meta", payload: { id: "compressed-session" } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          usage(23),
        ]);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(sessions, "plain.jsonl"),
            jsonl([
              { type: "session_meta", payload: { id: "plain-session" } },
              { type: "turn_context", payload: { model: "gpt-6-astra" } },
              usage(17),
            ]),
          );
          await NodeFSP.writeFile(compressedPath, NodeZlib.zstdCompressSync(compressed));
        });
        yield* Effect.gen(function* () {
          const s = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(WINDOW)), 40);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(sessions, "copy.jsonl"), compressed),
          );
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(WINDOW)), 40);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              compressedPath,
              NodeZlib.zstdCompressSync(
                compressed + encodeJson(usage(31, "2026-08-01T10:00:05Z")) + "\n",
              ),
            ),
          );
          const rewritten = yield* s.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(rewritten), 71);
          yield* s.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.rm(compressedPath));
          assert.deepStrictEqual(
            (yield* (yield* UsageService.make).readSummary(WINDOW)).buckets,
            rewritten.buckets,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-compressed-codex", home, settings })),
        );

        const tierHome = NodePath.join(home, "codex-tier");
        const fastPath = NodePath.join(tierHome, "sessions", "fast.jsonl");
        const meta = (id: string) => ({
          type: "session_meta",
          payload: { id, model_provider: "openai" },
        });
        const ctx = (turn_id?: string) => ({
          type: "turn_context",
          payload: { model: "gpt-6-astra", turn_id },
        });
        const u0 = (output_tokens: number) => ({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:00Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 0, output_tokens } },
          },
        });
        const tier = (service_tier?: string) => ({
          type: "event_msg",
          payload: { type: "thread_settings_applied", thread_settings: { service_tier } },
        });
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(fastPath), { recursive: true });
          await NodeFSP.writeFile(
            fastPath,
            jsonl([meta("fast-session"), ctx("fast-turn"), u0(1)]) + encodeJson(u0(2)),
          );
          await NodeFSP.writeFile(
            NodePath.join(tierHome, "sessions", "ultra.jsonl"),
            jsonl([meta("ultra-session"), ctx("ultra-turn"), u0(4)]),
          );
        });
        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          assert.strictEqual(totalCost(yield* first.readSummary(WINDOW)), 7);
          yield* first.awaitPersisted;
          yield* seedCodexHistory({ id: "fast-turn", sessionId: "fast-session" });
          yield* seedCodexHistory({
            id: "ultra-turn",
            sessionId: "ultra-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
          const pending = yield* UsageService.make;
          assert.strictEqual(totalCost(yield* pending.readSummary(WINDOW)), 7);
          yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
          assert.strictEqual(totalCost(yield* pending.readSummary(WINDOW)), 30);
          yield* pending.awaitPersisted;
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              "\n" +
                jsonl([
                  ctx(),
                  u0(3),
                  ctx("unretained"),
                  u0(4),
                  ctx("native"),
                  tier(),
                  u0(5),
                  tier("priority"),
                  u0(7),
                ]),
            ),
          );
          assert.strictEqual(totalCost(yield* pending.readSummary(WINDOW)), 56);
          yield* pending.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.rm(fastPath));
          yield* sql`DELETE FROM orchestration_events`;
          assert.strictEqual(totalCost(yield* (yield* UsageService.make).readSummary(WINDOW)), 56);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-initial-tier",
              home,
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    config: { homePath: tierHome },
                  },
                },
              },
              ratesDocument: ASTRA_RATES,
            }),
          ),
        );
      }),
  );

  it.effect("reads Pi forks and Muse subagent copies once and prices automated reviews", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const piDir = NodePath.join(home, "pi", "sessions", "project");
      const piUsage = {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 3,
        reasoning: 2,
        totalTokens: 38,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
      };
      const parent = {
        type: "message",
        id: "a123abcd",
        parentId: null,
        timestamp: "2026-08-01T10:00:00Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "req",
          responseModel: "actual-model",
          usage: piUsage,
        },
      };
      const aux = {
        type: "compaction",
        id: "compact",
        timestamp: "2026-08-01T11:00:00Z",
        usage: piUsage,
      };
      const museDir = NodePath.join(home, "muse", "sessions", "2026", "08", "01", "parent");
      const museChild = NodePath.join(museDir, "subagent", "child");
      const mEntry = (id: string, sid = "parent", ts = "2026-08-01T00:00:00Z") => ({
        schema_version: 1,
        record_type: "event",
        payload_type: "runtime.session",
        payload_schema_version: 1,
        id,
        recorded_at: Date.parse(ts) * 1000 + 999,
        stream: { kind: "session", id: sid },
        payload: {
          source_run_record_id: id,
          event: {
            kind: "model_completed",
            model: "muse-unknown",
            usage: {
              input_tokens: 100,
              cached_tokens: 60,
              cache_read_tokens: 60,
              cache_write_tokens: 10,
              output_tokens: 20,
              reasoning_tokens: 8,
            },
          },
        },
      });
      const mParent = mEntry("inf-1");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(piDir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(piDir, "parent.jsonl"),
          jsonl([
            { type: "session", id: "parent" },
            parent,
            aux,
            {
              type: "usage",
              id: "warm",
              timestamp: "2026-08-01T12:00:00Z",
              kind: "cache_warm",
              provider: "openai",
              model: "actual-model",
              usage: { ...piUsage, cost: { ...piUsage.cost, total: 0 } },
            },
          ]),
        );
        await NodeFSP.writeFile(
          NodePath.join(piDir, "fork.jsonl"),
          jsonl([
            { type: "session", id: "fork", parentSession: NodePath.join(piDir, "parent.jsonl") },
            { ...parent, parentId: "relinked" },
            aux,
            { type: "get_session_stats", usage: { ...piUsage, cost: { total: 1000 } } },
          ]),
        );
        await NodeFSP.mkdir(museChild, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(museDir, "session.jsonl"),
          jsonl([mParent, mParent, mEntry("before", "parent", "2026-07-31T23:59:59.999Z")]) +
            "{broken}\n",
        );
        await NodeFSP.writeFile(
          NodePath.join(museChild, "session.jsonl"),
          jsonl([
            { ...mParent, id: "copy", stream: { kind: "session", id: "child" } },
            {
              ...mEntry("rev", "child"),
              payload_schema_version: 3,
              payload: {
                event: {
                  kind: "automated_review_completed",
                  model: { model_id: "priced-model" },
                  usage: {
                    input_tokens: 100,
                    cached_input_tokens: 60,
                    output_tokens: 20,
                    reasoning_tokens: 8,
                  },
                },
              },
            },
          ]),
        );
      });
      yield* Effect.gen(function* () {
        const s = yield* (yield* UsageService.make).readSummary({
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-08-01"),
          untilDay: UsageDay.make("2026-08-01"),
          awaitRefresh: true,
        });
        const pi = s.buckets.filter((b) => b.provider === "pi");
        assert.strictEqual(
          pi.reduce((t, b) => t + b.costUsd, 0),
          40,
        );
        assert.strictEqual(
          pi.find((b) => b.model === "openai/actual-model")?.costSource,
          "modelPriced",
        );
        const muse = s.buckets.filter((b) => b.provider === "muse");
        assert.strictEqual(
          muse.reduce((t, b) => t + b.records, 0),
          2,
        );
        assert.closeTo(
          muse.find((b) => b.model === "priced-model")?.costUsd ?? NaN,
          0.000172,
          1e-12,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-pi-muse",
            home,
            settings: withDefaultInstances(settings, "pi", "muse"),
            ratesDocument: {
              "actual-model": {
                input_cost_per_token: 1,
                output_cost_per_token: 4,
                cache_read_input_token_cost: 0.1,
                cache_creation_input_token_cost: 2,
              },
              "priced-model": {
                input_cost_per_token: 0.000002,
                output_cost_per_token: 0.000004,
                cache_read_input_token_cost: 0.0000002,
                cache_creation_input_token_cost: 0.0000002,
              },
            },
          }),
        ),
      );
    }),
  );

  it.effect(
    "isolates unresolved Cursor secrets, OpenCode vs Cursor desktop, and denied Antigravity profiles",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const now = Date.parse("2026-08-02T12:00:00Z");
        yield* TestClock.setTime(now);
        const cursorPrefix = "usage-cursor-unresolved";
        yield* Effect.gen(function* () {
          const first = yield* makeWithCursor(() =>
            Effect.succeed({
              accountKey: "a",
              missing: false,
              error: null,
              records: [
                {
                  provider: "cursor",
                  timestampMs: now - 3 * 3600000,
                  model: "claude-fable-5",
                  sessionId: "s",
                  totals: {
                    uncachedInputTokens: 0,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 7,
                    reasoningTokens: 0,
                  },
                  reportedCostUsd: null,
                  speed: "standard",
                  dedupeKey: "e",
                },
              ],
            }),
          );
          assert.isTrue(
            (yield* first.readSummary({ ...WINDOW, awaitRefresh: true })).buckets.some(
              (b) => b.provider === "cursor",
            ),
          );
          yield* first.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: cursorPrefix,
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited" },
            }),
          ),
        );
        const unresolved = withDefaultInstances(settings, "cursor");
        const restored = yield* (yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: cursorPrefix,
              home,
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited" },
              settings: {
                ...unresolved,
                providerInstances: {
                  ...unresolved.providerInstances,
                  [ProviderInstanceId.make("cursor")]: {
                    driver: ProviderDriverKind.make("cursor"),
                    environment: [
                      {
                        name: "CURSOR_API_KEY",
                        value: { provider: SecretProviderId.make("p"), reference: "op://p/c/k" },
                        sensitive: true,
                      },
                    ],
                  },
                },
              },
            }),
          ),
        )).readSummary({ ...WINDOW, provisional: true });
        assert.isFalse(restored.buckets.some((b) => b.provider === "cursor"));

        const ocDir = NodePath.join(home, "opencode", "storage", "message", "session-1");
        const agPrefix = "usage-antigravity-denied";
        const agConv = NodePath.join(
          home,
          agPrefix,
          "userdata",
          "providers",
          "antigravity",
          "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
          "antigravity-acp",
          "conversations",
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(ocDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(ocDir, "msg_1.json"),
            encodeJson({
              id: "msg_1",
              sessionID: "session-1",
              role: "assistant",
              modelID: "m",
              time: { created: Date.parse("2026-08-01T10:00:00Z") },
              tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 20, write: 3 } },
            }),
          );
          await NodeFSP.mkdir(agConv, { recursive: true });
          const db = new NodeSqlite.DatabaseSync(NodePath.join(agConv, "profile.db"));
          try {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              new Uint8Array([
                0x4a,
                4,
                0x10,
                100,
                0x18,
                7,
                ...Buffer.from("420608a087b7d306", "hex"),
              ]),
            );
          } finally {
            db.close();
          }
        });
        const summary = yield* (yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: agPrefix,
              home,
              settings: {
                ...withDefaultInstances(settings, "opencode", "cursor"),
                providerInstances: {
                  ...withDefaultInstances(settings, "opencode", "cursor").providerInstances,
                  [ProviderInstanceId.make("antigravity")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    usageAccess: "denied" as const,
                  },
                  [ProviderInstanceId.make("antigravity-work")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                  },
                },
              },
            }),
          ),
        )).readSummary(WINDOW);
        assert.strictEqual(summary.buckets[0]?.provider, "opencode");
        assert.isFalse(
          summary.buckets.some((b) => b.provider === "cursor" || b.provider === "antigravity"),
        );
      }),
  );

  it.effect("enforces access prompts, shared/aliased dedupe, home precedence, and refresh", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const codexHome = NodePath.join(home, "codex-account");
      const alias = NodePath.join(home, "codex-alias");
      const configured = NodePath.join(home, "configured");
      const envHome = NodePath.join(home, "env-home");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.mkdir(NodePath.join(codexHome, "sessions"), { recursive: true });
        await NodeFSP.symlink(codexHome, alias, "junction");
        await NodeFSP.writeFile(
          NodePath.join(codexHome, "sessions", "rollout.jsonl"),
          jsonl([
            { type: "session_meta", payload: { id: "s" } },
            { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 10, output_tokens: 11 } },
              },
            },
          ]),
        );
        for (const [i, root] of [configured, envHome].entries()) {
          await NodeFSP.mkdir(NodePath.join(root, "projects"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(root, "projects", "s.jsonl"),
            claudeLine(i + 2, i + 7),
          );
        }
      });
      yield* Effect.gen(function* () {
        const cfg = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make;
        const s1 = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(s1), 18);
        assert.strictEqual(
          s1.sources.filter((s) => s.status === "ok" && s.fingerprint.provider === "codex").length,
          1,
        );

        const setClaude = (inst: ProviderInstanceConfig) =>
          Effect.flatMap(cfg.getSettings, (cur) =>
            cfg.updateSettings({
              providerInstances: {
                ...cur.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: inst,
              },
            }),
          );
        yield* setClaude({
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          usageAccess: "allowed",
          config: { homePath: "" },
          environment: [{ name: "CLAUDE_CONFIG_DIR", value: envHome, sensitive: false }],
        });
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 19);
        yield* setClaude({
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: { homePath: NodePath.join(home, "claude") },
        });
        assert.strictEqual((yield* service.readSummary(WINDOW)).accessRequests?.length, 1);
        yield* setClaude({
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          usageAccess: "denied",
          config: { homePath: NodePath.join(home, "claude") },
        });
        const denied = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(
          [denied.buckets.some((b) => b.provider === "claude"), denied.accessRequests],
          [false, []],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-accounts",
            home,
            environment: { CLAUDE_CONFIG_DIR: NodePath.join(home, "host-ignored") },
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: configured },
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: envHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-work")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { shadowHomePath: NodePath.join(home, "shadow") },
                  environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-alias")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: alias },
                },
              },
            },
          }),
        ),
      );
    }),
  );

  it.effect(
    "filters models before aliases, reprices overrides, matches rollups, and handles provisional reads",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            transcript,
            claudeLine(1, 3, "orbit-1", "mixed") +
              claudeLine(2, 5, "orbit-2", "mixed") +
              claudeLine(3, 7, "drift-9", "mixed") +
              claudeLine(4, 11, "drift-9", "excluded"),
          ),
        );
        const include = {
          include: [
            { provider: "claude", model: "orbit-1" },
            { model: "orbit-2" },
            { provider: "codex", model: "drift-9" },
          ],
        };
        yield* Effect.gen(function* () {
          const cfg = yield* ServerSettings.ServerSettingsService;
          const s = yield* UsageService.make;
          const [unfiltered, included, reordered, excluded, hourly] = yield* Effect.all(
            [
              s.readSummary(WINDOW),
              s.readSummary({ ...WINDOW, modelFilter: include }),
              s.readSummary({
                ...WINDOW,
                modelFilter: { include: [...include.include].reverse() },
              }),
              s.readSummary({ ...WINDOW, modelFilter: { exclude: [{ model: "drift-9" }] } }),
              s.readSummary({ ...HOURLY, modelFilter: include }),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(
            [
              totalOutputTokens(unfiltered),
              totalOutputTokens(included),
              totalOutputTokens(excluded),
              totalOutputTokens(hourly),
            ],
            [26, 8, 8, 8],
          );
          assert.strictEqual(reordered, included);
          yield* s.awaitPersisted;
          yield* Effect.promise(() =>
            NodeFSP.appendFile(transcript, claudeLine(5, 4, "orbit-2", "mixed")),
          );
          const prov = yield* (yield* UsageService.make).readSummary({
            ...WINDOW,
            provisional: true,
          });
          assert.deepStrictEqual(
            [totalOutputTokens(prov), prov.sources[0]?.refreshing],
            [26, true],
          );
          yield* cfg.updateSettings({
            usagePriceOverrides: {
              "orbit-2": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
            },
          });
          const repriced = yield* s.readSummary({
            ...WINDOW,
            modelFilter: { include: [{ model: "orbit-2" }] },
          });
          assert.closeTo(totalCost(repriced), 20 * 2e-6 + 9 * 8e-6, 1e-12);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-filter-override",
              home,
              settings: { ...settings, usageModelAliases: { "drift-9": "orbit-1" } },
              ratesDocument: {
                "orbit-1": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-5 },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "reconciles Codex cumulative counts, merges partial Claude copies, and enforces retention",
    () =>
      Effect.gen(function* () {
        const { transcript, home, settings } = yield* setup;
        const now = Date.parse("2026-08-02T12:00:00Z");
        yield* TestClock.setTime(now);
        const partial = claudeCopy(PARTIAL_USAGE);
        const complete = claudeCopy(COMPLETE_USAGE);
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, partial));
        yield* Effect.gen(function* () {
          const s = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(WINDOW)), 3);
          yield* s.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, complete.trimEnd()));
          const tail = yield* (yield* UsageService.make).readSummary(WINDOW);
          assert.closeTo(totalCost(tail), COMPLETE_COST_USD, 1e-12);
          yield* Effect.promise(() => NodeFSP.writeFile(transcript, partial + claudeLine(2, 7)));
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(WINDOW)), 10);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({ prefix: "usage-copy", home, settings, ratesDocument: COPY_RATES }),
          ),
        );

        const retDir = NodePath.join(home, "ret");
        const retProj = NodePath.join(retDir, "projects");
        const files = [92, 93].map((d, i) => ({
          p: NodePath.join(retProj, `f${i}.jsonl`),
          ts: now - d * 86400000,
          c: claudeLine(i, 2 ** i).replace(
            "2026-08-01T10:00:00Z",
            DateTime.formatIso(DateTime.makeUnsafe(now - d * 86400000)),
          ),
        }));
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(retProj, { recursive: true });
          for (const f of files) {
            await NodeFSP.writeFile(f.p, f.c);
            await NodeFSP.utimes(f.p, f.ts / 1000, f.ts / 1000);
          }
        });
        yield* Effect.gen(function* () {
          const s = yield* UsageService.make;
          const wide = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(wide)), 3);
          yield* s.awaitPersisted;
          yield* Effect.promise(() => Promise.all(files.map((f) => NodeFSP.rm(f.p))));
          assert.strictEqual(
            totalOutputTokens(yield* (yield* UsageService.make).readSummary(wide)),
            1,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-retention",
              home,
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: retDir },
                  },
                },
              },
            }),
          ),
        );

        const codexDir = NodePath.join(home, "codex-rec", "sessions");
        const rollout = NodePath.join(codexDir, "r.jsonl");
        const counted = (i: number, o: number, ti: number, to: number) =>
          encodeJson({
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: { input_tokens: i, output_tokens: o, total_tokens: i + o },
                total_token_usage: { input_tokens: ti, output_tokens: to, total_tokens: ti + to },
              },
            },
          });
        const bad = counted(10, 2, 130, 28);
        const stale = counted(20, 5, 100, 20).replace(
          '"payload":',
          `"padding":${encodeJson("x".repeat(9 * 1024 * 1024))},"payload":`,
        );
        const content = [
          encodeJson({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
          counted(100, 20, 100, 20),
          stale,
          bad,
        ].join("\n");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(codexDir, { recursive: true });
          await NodeFSP.writeFile(rollout, content);
        });
        yield* Effect.gen(function* () {
          const s = yield* UsageService.make;
          const first = yield* s.readSummary(WINDOW);
          assert.deepStrictEqual(
            [totalOutputTokens(first), first.sources[0]?.malformedRecords],
            [20, 1],
          );
          yield* Effect.promise(async () => {
            const st = await NodeFSP.stat(rollout);
            await NodeFSP.writeFile(rollout, content.replace(bad, counted(30, 8, 130, 28)));
            await NodeFSP.utimes(rollout, st.atime, st.mtimeMs / 1000 + 1);
          });
          const fixed = yield* s.readSummary(WINDOW);
          assert.deepStrictEqual(
            [totalOutputTokens(fixed), fixed.sources[0]?.malformedRecords],
            [28, 0],
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-codex-rec",
              home,
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    config: { homePath: NodePath.join(home, "codex-rec") },
                  },
                },
              },
              ratesDocument: ASTRA_RATES,
            }),
          ),
        );
      }),
  );

  it.effect.each([4, 14])(
    "upgrades v%s cache, keeps deleted rollouts, and merges v20/v21 changes",
    (version) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rollout = (id: string, o: number) =>
          jsonl([
            { type: "session_meta", payload: { id } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              payload: {
                type: "thread_settings_applied",
                thread_settings: { service_tier: "ultrafast" },
              },
            },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: { input_tokens: 0, output_tokens: o },
                  total_token_usage: { input_tokens: 100, output_tokens: o + 30 },
                },
              },
            },
          ]);
        const live = NodePath.join(sessions, "live.jsonl");
        const deleted = NodePath.join(sessions, "deleted.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(live, rollout("live", 10));
          await NodeFSP.writeFile(deleted, rollout("deleted", 20));
        });
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const legacyPath = NodePath.join(
            stateDir,
            version === 4 ? "usage-scan-cache.json" : `usage-scan-cache-v${version}.json`,
          );
          const first = yield* UsageService.make;
          yield* first.readSummary(WINDOW);
          yield* first.awaitPersisted;
          yield* Effect.promise(async () => {
            const livePath = await NodeFSP.realpath(live);
            const doc = decodeJson(await NodeFSP.readFile(cachePath, "utf8")) as {
              files: Record<string, { r: unknown[][]; mr: number; cs: Record<string, unknown> }>;
            };
            for (const [p, f] of Object.entries(doc.files)) {
              f.r = f.r.map((row) => [
                ...row.slice(0, 6),
                p === livePath ? 99 : row[6],
                ...row.slice(7, 10),
                version === 4 ? 0 : 1,
              ]);
              if (version === 4) delete f.cs.speed;
              if (version < 6) {
                delete f.cs.lastCumulativeUsage;
                delete f.cs.malformedRecords;
              }
              if (version >= 8 && p === livePath) {
                f.r = [];
                f.mr = 1;
                f.cs.malformedRecords = 1;
              }
            }
            await NodeFSP.rm(cachePath);
            await NodeFSP.writeFile(legacyPath, encodeJson({ ...doc, version }));
            await NodeFSP.rm(deleted);
          });
          const summary = yield* (yield* UsageService.make).readSummary(WINDOW);
          assert.deepStrictEqual(
            [totalOutputTokens(summary), totalCost(summary)],
            [30, 60 + 20 * (version === 4 ? 1 : 2)],
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({ prefix: "usage-upgrade", home, settings, ratesDocument: ASTRA_RATES }),
          ),
        );
      }),
  );

  it.effect(
    "persists incremental delta logs, handles malformed changes, refreshes rates in background, omits secrets, and supports ifRevision",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
        const { transcript, home, settings } = yield* setup;
        const paths = Array.from({ length: 16 }, (_, i) =>
          NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
        );
        yield* Effect.forEach(paths, (f, i) =>
          Effect.promise(() =>
            i === 0 ? seedOldTranscript(f, i, 1) : NodeFSP.writeFile(f, claudeLine(i, 1)),
          ),
        );
        const releaseFetch = yield* Deferred.make<void>();
        const fetchStarted = yield* Deferred.make<void>();
        let fetches = 0;
        const secret = "sk-ant-super-secret-usage-token";
        const piSessionDir = NodePath.join(home, "pi custom sessions");
        const richSettings = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("claudeAgent")]: {
              ...settings.providerInstances[ProviderInstanceId.make("claudeAgent")],
              environment: [{ name: "ANTHROPIC_API_KEY", value: secret, sensitive: true }],
            },
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              config: { launchArgs: `--session-dir "${piSessionDir}" --no-mcp` },
            },
          },
        };
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const s = yield* UsageService.make;
          const initial = yield* s.readSummary(WINDOW);
          assert.deepStrictEqual(
            [totalOutputTokens(initial), initial.pricing.status],
            [16, "fresh"],
          );
          assert.strictEqual(
            (yield* s.readSummary({ ...WINDOW, ifRevision: initial.revision })).notModified,
            true,
          );
          yield* s.awaitPersisted;
          const base = yield* Effect.promise(() => NodeFSP.stat(cachePath));
          const persisted = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(stateDir, "usage-summary-cache-v1.json"), "utf8"),
          );
          assert.notInclude(persisted, secret);
          assert.notInclude(persisted, "--no-mcp");
          assert.include(persisted, encodeJson(piSessionDir));

          yield* Effect.promise(() => NodeFSP.appendFile(paths[0]!, claudeLine(100, 9)));
          assert.strictEqual(totalOutputTokens(yield* s.readSummary(WINDOW)), 25);
          yield* s.awaitPersisted;
          assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(cachePath))).ino, base.ino);
          yield* Effect.promise(() => NodeFSP.writeFile(`${cachePath}.changes`, "{"));
          const badChanges = yield* (yield* UsageService.make).readSummary({
            ...WINDOW,
            provisional: true,
          });
          assert.deepStrictEqual(
            [totalOutputTokens(badChanges), badChanges.sources.some((x) => x.refreshing)],
            [25, false],
          );

          yield* TestClock.adjust(Duration.hours(25));
          assert.strictEqual((yield* s.readSummary(WINDOW)).pricing.status, "cached");
          yield* Deferred.await(fetchStarted);
          assert.strictEqual(
            (yield* s.readSummary({ ...WINDOW, maxStaleMs: 60_000 })).pricing.status,
            "cached",
          );
          yield* Deferred.succeed(releaseFetch, undefined);
          assert.strictEqual((yield* s.refreshRates).status, "fresh");
          assert.strictEqual(fetches, 2);

          const ratesPath = NodePath.join(stateDir, "usage-model-rates.json");
          yield* Effect.promise(async () =>
            NodeFSP.writeFile(
              ratesPath,
              JSON.stringify({
                fetchedAtMs: 0,
                document: {
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                },
              }),
            ),
          );
          const changedRev = yield* s.readSummary({ ...WINDOW, ifRevision: initial.revision });
          assert.notStrictEqual(changedRev.revision, initial.revision);
          void Clock.currentTimeMillis;
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-delta-bg-rev",
              home,
              settings: richSettings,
              ratesResponse: () =>
                ++fetches === 1
                  ? Effect.succeed(Response.json(COPY_RATES))
                  : Deferred.succeed(fetchStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFetch)),
                      Effect.as(
                        Response.json({
                          "claude-fable-5": {
                            input_cost_per_token: 2e-5,
                            output_cost_per_token: 1e-4,
                          },
                        }),
                      ),
                    ),
            }),
          ),
        );
      }),
  );

  it.effect(
    "interrupted caller does not strand matching usage requests and distinct maxStaleMs stay separate",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, home, settings } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const [fetching, release] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-interrupt-stale",
              home,
              settings,
              ratesResponse: () =>
                Deferred.succeed(fetching, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Response.json(COPY_RATES)),
                ),
            }),
          ),
        );
        const first = yield* Effect.forkChild(service.readSummary(WINDOW));
        yield* Deferred.await(fetching);
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
        yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 9)));
        yield* TestClock.adjust("10 seconds");
        const [relaxed, strict] = yield* Effect.all(
          [
            service.readSummary({ ...WINDOW, maxStaleMs: 60_000 }),
            service.readSummary({ ...WINDOW, maxStaleMs: 1_000 }),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual([totalOutputTokens(relaxed), totalOutputTokens(strict)], [5, 14]);
        assert.strictEqual(totalTokens(strict.buckets[0]!.totals), 34);
      }),
  );

  it.effect("refreshes unlisted rates in background, filters models, and isolates maxStaleMs", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-08-02T12:00:00Z");
      yield* TestClock.setTime(now);
      const { transcript, home, settings } = yield* setup;
      const agConv = NodePath.join(home, "antigravity", "conversations");
      const seedAg = (name: string, out: number) => {
        const db = new NodeSqlite.DatabaseSync(NodePath.join(agConv, name));
        try {
          db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          db.prepare("INSERT INTO steps VALUES (0, ?)").run(
            Buffer.from(`4a04100a18${out.toString(16).padStart(2, "0")}420608a087b7d306`, "hex"),
          );
        } finally {
          db.close();
        }
      };
      let fetches = 0;
      const mk = () => Deferred.makeUnsafe<void>();
      const [started, releaseFetch, releaseCursor] = [mk(), mk(), mk()];
      const nextRates = { ...COPY_RATES, "new-unlisted": COPY_RATES["claude-fable-5"] };
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const seed = [
          claudeLine(0, 5, "old-unlisted", "s0", "2026-07-20T10:00:00Z"),
          claudeLine(1, 5),
          claudeLine(2, 4, "tools/summaries"),
          claudeLine(3, 3, "antigravity-unknown"),
          claudeLine(4, 2, "antigravity-model-1234"),
        ].join("");
        yield* Effect.promise(async () => {
          for (const d of [agConv, stateDir]) await NodeFSP.mkdir(d, { recursive: true });
          await NodeFSP.writeFile(transcript, seed);
          await NodeFSP.writeFile(
            NodePath.join(stateDir, "usage-model-rates.json"),
            encodeJson({ fetchedAtMs: now - 7_200_000, document: COPY_RATES }),
          );
        });
        seedAg("first.db", 7);
        const service = yield* makeWithCursor(() =>
          Deferred.await(releaseCursor).pipe(
            Effect.as({ accountKey: "a", missing: false, error: "busy", records: [] }),
          ),
        );
        const read = (m?: number) =>
          service.readSummary(m === undefined ? WINDOW : { ...WINDOW, maxStaleMs: m });
        const ag = (s: UsageSummary) =>
          totalOutputTokens({ buckets: s.buckets.filter((b) => b.provider === "antigravity") });
        const cost = (s: UsageSummary) =>
          s.buckets.find((b) => b.model === "new-unlisted")?.costSource;
        const initial = yield* read();
        assert.deepStrictEqual([initial.pricing.status, fetches, ag(initial)], ["cached", 0, 7]);
        assert.isTrue(
          initial.sources.some((s) => s.fingerprint.provider === "cursor" && s.refreshing),
        );

        // Per-reader maxStaleMs stays independent even while Cursor is refreshing.
        seedAg("second.db", 9);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(ag(yield* read(60_000)), 7);
        assert.deepStrictEqual([ag(yield* read(1_000)), fetches], [16, 0]);

        // In-window unlisted model triggers non-blocking background rate refresh.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(transcript, claudeLine(5, 10, "new-unlisted")),
        );
        assert.strictEqual(cost(yield* read()), "unpriced");
        yield* Deferred.await(started);
        yield* Deferred.succeed(releaseFetch, undefined);
        assert.strictEqual((yield* service.refreshRates).status, "fresh");
        assert.deepStrictEqual([cost(yield* read()), fetches], ["modelPriced", 1]);
        yield* Deferred.succeed(releaseCursor, undefined);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-unlisted-maxstale",
            home,
            settings: withDefaultInstances(settings, "antigravity", "cursor"),
            environment: { CURSOR_API_KEY: "cursor-test-key" },
            ratesResponse: () => {
              fetches += 1;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFetch)),
                Effect.as(Response.json(nextRates)),
              );
            },
          }),
        ),
      );
    }),
  );
});

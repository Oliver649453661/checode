import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@cheche/contracts";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  encodeAntigravityUsageCacheChunks,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const seedDatabase = <E>(
  filename: string,
  seed: (db: {
    readonly exec: (statement: string) => Effect.Effect<unknown>;
    readonly run: (statement: string, params: ReadonlyArray<unknown>) => Effect.Effect<unknown>;
  }) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* seed({
        exec: (statement) => sql.unsafe(statement).pipe(Effect.orDie),
        run: (statement, params) => sql.unsafe(statement, params).pipe(Effect.orDie),
      });
    }),
  );

const tempDir = Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "usage-reader-test-",
  });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

const protoText = (field: number, value: string) => protoBytes(field, [...Buffer.from(value)]);
const createTables = <E>(db: { readonly exec: (statement: string) => Effect.Effect<unknown, E> }) =>
  db
    .exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)")
    .pipe(Effect.andThen(db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)")));
const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect("deduplicates generation and step usage while preserving retry model and buckets", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const stamp = protoNumber(1, 1780000000);
      const usage = [
        ...protoNumber(2, 100),
        ...protoNumber(3, 40),
        ...protoNumber(4, 5),
        ...protoNumber(5, 20),
        ...protoNumber(9, 10),
        ...protoText(11, "response-1"),
      ];
      const retry = [
        ...protoNumber(1, 1026),
        ...protoNumber(2, 12),
        ...protoNumber(3, 3),
        ...protoText(11, "retry-1"),
      ];
      yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(1, [
                ...protoBytes(4, usage),
                ...protoText(19, "Gemini 3 Pro"),
                ...protoBytes(9, protoBytes(4, stamp)),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array([
              ...protoBytes(9, usage),
              ...protoBytes(8, stamp),
              ...protoBytes(28, protoBytes(2, retry)),
            ]),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 2);
      const main = read.find((record) => record.model === "gemini-3-pro");
      assert.deepStrictEqual(main?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationTokens: 5,
        outputTokens: 40,
        reasoningTokens: 10,
      });
      assert.strictEqual(
        read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
        12,
      );
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches model-less steps to generations and prices effort/routing variants at base rates",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array(protoBytes(9, protoNumber(2, 10))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              5,
              new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              3,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "Gemini 3.8 Flash High"),
                  ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
                ]),
              ),
            ]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.deepStrictEqual(
          records(result).map((record) => [record.model, record.rateModel]),
          [
            ["gemini-3.7-flash-control", "gemini-3.7-flash"],
            ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
            ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ],
        );
        const table = parseRateTable({
          "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
          "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        });
        const priced = records(result).map((record) => priceUsage(table, record));
        assert.deepStrictEqual(
          priced.map((p) => p.costSource),
          Array(3).fill("modelPriced"),
        );
        assert.closeTo(priced[0]!.costUsd, 7.5e-6, 1e-12);
        assert.closeTo(priced[2]!.costUsd, 75e-6, 1e-12);

        assert.strictEqual(antigravityRateModel("gemini-4-neon-xhigh"), "gemini-4-neon");
        assert.strictEqual(
          antigravityRateModel("gemini-4-hydrogen-tiered-high"),
          "gemini-4-hydrogen",
        );
        assert.strictEqual(
          antigravityRateModel("claude-opus-4-6-thinking-high"),
          "claude-opus-4-6",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads step-only stores, skips index files, and reports malformed databases", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
        db.exec(
          "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)",
        ),
      );
      yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
        Effect.gen(function* () {
          yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array([...protoBytes(9, usage), ...protoBytes(8, protoNumber(1, 1780000000))]),
          ]);
        }),
      );
      yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
      assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
      assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists cache with deterministic cross-file dedupe, corruption rejection, and eviction",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        const shared = (modelId: number) => [
          ...protoNumber(1, modelId),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];

        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)"),
        );
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (1, ?)", [
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 1026),
                  ...protoNumber(2, 20),
                  ...protoText(11, "r-1"),
                  ...protoText(12, "req-1"),
                ]),
                ...protoBytes(8, stamp1),
              ]),
            ]);
          }),
        );
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, shared(1026)), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, shared(246)), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(
          records(first).find((r) => r.dedupeKey === "antigravity:11:r-shared")?.sessionId,
          "nested",
        );

        const encodedText = encodeAntigravityUsageCache(firstCache);
        const chunks = [...encodeAntigravityUsageCacheChunks(firstCache)];
        const encodedPayload = JSON.parse(encodedText) as {
          readonly version: number;
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        assert.deepStrictEqual(
          [chunks.length > 1, chunks.join(""), encodedPayload.version],
          [true, encodedText, 4],
        );
        for (const v of [1, 2, 3])
          assert.strictEqual(
            decodeAntigravityUsageCache({ ...encodedPayload, version: v }).size,
            0,
          );
        const cachedKey = path.join(dir, "cached-session.db");
        const cached = firstCache.databases.get(cachedKey)?.data?.candidates ?? [];
        assert.deepStrictEqual(
          [
            cached.length,
            cached.find((c) => c.record.dedupeKey === "antigravity:11:r-1")?.record.totals
              .uncachedInputTokens,
          ],
          [2, 50],
        );
        assert.deepStrictEqual(
          encodedPayload.databases[cachedKey]?.c?.map((r) => [r[8], r[12]]),
          [
            [null, ["11:r-2"]],
            [null, ["11:r-1", "12:req-1"]],
          ],
        );

        const reloaded = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(encodedPayload)) {
          reloaded.databases.set(canonical, entry);
        }
        const fromMemory = yield* readAntigravityUsageFromCache([dir], 0, reloaded);
        assert.strictEqual(
          records(fromMemory).find((r) => r.dedupeKey === "antigravity:11:r-shared")?.sessionId,
          "nested",
        );
        assert.deepStrictEqual(
          records(yield* readAntigravityUsageFromCache([dir], 1780400000000, reloaded)).map(
            (r) => r.dedupeKey,
          ),
          ["antigravity:11:r-2"],
        );

        const corruptedRow = [...(encodedPayload.databases[cachedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        assert.isFalse(
          decodeAntigravityUsageCache({
            ...encodedPayload,
            databases: {
              ...encodedPayload.databases,
              [cachedKey]: { ...encodedPayload.databases[cachedKey], c: [corruptedRow] },
            },
          }).has(cachedKey),
        );

        const resolvedBefore = reloaded.resolved?.files;
        assert.isDefined(resolvedBefore);
        yield* readAntigravityUsage(dir, 0, reloaded);
        assert.strictEqual(reloaded.resolved?.files, resolvedBefore);
        assert.isFalse(reloaded.dirty);
        yield* fs.writeFileString(cachedKey, "corrupted");
        // AntigravityUsage fromMemory returns without disk scan even when 0 cached records fall in window.
        const agInstance = {
          instanceId: ProviderInstanceId.make("ag"),
          config: undefined,
          environment: { ANTIGRAVITY_DATA_DIR: dir },
          configured: true,
        };
        const agLayer = AntigravityUsage.layer.pipe(
          Layer.provideMerge(TestProviderHost.layer()),
          Layer.provideMerge(NodeCrypto.layer),
        );
        const emptyWindow = yield* Effect.gen(function* () {
          const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
          yield* fs.writeFileString(path.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME), encodedText);
          return yield* (yield* AntigravityUsage.AntigravityUsage).scan({
            instances: [agInstance],
            unreadInstanceIds: [],
            windowStartMs: 1780600000000,
            fromMemory: true,
          });
        }).pipe(Effect.provide(agLayer), Effect.provideService(HostProcess.HomeDirectory, dir));
        assert.deepStrictEqual(
          [emptyWindow[0]?.status, emptyWindow[0]?.files?.flatMap((f) => f.records)],
          ["ok", []],
        );
        assert.include((yield* readAntigravityUsage(dir, 0, reloaded)).errors, cachedKey);
        assert.isFalse(reloaded.databases.has(cachedKey));

        // Errored root walk (ENOTDIR) keeps cached entries under dir while evicting removed DBs under rootB.
        yield* fs.remove(cachedKey);
        const rootB = yield* fs.realPath(yield* tempDir);
        const [keepDb, removedDb] = [path.join(dir, "a-db.db"), path.join(rootB, "removed.db")];
        yield* fs.copyFile(keepDb, removedDb);
        assert.deepStrictEqual(
          (yield* readAntigravityUsage([dir, rootB], 0, firstCache)).errors,
          [],
        );
        yield* fs.remove(removedDb);
        yield* fs.remove(dir, { recursive: true });
        yield* fs.writeFileString(dir, "not a directory");
        assert.include((yield* readAntigravityUsage([dir, rootB], 0, firstCache)).errors, dir);
        assert.deepStrictEqual(
          [firstCache.databases.has(keepDb), firstCache.databases.has(removedDb)],
          [true, false],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves effort labels regardless of scan order and keeps genuine model conflicts",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const meta = (id: number, slug: string, label?: string) =>
          new Uint8Array(
            protoBytes(1, [
              ...protoNumber(3, id),
              ...protoText(19, slug),
              ...(label === undefined ? [] : protoText(21, label)),
              ...protoBytes(9, protoBytes(4, stamp)),
            ]),
          );
        const step = (id: number, tokens: number) =>
          new Uint8Array([
            ...protoBytes(9, [...protoNumber(1, id), ...protoNumber(2, tokens)]),
            ...protoBytes(8, stamp),
          ]);

        yield* seedDatabase(path.join(dir, "a-bare-first.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              meta(1535, "gemini-4-neon"),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, step(1535, 10)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              meta(9999, "gemini-4-neon"),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              2,
              meta(9999, "claude-opus-5-5"),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [3, step(9999, 30)]);
          }),
        );
        yield* seedDatabase(path.join(dir, "b-effort-second.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              meta(1535, "gemini-4-neon", "Gemini 4 Neon (XHigh)"),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, step(1535, 40)]);
          }),
        );

        const disk = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(disk.errors, []);
        assert.deepStrictEqual(
          records(disk).map((r) => [r.totals.uncachedInputTokens, r.model, r.rateModel]),
          [
            [10, "gemini-4-neon-xhigh", "gemini-4-neon"],
            [30, "antigravity-model-9999", undefined],
            [40, "gemini-4-neon-xhigh", "gemini-4-neon"],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect(
  "reuses cached positions without redundant inserts and recovers on external deletion",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:position-cache");
      const runId = RunId.make("run:cached");
      const itemA = TurnItemId.make("item:a");
      const itemB = TurnItemId.make("item:b");
      yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 3, 'codex', 'running', '2026-10-01T00:00:00.000Z', '{}')
    `;
      const queries: Array<string> = [];
      const countQueries: Statement.Transformer = (statement) => {
        queries.push(statement.compile()[0]);
        return Effect.succeed(statement);
      };

      assert.equal(
        yield* positions
          .allocate({ threadId, turnItemId: itemA, runId })
          .pipe(Effect.provideService(Statement.CurrentTransformer, countQueries)),
        3_000_001,
      );
      assert.equal(queries.length, 3);
      queries.length = 0;

      // Repeated streaming allocations hit the cache with zero SQL queries.
      assert.equal(
        yield* positions
          .allocate({ threadId, turnItemId: itemA, runId })
          .pipe(Effect.provideService(Statement.CurrentTransformer, countQueries)),
        3_000_001,
      );
      assert.equal(queries.length, 0);

      // BEFORE INSERT runs even when ON CONFLICT would discard the insert.
      yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id)
      BEGIN SELECT RAISE(ABORT, 'Existing item positions must be reused'); END
    `;
      assert.equal(
        yield* positions
          .allocate({ threadId, turnItemId: itemB, runId })
          .pipe(Effect.provideService(Statement.CurrentTransformer, countQueries)),
        3_000_002,
      );
      assert.isFalse(queries.some((q) => q.includes("orchestration_v2_projection_runs")));
      assert.equal(
        yield* positions.allocate({
          threadId,
          turnItemId: itemA,
          runId: RunId.make("run:moved"),
          runOrdinal: 2,
        }),
        2_000_001,
      );

      yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND turn_item_id = ${itemA}`;
      yield* positions.invalidateItems!(threadId, [itemA]);
      assert.equal(yield* positions.allocate({ threadId, turnItemId: itemA, runId }), 3_000_003);

      yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND turn_item_id = ${itemB}`;
      assert.equal(
        yield* positions.allocate({ threadId, turnItemId: itemB, runId, moveToEnd: true }),
        3_000_004,
      );

      yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId}`;
      yield* positions.invalidateThread!(threadId);
      assert.equal(yield* positions.allocate({ threadId, turnItemId: itemA, runId }), 3_000_001);
    }).pipe(Effect.provide(layerTest)),
);

import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.effect("accepts dynamic SQLite time aliases before and after the usage index is built", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 141 });
    const insert = (ordinal: number, updatedAt: string) => sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
      VALUES (${String(ordinal)}, 'thread', 'provider', 'node', ${ordinal}, 'completed',
              ${JSON.stringify({ tokenUsage: { updatedAt } })})
    `;
    yield* insert(1, "subsec");
    yield* insert(2, "Now");
    yield* runMigrations({ toMigrationInclusive: 146 });
    yield* insert(3, "SubSecond");
    yield* insert(4, "2026-12-18T02:00:00+03:00");
    yield* insert(5, "2026-12-18T00:00:00Z");
    const rows = yield* sql<{ ordinal: number }>`
      SELECT ordinal FROM orchestration_v2_projection_provider_turns
      WHERE provider_thread_id = 'provider' AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
      ORDER BY (CASE
        WHEN json_extract(payload_json, '$.tokenUsage.updatedAt') IS NOT NULL
          AND json_extract(payload_json, '$.tokenUsage.updatedAt') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
        THEN julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
      END) DESC, ordinal
    `;
    assert.deepEqual(
      rows.map((row) => row.ordinal),
      [5, 4, 1, 2, 3],
    );
    assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

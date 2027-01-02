import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("144_ThreadMessageCjkSearch", (it) => {
  it.effect("indexes the CJK pairs of messages stored before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 143 });
      const insertMessage = (messageId: string, text: string, searchText: string | null) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${messageId}, 'thread:cjk', 'user', 0, ${createdAt}, ${createdAt},
          ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insertMessage("han", "明天部署到生产环境", null);
      yield* insertMessage("kana", "がんばって検索します", null);
      yield* insertMessage("latin", "plain résumé text", null);
      yield* insertMessage("label", "hidden", "界面显示");
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        SELECT 'filler-' || i, 'thread:cjk', 'assistant', 0, ${createdAt}, ${createdAt}, '{"text":"例子"}' FROM n
      `;
      yield* insertMessage("hangul", "검색 결과".normalize("NFD"), null);
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES ('escaped', 'thread:cjk', 'user', 0, ${createdAt}, ${createdAt}, '{"text":"\\u6d4b\\u8bd5"}')
      `;

      yield* runMigrations({ toMigrationInclusive: 144 });

      const indexed = (bigram: string) =>
        sql<{ readonly message_id: string }>`
          SELECT messages.message_id
          FROM orchestration_v2_message_cjk_search AS search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = search.rowid
          WHERE orchestration_v2_message_cjk_search MATCH ${`"${bigram}"`}
        `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
      assert.deepEqual(yield* indexed("部署"), ["han"]);
      assert.deepEqual(yield* indexed("検索"), ["kana"]);
      assert.deepEqual(yield* indexed("검색"), ["hangul"]);
      assert.deepEqual(yield* indexed("测试"), ["escaped"]);
      assert.deepEqual(yield* indexed("界面"), ["label"]);
      assert.lengthOf(yield* indexed("例子"), 501);
      const [latin] = yield* sql<{ readonly cjk_bigrams: string | null }>`
        SELECT cjk_bigrams FROM orchestration_v2_projection_messages WHERE message_id = 'latin'
      `;
      assert.isNull(latin!.cjk_bigrams);

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, payload_json
        ) VALUES ('archive', 'project', 'archive', 'codex', 'full-access', 'default',
                  ${createdAt}, ${createdAt}, ${createdAt}, '{}')
      `;
      for (const thread of ["archive", "thread:cjk"]) {
        yield* sql`UPDATE orchestration_v2_projection_messages SET thread_id = ${thread} WHERE message_id = 'han'`;
        const expected = thread === "archive" ? 0 : 1;
        assert.lengthOf(yield* indexed("部署"), expected);
        assert.lengthOf(
          yield* sql`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '明天部'
        `,
          expected,
        );
      }
    }),
  );
});

it.effect("sizes CJK backfill reads in bytes and batches updates across an oversized row", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 143 });
    for (const [index, size] of [360_000, 360_000, 750_000, 10, 10].entries()) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (${String(index)}, 'thread', 'system', 0, ${createdAt}, ${createdAt},
                  '{"text":"label"}', ${"港".repeat(size)})
      `;
    }
    const batches: number[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string" && query.includes("WITH pairs(id, bigrams)")) {
            batches.push(query.split("?").length - 1);
          }
        };
        return span;
      },
    });
    yield* runMigrations({ toMigrationInclusive: 144 }).pipe(Effect.withTracer(tracer));
    assert.deepEqual(batches, [2, 2, 2, 4]);
    assert.lengthOf(
      yield* sql`
      SELECT rowid FROM orchestration_v2_projection_messages WHERE cjk_bigrams = '港港'
    `,
      5,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

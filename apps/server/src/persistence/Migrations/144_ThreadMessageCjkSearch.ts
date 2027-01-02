import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import {
  cjkSearchPairs,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Trigrams cannot find a two-character word, so those searches scanned only the newest
 * messages. Settled messages now store their adjacent CJK letter pairs, and an index over the
 * pairs finds such a word in any message. Messages without CJK text store and index nothing.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN cjk_bigrams TEXT`;

  // Older SQLite builds can lack FTS5 or contentless deletes.
  const created = yield* sql`
    CREATE VIRTUAL TABLE orchestration_v2_message_cjk_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "CJK message search index unavailable; two-character searches will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  // Upgrades from 143 must also pick up the thread move check on the trigram index.
  yield* recreateMessageSearchTriggers(sql);
  if (!created) return;

  const pageSize = 500;
  const byteBudget = 2 * 1024 * 1024;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    // ASCII payloads can still contain JSON-escaped CJK. Skip parsing plain ASCII rows.
    const page = yield* sql<{
      readonly cursor: string;
      readonly bytes: number;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor, octet_length(COALESCE(search_text, payload_json)) AS bytes
      FROM orchestration_v2_projection_messages
      WHERE streaming = 0
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND (
          octet_length(COALESCE(search_text, payload_json)) > length(COALESCE(search_text, payload_json))
          OR (search_text IS NULL AND instr(payload_json, '\\u') > 0)
        )
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    // Fetch the text only after sizing the batch. An oversized message travels alone.
    for (let start = 0; start < page.length;) {
      let end = start + 1;
      let bytes = page[start]!.bytes;
      while (end < page.length && bytes + page[end]!.bytes <= byteBudget) {
        bytes += page[end++]!.bytes;
      }
      const cursors = page.slice(start, end).map((row) => row.cursor);
      start = end;
      const rows = yield* sql<{ readonly cursor: string; readonly text: string }>`
        SELECT CAST(rowid AS TEXT) AS cursor,
               COALESCE(search_text, json_extract(payload_json, '$.text')) AS text
        FROM orchestration_v2_projection_messages
        WHERE rowid IN ${sql.in(cursors)}
      `;
      const updates = rows.flatMap(({ cursor, text }) => {
        const pairs = cjkSearchPairs(text);
        return pairs === null ? [] : [sql`(${cursor}, ${pairs})`];
      });
      if (updates.length === 0) continue;
      yield* sql`
        WITH pairs(id, bigrams) AS (VALUES ${sql.join(", ", false)(updates)})
        UPDATE orchestration_v2_projection_messages AS messages
        SET cjk_bigrams = pairs.bigrams FROM pairs
        WHERE messages.rowid = pairs.id
      `;
    }
    if (page.length < pageSize) break;
    afterRowid = page.at(-1)!.cursor;
  }
});

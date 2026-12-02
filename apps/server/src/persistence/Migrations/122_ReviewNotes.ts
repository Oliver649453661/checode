import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE thread_review_notes (
    thread_id TEXT NOT NULL REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
    context_id TEXT NOT NULL, revision TEXT NOT NULL, record_json TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(thread_id, context_id)
  )`;
  yield* sql`CREATE TABLE thread_review_note_versions (
    thread_id TEXT NOT NULL, context_id TEXT NOT NULL, revision TEXT NOT NULL, record_json TEXT NOT NULL,
    PRIMARY KEY(thread_id, context_id, revision),
    FOREIGN KEY(thread_id, context_id) REFERENCES thread_review_notes(thread_id, context_id) ON DELETE CASCADE
  )`;
});

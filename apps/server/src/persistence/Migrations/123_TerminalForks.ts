import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE codex_terminal_forks (
    thread_id TEXT NOT NULL REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
    run_id TEXT NOT NULL, terminal_id TEXT NOT NULL UNIQUE, source_native_id TEXT NOT NULL,
    instance_id TEXT NOT NULL, account_binding TEXT NOT NULL, cwd TEXT NOT NULL, native_id TEXT,
    PRIMARY KEY(thread_id, run_id)
  )`;
});

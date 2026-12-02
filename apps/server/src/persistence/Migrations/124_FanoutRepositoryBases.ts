import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fanout_repository_bases (
    thread_id TEXT NOT NULL REFERENCES fanout_members(thread_id) ON DELETE CASCADE,
    repository TEXT NOT NULL, commit_sha TEXT, PRIMARY KEY(thread_id, repository)
  )`;
});

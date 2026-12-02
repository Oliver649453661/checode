import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fanout_groups (
    group_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
    base_branch TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE fanout_members (
    thread_id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES fanout_groups(group_id) ON DELETE CASCADE,
    position INTEGER NOT NULL, selection TEXT NOT NULL, base_commit TEXT, launch_error TEXT,
    UNIQUE(group_id, position)
  )`;
});

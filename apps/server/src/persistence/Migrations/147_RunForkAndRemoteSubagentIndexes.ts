import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Partial covering indexes for live run-fork lineage checks (StepRetention.shownThreads,
 * ProjectionMaintenance.purgeDeletedThread) and remote app-owned subagents (listActiveShellIndex).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_run_fork_idx
    ON orchestration_v2_projection_threads (
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents (thread_id)
    WHERE origin = 'app_owned'
      AND child_thread_id IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.remoteChild') = 'object' ELSE 0 END)
  `;
});

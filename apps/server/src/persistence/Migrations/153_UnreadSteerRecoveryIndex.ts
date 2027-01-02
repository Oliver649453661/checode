import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Startup recovery scans pending steers against terminal runs; keep aligned with ProjectionStore.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_unread_steer_idx
    ON orchestration_v2_projection_turn_items(run_id, thread_id)
    WHERE type = 'user_message' AND status = 'pending'
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
        ELSE 0 END
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Match the recovery filter in ProjectionStore so startup only visits undelivered results.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_pending_delivery_idx
    ON orchestration_v2_projection_subagents(status, thread_id)
    WHERE completion_delivery_state = 'pending'
  `;
});

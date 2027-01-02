import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Only visible, settled threads can appear in a project's older pages.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_project_settled_idx
    ON orchestration_v2_projection_threads(
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END DESC,
      thread_id
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END IS NOT 'subagent'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END IS NOT 1
      AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedFrom') END IS NOT 'object'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END = 'settled'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END IS NOT NULL
  `;
});

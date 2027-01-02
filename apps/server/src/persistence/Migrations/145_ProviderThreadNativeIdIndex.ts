import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Covering partial index for `EventSink`'s `unlessNativeThreadOwned` check during session import.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Migration 138 indexed the lookup keys but still needed a table read for thread_id.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_provider_threads_native_id_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_native_id_idx
    ON orchestration_v2_projection_provider_threads(
      provider_instance_id,
      driver,
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END,
      thread_id
    )
    WHERE (
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END
    ) IS NOT NULL
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  rebuildMessageSearch,
  recreateMessageSearchTriggers,
} from "../orchestration-v2/messageSearchIndex.ts";
import WorktreePathKeyIndex from "./Migrations/106_WorktreePathKeyIndex.ts";
import DeferredSlashCommandIndex from "./Migrations/107_DeferredSlashCommandIndex.ts";
import {
  addLegacyEventProviderColumns,
  createLegacyCommandReceipts,
  createLegacyEvents,
} from "./Migrations/OrchestrationV2/LegacyEventTables.ts";

const betaNames = ["CleanupAndIndexes", "TaskFolderAndReceiptIndexes", "GuestShareImages"];
export const FIRST_DESKTOP_BETA_MIGRATION = 112;

/** Only the released Beta prefix at 112–114 can be replayed from the shared head at 111. */
export function desktopBetaBaseHistory<T extends { readonly id: number; readonly name: string }>(
  history: ReadonlyArray<T>,
): ReadonlyArray<T> | undefined {
  const tail = history
    .filter((row) => row.id >= FIRST_DESKTOP_BETA_MIGRATION)
    .toSorted((a, b) => a.id - b.id);
  if (
    !tail.length ||
    tail.length > betaNames.length ||
    !tail.every(
      (row, index) =>
        row.id === FIRST_DESKTOP_BETA_MIGRATION + index && row.name === betaNames[index],
    ) ||
    !history.some((row) => row.id === FIRST_DESKTOP_BETA_MIGRATION - 1)
  )
    return undefined;
  return history.filter((row) => row.id < FIRST_DESKTOP_BETA_MIGRATION);
}

export const restoreDesktopBetaSchema = Effect.fn("restoreDesktopBetaSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Beta dropped these migration-55 tables only when empty. Keep any surviving rows.
  const tables = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN ('orchestration_v2_events', 'orchestration_v2_command_receipts')
  `;
  if (!tables.some((row) => row.name === "orchestration_v2_events")) {
    yield* createLegacyEvents(sql);
    yield* addLegacyEventProviderColumns(sql);
  }
  if (!tables.some((row) => row.name === "orchestration_v2_command_receipts"))
    yield* createLegacyCommandReceipts(sql);

  // Restore the expressions used by current queries and search writes. Beta-only tables and columns stay in place.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_worktree_path_key_idx`;
  yield* WorktreePathKeyIndex;
  yield* DeferredSlashCommandIndex;
  yield* recreateMessageSearchTriggers(sql);
  yield* rebuildMessageSearch(sql);
});

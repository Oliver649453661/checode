import {
  FanoutError,
  type FanoutResults,
  type RegisterFanoutGroup,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { TaskFolder } from "@cheche/contracts";
import * as Option from "effect/Option";

const isFanoutError = Schema.is(FanoutError);
const failure = (detail: string) => new FanoutError({ detail });
const encodeActiveTargetsJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String })),
  ),
);
const isVerification = (command: string) =>
  !/[;&|\n]/.test(command) &&
  /^(?:(?:npm|pnpm|yarn|bun|vp)\s+(?:run\s+)?(?:test(?:[:\s]|$)|typecheck\b|lint\b)|(?:cargo|go|dotnet)\s+test\b|(?:python\s+-m\s+)?pytest\b|(?:npx\s+)?(?:vitest|jest)\b)/i.test(
    command.trim(),
  );

interface VerificationCommandRow {
  readonly itemId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly revision: string;
}

// Commands arrive newest-first; surface the highest-ordinal failure not later passed by the same command.
function selectVerification(
  commands: ReadonlyArray<VerificationCommandRow>,
): VerificationCommandRow | null {
  const seen = new Set<string>();
  let latestPass: VerificationCommandRow | null = null;
  for (const item of commands) {
    if (typeof item.command !== "string" || !isVerification(item.command)) continue;
    const key = item.command.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    const result: VerificationCommandRow = {
      itemId: item.itemId,
      command: item.command,
      exitCode: item.exitCode,
      revision: item.revision,
    };
    if (item.exitCode !== 0) return result;
    if (latestPass === null) latestPass = result;
  }
  return latestPass;
}

/** Captures checkout HEADs before setup scripts or the first agent turn can move them. */
export const recordFanoutBases = Effect.fn("FanoutGroups.recordBases")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  cwd: string,
  taskFolder: TaskFolder | null,
  resolveHead: (cwd: string) => Effect.Effect<{ readonly commitSha: string }, E>,
) {
  const [member] = yield* sql`SELECT 1 FROM fanout_members WHERE thread_id=${threadId}`.pipe(
    NodeSqliteClient.readOnly,
  );
  if (!member) return;
  const head =
    !taskFolder || taskFolder.projectIsWorktree
      ? yield* Effect.option(resolveHead(cwd))
      : Option.none<{ readonly commitSha: string }>();
  const bases = taskFolder
    ? yield* Effect.forEach(
        taskFolder.repositories,
        (r) =>
          resolveHead(r.worktreePath).pipe(
            Effect.option,
            Effect.map((h) => ({
              path: r.repositoryPath,
              commit: Option.isSome(h) ? h.value.commitSha : null,
            })),
          ),
        { concurrency: 4 },
      )
    : [];
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (Option.isSome(head))
        yield* sql`UPDATE fanout_members SET base_commit=${head.value.commitSha} WHERE thread_id=${threadId} AND base_commit IS NULL`;
      for (const repo of bases)
        yield* sql`INSERT INTO fanout_repository_bases(thread_id,repository,commit_sha) VALUES(${threadId},${repo.path},${repo.commit})
      ON CONFLICT(thread_id,repository) DO NOTHING`;
    }),
  );
});

export function makeFanoutGroups<E>(
  sql: SqlClient.SqlClient,
  getShell: (id: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>,
) {
  const register = Effect.fn("FanoutGroups.register")(function* (input: RegisterFanoutGroup) {
    const members = input.members.map(
      (member) => [member.threadId, JSON.stringify(member.selection)] as const,
    );
    if (new Set(members.map(([id]) => id)).size !== members.length)
      return yield* failure("Duplicate thread in the comparison group.");
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<{
            project_id: string;
            base_branch: string;
          }>`SELECT project_id, base_branch FROM fanout_groups WHERE group_id = ${input.groupId}`;
          if (existing) {
            const stored = yield* sql<{
              thread_id: string;
              selection: string;
            }>`SELECT thread_id, selection FROM fanout_members WHERE group_id = ${input.groupId} ORDER BY position`;
            if (
              existing.project_id !== input.projectId ||
              existing.base_branch !== input.baseBranch ||
              stored.length !== members.length ||
              !stored.every(
                (row, index) =>
                  row.thread_id === members[index]?.[0] && row.selection === members[index]?.[1],
              )
            )
              return yield* failure("The comparison group already has different members.");
            return;
          }
          yield* sql`INSERT INTO fanout_groups(group_id, project_id, base_branch) VALUES (${input.groupId},${input.projectId},${input.baseBranch})`;
          for (const [position, [id, selection]] of members.entries()) {
            const found =
              yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${id}`;
            if (found.length)
              return yield* failure("A comparison member already belongs to an existing thread.");
            yield* sql`INSERT INTO fanout_members(thread_id,group_id,position,selection) VALUES (${id},${input.groupId},${position},${selection})`;
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isFanoutError(cause) ? cause : failure("Could not reserve the comparison group."),
        ),
      );
  });
  const recordFailure = (input: { groupId: string; threadId: ThreadId; detail: string }) =>
    sql`UPDATE fanout_members SET launch_error = ${input.detail} WHERE group_id = ${input.groupId} AND thread_id = ${input.threadId}`.pipe(
      Effect.asVoid,
      Effect.mapError(() => failure("Could not record the launch failure.")),
    );
  const results = Effect.fn("FanoutGroups.results")(
    function* (threadId: ThreadId) {
      const records = yield* sql<{
        thread_id: string;
        model: string;
        base_branch: string;
        base_commit: string | null;
        launch_error: string | null;
        deleted_at: string | null;
        created: number;
        project_id: string;
      }>`
      SELECT m.thread_id, json_extract(m.selection, '$.model') AS model, g.base_branch, m.base_commit, m.launch_error,
        g.project_id,t.deleted_at, t.thread_id IS NOT NULL AS created
      FROM fanout_members anchor JOIN fanout_groups g ON g.group_id=anchor.group_id JOIN fanout_members m ON m.group_id=g.group_id
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id AND t.project_id=g.project_id
      WHERE anchor.thread_id=${threadId} ORDER BY m.position`.pipe(NodeSqliteClient.readOnly);
      if (!records.length) return null;
      const bases = yield* sql<{
        thread_id: string;
        path: string;
        commit_sha: string | null;
      }>`SELECT b.thread_id,b.repository AS path,b.commit_sha
        FROM fanout_members anchor JOIN fanout_members m ON m.group_id=anchor.group_id JOIN fanout_repository_bases b ON b.thread_id=m.thread_id
        WHERE anchor.thread_id=${threadId} ORDER BY m.position,b.repository`.pipe(
        NodeSqliteClient.readOnly,
      );
      const basesByThread = Map.groupBy(bases, (entry) => entry.thread_id);
      const memberShells = yield* Effect.forEach(
        records,
        (row) =>
          Effect.gen(function* () {
            const id = ThreadId.make(row.thread_id);
            const shell = row.created && row.deleted_at === null ? yield* getShell(id) : null;
            return { row, id, shell };
          }),
        { concurrency: 4 },
      );
      const activeTargets = memberShells.flatMap(({ row, shell }) =>
        shell?.latestRunId ? [{ threadId: row.thread_id, runId: shell.latestRunId }] : [],
      );
      const targetsJson = encodeActiveTargetsJson(activeTargets);
      const statsRows = activeTargets.length
        ? yield* sql<{ thread_id: string; n: number }>`
        WITH targets AS (
          SELECT json_extract(value, '$.threadId') AS thread_id,
                 json_extract(value, '$.runId') AS run_id
          FROM json_each(${targetsJson})
        )
        SELECT c.thread_id, COUNT(DISTINCT json_extract(f.value, '$.path')) AS n
        FROM targets
        JOIN orchestration_v2_projection_checkpoints c
          ON c.thread_id = targets.thread_id AND c.run_id = targets.run_id
        LEFT JOIN json_each(c.payload_json, '$.files') f
        WHERE c.status = 'ready'
        GROUP BY c.thread_id, c.run_id
        HAVING COUNT(c.checkpoint_id) > 0`.pipe(NodeSqliteClient.readOnly)
        : [];
      const commandRows = activeTargets.length
        ? yield* sql<VerificationCommandRow & { readonly thread_id: string }>`
        WITH targets AS (
          SELECT json_extract(value, '$.threadId') AS thread_id,
                 json_extract(value, '$.runId') AS run_id
          FROM json_each(${targetsJson})
        )
        SELECT i.thread_id, i.turn_item_id AS itemId, i.updated_at AS revision,
               substr(json_extract(i.payload_json, '$.input'), 1, 2048) AS command,
               json_extract(i.payload_json, '$.exitCode') AS exitCode
        FROM targets
        -- Drive one bounded lookup per target. Unary + keeps SQLite on the run index
        -- even when fewer than 64 commands qualify in a thread with a long history.
        CROSS JOIN orchestration_v2_projection_turn_items i ON i.rowid IN (
          SELECT s.rowid FROM orchestration_v2_projection_turn_items s
          WHERE s.run_id = targets.run_id AND +s.thread_id = targets.thread_id
            AND s.type = 'command_execution'
            AND json_type(s.payload_json, '$.exitCode') = 'integer'
            AND length(json_extract(s.payload_json, '$.input')) <= 2048
          ORDER BY s.ordinal DESC, s.turn_item_id DESC
          LIMIT 64
        )
        ORDER BY i.thread_id, i.ordinal DESC, i.turn_item_id DESC`.pipe(NodeSqliteClient.readOnly)
        : [];
      const changedFilesByThread = new Map(statsRows.map((entry) => [entry.thread_id, entry.n]));
      const commandsByThread = Map.groupBy(commandRows, (entry) => entry.thread_id);
      const members = memberShells.map(({ row, id, shell }) => ({
        threadId: id,
        available: !!shell,
        pendingSubagents:
          shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent").length ?? 0,
        pendingBackground: shell?.pendingBackgroundTasks?.length ?? 0,
        needsResponse:
          !!shell?.pendingRuntimeRequest && shell.pendingRuntimeRequest.blocking !== false,
        runId: shell?.latestRunId ?? null,
        model: row.model,
        baseCommit: row.base_commit,
        repositories: (basesByThread.get(row.thread_id) ?? []).map((r) => ({
          path: r.path,
          commit: r.commit_sha,
        })),
        status:
          shell?.status ?? (row.deleted_at ? "deleted" : row.launch_error ? "failed" : "pending"),
        detail: shell?.lastError ?? (shell ? null : row.launch_error),
        branch: shell?.branch ?? null,
        worktree: shell?.worktreePath ?? null,
        pullRequest: shell?.linkedPullRequest?.url ?? null,
        changedFiles: changedFilesByThread.get(row.thread_id) ?? null,
        verification: selectVerification(commandsByThread.get(row.thread_id) ?? []),
      }));
      return { baseBranch: records[0]!.base_branch, members } satisfies FanoutResults;
    },
    Effect.mapError(() => failure("Could not read the comparison results.")),
  );
  return { register, recordFailure, results };
}

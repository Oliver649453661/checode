import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type RegisterFanoutGroup,
} from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import createGroups from "../persistence/Migrations/121_FanoutGroups.ts";
import createRepositoryBases from "../persistence/Migrations/124_FanoutRepositoryBases.ts";
import { makeFanoutGroups, recordFanoutBases } from "./FanoutGroups.ts";

it.effect("reserves members atomically and rejects conflicting registrations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO projection_projects VALUES ('project')`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY,project_id TEXT,deleted_at TEXT)`;
    yield* createGroups;
    yield* createRepositoryBases;
    const groups = makeFanoutGroups(sql, () => Effect.succeed(null));
    const request: RegisterFanoutGroup = {
      projectId: ProjectId.make("project"),
      groupId: "batch",
      baseBranch: "main",
      members: ["a", "b"].map((k) => ({
        threadId: ThreadId.make("fanout-" + k),
        selection: { instanceId: ProviderInstanceId.make("codex"), model: k },
      })),
    };
    yield* groups.register(request);
    yield* groups.register(request);
    const second = request.members[1]!.threadId;
    yield* groups.recordFailure({ groupId: "batch", threadId: second, detail: "unavailable" });
    yield* recordFanoutBases(
      sql,
      second,
      "/group/worktree",
      {
        root: "/group",
        projectId: request.projectId,
        projectRoot: "/project",
        anchor: "/group",
        projectPath: "/group/worktree",
        projectIsWorktree: false,
        repositories: [{ name: "api", worktreePath: "/group/api", repositoryPath: "/project/api" }],
      },
      () => Effect.succeed({ commitSha: "a".repeat(40) }),
    );
    const rows = yield* groups.results(second);
    expect(rows?.members[1]?.repositories).toEqual([
      { path: "/project/api", commit: "a".repeat(40) },
    ]);
    expect(rows?.members.map((m) => [m.model, m.status])).toEqual([
      ["a", "pending"],
      ["b", "failed"],
    ]);
    expect((yield* Effect.result(groups.register({ ...request, baseBranch: "other" })))._tag).toBe(
      "Failure",
    );
    expect((yield* Effect.result(groups.register({ ...request, groupId: "second" })))._tag).toBe(
      "Failure",
    );
    expect((yield* sql`SELECT group_id FROM fanout_groups`).length).toBe(1);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("surfaces unresolved verification failures across batched fanout members", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO projection_projects VALUES ('project')`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY,project_id TEXT,deleted_at TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_checkpoints(checkpoint_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,status TEXT,payload_json TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,type TEXT,ordinal INTEGER,updated_at TEXT,payload_json TEXT)`;
    yield* createGroups;
    yield* createRepositoryBases;
    const threadA = ThreadId.make("fanout-a");
    const threadB = ThreadId.make("fanout-b");
    const runA = RunId.make("run-a");
    const runB = RunId.make("run-b");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [threadA, { latestRunId: runA, status: "completed" } as OrchestrationV2ThreadShell],
      [threadB, { latestRunId: runB, status: "completed" } as OrchestrationV2ThreadShell],
    ]);
    const groups = makeFanoutGroups(sql, (id) => Effect.succeed(shells.get(id) ?? null));
    yield* groups.register({
      projectId: ProjectId.make("project"),
      groupId: "verify-batch",
      baseBranch: "main",
      members: [
        {
          threadId: threadA,
          selection: { instanceId: ProviderInstanceId.make("codex"), model: "a" },
        },
        {
          threadId: threadB,
          selection: { instanceId: ProviderInstanceId.make("codex"), model: "b" },
        },
      ],
    });
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${threadA}, 'project', NULL), (${threadB}, 'project', NULL)`;
    yield* sql`INSERT INTO orchestration_v2_projection_checkpoints VALUES
      ('cp-a', ${threadA}, ${runA}, 'ready', '{"files":[{"path":"a.ts"},{"path":"b.ts"}]}'),
      ('cp-b', ${threadB}, ${runB}, 'ready', '{"files":[{"path":"c.ts"}]}')`;
    // Member A: test fails then lint passes -> must still surface test failure.
    // Member B: test fails then same test command passes -> surfaces passing test.
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('a-1', ${threadA}, ${runA}, 'command_execution', 1, '2026-01-01T00:00:01Z', '{"input":"vp test","exitCode":1}'),
      ('a-2', ${threadA}, ${runA}, 'command_execution', 2, '2026-01-01T00:00:02Z', '{"input":"vp lint","exitCode":0}'),
      ('b-1', ${threadB}, ${runB}, 'command_execution', 1, '2026-01-01T00:00:01Z', '{"input":"vp test","exitCode":1}'),
      ('b-2', ${threadB}, ${runB}, 'command_execution', 2, '2026-01-01T00:00:02Z', '{"input":"vp test","exitCode":0}')`;
    const rows = yield* groups.results(threadA);
    expect(
      rows?.members.map((m) => [m.changedFiles, m.verification?.command, m.verification?.exitCode]),
    ).toEqual([
      [2, "vp test", 1],
      [1, "vp test", 0],
    ]);

    // Test names and quoted arguments can differ only in case or whitespace.
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('a-3', ${threadA}, ${runA}, 'command_execution', 3, 'r3', json_object('input', 'vp test -t "Login"', 'exitCode', 1)),
      ('a-4', ${threadA}, ${runA}, 'command_execution', 3, 'r4', json_object('input', 'vp test -t "login"', 'exitCode', 0)),
      ('b-3', ${threadB}, ${runB}, 'command_execution', 3, 'r3', json_object('input', 'vp test -t "a  b"', 'exitCode', 1)),
      ('b-4', ${threadB}, ${runB}, 'command_execution', 4, 'r4', json_object('input', 'vp test -t "a b"', 'exitCode', 0))`;
    const filtered = yield* groups.results(threadA);
    expect(filtered?.members.map((m) => m.verification?.itemId)).toEqual(["a-3", "b-3"]);

    // A's tied commands straddle the 64-row cutoff. An unfinished command takes no slot.
    yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<63)
      INSERT INTO orchestration_v2_projection_turn_items
      SELECT 'extra-'||i, ${threadA}, ${runA}, 'command_execution', i+3, 'r5', '{"input":"git status","exitCode":0}' FROM n
      UNION ALL SELECT 'pending', ${threadA}, ${runA}, 'command_execution', 67, 'r6', '{"input":"vp test"}'`;
    const bounded = yield* groups.results(threadA);
    expect(bounded?.members.map((m) => m.verification?.itemId)).toEqual(["a-4", "b-3"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  type RegisterFanoutGroup,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import createRepositoryBases from "../persistence/Migrations/124_FanoutRepositoryBases.ts";
import createGroups from "../persistence/Migrations/121_FanoutGroups.ts";
import { makeFanoutGroups, recordFanoutBases } from "./FanoutGroups.ts";

it.effect(
  "reserves members atomically and retains their distinct outcomes when a launch is retried",
  () =>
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
        members: ["a", "b", "c"].map((k) => ({
          threadId: ThreadId.make("fanout-" + k),
          selection: { instanceId: ProviderInstanceId.make("codex"), model: k },
        })),
      };
      yield* groups.register(request);
      yield* groups.register(request);
      const second = request.members[1]!.threadId;
      yield* groups.recordFailure({
        groupId: "batch",
        threadId: second,
        detail: "model unavailable",
      });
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
          repositories: [
            { name: "api", worktreePath: "/group/api", repositoryPath: "/project/api" },
            { name: "web", worktreePath: "/group/web", repositoryPath: "/project/web" },
          ],
        },
        (cwd) =>
          Effect.succeed({ commitSha: cwd.endsWith("api") ? "a".repeat(40) : "b".repeat(40) }),
      );
      const rows = yield* groups.results(second);
      expect(rows?.members[1]?.repositories).toEqual([
        { path: "/project/api", commit: "a".repeat(40) },
        { path: "/project/web", commit: "b".repeat(40) },
      ]);
      expect(rows?.members.map((m) => [m.model, m.status])).toEqual([
        ["a", "pending"],
        ["b", "failed"],
        ["c", "pending"],
      ]);
      expect(rows?.members.every((m) => m.verification === null)).toBe(true);
      expect(
        (yield* Effect.result(groups.register({ ...request, baseBranch: "other" })))._tag,
      ).toBe("Failure");
      expect((yield* Effect.result(groups.register({ ...request, groupId: "second" })))._tag).toBe(
        "Failure",
      );
      expect((yield* sql`SELECT group_id FROM fanout_groups`).length).toBe(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

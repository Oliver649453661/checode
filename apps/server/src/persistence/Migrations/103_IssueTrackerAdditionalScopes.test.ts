import { assert, it } from "@effect/vitest";
import { IssueTrackerKind, ProjectId } from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueTrackerBindings from "../IssueTrackerBindings.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "103_IssueTrackerAdditionalScopes",
  (it) => {
    it.effect(
      "preserves a legacy binding and isolates it from corrupt scopes in other projects",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 102 });
          yield* sql`INSERT INTO issue_tracker_bindings VALUES ('web', 'linear', 'ENG', '2026-11-21')`;
          yield* runMigrations();
          const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository.pipe(
            Effect.provide(IssueTrackerBindings.layer),
          );
          const projectId = ProjectId.make("web");
          const binding = { tracker: IssueTrackerKind.make("linear"), scope: "ENG" };
          const read = () =>
            bindings.list(projectId).pipe(Effect.map((rows) => rows.get(projectId)));
          assert.deepStrictEqual(yield* read(), binding);
          yield* sql`
          INSERT INTO issue_tracker_bindings (project_id, tracker, scope, updated_at, additional_scopes)
          VALUES ('other', 'linear', 'OPS', '2026-11-21', 'invalid')
        `;
          assert.deepStrictEqual(yield* read(), binding);
          assert.strictEqual((yield* Effect.result(bindings.list()))._tag, "Failure");
        }),
    );
  },
);

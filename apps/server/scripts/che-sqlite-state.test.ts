import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runSqliteState } from "./che-sqlite-state.ts";

it.layer(NodeServices.layer)("che-sqlite-state", (it) => {
  it.effect("backs up isolated state before writes and refuses the shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const os = yield* HostProcess.Platform;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-sqlite-state-exec-" });
      const [baseDir, linked] = [path.join(root, "copy"), path.join(root, "linked")] as const;
      const db = (dir: string) => path.join(dir, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(db(baseDir)), { recursive: true });
      const init =
        "CREATE TABLE fixtures (id INTEGER PRIMARY KEY); INSERT INTO fixtures VALUES (1)";
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(init).unprepared).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: db(baseDir) })),
      );
      const configurable = os !== "win32" || isNonSystemWindowsDrivePath(root);
      yield* Effect.gen(function* () {
        const exec = (dir: string, sql: string, env: NodeJS.ProcessEnv = {}, shared?: string) =>
          runSqliteState({ operation: "exec", baseDir: dir, sql }, { sharedHome: shared }).pipe(
            Effect.provideService(HostProcess.Environment, env),
          );
        // Keep automatic Windows drive discovery away from the host when TEMP is on C:.
        const mut = yield* exec(baseDir, "INSERT INTO fixtures VALUES (2)").pipe(
          Effect.provideService(HostProcess.Platform, configurable ? os : "linux"),
        );
        assert.equal(mut.operation, "exec");
        if (mut.operation === "exec" && os !== "win32")
          assert.equal((yield* fs.stat(mut.backup)).mode & 0o777, 0o600);
        const q = yield* runSqliteState({ operation: "query", baseDir, sql: "SELECT 1" }).pipe(
          Effect.provideService(HostProcess.Environment, { CHECODE_DATA_HOME: baseDir }),
        );
        assert.equal(q.operation, "query");
        yield* fs.makeDirectory(path.dirname(db(linked)), { recursive: true });
        yield* fs.link(db(baseDir), db(linked));
        const cases: Array<readonly [string, NodeJS.ProcessEnv, string?]> = [
          [baseDir, {}, baseDir],
          [linked, {}, baseDir],
        ];
        if (configurable) {
          for (const dir of [baseDir, linked]) cases.push([dir, { CHECODE_DATA_HOME: baseDir }]);
        }
        if (symlinksSupported) {
          const alias = path.join(root, "shared-home-alias");
          yield* fs.symlink(baseDir, alias);
          cases.push([alias, {}, baseDir]);
        }
        for (const [dir, env, shared] of cases) {
          const err = yield* exec(dir, "DELETE FROM fixtures", env, shared).pipe(Effect.flip);
          assert.equal(err._tag, "SqliteStateSharedHomeMutationError");
        }
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, path.join(root, "home")));
    }),
  );
});

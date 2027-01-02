import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewService from "./ReviewService.ts";

it.live("restricts diff previews to registered roots and live Git-backed thread worktrees", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "che-review-" });
    const workspace = path.join(base, "workspace");
    const project = path.join(base, "project");
    const tracked = path.join(base, "tracked");
    const previous = path.join(base, "previous");
    const sibling = path.join(base, "project-sibling");
    const bound = path.join(base, "bound");
    for (const dir of [workspace, project, previous, sibling, path.join(tracked, "src")]) {
      yield* fs.makeDirectory(dir, { recursive: true });
    }
    const layer = ReviewService.layer.pipe(
      Layer.provide(KnownWorkspaces.layer),
      Layer.provide(
        Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer, ProjectStore.layer),
      ),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(
        ServerSettings.layerTest({
          worktreesDirectory: path.parse(base).root,
          previousWorktreesDirectories: [previous],
        }),
      ),
      Layer.provide(ServerConfig.layerTest(workspace, base)),
    );
    yield* Effect.gen(function* () {
      const review = yield* ReviewService.ReviewService;
      const sql = yield* SqlClient.SqlClient;
      const vcs = yield* VcsProcess.VcsProcess;
      const git = (...args: string[]) =>
        vcs.run({ operation: "ReviewService.test.git", command: "git", cwd: project, args });
      const refused = Effect.fnUntraced(function* (cwd: string) {
        const error = yield* review.getDiffPreview({ cwd }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      });
      yield* refused(project);
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, tracked_folders_json, scripts_json, created_at, updated_at)
        VALUES ('p', 'Project', ${project}, ${JSON.stringify([{ path: tracked, name: "tracked" }])}, '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      for (const cwd of [project, path.join(tracked, "src"), previous]) {
        assert.strictEqual((yield* review.getDiffPreview({ cwd })).cwd, cwd);
      }
      yield* git("init");
      yield* git("worktree", "add", "--orphan", "-b", "review", bound);
      yield* refused(bound);
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('t', 'p', 'Thread', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', ${JSON.stringify({ worktreePath: sibling })})`;
      yield* refused(sibling);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${JSON.stringify({ worktreePath: bound })}`;
      assert.strictEqual((yield* review.getDiffPreview({ cwd: bound })).cwd, bound);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02'`;
      yield* refused(bound);
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-01-02'`;
      yield* refused(tracked);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

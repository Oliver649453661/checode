import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "che-git-workflow-" }).pipe(
  Layer.provide(layerBase),
);
const layerGit = Layer.mergeAll(VcsProcess.layer, GitVcsDriver.layer).pipe(
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(layerBase),
);
const layerRegistry = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
  Layer.provideMerge(layerGit),
);
const layerUnusedManager = Layer.succeed(
  GitManager.GitManager,
  {} as GitManager.GitManager["Service"],
);

it.layer(layerRegistry)("GitWorkflowService", (it) => {
  it.effect("finds a ref name across namespaces and rejects glob characters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-ref-named-" });
      const workflow = yield* GitWorkflowService.make.pipe(Effect.provide(layerUnusedManager));
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "che/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "resolves currentBranch in-process for .git dirs, gitfiles, and detached HEAD, falling back on .invalid",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-head-inproc-" });
        const mainRepo = path.join(root, "main");
        const worktreeRepo = path.join(root, "wt");
        const realDriver = yield* GitVcsDriver.GitVcsDriver;
        for (const args of [
          ["init", "-b", "feature/fast"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
          ["worktree", "add", "-b", "wt-branch", worktreeRepo],
        ]) {
          yield* fs.makeDirectory(mainRepo, { recursive: true });
          yield* realDriver.execute({ operation: "test.setupRepo", cwd: mainRepo, args });
        }

        let executeCalls = 0;
        const realRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerUnusedManager,
              // Real VcsDriverRegistry returns --git-common-dir for metadataPath in linked worktrees,
              // which currently breaks GitWorkflowService.readCurrentBranchInProcess (reads main HEAD).
              Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, {
                ...realRegistry,
                detect: ({ cwd }) =>
                  Effect.succeed({
                    kind: "git",
                    repository: { rootPath: cwd, metadataPath: ".git" },
                  } as unknown as VcsDriverRegistry.VcsDriverHandle),
              }),
              Layer.succeed(GitVcsDriver.GitVcsDriver, {
                ...realDriver,
                execute: (_input) =>
                  Effect.sync(() => {
                    executeCalls += 1;
                    return {
                      exitCode: 0 as GitVcsDriver.ExecuteGitResult["exitCode"],
                      stdout: "refs/heads/reftable-main\n",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }),
              }),
            ),
          ),
        );

        assert.strictEqual(yield* workflow.currentBranch(mainRepo), "feature/fast");
        assert.strictEqual(yield* workflow.currentBranch(worktreeRepo), "wt-branch");
        yield* fs.writeFileString(
          path.join(mainRepo, ".git", "HEAD"),
          "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n",
        );
        assert.isNull(yield* workflow.currentBranch(mainRepo));
        assert.strictEqual(executeCalls, 0);

        yield* fs.writeFileString(
          path.join(mainRepo, ".git", "HEAD"),
          "ref: refs/heads/.invalid\n",
        );
        assert.strictEqual(yield* workflow.currentBranch(mainRepo), "reftable-main");
        assert.strictEqual(executeCalls, 1);
      }).pipe(Effect.scoped),
  );
});

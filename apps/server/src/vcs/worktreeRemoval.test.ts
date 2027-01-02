// @effect-diagnostics nodeBuiltinImport:off - junction/symlink creation needs node:fs APIs.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeLinkedWorktree } from "./worktreeRemoval.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "che-worktree-removal-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const createWorktreeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-worktree-removal-" });
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "wt");
  yield* fs.makeDirectory(repo, { recursive: true });
  const runGit = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "worktreeRemoval.test", cwd, args });
  yield* runGit(repo, ["init", "-b", "main"]);
  yield* runGit(repo, ["config", "user.email", "test@example.com"]);
  yield* runGit(repo, ["config", "user.name", "Test"]);
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "hello\n");
  yield* runGit(repo, ["add", "."]);
  yield* runGit(repo, ["commit", "-m", "initial"]);
  yield* runGit(repo, ["worktree", "add", "-b", "feature", worktree, "main"]);
  return { fs, path, git, root, repo, worktree, runGit };
});

it.layer(layerTest)("removeLinkedWorktree", (it) => {
  it.effect(
    "unlinks internal dangling links and external links before removing the detached directory",
    () =>
      Effect.gen(function* () {
        const { fs, path, git, root, repo, worktree } = yield* createWorktreeFixture;
        const innerTarget = path.join(worktree, ".next", "cache");
        const internalLink = path.join(worktree, ".next", "dangling-link");
        const externalTarget = path.join(root, "external-target");
        const externalLink = path.join(worktree, "ext-link");
        yield* fs.makeDirectory(innerTarget, { recursive: true });
        yield* fs.writeFileString(path.join(innerTarget, "entry.txt"), "cached\n");
        yield* fs.makeDirectory(externalTarget, { recursive: true });
        yield* fs.writeFileString(path.join(externalTarget, "keep.txt"), "safe\n");

        const linkType = (yield* HostProcess.isWindows) ? "junction" : "dir";
        NodeFS.symlinkSync(innerTarget, internalLink, linkType);
        NodeFS.symlinkSync(externalTarget, externalLink, linkType);

        let sawDetachedRemove = false;
        let linksPresentBeforeRemove: boolean | null = null;
        const wrappedFs = FileSystem.make({
          ...fs,
          remove: (target, options) =>
            Effect.suspend(() => {
              if (options?.recursive && path.basename(target) === "checkout") {
                sawDetachedRemove = true;
                linksPresentBeforeRemove = [
                  path.join(target, ".next", "dangling-link"),
                  path.join(target, "ext-link"),
                ].some((linkPath) => {
                  try {
                    NodeFS.lstatSync(linkPath);
                    return true;
                  } catch {
                    return false;
                  }
                });
              }
              return fs.remove(target, options);
            }),
        });

        yield* removeLinkedWorktree({
          operation: "worktreeRemoval.test",
          cwd: repo,
          worktreePath: worktree,
          force: false,
          ignoreUntracked: true,
          execute: git.execute,
          run: (args, cwd) => git.execute({ operation: "worktreeRemoval.test", cwd, args }),
        }).pipe(Effect.provideService(FileSystem.FileSystem, wrappedFs));

        expect(sawDetachedRemove).toBe(true);
        expect(linksPresentBeforeRemove).toBe(false);
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(
          (yield* fs.readDirectory(root)).filter((name) => name.startsWith(".che-removing-")),
        ).toEqual([]);
        expect(yield* fs.readFileString(path.join(externalTarget, "keep.txt"))).toBe("safe\n");
      }),
  );

  it.effect("refuses forced recovery if an unrelated directory replaced the checkout", () =>
    Effect.gen(function* () {
      const { fs, path, git, repo, worktree, root } = yield* createWorktreeFixture;
      yield* fs.rename(worktree, path.join(root, "previous"));
      yield* fs.makeDirectory(worktree);
      const draft = path.join(worktree, "draft.txt");
      yield* fs.writeFileString(draft, "unrelated work");
      const error = yield* Effect.flip(
        git.removeWorktree({ cwd: repo, path: worktree, force: true }),
      );
      expect(error.detail).toContain("registration could not be confirmed");
      expect(yield* fs.readFileString(draft)).toBe("unrelated work");
    }),
  );

  it.effect.each(["commit", "switch", "lock", "nested"] as const)(
    "keeps a forced checkout after a %s during removal",
    (change) =>
      Effect.gen(function* () {
        const { fs, path, git, repo, worktree, runGit } = yield* createWorktreeFixture;
        const changed = FileSystem.make({
          ...fs,
          rename: (source, target) =>
            Effect.gen(function* () {
              if (source === worktree) {
                const args =
                  change === "commit"
                    ? ["commit", "--allow-empty", "-m", "late commit"]
                    : change === "switch"
                      ? ["switch", "-c", "new-work"]
                      : change === "lock"
                        ? ["worktree", "lock", worktree]
                        : ["worktree", "add", "--detach", path.join(worktree, "nested")];
                yield* runGit(worktree, args).pipe(Effect.orDie);
              }
              return yield* fs.rename(source, target);
            }),
        });
        const error = yield* removeLinkedWorktree({
          operation: "worktreeRemoval.test",
          cwd: repo,
          worktreePath: worktree,
          force: true,
          execute: git.execute,
          run: () => Effect.die("must not unregister a changed checkout"),
        }).pipe(Effect.provideService(FileSystem.FileSystem, changed), Effect.flip);
        expect(error._tag).toBe("GitCommandError");
        expect(yield* fs.exists(path.join(worktree, ".git"))).toBe(true);
        expect((yield* runGit(repo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          "branch refs/heads/main",
        );
        if (change === "commit") {
          expect((yield* runGit(worktree, ["log", "-1", "--format=%s"])).stdout.trim()).toBe(
            "late commit",
          );
        }
        if (change === "nested") {
          expect(yield* fs.exists(path.join(worktree, "nested", ".git"))).toBe(true);
        }
      }),
  );
});

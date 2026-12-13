import { GitCommandError } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/**
 * Git drops a worktree's metadata even when it fails to delete the folder partway, leaving a
 * folder no repository lists; Git for Windows before 2.54 also follows NTFS junctions. So mirror
 * Git's checks, detach the entire validated folder with one same-volume rename and keep it
 * intact until Git confirms removal. Links in the detached folder are never traversed.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A extends { readonly exitCode: number },
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  /** Only automatic cleanup configured to protect tracked changes can omit untracked files. */
  readonly ignoreUntracked?: boolean;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Deleting through a symlink would only unlink the alias and leave the checkout.
  const worktreePath = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => input.worktreePath));
  const gitFile = path.join(worktreePath, ".git");
  // Git refuses to remove a worktree with untracked files unless forced, but
  // its check honors `status.showUntrackedFiles=no` and would delete them.
  const statusConfig = ["-c", "status.showUntrackedFiles=normal"];
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked = yield* fileSystem.stat(gitFile).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
  if (!linked) {
    return yield* input.run(
      [
        ...statusConfig,
        "worktree",
        "remove",
        ...(input.force ? ["--force"] : []),
        "--",
        worktreePath,
      ],
      input.cwd,
    );
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  // Windows paths ignore case. Elsewhere two repositories' paths can differ only in case,
  // so the files themselves are compared.
  const samePath = (yield* HostProcess.isWindows)
    ? (left: string, right: string) =>
        Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
          Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
          Effect.orElseSucceed(() => false),
        )
    : (left: string, right: string) =>
        Effect.all([fileSystem.stat(left), fileSystem.stat(right)]).pipe(
          Effect.map(
            ([a, b]) =>
              a.dev === b.dev &&
              Option.isSome(a.ino) &&
              a.ino.value === Option.getOrUndefined(b.ino),
          ),
          Effect.orElseSucceed(() => false),
        );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  // `safe.bareRepository=explicit` refuses to discover a bare repository from its own folder,
  // so the common directory comes from the worktree, and `cwd` only has to be or discover it.
  const commonDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (!(yield* samePath(input.cwd, commonDir))) {
    const cwdCommonDir = path.resolve(
      input.cwd,
      (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
    );
    if (!(yield* samePath(cwdCommonDir, commonDir))) return yield* notAWorktree;
  }
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    // Folders, not `.git` files: a hard-linked copy of the checkout shares its `.git` file.
    Effect.flatMap((gitdir) => {
      const backlink = path.resolve(adminDir, gitdir.trim());
      return path.basename(backlink) === ".git"
        ? samePath(path.dirname(backlink), worktreePath)
        : Effect.succeed(false);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. Che passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  const verifyClean = (cwd: string, gitDir: string) =>
    gitOutput(
      cwd,
      [
        ...statusConfig,
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain",
        "--ignore-submodules=none",
        ...(input.ignoreUntracked ? ["--untracked-files=no"] : []),
      ],
      { GIT_DIR: gitDir, GIT_WORK_TREE: cwd, GIT_OPTIONAL_LOCKS: "0" },
    ).pipe(
      Effect.flatMap((status) =>
        status === ""
          ? Effect.void
          : Effect.fail(
              refuse(
                `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
              ),
            ),
      ),
    );
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    yield* verifyClean(worktreePath, gitFile);
  }

  const failedToDelete = (cause: unknown) => refuse(`failed to remove '${worktreePath}'`, cause);
  const original = yield* fileSystem.lstat(worktreePath).pipe(Effect.mapError(failedToDelete));
  if (original.type !== "Directory" || path.dirname(worktreePath) === worktreePath)
    return yield* notAWorktree;
  const stage = yield* fileSystem
    .makeTempDirectory({
      directory: path.dirname(worktreePath),
      prefix: ".che-removing-",
    })
    .pipe(Effect.mapError(failedToDelete));
  const detached = path.join(stage, "checkout");
  const registration = path.join(stage, "registration");
  let preserveBackup = false;
  // A failed rename leaves the live tree untouched. Never replace a checkout another process created.
  const restore = Effect.gen(function* () {
    const occupied = yield* fileSystem.lstat(worktreePath).pipe(
      Effect.as(true),
      Effect.catch((cause) => Effect.succeed(cause.reason._tag !== "NotFound")),
    );
    if (occupied)
      return yield* refuse(
        `'${worktreePath}' was recreated. The original is safe at '${detached}'.`,
      );
    // Git can remove HEAD and the index before failing on a locked metadata file.
    // Recreate missing entries without replacing anything another process wrote.
    yield* fileSystem
      .copy(registration, adminDir, { overwrite: false, preserveTimestamps: true })
      .pipe(
        Effect.mapError((cause) =>
          refuse(`Could not restore Git registration. Recovery files are at '${stage}'.`, cause),
        ),
      );
    yield* fileSystem
      .rename(detached, worktreePath)
      .pipe(
        Effect.mapError((cause) =>
          refuse(`Could not restore '${worktreePath}'. The original is at '${detached}'.`, cause),
        ),
      );
    preserveBackup = false;
  });
  const remove = Effect.gen(function* () {
    yield* fileSystem
      .copy(adminDir, registration, { preserveTimestamps: true })
      .pipe(Effect.mapError(failedToDelete));
    yield* fileSystem.rename(worktreePath, detached).pipe(Effect.mapError(failedToDelete));
    preserveBackup = true;
    const result = yield* Effect.gen(function* () {
      const moved = yield* fileSystem.lstat(detached).pipe(Effect.mapError(failedToDelete));
      if (
        moved.type !== "Directory" ||
        moved.dev !== original.dev ||
        (Option.isSome(original.ino) && original.ino.value !== Option.getOrUndefined(moved.ino))
      ) {
        return yield* notAWorktree;
      }
      // An editor can write between status and rename. Check the isolated folder
      // again before unregistering it. Relative .git files no longer resolve here.
      if (!input.force) yield* verifyClean(detached, adminDir);
      if (yield* fileSystem.exists(worktreePath).pipe(Effect.mapError(failedToDelete)))
        return yield* notAWorktree;
      return yield* input.run(
        [
          `--git-dir=${commonDir}`,
          "worktree",
          "remove",
          ...(input.force ? ["--force"] : []),
          "--",
          worktreePath,
        ],
        commonDir,
      );
    }).pipe(Effect.exit);
    if (result._tag === "Failure") {
      yield* restore;
      return yield* Effect.failCause(result.cause);
    }
    if (result.value.exitCode !== 0) yield* restore;
    else {
      preserveBackup = false;
      // A cleanup failure after Git committed must not turn a successful removal into a retry
      // against a possibly different checkout at the original path.
      yield* fileSystem.remove(detached, { recursive: true }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not finish clearing the detached worktree", {
            detached,
            cause,
          }),
        ),
      );
    }
    return result.value;
  });
  return yield* remove.pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        preserveBackup
          ? Effect.void
          : fileSystem
              .remove(registration, { recursive: true, force: true })
              .pipe(Effect.andThen(removeEmptyDirectory(stage)), Effect.ignore),
      ),
    ),
    Effect.uninterruptible,
  );
}, Effect.scoped);

import { GitCommandError } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { isNetworkPath, isSameOrInsideProjectPath } from "@cheche/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { workspaceFsPromises } from "../AsarSafeFileSystem.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

// Network paths stay lexical: resolving them on Windows can authenticate to a remote host.
export const worktreePathVariants = (fs: FileSystem.FileSystem, value: string) =>
  isNetworkPath(value)
    ? Effect.succeed([value])
    : fs.realPath(value).pipe(
        Effect.map((real) => [value, real]),
        Effect.orElseSucceed(() => [value]),
      );

interface WorktreeReservation {
  readonly kind: "bind" | "remove";
  readonly paths: ReadonlyArray<string>;
}

const reservations = new Set<WorktreeReservation>();

// Reject a competing bind instead of letting it resume against a path just removed.
// Checking and registering are synchronous; the scope covers the caller's final commit or rename.
export const reserveWorktree = (kind: WorktreeReservation["kind"], paths: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const held of reservations) {
        if (kind === "bind" && held.kind === "bind") continue;
        if (
          paths.some((path) =>
            held.paths.some(
              (other) =>
                (kind === "remove" && isSameOrInsideProjectPath(path, other)) ||
                (held.kind === "remove" && isSameOrInsideProjectPath(other, path)),
            ),
          )
        )
          return null;
      }
      const reservation = { kind, paths };
      reservations.add(reservation);
      return reservation;
    }),
    (reservation) =>
      Effect.sync(() => {
        if (reservation) reservations.delete(reservation);
      }),
  ).pipe(Effect.map((reservation) => reservation !== null));

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

class WorktreeCleanupError extends Schema.TaggedError<WorktreeCleanupError>()(
  "WorktreeCleanupError",
  {
    detached: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

// Links into the moved checkout (such as Next.js junctions in `.next`) can now dangle.
// Electron 44's recursive remove on Windows returns without deleting a tree that holds one.
const unlinkLinksRecursively = (root: string, path: Path.Path) =>
  Effect.promise(async () => {
    const pending = [root];
    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries;
      try {
        entries = await workspaceFsPromises.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const entryPath = path.join(current, entry.name);
        try {
          if (entry.isSymbolicLink()) {
            await workspaceFsPromises.unlink(entryPath);
          } else if (entry.isDirectory()) {
            pending.push(entryPath);
          } else if (!entry.isFile()) {
            const stat = await workspaceFsPromises.lstat(entryPath);
            if (stat.isSymbolicLink()) {
              await workspaceFsPromises.unlink(entryPath);
            } else if (stat.isDirectory()) {
              pending.push(entryPath);
            }
          }
        } catch {
          // Best-effort pre-unlink: continue walking remaining entries before recursive remove.
        }
      }
    }
  });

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

/** Re-read registrations from Git. A branch switch or commit leaves .git unchanged. */
export const worktreeRemovalIdentity = Effect.fn("WorktreeRemoval.identity")(function* (input: {
  readonly cwd: string;
  readonly worktreePath: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly commonDir?: string;
}) {
  const path = yield* Path.Path;
  const args = [
    ...(input.commonDir === undefined ? [] : [`--git-dir=${input.commonDir}`]),
    "worktree",
    "list",
    "--porcelain",
  ];
  const read = (nul: boolean) =>
    input.execute({
      operation: "WorktreeRemoval.identity",
      cwd: input.cwd,
      args: nul ? [...args, "-z"] : args,
      allowNonZeroExit: nul,
      maxOutputBytes: INDEX_LIST_MAX_BYTES,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
    });
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "WorktreeRemoval.identity",
      cwd: input.cwd,
      command: "git worktree list",
      detail,
    });
  const first = yield* read(true);
  // Git before 2.36 lacks -z. A quoted path in the fallback cannot confirm ownership.
  const result = first.exitCode === 0 ? first : yield* read(false);
  if (result.exitCode !== 0 || result.stdoutTruncated) {
    return yield* refuse("Could not read the complete worktree list. The checkout was kept.");
  }
  const listing = first.exitCode === 0 ? result.stdout : result.stdout.replaceAll("\n", "\0");
  let identity: string | undefined;
  for (const [index, record] of listing.split("\0\0").entries()) {
    if (!record) continue;
    const [header, ...fields] = record.split("\0");
    const folder = header?.startsWith("worktree ") ? header.slice("worktree ".length) : "";
    if (!path.isAbsolute(folder)) {
      return yield* refuse(
        "Could not confirm the registered worktree paths. The checkout was kept.",
      );
    }
    const relative = path.relative(input.worktreePath, folder);
    if (relative !== "") {
      if (
        !path.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep)
      ) {
        return yield* refuse(
          "Another registered worktree is inside this checkout. Remove it first.",
        );
      }
      continue;
    }
    if (fields.some((field) => field === "locked" || field.startsWith("locked "))) {
      return yield* refuse("Cannot remove a locked working tree.");
    }
    const head = fields.find((field) => /^HEAD [a-f0-9]{40,64}$/i.test(field));
    const branch = fields.find(
      (field) => field === "detached" || field.startsWith("branch refs/heads/"),
    );
    if (index === 0 || identity !== undefined || !head || !branch) {
      return yield* refuse("Could not confirm the linked checkout. The worktree was kept.");
    }
    identity = head + "\0" + branch;
  }
  if (identity === undefined) {
    return yield* refuse("The checkout is no longer registered. The worktree was kept.");
  }
  return identity;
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
    const pointer = `gitdir: ${adminDir}\n`;
    const writeGitFile = fileSystem.writeFileString(gitFile, pointer);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.readFileString(gitFile).pipe(
        Effect.flatMap((current) =>
          current === pointer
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
    // A replacement directory can occupy an old registration after an interrupted delete.
    // Never let --force remove an existing path without a confirmed checkout marker.
    if (
      input.force &&
      (yield* fileSystem.lstat(worktreePath).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
      ))
    ) {
      return yield* refuse(
        "The worktree registration could not be confirmed. The directory was kept.",
      );
    }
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
  const failedToDelete = (cause: unknown) => refuse(`failed to remove '${worktreePath}'`, cause);
  const original = yield* fileSystem.lstat(worktreePath).pipe(Effect.mapError(failedToDelete));
  if (original.type !== "Directory" || path.dirname(worktreePath) === worktreePath)
    return yield* notAWorktree;
  const registrationIdentity = worktreeRemovalIdentity({
    cwd: commonDir,
    commonDir,
    worktreePath,
    execute: input.execute,
  });
  const accepted = yield* registrationIdentity;
  const gitPointer = yield* fileSystem
    .readFileString(gitFile)
    .pipe(Effect.mapError(() => notAWorktree));
  const verifyClean = (cwd: string, gitDir: string) =>
    gitOutput(
      cwd,
      [
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain",
        "--ignore-submodules=none",
        input.ignoreUntracked ? "--untracked-files=no" : "--untracked-files=normal",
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
      const movedPointer = yield* fileSystem
        .readFileString(path.join(detached, ".git"))
        .pipe(Effect.mapError(() => notAWorktree));
      if (movedPointer !== gitPointer || (yield* registrationIdentity) !== accepted) {
        return yield* refuse(
          "The checkout changed while removing the worktree. The checkout was kept.",
        );
      }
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
      yield* unlinkLinksRecursively(detached, path).pipe(
        Effect.andThen(fileSystem.remove(detached, { recursive: true, force: true })),
        Effect.andThen(
          Effect.flatMap(fileSystem.exists(detached), (stillExists) =>
            stillExists
              ? Effect.fail(
                  new WorktreeCleanupError({
                    detached,
                    detail: `'${detached}' is still there after deleting it`,
                  }),
                )
              : Effect.void,
          ),
        ),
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

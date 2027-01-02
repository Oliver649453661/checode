import { trimAsciiWhitespace } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const GITDIR_POINTER_PATTERN = /^gitdir:\s*(.+?)\r?$/m;
const MAX_PARENT_WALK_DEPTH = 64;

interface ResolvedGitDirectory {
  readonly gitDir: string;
  readonly gitDirInfo: FileSystem.File.Info;
}

const realPathOrSelf = (fs: FileSystem.FileSystem, target: string) =>
  fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
const existsOrFalse = (fs: FileSystem.FileSystem, target: string) =>
  fs.exists(target).pipe(Effect.orElseSucceed(() => false));

const statOrMissing = (fs: FileSystem.FileSystem, target: string) =>
  fs.stat(target).pipe(
    Effect.map((info) => ({ _tag: "found" as const, info })),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ _tag: "missing" as const }),
    ),
    Effect.orElseSucceed(() => ({ _tag: "error" as const })),
  );

/**
 * Resolves `.git` (directory or `gitdir:` file) at `cwd`, optionally walking parent directories.
 * Returns `null` when confirmed outside Git, or `undefined` when callers must fall back to Git.
 */
export const resolveGitDirInProcess = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  options?: { readonly walkParents?: boolean },
): Effect.fn.Return<ResolvedGitDirectory | null | undefined> {
  const walkParents = options?.walkParents === true;
  let current = walkParents ? yield* realPathOrSelf(fs, path.resolve(cwd)) : cwd;
  let sawBareCandidate = false;
  const maxDepth = walkParents ? MAX_PARENT_WALK_DEPTH : 1;

  for (let depth = 0; depth < maxDepth; depth++) {
    const dotGitPath = path.join(current, ".git");
    const dotGitStat = yield* statOrMissing(fs, dotGitPath);
    if (dotGitStat._tag === "error") return undefined;
    if (dotGitStat._tag === "found") {
      if (dotGitStat.info.type === "Directory") {
        return { gitDir: yield* realPathOrSelf(fs, dotGitPath), gitDirInfo: dotGitStat.info };
      }
      if (dotGitStat.info.type !== "File") return undefined;
      const gitFile = yield* fs.readFileString(dotGitPath).pipe(Effect.option);
      const match = Option.isSome(gitFile) ? GITDIR_POINTER_PATTERN.exec(gitFile.value) : null;
      if (!match?.[1]) return undefined;
      const resolvedGitDir = path.resolve(current, match[1].trim());
      const resolvedInfo = yield* fs.stat(resolvedGitDir).pipe(Effect.option);
      if (Option.isNone(resolvedInfo) || resolvedInfo.value.type !== "Directory") return undefined;
      return {
        gitDir: yield* realPathOrSelf(fs, resolvedGitDir),
        gitDirInfo: resolvedInfo.value,
      };
    }
    if (!walkParents) return undefined;
    if (
      depth === 0 &&
      (yield* existsOrFalse(fs, path.join(current, "HEAD"))) &&
      (yield* existsOrFalse(fs, path.join(current, "objects")))
    ) {
      sawBareCandidate = true;
    }
    const parent = path.dirname(current);
    if (parent === current) return sawBareCandidate ? undefined : null;
    current = parent;
  }
  return undefined;
});

/** Resolves `commondir` for an already-located `gitDir`; returns `undefined` if unreadable or empty. */
export const resolveGitCommonDirFromGitDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  gitDir: string,
): Effect.fn.Return<string | undefined> {
  const commonDirPath = path.join(gitDir, "commondir");
  const stat = yield* statOrMissing(fs, commonDirPath);
  if (stat._tag === "missing") return gitDir;
  if (stat._tag === "error" || stat.info.type !== "File") return undefined;
  const content = yield* fs.readFileString(commonDirPath).pipe(Effect.option);
  if (Option.isNone(content)) return undefined;
  const trimmed = trimAsciiWhitespace(content.value);
  return trimmed.length === 0
    ? undefined
    : yield* realPathOrSelf(fs, path.resolve(gitDir, trimmed));
});

/** Resolves a worktree's Git common directory in-process; returns `null` outside Git or `undefined` to fall back. */
export const resolveGitCommonDirInProcess = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
): Effect.fn.Return<string | null | undefined> {
  const resolved = yield* resolveGitDirInProcess(fs, path, cwd, { walkParents: true });
  if (!resolved) return resolved;
  return (yield* existsOrFalse(fs, path.join(resolved.gitDir, "HEAD")))
    ? yield* resolveGitCommonDirFromGitDir(fs, path, resolved.gitDir)
    : undefined;
});

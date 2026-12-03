// @effect-diagnostics-next-line nodeBuiltinImport:off -- historical paths use the recorded machine's dialect, including on a different host.
import * as NodePath from "node:path";
import type {
  OrchestrationGetThreadChangesInput,
  OrchestrationGetThreadChangesResult,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadChangeEntry,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import { summarizeChangedFiles } from "@cheche/shared/changedFileKind";
import { recordedFileChanges } from "./recordedFileChanges.ts";

type Projection = OrchestrationV2ThreadProjection;
interface Records {
  thread: Pick<Projection["thread"], "worktreePath">;
  runs: ReadonlyArray<Pick<Projection["runs"][number], "id" | "ordinal" | "status">>;
  checkpointScopes: ReadonlyArray<
    Pick<Projection["checkpointScopes"][number], "id" | "runId" | "kind" | "cwd" | "repositoryPath">
  >;
  checkpoints: ReadonlyArray<
    Pick<
      Projection["checkpoints"][number],
      "runId" | "scopeId" | "appRunOrdinal" | "status" | "files" | "filesTotal"
    >
  >;
  turnItems: Projection["turnItems"];
}
const windowsPath = (path: string) => /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path);
const { win32, posix } = NodePath;

function resolveFile(cwd: string, path: string) {
  if (windowsPath(path)) return win32.normalize(path);
  if (path.startsWith("/")) return posix.normalize(path);
  return windowsPath(cwd) ? win32.join(cwd, path) : posix.join(cwd, path);
}

function relativeFile(cwd: string, file: string) {
  if (!cwd || windowsPath(file) !== windowsPath(cwd)) return file;
  return windowsPath(cwd)
    ? win32.relative(cwd, file).replaceAll("\\", "/")
    : posix.relative(cwd, file);
}

const fileKey = (file: string) => (windowsPath(file) ? file.toLowerCase() : file);

/** File counts come from the persisted thread history, independently of the current working tree. */
export function summarizeThreadChanges(
  records: Records,
  offset?: number,
  repositoryRoots: ReadonlyMap<string, string> = new Map(),
): OrchestrationGetThreadChangesResult {
  const runs = new Map(
    records.runs.filter((run) => run.status !== "rolled_back").map((run) => [run.id, run]),
  );
  const scopes = new Map(records.checkpointScopes.map((scope) => [scope.id, scope]));
  const roots = records.checkpointScopes.filter((scope) => scope.kind === "root_run");
  const rootByRun = new Map(roots.map((scope) => [scope.runId, scope.cwd]));
  const fallbackCwd = records.thread.worktreePath ?? roots[0]?.cwd ?? "";
  const cwdFor = (runId: RunId) => rootByRun.get(runId) ?? fallbackCwd;
  const files = new Map<string, { path: string; additions: number; deletions: number }>();
  const coveredByRun = new Map<RunId, Set<string>>();
  const entries: ThreadChangeEntry[] = [];
  let additions = 0;
  let deletions = 0;
  let entryCount = 0;
  let incomplete = false;
  function record(file: string, entry: Omit<ThreadChangeEntry, "path">) {
    const key = fileKey(file);
    const counts = files.get(key) ?? {
      path: windowsPath(file) ? file.replaceAll("\\", "/") : file,
      additions: 0,
      deletions: 0,
    };
    counts.additions += entry.additions ?? 0;
    counts.deletions += entry.deletions ?? 0;
    files.set(key, counts);
    additions += entry.additions ?? 0;
    deletions += entry.deletions ?? 0;
    incomplete ||= entry.additions === null || entry.deletions === null;
    entryCount++;
    if (offset === undefined) return;
    const relative = relativeFile(cwdFor(entry.runId), file);
    const outside = relative === ".." || relative.startsWith("../");
    entries.push({ ...entry, path: outside ? file : relative || file });
  }
  for (const checkpoint of records.checkpoints) {
    const run = checkpoint.runId && runs.get(checkpoint.runId);
    const scope = scopes.get(checkpoint.scopeId);
    if (!run || !scope || (checkpoint.appRunOrdinal === null && !scope.repositoryPath)) continue;
    if (checkpoint.status !== "ready") {
      incomplete ||= checkpoint.status === "missing" || checkpoint.status === "error";
      continue;
    }
    const covered = coveredByRun.get(run.id) ?? new Set<string>();
    incomplete ||= (checkpoint.filesTotal?.count ?? 0) > checkpoint.files.length;
    coveredByRun.set(run.id, covered);
    for (const changed of checkpoint.files) {
      const file = resolveFile(repositoryRoots.get(scope.cwd) ?? scope.cwd, changed.path);
      const key = fileKey(file);
      if (covered.has(key)) continue;
      covered.add(key);
      record(file, {
        runId: run.id,
        turn: run.ordinal,
        additions: changed.additions,
        deletions: changed.deletions,
        source: {
          kind: "checkpoint",
          filePath: scope.repositoryPath ? relativeFile(cwdFor(run.id), file) : changed.path,
        },
      });
    }
  }
  for (const item of records.turnItems) {
    if (
      item.type !== "file_change" ||
      item.status !== "completed" ||
      item.toolNonExecutionKind ||
      !item.runId
    )
      continue;
    const run = runs.get(item.runId);
    if (!run) continue;
    const cwd = cwdFor(run.id);
    const covered = coveredByRun.get(run.id);
    if (covered !== undefined) {
      if (item.changes?.length) {
        if (item.changes.every((change) => covered.has(fileKey(resolveFile(cwd, change.path))))) {
          continue;
        }
      } else if (covered.has(fileKey(resolveFile(cwd, item.fileName)))) {
        const diff = item.diffStr;
        const hasMultiplePatchSections =
          diff !== undefined &&
          /\n(?:Index:\s|diff\s|---\s|\+\+\+\s|={67})/.test(diff.slice(diff.indexOf("\n@@ ") + 1));
        if (!hasMultiplePatchSections) continue;
      }
    }
    const revision = DateTime.formatIso(item.updatedAt);
    for (const change of recordedFileChanges(item)) {
      const file = resolveFile(cwd, change.path);
      if (covered?.has(fileKey(file))) continue;
      record(file, {
        runId: run.id,
        turn: run.ordinal,
        additions: change.additions ?? null,
        deletions: change.deletions ?? null,
        source: { kind: "tool", itemId: item.id, revision },
      });
    }
  }
  if (offset !== undefined) entries.sort((a, b) => b.turn - a.turn || a.path.localeCompare(b.path));
  return {
    additions,
    deletions,
    fileCount: files.size,
    entryCount,
    incomplete,
    breakdown: summarizeChangedFiles([...files.values()]),
    entries: offset === undefined ? [] : entries.slice(offset, offset + 100),
  };
}

export const readThreadChanges = Effect.fn("ThreadChanges.read")(function* (
  input: OrchestrationGetThreadChangesInput,
  threads: ThreadManagementService["Service"],
  registry: VcsDriverRegistry["Service"],
) {
  const records = yield* threads.getThreadRecords(
    input.threadId,
    ["runs", "checkpointScopes", "checkpoints", "turnItems"],
    { turnItemTypes: ["file_change"], turnItemStatuses: ["completed"] },
  );
  // Git names files from the repository root even for a thread opened in a subdirectory.
  const withFiles = new Set(
    records.checkpoints.filter((cp) => cp.files.length > 0).map((cp) => cp.scopeId),
  );
  const folders = new Set(
    records.checkpointScopes
      .filter((scope) => !scope.repositoryPath && withFiles.has(scope.id))
      .map((scope) => scope.cwd),
  );
  const roots = yield* Effect.forEach(
    folders,
    (cwd) =>
      registry.detect({ cwd, requestedKind: "git" }).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((handle) => [cwd, handle?.repository.rootPath ?? cwd] as const),
      ),
    { concurrency: 4 },
  );
  return summarizeThreadChanges(records, input.offset, new Map(roots));
});

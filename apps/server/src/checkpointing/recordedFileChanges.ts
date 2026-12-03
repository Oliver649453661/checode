import type { OrchestrationV2FileChangeDetail, OrchestrationV2TurnItem } from "@cheche/contracts";
import { diffLines, parsePatch } from "diff";

type FileEdit = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
type Counts = { additions: number; deletions: number };

const TRANSPORT_SUFFIX = "\n… output truncated for transport";
function countLines(text: string) {
  let count = text && !text.endsWith("\n") ? 1 : 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

function patchFiles(text: string | undefined) {
  if (!text || text.endsWith(TRANSPORT_SUFFIX) || !/^(?:diff --git |--- |@@ )/m.test(text))
    return [];
  try {
    return parsePatch(text);
  } catch {
    return [];
  }
}

function pathMatches(recorded: string, header: string | undefined) {
  if (!header || header === "/dev/null") return false;
  const rawName = header.replace(/^[ab]\//, "");
  const win = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(recorded) || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(rawName);
  const name = win ? rawName.replaceAll("\\", "/").toLowerCase() : rawName;
  const path = win ? recorded.replaceAll("\\", "/").toLowerCase() : recorded;
  return path === name || path.endsWith("/" + name);
}

function textCounts(edit: FileEdit, change: OrchestrationV2FileChangeDetail): Counts | undefined {
  const add = change.operation === "add" || change.operation === "create";
  const remove = change.operation === "delete";
  const before = edit.oldStr ?? (add ? "" : undefined);
  const after = edit.newStr ?? (remove ? "" : undefined);
  if (before !== undefined && after !== undefined) {
    if (before.endsWith(TRANSPORT_SUFFIX) || after.endsWith(TRANSPORT_SUFFIX)) return;
    if (!before || !after) return { additions: countLines(after), deletions: countLines(before) };
    const lines = diffLines(before, after, { maxEditLength: 1_000 });
    if (lines)
      return lines.reduce(
        (sum, line) => ({
          additions: sum.additions + (line.added ? line.count : 0),
          deletions: sum.deletions + (line.removed ? line.count : 0),
        }),
        { additions: 0, deletions: 0 },
      );
  }
  // Codex records single-file creates and deletes as literal file contents.
  if ((add || remove) && edit.diffStr !== undefined && !edit.diffStr.endsWith(TRANSPORT_SUFFIX)) {
    const lines = countLines(edit.diffStr);
    return { additions: add ? lines : 0, deletions: remove ? lines : 0 };
  }
  if (change.oldPath && edit.diffStr === "") return { additions: 0, deletions: 0 };
  return undefined;
}

/** Per-file counts for old transcripts as well as edits about to have their patch text bounded. */
export function recordedFileChanges(
  edit: FileEdit,
): ReadonlyArray<OrchestrationV2FileChangeDetail> {
  const listed = edit.changes?.length ? edit.changes : undefined;
  if (listed?.every((change) => change.additions !== undefined && change.deletions !== undefined)) {
    return listed;
  }
  if (listed?.length === 1) {
    const only = listed[0]!;
    const additions = only.additions ?? edit.additions;
    const deletions = only.deletions ?? edit.deletions;
    if (additions !== undefined && deletions !== undefined) {
      return [{ ...only, additions, deletions }];
    }
  }
  const codexRaw =
    edit.nativeItemRef?.driver === "codex" &&
    listed?.length === 1 &&
    (listed[0]?.operation === "add" || listed[0]?.operation === "delete");
  const files = codexRaw ? [] : patchFiles(edit.diffStr);
  const pathsFromPatch =
    files.length > 1
      ? files.flatMap((file) => {
          const header = file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName;
          return header ? [{ operation: "edit", path: header.replace(/^[ab]\//, "") }] : [];
        })
      : [];
  const changes: ReadonlyArray<OrchestrationV2FileChangeDetail> =
    listed ??
    (pathsFromPatch.length ? pathsFromPatch : [{ path: edit.fileName, operation: "edit" }]);
  return changes.map((change, index) => {
    const single = changes.length === 1;
    const matches = (file: (typeof files)[number]) =>
      pathMatches(change.path, file.newFileName) ||
      pathMatches(change.oldPath ?? change.path, file.oldFileName);
    // Providers normally list files in patch order. Do not attach a mismatched section to a file.
    const ordered = files[index];
    const patch =
      ordered && ((single && files.length === 1) || matches(ordered))
        ? ordered
        : files.find(matches);
    let counts: Counts | undefined;
    if (patch && (patch.hunks.length > 0 || (patch.oldFileName && patch.newFileName))) {
      counts = { additions: 0, deletions: 0 };
      for (const hunk of patch.hunks) {
        for (const line of hunk.lines) {
          if (line.startsWith("+")) counts.additions++;
          else if (line.startsWith("-")) counts.deletions++;
        }
      }
    } else if (single) {
      counts = textCounts(edit, change);
    }
    const additions =
      change.additions ?? (single ? edit.additions : undefined) ?? counts?.additions;
    const deletions =
      change.deletions ?? (single ? edit.deletions : undefined) ?? counts?.deletions;
    return {
      ...change,
      ...(additions === undefined ? {} : { additions }),
      ...(deletions === undefined ? {} : { deletions }),
    };
  });
}

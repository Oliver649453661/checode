import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type {
  EnvironmentId,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@cheche/contracts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getRenderablePatch, resolveFileDiffPath, type RenderablePatch } from "~/lib/diffRendering";
import { reviewEnvironment } from "~/state/review";

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const FILE_BATCH_SIZE = 4;

export function useReviewFilePatches({
  enabled = true,
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  theme,
  previewInput,
  preview,
}: {
  enabled?: boolean;
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  theme: "light" | "dark";
  /** The preview the file list came from; a newer revision of it refreshes loaded patches. */
  previewInput: ReviewDiffPreviewInput | undefined;
  preview: RenderablePatch | null;
}) {
  const registry = useContext(RegistryContext);
  const scope = JSON.stringify([
    environmentId,
    cwd,
    source?.kind,
    source?.baseRef,
    source?.headRef,
    baseRef,
    ignoreWhitespace,
  ]);
  const [cache] = useState(createReviewPatchCache);
  const rows = cache.rows(source, scope);
  const files = rows.files;
  const automaticPaths = files.slice(0, FILE_BATCH_SIZE).map((file) => file.path);
  const [requested, setRequested] = useState(() => ({ scope, paths: automaticPaths }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = new Set([...previousPaths, ...automaticPaths]);
  const nextPaths = paths.size === previousPaths.length ? previousPaths : [...paths];
  if (requested.scope !== scope || nextPaths !== previousPaths) {
    setRequested({ scope, paths: nextPaths });
  }
  const queryAt = cache.queries(
    rows,
    enabled && environmentId && cwd && source
      ? {
          environmentId,
          sourceKind: source.kind,
          input: {
            cacheKey: scope,
            ...(previewInput ? { preview: previewInput } : {}),
            request: {
              cwd,
              ...(baseRef ? { baseRef } : {}),
              ...(source.kind === "commit" ? { commitSha: source.id } : {}),
              ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
              ignoreWhitespace,
            },
          },
        }
      : null,
  );
  // Reuse the same array reference sent to setRequested so selection keeps its atom across the commit.
  const selection = cache.selection(rows, queryAt, nextPaths, theme);
  const queriedPatchesAtom = selection.atom;
  const livePatches = useAtomValue(queriedPatchesAtom);
  const [retainedPatches, setRetainedPatches] = useState<{
    readonly scope: string;
    readonly patches: typeof livePatches;
  } | null>(null);
  if (
    enabled &&
    source !== null &&
    (retainedPatches?.scope !== scope || retainedPatches.patches !== livePatches)
  ) {
    setRetainedPatches({ scope, patches: livePatches });
  } else if (retainedPatches !== null && (source === null || retainedPatches.scope !== scope)) {
    setRetainedPatches(null);
  }
  const patches =
    !enabled && source !== null && retainedPatches?.scope === scope
      ? retainedPatches.patches
      : livePatches;
  const retry = useStableCallback((path: string) => {
    const index = selection.indices.find((index) => files[index]?.path === path);
    const query = index === undefined ? null : queryAt(index);
    if (query) registry.refresh(query);
  });
  const pendingIndex = files.findIndex((_, index) => {
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial";
  });
  const settledFileCount = source
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const requestFiles = (added: string[]) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      const next = new Set([...previous, ...added]);
      return next.size === previous.length ? current : { scope, paths: [...next] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback(() => {
    if (selection.indices.includes(settledFileCount)) return;
    requestFiles(
      files.slice(settledFileCount, settledFileCount + FILE_BATCH_SIZE).map((file) => file.path),
    );
  });
  const pendingFileBatchRef = useRef<{
    scope: string;
    paths: Set<string>;
    scheduled: boolean;
  }>({ scope: "", paths: new Set(), scheduled: false });
  const mountedRef = useRef(true);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- cancel coalesced file requests after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingFileBatchRef.current.paths.clear();
      pendingFileBatchRef.current.scheduled = false;
    };
  }, []);
  const requestFile = useStableCallback((path: string) => {
    if (!files.some((file) => file.path === path)) return;
    const batch = pendingFileBatchRef.current;
    if (batch.scope !== scope) {
      batch.scope = scope;
      batch.paths.clear();
    }
    batch.paths.add(path);
    if (batch.scheduled) return;
    batch.scheduled = true;
    queueMicrotask(() => {
      batch.scheduled = false;
      if (!mountedRef.current || batch.paths.size === 0) return;
      const batchScope = batch.scope;
      const added = [...batch.paths];
      batch.paths.clear();
      setRequested((current) => {
        if (current.scope !== batchScope) return current;
        const next = new Set([...current.paths, ...added]);
        return next.size === current.paths.length
          ? current
          : { scope: batchScope, paths: [...next] };
      });
    });
  });
  const renderableFiles = cache.renderableFiles(rows, source !== null, patches, preview);
  const fileStates = new Map(
    files.map((file, index) => {
      const patch = patches.get(index);
      return [
        file.path,
        {
          error:
            patch?._tag === "Failure" ||
            (patch?._tag === "Success" &&
              (patch.value.patch?.kind !== "files" ||
                !patch.value.patch.files.some(
                  (candidate) => resolveFileDiffPath(candidate) === file.path,
                ))),
          truncated: patch?._tag === "Success" && patch.value.source.truncated,
        },
      ] as const;
    }),
  );
  return {
    fileStates,
    isPending:
      enabled &&
      [...livePatches.values()].some((patch) => patch._tag === "Initial" || patch.waiting),
    retry,
    requestFile,
    renderableFiles,
    remainingFileCount: source ? files.length - settledFileCount : 0,
    loadNextFiles,
  };
}

type ReviewPatchQuery = ReturnType<typeof reviewEnvironment.diffFilePatch>;
type ReviewPatchQueryAt = (index: number) => ReviewPatchQuery | null;
type ReviewPatchRequest = {
  readonly environmentId: EnvironmentId;
  readonly sourceKind: ReviewDiffPreviewSource["kind"];
  readonly input: {
    readonly cacheKey: string;
    readonly preview?: ReviewDiffPreviewInput;
    readonly request: Omit<ReviewDiffPreviewInput, "file">;
  };
};
type ReviewFiles = NonNullable<ReviewDiffPreviewSource["files"]>;
interface ReviewPatchRows {
  readonly files: ReviewFiles;
  readonly pending: ReadonlyArray<FileDiffMetadata>;
}

function reviewFilePatchQueries(
  target: ReviewPatchRequest & { files: ReviewFiles },
): ReviewPatchQueryAt {
  const queries: Array<ReviewPatchQuery | undefined> = [];
  return (index) => {
    const file = target.files[index];
    if (!file) return null;
    return (queries[index] ??= reviewEnvironment.diffFilePatch({
      environmentId: target.environmentId,
      input: {
        ...target.input,
        request: {
          ...target.input.request,
          file: {
            path: file.path,
            previousPath: file.previousPath,
            ...(file.changeType ? { changeType: file.changeType } : {}),
            sourceKind: target.sourceKind,
          },
        },
      },
    }));
  };
}

const NO_QUERIES: ReviewPatchQueryAt = () => null;

/**
 * One mounted hook's sorted rows, placeholders, patch queries and aggregate atom, each kept while
 * its inputs hold. Rebuilding them per render made every loaded batch cost as much as all the
 * files requested before it.
 */
function createReviewPatchCache() {
  let rows:
    | (ReviewPatchRows & { readonly source: ReviewFiles | undefined; readonly scope: string })
    | undefined;
  let queries:
    | { readonly rows: ReviewPatchRows; readonly key: string; readonly at: ReviewPatchQueryAt }
    | undefined;
  let selection:
    | {
        readonly rows: ReviewPatchRows;
        readonly queryAt: ReviewPatchQueryAt;
        readonly paths: ReadonlyArray<string>;
        readonly theme: "light" | "dark";
        readonly indices: ReadonlyArray<number>;
        readonly atom: Atom.Atom<ReadonlyMap<number, ReviewPatchResult>>;
      }
    | undefined;
  let rendered:
    | {
        readonly rows: ReviewPatchRows;
        readonly hasSource: boolean;
        readonly patches: ReadonlyMap<number, ReviewPatchResult>;
        readonly preview: RenderablePatch | null;
        readonly files: ReadonlyArray<FileDiffMetadata>;
      }
    | undefined;
  return {
    rows(source: ReviewDiffPreviewSource | null, scope: string): ReviewPatchRows {
      const sourceFiles = source?.files;
      if (rows && rows.source === sourceFiles && rows.scope === scope) return rows;
      const files = sourceFiles?.toSorted((a, b) => filePathCollator.compare(a.path, b.path)) ?? [];
      rows = {
        source: sourceFiles,
        scope,
        files,
        pending: files.map((file) => ({
          name: file.path,
          ...(file.previousPath ? { prevName: file.previousPath } : {}),
          type: file.changeType ?? (file.previousPath ? "rename-changed" : "change"),
          hunks: [],
          additionLines: [],
          deletionLines: [],
          additionCharacterCount: 0,
          deletionCharacterCount: 0,
          splitLineCount: 0,
          unifiedLineCount: 0,
          isPartial: true,
          cacheKey: `${scope}:${file.path}:pending`,
        })),
      };
      return rows;
    },
    queries(current: ReviewPatchRows, request: ReviewPatchRequest | null): ReviewPatchQueryAt {
      if (!request) {
        // A hidden panel keeps its queries for the same rows; another file list releases them.
        if (queries?.rows !== current) queries = undefined;
        return NO_QUERIES;
      }
      const key = JSON.stringify(request);
      if (queries?.rows !== current || queries.key !== key) {
        queries = {
          rows: current,
          key,
          at: reviewFilePatchQueries({
            ...request,
            files: current.files,
          }),
        };
      }
      return queries.at;
    },
    selection(
      current: ReviewPatchRows,
      queryAt: ReviewPatchQueryAt,
      paths: ReadonlyArray<string>,
      theme: "light" | "dark",
    ) {
      if (
        selection?.rows === current &&
        selection.queryAt === queryAt &&
        selection.paths === paths &&
        selection.theme === theme
      ) {
        return selection;
      }
      const requested = new Set(paths);
      const parsed: Array<readonly [number, Atom.Atom<ReviewPatchResult>]> = [];
      for (const [index, file] of current.files.entries()) {
        const query = requested.has(file.path) ? queryAt(index) : null;
        if (query) parsed.push([index, parsedPatchAtom(theme, query)]);
      }
      selection = {
        rows: current,
        queryAt,
        paths,
        theme,
        indices: parsed.map(([index]) => index),
        atom: Atom.make((get) => new Map(parsed.map(([index, atom]) => [index, get(atom)]))),
      };
      return selection;
    },
    renderableFiles(
      current: ReviewPatchRows,
      hasSource: boolean,
      patches: ReadonlyMap<number, ReviewPatchResult>,
      preview: RenderablePatch | null,
    ): ReadonlyArray<FileDiffMetadata> {
      if (
        rendered?.rows === current &&
        rendered.hasSource === hasSource &&
        rendered.patches === patches &&
        rendered.preview === preview
      ) {
        return rendered.files;
      }
      const files = hasSource
        ? current.files.flatMap((file, index): FileDiffMetadata[] => {
            const result = patches.get(index);
            const value = result && Option.getOrUndefined(AsyncResult.value(result));
            if (value?.patch?.kind === "files") {
              const loaded = value.patch.files.filter(
                (candidate) => resolveFileDiffPath(candidate) === file.path,
              );
              if (loaded.length > 0) return loaded;
            }
            return [current.pending[index]!];
          })
        : (preview?.kind === "files" ? preview.files : []).toSorted((a, b) =>
            filePathCollator.compare(resolveFileDiffPath(a), resolveFileDiffPath(b)),
          );
      rendered = { rows: current, hasSource, patches, preview, files };
      return files;
    },
  };
}

function createParsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  return Atom.map(query, (result) =>
    AsyncResult.map(result, (source) => {
      let patch = getRenderablePatch(source.diff, `diff-panel:${theme}`, {
        compactPartialHunkOffsets: true,
      });
      if (patch?.kind === "files" && patch.files.length === 1 && source.files?.length === 1) {
        const stat = source.files[0]!;
        const file = { ...patch.files[0]!, name: stat.path };
        if (stat.previousPath !== null) file.prevName = stat.previousPath;
        else delete file.prevName;
        patch = { ...patch, files: [file] };
      }
      return { source, patch };
    }),
  );
}
type ParsedPatchAtom = ReturnType<typeof createParsedPatchAtom>;
type ReviewPatchResult = Atom.Type<ParsedPatchAtom>;

// Keyed weakly by the query, which the runtime already holds one of per target, so a parsed patch
// goes when its query does.
const parsedPatchAtoms = {
  light: new WeakMap<ReviewPatchQuery, ParsedPatchAtom>(),
  dark: new WeakMap<ReviewPatchQuery, ParsedPatchAtom>(),
};

function parsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  const cache = parsedPatchAtoms[theme];
  let atom = cache.get(query);
  if (!atom) {
    atom = createParsedPatchAtom(theme, query);
    cache.set(query, atom);
  }
  return atom;
}

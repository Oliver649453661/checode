import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@cheche/contracts";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode, type Ref } from "react";

import { composerTargetKey, type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelSessionStore, type DiffReviewDraft } from "~/diffPanelStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "../ui/button";
import { fnv1a32, resolveFileDiffPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  matchDiffReviewExcerpt,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];
const DRAFT_SYNC_DEBOUNCE_MS = 250;

interface AnnotatableDiffItem extends CodeViewDiffItem<DiffCommentAnnotationGroup> {
  readonly annotationsVersion: number;
}

function createAnnotatableDiffItemCache() {
  let previousById = new Map<string, AnnotatableDiffItem>();
  let previousItems: AnnotatableDiffItem[] = [];
  return {
    reconcile(nextItems: AnnotatableDiffItem[]): AnnotatableDiffItem[] {
      let same = nextItems.length === previousItems.length;
      const reused: AnnotatableDiffItem[] = new Array(nextItems.length);
      const nextById = new Map<string, AnnotatableDiffItem>();
      for (let index = 0; index < nextItems.length; index += 1) {
        const candidate = nextItems[index]!;
        const previous = previousById.get(candidate.id);
        const item =
          previous !== undefined &&
          previous.version === candidate.version &&
          previous.fileDiff === candidate.fileDiff &&
          previous.annotationsVersion === candidate.annotationsVersion &&
          previous.collapsed === candidate.collapsed
            ? previous
            : candidate;
        reused[index] = item;
        nextById.set(item.id, item);
        if (same && previousItems[index] !== item) same = false;
      }
      previousById = nextById;
      if (same) return previousItems;
      previousItems = reused;
      return reused;
    },
  };
}

function LocalDiffDraftAnnotation({
  draft,
  onSyncText,
  onCancel,
  onComment,
  onDelete,
  secondaryAction,
  ...props
}: Omit<ComponentProps<typeof DiffCommentAnnotation>, "kind" | "text" | "onTextChange"> & {
  readonly draft: DiffReviewDraft;
  readonly onSyncText: (draft: DiffReviewDraft, text: string, fromUnmount: boolean) => void;
}) {
  const [text, setText] = useState(draft.text);
  const latestTextRef = useRef(draft.text);
  const draftRef = useRef(draft);
  const syncRef = useRef(onSyncText);
  const dirtyRef = useRef(false);
  const closedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- keep unmount flush pointing at the latest draft anchor and sync callback
  useEffect(() => {
    draftRef.current = draft;
    syncRef.current = onSyncText;
  }, [draft, onSyncText]);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- flush pending debounced draft text on unmount so hidden or unmatched recovery preserves keystrokes
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (dirtyRef.current && !closedRef.current) {
        dirtyRef.current = false;
        syncRef.current(draftRef.current, latestTextRef.current, true);
      }
    },
    [],
  );

  const flushIfDirty = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!dirtyRef.current || closedRef.current) return;
    dirtyRef.current = false;
    syncRef.current(draftRef.current, latestTextRef.current, false);
  };

  const cancelPendingSync = () => {
    closedRef.current = true;
    dirtyRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleTextChange = (nextText: string) => {
    setText(nextText);
    latestTextRef.current = nextText;
    dirtyRef.current = true;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!dirtyRef.current || closedRef.current) return;
      dirtyRef.current = false;
      syncRef.current(draftRef.current, latestTextRef.current, false);
    }, DRAFT_SYNC_DEBOUNCE_MS);
  };

  return (
    <div
      className="contents"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) flushIfDirty();
      }}
    >
      <DiffCommentAnnotation
        {...props}
        kind="draft"
        text={text}
        onTextChange={handleTextChange}
        onCancel={() => {
          cancelPendingSync();
          onCancel();
        }}
        onComment={(submittedText) => {
          cancelPendingSync();
          onComment(submittedText);
        }}
        {...(onDelete
          ? {
              onDelete: () => {
                cancelPendingSync();
                onDelete();
              },
            }
          : {})}
        {...(secondaryAction
          ? {
              secondaryAction: {
                ...secondaryAction,
                onAction: (submittedText: string) => {
                  cancelPendingSync();
                  secondaryAction.onAction(submittedText);
                },
              },
            }
          : {})}
      />
    </div>
  );
}

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function appendAnnotationEntry(
  annotations: ReadonlyArray<DiffCommentLineAnnotation>,
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): DiffCommentLineAnnotation[] {
  const side = annotationSide(range);
  const annotationIndex = annotations.findIndex(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (annotationIndex < 0) {
    return [
      ...annotations,
      {
        side,
        lineNumber: range.end,
        metadata: { entries: [entry] },
      },
    ];
  }
  return annotations.map((annotation, index) =>
    index === annotationIndex
      ? {
          ...annotation,
          metadata: { entries: [...annotation.metadata.entries, entry] },
        }
      : annotation,
  );
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
  }>;
  reviewScope: string;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  onFileCollapsedChange: (fileKey: string, collapsed: boolean) => void;
  /** Git sends no patch for an image, so its row can show the file at this path instead. */
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function DiffReviewDraftRecovery({
  draft,
  target,
}: {
  draft: DiffReviewDraft;
  target: ScopedThreadRef | DraftId;
}) {
  const gt = useGT();
  const discard = () =>
    useDiffPanelSessionStore.getState().updateReviewDraft({ ...draft, text: "" });
  const edit = () => {
    const store = useComposerDraftStore.getState();
    const prompt = store.getComposerDraft(target)?.prompt ?? "";
    store.setPrompt(target, prompt ? `${prompt}\n\n${draft.text}` : draft.text);
    discard();
  };
  return (
    <div className="max-h-[40%] shrink-0 space-y-2 overflow-auto border-b border-border px-3 py-2 text-xs">
      <p role="status" className="wrap-anywhere text-warning-foreground">
        {gt`The original lines in ${{ path: draft.filePath }} could not be matched. Your comment is still saved.`}
      </p>
      <details>
        <summary>{gt`Show original lines`}</summary>
        <pre className="overflow-auto">{draft.excerpt}</pre>
      </details>
      <p className="whitespace-pre-wrap wrap-anywhere">{draft.text}</p>
      <div className="flex gap-2">
        <Button size="xs" onClick={edit}>{gt`Move text to composer`}</Button>
        <Button size="xs" variant="ghost-muted" onClick={discard}>{gt`Discard comment`}</Button>
      </div>
    </div>
  );
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  codeViewKey,
  files,
  reviewScope: scope,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableCodeViewProps) {
  const gt = useGT();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const owner = composerTargetKey(composerDraftTarget);
  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  const available = (entry: DiffReviewDraft) =>
    entry.scope === scope && filesByKey.has(entry.fileKey);
  const [emptyDraft, setEmptyDraft] = useState<DiffReviewDraft | null>(null);
  const saved = useDiffPanelSessionStore((state) => state.reviewDrafts.findLast(available));
  const updateReviewDraft = useDiffPanelSessionStore((state) => state.updateReviewDraft);
  const candidate = emptyDraft && available(emptyDraft) ? emptyDraft : saved;
  const originalFile = candidate && filesByKey.get(candidate.fileKey)?.fileDiff;
  const loaded = originalFile && !originalFile.cacheKey?.endsWith(":pending");
  const anchor =
    loaded && candidate
      ? matchDiffReviewExcerpt(originalFile, candidate.range, candidate.excerpt)
      : null;
  const draft = candidate && anchor ? { ...candidate, ...anchor } : null;
  const unmatched = loaded && candidate?.text && !anchor ? candidate : null;
  const draftAnnotation: DiffCommentLineAnnotation | null = draft
    ? {
        side: annotationSide(draft.range),
        lineNumber: draft.range.end,
        metadata: {
          entries: [
            {
              id: draft.id,
              kind: "draft",
              range: draft.range,
              rangeLabel: draft.rangeLabel,
              text: "",
            },
          ],
        },
      }
    : null;
  const syncDraftText = useStableCallback(
    (baseDraft: DiffReviewDraft, text: string, fromUnmount: boolean) => {
      const next = { ...baseDraft, text };
      if (!fromUnmount) {
        if (!text) setEmptyDraft(next);
        else setEmptyDraft((current) => (current?.id === baseDraft.id ? null : current));
      }
      updateReviewDraft(next);
    },
  );
  const clearDraft = () => {
    if (candidate) updateReviewDraft({ ...candidate, text: "" });
    setEmptyDraft(null);
    setSelectedLines(null);
  };
  const commentsByFilePath = new Map<string, ReviewCommentContext[]>();
  for (const comment of reviewComments) {
    if (
      comment.sectionId !== sectionId ||
      (comment.fenceLanguage ?? "diff") !== "diff" ||
      comment.text.trim().length === 0
    ) {
      continue;
    }
    const list = commentsByFilePath.get(comment.filePath);
    if (list) list.push(comment);
    else commentsByFilePath.set(comment.filePath, [comment]);
  }
  const [itemCache] = useState(createAnnotatableDiffItemCache);
  const rawItems: AnnotatableDiffItem[] = files.map(
    ({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
      const persisted = (commentsByFilePath.get(filePath) ?? EMPTY_REVIEW_COMMENTS).reduce<
        DiffCommentLineAnnotation[]
      >((annotations, comment) => {
        const range = restoreDiffReviewCommentRange(fileDiff, comment);
        if (!range) return annotations;
        return appendAnnotationEntry(annotations, range, {
          id: comment.id,
          kind: "comment",
          range,
          rangeLabel: comment.rangeLabel,
          text: comment.text,
        });
      }, []);
      const imagePath = imagePreviewPath?.(fileDiff) ?? null;
      const annotations = [
        ...persisted,
        ...(draft?.fileKey === fileKey && draftAnnotation ? [draftAnnotation] : []),
        ...(imagePath === null
          ? []
          : [{ side: "additions" as const, lineNumber: 0, metadata: { entries: [], imagePath } }]),
      ];
      const annotationsVersion = fnv1a32(
        `${imagePath ?? ""}:${annotations
          .flatMap((annotation) =>
            annotation.metadata.entries.map(
              (entry) =>
                `${entry.kind}:${entry.id}:${annotation.side}:${annotation.lineNumber}:${entry.range.start}:${entry.range.end}:${entry.range.side ?? ""}:${entry.range.endSide ?? ""}:${entry.rangeLabel}:${entry.text}`,
            ),
          )
          .join("|")}`,
      );
      return {
        id: fileKey,
        type: "diff",
        fileDiff,
        annotations,
        annotationsVersion,
        collapsed,
        version: fnv1a32(`${fileVersion}:${collapsed ? "1" : "0"}:${annotationsVersion}`),
      };
    },
  );
  const items = itemCache.reconcile(rawItems);

  const removeEntry = (entryId: string) => {
    setSelectedLines(null);
    if (draft?.id === entryId) {
      clearDraft();
    } else {
      removeReviewComment(composerDraftTarget, entryId);
    }
  };

  const submitEntry = (entryId: string, text: string) => {
    const entry = draft?.id === entryId ? draft : null;
    const file = draft ? filesByKey.get(draft.fileKey) : undefined;
    if (!entry || !file) return;
    const comment = buildDiffReviewComment({
      id: entry.id,
      sectionId,
      sectionTitle,
      filePath: file.filePath,
      fileDiff: file.fileDiff,
      range: entry.range,
      text,
    });
    if (!comment) return;
    addReviewComment(composerDraftTarget, comment);
    clearDraft();
  };

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range) return;
    const item = context.item;
    if (item.type !== "diff") return;
    const id = nextFileCommentId();
    const filePath = resolveFileDiffPath(item.fileDiff);
    const comment = buildDiffReviewComment({
      id,
      sectionId,
      sectionTitle,
      filePath,
      fileDiff: item.fileDiff,
      range,
      text: "",
    });
    if (!comment) return;
    const selection = comment.selection ?? range;
    setSelectedLines(null);
    setEmptyDraft({
      id,
      owner,
      scope,
      fileKey: item.id,
      filePath,
      range: selection,
      excerpt: comment.diff,
      text: "",
    });
  };

  return (
    <>
      {unmatched && <DiffReviewDraftRecovery draft={unmatched} target={composerDraftTarget} />}
      <StyledDiffCodeView<DiffCommentAnnotationGroup>
        key={codeViewKey}
        {...(viewerRef ? { viewerRef } : {})}
        {...(onScroll ? { onScroll } : {})}
        {...(className ? { className } : {})}
        {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
        {...(renderHeaderMetadata
          ? {
              renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
                item.type === "diff" ? renderHeaderMetadata(item.fileDiff) : null,
            }
          : {})}
        {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
        items={items}
        selectedLines={draft ? { id: draft.fileKey, range: draft.range } : selectedLines}
        onSelectedLinesChange={setSelectedLines}
        options={{
          ...options,
          enableGutterUtility: !draft,
          enableLineSelection: !draft,
          onGutterUtilityClick: beginComment,
          onItemCollapsedChange: (_item, nextItem) =>
            onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
        }}
        renderHeaderFilenameSuffix={(item) =>
          item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
        }
        renderHeaderPrefix={(item) =>
          item.type === "diff"
            ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
            : null
        }
        renderAnnotation={(...[annotation]) => {
          if (annotation.metadata.imagePath !== undefined) {
            return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
          }
          const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
          return (
            <div
              className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
            >
              {annotation.metadata.entries.map((entry) =>
                entry.kind === "draft" && draft?.id === entry.id ? (
                  <LocalDiffDraftAnnotation
                    key={entry.id}
                    draft={draft}
                    onSyncText={syncDraftText}
                    environmentId={environmentId}
                    projectId={projectId}
                    ownerKey={JSON.stringify([
                      environmentId,
                      composerDraftTarget,
                      codeViewKey,
                      entry.id,
                    ])}
                    rangeLabel={entry.rangeLabel}
                    onCancel={() => removeEntry(entry.id)}
                    onComment={(text) => submitEntry(entry.id, text)}
                    onDelete={() => removeEntry(entry.id)}
                    secondaryAction={{
                      label: gt({
                        context: "verb, quotes selected code into the prompt",
                      })`Quote`,
                      icon: <QuoteIcon className="size-3" aria-hidden="true" />,
                      allowEmpty: true,
                      onAction: (text: string) => submitEntry(entry.id, text),
                    }}
                  />
                ) : (
                  <DiffCommentAnnotation
                    key={entry.id}
                    environmentId={environmentId}
                    projectId={projectId}
                    ownerKey={JSON.stringify([
                      environmentId,
                      composerDraftTarget,
                      codeViewKey,
                      entry.id,
                    ])}
                    kind={entry.kind}
                    rangeLabel={entry.rangeLabel}
                    text={entry.text}
                    onCancel={() => removeEntry(entry.id)}
                    onComment={(text) => submitEntry(entry.id, text)}
                    onDelete={() => removeEntry(entry.id)}
                  />
                ),
              )}
            </div>
          );
        }}
      />
    </>
  );
}

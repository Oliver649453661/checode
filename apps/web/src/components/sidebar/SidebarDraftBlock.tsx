import { discardComposerDraft } from "../../lib/discardComposerDraft";
import type { ContextMenuSource } from "@cheche/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { assistantCitationsToPlainText } from "@cheche/shared/assistantCitations";
import { replaceComposerContextReferences } from "@cheche/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@cheche/shared/composerInlineTokens";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import {
  memo,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { EnvironmentProject } from "@cheche/client-runtime/state/shell";
import type { EnvironmentId } from "@cheche/contracts";
import { useShallow } from "zustand/react/shallow";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { useTerminalLabelsByThreadKey } from "~/state/terminalSessions";
import { resolveSidebarRowAccessibility } from "../Sidebar.logic";
import { usePendingKeyOwners } from "../chat/pendingKeys";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import {
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../../composerDraftStore";
import {
  draftPenClassName,
  draftSurfaceClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  sidebarCardHeightRem,
} from "./SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { resolveSidebarRowLines, type SidebarRowLayout } from "./sidebarRowLayout";

/**
 * As tall as a thread card with something for every item on the layout, but never shorter than the
 * draft's own two lines (header and preview).
 */
function draftCardHeightRem(layout: SidebarRowLayout): number {
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      layout[line].some((token) => token.id === "title"),
    ) ?? "middle";
  const lines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: layout.keepLines,
    hasContent: () => true,
  });
  const titleWraps = (["top", "middle", "bottom"] as const).some((line) =>
    layout[line].some((token) => token.id === "title" && token.form === "wrap"),
  );
  const threadCardHeight = sidebarCardHeightRem({
    middleFolds: lines.middle === null,
    bottomFolds: lines.bottom === null,
    titleLine,
    reservesWrappedTitle: titleWraps && (titleLine === "top" || layout.keepLines.length > 0),
  });
  return Math.max(threadCardHeight, 60 / 16);
}

const EMPTY_COMPOSER_PARTS = {
  prompt: "",
  images: [],
  persistedAttachments: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
} as const;

const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];
const EMPTY_WANTED_THREAD_KEYS: ReadonlySet<string> = new Set();
const EMPTY_PROJECTS: ReadonlyArray<EnvironmentProject> = [];

const draftTerminalRefPairsCache = new WeakMap<
  Readonly<Record<string, DraftSessionState>>,
  ReadonlyArray<string>
>();

function getDraftTerminalRefPairs(
  draftThreadsByThreadKey: Readonly<Record<string, DraftSessionState>>,
): ReadonlyArray<string> {
  const cached = draftTerminalRefPairsCache.get(draftThreadsByThreadKey);
  if (cached !== undefined) return cached;
  const refs: Array<readonly [EnvironmentId, string]> = [];
  for (const key in draftThreadsByThreadKey) {
    if (!Object.hasOwn(draftThreadsByThreadKey, key)) continue;
    const session = draftThreadsByThreadKey[key]!;
    if (session.promotedTo == null) refs.push([session.environmentId, session.threadId]);
  }
  if (refs.length === 0) {
    draftTerminalRefPairsCache.set(draftThreadsByThreadKey, EMPTY_STRINGS);
    return EMPTY_STRINGS;
  }
  refs.sort((left, right) =>
    left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0]),
  );
  const pairs: string[] = [];
  for (const [environmentId, threadId] of refs) {
    pairs.push(environmentId, threadId);
  }
  draftTerminalRefPairsCache.set(draftThreadsByThreadKey, pairs);
  return pairs;
}

const unpromotedDraftContentKeysCache = new WeakMap<
  Readonly<Record<string, DraftSessionState>>,
  WeakMap<Readonly<Record<string, true>>, ReadonlyArray<string>>
>();

function getUnpromotedDraftContentKeys(
  draftThreadsByThreadKey: Readonly<Record<string, DraftSessionState>>,
  hasUserContentByThreadKey: Readonly<Record<string, true>>,
): ReadonlyArray<string> {
  let byContent = unpromotedDraftContentKeysCache.get(draftThreadsByThreadKey);
  if (byContent === undefined) {
    byContent = new WeakMap();
    unpromotedDraftContentKeysCache.set(draftThreadsByThreadKey, byContent);
  }
  const cached = byContent.get(hasUserContentByThreadKey);
  if (cached !== undefined) return cached;
  const keys: string[] = [];
  for (const draftKey in draftThreadsByThreadKey) {
    if (!Object.hasOwn(draftThreadsByThreadKey, draftKey)) continue;
    const session = draftThreadsByThreadKey[draftKey]!;
    if (session.promotedTo == null && hasUserContentByThreadKey[draftKey] === true) {
      keys.push(draftKey);
    }
  }
  const result = keys.length === 0 ? EMPTY_STRINGS : keys;
  byContent.set(hasUserContentByThreadKey, result);
  return result;
}

/** Terminal labels for draft threads; an unsent draft stays listed while it has a terminal. */
export function useDraftTerminalLabels(): ReadonlyMap<string, string> {
  const draftRefPairs = useComposerDraftStore(
    useShallow((store) => getDraftTerminalRefPairs(store.draftThreadsByThreadKey)),
  );
  const { environmentIds, wantedThreadKeys } = (() => {
    if (draftRefPairs.length === 0) {
      return {
        environmentIds: EMPTY_ENVIRONMENT_IDS,
        wantedThreadKeys: EMPTY_WANTED_THREAD_KEYS,
      };
    }
    const envIds = new Set<EnvironmentId>();
    const threadKeys = new Set<string>();
    for (let index = 0; index < draftRefPairs.length; index += 2) {
      const environmentId = draftRefPairs[index] as EnvironmentId;
      const threadId = draftRefPairs[index + 1]!;
      envIds.add(environmentId);
      threadKeys.add(`${environmentId}:${threadId}`);
    }
    return {
      environmentIds: [...envIds],
      wantedThreadKeys: threadKeys,
    };
  })();
  return useTerminalLabelsByThreadKey(environmentIds, wantedThreadKeys);
}

export function draftTerminalLabel(
  session: DraftSessionState,
  terminalLabels: ReadonlyMap<string, string>,
): string | null {
  return terminalLabels.get(`${session.environmentId}:${session.threadId}`) ?? null;
}

const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  frozenComposer: ComposerThreadDraftState | null;
  fallbackLabel: string | null;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  isActive: boolean;
  jumpLabel: string | null;
  cardHeight: string;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { draftId, frozenComposer, onContextMenu, onDiscard, onNavigate } = props;
  const liveComposer = useComposerDraftStore((store) =>
    frozenComposer !== null ? null : (store.draftsByThreadKey[draftId] ?? null),
  );
  const composer = frozenComposer ?? liveComposer ?? EMPTY_COMPOSER_PARTS;
  const gt = useGT();
  const resolve = useMessages();
  const terminalLabels = terminalContextDisplayLabels(composer.terminalContexts, resolve);
  const promptPreview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(
          composer.prompt,
          (occurrence) =>
            (occurrence.kind === "terminal"
              ? terminalLabels.get(occurrence.contextId)
              : undefined) ?? occurrence.label,
        ),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  // images mirrors persistedAttachments once rehydration finishes; before
  // that only the persisted list is populated, hence max not sum.
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview =
    promptPreview.length > 0
      ? promptPreview
      : attachmentCount === 0 && props.fallbackLabel !== null
        ? props.fallbackLabel
        : gt`${plural(
            { count: attachmentCount },
            {
              one: part`${{ count: attachmentCount }} attachment`,
              other: part`${{ count: attachmentCount }} attachments`,
            },
          )}`;
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: gt`Unsent draft`,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const handleActivate = () => onNavigate(draftId);
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    // Keys targeting the nested discard button belong to the button:
    // preventDefault here would swallow Space's synthesized click and
    // navigate instead of discarding.
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContextMenu(draftId, { x: rect.left, y: rect.bottom }, "keyboard");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onNavigate(draftId);
    }
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(draftId, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleDiscard = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onDiscard(draftId);
  };
  return (
    <li className="list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive ? "bg-sidebar-row-active" : draftSurfaceClassName,
        )}
        onClick={handleActivate}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <div
          className="relative z-10 h-(--sidebar-card-height) px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)"
          style={{ "--sidebar-card-height": props.cardHeight } as CSSProperties}
        >
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            <SquarePenIcon aria-hidden className={draftPenClassName} />
            {props.project ? (
              <ProjectFavicon
                project={props.project}
                fallbackProjects={props.projectIconFallbacks}
                className="size-4 shrink-0"
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label">
              {props.projectDisplayName}
            </span>
            <span
              className={cn(
                "ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end",
                props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Discard draft`}
                    onClick={handleDiscard}
                    className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                }
                label={
                  <>
                    <T>Discard draft</T>
                  </>
                }
              />
              {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
            </span>
          </div>
          <div
            className="mt-0.5 truncate text-start text-sm font-medium text-foreground/90"
            dir={markdownProseDirection(preview)}
          >
            {preview}
          </div>
        </div>
      </div>
    </li>
  );
});

function listedDraftComposer(draftId: string | null): ComposerThreadDraftState | null {
  if (draftId === null) return null;
  const store = useComposerDraftStore.getState();
  const session = store.draftThreadsByThreadKey[draftId];
  const composer = store.draftsByThreadKey[draftId];
  return session &&
    session.promotedTo == null &&
    composer &&
    store.hasUserContentByThreadKey[draftId] === true
    ? composer
    : null;
}

/**
 * Unsent drafts listed above the threads, newest first. The open draft keeps the
 * row it had on arrival (frozen content), so its row and jump number stay put.
 */
export function useSidebarDrafts(
  scopedProjectKeys: ReadonlySet<string> | null,
  routeDraftId: string | null,
  terminalLabels: ReadonlyMap<string, string>,
  excludedEnvironmentIds?: ReadonlySet<string>,
): { draftIds: readonly DraftId[]; routeDraftComposer: ComposerThreadDraftState | null } {
  const [frozenRoute, setFrozenRoute] = useState<{
    routeDraftId: string | null;
    composer: ComposerThreadDraftState | null;
  }>({ routeDraftId: null, composer: null });
  if (frozenRoute.routeDraftId !== routeDraftId) {
    setFrozenRoute({ routeDraftId, composer: listedDraftComposer(routeDraftId) });
  }
  const routeDraftComposer =
    frozenRoute.routeDraftId === routeDraftId ? frozenRoute.composer : null;
  const pendingOwners = usePendingKeyOwners();
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const contentDraftKeys = useComposerDraftStore(
    useShallow((store) =>
      getUnpromotedDraftContentKeys(store.draftThreadsByThreadKey, store.hasUserContentByThreadKey),
    ),
  );
  const contentDraftKeySet = new Set(contentDraftKeys);
  const listed: [string, DraftSessionState][] = [];
  for (const [draftKey, session] of Object.entries(draftThreadsByThreadKey)) {
    if (session.promotedTo != null || excludedEnvironmentIds?.has(session.environmentId)) continue;
    if (
      scopedProjectKeys !== null &&
      !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
    ) {
      continue;
    }
    // Composer edits stay frozen while open; terminals and pending keys come and go live.
    const isListed =
      pendingOwners.has(draftKey) ||
      draftTerminalLabel(session, terminalLabels) !== null ||
      (draftKey === routeDraftId ? routeDraftComposer !== null : contentDraftKeySet.has(draftKey));
    if (isListed) listed.push([draftKey, session]);
  }
  listed.sort(([, left], [, right]) => right.createdAt.localeCompare(left.createdAt));
  const draftIds = listed.map(([draftKey]) => DraftId.make(draftKey));
  return { draftIds, routeDraftComposer };
}

export const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  draftIds: readonly DraftId[];
  routeDraftComposer: ComposerThreadDraftState | null;
  terminalLabels: ReadonlyMap<string, string>;
  jumpLabelByDraftId: ReadonlyMap<DraftId, string> | null;
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  projectIconFallbacksByKey?: ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  routeDraftId: string | null;
  layout: SidebarRowLayout;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const pendingOwners = usePendingKeyOwners();
  const gt = useGT();
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const drafts = props.draftIds.flatMap((draftId) => {
    const session = draftThreadsByThreadKey[draftId];
    const frozenComposer = draftId === props.routeDraftId ? props.routeDraftComposer : null;
    return session ? [{ draftId, session, frozenComposer }] : [];
  });
  if (drafts.length === 0) {
    return null;
  }
  const cardHeight = `${draftCardHeightRem(props.layout)}rem`;
  return (
    <>
      {drafts.map(({ frozenComposer, draftId, session }) => {
        const projectKey = `${session.environmentId}:${session.projectId}`;
        return (
          <SidebarDraftRow
            key={draftId}
            draftId={draftId}
            frozenComposer={frozenComposer}
            fallbackLabel={
              draftTerminalLabel(session, props.terminalLabels) ??
              (pendingOwners.has(draftId) ? gt`API key` : null)
            }
            project={props.projectByKey.get(projectKey) ?? null}
            projectIconFallbacks={
              props.projectIconFallbacksByKey?.get(projectKey) ?? EMPTY_PROJECTS
            }
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            isActive={draftId === props.routeDraftId}
            jumpLabel={props.jumpLabelByDraftId?.get(draftId) ?? null}
            cardHeight={cardHeight}
            onNavigate={props.onNavigateToDraft}
            onDiscard={discardComposerDraft}
            onContextMenu={props.onDraftContextMenu}
          />
        );
      })}
      <li
        aria-hidden
        data-testid="sidebar-draft-divider"
        className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
      />
    </>
  );
});

import { useNativeFileDrag } from "../../useNativeFileDrag";
import { useFileMetadata } from "../../hooks/useFileMetadata";
import { useAssetUrlState } from "../../assets/assetUrls";
import { formatFilePathForClipboard } from "@cheche/client-runtime/media-actions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@cheche/client-runtime/state/runtime";
import type { ContextMenuSource, EnvironmentId, ScopedThreadRef } from "@cheche/contracts";
import { memo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useGT } from "gt-react";
import { FolderIcon } from "lucide-react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import {
  shouldOpenMarkdownFileLinkInEditor,
  type MarkdownFileLinkMeta,
} from "../../markdown-links";
import type { markdownFileCopyPaths } from "../../markdownFileHostPath";
import { documentChipKindForFileName } from "../../pierre-icons";
import { ContextChip } from "../ContextChip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger, useSharedTooltip, withSharedTooltip } from "../ui/shared-tooltip";
import { FileTagChipContent } from "./FileTagChip";
import {
  hasMarkdownFilePrimaryAction,
  markdownFileCopyMenuItems,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";
import { focusedClipboard } from "../../threadPopoutStore";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";

export interface MarkdownFileLinkActions {
  readonly openApp: (meta: MarkdownFileLinkMeta) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openInEditor: (
    meta: MarkdownFileLinkMeta,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openInPanel: (
    meta: MarkdownFileLinkMeta,
    panelPath: string,
    isDirectory: boolean,
  ) => void;
  readonly resolveDragPath: (meta: MarkdownFileLinkMeta) => Promise<string>;
  readonly resolveCopyPaths: (
    meta: MarkdownFileLinkMeta,
  ) => Promise<ReturnType<typeof markdownFileCopyPaths>>;
  readonly openInBrowser: (filePath: string) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openMedia: (mediaPath: string, filePath: string) => void;
  readonly reveal: (meta: MarkdownFileLinkMeta) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly download: (meta: MarkdownFileLinkMeta) => void;
  readonly copyFile: (meta: MarkdownFileLinkMeta) => void;
}

interface MarkdownFileLinkProps {
  environmentId: EnvironmentId | null;
  fileLinkMeta: MarkdownFileLinkMeta;
  mediaPath: string;
  href: string;
  targetPath: string;
  iconPath: string;
  isAppBundle?: boolean;
  workspaceRelativePath: string | null;
  panelPath: string | null;
  label: string;
  /** Whether read aloud says this chip's file, rather than passing over it. */
  spoken: boolean;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  openInEditorMenuLabel: string;
  revealLabel?: string | undefined;
  canOpenApp: boolean;
  canUseShellActions: boolean;
  canOpenInBrowser: boolean;
  canOpenMedia: boolean;
  canReveal: boolean;
  canDownload: boolean;
  canCopyFile: boolean;
  actions: MarkdownFileLinkActions;
}

const MARKDOWN_FILE_LINK_CLASS_NAME = "chat-markdown-file-link";

export const MarkdownFileLink = memo(function MarkdownFileLink({
  environmentId,
  fileLinkMeta,
  mediaPath,
  href,
  targetPath,
  iconPath,
  isAppBundle = false,
  workspaceRelativePath,
  panelPath,
  label,
  spoken,
  copyMarkdown,
  theme,
  threadRef,
  openInEditorMenuLabel,
  revealLabel,
  canOpenApp,
  canUseShellActions,
  canOpenInBrowser,
  canOpenMedia,
  canReveal,
  canDownload,
  canCopyFile,
  actions,
}: MarkdownFileLinkProps) {
  const gt = useGT();
  const nativeDrag = useNativeFileDrag(environmentId, () => actions.resolveDragPath(fileLinkMeta));
  const isDirectory = useFileMetadata(environmentId, iconPath)?.kind === "directory";
  const canOpenInEditor = canOpenApp || canUseShellActions;
  const handleOpenInEditor = () => {
    if (!canOpenInEditor) {
      return;
    }
    void (async () => {
      try {
        const result = canOpenApp
          ? await actions.openApp(fileLinkMeta)
          : await actions.openInEditor(fileLinkMeta);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleOpenInFilePreview = () => {
    if (threadRef && panelPath) {
      actions.openInPanel(fileLinkMeta, panelPath, isDirectory);
      return;
    }
    if (canOpenMedia) {
      actions.openMedia(mediaPath, fileLinkMeta.filePath);
      return;
    }
    handleOpenInEditor();
  };

  const handleOpenInBrowser = () => {
    if (!canOpenInBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await actions.openInBrowser(fileLinkMeta.filePath);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file in browser`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file in browser`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleRevealInFileManager = () => {
    if (!canReveal) {
      return;
    }
    void (async () => {
      try {
        const result = await actions.reveal(fileLinkMeta);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to reveal file`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to reveal file`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleCopy = (resolveValue: () => Promise<string>, title: string) => {
    const failureTitle =
      title === "Relative path" ? gt`Failed to copy relative path` : gt`Failed to copy full path`;
    const value = resolveValue().then((text) => formatFilePathForClipboard(text, targetPath));
    const clipboard =
      typeof window === "undefined" || typeof navigator === "undefined"
        ? undefined
        : focusedClipboard();
    // Start the write before workspace lookup finishes so Safari retains the user gesture.
    const write = !clipboard?.writeText
      ? // Plain http has no async clipboard; the helper falls back to a copy command.
        value.then((text) => writeTextToClipboard(text))
      : typeof clipboard.write === "function" && typeof ClipboardItem !== "undefined"
        ? clipboard.write([
            new ClipboardItem({
              "text/plain": value.then((text) => new Blob([text], { type: "text/plain" })),
            }),
          ])
        : value.then((text) => clipboard.writeText(text));
    void Promise.all([write, value]).catch((error) => {
      reportMarkdownActionFailure(
        { operation: "copy-file-path", target: targetPath, copyTarget: title },
        error,
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: error instanceof Error ? error.message : gt`An error occurred.`,
        }),
      );
    });
  };

  const showFileContextMenu = async (
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;

    try {
      const copyItems = markdownFileCopyMenuItems({ targetPath, workspaceRelativePath });
      const clicked = await api.contextMenu.show(
        [
          ...(canOpenMedia ? ([{ id: "preview-media", label: gt`Preview media` }] as const) : []),
          ...(canOpenInEditor ? ([{ id: "open", label: openInEditorMenuLabel }] as const) : []),
          ...(canOpenInBrowser
            ? ([{ id: "open-in-browser", label: gt`Open in integrated browser` }] as const)
            : []),
          ...(canReveal && revealLabel ? ([{ id: "reveal", label: revealLabel }] as const) : []),
          ...(canDownload && !isDirectory
            ? ([
                { id: "download", label: gt({ context: "verb, saves a file" })`Download` },
              ] as const)
            : []),
          ...(canCopyFile && !isDirectory
            ? ([{ id: "copy-file", label: gt`Copy file` }] as const)
            : []),
          ...copyItems.map(({ id, label }) => ({ id, label })),
        ] as const,
        position,
        source,
      );

      if (clicked === "preview-media") {
        if (canOpenMedia) actions.openMedia(mediaPath, fileLinkMeta.filePath);
        return;
      }
      if (clicked === "open") {
        handleOpenInEditor();
        return;
      }
      if (clicked === "open-in-browser") {
        handleOpenInBrowser();
        return;
      }
      if (clicked === "reveal") {
        handleRevealInFileManager();
        return;
      }
      if (clicked === "download") {
        if (canDownload) actions.download(fileLinkMeta);
        return;
      }
      if (clicked === "copy-file") {
        if (canCopyFile) actions.copyFile(fileLinkMeta);
        return;
      }
      if (clicked === "copy-relative" || clicked === "copy-full") {
        handleCopy(
          () =>
            actions
              .resolveCopyPaths(fileLinkMeta)
              .then((paths) => (clicked === "copy-relative" ? paths.relativePath : paths.fullPath)),
          clicked === "copy-relative" ? "Relative path" : "Full path",
        );
      }
    } catch (cause) {
      reportMarkdownActionFailure(
        { operation: "show-file-context-menu", target: targetPath },
        cause,
      );
    }
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const position =
      event.clientX === 0 && event.clientY === 0
        ? (() => {
            const bounds = event.currentTarget.getBoundingClientRect();
            return { x: bounds.left, y: bounds.bottom };
          })()
        : { x: event.clientX, y: event.clientY };
    void showFileContextMenu(position, contextMenuSourceOf(event));
  };

  const canOpenInPanel = threadRef !== undefined && Boolean(panelPath);
  const hasPrimaryAction = hasMarkdownFilePrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
    canOpenMedia,
  });
  const useBrowserPrimaryAction = shouldUseMarkdownFileBrowserPrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
  });
  const chipKind = documentChipKindForFileName(iconPath) ?? "mention";

  const renderTooltipContent = () => (
    <WorkspaceEntryTooltip path={iconPath} label={targetPath} environmentId={environmentId} />
  );
  const sharedTooltip = useSharedTooltip({
    render: renderTooltipContent,
    contentKey: `${iconPath}\u0000${targetPath}`,
    variant: "path",
  });
  const chip = hasPrimaryAction ? (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<a href={href} />}
      className={MARKDOWN_FILE_LINK_CLASS_NAME}
      data-markdown-copy={copyMarkdown}
      data-spoken-file={spoken ? "" : undefined}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (canOpenInEditor && shouldOpenMarkdownFileLinkInEditor(event)) {
          handleOpenInEditor();
          return;
        }
        if (useBrowserPrimaryAction) {
          handleOpenInBrowser();
          return;
        }
        handleOpenInFilePreview();
      }}
      onAuxClick={(event) => {
        // Middle-clicking an <a> skips onClick and would open href as a broken app route.
        if (event.button === 1) event.preventDefault();
      }}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? <AppBundleIcon environmentId={environmentId} path={iconPath} /> : undefined
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  ) : (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<button type="button" />}
      aria-label={gt`File options for ${{ label }}`}
      aria-haspopup="menu"
      className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, "select-text")}
      data-markdown-copy={copyMarkdown}
      data-spoken-file={spoken ? "" : undefined}
      onClick={handleContextMenu}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? <AppBundleIcon environmentId={environmentId} path={iconPath} /> : undefined
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  );
  if (sharedTooltip) return withSharedTooltip(chip, sharedTooltip);
  return (
    <SharedTooltipTrigger
      render={chip}
      label={renderTooltipContent()}
      variant="path"
      className="pointer-events-auto"
    />
  );
}, areMarkdownFileLinkPropsEqual);

function areFileLinkMetasEqual(
  previous: MarkdownFileLinkMeta,
  next: MarkdownFileLinkMeta,
): boolean {
  return (
    previous === next ||
    (previous.filePath === next.filePath &&
      previous.targetPath === next.targetPath &&
      previous.workspaceRelativePath === next.workspaceRelativePath &&
      previous.workspaceLookupPath === next.workspaceLookupPath &&
      previous.basename === next.basename &&
      previous.line === next.line &&
      previous.column === next.column &&
      previous.endLine === next.endLine)
  );
}

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.environmentId === next.environmentId &&
    previous.workspaceRelativePath === next.workspaceRelativePath &&
    previous.panelPath === next.panelPath &&
    previous.label === next.label &&
    previous.spoken === next.spoken &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef === next.threadRef &&
    previous.isAppBundle === next.isAppBundle &&
    previous.mediaPath === next.mediaPath &&
    previous.openInEditorMenuLabel === next.openInEditorMenuLabel &&
    previous.revealLabel === next.revealLabel &&
    previous.canOpenApp === next.canOpenApp &&
    previous.canUseShellActions === next.canUseShellActions &&
    previous.canOpenInBrowser === next.canOpenInBrowser &&
    previous.canOpenMedia === next.canOpenMedia &&
    previous.canReveal === next.canReveal &&
    previous.canDownload === next.canDownload &&
    previous.canCopyFile === next.canCopyFile &&
    previous.actions === next.actions &&
    areFileLinkMetasEqual(previous.fileLinkMeta, next.fileLinkMeta)
  );
}

function AppBundleIcon(props: { environmentId: EnvironmentId | null; path: string }) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "native-app-icon",
    app: { _tag: "app-path", path: props.path },
  });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const url = asset._tag === "Success" && asset.url !== failedUrl ? asset.url : null;
  const loaded = url !== null && loadedUrl === url;
  return (
    <span
      data-app-bundle-icon=""
      aria-hidden="true"
      className="relative me-[0.2em] inline-block size-[1em] align-[calc((1cap-1em)/2)]"
    >
      <FolderIcon className={cn("size-full text-icon-muted", loaded && "invisible")} />
      {url !== null && (
        <img
          src={url}
          alt=""
          className={cn("absolute inset-0 size-full object-contain", !loaded && "invisible")}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      )}
    </span>
  );
}

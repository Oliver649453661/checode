import { AuthOrchestrationReadScope, ThreadId, type EnvironmentId } from "@cheche/contracts";
import {
  prepareThreadMarkdown,
  threadExportSnapshot,
} from "@cheche/client-runtime/threadMarkdownExport";
import { msg } from "gt-react-native";
import { runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { m } from "../../i18n/messages";
import { useEffect, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { writeGeneratedAttachmentFile } from "../../lib/attachmentDownload";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreads } from "../../state/threads";

async function shareMarkdown(
  document: { readonly fileName: string; readonly markdown: string },
  signal: AbortSignal,
  canRead: () => boolean,
) {
  const file = await writeGeneratedAttachmentFile({
    bytes: new TextEncoder().encode(document.markdown),
    attachment: { name: document.fileName, mimeType: "text/markdown" },
  });
  try {
    if (canRead()) await file.share(signal);
  } finally {
    file.dispose();
  }
}

async function copyMarkdown(markdown: string, canRead: () => boolean) {
  const Clipboard = await import("expo-clipboard");
  if (!canRead()) return;
  notifyClipboardWriteStart();
  await Clipboard.setStringAsync(markdown);
}

export async function exportThreadMarkdown(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: string,
  signal: AbortSignal,
) {
  const canRead = () =>
    !signal.aborted && readEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const onError = (message: string) => {
    if (canRead()) Dialog.alert(m(msg("Could not export chat")), message);
  };
  const confirm = (message: string, confirmText: string) =>
    new Promise<boolean>((done) => {
      Dialog.confirm({
        title: m(msg("Export Markdown")),
        message,
        confirmText,
        onConfirm: () => done(true),
        onCancel: () => done(false),
      });
    });
  try {
    const document = await prepareThreadMarkdown({
      threadId,
      title,
      resolve: m,
      signal,
      canRead,
      readSnapshot: () =>
        threadExportSnapshot(
          appAtomRegistry.get(environmentThreads.stateAtom(environmentId, threadId)),
        ),
      fetchTranscript: () =>
        runAtomCommand(
          appAtomRegistry,
          orchestrationEnvironment.threadTranscript,
          { environmentId, input: { threadId } },
          { signal, reportFailure: false },
        ),
      confirmPartial: (message) => confirm(message, m(msg("Export loaded messages"))),
      onError,
    });
    if (!document || !canRead()) return;
    const shared = await shareMarkdown(document, signal, canRead).then(
      () => true,
      () => false,
    );
    if (shared || !canRead()) return;
    if (
      await confirm(
        m(msg("Could not open the share sheet. Copy the Markdown instead?")),
        m(msg("Copy Markdown")),
      )
    ) {
      await copyMarkdown(document.markdown, canRead);
    }
  } catch {
    onError(m(msg("Please try again.")));
  }
}

export function useThreadMarkdownExport(input: {
  readonly environmentId: EnvironmentId;
  readonly rawThreadId: string;
  readonly title: string;
  readonly enabled: boolean;
}) {
  const { environmentId, rawThreadId, title, enabled } = input;
  const source = enabled ? `${environmentId}:${rawThreadId}` : null;
  const [exporting, setExporting] = useState<string | null>(null);
  const current = useRef<{ source: string; controller: AbortController } | null>(null);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- a share sheet must not open for a previous thread or a revoked session
  useEffect(
    () => () => {
      if (current.current?.source !== source) return;
      current.current.controller.abort();
      current.current = null;
    },
    [source],
  );

  const exportMarkdown = () => {
    if (!source || current.current) return;
    const threadId = ThreadId.make(rawThreadId);
    const controller = new AbortController();
    const { signal } = controller;
    current.current = { source, controller };
    setExporting(source);
    void exportThreadMarkdown(environmentId, threadId, title, signal).finally(() => {
      if (current.current?.controller === controller) {
        current.current = null;
        setExporting(null);
      }
    });
  };
  return { exporting: source !== null && exporting === source, exportMarkdown };
}

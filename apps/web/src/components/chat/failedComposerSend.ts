import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  ScopedThreadRef,
} from "@cheche/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@cheche/shared/composerContextClipboard";
import { msg } from "gt-react";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { readAttachmentUpload } from "~/lib/attachmentUploadQueue";
import {
  asKnownContextRecord,
  copyableAttachmentContextRecord,
} from "~/lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "~/lib/composerContextReferences";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import type { ComposerSendSnapshot } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Keep a failed message recoverable without merging it into a newer draft. */
export function notifyFailedComposerSend({
  source,
  snapshot,
  context,
  uncertain,
}: {
  readonly source: ScopedThreadRef;
  readonly snapshot: ComposerSendSnapshot;
  readonly context: OrchestrationMessageContext | undefined;
  readonly uncertain: boolean;
}) {
  const inline = new Set(collectInlineContextIds(snapshot.draftText));
  const records: ComposerContextRecord[] = [];
  const screenshots = new Set<string>();
  for (const candidate of context?.records ?? []) {
    if (!inline.has(candidate.contextId)) continue;
    const record = asKnownContextRecord(candidate);
    if (record?.kind === "image" || record?.kind === "file") continue;
    records.push(candidate);
    if (record?.kind === "preview-annotation" && record.screenshotContextId) {
      screenshots.add(record.screenshotContextId);
    }
  }
  const files = new Map<string, File>();
  const references: string[] = [];
  for (const attachment of snapshot.attachments) {
    const record = copyableAttachmentContextRecord(attachment, readAttachmentUpload(attachment.id));
    if (!record) continue;
    records.push(record);
    if (attachment.file) files.set(record.attachmentId, attachment.file);
    if (!inline.has(record.contextId) && !screenshots.has(record.contextId)) {
      references.push(formatInlineContextReference(record));
    }
  }
  // An image on the attachment shelf can be the entire message.
  const text = [snapshot.draftText, references.join(" ")].filter(Boolean).join("\n");
  const fragment =
    records.length > 0 ? encodeComposerContextFragment({ version: 1, source, records }) : null;
  const copy = () => {
    if (fragment) rememberCopiedComposerAttachments(source.environmentId, files);
    void writeTextToClipboard(
      text,
      {
        target: "failed message",
        unavailableMessage: msg("Clipboard API is unavailable while copying failed message."),
        failureMessage: msg("Failed to copy failed message to the clipboard."),
      },
      fragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment } : undefined,
      { requireHtml: fragment !== null },
    ).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            error instanceof Error
              ? error.message
              : m(msg("Failed to copy failed message to the clipboard.")),
        }),
      );
    });
  };
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: uncertain ? m(msg("Message may not have been sent")) : m(msg("Message not sent")),
      description:
        text && !uncertain
          ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
          : m(msg("Your new draft was kept.")),
      // This notice owns the only copy until the user dismisses it.
      timeout: 0,
      data: { hideCopyButton: true },
      ...(text ? { actionProps: { children: m(msg("Copy message")), onClick: copy } } : {}),
    }),
  );
}

import { deletePendingAttachmentUpload } from "@cheche/client-runtime/state/attachments";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@cheche/contracts";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { attachmentEnvironment } from "../state/attachments";
import { readEnvironmentScope } from "../state/session";

type CancelPreparingFn = (targetKey: string) => void;
type ReleaseDraftAttachmentsFn = (
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
) => void;

let cancelPreparing: CancelPreparingFn | null = null;
let releaseAttachments: ReleaseDraftAttachmentsFn | null = null;

/** Lets discard helpers stay off the byte-0 graph until composer image/upload modules load. */
export function registerPreparingComposerImagesCanceler(fn: CancelPreparingFn): void {
  cancelPreparing = fn;
}

export function registerDraftAttachmentsReleaser(fn: ReleaseDraftAttachmentsFn): void {
  releaseAttachments = fn;
}

export function cancelRegisteredPreparingComposerImages(targetKey: string): void {
  cancelPreparing?.(targetKey);
}

export function deletePendingUpload(environmentId: EnvironmentId, attachmentId: string): void {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  deletePendingAttachmentUpload({
    registry: appAtomRegistry,
    remove: attachmentEnvironment.remove,
    environmentId,
    attachmentId,
  });
}

export function releaseRegisteredDraftAttachments(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
): void {
  if (releaseAttachments) return releaseAttachments(attachments);
  // Before the composer loads, only restored files can own a pending upload.
  for (const file of attachments) {
    if (file.type === "file" && file.uploadEnvironmentId && file.uploadedAttachmentId) {
      deletePendingUpload(file.uploadEnvironmentId, file.uploadedAttachmentId);
    }
  }
}

import { useAtomValue } from "@effect/atom-react";
import { IMAGE_ATTACHMENT_MAX_EDGE } from "@cheche/client-runtime/image-attachment-size";
import {
  attachmentUploadError,
  type AttachmentUploadStatus,
  createAttachmentUploadRegistry,
} from "@cheche/client-runtime/state/attachment-uploads";
import {
  clampFileAttachmentUploadBytes,
  createAttachmentEnvironmentAtoms,
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@cheche/client-runtime/state/attachments";
import { resolveAssetUrl } from "@cheche/client-runtime/state/assets";
import { runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { shouldRetryThreadOutboxDelivery } from "@cheche/client-runtime/state/thread-outbox";
import { nextPastedTextFileName } from "@cheche/client-runtime/text-paste";
import {
  AuthOrchestrationOperateScope,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ServerConfig,
} from "@cheche/contracts";
import { CheUIKit, type PickedAttachment } from "app-cheuikit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { randomUUID, chePlatform } from "../platform/native.ts";
import { showAlert } from "../ui/uikit.ts";
import { assetEnvironment } from "./assets.ts";
import { environmentPresentations } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "./server.ts";

/** A picked photo, video or file waiting in a composer, copied into the app's cache. */
export type DraftAttachment = PickedAttachment & {
  readonly id: string;
  readonly kind: "image" | "video" | "file";
};

type Draft = {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
};
type UploadRequest = {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment;
};

const EMPTY: ReadonlyArray<DraftAttachment> = [];
const draftsAtom = Atom.make<Readonly<Record<string, Draft>>>({}).pipe(Atom.keepAlive);
/** The outbox's unsent chats. Their uploads are held like a draft's, so a retry joins them. */
export const unsentAttachmentsAtom = Atom.make<ReadonlyArray<Draft>>([]).pipe(Atom.keepAlive);
export const draftAttachmentKeysAtom = Atom.map(draftsAtom, Object.keys);
const draftAttachmentsAtom = Atom.family((key: string) =>
  Atom.map(draftsAtom, (drafts) => drafts[key]?.attachments ?? EMPTY),
);
// A canceled edit and its replacement can use the same key while native copies are still running.
const pendingImportsAtom = Atom.family((_key: string) => Atom.make<ReadonlyArray<symbol>>([]));

// A picker can dismiss before its files have been copied into the draft.
function trackImport<Input extends { readonly key: string }, Result>(
  run: (input: Input, isCurrent: () => boolean) => Promise<Result>,
) {
  return async (input: Input) => {
    const pending = pendingImportsAtom(input.key);
    const release = appAtomRegistry.mount(pending);
    const id = Symbol();
    appAtomRegistry.update(pending, (ids) => [...ids, id]);
    try {
      return await run(input, () => appAtomRegistry.get(pending).includes(id));
    } finally {
      appAtomRegistry.update(pending, (ids) => ids.filter((other) => other !== id));
      release();
    }
  };
}

export function useDraftImportsPending(key: string): boolean {
  return useAtomValue(pendingImportsAtom(key)).length > 0;
}

export function draftImportsPending(key: string): boolean {
  return appAtomRegistry.get(pendingImportsAtom(key)).length > 0;
}
const uploadStatusesAtom = Atom.make<Readonly<Record<string, AttachmentUploadStatus>>>({}).pipe(
  Atom.keepAlive,
);
const uploadStatusAtom = Atom.family((key: string) =>
  Atom.map(uploadStatusesAtom, (statuses) => statuses[key]),
);

const attachmentCommands = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
const uploadKey = (environmentId: EnvironmentId, attachmentId: string) =>
  `${environmentId}:${attachmentId}`;

export function useDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return useAtomValue(draftAttachmentsAtom(key));
}

export function useAttachmentUploadStatus(
  environmentId: EnvironmentId,
  attachmentId: string,
): AttachmentUploadStatus | undefined {
  return useAtomValue(uploadStatusAtom(uploadKey(environmentId, attachmentId)));
}

type UploadConfig = Pick<ServerConfig, "environment"> | null;

/** apps/mobile's canUploadComposerAttachment: images need an upload-capable host, files its file cap. */
function canUpload(attachment: DraftAttachment, config: UploadConfig): boolean {
  const capabilities = config?.environment.capabilities;
  if (capabilities === undefined) return false;
  if (attachment.kind === "image") return true;
  return (
    capabilities.fileAttachments !== undefined &&
    attachment.sizeBytes <=
      clampFileAttachmentUploadBytes(capabilities.fileAttachments.maxUploadBytes)
  );
}

function imageMimeType(attachment: DraftAttachment) {
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (type) => type === attachment.mimeType.toLowerCase(),
  );
  if (mimeType === undefined) throw new Error(`Unsupported image type for '${attachment.name}'.`);
  return mimeType;
}

function uploadInput(attachment: DraftAttachment) {
  const fields = { name: attachment.name, sizeBytes: attachment.sizeBytes };
  return attachment.kind === "image"
    ? { ...fields, mimeType: imageMimeType(attachment) }
    : { type: "file" as const, ...fields, mimeType: attachment.mimeType };
}

function attachmentReference(
  attachment: DraftAttachment,
  id: string,
): ChatImageAttachment | ChatFileAttachment {
  const fields = { id, name: attachment.name, sizeBytes: attachment.sizeBytes };
  return attachment.kind === "image"
    ? { type: "image", ...fields, mimeType: imageMimeType(attachment) }
    : { type: "file", ...fields, mimeType: attachment.mimeType };
}

const UPLOAD_STALL_CHECK_MS = 10_000;

/** Streams the cached file to the upload URL natively; aborting the signal cancels it. */
async function transfer(
  url: string,
  attachment: DraftAttachment,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
  onTransportFailure: () => void,
): Promise<void> {
  const contentType = attachment.kind === "image" ? imageMimeType(attachment) : attachment.mimeType;
  const id = randomUUID();
  const cancel = () => chePlatform().cancelUpload(id);
  signal.addEventListener("abort", cancel);
  // Native uploads to an origin that stopped accepting connections can hang without rejecting.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStallCheck = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      onTransportFailure();
      armStallCheck();
    }, UPLOAD_STALL_CHECK_MS);
  };
  armStallCheck();
  let status: number;
  try {
    status = await chePlatform().uploadCacheFile(
      id,
      url,
      attachment.path,
      contentType,
      (progress) => {
        armStallCheck();
        onProgress(progress);
      },
    );
  } catch (cause) {
    if (!signal.aborted) {
      onTransportFailure();
      throw Object.assign(
        cause instanceof Error ? cause : new Error(`Upload failed for '${attachment.name}'.`),
        { transportFailure: true },
      );
    }
    throw cause;
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener("abort", cancel);
  }
  if (status < 200 || status >= 300) {
    throw Object.assign(new Error(`Upload failed for '${attachment.name}' (${status}).`), {
      httpStatus: status,
    });
  }
}

const uploadAttachment = Effect.fn("ComposerAttachments.upload")(function* (
  request: UploadRequest,
  onProgress: (progress: number) => void,
) {
  const { environmentId, attachment } = request;
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    return yield* attachmentUploadError(new Error("This connection cannot upload attachments."));
  }
  const upload = yield* Effect.try({
    try: () => uploadInput(attachment),
    catch: attachmentUploadError,
  });
  const checkHttpOrigin = () => {
    void runAtomCommand(appAtomRegistry, attachmentCommands.checkHttpOrigin, environmentId, {
      reportFailure: false,
      reportDefect: false,
    });
  };
  const result = yield* runAttachmentUploadCycle({
    registry: appAtomRegistry,
    createUploadUrl: attachmentCommands.createUploadUrl,
    remove: attachmentCommands.remove,
    environmentId,
    upload,
    // Resolved at transfer time: a reconnect may move the base URL.
    resolveUploadUrl: (relativeUrl) => {
      const connection = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      return Option.isNone(connection)
        ? null
        : resolveAssetUrl(connection.value.httpBaseUrl, relativeUrl);
    },
    transport: (url) =>
      Effect.tryPromise({
        try: (signal) => transfer(url, attachment, signal, onProgress, checkHttpOrigin),
        catch: attachmentUploadError,
      }),
  });
  if (result.status === "uploaded") return result.attachmentId;
  if (result.attachmentId !== null) {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentCommands.remove,
      environmentId,
      attachmentId: result.attachmentId,
    });
  }
  return yield* attachmentUploadError(
    result.error instanceof Error
      ? result.error
      : new Error(`Upload failed for '${attachment.name}'.`),
  );
});

// Draft and unsent attachments upload as soon as their environment is connected and operable,
// like apps/mobile's composer upload worker; a send joins the running upload.
const uploadRequestsAtom = Atom.make((get) => {
  const disconnected = new Set<EnvironmentId>();
  const drafts = [...Object.values(get(draftsAtom)), ...get(unsentAttachmentsAtom)];
  const requests = drafts.flatMap(({ environmentId, attachments }): UploadRequest[] => {
    // The session and prepared connection outlive a dropped socket (Android closes it while a
    // system picker covers the app), and an upload started before the reconnect fails to mint.
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const connected =
      config !== null &&
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ) &&
      Option.isSome(get(environmentSession.preparedConnectionValueAtom(environmentId)));
    if (!connected) disconnected.add(environmentId);
    return attachments
      .filter((attachment) => !connected || canUpload(attachment, config))
      .map((attachment) => ({ environmentId, attachment }));
  });
  return { requests, disconnected };
}).pipe(Atom.withLabel("nitro:composer-attachment-upload-requests"));

let registry: ReturnType<typeof createRegistry> | null = null;
function createRegistry() {
  const uploads = createAttachmentUploadRegistry<UploadRequest>({
    key: (request) => uploadKey(request.environmentId, request.attachment.id),
    environmentId: (request) => request.environmentId,
    // Android's uploader waits only 10 seconds for an answer. On a slow line, several photos at
    // once take longer than that, and none of them ever counts as uploaded.
    concurrencyPerEnvironment: 1,
    address: ({ environmentId }) =>
      Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      )?.httpBaseUrl,
    upload: uploadAttachment,
    onChange: (statuses) => appAtomRegistry.set(uploadStatusesAtom, statuses),
  });
  appAtomRegistry.subscribe(
    uploadRequestsAtom,
    ({ requests, disconnected }) => uploads.sync(requests, disconnected),
    { immediate: true },
  );
  return uploads;
}
function uploads() {
  registry ??= createRegistry();
  return registry;
}

export function retryAttachmentUpload(environmentId: EnvironmentId, attachmentId: string): void {
  uploads().retry(uploadKey(environmentId, attachmentId));
}

function setDraft(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
) {
  uploads();
  const { [key]: _previous, ...rest } = appAtomRegistry.get(draftsAtom);
  appAtomRegistry.set(
    draftsAtom,
    attachments.length === 0 ? rest : { ...rest, [key]: { environmentId, attachments } },
  );
}

export function readDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return appAtomRegistry.get(draftsAtom)[key]?.attachments ?? EMPTY;
}

/** Deletes the attachments' cached copies. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  for (const attachment of attachments) {
    void chePlatform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    if (attachment.thumbnailPath !== "") {
      void chePlatform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}

export function removeDraftAttachment(key: string, environmentId: EnvironmentId, id: string): void {
  const attachments = readDraftAttachments(key);
  setDraft(
    key,
    environmentId,
    attachments.filter((attachment) => attachment.id !== id),
  );
  discardAttachmentFiles(attachments.filter((attachment) => attachment.id === id));
}

export function clearDraftAttachments(key: string, environmentId: EnvironmentId): void {
  appAtomRegistry.set(pendingImportsAtom(key), []);
  const attachments = readDraftAttachments(key);
  setDraft(key, environmentId, EMPTY);
  discardAttachmentFiles(attachments);
}

/**
 * Moves `from`'s attachments behind `to`'s, keeping their local files. When moving across
 * environments, any in-flight or cached upload promises on `fromEnvironmentId` are invalidated.
 */
export function moveDraftAttachments(
  from: string,
  to: string,
  environmentId: EnvironmentId,
  fromEnvironmentId: EnvironmentId = environmentId,
): void {
  if (from === to && fromEnvironmentId === environmentId) return;
  appAtomRegistry.set(pendingImportsAtom(from), []);
  const currentDrafts = appAtomRegistry.get(draftsAtom);
  const previous = currentDrafts[from];
  const sourceEnvironmentId = previous?.environmentId ?? fromEnvironmentId;
  const attachments = previous?.attachments ?? EMPTY;
  if (attachments.length === 0) {
    if (from in currentDrafts) setDraft(from, sourceEnvironmentId, EMPTY);
    return;
  }
  if (sourceEnvironmentId !== environmentId) {
    for (const attachment of attachments) {
      uploads().invalidate(uploadKey(sourceEnvironmentId, attachment.id));
    }
  }
  const existing = from === to ? EMPTY : readDraftAttachments(to);
  const existingIds = new Set(existing.map((attachment) => attachment.id));
  const merged = [
    ...existing,
    ...attachments.filter((attachment) => !existingIds.has(attachment.id)),
  ];
  const { [from]: _removed, ...rest } = currentDrafts;
  uploads();
  appAtomRegistry.set(draftsAtom, {
    ...rest,
    [to]: { environmentId, attachments: merged },
  });
}

/** Puts attachments back in the draft ahead of any picked since, e.g. after a failed send. */
export function restoreDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): void {
  const ids = new Set(attachments.map((attachment) => attachment.id));
  setDraft(key, environmentId, [
    ...attachments,
    ...readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  ]);
}

/**
 * Takes `attachments` out of the draft for a send, keeping their uploads until `release`, so a
 * failed send puts them back ({@linkcode restoreDraftAttachments}) without uploading again.
 */
export function takeDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): () => void {
  const releases = attachments.map((attachment) => uploads().hold({ environmentId, attachment }));
  const ids = new Set(attachments.map((attachment) => attachment.id));
  setDraft(
    key,
    environmentId,
    readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  );
  return () => {
    for (const release of releases) release();
  };
}

/** apps/mobile's composerAttachmentUploadBlockReason: a failed upload blocks send until retried. */
export function attachmentSendBlockReason(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<{ readonly id: string }>,
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
  resolve: MessageResolver = mNow,
): string | null {
  if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return resolve(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  return attachments.some(
    (attachment) => statuses[uploadKey(environmentId, attachment.id)]?.status === "failed",
  )
    ? resolve(msg("Retry or remove the failed attachment"))
    : null;
}

export function useAttachmentUploadStatuses() {
  return useAtomValue(uploadStatusesAtom);
}

/** One attachment's upload for a send: joins the composer's, verifying one that finished earlier. */
const uploadForSend = Effect.fn("ComposerAttachments.uploadForSend")(function* (
  request: UploadRequest,
) {
  const queue = uploads();
  const key = uploadKey(request.environmentId, request.attachment.id);
  // An upload that finished earlier can outlive the server's pending-upload sweep.
  const finishedEarlier = queue.status(key)?.status === "ready";
  const uploadedId = yield* queue.upload(request);
  if (!finishedEarlier) return uploadedId;
  const verification = yield* verifyPersistedAttachmentUpload({
    registry: appAtomRegistry,
    createAssetUrl: assetEnvironment.createUrl,
    environmentId: request.environmentId,
    attachmentId: uploadedId,
  });
  if (verification.status === "verified") return uploadedId;
  if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
  queue.restart(key);
  return yield* queue.upload(request);
});

export function isRetryableAttachmentUploadError(error: unknown): boolean {
  if (shouldRetryThreadOutboxDelivery(error)) return true;
  if (typeof error === "object" && error !== null) {
    if ("transportFailure" in error && error.transportFailure === true) return true;
    if ("httpStatus" in error && typeof error.httpStatus === "number") {
      return (
        error.httpStatus <= 0 ||
        error.httpStatus === 408 ||
        error.httpStatus === 429 ||
        error.httpStatus >= 500
      );
    }
    if ("cause" in error && error.cause !== error) {
      return isRetryableAttachmentUploadError(error.cause);
    }
  }
  return false;
}

/** Uploads the attachments and resolves their message references in order, or an error to show. */
export async function uploadAttachmentsForSend(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): Promise<
  | {
      readonly _tag: "Ready";
      readonly references: ReadonlyArray<ChatImageAttachment | ChatFileAttachment>;
    }
  | {
      readonly _tag: "Failed";
      readonly message: string;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    }
> {
  if (attachments.length === 0) return { _tag: "Ready", references: [] };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (config === null) {
    return {
      _tag: "Failed",
      message: mNow(msg("The environment is not connected.")),
      retryable: true,
    };
  }
  const unsupported = attachments.find((attachment) => !canUpload(attachment, config));
  if (unsupported !== undefined) {
    return {
      _tag: "Failed",
      message:
        unsupported.kind === "image"
          ? mNow(msg("This server does not support image uploads."))
          : mNow(msg("This server does not support file attachments.")),
      retryable: false,
    };
  }
  return Effect.runPromise(
    Effect.forEach(
      attachments,
      (attachment) =>
        uploadForSend({ environmentId, attachment }).pipe(
          Effect.map((id) => attachmentReference(attachment, id)),
        ),
      // Joined all at once, so none is let go and starts over while the send waits for another.
      { concurrency: "unbounded" },
    ).pipe(
      Effect.match({
        onSuccess: (references) => ({ _tag: "Ready" as const, references }),
        onFailure: (error) => ({
          _tag: "Failed" as const,
          message: error.message,
          retryable: isRetryableAttachmentUploadError(error),
          cause: error,
        }),
      }),
    ),
  );
}

let picker: CheUIKit | undefined;

// Native CheUIKit treats non-positive maxImageEdge as 0 on iOS and falls back to 2048 on Android;
// 1,000,000 preserves original dimensions on both without changing the native bridge.
const UNBOUNDED_IMAGE_ATTACHMENT_MAX_EDGE = 1_000_000;

function pickerOptions(selectionLimit: number, includeVideos: boolean) {
  return {
    selectionLimit,
    includeVideos,
    maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    maxImageEdge: readPreferences().resizeImageAttachments
      ? IMAGE_ATTACHMENT_MAX_EDGE
      : UNBOUNDED_IMAGE_ATTACHMENT_MAX_EDGE,
    imageMimeTypes: [...PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES],
  };
}

const ATTACHMENT_LIMIT_MESSAGE = msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`;

/** apps/mobile's onNativePasteImages: pasted or dropped images join the draft, fitted like picks. */
export const addPastedImages = trackImport(importPastedImages);

async function importPastedImages(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly fileURLs: ReadonlyArray<string>;
  },
  isCurrent: () => boolean,
): Promise<void> {
  const title = mNow(msg("Could not paste images"));
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new CheUIKit();
  let result: Awaited<ReturnType<CheUIKit["importAttachmentFiles"]>>;
  try {
    result = await picker.importAttachmentFiles(
      input.fileURLs.slice(0, remaining),
      pickerOptions(remaining, false),
    );
  } catch {
    if (isCurrent()) void showAlert(title, mNow(msg("Try again.")));
    return;
  }
  if (!isCurrent()) return discardAttachmentFiles(result.attachments);
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  const problems = [
    ...(input.fileURLs.length > remaining ? [mNow(ATTACHMENT_LIMIT_MESSAGE)] : []),
    ...(result.failedNames.length > 0 ? [mNow(msg("Some images could not be read."))] : []),
  ];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" ? "image" : "file";
    if (kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      rejected.push(picked);
      const problem = fileAttachmentTooLargeMessage(
        picked.name,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        mNow,
      );
      if (!problems.includes(problem)) problems.push(problem);
      continue;
    }
    accepted.push({ ...picked, kind, id: randomUUID() });
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(input.key, input.environmentId, [...readDraftAttachments(input.key), ...accepted]);
  }
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * apps/mobile's onNativePasteText: a paste too long for the draft becomes a `pasted-text.txt`
 * attachment. Resolves false when the server cannot take it as a file, so the caller can insert it.
 */
export const addPastedTextAttachment = trackImport(importPastedText);

async function importPastedText(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly text: string;
    /** A queued message being edited keeps its attachments outside the draft. */
    readonly existingAttachmentNames?: ReadonlyArray<string>;
  },
  isCurrent: () => boolean,
): Promise<boolean> {
  const title = mNow(msg("Could not attach pasted text"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (maxUploadBytes === undefined) return false;
  const existing = readDraftAttachments(input.key);
  if (existing.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return true;
  }
  const name = nextPastedTextFileName([
    ...existing.map((attachment) => attachment.name),
    ...(input.existingAttachmentNames ?? []),
  ]);
  const sizeBytes = new TextEncoder().encode(input.text).byteLength;
  const limit = clampFileAttachmentUploadBytes(maxUploadBytes);
  if (sizeBytes > limit) {
    void showAlert(title, fileAttachmentTooLargeMessage(name, limit, mNow));
    return true;
  }
  const id = randomUUID();
  const path = `composer-attachments/${id}-${name}`;
  try {
    await chePlatform().writeCacheFile(path, input.text);
  } catch {
    if (isCurrent()) void showAlert(title, mNow(msg("Try again.")));
    return true;
  }
  if (!isCurrent()) {
    void chePlatform()
      .removeCacheFiles(path)
      .catch(() => undefined);
    return true;
  }
  setDraft(input.key, input.environmentId, [
    ...readDraftAttachments(input.key),
    {
      id,
      kind: "file",
      path,
      name,
      mimeType: "text/plain;charset=utf-8",
      sizeBytes,
      width: 0,
      height: 0,
      thumbnailPath: "",
    },
  ]);
  return true;
}

/** apps/mobile's draft attachment preview: Quick Look over the draft's files, from `id`. */
export function previewDraftAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
  id: string,
): void {
  picker ??= new CheUIKit();
  picker.previewCacheFiles(
    attachments.map((attachment) => attachment.path),
    attachments.map((attachment) => attachment.name),
    Math.max(
      0,
      attachments.findIndex((attachment) => attachment.id === id),
    ),
  );
}

/**
 * apps/mobile's Photo Library and Choose Files: picks into the draft up to the per-message cap,
 * alerting what could not be attached.
 */
export const pickDraftAttachments = trackImport(importPickedAttachments);

async function importPickedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly source: "media" | "camera" | "files";
  },
  isCurrent: () => boolean,
): Promise<void> {
  const { key, environmentId, source } = input;
  const title =
    source === "files"
      ? mNow(msg("Could not attach file"))
      : mNow(msg("Could not attach photo or video"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (source === "files" && maxUploadBytes === undefined) {
    void showAlert(title, mNow(msg("This server does not support file attachments.")));
    return;
  }
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(key).length;
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new CheUIKit();
  const options = pickerOptions(remaining, maxUploadBytes !== undefined);
  let result: Awaited<ReturnType<CheUIKit["pickMedia"]>>;
  try {
    result =
      source === "media"
        ? await picker.pickMedia(options)
        : source === "camera"
          ? await picker.takePhoto(options)
          : await picker.pickDocuments(options);
  } catch {
    if (!isCurrent()) return;
    void showAlert(
      title,
      source === "media"
        ? mNow(msg("Could not open the photo library."))
        : source === "camera"
          ? mNow(msg("Could not open the camera."))
          : mNow(msg("Could not open the file picker.")),
    );
    return;
  }
  if (!isCurrent()) return discardAttachmentFiles(result.attachments);
  const fileLimit = clampFileAttachmentUploadBytes(
    maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  const problems = result.failedNames.map((name) => mNow(msg`Could not read '${{ name }}'.`));
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= remaining
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : kind === "video" && source === "media" && maxUploadBytes === undefined
          ? mNow(msg("Video attachments are unavailable here."))
          : kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
            : kind !== "image" && picked.sizeBytes > fileLimit
              ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
              : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(key, environmentId, [...readDraftAttachments(key), ...accepted]);
  }
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * Imports files shared from another app (iOS Share Extension or Android Share Intent) into a
 * composer draft, enforcing per-message count and server file-size caps.
 */
export const addSharedAttachmentFiles = trackImport(importSharedAttachments);

async function importSharedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly fileURLs: ReadonlyArray<string>;
  },
  isCurrent: () => boolean,
): Promise<{ readonly addedCount: number; readonly warnings: ReadonlyArray<string> }> {
  if (input.fileURLs.length === 0) return { addedCount: 0, warnings: [] };
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    return { addedCount: 0, warnings: [mNow(ATTACHMENT_LIMIT_MESSAGE)] };
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const fileLimit = clampFileAttachmentUploadBytes(
    maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  const warnings: string[] = [];
  if (input.fileURLs.length > remaining) {
    warnings.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  }
  picker ??= new CheUIKit();
  let result: Awaited<ReturnType<CheUIKit["importAttachmentFiles"]>>;
  try {
    result = await picker.importAttachmentFiles(
      input.fileURLs.slice(0, remaining),
      pickerOptions(remaining, true),
    );
  } catch {
    if (!isCurrent()) return { addedCount: 0, warnings: [] };
    return {
      addedCount: 0,
      warnings: [...warnings, mNow(msg("Could not import shared content."))],
    };
  }
  if (!isCurrent()) {
    discardAttachmentFiles(result.attachments);
    return { addedCount: 0, warnings: [] };
  }
  for (const failed of result.failedNames) {
    warnings.push(mNow(msg`Could not read '${{ name: failed }}'.`));
  }
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= remaining
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : picked.sizeBytes <= 0
          ? mNow(msg`'${{ name: picked.name }}' is empty or could not be read.`)
          : kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
            : kind !== "image" && config !== null && maxUploadBytes === undefined
              ? mNow(
                  msg`'${{ name: picked.name }}' was skipped because this server does not support files.`,
                )
              : kind !== "image" && picked.sizeBytes > fileLimit
                ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
                : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!warnings.includes(problem)) warnings.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(input.key, input.environmentId, [...readDraftAttachments(input.key), ...accepted]);
  }
  return { addedCount: accepted.length, warnings };
}

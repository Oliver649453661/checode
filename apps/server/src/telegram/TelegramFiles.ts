import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  TELEGRAM_ATTACHMENT_LIMIT,
  TelegramBotError,
  type ChatFileAttachment,
  type ChatAttachment,
} from "@cheche/contracts";
import { imageMimeTypeFromBytes } from "@cheche/shared/image";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@cheche/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import type { HttpClientResponse } from "effect/http";

import { deletePendingAttachment, storeAttachmentUpload } from "../assets/AttachmentUpload.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import type { DocumentText } from "../provider/DocumentText.ts";
import { sendToThread } from "../orchestration-v2/ThreadMessageIntake.ts";
import type {
  ThreadManagementSendInput,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";

export const TelegramFile = Schema.Struct({
  file_id: Schema.String,
  file_size: Schema.optionalKey(Schema.Number),
  file_name: Schema.optionalKey(Schema.String),
  mime_type: Schema.optionalKey(Schema.String),
});
type TelegramFile = typeof TelegramFile.Type;
const isTelegramError = Schema.is(TelegramBotError);
const fail = (message: string) => new TelegramBotError({ message });
const tooLarge = () => fail("The attachment exceeds 20 MB. Choose a smaller file.");
const invalidSize = () => fail("The attachment is empty or incomplete. Please send it again.");

function telegramAttachmentName(raw: string | undefined, fallback: string): string {
  const leaf = raw
    ?.split(/[/\\]/)
    .at(-1)
    ?.replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "_")
    .trim();
  return leaf && leaf !== "." && leaf !== ".." && leaf.length <= 255 ? leaf : fallback;
}

export const FileLocation = Schema.Struct({
  file_path: Schema.String.check(Schema.isPattern(/^[\w-]+(?:\/[\w-]+)*(?:\.[a-zA-Z0-9_-]+)*$/)),
  file_size: Schema.optionalKey(Schema.Number),
});

export const readFileResponse = Effect.fn("TelegramFiles.readFileResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
  declared: number | undefined,
) {
  if (response.status !== 200) return yield* fail("Telegram could not retrieve that attachment.");
  const length = declared ?? Number(response.headers["content-length"]);
  if (length > TELEGRAM_ATTACHMENT_LIMIT) return yield* tooLarge();
  if (!Number.isSafeInteger(length) || length < 1) return yield* invalidSize();
  const bytes = new Uint8Array(length);
  let offset = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      if (chunk.length > length - offset) return Effect.fail(invalidSize());
      bytes.set(chunk, offset);
      offset += chunk.length;
      return Effect.void;
    }),
  );
  if (offset !== length) return yield* invalidSize();
  return bytes;
});

export const makeTelegramFiles = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dependencies = yield* Effect.context<
    | ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | DocumentText
    | SecureRandom.SecureRandom
    | ThreadManagementService
  >();
  const sendInbound = Effect.fn("TelegramFiles.sendInbound")(
    function* (
      file: TelegramFile,
      input: ThreadManagementSendInput,
      load: Effect.Effect<unknown, TelegramBotError>,
      stillPaired: () => boolean,
    ) {
      if ((file.file_size ?? 0) > TELEGRAM_ATTACHMENT_LIMIT) return yield* tooLarge();
      const bytes = yield* load;
      if (
        !(bytes instanceof Uint8Array) ||
        !bytes.length ||
        (file.file_size !== undefined && file.file_size !== bytes.length)
      )
        return yield* invalidSize();
      if (bytes.length > TELEGRAM_ATTACHMENT_LIMIT) return yield* tooLarge();
      const image = imageMimeTypeFromBytes(bytes);
      if (image && bytes.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
        return yield* fail("This image exceeds the 10 MB chat limit.");
      const mimeType =
        image ??
        (file.mime_type &&
        /^[\w.+-]+\/[\w.+-]+$/.test(file.mime_type) &&
        file.mime_type.length <= 100 &&
        !file.mime_type.startsWith("image/")
          ? file.mime_type
          : "application/octet-stream");
      const name = telegramAttachmentName(
        file.file_name,
        image ? "photo." + image.slice(6) : "attachment.bin",
      );
      const id = ChatAttachmentId.make(
        createPendingAttachmentId(image ? undefined : attachmentFileExtension(name)),
      );
      const attachment: ChatAttachment = {
        id,
        name,
        mimeType,
        type: image ? "image" : "file",
        sizeBytes: bytes.length,
      };
      if (!stillPaired()) return yield* fail("The original Telegram pairing has ended.");
      return yield* Effect.gen(function* () {
        const stored = yield* storeAttachmentUpload(
          {
            version: 1,
            kind: "attachment-upload",
            type: image ? "image" : "file",
            attachmentId: id,
            name,
            mimeType,
            sizeBytes: bytes.length,
            expiresAt: 0,
          },
          bytes,
        );
        if (!stored.ok)
          return yield* fail("Could not store that attachment on the paired computer.");
        if (!stillPaired()) return yield* fail("The original Telegram pairing has ended.");
        return yield* sendToThread({
          ...input,
          text: input.text || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [attachment],
        });
      }).pipe(Effect.ensuring(deletePendingAttachment(id)));
    },
    (effect) => effect.pipe(Effect.provide(dependencies)),
  );

  // Accept only an immutable, still-pending file upload. Never open an agent-supplied workspace path.
  const document = Effect.fn("TelegramFiles.document")(
    function* (file: ChatFileAttachment, chat: number) {
      if (file.sizeBytes > TELEGRAM_ATTACHMENT_LIMIT) return yield* tooLarge();
      if (
        parseThreadSegmentFromAttachmentId(file.id) !== PENDING_ATTACHMENT_THREAD_SEGMENT ||
        parseAttachmentFileExtension(file.id) !== attachmentFileExtension(file.name).slice(1)
      )
        return yield* fail("Select a new file to send.");
      const target = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: file.id,
      });
      if (!target) return yield* fail("The selected upload expired.");
      const [root, real] = yield* Effect.all([
        fs.realPath(config.attachmentsDir),
        fs.realPath(target),
      ]);
      if (path.dirname(real) !== root || path.basename(real) !== path.basename(target))
        return yield* fail("Invalid attachment.");
      const info = yield* fs.stat(real);
      if (info.type !== "File" || Number(info.size) !== file.sizeBytes) return yield* invalidSize();
      const bytes = yield* fs.readFile(real);
      if (bytes.length !== file.sizeBytes) return yield* invalidSize();
      const body = new FormData();
      body.set("chat_id", String(chat));
      body.set(
        "document",
        new Blob([Uint8Array.from(bytes)], { type: "application/octet-stream" }),
        telegramAttachmentName(file.name, "attachment.bin"),
      );
      return body;
    },
    Effect.mapError((error) =>
      isTelegramError(error) ? error : fail("Could not read the uploaded file."),
    ),
  );
  return { sendInbound, document };
});
export type TelegramFiles = Effect.Success<typeof makeTelegramFiles>;

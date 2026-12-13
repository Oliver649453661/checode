import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";
import { ChatFileAttachment } from "./chatAttachment.ts";

export const TELEGRAM_ATTACHMENT_LIMIT = 20 * 1024 * 1024;

export const TelegramBotCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("pair"),
    credential: Schema.String.check(
      Schema.isPattern(/^CHECODE_TELEGRAM_BOT_TOKEN(?:_[A-Z0-9_]{1,48})?$/),
    ),
    threadId: ThreadId,
    pinModel: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("disconnect"), botId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("sendFile"),
    botId: Schema.String,
    bindingId: Schema.String,
    attachment: ChatFileAttachment,
  }),
]);
export type TelegramBotCommand = typeof TelegramBotCommand.Type;

export const TelegramBotResult = Schema.Struct({
  bots: Schema.Array(
    Schema.Struct({
      botId: Schema.String,
      username: Schema.String,
      threadId: ThreadId,
      paired: Schema.Boolean,
      model: Schema.NullOr(Schema.String),
      configured: Schema.Boolean,
      /** Ties an explicit file send to the pairing selected before the upload began. */
      bindingId: Schema.optionalKey(Schema.String),
    }),
  ),
  pairingLink: Schema.optionalKey(Schema.String),
});
export type TelegramBotResult = typeof TelegramBotResult.Type;

export class TelegramBotError extends Schema.TaggedError<TelegramBotError>()("TelegramBotError", {
  message: Schema.String,
}) {}

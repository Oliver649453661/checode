import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import {
  CommandId,
  MessageId,
  ModelSelection,
  RunId,
  TelegramBotError,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type TelegramBotCommand,
  type TelegramBotResult,
} from "@cheche/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import {
  ThreadManagementService,
  type ThreadManagementSendInput,
} from "../orchestration-v2/ThreadManagementService.ts";
import {
  FileLocation,
  TelegramFile,
  makeTelegramFiles,
  readFileResponse,
  type TelegramFiles,
} from "./TelegramFiles.ts";

const Delivery = Schema.Struct({
  run: RunId,
  update: Schema.Number,
  topic: Schema.optionalKey(Schema.Number),
  sent: Schema.Number,
  notified: Schema.Boolean,
  notifiedRequestId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const RecordSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  thread: ThreadId,
  credential: Schema.String,
  model: Schema.NullOr(ModelSelection),
  generation: Schema.String,
  codeHash: Schema.String,
  expires: Schema.Number,
  chat: Schema.NullOr(Schema.Number),
  cursor: Schema.Number,
  jobs: Schema.Array(Delivery),
  failedDeliveries: Schema.optionalKey(Schema.Array(Delivery)),
});
type Bot = typeof RecordSchema.Type;
const decodeRecords = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(RecordSchema)));
const Updates = Schema.Array(
  Schema.Struct({
    update_id: Schema.Number,
    message: Schema.optionalKey(
      Schema.Struct({
        chat: Schema.Struct({ type: Schema.String, id: Schema.Number }),
        from: Schema.optionalKey(Schema.Struct({ id: Schema.Number, is_bot: Schema.Boolean })),
        is_topic_message: Schema.optionalKey(Schema.Boolean),
        message_thread_id: Schema.optionalKey(Schema.Number),
        text: Schema.optionalKey(Schema.String),
        caption: Schema.optionalKey(Schema.String),
        photo: Schema.optionalKey(Schema.Array(TelegramFile)),
        document: Schema.optionalKey(TelegramFile),
        video: Schema.optionalKey(TelegramFile),
        audio: Schema.optionalKey(TelegramFile),
        voice: Schema.optionalKey(TelegramFile),
      }),
    ),
  }),
);
type Update = (typeof Updates.Type)[number];
const Identity = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.Boolean,
  username: Schema.String,
});
const isTelegramError = Schema.is(TelegramBotError);
const decodeFileLocation = Schema.decodeUnknownEffect(FileLocation);
const readUpdates = Schema.decodeUnknownEffect(Updates);
const readIdentity = Schema.decodeUnknownEffect(Identity);
const readEnvelope = Schema.decodeUnknownEffect(
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optionalKey(Schema.Unknown),
  }),
);
const fail = (message: string) => new TelegramBotError({ message });
export const telegramHttpError = (status: number) =>
  Object.assign(fail(`Telegram returned HTTP ${status}.`), { status });
const stateName = "telegram-bot-bindings-v1";
const encodeRecords = Schema.encodeSync(Schema.fromJsonString(Schema.Array(RecordSchema)));
export const pairingDigest = Effect.fn("TelegramBots.pairingDigest")(function* (value: string) {
  const digester = yield* Digest.Digest;
  return base64UrlEncode(
    yield* digester.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.orDie),
  );
});
const validCredential = /^CHECODE_TELEGRAM_BOT_TOKEN(?:_[A-Z0-9_]{1,48})?$/;
const tokenFor = (name: string) =>
  validCredential.test(name) ? process.env[name]?.trim() : undefined;

export function privateSender(update: Update) {
  const m = update.message;
  return m?.chat.type === "private" && m.from?.is_bot === false && m.from.id === m.chat.id
    ? m
    : null;
}
export const matchesPairing = Effect.fn("TelegramBots.matchesPairing")(function* (
  text: string,
  digest: string,
  expires: number,
  now: number,
) {
  const match = /^\/start ([A-Za-z0-9_-]{32})$/.exec(text);
  return (
    !!match &&
    expires > now &&
    digest.length > 0 &&
    timingSafeEqualBase64Url(yield* pairingDigest(match[1]!), digest)
  );
});
export function replyChunk(text: string, offset: number) {
  let end = Math.min(text.length, offset + 4000);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  return text.slice(offset, end);
}

type TelegramRequest = (
  credential: string,
  method: string,
  body: object,
  expectedBotId?: string,
) => Effect.Effect<unknown, TelegramBotError>;

const makeTransport = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  return ((credential, method, data, expectedBotId) =>
    Effect.gen(function* () {
      const token = tokenFor(credential);
      if (
        !token ||
        !/^[0-9]+:[A-Za-z0-9_-]+$/.test(token) ||
        (expectedBotId !== undefined && token.split(":", 1)[0] !== expectedBotId)
      )
        return yield* fail("Telegram bot credential is unavailable.");
      if (method === "download") {
        const location = yield* decodeFileLocation(data);
        const response = yield* HttpClient.withScope(http).get(
          "https://api.telegram.org/file/bot" + token + "/" + location.file_path,
        );
        return yield* readFileResponse(response, location.file_size);
      }
      const body = data instanceof FormData ? HttpBody.formData(data) : yield* HttpBody.json(data);
      const response = yield* HttpClient.withScope(http).post(
        "https://api.telegram.org/bot" + token + "/" + method,
        { body },
      );
      if (response.status < 200 || response.status >= 300)
        return yield* telegramHttpError(response.status);
      const envelope = yield* response.json.pipe(Effect.flatMap(readEnvelope));
      if (!envelope.ok) return yield* fail("Telegram rejected the request.");
      return envelope.result;
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // Telegram embeds the credential in the path. Keep it out of traces and storage.
      Effect.withTracerEnabled(false),
      Effect.timeout("40 seconds"),
      Effect.mapError((cause) =>
        isTelegramError(cause) ? cause : fail("Telegram is unreachable."),
      ),
    )) satisfies TelegramRequest;
});

export class TelegramBots extends Context.Service<
  TelegramBots,
  {
    readonly manage: (
      command: TelegramBotCommand,
    ) => Effect.Effect<TelegramBotResult, TelegramBotError>;
  }
>()("che/telegram/TelegramBots") {}

const isBindableThread = (
  shell: OrchestrationV2ThreadShell | null,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell.archivedAt == null &&
  shell.deletedAt == null &&
  shell.handoff?.state !== "departing" &&
  shell.handoff?.state !== "departed" &&
  !(shell.lineage?.relationshipToParent === "subagent" && shell.creationSource === "provider");

const errorTag = (value: unknown): string | undefined =>
  typeof value === "object" && value !== null && "_tag" in value && typeof value._tag === "string"
    ? value._tag
    : undefined;

const isThreadMissingError = (error: unknown): boolean => {
  const tag = errorTag(error);
  if (
    tag === "ThreadManagementThreadNotFoundError" ||
    tag === "ProjectionStoreThreadNotFoundError" ||
    tag === "OrchestratorThreadNotFoundError"
  ) {
    return true;
  }
  if (typeof error === "object" && error !== null && "cause" in error && error.cause !== error) {
    return isThreadMissingError(error.cause);
  }
  return false;
};

const isTransientSendError = (error: unknown): boolean => {
  if (isThreadMissingError(error)) return false;
  const tag = errorTag(error);
  return (
    tag === "OrchestratorProjectionError" ||
    tag === "OrchestratorEventStoreError" ||
    tag === "ThreadManagementProjectionLoadError"
  );
};

export const make = Effect.fn("TelegramBots.make")(function* (
  request: TelegramRequest,
  files?: TelegramFiles,
) {
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const secrets = yield* ServerSecretStore;
  const threads = yield* ThreadManagementService;
  const registry = yield* FiberMap.make<string>();
  const disk = yield* Semaphore.make(1);
  const admin = yield* Semaphore.make(1);
  let entries: ReadonlyArray<Bot> = [];
  let readable = true;
  yield* secrets.get(stateName).pipe(
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => {
          if (Option.isSome(raw)) entries = decodeRecords(new TextDecoder().decode(raw.value));
        },
        catch: () => fail("Stored Telegram bot bindings could not be decoded."),
      }),
    ),
    Effect.catch(() =>
      Effect.sync(() => {
        readable = false;
      }),
    ),
  );
  const save = (
    transform: (
      before: ReadonlyArray<Bot>,
    ) => Effect.Effect<ReadonlyArray<Bot>, TelegramBotError> | ReadonlyArray<Bot>,
  ) =>
    disk.withPermits(1)(
      Effect.gen(function* () {
        if (!readable) return yield* fail("Stored Telegram bot bindings are unavailable.");
        const candidate = transform(entries);
        const next = Effect.isEffect(candidate) ? yield* candidate : candidate;
        yield* secrets
          .set(stateName, new TextEncoder().encode(encodeRecords(next)))
          .pipe(Effect.mapError(() => fail("Could not save Telegram bot bindings.")));
        entries = next;
      }),
    );
  const change = (bot: Bot, transform: (b: Bot) => Bot) =>
    save((all) =>
      all.map((b) => (b.id === bot.id && b.generation === bot.generation ? transform(b) : b)),
    );
  const get = (id: string, generation: string) =>
    entries.find((b) => b.id === id && b.generation === generation);
  const send = (b: Bot, chat: number, text: string, topic?: number) =>
    request(
      b.credential,
      "sendMessage",
      {
        chat_id: chat,
        text,
        ...(topic === undefined ? {} : { message_thread_id: topic }),
      },
      b.id,
    ).pipe(
      Effect.as(true),
      // Repeating the same plain-text request cannot repair a rejected chat or topic.
      Effect.catchIf(
        (error) => "status" in error && (error.status === 400 || error.status === 403),
        (error) =>
          Effect.logWarning("Telegram rejected delivery to the original destination.", {
            botId: b.id,
            topic,
            reason: error.message,
          }).pipe(Effect.as(false)),
      ),
    );

  const receive = Effect.fn("TelegramBots.receive")(function* (bot: Bot, update: Update) {
    const m = privateSender(update);
    // A quote in General can carry the replied-to message ID in message_thread_id.
    const topic =
      m?.is_topic_message === true &&
      m.message_thread_id !== undefined &&
      Number.isSafeInteger(m.message_thread_id) &&
      m.message_thread_id > 1
        ? m.message_thread_id
        : undefined;
    const text = m?.text?.trim();
    const cursor = update.update_id + 1;
    if (
      m &&
      text &&
      bot.chat === null &&
      (yield* matchesPairing(text, bot.codeHash, bot.expires, yield* Clock.currentTimeMillis).pipe(
        Effect.provideService(Digest.Digest, digester),
      ))
    ) {
      yield* change(bot, (b) => ({ ...b, chat: m.chat.id, codeHash: "", cursor }));
      yield* send(bot, m.chat.id, "Connected to your CheCode thread.", topic);
      return;
    }
    const file = m?.document ?? m?.photo?.at(-1) ?? m?.video ?? m?.audio ?? m?.voice;
    if (m && (text || file) && m.chat.id === bot.chat) {
      if (text === "/unlink") {
        yield* change(bot, (b) => ({
          ...b,
          chat: null,
          jobs: [],
          failedDeliveries: [],
          codeHash: "",
          expires: 0,
          cursor,
        }));
        yield* send(bot, m.chat.id, "Disconnected. Pair again from CheCode settings.", topic);
        return;
      }
      if (text === "/status" || text === "/start" || text?.startsWith("/start ")) {
        const shell = yield* threads.getThreadShell(bot.thread);
        yield* send(
          bot,
          m.chat.id,
          isBindableThread(shell)
            ? shell.title + " · " + (bot.model?.model ?? shell.modelSelection?.model ?? "CheCode")
            : "The bound thread is unavailable.",
          topic,
        );
      } else {
        const shell = yield* threads.getThreadShell(bot.thread);
        if (!isBindableThread(shell)) {
          yield* send(
            bot,
            m.chat.id,
            "The bound thread is unavailable. Select another thread in CheCode.",
            topic,
          );
        } else {
          const key = "telegram:" + bot.id + ":" + bot.generation + ":" + update.update_id;
          const input: ThreadManagementSendInput = {
            threadId: bot.thread,
            projectId: shell.projectId,
            commandId: CommandId.make(key),
            messageId: MessageId.make(key),
            text: text ?? m.caption?.trim() ?? "",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "mobile",
            ...(bot.model ? { modelSelection: bot.model } : {}),
          };
          const stillPaired = () => get(bot.id, bot.generation)?.chat === m.chat.id;
          const sendResult = yield* Effect.result(
            Effect.gen(function* () {
              if (!file) return yield* threads.sendToThread(input);
              if (!files) return yield* fail("Attachments are unavailable on this server.");
              // Keep retries inside this update. Stopping the poller interrupts the load before
              // the cursor moves, so Telegram can redeliver it ahead of the next message.
              const load = Effect.suspend(() =>
                request(bot.credential, "getFile", { file_id: file.file_id }, bot.id).pipe(
                  Effect.flatMap(decodeFileLocation),
                  Effect.mapError(() => fail("Telegram did not return a usable attachment.")),
                  Effect.flatMap((location) =>
                    request(bot.credential, "download", location, bot.id),
                  ),
                ),
              ).pipe(
                Effect.retry({
                  times: 2,
                  schedule: Schedule.exponential("100 millis"),
                  while: stillPaired,
                }),
              );
              return yield* files.sendInbound(file, input, load, stillPaired);
            }),
          );
          if (!stillPaired()) return;
          if (sendResult._tag === "Failure") {
            if (isTransientSendError(sendResult.failure)) {
              return yield* sendResult.failure;
            }
            yield* send(
              bot,
              m.chat.id,
              isTelegramError(sendResult.failure)
                ? sendResult.failure.message
                : "Could not send your message to the bound thread. Check the thread in CheCode.",
              topic,
            );
            yield* change(bot, (b) => ({ ...b, cursor }));
            return;
          }
          const sent = sendResult.success;
          yield* change(bot, (b) => ({
            ...b,
            cursor,
            jobs: [
              ...b.jobs,
              {
                run: sent.run.id,
                update: update.update_id,
                ...(topic === undefined ? {} : { topic }),
                sent: 0,
                notified: false,
                notifiedRequestId: null,
              },
            ],
          }));
          return;
        }
      }
    }
    yield* change(bot, (b) => ({ ...b, cursor }));
  });
  const deliver = Effect.fn("TelegramBots.deliver")(function* (bot: Bot) {
    const job = bot.jobs[0];
    if (!job || bot.chat === null) return yield* Effect.sleep("2 seconds");
    const rejectDelivery = change(bot, (current) => ({
      ...current,
      jobs: current.jobs.filter((item) => item.update !== job.update),
      failedDeliveries: [...(current.failedDeliveries ?? []), job].slice(-16),
    }));
    const runsResult = yield* threads
      .getThreadRecords(bot.thread, ["runs"], { runIds: [job.run] })
      .pipe(Effect.result);
    if (runsResult._tag === "Failure" && !isThreadMissingError(runsResult.failure)) {
      return yield* runsResult.failure;
    }
    const threadMissing = runsResult._tag === "Failure";
    const run = threadMissing ? undefined : runsResult.success.runs.find((r) => r.id === job.run);
    const stillPaired = () => get(bot.id, bot.generation)?.chat === bot.chat;
    if (!stillPaired()) return;
    if (
      run &&
      !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status)
    ) {
      const shell = yield* threads.getThreadShell(bot.thread);
      const requestId = shell?.pendingRuntimeRequest?.id ?? null;
      const alreadyNotified =
        requestId !== null &&
        (job.notifiedRequestId !== undefined ? job.notifiedRequestId === requestId : job.notified);
      if (requestId !== null && !alreadyNotified && stillPaired()) {
        const delivered = yield* send(
          bot,
          bot.chat,
          "Your thread needs a response or approval in CheCode.",
          job.topic,
        );
        if (!delivered) return yield* rejectDelivery;
        yield* change(bot, (b) => ({
          ...b,
          jobs: b.jobs.map((j) =>
            j.update === job.update ? { ...j, notified: true, notifiedRequestId: requestId } : j,
          ),
        }));
      } else if (requestId === null && (job.notified || job.notifiedRequestId != null)) {
        yield* change(bot, (b) => ({
          ...b,
          jobs: b.jobs.map((j) =>
            j.update === job.update ? { ...j, notified: false, notifiedRequestId: null } : j,
          ),
        }));
      }
      return yield* Effect.sleep("2 seconds");
    }
    let messageText = "";
    if (!threadMissing && run?.status === "completed") {
      const messagesResult = yield* threads
        .getThreadRecords(bot.thread, ["messages"], {
          messageRunIds: [job.run],
          messageRoles: ["assistant"],
        })
        .pipe(Effect.result);
      if (messagesResult._tag === "Failure" && !isThreadMissingError(messagesResult.failure)) {
        return yield* messagesResult.failure;
      }
      if (messagesResult._tag === "Success") {
        const message = messagesResult.success.messages.findLast(
          (m) => m.runId === job.run && m.role === "assistant" && m.text.trim().length > 0,
        );
        if (message) messageText = message.text.trimEnd();
      }
    }
    const reply =
      run?.status === "completed" && messageText.length > 0
        ? messageText
        : run?.status === "completed"
          ? "CheCode finished without a text reply. Check the thread for actions already taken before resending."
          : "CheCode: " + (run?.status ?? "thread unavailable");
    // Skip whitespace-only slices so Telegram never rejects an empty chunk with HTTP 400.
    let offset = job.sent;
    while (offset < reply.length) {
      const part = replyChunk(reply, offset);
      if (part.length === 0) break;
      offset += part.length;
      if (part.trim().length === 0) continue;
      if (!stillPaired()) return;
      if (!(yield* send(bot, bot.chat, part, job.topic))) return yield* rejectDelivery;
      break;
    }
    yield* change(bot, (b) => ({
      ...b,
      jobs:
        offset >= reply.length
          ? b.jobs.filter((j) => j.update !== job.update)
          : b.jobs.map((j) => (j.update === job.update ? { ...j, sent: offset } : j)),
    }));
  });
  const launch = Effect.fn("TelegramBots.launch")(function* (id: string, generation: string) {
    const ready = yield* Queue.dropping<void>(1);
    const poll = Effect.gen(function* () {
      const bot = get(id, generation);
      if (!bot || (bot.chat === null && bot.expires < (yield* Clock.currentTimeMillis)))
        return yield* Effect.never;
      if (bot.jobs.length >= 64) return yield* Effect.sleep("2 seconds");
      const batch = yield* request(
        bot.credential,
        "getUpdates",
        { offset: bot.cursor, limit: 8, timeout: 25, allowed_updates: ["message"] },
        bot.id,
      );
      const updates = yield* readUpdates(batch);
      for (const update of updates) {
        const current = get(id, generation);
        if (!current || current.jobs.length >= 64) break;
        if (update.update_id >= current.cursor) yield* receive(current, update);
        if (get(id, generation)?.jobs.length) yield* Queue.offer(ready, undefined);
      }
    });
    const outgoing = Effect.suspend(() => {
      const bot = get(id, generation);
      return bot && bot.jobs.length > 0 ? deliver(bot) : Queue.take(ready);
    });
    const loop = <E>(task: Effect.Effect<void, E>) => {
      let failedAttempts = 0;
      return Effect.forever(
        task.pipe(
          Effect.matchEffect({
            onSuccess: () =>
              Effect.sync(() => {
                failedAttempts = 0;
              }),
            onFailure: () =>
              Effect.sleep(Math.min(120_000, 2_000 * 2 ** Math.min(failedAttempts++, 6))),
          }),
        ),
      );
    };
    return yield* FiberMap.run(
      registry,
      id,
      Effect.all([loop(poll), loop(outgoing)], { concurrency: 2, discard: true }),
    );
  });
  for (const bot of entries) yield* launch(bot.id, bot.generation);

  const manage = Effect.fn("TelegramBots.manage")(function* (command: TelegramBotCommand) {
    if (!readable) return yield* fail("Stored Telegram bot bindings are unavailable.");
    let pairingLink: string | undefined;
    if (command.action === "sendFile") {
      const bot = get(command.botId, command.bindingId);
      if (!files || !bot || bot.chat === null)
        return yield* fail("This pairing is no longer available.");
      const shell = yield* threads
        .getThreadShell(bot.thread)
        .pipe(Effect.mapError(() => fail("The bound thread is unavailable.")));
      if (!isBindableThread(shell)) return yield* fail("The bound thread is unavailable.");
      const body = yield* files.document(command.attachment, bot.chat);
      if (get(bot.id, bot.generation)?.chat !== bot.chat)
        return yield* fail("This pairing is no longer available.");
      yield* request(bot.credential, "sendDocument", body, bot.id);
    } else if (command.action === "disconnect") {
      yield* save((all) => all.filter((b) => b.id !== command.botId));
      yield* FiberMap.remove(registry, command.botId);
    } else if (command.action === "pair") {
      const shell = yield* threads
        .getThreadShell(command.threadId)
        .pipe(Effect.mapError(() => fail("Could not read the selected thread.")));
      if (!isBindableThread(shell)) return yield* fail("Choose an active thread.");
      const identity = yield* request(command.credential, "getMe", {}).pipe(
        Effect.flatMap(readIdentity),
        Effect.mapError(() => fail("Check the server's Telegram bot credential and connection.")),
      );
      if (!identity.is_bot || !/^[a-zA-Z0-9_]+$/.test(identity.username))
        return yield* fail("Invalid Telegram bot identity.");
      const id = String(identity.id);
      const code = base64UrlEncode(yield* random.randomBytes(24).pipe(Effect.orDie));
      const generation = base64UrlEncode(yield* random.randomBytes(12).pipe(Effect.orDie));
      const codeHash = yield* pairingDigest(code).pipe(
        Effect.provideService(Digest.Digest, digester),
      );
      const expires = (yield* Clock.currentTimeMillis) + 600_000;
      // Check pairing state and snapshot the latest cursor atomically under the disk lock.
      yield* save((all) => {
        const existing = all.find((b) => b.id === id);
        if (existing && existing.chat !== null) {
          return Effect.fail(
            fail("Disconnect the paired bot before assigning it to a different thread."),
          );
        }
        const bot: Bot = {
          id,
          username: identity.username,
          thread: command.threadId,
          credential: command.credential,
          model: command.pinModel ? shell.modelSelection : null,
          generation,
          codeHash,
          expires,
          chat: null,
          cursor: existing?.cursor ?? 0,
          jobs: [],
        };
        return [...all.filter((b) => b.id !== id), bot];
      });
      yield* launch(id, generation);
      pairingLink = "https://t.me/" + identity.username + "?start=" + code;
    }
    return {
      bots: entries.map((b) => ({
        botId: b.id,
        username: b.username,
        threadId: b.thread,
        model: b.model?.model ?? null,
        paired: b.chat !== null,
        configured: !!tokenFor(b.credential),
        ...(files && b.chat !== null ? { bindingId: b.generation } : {}),
      })),
      ...(pairingLink ? { pairingLink } : {}),
    };
  });
  return { manage: (cmd: TelegramBotCommand) => admin.withPermits(1)(manage(cmd)) };
});

export const layer = Layer.effect(
  TelegramBots,
  Effect.gen(function* () {
    return yield* make(yield* makeTransport, yield* makeTelegramFiles);
  }),
);

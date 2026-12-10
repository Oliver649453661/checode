import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import { CommandId, MessageId, ModelSelection, RunId, ThreadId } from "@cheche/contracts";
import {
  TelegramBotError,
  type TelegramBotCommand,
  type TelegramBotResult,
} from "@cheche/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

const Delivery = Schema.Struct({
  run: RunId,
  update: Schema.Number,
  sent: Schema.Number,
  notified: Schema.Boolean,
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
        text: Schema.optionalKey(Schema.String),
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
const readUpdates = Schema.decodeUnknownEffect(Updates);
const readIdentity = Schema.decodeUnknownEffect(Identity);
const readEnvelope = Schema.decodeUnknownEffect(
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optionalKey(Schema.Unknown),
  }),
);
const fail = (message: string) => new TelegramBotError({ message });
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
      const body = yield* HttpBody.json(data);
      const response = yield* HttpClient.withScope(http).post(
        "https://api.telegram.org/bot" + token + "/" + method,
        { body },
      );
      if (response.status < 200 || response.status >= 300)
        return yield* fail("Telegram returned HTTP " + response.status + ".");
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

export const make = Effect.fn("TelegramBots.make")(function* (request: TelegramRequest) {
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
  const save = (transform: (before: ReadonlyArray<Bot>) => ReadonlyArray<Bot>) =>
    disk.withPermits(1)(
      Effect.gen(function* () {
        if (!readable) return yield* fail("Stored Telegram bot bindings are unavailable.");
        const next = transform(entries);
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
  const send = (b: Bot, chat: number, text: string) =>
    request(b.credential, "sendMessage", { chat_id: chat, text }, b.id);

  const receive = Effect.fn("TelegramBots.receive")(function* (bot: Bot, update: Update) {
    const m = privateSender(update);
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
      yield* send(bot, m.chat.id, "Connected to your CheCode thread.");
      return;
    }
    if (m && text && m.chat.id === bot.chat) {
      if (text === "/unlink") {
        yield* change(bot, (b) => ({ ...b, chat: null, jobs: [], codeHash: "", cursor }));
        yield* send(bot, m.chat.id, "Disconnected. Pair again from CheCode settings.");
        return;
      }
      if (text === "/status" || text === "/start") {
        const shell = yield* threads.getThreadShell(bot.thread);
        yield* send(
          bot,
          m.chat.id,
          shell
            ? shell.title + " · " + (bot.model?.model ?? shell.modelSelection?.model ?? "CheCode")
            : "The bound thread is unavailable.",
        );
      } else {
        const shell = yield* threads.getThreadShell(bot.thread);
        if (!shell || shell.archivedAt !== null) {
          yield* send(
            bot,
            m.chat.id,
            "The bound thread is unavailable. Select another thread in CheCode.",
          );
        } else {
          const key = "telegram:" + bot.id + ":" + bot.generation + ":" + update.update_id;
          const sent = yield* threads.sendToThread({
            threadId: bot.thread,
            projectId: shell.projectId,
            commandId: CommandId.make(key),
            messageId: MessageId.make(key),
            text,
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "server",
            ...(bot.model ? { modelSelection: bot.model } : {}),
          });
          yield* change(bot, (b) => ({
            ...b,
            cursor,
            jobs: [
              ...b.jobs,
              { run: sent.run.id, update: update.update_id, sent: 0, notified: false },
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
    const records = yield* threads.getThreadRecords(bot.thread, ["runs"], { runIds: [job.run] });
    const run = records.runs.find((r) => r.id === job.run);
    const stillPaired = () => get(bot.id, bot.generation)?.chat === bot.chat;
    if (!stillPaired()) return;
    if (
      run &&
      !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status)
    ) {
      const shell = yield* threads.getThreadShell(bot.thread);
      if (shell?.pendingRuntimeRequest && !job.notified && stillPaired()) {
        yield* send(bot, bot.chat, "Your thread needs a response or approval in CheCode.");
        yield* change(bot, (b) => ({
          ...b,
          jobs: b.jobs.map((j) => (j.update === job.update ? { ...j, notified: true } : j)),
        }));
      }
      return yield* Effect.sleep("2 seconds");
    }
    const { messages } = yield* threads.getThreadRecords(bot.thread, ["messages"], {
      messageRunIds: [job.run],
      messageRoles: ["assistant"],
      recentMessageLimit: 1,
    });
    const message = messages.findLast((m) => m.runId === job.run && m.role === "assistant");
    const reply =
      run?.status === "completed" && message?.text
        ? message.text
        : "CheCode: " + (run?.status ?? "thread unavailable");
    const part = replyChunk(reply, job.sent);
    if (part && stillPaired()) yield* send(bot, bot.chat, part);
    const sent = job.sent + part.length;
    yield* change(bot, (b) => ({
      ...b,
      jobs:
        sent >= reply.length
          ? b.jobs.filter((j) => j.update !== job.update)
          : b.jobs.map((j) => (j.update === job.update ? { ...j, sent } : j)),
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
    if (command.action === "disconnect") {
      yield* FiberMap.remove(registry, command.botId);
      yield* save((all) => all.filter((b) => b.id !== command.botId));
    } else if (command.action === "pair") {
      const shell = yield* threads
        .getThreadShell(command.threadId)
        .pipe(Effect.mapError(() => fail("Could not read the selected thread.")));
      if (!shell || shell.archivedAt !== null) return yield* fail("Choose an active thread.");
      const identity = yield* request(command.credential, "getMe", {}).pipe(
        Effect.flatMap(readIdentity),
        Effect.mapError(() => fail("Check the server's Telegram bot credential and connection.")),
      );
      if (!identity.is_bot || !/^[a-zA-Z0-9_]+$/.test(identity.username))
        return yield* fail("Invalid Telegram bot identity.");
      const id = String(identity.id);
      if (entries.some((b) => b.id === id && b.chat !== null))
        return yield* fail("Disconnect the paired bot before assigning it to a different thread.");
      const code = base64UrlEncode(yield* random.randomBytes(24).pipe(Effect.orDie));
      const bot: Bot = {
        id,
        username: identity.username,
        thread: command.threadId,
        credential: command.credential,
        model: command.pinModel ? shell.modelSelection : null,
        generation: base64UrlEncode(yield* random.randomBytes(12).pipe(Effect.orDie)),
        codeHash: yield* pairingDigest(code).pipe(Effect.provideService(Digest.Digest, digester)),
        expires: (yield* Clock.currentTimeMillis) + 600_000,
        chat: null,
        cursor: entries.find((b) => b.id === id)?.cursor ?? 0,
        jobs: [],
      };
      yield* FiberMap.remove(registry, id);
      yield* save((all) => [...all.filter((b) => b.id !== id), bot]);
      yield* launch(id, bot.generation);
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
      })),
      ...(pairingLink ? { pairingLink } : {}),
    };
  });
  return { manage: (cmd: TelegramBotCommand) => admin.withPermits(1)(manage(cmd)) };
});

export const layer = Layer.effect(TelegramBots, makeTransport.pipe(Effect.flatMap(make)));

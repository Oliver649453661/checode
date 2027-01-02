import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TELEGRAM_ATTACHMENT_LIMIT,
  TelegramBotError,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { storeAttachmentUpload } from "../assets/AttachmentUpload.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  ProjectionStoreThreadNotFoundError,
  type ProjectionRecordField,
  type ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementService,
  type ThreadManagementSendInput,
  type ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import {
  make,
  matchesPairing,
  pairingDigest,
  privateSender,
  replyChunk,
  telegramHttpError,
} from "./TelegramBots.ts";
import { makeTelegramFiles } from "./TelegramFiles.ts";

const CREDENTIAL = "CHECODE_TELEGRAM_BOT_TOKEN_TEST";
const BOT_ID = "123456";
const CHAT_ID = 73;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const botRecord = (thread: ThreadId, overrides: Record<string, unknown> = {}) => ({
  id: BOT_ID,
  username: "fixture_bot",
  thread,
  credential: CREDENTIAL,
  model: null,
  generation: "binding",
  codeHash: "",
  expires: 0,
  chat: CHAT_ID,
  cursor: 0,
  jobs: [],
  ...overrides,
});

const encodeBots = (bots: ReadonlyArray<unknown>) => encoder.encode(JSON.stringify(bots));

const decodeBots = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes));

const privateMsg = (id: number, message: Record<string, unknown>, user = CHAT_ID) => ({
  update_id: id,
  message: {
    chat: { type: "private", id: user },
    from: { id: user, is_bot: false },
    ...message,
  },
});

const shellFor = (id: ThreadId, extra: Record<string, unknown> = {}) =>
  ({
    id,
    projectId: ProjectId.make("test"),
    archivedAt: null,
    deletedAt: null,
    title: "Test",
    lineage: { relationshipToParent: null, parentThreadId: null, sideChat: false },
    creationSource: "web",
    ...extra,
  }) as OrchestrationV2ThreadShell;

const makeStore = (initial?: Uint8Array, onWrite?: (bytes: Uint8Array) => Effect.Effect<void>) => {
  let stored = initial;
  return Layer.mock(ServerSecretStore)({
    get: () => Effect.succeed(Option.fromNullishOr(stored)),
    set: (_key, bytes) => {
      stored = new Uint8Array(bytes);
      return onWrite ? onWrite(stored) : Effect.void;
    },
  });
};

const filesLayer = (prefix: string) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix }),
    Layer.succeed(DocumentText, { ensure: () => Effect.undefined }),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.effect("binds file transfers to the paired sender, current binding and pending upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = ThreadId.make("telegram-file-thread");
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const updates = yield* Queue.unbounded<unknown>();
      const posted = yield* Queue.unbounded<string>();
      const received = yield* Queue.unbounded<ThreadManagementSendInput>();
      const origin = botRecord(thread);
      const deps = Layer.merge(
        makeStore(encodeBots([origin])),
        Layer.mock(ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shellFor(thread)),
          getThreadRecords: () => Effect.never,
          sendToThread: (input) =>
            Queue.offer(received, input).pipe(
              Effect.as({
                run: { id: RunId.make("files-run") },
                message: { attachments: input.attachments },
              } as ThreadManagementSendResult),
            ),
        }),
      );
      let downloads = 0;
      let documents = 0;
      const bytes = encoder.encode("file contents");
      const service = yield* Effect.gen(function* () {
        const files = yield* makeTelegramFiles;
        return yield* make((_credential, method, body, botId) => {
          assert.equal(botId, origin.id);
          if (method === "getUpdates") return Queue.take(updates);
          if (method === "getFile") {
            downloads++;
            return Effect.succeed({ file_path: "documents/test.txt", file_size: bytes.length });
          }
          if (method === "download") return Effect.succeed(bytes);
          if (method === "sendDocument") {
            assert.instanceOf(body, FormData);
            assert.equal((body as FormData).get("chat_id"), String(CHAT_ID));
            assert.equal(((body as FormData).get("document") as File).size, bytes.length);
            documents++;
          }
          return Queue.offer(posted, method).pipe(Effect.as({}));
        }, files);
      }).pipe(Effect.provide(deps));

      const inbound = (user: number, update: number, size: number) =>
        privateMsg(
          update,
          {
            caption: "Review",
            document: {
              file_id: "fileid",
              file_name: "../example.txt",
              mime_type: "text/plain",
              file_size: size,
            },
          },
          user,
        );
      yield* Queue.offer(updates, [
        inbound(99, 1, bytes.length),
        inbound(CHAT_ID, 2, TELEGRAM_ATTACHMENT_LIMIT + 1),
        inbound(CHAT_ID, 3, bytes.length),
      ]);
      assert.equal(yield* Queue.take(posted), "sendMessage");
      const input = yield* Queue.take(received);
      assert.equal(downloads, 1);
      assert.equal(input.text, "Review");
      const attachment = input.attachments[0]!;
      assert.equal(attachment.name, "example.txt");
      const file = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      assert.equal(yield* fs.readFileString(file!), "file contents");

      const send = {
        action: "sendFile" as const,
        botId: origin.id,
        bindingId: "binding",
        attachment: { ...attachment, type: "file" as const, source: undefined },
      };
      assert.equal((yield* Effect.result(service.manage(send)))._tag, "Failure");
      const fileId = ChatAttachmentId.make(createPendingAttachmentId(".txt"));
      const upload = { ...send.attachment, id: fileId };
      assert.isTrue(
        (yield* storeAttachmentUpload(
          {
            version: 1,
            kind: "attachment-upload",
            type: "file",
            attachmentId: fileId,
            name: upload.name,
            mimeType: upload.mimeType,
            sizeBytes: bytes.length,
            expiresAt: 0,
          },
          bytes,
        )).ok,
      );
      assert.equal(
        (yield* Effect.result(
          service.manage({ ...send, bindingId: "expired", attachment: upload }),
        ))._tag,
        "Failure",
      );
      assert.equal(documents, 0);
      yield* service.manage({ ...send, attachment: upload });
      assert.equal(documents, 1);
      yield* service.manage({ action: "disconnect", botId: origin.id });
    }),
  ).pipe(Effect.provide(filesLayer("che-telegram-files-"))),
);

it.effect(
  "accepts only single-use challenges before expiry and private messages from their own chat",
  () =>
    Effect.gen(function* () {
      const code = "a".repeat(32);
      const digest = yield* pairingDigest(code);
      assert.isTrue(yield* matchesPairing("/start " + code, digest, 10, 9));
      assert.isFalse(yield* matchesPairing("/start " + code, digest, 10, 10));
      assert.isFalse(yield* matchesPairing("/start " + code, "", 10, 9));
      const message = {
        text: "hello",
        chat: { type: "private", id: 2 },
        from: { id: 2, is_bot: false },
      };
      assert.isNotNull(privateSender({ update_id: 1, message }));
      assert.isNull(
        privateSender({ update_id: 1, message: { ...message, chat: { type: "group", id: 2 } } }),
      );
      assert.isNull(
        privateSender({ update_id: 1, message: { ...message, from: { id: 3, is_bot: false } } }),
      );
      assert.isNull(
        privateSender({ update_id: 1, message: { ...message, from: { id: 2, is_bot: true } } }),
      );
      const text = "x".repeat(3999) + "😀y";
      assert.equal(replyChunk(text, 0) + replyChunk(text, 3999), text);
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("keeps one private chat bound to one thread, persists cursor, and enforces /unlink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const updates = yield* Queue.unbounded<unknown>();
      const replies = yield* Queue.unbounded<string>();
      const writes = yield* Queue.unbounded<Uint8Array>();
      const threadId = ThreadId.make("telegram-test-thread");
      const runId = RunId.make("telegram-test-run");
      const messages: string[] = [];
      const deps = Layer.merge(
        makeStore(undefined, (bytes) => Queue.offer(writes, bytes).pipe(Effect.asVoid)),
        Layer.mock(ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shellFor(threadId)),
          getThreadRecords: () => Effect.never,
          sendToThread: (input) =>
            Effect.sync(() => {
              assert.equal(input.threadId, threadId);
              assert.equal(input.mode, "queue");
              assert.equal(input.messageId, MessageId.make(String(input.commandId)));
              messages.push(input.text);
              return { run: { id: runId } } as ThreadManagementSendResult;
            }),
        }),
      );
      const service = yield* make((_credential, method, body) => {
        if (method === "getMe")
          return Effect.succeed({ id: Number(BOT_ID), is_bot: true, username: "fixture_bot" });
        if (method === "getUpdates") return Queue.take(updates);
        return Queue.offer(replies, JSON.stringify(body)).pipe(Effect.as({}));
      }).pipe(Effect.provide(deps));

      const pair = {
        action: "pair" as const,
        threadId,
        pinModel: false,
        credential: CREDENTIAL,
      };
      const registration = yield* service.manage(pair);
      const code = new URL(registration.pairingLink!).searchParams.get("start")!;
      yield* Queue.offer(updates, [
        privateMsg(2, { text: "/start " + code }),
        privateMsg(3, { text: "unauthorized" }, 81),
        privateMsg(4, { text: "authorized" }),
      ]);
      yield* Queue.take(replies);
      let state = "";
      while (!state.includes(String(runId))) state = decoder.decode(yield* Queue.take(writes));
      assert.deepEqual(messages, ["authorized"]);
      assert.notInclude(state, code);
      assert.equal(JSON.parse(state)[0].cursor, 5);
      assert.isTrue((yield* service.manage({ action: "list" })).bots[0]!.paired);
      assert.equal((yield* Effect.result(service.manage(pair)))._tag, "Failure");
      yield* TestClock.adjust("2 seconds");
      yield* Queue.offer(updates, [
        privateMsg(5, { text: "/unlink" }),
        privateMsg(6, { text: "after unpair" }),
      ]);
      yield* Queue.take(replies);
      assert.isFalse((yield* service.manage({ action: "list" })).bots[0]!.paired);
      assert.deepEqual(messages, ["authorized"]);
      assert.deepEqual((yield* service.manage({ action: "disconnect", botId: BOT_ID })).bots, []);
    }),
  ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("isolates a deleted topic and retries a transient failure only on the live topic", () =>
  Effect.gen(function* () {
    const run = RunId.make("reply");
    const jobs = [33, 47].map((topic, update) => ({
      run,
      update,
      topic,
      sent: 0,
      notified: false,
    }));
    const saved = yield* Queue.unbounded<Uint8Array>();
    const attempts = yield* Queue.unbounded<object>();
    let retry = false;
    const deps = Layer.merge(
      makeStore(encodeBots([botRecord(ThreadId.make("paired-thread"), { cursor: 2, jobs })]), (b) =>
        Queue.offer(saved, b).pipe(Effect.asVoid),
      ),
      Layer.mock(ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: run, status: "completed" }],
            messages: [{ runId: run, role: "assistant", text: "answer" }],
          } as unknown as ProjectionRecords<ProjectionRecordField>),
      }),
    );
    yield* make((_name, method, body) =>
      Effect.gen(function* () {
        if (method === "getUpdates") return yield* Effect.never;
        yield* Queue.offer(attempts, body);
        if ("message_thread_id" in body && body.message_thread_id === 33)
          return yield* telegramHttpError(400);
        if (!retry) {
          retry = true;
          return yield* new TelegramBotError({ message: "Telegram is unreachable." });
        }
        return {};
      }),
    ).pipe(Effect.provide(deps));
    assert.deepEqual(yield* Queue.take(attempts), {
      chat_id: CHAT_ID,
      message_thread_id: 33,
      text: "answer",
    });
    const isolated = decodeBots(yield* Queue.take(saved))[0];
    assert.deepEqual(isolated.failedDeliveries, [jobs[0]]);
    assert.deepEqual(isolated.jobs, [jobs[1]]);
    const live = { chat_id: CHAT_ID, message_thread_id: 47, text: "answer" };
    assert.deepEqual(yield* Queue.take(attempts), live);
    yield* TestClock.adjust("2 seconds");
    assert.deepEqual(yield* Queue.take(attempts), live);
    assert.deepEqual(decodeBots(yield* Queue.take(saved))[0].jobs, []);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "resumes the undelivered part of a reply after restart, using only the originating run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = ThreadId.make("paired-thread");
        const run = RunId.make("expected-run");
        const delivered = yield* Queue.unbounded<object>();
        const saved = yield* Queue.unbounded<Uint8Array>();
        const rows = {
          runs: [{ id: run, status: "completed" }],
          messages: [
            { runId: run, role: "assistant", text: "a".repeat(4000) + "remaining reply" },
            { runId: RunId.make("other-run"), role: "assistant", text: "unrelated" },
          ],
        } as unknown as ProjectionRecords<ProjectionRecordField>;
        const deps = Layer.merge(
          makeStore(
            encodeBots([
              botRecord(thread, {
                cursor: 9,
                jobs: [{ run, update: 8, sent: 4000, notified: false }],
              }),
            ]),
            (bytes) => Queue.offer(saved, bytes).pipe(Effect.asVoid),
          ),
          Layer.mock(ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(rows),
          }),
        );
        const service = yield* make((_name, method, body, expectedBotId) => {
          assert.equal(expectedBotId, BOT_ID);
          if (method === "getUpdates") return Effect.never;
          assert.equal(method, "sendMessage");
          return Queue.offer(delivered, body).pipe(Effect.as({}));
        }).pipe(Effect.provide(deps));
        assert.deepEqual(yield* Queue.take(delivered), {
          chat_id: CHAT_ID,
          text: "remaining reply",
        });
        assert.deepEqual(decodeBots(yield* Queue.take(saved))[0].jobs, []);
        yield* service.manage({ action: "disconnect", botId: BOT_ID });
      }),
    ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "does not wedge cursor on persistent send rejections and never forwards /start codes while paired",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* Queue.unbounded<unknown>();
        const replies = yield* Queue.unbounded<{ readonly text: string }>();
        const threadId = ThreadId.make("paired-thread");
        const forwarded: string[] = [];
        const deps = Layer.merge(
          makeStore(encodeBots([botRecord(threadId, { cursor: 10 })])),
          Layer.mock(ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shellFor(threadId)),
            getThreadRecords: () => Effect.never,
            sendToThread: (input) => {
              forwarded.push(input.text);
              return Effect.fail(
                new ThreadManagementProviderInstanceDisabledError({
                  projectId: input.projectId,
                  instanceId: ProviderInstanceId.make("codex"),
                }),
              );
            },
          }),
        );
        const service = yield* make((_cred, method, body) => {
          if (method === "getUpdates") return Queue.take(updates);
          return Queue.offer(replies, body as { readonly text: string }).pipe(Effect.as({}));
        }).pipe(Effect.provide(deps));
        yield* Queue.offer(updates, [
          privateMsg(10, { text: "/start " + "a".repeat(32) }),
          privateMsg(11, { text: "trigger disabled provider" }),
          privateMsg(12, { text: "/unlink" }),
        ]);
        assert.include((yield* Queue.take(replies)).text, "Test");
        assert.include((yield* Queue.take(replies)).text, "Could not send");
        assert.include((yield* Queue.take(replies)).text, "Disconnected");
        assert.deepEqual(forwarded, ["trigger disabled provider"]);
        assert.isFalse((yield* service.manage({ action: "list" })).bots[0]!.paired);
      }),
    ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("reports purged threads without wedging pending deliveries", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = ThreadId.make("paired-thread");
      const delivered = yield* Queue.unbounded<{ readonly text: string }>();
      const saved = yield* Queue.unbounded<Uint8Array>();
      const deps = Layer.merge(
        makeStore(
          encodeBots([
            botRecord(thread, {
              cursor: 20,
              jobs: [{ run: RunId.make("purged"), update: 19, sent: 0, notified: false }],
            }),
          ]),
          (bytes) => Queue.offer(saved, bytes).pipe(Effect.asVoid),
        ),
        Layer.mock(ThreadManagementService)({
          getThreadRecords: () =>
            Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: thread }) as never),
        }),
      );
      yield* make((_cred, method, body) => {
        if (method === "getUpdates") return Effect.never;
        return Queue.offer(delivered, body as { readonly text: string }).pipe(Effect.as({}));
      }).pipe(Effect.provide(deps));
      assert.equal((yield* Queue.take(delivered)).text, "CheCode: thread unavailable");
      assert.deepEqual(decodeBots(yield* Queue.take(saved))[0].jobs, []);
    }),
  ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("redelivers a stopped file before later text and replies to confirmed topics only", () =>
  Effect.gen(function* () {
    const thread = ThreadId.make("telegram-ordered");
    const origin = botRecord(thread, { cursor: 10 });
    let stored = encodeBots([origin]);
    const started = yield* Deferred.make<void>();
    const retried = yield* Deferred.make<void>();
    const replies = yield* Queue.unbounded<object>();
    const bytes = encoder.encode("file contents");
    const batch = [
      privateMsg(10, {
        caption: "first",
        message_thread_id: 45,
        reply_to_message: { message_id: 45 },
        document: { file_id: "file-1", file_name: "input.txt", file_size: bytes.length },
      }),
      privateMsg(11, { text: "second", is_topic_message: true, message_thread_id: 47 }),
      privateMsg(12, { text: "third", is_topic_message: true, message_thread_id: 1 }),
    ];
    const messages: string[] = [];
    const rows = {
      runs: ["first", "second", "third"].map((id) => ({ id, status: "completed" })),
      messages: ["first", "second", "third"].map((runId) => ({
        runId,
        role: "assistant",
        text: "reply " + runId,
      })),
    } as unknown as ProjectionRecords<ProjectionRecordField>;
    const deps = Layer.merge(
      Layer.mock(ServerSecretStore)({
        get: () => Effect.sync(() => Option.some(stored)),
        set: (_key, next) =>
          Effect.sync(() => {
            stored = new Uint8Array(next);
          }),
      }),
      Layer.mock(ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shellFor(thread)),
        getThreadRecords: () => Effect.succeed(rows),
        sendToThread: (input) =>
          Effect.sync(() => {
            messages.push(input.text);
            assert.equal(input.attachments.length, input.text === "first" ? 1 : 0);
            return {
              run: { id: RunId.make(input.text) },
              message: { attachments: input.attachments },
            } as ThreadManagementSendResult;
          }),
      }),
    );
    let downloads = 0;
    const start = Effect.gen(function* () {
      const files = yield* makeTelegramFiles;
      let polled = false;
      return yield* make((_credential, method, body) => {
        if (method === "getUpdates") {
          if (polled) return Effect.never;
          polled = true;
          assert.propertyVal(body, "offset", 10);
          return Effect.succeed(batch);
        }
        if (method === "getFile")
          return Effect.succeed({ file_path: "documents/first.txt", file_size: bytes.length });
        if (method === "download") {
          downloads++;
          if (downloads === 1)
            return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
          if (downloads === 2)
            return Deferred.succeed(retried, undefined).pipe(
              Effect.andThen(
                Effect.fail(new TelegramBotError({ message: "Interrupted download" })),
              ),
            );
          return Effect.succeed(bytes);
        }
        assert.equal(method, "sendMessage");
        return Queue.offer(replies, body);
      }, files);
    }).pipe(Effect.provide(deps));

    yield* start.pipe(Effect.andThen(Deferred.await(started)), Effect.scoped);
    assert.deepEqual(messages, []);
    assert.deepEqual(decodeBots(stored), [origin]);
    yield* start;
    yield* Deferred.await(retried);
    assert.deepEqual(messages, []);
    yield* TestClock.adjust("100 millis");
    assert.deepEqual(yield* Queue.take(replies), { chat_id: CHAT_ID, text: "reply first" });
    assert.deepEqual(yield* Queue.take(replies), {
      chat_id: CHAT_ID,
      text: "reply second",
      message_thread_id: 47,
    });
    assert.deepEqual(yield* Queue.take(replies), { chat_id: CHAT_ID, text: "reply third" });
    assert.deepEqual(messages, ["first", "second", "third"]);
    assert.equal(downloads, 3);
    assert.equal(decodeBots(stored)[0].cursor, 13);
  }).pipe(Effect.scoped, Effect.provide(filesLayer("che-telegram-ordered-"))),
);

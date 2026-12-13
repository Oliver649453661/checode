import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ChatAttachmentId,
  TELEGRAM_ATTACHMENT_LIMIT,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { storeAttachmentUpload } from "../assets/AttachmentUpload.ts";
import { makeTelegramFiles } from "./TelegramFiles.ts";
import type {
  ProjectionRecordField,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementService,
  type ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import { make, matchesPairing, pairingDigest, privateSender, replyChunk } from "./TelegramBots.ts";

it.effect("binds file transfers to the paired sender, current binding and pending upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = ThreadId.make("telegram-file-thread");
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const updates = yield* Queue.unbounded<unknown>();
      const posted = yield* Queue.unbounded<string>();
      const received =
        yield* Queue.unbounded<
          import("../orchestration-v2/ThreadManagementService.ts").ThreadManagementSendInput
        >();
      const origin = {
        id: "123456",
        username: "fixture_bot",
        thread,
        credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
        model: null,
        generation: "binding",
        codeHash: "",
        expires: 0,
        chat: 73,
        cursor: 0,
        jobs: [],
      };
      const store = Layer.mock(ServerSecretStore)({
        get: () => Effect.succeedSome(new TextEncoder().encode(JSON.stringify([origin]))),
        set: () => Effect.void,
      });
      const threads = Layer.mock(ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({
            id: thread,
            projectId: ProjectId.make("test"),
            archivedAt: null,
          } as OrchestrationV2ThreadShell),
        getThreadRecords: () => Effect.never,
        sendToThread: (input) =>
          Queue.offer(received, input).pipe(
            Effect.as({
              run: { id: RunId.make("files-run") },
              message: { attachments: input.attachments },
            } as ThreadManagementSendResult),
          ),
      });
      let downloads = 0;
      let documents = 0;
      const bytes = new TextEncoder().encode("file contents");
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
            assert.equal((body as FormData).get("chat_id"), "73");
            assert.equal(((body as FormData).get("document") as File).size, bytes.length);
            documents++;
          }
          return Queue.offer(posted, method).pipe(Effect.as({}));
        }, files);
      }).pipe(Effect.provide(Layer.merge(store, threads)));
      const inbound = (id: number, update: number, size: number) => ({
        update_id: update,
        message: {
          chat: { type: "private", id },
          from: { id, is_bot: false },
          caption: "Review",
          document: {
            file_id: "fileid",
            file_name: "../example.txt",
            mime_type: "text/plain",
            file_size: size,
          },
        },
      });
      yield* Queue.offer(updates, [
        inbound(99, 1, bytes.length),
        inbound(73, 2, TELEGRAM_ATTACHMENT_LIMIT + 1),
        inbound(73, 3, bytes.length),
      ]);
      assert.equal(yield* Queue.take(posted), "sendMessage");
      const input = yield* Queue.take(received);
      assert.equal(downloads, 1);
      assert.equal(input.text, "Review");
      assert.equal(input.threadId, thread);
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
      assert.isTrue((yield* Effect.result(service.manage(send)))._tag === "Failure");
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
      assert.isTrue(
        (yield* Effect.result(
          service.manage({ ...send, bindingId: "expired", attachment: upload }),
        ))._tag === "Failure",
      );
      assert.equal(documents, 0);
      yield* service.manage({ ...send, attachment: upload });
      assert.equal(documents, 1);
      yield* service.manage({ action: "disconnect", botId: origin.id });
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "che-telegram-files-" }),
        Layer.succeed(DocumentText, { ensure: () => Effect.undefined }),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
  ),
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

it.effect(
  "keeps one private chat bound to one existing thread and persists the cursor and pending reply",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* Queue.unbounded<unknown>();
        const replies = yield* Queue.unbounded<string>();
        const writes = yield* Queue.unbounded<string>();
        let stored: Uint8Array | undefined;
        const threadId = ThreadId.make("telegram-test-thread");
        const runId = RunId.make("telegram-test-run");
        const messages: string[] = [];
        const dependencies = Layer.merge(
          Layer.mock(ServerSecretStore)({
            get: () => Effect.succeed(Option.fromNullishOr(stored)),
            set: (_key, bytes) => {
              stored = bytes;
              return Queue.offer(writes, new TextDecoder().decode(bytes)).pipe(Effect.asVoid);
            },
          }),
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId: ProjectId.make("test"),
                archivedAt: null,
                title: "Test",
              } as OrchestrationV2ThreadShell),
            sendToThread: (input) =>
              Effect.sync(() => {
                assert.equal(input.threadId, threadId);
                assert.equal(input.mode, "queue");
                assert.equal(input.messageId, MessageId.make(String(input.commandId)));
                messages.push(input.text);
                return { run: { id: runId } } as ThreadManagementSendResult;
              }),
            getThreadRecords: () => Effect.never,
          }),
        );
        const service = yield* make((_credential, method, body) => {
          if (method === "getMe")
            return Effect.succeed({ id: 123456, is_bot: true, username: "fixture_bot" });
          if (method === "getUpdates") return Queue.take(updates);
          return Queue.offer(replies, JSON.stringify(body)).pipe(Effect.as({}));
        }).pipe(Effect.provide(dependencies));
        assert.deepEqual((yield* service.manage({ action: "list" })).bots, []);
        const registration = yield* service.manage({
          action: "pair",
          threadId,
          pinModel: false,
          credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
        });
        const code = new URL(registration.pairingLink!).searchParams.get("start")!;
        const update = (id: number, text: string, user = 73) => ({
          update_id: id,
          message: {
            chat: { id: user, type: "private" },
            from: { id: user, is_bot: false },
            text,
          },
        });
        yield* Queue.offer(updates, [
          update(2, "/start " + code),
          update(3, "unauthorized", 81),
          update(4, "authorized"),
        ]);
        yield* Queue.take(replies);
        let state = "";
        while (!state.includes(String(runId))) state = yield* Queue.take(writes);
        assert.deepEqual(messages, ["authorized"]);
        assert.isFalse(state.includes(code));
        assert.equal(JSON.parse(state)[0].cursor, 5);
        assert.isTrue((yield* service.manage({ action: "list" })).bots[0]!.paired);
        assert.isTrue(
          Option.isSome(
            yield* Effect.option(
              Effect.flip(
                service.manage({
                  action: "pair",
                  threadId,
                  pinModel: false,
                  credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
                }),
              ),
            ),
          ),
        );
        yield* TestClock.adjust("2 seconds");
        yield* Queue.offer(updates, [update(5, "/unlink"), update(6, "after unpair")]);
        yield* Queue.take(replies);
        assert.isFalse((yield* service.manage({ action: "list" })).bots[0]!.paired);
        assert.deepEqual(messages, ["authorized"]);
        assert.deepEqual(
          (yield* service.manage({ action: "disconnect", botId: "123456" })).bots,
          [],
        );
      }),
    ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "resumes the undelivered part of a reply after restart, using only the originating run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = ThreadId.make("paired-thread");
        const run = RunId.make("expected-run");
        const origin = {
          id: "123456",
          username: "fixture_bot",
          thread,
          credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
          model: null,
          generation: "existing",
          codeHash: "",
          expires: 0,
          chat: 73,
          cursor: 9,
          jobs: [{ run, update: 8, sent: 4000, notified: false }],
        };
        let stored = new TextEncoder().encode(JSON.stringify([origin]));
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
          Layer.mock(ServerSecretStore)({
            get: () => Effect.succeedSome(stored),
            set: (_key, bytes) => {
              stored = new Uint8Array(bytes);
              return Queue.offer(saved, stored).pipe(Effect.asVoid);
            },
          }),
          Layer.mock(ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(rows),
          }),
        );
        const service = yield* make((_name, method, body, expectedBotId) => {
          assert.equal(expectedBotId, "123456");
          if (method === "getUpdates") return Effect.never;
          assert.equal(method, "sendMessage");
          return Queue.offer(delivered, body).pipe(Effect.as({}));
        }).pipe(Effect.provide(deps));
        assert.deepEqual(yield* Queue.take(delivered), { chat_id: 73, text: "remaining reply" });
        assert.deepEqual(
          JSON.parse(new TextDecoder().decode(yield* Queue.take(saved)))[0].jobs,
          [],
        );
        yield* service.manage({ action: "disconnect", botId: "123456" });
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
        let stored: Uint8Array | undefined = new TextEncoder().encode(
          JSON.stringify([
            {
              id: "123456",
              username: "fixture_bot",
              thread: threadId,
              credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
              model: null,
              generation: "g1",
              codeHash: "",
              expires: 0,
              chat: 73,
              cursor: 10,
              jobs: [],
            },
          ]),
        );
        const forwarded: string[] = [];
        const deps = Layer.merge(
          Layer.mock(ServerSecretStore)({
            get: () => Effect.succeed(Option.fromNullishOr(stored)),
            set: (_key, bytes) =>
              Effect.sync(() => {
                stored = new Uint8Array(bytes);
              }),
          }),
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId: ProjectId.make("test"),
                archivedAt: null,
                deletedAt: null,
                title: "Test",
                lineage: { relationshipToParent: null, parentThreadId: null, sideChat: false },
                creationSource: "web",
              } as OrchestrationV2ThreadShell),
            sendToThread: (input) => {
              forwarded.push(input.text);
              return Effect.fail(
                new ThreadManagementProviderInstanceDisabledError({
                  projectId: input.projectId,
                  instanceId: ProviderInstanceId.make("codex"),
                }),
              );
            },
            getThreadRecords: () => Effect.never,
          }),
        );
        const service = yield* make((_cred, method, body) => {
          if (method === "getUpdates") return Queue.take(updates);
          return Queue.offer(replies, body as { readonly text: string }).pipe(Effect.as({}));
        }).pipe(Effect.provide(deps));
        const msg = (id: number, text: string) => ({
          update_id: id,
          message: { chat: { id: 73, type: "private" }, from: { id: 73, is_bot: false }, text },
        });
        yield* Queue.offer(updates, [
          msg(10, "/start " + "a".repeat(32)),
          msg(11, "trigger disabled provider"),
          msg(12, "/unlink"),
        ]);
        const r1 = yield* Queue.take(replies);
        const r2 = yield* Queue.take(replies);
        const r3 = yield* Queue.take(replies);
        assert.include(r1.text, "Test");
        assert.include(r2.text, "Could not send");
        assert.include(r3.text, "Disconnected");
        assert.deepEqual(forwarded, ["trigger disabled provider"]);
        assert.isFalse((yield* service.manage({ action: "list" })).bots[0]!.paired);
        yield* service.manage({ action: "disconnect", botId: "123456" });
      }),
    ).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "skips whitespace trailing chunks, picks last non-empty assistant message, and handles purged threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = ThreadId.make("paired-thread");
        const run1 = RunId.make("run-1");
        const run2 = RunId.make("run-2");
        let stored = new TextEncoder().encode(
          JSON.stringify([
            {
              id: "123456",
              username: "fixture_bot",
              thread,
              credential: "CHECODE_TELEGRAM_BOT_TOKEN_TEST",
              model: null,
              generation: "g1",
              codeHash: "",
              expires: 0,
              chat: 73,
              cursor: 20,
              jobs: [
                { run: run1, update: 18, sent: 0, notified: false },
                { run: run2, update: 19, sent: 0, notified: false },
              ],
            },
          ]),
        );
        const delivered = yield* Queue.unbounded<{ readonly text: string }>();
        const deps = Layer.merge(
          Layer.mock(ServerSecretStore)({
            get: () => Effect.succeedSome(stored),
            set: (_key, bytes) =>
              Effect.sync(() => {
                stored = new Uint8Array(bytes);
              }),
          }),
          Layer.mock(ThreadManagementService)({
            getThreadRecords: (_threadId, _fields, options) => {
              if (options?.runIds?.[0] === run2) {
                return Effect.fail(
                  new ProjectionStoreThreadNotFoundError({ threadId: thread }) as never,
                );
              }
              return Effect.succeed({
                runs: [{ id: run1, status: "completed" }],
                messages: [
                  { runId: run1, role: "assistant", text: "a".repeat(4000) + "\n\n" },
                  { runId: run1, role: "assistant", text: "   " },
                ],
              } as unknown as ProjectionRecords<ProjectionRecordField>);
            },
          }),
        );
        const service = yield* make((_cred, method, body) => {
          if (method === "getUpdates") return Effect.never;
          return Queue.offer(delivered, body as { readonly text: string }).pipe(Effect.as({}));
        }).pipe(Effect.provide(deps));
        const first = yield* Queue.take(delivered);
        const second = yield* Queue.take(delivered);
        assert.equal(first.text, "a".repeat(4000));
        assert.equal(second.text, "CheCode: thread unavailable");
        yield* service.manage({ action: "disconnect", botId: "123456" });
      }),
    ).pipe(Effect.provide(NodeCrypto.layer)),
);

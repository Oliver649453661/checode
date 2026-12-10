import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type {
  ProjectionRecordField,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementService,
  type ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import { make, matchesPairing, pairingDigest, privateSender, replyChunk } from "./TelegramBots.ts";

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
      const text = "x".repeat(3999) + "😀" + "y";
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

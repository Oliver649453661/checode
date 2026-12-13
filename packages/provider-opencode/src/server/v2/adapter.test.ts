import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import { OPENCODE_PROVIDER } from "../adapter.ts";
import type * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as OpenCode2Adapter from "./adapter.ts";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const WORK = "/work/opencode2";
const TITLE = "Repro session";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-repro");
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const policy = {
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  cwd: WORK,
};

const streamEvent = (
  type: string,
  data: Record<string, unknown>,
): OpenCode2Client.OpenCode2StreamEvent =>
  ({
    id: `evt_${type.replaceAll(".", "")}`,
    created: 1,
    type,
    data,
    durable: { aggregateID: SESSION, seq: 1, version: 1 },
  }) as unknown as OpenCode2Client.OpenCode2StreamEvent;

const makeThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-repro"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId: ProviderSessionId.make("provider-session:opencode2-repro"),
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});

const makeTurnInput = (
  thread: OrchestrationV2ProviderThread,
  overrides: {
    readonly attemptId?: string;
    readonly runId?: string;
    readonly runOrdinal?: number;
    readonly messageId?: string;
    readonly text?: string;
  } = {},
): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  appThread: {
    title: TITLE,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  } as OrchestrationV2AppThread,
  threadId,
  runId: RunId.make(overrides.runId ?? "run:opencode2-repro:1"),
  runOrdinal: overrides.runOrdinal ?? 1,
  providerTurnOrdinal: overrides.runOrdinal ?? 1,
  attemptId: RunAttemptId.make(overrides.attemptId ?? "attempt:opencode2-repro:1"),
  rootNodeId: NodeId.make("node:opencode2-repro:1"),
  providerThread: thread,
  message: {
    messageId: MessageId.make(overrides.messageId ?? "message:opencode2-repro:1"),
    text: overrides.text ?? "hi",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    scheduledTaskId: undefined,
    senderThreadId: undefined,
  },
  modelSelection: bigPickle,
  runtimePolicy: policy,
});

interface FakeServerHooks {
  readonly version?: string;
  readonly command?: () => Effect.Effect<void>;
  readonly interrupt?: () => Effect.Effect<
    { readonly interrupted: boolean },
    { readonly _tag: string; readonly message: string }
  >;
  readonly active?: () => Effect.Effect<Record<string, unknown>>;
  readonly messages?: () => Effect.Effect<ReadonlyArray<unknown>>;
  readonly permissions?: () => Effect.Effect<ReadonlyArray<unknown>>;
  readonly onPermissionReply?: (input: unknown) => Effect.Effect<void>;
  readonly onPrompt?: (
    input: Record<string, unknown>,
  ) => Effect.Effect<unknown, { readonly _tag: string; readonly message: string }>;
  readonly skillList?: () => Effect.Effect<ReadonlyArray<{ readonly id: string }>>;
}

const makeHarness = (hooks: FakeServerHooks = {}) =>
  Effect.gen(function* () {
    let streamIndex = 0;
    type InputEvent = {
      event: OpenCode2Client.OpenCode2StreamEvent;
      consumed: Deferred.Deferred<void>;
    };
    const queues: Array<Queue.Queue<InputEvent, Cause.Done>> = [];
    const connected = yield* Queue.unbounded<number>();
    const openStream = () =>
      Effect.gen(function* () {
        const index = streamIndex++;
        const queue = yield* Queue.unbounded<InputEvent, Cause.Done>();
        queues.push(queue);
        yield* Queue.offer(connected, index);
        // Advance the fixture only after the adapter has handled the preceding event.
        return Stream.fromQueue(queue).pipe(
          Stream.flatMap(({ event, consumed }) =>
            Stream.concat(
              Stream.make(event),
              Stream.fromEffectDrain(Deferred.succeed(consumed, undefined)),
            ),
          ),
        );
      });

    const promptCalls: Array<Record<string, unknown>> = [];
    const permissionReplies: Array<unknown> = [];

    const client = {
      model: {
        list: () =>
          Effect.succeed({
            location: { directory: WORK },
            data: [
              {
                id: "big-pickle",
                modelID: "big-pickle",
                providerID: "opencode",
                name: "Big Pickle",
                variants: [],
                limit: { context: 200_000, input: 160_000, output: 32_000 },
              },
            ],
          }),
      },
      agent: {
        list: () =>
          Effect.succeed({
            location: { directory: WORK },
            data: [
              {
                id: "build",
                mode: "primary",
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
              },
            ],
          }),
      },
      command: {
        list: () =>
          Effect.succeed({
            location: { directory: WORK },
            data: hooks.command ? [{ name: "review" }, { name: "goal" }] : [],
          }),
      },
      skill: {
        list: () =>
          (hooks.skillList ? hooks.skillList() : Effect.succeed([])).pipe(
            Effect.map((data) => ({ location: { directory: WORK }, data })),
          ),
      },
      shell: { list: () => Effect.succeed({ location: { directory: WORK }, data: [] }) },
      permission: {
        list: () => (hooks.permissions ? hooks.permissions() : Effect.succeed([])),
        reply: (input: unknown) =>
          Effect.sync(() => {
            permissionReplies.push(input);
          }).pipe(Effect.andThen(hooks.onPermissionReply?.(input) ?? Effect.void)),
      },
      message: {
        list: () =>
          (hooks.messages ? hooks.messages() : Effect.succeed([])).pipe(
            Effect.map((data) => ({ data, cursor: {} })),
          ),
      },
      session: {
        get: () =>
          Effect.succeed({
            id: SESSION,
            title: TITLE,
            agent: "build",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
            model: { id: "big-pickle", providerID: "opencode", variant: "default" },
            location: { directory: WORK },
          }),
        active: () => (hooks.active ? hooks.active() : Effect.succeed({})),
        update: () => Effect.void,
        switchAgent: () => Effect.void,
        switchModel: () => Effect.void,
        move: () => Effect.void,
        command: hooks.command,
        interrupt: hooks.interrupt ?? (() => Effect.succeed({ interrupted: true })),
        instructions: { entry: { put: () => Effect.void } },
        inbox: { cancel: () => Effect.void },
        form: {
          list: () => Effect.succeed([]),
          reply: () => Effect.void,
          cancel: () => Effect.void,
        },
        prompt: (input: Record<string, unknown>) =>
          Effect.sync(() => {
            promptCalls.push(input);
          }).pipe(
            Effect.andThen(
              hooks.onPrompt
                ? hooks.onPrompt(input)
                : Effect.succeed({
                    id: input["id"],
                    sessionID: SESSION,
                    time: { created: 1 },
                    type: "user",
                    payload: { text: input["text"] ?? "" },
                    delivery: input["delivery"] ?? "steer",
                  }),
            ),
          ),
      },
      rpc: { call: () => Effect.succeed({ output: null }) },
    };

    const server = OpenCode2Server.OpenCode2Server.of({
      withConnection: (use) =>
        Effect.suspend(() =>
          use({
            url: "http://127.0.0.1:4096",
            version: hooks.version ?? "2.2.4",
            external: true,
            client: client as unknown as OpenCode2Server.OpenCode2Connection["client"],
            events: openStream(),
            imageJobs: () => Effect.succeed([]),
            shellJobs: () => Effect.succeed({ data: [] }),
            usageLimits: () => Effect.undefined,
            readImage: () => Effect.die("unused"),
          }),
        ),
      forget: Effect.void,
      connections: Stream.empty,
    });

    const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, server),
    );
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session:opencode2-repro"),
      modelSelection: bigPickle,
      runtimePolicy: policy,
    });
    yield* Queue.take(connected);
    const thread = yield* runtime.resumeThread({
      providerThread: makeThread(yield* DateTime.now),
      threadId,
      modelSelection: bigPickle,
      runtimePolicy: policy,
    });

    const push = (index: number, event: OpenCode2Client.OpenCode2StreamEvent) =>
      Effect.gen(function* () {
        const consumed = yield* Deferred.make<void>();
        yield* Queue.offer(queues[index]!, { event, consumed });
        yield* Deferred.await(consumed);
      });
    const dropStream = (index: number) => Queue.end(queues[index]!).pipe(Effect.asVoid);

    return { runtime, thread, connected, push, dropStream, promptCalls, permissionReplies };
  });

const observeTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
) {
  const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  const terminal =
    yield* Deferred.make<
      Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
    >();
  const drained = yield* Deferred.make<void>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => {
      collected.push(event);
      if (event.type === "turn.terminal") return Deferred.succeed(terminal, event);
      if (
        event.type === "provider_thread.updated" &&
        event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/sentinel"
      ) {
        return Deferred.succeed(drained, undefined);
      }
      return Effect.void;
    }),
    Effect.forkScoped,
  );
  return { collected, terminal, drained };
});

const baseLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
  Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
    offer: () => Effect.void,
    take: Effect.never,
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer())));

describe("OpenCode2Adapter recovery and wake handling", () => {
  it.effect("clears awaitingStart when reconnecting onto a running post-unsettled turn", () =>
    Effect.gen(function* () {
      let promptAttempt = 0;
      let activeSessions: Record<string, unknown> = {};
      let listedPermissions: ReadonlyArray<unknown> = [];
      const attempt2Id = `msg_che_turn_${SESSION}:attempt:opencode2-repro:2`;
      const livePermission = {
        id: "perm_live_1",
        sessionID: SESSION,
        action: "shell",
        resources: ["echo ok"],
        save: [],
      };
      const harness = yield* makeHarness({
        active: () => Effect.succeed(activeSessions),
        permissions: () => Effect.succeed(listedPermissions),
        messages: () =>
          Effect.succeed([{ id: attempt2Id, time: { created: 1 }, text: "retry", type: "user" }]),
        onPrompt: (input) => {
          promptAttempt += 1;
          if (promptAttempt === 1) {
            return Effect.fail({ _tag: "UnknownError", message: "bad gateway" });
          }
          return Effect.succeed({
            id: input["id"],
            sessionID: SESSION,
            time: { created: 1 },
            type: "user",
            payload: { text: input["text"] ?? "" },
            delivery: "steer",
          });
        },
      });

      const { collected, drained } = yield* observeTurn(harness.runtime);

      // Turn 1 fails with an unclear error, marking the session unsettled.
      yield* harness.runtime
        .startTurn(makeTurnInput(harness.thread, { attemptId: "attempt:opencode2-repro:1" }))
        .pipe(Effect.ignore);

      // Turn 2 confirms the old run is gone (awaitingStart = true) and submits its prompt.
      activeSessions = {};
      yield* harness.runtime.startTurn(
        makeTurnInput(harness.thread, {
          attemptId: "attempt:opencode2-repro:2",
          runId: "run:opencode2-repro:2",
          runOrdinal: 2,
          text: "retry",
        }),
      );

      // Stream drops before session.execution.started arrives; reconnect finds turn 2 running
      // and awaiting a live permission request.
      activeSessions = { [SESSION]: { type: "running" } };
      listedPermissions = [livePermission];
      yield* harness.dropStream(0);
      assert.strictEqual(yield* Queue.take(harness.connected), 1);

      yield* harness.push(
        1,
        streamEvent("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_after_reconnect",
          ordinal: 0,
          text: "Recovered reply",
        }),
      );
      yield* harness.push(1, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
      yield* harness.push(
        1,
        streamEvent("session.model.selected", {
          sessionID: SESSION,
          model: { id: "sentinel", providerID: "opencode" },
        }),
      );
      yield* Deferred.await(drained);

      // Reconcile must surface the live permission (not reject it as stale) and accept events.
      assert.deepStrictEqual(harness.permissionReplies, []);
      assert.isTrue(
        collected.some(
          (event) =>
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending" &&
            event.runtimeRequest.nativeRequestRef?.nativeId === livePermission.id,
        ),
      );
      const terminals = collected.filter((event) => event.type === "turn.terminal");
      assert.strictEqual(terminals.length, 2);
      assert.strictEqual(terminals[1]?.status, "completed");
      assert.isTrue(
        collected.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Recovered reply",
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "does not drop or prematurely close a user prompt that joins a finishing autonomous wake",
    () =>
      Effect.gen(function* () {
        const skillGate = yield* Deferred.make<void>();
        const skillEntered = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          skillList: () =>
            Deferred.succeed(skillEntered, undefined).pipe(
              Effect.andThen(Deferred.await(skillGate)),
              Effect.as([]),
            ),
        });

        const { collected, terminal } = yield* observeTurn(harness.runtime);

        // Start an autonomous wake while idle.
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.push(
          0,
          streamEvent("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_wake_1",
            ordinal: 0,
            text: "Wake reply",
          }),
        );

        // User sends a prompt mentioning a skill while the wake is still running.
        const attemptId = "attempt:opencode2-repro:join-wake";
        const expectedPromptId = `msg_che_turn_${SESSION}:${attemptId}`;
        const startFiber = yield* harness.runtime
          .startTurn(
            makeTurnInput(harness.thread, {
              attemptId,
              text: "Also check $demo",
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(skillEntered);
        // The wake finishes BEFORE submit finishes preparing and calling session.prompt.
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        yield* Deferred.succeed(skillGate, undefined);
        yield* Fiber.join(startFiber);

        assert.strictEqual(harness.promptCalls.length, 1);
        assert.strictEqual(harness.promptCalls[0]?.["id"], expectedPromptId);
        assert.isFalse(yield* Deferred.isDone(terminal));

        // OpenCode runs the user's prompt in the next execution and delivers it.
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.push(
          0,
          streamEvent("session.inbox.delivered", {
            sessionID: SESSION,
            inboxID: expectedPromptId,
          }),
        );
        yield* harness.push(
          0,
          streamEvent("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_user_answer",
            ordinal: 0,
            text: "User answer",
          }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));

        const ended = yield* Deferred.await(terminal);
        assert.strictEqual(ended.status, "completed");
        assert.isTrue(
          collected.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "User answer",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "holds a user turn open when a joined wake ends after session.prompt enqueues but before delivery",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { collected, terminal } = yield* observeTurn(harness.runtime);

        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));

        const attemptId = "attempt:opencode2-repro:queued-after-wake";
        const expectedPromptId = `msg_che_turn_${SESSION}:${attemptId}`;
        yield* harness.runtime.startTurn(
          makeTurnInput(harness.thread, { attemptId, text: "Follow up" }),
        );
        assert.strictEqual(harness.promptCalls.length, 1);

        // Wake execution ends before OpenCode delivers the user's queued prompt.
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        assert.isFalse(yield* Deferred.isDone(terminal));

        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.push(
          0,
          streamEvent("session.inbox.delivered", {
            sessionID: SESSION,
            inboxID: expectedPromptId,
          }),
        );
        yield* harness.push(
          0,
          streamEvent("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_user_followup",
            ordinal: 0,
            text: "Follow up answer",
          }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));

        const ended = yield* Deferred.await(terminal);
        assert.strictEqual(ended.status, "completed");
        assert.isTrue(
          collected.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "Follow up answer",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each(["/goal", "/goal pause", "/goal clear"] as const)(
    "%s cannot release a joined wake while it is still producing output",
    (text) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ version: "2.2.5", command: () => Effect.void });
        const { collected, terminal } = yield* observeTurn(harness.runtime);
        const push = (type: string, data = {}) =>
          harness.push(0, streamEvent(type, { sessionID: SESSION, ...data }));
        yield* push("session.execution.started");
        yield* harness.runtime.startTurn(makeTurnInput(harness.thread, { text }));
        yield* push("session.text.ended", {
          assistantMessageID: "msg_goal_tail",
          ordinal: 0,
          text: "Wake tail",
        });
        yield* push("session.execution.succeeded");
        assert.strictEqual((yield* Deferred.await(terminal)).status, "completed");
        assert.isTrue(
          collected.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "Wake tail",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each(["control", "reconnect"] as const)(
    "distinguishes the previous wake's idle history from a joined command (%s)",
    (mode) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const reply = yield* Deferred.make<void>();
        let history: unknown[] = [];
        const harness = yield* makeHarness({
          command: () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(reply))),
          messages: () => Effect.succeed(history),
        });
        const { collected, terminal, drained } = yield* observeTurn(harness.runtime);
        let stream = 0;
        const push = (type: string, data = {}) =>
          harness.push(stream, streamEvent(type, { sessionID: SESSION, ...data }));
        yield* push("session.execution.started");
        const start = yield* harness.runtime
          .startTurn(makeTurnInput(harness.thread, { text: "/review" }))
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        history = [
          { id: "msg_end_of_wake", time: { created: 2 }, type: "idle", outcome: "succeeded" },
        ];
        if (mode === "control") {
          yield* push("session.execution.succeeded");
          yield* Deferred.succeed(reply, undefined);
          yield* Fiber.join(start);
        } else {
          yield* harness.dropStream(0);
          stream = yield* Queue.take(harness.connected);
        }
        yield* push("session.model.selected", {
          model: { id: "sentinel", providerID: "opencode" },
        });
        yield* Deferred.await(drained);
        assert.strictEqual(yield* Deferred.isDone(terminal), mode === "control");
        if (mode === "reconnect") {
          yield* push("session.execution.started");
          yield* Fiber.join(start);
          yield* push("session.text.ended", {
            assistantMessageID: "msg_review_new",
            ordinal: 0,
            text: "After reconnect",
          });
          yield* push("session.execution.succeeded");
          yield* Deferred.succeed(reply, undefined);
        }
        assert.strictEqual((yield* Deferred.await(terminal)).status, "completed");
        if (mode === "reconnect")
          assert.isTrue(
            collected.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "After reconnect",
            ),
          );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("waits for a slash command's own execution after joining a running wake", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        command: () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(reply))),
      });
      const { collected, terminal } = yield* observeTurn(harness.runtime);
      const push = (type: string, data = {}) =>
        harness.push(0, streamEvent(type, { sessionID: SESSION, ...data }));
      yield* push("session.execution.started");
      const start = yield* harness.runtime
        .startTurn(makeTurnInput(harness.thread, { text: "/review" }))
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* push("session.execution.succeeded");
      yield* push("session.execution.started");
      yield* Fiber.join(start);
      yield* push("session.text.ended", {
        assistantMessageID: "msg_review",
        ordinal: 0,
        text: "Review results",
      });
      yield* push("session.execution.succeeded");
      yield* Deferred.succeed(reply, undefined);
      assert.strictEqual((yield* Deferred.await(terminal)).status, "completed");
      assert.isTrue(
        collected.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Review results",
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each(["before", "after"] as const)(
    "settles an unsent joined prompt if the wake ends %s a failed Stop",
    (when) =>
      Effect.gen(function* () {
        const preparing = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          skillList: () =>
            Deferred.succeed(preparing, undefined).pipe(
              Effect.andThen(Deferred.await(prepared)),
              Effect.as([]),
            ),
          interrupt: () =>
            Deferred.succeed(stopping, undefined).pipe(
              Effect.andThen(Deferred.await(stopped)),
              Effect.andThen(Effect.fail({ _tag: "UnknownError", message: "Lost Stop reply" })),
            ),
        });
        const { terminal } = yield* observeTurn(harness.runtime);
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        const input = makeTurnInput(harness.thread, { text: "Check $demo" });
        const start = yield* harness.runtime.startTurn(input).pipe(Effect.forkChild);
        yield* Deferred.await(preparing);
        const endWake = harness.push(
          0,
          streamEvent("session.execution.succeeded", { sessionID: SESSION }),
        );
        if (when === "before") yield* endWake;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const stop = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.thread,
            providerTurnId: ids.derive.providerTurn({
              driver: OPENCODE_PROVIDER,
              nativeTurnId: `${SESSION}:attempt:${input.attemptId}`,
            }),
          })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(stopping);
        yield* Deferred.succeed(prepared, undefined);
        yield* Fiber.join(start);
        yield* Deferred.succeed(stopped, undefined);
        assert.strictEqual((yield* Fiber.join(stop))._tag, "Failure");
        assert.strictEqual(harness.promptCalls.length, 0);
        if (when === "after") yield* endWake;
        const end = yield* Deferred.await(terminal);
        assert.strictEqual(end.status, "interrupted");
        assert.strictEqual(end.promptDropped, true);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("does not report a cancelled joined prompt as a successful wake", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { terminal } = yield* observeTurn(harness.runtime);
      yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
      yield* harness.runtime.startTurn(makeTurnInput(harness.thread));
      yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
      yield* harness.push(
        0,
        streamEvent("session.inbox.cancelled", {
          sessionID: SESSION,
          inboxID: harness.promptCalls[0]!["id"],
        }),
      );
      const end = yield* Deferred.await(terminal);
      assert.strictEqual(end.status, "interrupted");
      assert.strictEqual(end.promptDropped, true);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "marks a steer execution interrupted when reconnect sees only an earlier execution's idle record",
    () =>
      Effect.gen(function* () {
        const promptId = `msg_che_turn_${SESSION}:attempt:opencode2-repro:steer-crash`;
        const steerMsgId = MessageId.make("message:opencode2-repro:steer");
        const steerId = `msg_che_steer_${SESSION}:${steerMsgId}`;
        const harness = yield* makeHarness({
          active: () => Effect.succeed({}),
          messages: () =>
            // Newest-first: Execution 2 started after idle_1 and died without writing a new idle.
            Effect.succeed([
              {
                id: "msg_assistant_exec2",
                time: { created: 5 },
                type: "assistant",
                agent: "build",
                model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                content: [{ type: "text", text: "Partial steer reply" }],
              },
              { id: steerId, time: { created: 4 }, text: "Also fix B", type: "user" },
              { id: "msg_idle_exec1", time: { created: 3 }, type: "idle", outcome: "succeeded" },
              {
                id: "msg_assistant_exec1",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                content: [{ type: "text", text: "First reply" }],
              },
              { id: promptId, time: { created: 1 }, text: "Fix A", type: "user" },
            ]),
        });

        const { terminal } = yield* observeTurn(harness.runtime);

        const input = makeTurnInput(harness.thread, {
          attemptId: "attempt:opencode2-repro:steer-crash",
          text: "Fix A",
        });
        yield* harness.runtime.startTurn(input);
        const ids = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = ids.derive.providerTurn({
          driver: OPENCODE_PROVIDER,
          nativeTurnId: `${SESSION}:attempt:${input.attemptId}`,
        });
        yield* harness.runtime.steerTurn({
          threadId,
          runId: input.runId,
          providerThread: harness.thread,
          providerTurnId,
          message: { ...input.message, messageId: steerMsgId, text: "Also fix B" },
        });

        // Stream drops and server restarted while Execution 2 was running (session inactive, no idle_2).
        yield* harness.dropStream(0);
        assert.strictEqual(yield* Queue.take(harness.connected), 1);

        const ended = yield* Deferred.await(terminal);
        assert.strictEqual(ended.status, "interrupted");
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );
});

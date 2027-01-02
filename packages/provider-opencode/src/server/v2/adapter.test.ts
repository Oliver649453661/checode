import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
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
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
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
const approvalPolicy = { ...policy, runtimeMode: "approval-required" as const };
const envPolicy = (token?: string) =>
  token === undefined ? policy : { ...policy, environment: { GH_TOKEN: Redacted.make(token) } };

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
    readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly modelSelection?: ModelSelection;
  } = {},
): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  appThread: {
    title: TITLE,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  } as OrchestrationV2AppThread,
  threadId,
  runId: RunId.make(overrides.runId ?? `run:opencode2-repro:${overrides.runOrdinal ?? 1}`),
  runOrdinal: overrides.runOrdinal ?? 1,
  providerTurnOrdinal: overrides.runOrdinal ?? 1,
  attemptId: RunAttemptId.make(
    overrides.attemptId ?? `attempt:opencode2-repro:${overrides.runOrdinal ?? 1}`,
  ),
  rootNodeId: NodeId.make("node:opencode2-repro:1"),
  providerThread: thread,
  message: {
    messageId: MessageId.make(
      overrides.messageId ?? `message:opencode2-repro:${overrides.runOrdinal ?? 1}`,
    ),
    text: overrides.text ?? "hi",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    scheduledTaskId: undefined,
    senderThreadId: undefined,
  },
  modelSelection: overrides.modelSelection ?? bigPickle,
  runtimePolicy: overrides.runtimePolicy ?? policy,
});

interface FakeServerHooks {
  readonly local?: boolean;
  readonly baseEnvironment?: Readonly<Record<string, string>>;
  readonly onEnvironment?: (input: {
    sessionID: string;
    variables: Record<string, string>;
  }) => Effect.Effect<void, string>;
  readonly version?: string;
  readonly interrupt?: (input: {
    readonly sessionID: string;
  }) => Effect.Effect<
    { readonly interrupted: boolean },
    { readonly _tag: string; readonly message: string }
  >;
  readonly active?: () => Effect.Effect<Record<string, unknown>>;
  readonly messages?: () => Effect.Effect<ReadonlyArray<unknown>>;
  readonly onPermissionReply?: (input: unknown) => Effect.Effect<void>;
  readonly onPrompt?: (
    input: Record<string, unknown>,
  ) => Effect.Effect<unknown, { readonly _tag: string; readonly message: string }>;
  readonly skillList?: () => Effect.Effect<ReadonlyArray<{ readonly id: string }>>;
  readonly onMcpAdd?: (input: { readonly server: string }) => Effect.Effect<void>;
  readonly onMcpConnect?: (server: string) => Effect.Effect<void>;
  readonly onMcpRemove?: (input: { readonly server: string }) => Effect.Effect<void>;
  readonly onInboxCancel?: (input: {
    readonly inboxID: string;
  }) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>;
  readonly onUpdate?: (
    input: unknown,
  ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>;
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
    const disabledMcp = new Set<string>();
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
      command: { list: () => Effect.succeed({ location: { directory: WORK }, data: [] }) },
      skill: {
        list: () =>
          (hooks.skillList ? hooks.skillList() : Effect.succeed([])).pipe(
            Effect.map((data) => ({ location: { directory: WORK }, data })),
          ),
      },
      shell: {
        list: () => Effect.succeed({ location: { directory: WORK }, data: [] }),
        remove: () => Effect.void,
        output: () => Effect.succeed({ data: { output: "", cursor: 0, size: 0 } }),
      },
      permission: {
        list: () => Effect.succeed([]),
        reply: (input: unknown) =>
          Effect.sync(() => void permissionReplies.push(input)).pipe(
            Effect.andThen(hooks.onPermissionReply?.(input) ?? Effect.void),
          ),
      },
      message: {
        list: () =>
          (hooks.messages ? hooks.messages() : Effect.succeed([])).pipe(
            Effect.map((data) => ({ data, cursor: {} })),
          ),
      },
      session: {
        environment: hooks.onEnvironment,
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
        update: (input: unknown) => (hooks.onUpdate ? hooks.onUpdate(input) : Effect.void),
        switchAgent: () => Effect.void,
        switchModel: () => Effect.void,
        move: () => Effect.void,
        interrupt: hooks.interrupt ?? (() => Effect.succeed({ interrupted: true })),
        instructions: { entry: { put: () => Effect.void } },
        inbox: {
          cancel: (input: { readonly inboxID: string }) =>
            hooks.onInboxCancel ? hooks.onInboxCancel(input) : Effect.void,
        },
        form: {
          list: () => Effect.succeed([]),
          reply: () => Effect.void,
          cancel: () => Effect.void,
        },
        prompt: (input: Record<string, unknown>) =>
          Effect.sync(() => void promptCalls.push(input)).pipe(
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
      mcp: {
        add: (input: { readonly server: string; readonly config: { disabled?: boolean } }) =>
          Effect.suspend(() => {
            if (input.config.disabled) disabledMcp.add(input.server);
            return hooks.onMcpAdd ? hooks.onMcpAdd(input) : Effect.void;
          }),
        list: () =>
          Effect.sync(() => ({
            data: [...disabledMcp].map((name) => ({ name, status: { status: "disabled" } })),
          })),
        connect: ({ server }: { server: string }) =>
          Effect.suspend(() => {
            disabledMcp.delete(server);
            return hooks.onMcpConnect?.(server) ?? Effect.void;
          }),
        remove: (input: { readonly server: string }) =>
          hooks.onMcpRemove ? hooks.onMcpRemove(input) : Effect.void,
      },
      rpc: { call: () => Effect.succeed({ output: null }) },
    };

    const server = OpenCode2Server.OpenCode2Server.of({
      withConnection: (use) =>
        Effect.suspend(() =>
          use({
            url: "http://127.0.0.1:4096",
            version: hooks.version ?? "2.2.4",
            external: !hooks.local,
            ...(hooks.baseEnvironment !== undefined ? { environment: hooks.baseEnvironment } : {}),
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
  yield* runtime.events.pipe(
    Stream.runForEach((event) => {
      collected.push(event);
      return event.type === "turn.terminal" ? Deferred.succeed(terminal, event) : Effect.void;
    }),
    Effect.forkScoped,
  );
  return { collected, terminal };
});

const runExec = (
  harness: {
    readonly push: (
      index: number,
      event: OpenCode2Client.OpenCode2StreamEvent,
    ) => Effect.Effect<void>;
  },
  index = 0,
  sessionID = SESSION,
) =>
  Effect.gen(function* () {
    yield* harness.push(index, streamEvent("session.execution.started", { sessionID }));
    yield* harness.push(index, streamEvent("session.execution.succeeded", { sessionID }));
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
  it.effect.each(["still stopping", "invalid model", "missing wake"] as const)(
    "never installs checkout credentials for a turn that cannot start (%s)",
    (reason) =>
      Effect.gen(function* () {
        const writes: Array<Record<string, string>> = [];
        const harness = yield* makeHarness({
          local: true,
          onEnvironment: ({ variables }) => Effect.sync(() => void writes.push(variables)),
          active: () => Effect.succeed({ [SESSION]: { type: "running" } }),
          onPrompt: () => Effect.fail({ _tag: "UnknownError", message: "reply lost" }),
        });
        if (reason === "still stopping")
          yield* harness.runtime.startTurn(makeTurnInput(harness.thread)).pipe(Effect.flip);
        const input = makeTurnInput(harness.thread, {
          attemptId: "attempt:rejected",
          runOrdinal: 2,
        });
        yield* harness.runtime.startTurn({
          ...input,
          modelSelection:
            reason === "invalid model" ? { ...bigPickle, model: "invalid" } : bigPickle,
          message:
            reason === "missing wake"
              ? { ...input.message, createdBy: "agent", creationSource: "provider" }
              : input.message,
          runtimePolicy: envPolicy("new-checkout"),
        });
        const terminal = yield* harness.runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal" && event.runOrdinal === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(terminal, { status: reason === "missing wake" ? "completed" : "failed" });
        assert.equal(harness.promptCalls.length, reason === "still stopping" ? 1 : 0);
        assert.deepEqual(writes, [{}]);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each(["preparing", "writing"] as const)(
    "leaves no new checkout token when Stop wins while %s",
    (phase) =>
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const pause = Deferred.succeed(paused, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const writes: Array<Record<string, string>> = [];
        const harness = yield* makeHarness({
          local: true,
          onEnvironment: ({ variables }) =>
            Effect.gen(function* () {
              writes.push(variables);
              if (phase === "writing" && variables.GH_TOKEN) yield* pause;
            }),
          skillList: () =>
            (phase === "preparing" ? pause : Effect.void).pipe(Effect.as([{ id: "demo" }])),
          interrupt: () => Effect.succeed({ interrupted: false }),
        });
        const input = makeTurnInput(harness.thread, {
          text: "Check $demo",
          runtimePolicy: envPolicy("new-checkout"),
        });
        const start = yield* harness.runtime.startTurn(input).pipe(Effect.forkChild);
        yield* Deferred.await(paused);
        const ids = yield* IdAllocator.IdAllocatorV2;
        yield* harness.runtime.interruptTurn({
          providerThread: harness.thread,
          providerTurnId: ids.derive.providerTurn({
            driver: OPENCODE_PROVIDER,
            nativeTurnId: `${SESSION}:attempt:${input.attemptId}`,
          }),
        });
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(start);
        assert.deepEqual(harness.promptCalls, []);
        assert.deepEqual(
          writes,
          phase === "preparing" ? [{}] : [{}, { GH_TOKEN: "new-checkout" }, {}],
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each([false, true])(
    "clears only the rejected prompt's checkout token (newer turn started: %s)",
    (newer) =>
      Effect.gen(function* () {
        const submitted = yield* Deferred.make<void>();
        const reject = yield* Deferred.make<void>();
        const writes: Array<Record<string, string>> = [];
        const harness = yield* makeHarness({
          local: true,
          onEnvironment: ({ variables }) => Effect.sync(() => void writes.push(variables)),
          onPrompt: ({ text }) =>
            text === "first"
              ? Deferred.succeed(submitted, undefined).pipe(
                  Effect.andThen(Deferred.await(reject)),
                  Effect.andThen(
                    Effect.fail({ _tag: "InvalidRequestError", message: "bad prompt" }),
                  ),
                )
              : Effect.void,
        });
        const start = (name: string) =>
          harness.runtime.startTurn(
            makeTurnInput(harness.thread, {
              text: name,
              attemptId: `attempt:${name}`,
              runtimePolicy: envPolicy(name),
            }),
          );
        const first = yield* start("first").pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(submitted);
        if (newer) {
          yield* harness.push(
            0,
            streamEvent("session.execution.succeeded", { sessionID: SESSION }),
          );
          yield* start("second");
        }
        yield* Deferred.succeed(reject, undefined);
        yield* Fiber.join(first);
        assert.deepEqual(writes, [{}, { GH_TOKEN: "first" }, newer ? { GH_TOKEN: "second" } : {}]);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "rejects mismatched or empty checkout accounts while a wake is busy and syncs busy on reconnect",
    () =>
      Effect.gen(function* () {
        const writes: Array<Record<string, string>> = [];
        const prompts: unknown[] = [];
        let activeSessions: Record<string, unknown> = {};
        const harness = yield* makeHarness({
          local: true,
          active: () => Effect.succeed(activeSessions),
          onEnvironment: ({ variables }) => Effect.sync(() => void writes.push(variables)),
          onPrompt: ({ text }) => Effect.sync(() => void prompts.push(text)),
        });
        const start = (text: string, token?: string) =>
          harness.runtime.startTurn(
            makeTurnInput(harness.thread, {
              text,
              attemptId: `attempt:${text}`,
              runtimePolicy: envPolicy(token),
            }),
          );

        yield* start("turn-a", "account-a");
        yield* runExec(harness);
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        assert.strictEqual(
          (yield* start("turn-b-switched", "account-b").pipe(Effect.result))._tag,
          "Failure",
        );
        assert.strictEqual((yield* start("turn-b-empty").pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(prompts, ["turn-a"]);

        yield* start("turn-b-same", "account-a");
        yield* harness.push(
          0,
          streamEvent("session.inbox.delivered", {
            sessionID: SESSION,
            inboxID: `msg_che_turn_${SESSION}:attempt:turn-b-same:0`,
          }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));

        activeSessions = { [SESSION]: { type: "running" } };
        yield* harness.dropStream(0);
        assert.strictEqual(yield* Queue.take(harness.connected), 1);
        assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
        assert.strictEqual(
          (yield* start("after-reconnect", "account-b").pipe(Effect.result))._tag,
          "Failure",
        );

        activeSessions = {};
        yield* harness.push(1, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        yield* start("turn-c", "account-b");
        assert.deepEqual(prompts, ["turn-a", "turn-b-same", "turn-c"]);
        assert.deepEqual(writes, [{}, { GH_TOKEN: "account-a" }, { GH_TOKEN: "account-b" }]);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("clears leaked credentials after a mismatched wake ends", () =>
    Effect.gen(function* () {
      const writeEntered = yield* Deferred.make<void>();
      const writeResume = yield* Deferred.make<void>();
      const writes: Array<Record<string, string>> = [];
      const harness = yield* makeHarness({
        local: true,
        onEnvironment: ({ variables }) =>
          Effect.suspend(() => {
            writes.push(variables);
            return variables["GH_TOKEN"] === "account-b"
              ? Deferred.succeed(writeEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(writeResume)),
                )
              : Effect.void;
          }),
      });
      yield* harness.runtime.startTurn(
        makeTurnInput(harness.thread, {
          text: "turn-a",
          attemptId: "attempt:a",
          runtimePolicy: envPolicy("account-a"),
        }),
      );
      yield* runExec(harness);
      const turnB = yield* harness.runtime
        .startTurn(
          makeTurnInput(harness.thread, {
            text: "turn-b",
            attemptId: "attempt:b",
            runOrdinal: 2,
            runtimePolicy: envPolicy("account-b"),
          }),
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(writeEntered);
      yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
      yield* Deferred.succeed(writeResume, undefined);
      assert.strictEqual((yield* Fiber.join(turnB))._tag, "Failure");
      yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
      const cont = makeTurnInput(harness.thread, {
        text: "",
        attemptId: "attempt:wake",
        runOrdinal: 3,
        runtimePolicy: envPolicy("account-a"),
      });
      yield* harness.runtime.startTurn({
        ...cont,
        message: { ...cont.message, createdBy: "agent", creationSource: "provider" },
      });
      assert.deepEqual(writes, [{}, { GH_TOKEN: "account-a" }, { GH_TOKEN: "account-b" }, {}]);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each([true, false])(
    "binds checkout credentials only to an owned native session (local: %s)",
    (local) =>
      Effect.gen(function* () {
        const applied: unknown[] = [];
        const empty = { sessionID: SESSION, variables: {} };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              local,
              onEnvironment: (input) => Effect.sync(() => void applied.push(input)),
            });
            yield* harness.runtime.startTurn(
              makeTurnInput(harness.thread, { runtimePolicy: envPolicy("work-test-token") }),
            );
            assert.deepEqual(
              applied,
              local
                ? [empty, { sessionID: SESSION, variables: { GH_TOKEN: "work-test-token" } }]
                : [],
            );
          }),
        );
        assert.deepEqual(
          applied,
          local
            ? [empty, { sessionID: SESSION, variables: { GH_TOKEN: "work-test-token" } }, empty]
            : [],
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect.each([false, true])(
    "clears a reconstructed session and a lost token write (cleanup fails: %s)",
    (cleanupFails) =>
      Effect.gen(function* () {
        let stored: Record<string, string> = { GH_TOKEN: "previous-adapter" };
        let failedWrite = false;
        const harness = yield* makeHarness({
          local: true,
          onEnvironment: ({ variables }) =>
            Effect.suspend(() => {
              if (failedWrite && cleanupFails) {
                failedWrite = false;
                return Effect.fail("cleanup failed");
              }
              stored = variables;
              failedWrite = Boolean(variables.GH_TOKEN);
              return failedWrite ? Effect.fail("reply lost") : Effect.void;
            }),
        });
        assert.deepEqual(stored, {});
        const lost = yield* harness.runtime
          .startTurn(makeTurnInput(harness.thread, { runtimePolicy: envPolicy("revoked") }))
          .pipe(Effect.result);
        assert.equal(lost._tag, "Failure");
        assert.deepEqual(stored, cleanupFails ? { GH_TOKEN: "revoked" } : {});
        yield* harness.runtime.startTurn(makeTurnInput(harness.thread));
        assert.deepEqual(stored, {});
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "rejects rule widening during an active wake or turn and preserves approval policy",
    () =>
      Effect.gen(function* () {
        const updates: Array<unknown> = [];
        const harness = yield* makeHarness({
          local: true,
          onEnvironment: () => Effect.void,
          onUpdate: (input) => Effect.sync(() => void updates.push(input)),
        });
        yield* harness.runtime.resumeThread({
          providerThread: harness.thread,
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: approvalPolicy,
        });
        updates.length = 0;
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.runtime.resumeThread({
          providerThread: harness.thread,
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy,
        });
        assert.deepEqual(updates, []);
        assert.strictEqual(
          (yield* harness.runtime
            .startTurn(makeTurnInput(harness.thread, { attemptId: "attempt:widen-busy" }))
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.deepEqual(updates, []);
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        assert.strictEqual(
          (yield* harness.runtime
            .startTurn(
              makeTurnInput(harness.thread, { attemptId: "attempt:widen-idle", runOrdinal: 2 }),
            )
            .pipe(Effect.result))._tag,
          "Success",
        );
        assert.isAtLeast(updates.length, 1);
        yield* runExec(harness);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("does not widen permissions when cancelling a stranded prompt fails", () =>
    Effect.gen(function* () {
      const skillEntered = yield* Deferred.make<void>();
      const skillResume = yield* Deferred.make<void>();
      const promptEntered = yield* Deferred.make<void>();
      let gateSkills = false;
      let promptMode: "normal" | "reject" | "hold" = "normal";
      let failCancel = false;
      const updates: Array<unknown> = [];
      const harness = yield* makeHarness({
        local: true,
        onEnvironment: () => Effect.void,
        onUpdate: (input) => Effect.sync(() => void updates.push(input)),
        onInboxCancel: () =>
          failCancel
            ? Effect.fail({ _tag: "NetworkError", message: "cancel failed" })
            : Effect.void,
        onPrompt: (input) =>
          Effect.suspend(() => {
            if (promptMode === "reject") {
              promptMode = "normal";
              return Effect.fail({ _tag: "InvalidRequestError", message: "bad input" });
            }
            if (promptMode === "hold") {
              promptMode = "normal";
              return Deferred.succeed(promptEntered, undefined).pipe(Effect.andThen(Effect.never));
            }
            return Effect.succeed({
              id: input["id"],
              sessionID: SESSION,
              time: { created: 1 },
              type: "user",
              payload: {},
              delivery: "steer",
            });
          }),
        skillList: () =>
          (gateSkills
            ? Deferred.succeed(skillEntered, undefined).pipe(
                Effect.andThen(Deferred.await(skillResume)),
              )
            : Effect.void
          ).pipe(Effect.as([{ id: "demo" }])),
      });
      yield* harness.runtime.startTurn(
        makeTurnInput(harness.thread, {
          text: "turn-a",
          attemptId: "attempt:a",
          runtimePolicy: approvalPolicy,
        }),
      );
      yield* runExec(harness);
      gateSkills = true;
      promptMode = "reject";
      const turnB = yield* harness.runtime
        .startTurn(
          makeTurnInput(harness.thread, {
            text: "run $demo",
            attemptId: "attempt:b",
            runOrdinal: 2,
            runtimePolicy: approvalPolicy,
          }),
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(skillEntered);
      yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
      yield* Deferred.succeed(skillResume, undefined);
      assert.strictEqual((yield* Fiber.join(turnB))._tag, "Failure");
      gateSkills = false;
      promptMode = "hold";
      const turnC = yield* harness.runtime
        .startTurn(
          makeTurnInput(harness.thread, {
            text: "turn-c",
            attemptId: "attempt:c",
            runOrdinal: 3,
            runtimePolicy: approvalPolicy,
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(promptEntered);
      yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
      yield* Fiber.interrupt(turnC);

      failCancel = true;
      updates.length = 0;
      yield* harness.runtime.resumeThread({
        providerThread: harness.thread,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy,
      });
      assert.deepEqual(updates, []);
      assert.strictEqual(
        (yield* harness.runtime
          .startTurn(
            makeTurnInput(harness.thread, {
              text: "turn-d",
              attemptId: "attempt:d",
              runOrdinal: 4,
            }),
          )
          .pipe(Effect.result))._tag,
        "Failure",
      );
      assert.deepEqual(updates, []);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("does not persist uncommitted acceptForSession grants when writeRules fails", () =>
    Effect.gen(function* () {
      let failNext = false;
      const recorded: Array<ReadonlyArray<{ readonly resource?: string }>> = [];
      const harness = yield* makeHarness({
        local: true,
        onEnvironment: () => Effect.void,
        onUpdate: (input) =>
          Effect.suspend(() => {
            if (failNext) {
              failNext = false;
              return Effect.fail({ _tag: "TransportError", message: "update failed" });
            }
            const perms = (
              input as { readonly permissions?: ReadonlyArray<{ readonly resource?: string }> }
            ).permissions;
            if (perms !== undefined) recorded.push(perms);
            return Effect.void;
          }),
      });
      type RequestId = Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "runtime_request.updated" }
      >["runtimeRequest"]["id"];
      const shown = new Map<string, Deferred.Deferred<RequestId>>([
        ["perm_fail", yield* Deferred.make<RequestId>()],
        ["perm_ok", yield* Deferred.make<RequestId>()],
      ]);
      const collector = yield* Stream.runForEach(harness.runtime.events, (event) => {
        if (event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending") {
          const gate = shown.get(event.runtimeRequest.nativeRequestRef?.nativeId ?? "");
          return gate ? Deferred.succeed(gate, event.runtimeRequest.id) : Effect.void;
        }
        return Effect.void;
      }).pipe(Effect.forkChild);
      yield* harness.runtime.startTurn(
        makeTurnInput(harness.thread, { runtimePolicy: approvalPolicy }),
      );
      yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
      yield* harness.push(
        0,
        streamEvent("permission.asked", {
          id: "perm_fail",
          sessionID: SESSION,
          action: "bash",
          resources: ["cmd-a"],
          save: ["cmd-a *"],
        }),
      );
      yield* harness.push(
        0,
        streamEvent("permission.asked", {
          id: "perm_ok",
          sessionID: SESSION,
          action: "bash",
          resources: ["cmd-b"],
          save: ["cmd-b *"],
        }),
      );
      recorded.length = 0;
      failNext = true;
      yield* harness.runtime
        .respondToRuntimeRequest({
          requestId: yield* Deferred.await(shown.get("perm_fail")!),
          decision: "acceptForSession",
        })
        .pipe(Effect.result);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: yield* Deferred.await(shown.get("perm_ok")!),
        decision: "acceptForSession",
      });
      assert.strictEqual(recorded.length, 1);
      assert.isTrue(recorded[0]!.some((rule) => rule.resource === "cmd-b *"));
      assert.isFalse(recorded[0]!.some((rule) => rule.resource === "cmd-a *"));
      yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect("natively rejects a shown wake permission when the joining prompt fails", () =>
    Effect.gen(function* () {
      const replySent = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        local: true,
        onEnvironment: () => Effect.void,
        onPermissionReply: () => Deferred.succeed(replySent, undefined),
        onPrompt: () => Effect.fail({ _tag: "InvalidRequestError", message: "bad join prompt" }),
      });
      yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
      yield* harness.push(
        0,
        streamEvent("permission.asked", {
          id: "perm_join_fail",
          sessionID: SESSION,
          action: "bash",
          resources: ["echo hi"],
          save: [],
        }),
      );
      assert.strictEqual(
        (yield* harness.runtime.startTurn(makeTurnInput(harness.thread)).pipe(Effect.result))._tag,
        "Failure",
      );
      yield* Deferred.await(replySent);
      assert.deepEqual(harness.permissionReplies, [
        { sessionID: SESSION, requestID: "perm_join_fail", decision: "reject" },
      ]);
      yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "keeps unloadThread MCP removal serialized before a resumed turn registers user MCP servers",
    () =>
      Effect.gen(function* () {
        const removeEntered = yield* Deferred.make<void>();
        const removeResume = yield* Deferred.make<void>();
        const ops: Array<string> = [];
        let gateFirstRemove = true;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-repro"),
          threadId,
          providerSessionId: "mcp:opencode2-repro",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer test-token",
          browserToolsAvailable: false,
          tools: {
            servers: [
              {
                name: "srv-1",
                transport: { type: "http", url: "https://srv-1.example/mcp", headers: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "srv-1",
          },
        });
        const harness = yield* makeHarness({
          local: true,
          version: "2.2.6",
          onEnvironment: () => Effect.void,
          onMcpAdd: ({ server }) => Effect.sync(() => void ops.push(`add:${server}`)),
          onMcpConnect: (server) => Effect.sync(() => void ops.push(`connect:${server}`)),
          onMcpRemove: ({ server }) =>
            Effect.suspend(() => {
              ops.push(`remove:${server}`);
              if (gateFirstRemove) {
                gateFirstRemove = false;
                return Deferred.succeed(removeEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(removeResume)),
                );
              }
              return Effect.void;
            }),
        });
        yield* harness.runtime.startTurn(makeTurnInput(harness.thread));
        yield* runExec(harness);
        ops.length = 0;
        const unloading = yield* harness.runtime.unloadThread!({
          providerThread: harness.thread,
        }).pipe(Effect.forkChild);
        yield* Deferred.await(removeEntered);
        const resumedTurn = yield* Effect.gen(function* () {
          const resumed = yield* harness.runtime.resumeThread({
            providerThread: harness.thread,
            threadId,
            modelSelection: bigPickle,
            runtimePolicy: policy,
          });
          yield* harness.runtime.startTurn(
            makeTurnInput(resumed, { text: "turn-b", attemptId: "attempt:b", runOrdinal: 2 }),
          );
        }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(removeResume, undefined);
        yield* Fiber.join(unloading);
        yield* Fiber.join(resumedTurn);
        assert.isTrue(
          ops.findLastIndex((e) => e.startsWith("remove:")) <
            ops.findIndex((e) => e.startsWith("add:")),
        );
        assert.isTrue(ops.some((op) => op.startsWith("connect:") && op.endsWith("-srv-1")));
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "holds a user turn open when a joined wake ends before prompt delivery and settles on cancel",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { collected, terminal } = yield* observeTurn(harness.runtime);
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        const attemptId = "attempt:opencode2-repro:queued-after-wake";
        const promptId = `msg_che_turn_${SESSION}:${attemptId}:0`;
        yield* harness.runtime.startTurn(
          makeTurnInput(harness.thread, { attemptId, text: "Follow up" }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        assert.isFalse(yield* Deferred.isDone(terminal));
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.push(
          0,
          streamEvent("session.inbox.delivered", { sessionID: SESSION, inboxID: promptId }),
        );
        yield* harness.push(
          0,
          streamEvent("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_user",
            ordinal: 0,
            text: "Follow up answer",
          }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        assert.strictEqual((yield* Deferred.await(terminal)).status, "completed");
        assert.isTrue(
          collected.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Follow up answer",
          ),
        );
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
    "marks a steer execution interrupted when reconnect sees only an earlier idle record",
    () =>
      Effect.gen(function* () {
        const promptId = `msg_che_turn_${SESSION}:attempt:opencode2-repro:steer-crash`;
        const steerMsgId = MessageId.make("message:opencode2-repro:steer");
        const harness = yield* makeHarness({
          active: () => Effect.succeed({}),
          messages: () =>
            Effect.succeed([
              {
                id: "msg_a2",
                time: { created: 5 },
                type: "assistant",
                agent: "build",
                model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                content: [{ type: "text", text: "Partial" }],
              },
              {
                id: `msg_che_steer_${SESSION}:${steerMsgId}`,
                time: { created: 4 },
                text: "Also fix B",
                type: "user",
              },
              { id: "msg_idle_1", time: { created: 3 }, type: "idle", outcome: "succeeded" },
              {
                id: "msg_a1",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                content: [{ type: "text", text: "First" }],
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
        yield* harness.runtime.steerTurn({
          threadId,
          runId: input.runId,
          providerThread: harness.thread,
          providerTurnId: ids.derive.providerTurn({
            driver: OPENCODE_PROVIDER,
            nativeTurnId: `${SESSION}:attempt:${input.attemptId}`,
          }),
          message: { ...input.message, messageId: steerMsgId, text: "Also fix B" },
        });
        yield* harness.dropStream(0);
        assert.strictEqual(yield* Queue.take(harness.connected), 1);
        assert.strictEqual((yield* Deferred.await(terminal)).status, "interrupted");
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "coalesces a 1,000-chunk text delta stream and suppresses redundant running node updates",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { collected, terminal } = yield* observeTurn(harness.runtime);
        yield* harness.runtime.startTurn(
          makeTurnInput(harness.thread, { attemptId: "attempt:burst" }),
        );
        yield* harness.push(0, streamEvent("session.execution.started", { sessionID: SESSION }));
        yield* harness.push(
          0,
          streamEvent("session.text.started", {
            sessionID: SESSION,
            assistantMessageID: "msg_burst",
            ordinal: 0,
          }),
        );
        for (let i = 0; i < 1_000; i += 1) {
          yield* harness.push(
            0,
            streamEvent("session.text.delta", {
              sessionID: SESSION,
              assistantMessageID: "msg_burst",
              ordinal: 0,
              delta: "a",
            }),
          );
        }
        yield* harness.push(
          0,
          streamEvent("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_burst",
            ordinal: 0,
            text: "a".repeat(1_000),
          }),
        );
        yield* harness.push(0, streamEvent("session.execution.succeeded", { sessionID: SESSION }));
        yield* Deferred.await(terminal);
        assert.strictEqual(
          collected.filter((e) => e.type === "node.updated" && e.node.kind === "assistant_message")
            .length,
          2,
        );
        const msgs = collected.filter(
          (e) => e.type === "message.updated" && e.message.role === "assistant",
        );
        assert.isAtMost(msgs.length, 5);
        const last = msgs.at(-1);
        assert.isTrue(
          last?.type === "message.updated" &&
            last.message.text.length === 1_000 &&
            last.message.streaming === false,
        );
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
  );

  it.effect(
    "preserves the managed server base environment across register, override, and clear on win32",
    () =>
      Effect.gen(function* () {
        const writes: Array<Record<string, string>> = [];
        const baseEnvironment = {
          SystemDrive: "C:",
          SystemRoot: "C:\\Windows",
          ProgramData: "C:\\ProgramData",
          PATH: "C:\\Windows\\System32;E:\\Checode\\providers\\shims",
          gh_token: "stale-lowercase",
        };
        const harness = yield* makeHarness({
          local: true,
          baseEnvironment,
          onEnvironment: ({ variables }) => Effect.sync(() => void writes.push(variables)),
        });
        assert.deepEqual(writes, [baseEnvironment]);
        yield* harness.runtime.startTurn(
          makeTurnInput(harness.thread, {
            text: "turn-1",
            attemptId: "attempt:win-1",
            runtimePolicy: envPolicy("checkout-token"),
          }),
        );
        assert.deepEqual(writes[1], {
          SystemDrive: "C:",
          SystemRoot: "C:\\Windows",
          ProgramData: "C:\\ProgramData",
          PATH: "C:\\Windows\\System32;E:\\Checode\\providers\\shims",
          GH_TOKEN: "checkout-token",
        });
        yield* runExec(harness);
        yield* harness.runtime.unloadThread!({ providerThread: harness.thread });
        assert.deepEqual(writes.at(-1), baseEnvironment);
      }).pipe(
        Effect.scoped,
        Effect.provide(baseLayer),
        Effect.provideService(HostProcess.Platform, "win32"),
      ),
  );
});

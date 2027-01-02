import {
  EnvironmentId,
  MessageId,
  MUSE_DEFAULT_MODEL,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import type { ProviderUsageLimitsReport } from "@cheche/provider-core/server/snapshot";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import { AgentScope } from "@cheche/shared/AgentScope";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MspError } from "@muse-code/sdk";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { MuseSettings } from "../settings.ts";
import { makeMuseAdapterV2, type MuseAdapterV2Options } from "./adapter.ts";
import type { MuseItem, MuseSubscriptionUsage } from "./protocol.ts";
import type { MuseSdkHost, MuseSdkHostOptions } from "./sdk.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);
const MUSE = ProviderDriverKind.make("muse");
const INSTANCE = ProviderInstanceId.make("muse_work");
const THREAD = ThreadId.make("thread-muse-test");
const MODEL = "muse-spark-1.3-contributor";
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});
const selection = (instanceId = INSTANCE) => ({
  instanceId,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
});
const usage: MuseSubscriptionUsage = {
  window: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 5, resetsAtMs: 1791763200000 },
  tier: "tier-1",
  observedAtMs: 1791447762610,
};
const QUOTA_MSG =
  "API error 429: Subscription quota exhausted. Your usage window resets soon. (rate_limit_error)";
const approval = (turnId: string, approvalId = "approval-1", sourceIndex = 0) => ({
  approvalId,
  turnId,
  currentRequirementId: { approvalId, sourceIndex },
  availableChoices: [
    { choiceId: "once", label: "Allow once", decision: "approved", scope: "once" },
    { choiceId: "deny", label: "Deny", decision: "denied", scope: "once" },
  ],
  subject: { kind: "shell", command: "touch result.txt" },
});
const deferPromise = <A>() => {
  let resolve!: (v: A) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<A>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
};

interface NativeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

const makeFakeMuse = Effect.fnUntraced(function* (prefix = "native") {
  const requests = yield* Queue.unbounded<NativeCall>();
  const calls: NativeCall[] = [];
  const closed = deferPromise<void>();
  const exited = deferPromise<Awaited<MuseSdkHost["exited"]>>();
  const closing = deferPromise<void>();
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let seq = 0,
    sessionId = "",
    closeCount = 0;
  let closeGate: Promise<void> | undefined;
  let onProcessExit: MuseSdkHostOptions["onProcessExit"];
  let history: MuseItem[] = [];
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();
  const respond = async (call: NativeCall): Promise<Record<string, unknown>> => {
    calls.push(call);
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method))
      sessionId = String(call.params.sessionId);
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    if (call.method === "turn/start") return { turnId: call.commandId };
    if (call.method === "turn/steer") return { turnId: call.params.expectedTurnId };
    if (call.method === "session/compact") return { status: "accepted" };
    if (["session/start", "session/resume", "session/read"].includes(call.method))
      return {
        session: { sessionId, modelId: MODEL, activeTurnId: null },
        history: { items: history },
      };
    return {};
  };
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${prefix}-${++seq}`,
      command: (method, params, options) =>
        respond({
          method,
          params,
          ...(options?.commandId ? { commandId: options.commandId } : {}),
        }),
      request: (method, params = {}) => respond({ method, params }),
      onNotification: (h) => {
        notify = h;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: [] },
    exited: exited.promise,
    close: async () => {
      closeCount += 1;
      closing.resolve();
      await closeGate;
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return {
    host,
    calls,
    closeCount: () => closeCount,
    closing: closing.promise,
    observeProcessExit: (cb: MuseSdkHostOptions["onProcessExit"]) => {
      onProcessExit = cb;
    },
    exitProcess: () => Effect.sync(() => onProcessExit?.({ code: 1, signal: null })),
    holdClose: (g: Promise<void>) => {
      closeGate = g;
    },
    disconnect: () =>
      Effect.sync(() => {
        closed.resolve();
        exited.resolve({ code: 1, signal: null });
      }),
    setHistory: (items: MuseItem[]) => {
      history = items;
    },
    queueResponse: (
      m: string,
      r: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(m, [...(responses.get(m) ?? []), r]);
    },
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => notify({ jsonrpc: "2.0", method, params: { sessionId, ...params } })),
    emitHostWide: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => notify({ jsonrpc: "2.0", method, params })),
    takeCall: Effect.fnUntraced(function* (method: string) {
      while (true) {
        const c = yield* Queue.take(requests);
        if (c.method === method) return c;
      }
    }),
  };
});

const makeHarness = Effect.fnUntraced(function* (
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  opts: {
    readonly initialNativeThreadId?: string;
    readonly replacement?: Effect.Success<ReturnType<typeof makeFakeMuse>>;
    readonly policy?: typeof runtimePolicy;
  } & Pick<
    MuseAdapterV2Options,
    "createHost" | "modelCatalog" | "continuationRequests" | "onUsageLimits"
  > = {},
) {
  let count = 0;
  const policy = opts.policy ?? runtimePolicy;
  const adapter = yield* makeMuseAdapterV2({
    instanceId: INSTANCE,
    settings: museSettings,
    environment: { PATH: "/fake/bin" },
    createHost: async (o) => {
      const s = count++ === 0 ? fake : (opts.replacement ?? fake);
      s.observeProcessExit(o.onProcessExit);
      return s.host;
    },
    ...(opts.createHost ? { createHost: opts.createHost } : {}),
    ...(opts.modelCatalog ? { modelCatalog: opts.modelCatalog } : {}),
    ...(opts.continuationRequests ? { continuationRequests: opts.continuationRequests } : {}),
    ...(opts.onUsageLimits ? { onUsageLimits: opts.onUsageLimits } : {}),
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD,
    providerSessionId: ProviderSessionId.make(`session-${INSTANCE}`),
    modelSelection: selection(),
    runtimePolicy: policy,
    ...(opts.initialNativeThreadId ? { initialNativeThreadId: opts.initialNativeThreadId } : {}),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const allEvents: ProviderAdapter.ProviderAdapterV2Event[] = [];
  const eventsEnded = yield* Deferred.make<Exit.Exit<void, Stream.Error<typeof runtime.events>>>();
  yield* runtime.events.pipe(
    Stream.runForEach((e) =>
      Effect.sync(() => void allEvents.push(e)).pipe(Effect.andThen(Queue.offer(emitted, e))),
    ),
    Effect.exit,
    Effect.flatMap((x) => Deferred.succeed(eventsEnded, x)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD,
    modelSelection: selection(),
    runtimePolicy: policy,
  });
  const takeEvent = Effect.fnUntraced(function* <
    T extends ProviderAdapter.ProviderAdapterV2Event["type"],
  >(
    type: T,
    pred: (e: Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>) => boolean = () => true,
  ) {
    while (true) {
      const e = yield* Queue.take(emitted);
      if (
        e.type === type &&
        pred(e as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>)
      )
        return e as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>;
    }
  });
  return { adapter, runtime, providerThread, takeEvent, allEvents, policy, eventsEnded };
});

const turnInput = Effect.fnUntraced(function* (
  pt: OrchestrationV2ProviderThread,
  ordinal = 1,
  policy = runtimePolicy,
) {
  const now = yield* DateTime.now;
  const sel = selection(pt.providerInstanceId);
  return {
    appThread: {
      id: THREAD,
      projectId: ProjectId.make("p"),
      title: "Muse",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: pt.providerInstanceId,
      modelSelection: sel,
      runtimeMode: policy.runtimeMode,
      interactionMode: policy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: pt.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: THREAD,
    runId: RunId.make(`run-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-${ordinal}`),
    rootNodeId: NodeId.make(`root-${ordinal}`),
    providerThread: pt,
    message: {
      messageId: MessageId.make(`m-${ordinal}`),
      text: "Hello",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: sel,
    runtimePolicy: policy,
  } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
});

const startTurn = Effect.fnUntraced(function* (
  h: Effect.Success<ReturnType<typeof makeHarness>>,
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  ordinal = 1,
) {
  yield* h.runtime.startTurn(yield* turnInput(h.providerThread, ordinal, h.policy));
  const call = yield* fake.takeCall("turn/start");
  const ev = yield* h.takeEvent(
    "provider_turn.updated",
    (e) => e.providerTurn.status === "running",
  );
  return { nativeId: call.commandId!, providerTurn: ev.providerTurn };
});

describe("MuseAdapterV2", () => {
  it.effect(
    "injects MCP credential, maps permission profiles, and uses Windows verbatim workspace roots",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        for (const nativeId of [undefined, "saved"]) {
          yield* sessions.set({
            environmentId: EnvironmentId.make("env"),
            threadId: THREAD,
            providerSessionId: "s",
            providerInstanceId: INSTANCE,
            endpoint: "http://127.0.0.1:43210/mcp",
            authorizationHeader: "Bearer tok",
            browserToolsAvailable: true,
          });
          const fake = yield* makeFakeMuse();
          fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
          const h = yield* makeHarness(fake, nativeId ? { initialNativeThreadId: nativeId } : {});
          const call = yield* fake.takeCall(nativeId ? "session/resume" : "session/start");
          assert.deepStrictEqual(call.params.config, {
            mcpServers: {
              "che-code": {
                transport: "streamableHttp",
                mode: "optional",
                url: "http://127.0.0.1:43210/mcp",
                headers: { Authorization: "Bearer tok" },
              },
            },
          });
          yield* sessions.clear(THREAD);
          yield* h.runtime.startTurn({
            ...(yield* turnInput(h.providerThread)),
            agentFeedback: "auto",
          });
          assert.match(
            JSON.stringify((yield* fake.takeCall("turn/start")).params.input),
            /che_feedback/,
          );
        }
        for (const [runtimeMode, profile, approvalMode] of [
          ["approval-required", ":ask-me", "promptUnmatched"],
          ["auto", ":auto-review", "promptUnmatched"],
          ["full-access", ":unrestricted", "allowAll"],
        ] as const) {
          const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...runtimePolicy,
            runtimeMode,
          });
          const f1 = yield* makeFakeMuse();
          yield* makeHarness(f1, { policy });
          assert.strictEqual(
            (yield* f1.takeCall("session/start")).params.permissionProfile,
            profile,
          );
          const f2 = yield* makeFakeMuse();
          yield* makeHarness(f2, { initialNativeThreadId: "saved", policy });
          assert.strictEqual(
            (yield* f2.takeCall("session/setApprovalMode")).params.mode,
            approvalMode,
          );
        }
        const winFake = yield* makeFakeMuse();
        let hostCwd: string | undefined;
        const winH = yield* makeHarness(winFake, {
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...runtimePolicy,
            cwd: "C:\\work\\repo",
            workspace: { folders: [], extraRoots: ["C:\\work\\api"] },
          }),
          createHost: async (o) => {
            hostCwd = o.cwd;
            return winFake.host;
          },
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        yield* startTurn(winH, winFake);
        assert.deepStrictEqual(
          winFake.calls.find((c) => c.method === "turn/start")?.params.workspaceRoots,
          ["\\\\?\\C:\\work\\repo", "\\\\?\\C:\\work\\api"],
        );
        assert.strictEqual(hostCwd, "C:\\work\\repo");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "recovers missing native session, handles usage/quota limits, redacts api_key, and applies catalog default model",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const now = yield* DateTime.now;
        const allocated: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("pre"),
          driver: MUSE,
          providerInstanceId: INSTANCE,
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE}`),
          appThreadId: THREAD,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const adapter = yield* makeMuseAdapterV2({
          instanceId: INSTANCE,
          settings: museSettings,
          environment: { PATH: "/fake/bin" },
          createHost: async () => fake.host,
        });
        const rt = yield* adapter.openSession({
          threadId: THREAD,
          providerSessionId: ProviderSessionId.make("miss"),
          modelSelection: selection(),
          runtimePolicy,
          initialNativeThreadId: "missing",
        });
        fake.queueResponse(
          "session/resume",
          new MspError({ code: -32000, message: "absent", data: { kind: "sessionNotFound" } }),
        );
        assert.strictEqual(
          (yield* rt
            .ensureThread({
              threadId: THREAD,
              modelSelection: selection(),
              runtimePolicy,
              existingProviderThread: {
                ...allocated,
                nativeThreadRef: { driver: MUSE, nativeId: "missing", strength: "strong" },
              },
            })
            .pipe(Effect.exit))._tag,
          "Failure",
        );
        const fresh = yield* rt.ensureThread({
          threadId: THREAD,
          modelSelection: selection(),
          runtimePolicy,
          existingProviderThread: allocated,
        });
        assert.strictEqual(fresh.id, allocated.id);
        assert.strictEqual(fake.closeCount(), 0);

        const reports: ProviderUsageLimitsReport[] = [];
        const qFake = yield* makeFakeMuse();
        const qH = yield* makeHarness(qFake, {
          onUsageLimits: (r) => Effect.sync(() => void reports.push(r)),
        });
        yield* qFake.emitHostWide("usage/changed", {
          ...usage,
          window: { ...usage.window, usedPercent: 103 },
        });
        const t1 = yield* startTurn(qH, qFake);
        yield* qFake.emit("turn/completed", {
          turnId: t1.nativeId,
          terminal: "failed",
          reason: QUOTA_MSG,
          error: { kind: "modelError", message: QUOTA_MSG, retryable: false },
        });
        const term1 = yield* qH.takeEvent("turn.terminal");
        assert.strictEqual(term1.failure?.class, "usage_limit");
        assert.strictEqual(reports[0]?.windows[0]?.usedPercent, 100);
        const t2 = yield* startTurn(qH, qFake, 2);
        yield* qFake.emit("turn/completed", {
          turnId: t2.nativeId,
          terminal: "failed",
          error: { message: "Provider rejected: api_key=abc123" },
        });
        assert.strictEqual(
          (yield* qH.takeEvent("turn.terminal")).failure?.message,
          "Provider rejected: api_key=[REDACTED]",
        );

        const dFake = yield* makeFakeMuse();
        const dH = yield* makeHarness(dFake, {
          initialNativeThreadId: "saved",
          modelCatalog: Effect.succeed([
            {
              slug: "acct-default",
              name: "Default",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            { slug: MODEL, name: "Other", isCustom: false, isDefault: false, capabilities: null },
          ]),
        });
        const inp = yield* turnInput(dH.providerThread, 1);
        yield* dH.runtime.startTurn({
          ...inp,
          modelSelection: { ...inp.modelSelection, model: MUSE_DEFAULT_MODEL },
          appThread: {
            ...inp.appThread,
            modelSelection: { ...inp.modelSelection, model: MUSE_DEFAULT_MODEL },
          },
        });
        assert.deepStrictEqual((yield* dFake.takeCall("session/setModel")).params.model, {
          modelId: "acct-default",
          providerId: "meta",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "closes host once, reaps scope on raw exit or inherited pipe timeout, and breaks turn on view/gap or disconnect",
    () =>
      Effect.gen(function* () {
        const pipeClosed = deferPromise<void>();
        const fake = yield* makeFakeMuse();
        fake.holdClose(pipeClosed.promise);
        const stopped: string[] = [];
        const release = makeHarness(fake).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) => Effect.succeed({ command, args, unit: "u.scope" }),
            stop: (u) =>
              Effect.sync(() => {
                stopped.push(u);
                pipeClosed.resolve();
              }),
          }),
        );
        const fiber = yield* release.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.promise(() => fake.closing);
        yield* TestClock.adjust("13 seconds");
        yield* Fiber.join(fiber);
        assert.strictEqual(fake.closeCount(), 1);
        assert.deepStrictEqual(stopped, ["u.scope"]);

        const exitFake = yield* makeFakeMuse();
        const exitPipe = deferPromise<void>();
        exitFake.holdClose(exitPipe.promise);
        const exitStopped = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const h = yield* makeHarness(exitFake);
          const { nativeId } = yield* startTurn(h, exitFake);
          yield* exitFake.emit("approval/requested", approval(nativeId));
          yield* h.takeEvent(
            "runtime_request.updated",
            (e) => e.runtimeRequest.status === "pending",
          );
          yield* exitFake.exitProcess();
          yield* Deferred.await(exitStopped);
          assert.strictEqual((yield* h.takeEvent("turn.terminal")).threadDisposition, "broken");
          exitPipe.resolve();
          yield* exitFake.disconnect();
          yield* Deferred.await(h.eventsEnded);
        }).pipe(
          Effect.ensuring(Effect.sync(() => exitPipe.resolve())),
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) => Effect.succeed({ command, args, unit: "e.scope" }),
            stop: () => Deferred.succeed(exitStopped, undefined),
          }),
        );

        const gapFake = yield* makeFakeMuse();
        const gapH = yield* makeHarness(gapFake);
        yield* startTurn(gapH, gapFake);
        yield* gapFake.emit("view/gap", {});
        assert.strictEqual((yield* gapH.takeEvent("turn.terminal")).threadDisposition, "broken");
        assert.strictEqual(
          (yield* gapH.runtime
            .startTurn(yield* turnInput(gapH.providerThread, 2))
            .pipe(Effect.exit))._tag,
          "Failure",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "handles approvals, report takeover, workflow child approvals, structured userInput, steer/interrupt, and host recovery",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
        const h = yield* makeHarness(fake, {
          continuationRequests: { offer: (r) => Effect.sync(() => void offers.push(r)) },
        });
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* Effect.yieldNow;
        assert.lengthOf(offers, 1);
        const turn = yield* startTurn(h, fake);
        yield* fake.emit("approval/requested", approval(turn.nativeId));
        const asked = yield* h.takeEvent(
          "runtime_request.updated",
          (e) => e.runtimeRequest.status === "pending",
        );
        yield* fake.emit("approval/updated", approval(turn.nativeId, "approval-1", 1));
        yield* h.takeEvent("runtime_request.updated", (e) => e.runtimeRequest.status === "pending");
        yield* h.runtime.respondToRuntimeRequest({
          requestId: asked.runtimeRequest.id,
          decision: "accept",
        });
        assert.deepStrictEqual((yield* fake.takeCall("approval/decide")).params.requirementId, {
          approvalId: "approval-1",
          sourceIndex: 1,
        });
        yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: turn.nativeId });
        yield* h.takeEvent(
          "runtime_request.updated",
          (e) => e.runtimeRequest.status === "resolved",
        );
        assert.isTrue(Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("run"))));

        const child = { ...approval("child-1", "child-a"), subagentOrigin: { subagentId: "a7" } };
        yield* fake.emit("approval/requested", child);
        assert.strictEqual((yield* fake.takeCall("approval/decide")).params.choiceId, "once");
        assert.deepStrictEqual(
          (yield* h.runtime.readThreadSnapshot!({ providerThread: h.providerThread }))
            .runtimeRequests,
          [],
        );
        yield* fake.emit("approval/resolved", child);

        yield* fake.emit("userInput/requested", {
          userInputId: "q1",
          turnId: turn.nativeId,
          questions: [
            {
              id: "approach",
              header: "A",
              question: "Which?",
              options: [{ label: "Small" }, { label: "Large" }],
              selection: { mode: "single" },
            },
          ],
        });
        const q = yield* h.takeEvent(
          "runtime_request.updated",
          (e) => e.runtimeRequest.kind === "user_input",
        );
        assert.strictEqual(
          (yield* h.runtime
            .respondToRuntimeRequest({
              requestId: q.runtimeRequest.id,
              answers: { approach: ["Small", "Large"] },
            })
            .pipe(Effect.exit))._tag,
          "Failure",
        );
        yield* h.runtime.respondToRuntimeRequest({
          requestId: q.runtimeRequest.id,
          answers: { approach: ["Small", "Note"] },
        });
        assert.deepStrictEqual((yield* fake.takeCall("userInput/answer")).params.answers, [
          { questionId: "approach", selectedLabel: "Small", note: "Note" },
        ]);

        const inp = yield* turnInput(h.providerThread);
        assert.strictEqual(
          (yield* h.runtime.steerTurn!({
            threadId: THREAD,
            runId: inp.runId,
            providerThread: h.providerThread,
            providerTurnId: ProviderTurnId.make("bad"),
            message: inp.message,
          }).pipe(Effect.exit))._tag,
          "Failure",
        );
        yield* h.runtime.steerTurn!({
          threadId: THREAD,
          runId: inp.runId,
          providerThread: h.providerThread,
          providerTurnId: turn.providerTurn.id,
          message: { ...inp.message, text: "Focus" },
        });
        assert.strictEqual(
          (yield* fake.takeCall("turn/steer")).params.expectedTurnId,
          turn.nativeId,
        );
        const stop = yield* h.runtime
          .interruptTurn({ providerThread: h.providerThread, providerTurnId: turn.providerTurn.id })
          .pipe(Effect.forkScoped);
        const interruptedCall = yield* fake.takeCall("turn/interrupt");
        if (interruptedCall.params.turnId === "report-1") {
          assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, turn.nativeId);
        } else {
          assert.strictEqual(interruptedCall.params.turnId, turn.nativeId);
        }
        yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
        yield* Fiber.join(stop);
        assert.strictEqual((yield* h.takeEvent("turn.terminal")).status, "interrupted");

        const rec = yield* makeFakeMuse("rec");
        const rFake = yield* makeFakeMuse("first");
        const rH = yield* makeHarness(rFake, { initialNativeThreadId: "saved", replacement: rec });
        yield* rFake.disconnect();
        yield* rH.takeEvent(
          "provider_session.updated",
          (e) => e.providerSession.status === "error",
        );
        const reEnsured = yield* rH.runtime.ensureThread({
          threadId: THREAD,
          modelSelection: selection(),
          runtimePolicy,
          existingProviderThread: rH.providerThread,
        });
        assert.strictEqual((yield* rec.takeCall("session/resume")).params.sessionId, "saved");
        yield* rH.runtime.startTurn(yield* turnInput(reEnsured));
        const started = yield* rec.takeCall("turn/start");
        yield* rec.emit("turn/completed", { turnId: started.commandId, terminal: "completed" });
        assert.strictEqual((yield* rH.takeEvent("turn.terminal")).status, "completed");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "handles resume snapshot, compaction failures, todos, subagent child thread/roster, and streaming event order",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        fake.setHistory([
          {
            itemId: "prior",
            turnId: "pt",
            kind: "agentMessage",
            status: "completed",
            revision: 1,
            text: "Prev",
          },
        ]);
        fake.queueResponse("session/resume", {
          session: { sessionId: "saved", modelId: MODEL, activeTurnId: null },
          viewCursor: "",
          history: { items: null, mode: "none", noneReason: "excluded" },
        });
        const h = yield* makeHarness(fake, { initialNativeThreadId: "saved" });
        assert.strictEqual(
          (yield* h.runtime.readThreadSnapshot!({ providerThread: h.providerThread })).messages[0]
            ?.text,
          "Prev",
        );

        fake.queueResponse("session/compact", { status: "noop", reason: "empty" });
        yield* h.runtime.compactThread!(yield* turnInput(h.providerThread));
        assert.strictEqual((yield* h.takeEvent("turn.terminal")).status, "failed");

        const { nativeId } = yield* startTurn(h, fake, 2);
        yield* fake.emit("session/todoListChanged", {
          items: [
            { text: " A ", status: "completed" },
            { text: "B", status: "inProgress" },
            { text: "C", status: "cancelled" },
          ],
        });
        const todo = yield* h.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "todo_list",
        );
        assert.strictEqual(todo.turnItem.type, "todo_list");
        if (todo.turnItem.type === "todo_list")
          assert.deepStrictEqual(
            todo.turnItem.steps.map((s) => s.text),
            ["A", "B"],
          );

        yield* fake.emit("item/started", {
          turnId: nativeId,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision: 1,
            status: "inProgress",
            turnId: nativeId,
            subagentId: "subagent-1",
            controlStatus: "running",
            childSessionId: "child-1",
            objective: "Check",
          },
        });
        const child = yield* h.takeEvent("app_thread.created");
        yield* fake.emit("item/updated", {
          turnId: nativeId,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision: 2,
            status: "inProgress",
            turnId: nativeId,
            subagentId: "subagent-1",
            controlStatus: "resultReady",
            childSessionId: "child-1",
            objective: "Check",
            result: { summary: "Done" },
          },
        });
        assert.strictEqual(
          (yield* h.takeEvent(
            "message.updated",
            (e) => e.message.threadId === child.appThread.id && e.message.role === "assistant",
          )).message.text,
          "Done",
        );

        const offset = h.allEvents.length;
        yield* fake.emit("item/started", {
          turnId: nativeId,
          item: {
            itemId: "ms1",
            kind: "agentMessage",
            revision: 1,
            status: "inProgress",
            turnId: nativeId,
            text: "He",
          },
        });
        yield* h.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "He",
        );
        yield* fake.emit("item/updated", {
          turnId: nativeId,
          item: {
            itemId: "ms1",
            kind: "agentMessage",
            revision: 2,
            status: "inProgress",
            turnId: nativeId,
            text: "Hello",
          },
        });
        yield* h.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Hello",
        );
        yield* fake.emit("item/completed", {
          turnId: nativeId,
          item: {
            itemId: "ms1",
            kind: "agentMessage",
            revision: 3,
            status: "completed",
            turnId: nativeId,
            text: "Hello!",
          },
        });
        yield* h.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.status === "completed",
        );
        assert.deepStrictEqual(
          h.allEvents
            .slice(offset)
            .filter(
              (e) =>
                e.type === "node.updated" ||
                e.type === "message.updated" ||
                e.type === "turn_item.updated",
            )
            .map((e) => e.type),
          [
            "node.updated",
            "message.updated",
            "turn_item.updated",
            "message.updated",
            "turn_item.updated",
            "node.updated",
            "message.updated",
            "turn_item.updated",
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

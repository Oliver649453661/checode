// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercise HTTP authentication with the real SDK.
import * as NodeHttp from "node:http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ToolPart } from "@opencode-ai/sdk/v2";
import {
  CheckpointId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  MessageId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderOptionSelection,
} from "@cheche/contracts";
import { OpenCodeSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import type * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionTools,
} from "@cheche/provider-core/server/mcpSession";

import {
  advanceOpenCodePromptAdmission,
  openCodeBoundaryAfterProviderTurn,
  openCodeChildPermissionRules,
  openCodePermissionRules,
  makeOpenCodeProtocolLogger,
  makeOpenCodeAdapterV2,
  OPENCODE_PROVIDER,
} from "./adapter.ts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeOpenCodeSettings = Schema.decodeEffect(OpenCodeSettings);
const OPEN_CODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({
  serverUrl: "http://test.invalid",
});
const baseLayer = Layer.merge(IdAllocator.layer, McpProviderSessions.layer);

function promiseGate<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function asyncEventStream() {
  const values: Array<{ value: unknown; handled: ReturnType<typeof promiseGate<void>> }> = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  let previousHandled: ReturnType<typeof promiseGate<void>> | undefined;
  let closed = false;
  return {
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
    push(value: unknown) {
      const handled = promiseGate<void>();
      const waiter = waiters.shift();
      if (waiter) {
        previousHandled = handled;
        waiter({ done: false, value });
      } else values.push({ value, handled });
      return handled.promise;
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            previousHandled?.resolve();
            if (closed) return Promise.resolve({ done: true as const, value: undefined });
            const entry = values.shift();
            if (entry !== undefined) {
              previousHandled = entry.handled;
              return Promise.resolve({ done: false as const, value: entry.value });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve));
          },
        };
      },
    },
  };
}

function runtimePolicy(
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
  override: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: null,
    ...override,
  });
}

function permissionAction(rules: ReturnType<typeof openCodePermissionRules>, permission: string) {
  return rules.findLast((rule) => rule.permission === "*" || rule.permission === permission)
    ?.action;
}

function skillAction(rules: ReturnType<typeof openCodePermissionRules>, skill: string) {
  return rules.findLast(
    (rule) =>
      (rule.permission === "*" || rule.permission === "skill") &&
      (rule.pattern === "*" || rule.pattern === skill),
  )?.action;
}

const setUserTools = Effect.fn("setUserTools")(function* (
  threadId: ThreadId,
  tools: Partial<McpProviderSessionTools>,
) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment-opencode-test"),
    threadId,
    providerSessionId: `mcp-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("opencode-test"),
    endpoint: "http://che.invalid/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
    tools: { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, ...tools },
  });
});

function providerTurn(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly nativeId: string | null;
}): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(input.id),
    providerThreadId: ProviderThreadId.make("provider-thread:opencode-test"),
    nodeId: NodeId.make(`node:${input.id}`),
    runAttemptId: null,
    nativeTurnRef:
      input.nativeId === null
        ? null
        : { driver: OPENCODE_PROVIDER, nativeId: input.nativeId, strength: "weak" },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: null,
    completedAt: null,
  };
}

function trackProviderTurns(
  runtime: Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "events">,
) {
  const turns = new Map<string, OrchestrationV2ProviderTurn>();
  const events = runtime.events.pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        if (event.type === "provider_turn.updated")
          turns.set(event.providerTurn.id, event.providerTurn);
      }),
    ),
  );
  const awaitTurns = Effect.fnUntraced(function* (
    predicate: (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) => boolean,
  ) {
    const seen = () => [...turns.values()];
    if (!predicate(seen())) {
      yield* events.pipe(
        Stream.takeUntil(() => predicate(seen())),
        Stream.runDrain,
      );
    }
    return seen();
  });
  const awaitLatestTurn = (
    predicate: (turn: OrchestrationV2ProviderTurn) => boolean = () => true,
  ) =>
    awaitTurns((seen) => seen.length > 0 && predicate(seen.at(-1)!)).pipe(
      Effect.map((seen) => seen.at(-1)!),
    );
  return { events, awaitTurns, awaitLatestTurn };
}

const makeOpenCodeRuntimeHarness = Effect.fn("makeOpenCodeRuntimeHarness")(function* (
  suffix: string,
  nativeSessionId: string,
  client: object,
  host: Partial<ProviderHost.ProviderHost["Service"]> = {},
  turnSettings: {
    readonly model?: string;
    readonly exitCode?: Effect.Effect<number>;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
    readonly interactionMode?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["interactionMode"];
    readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["attachments"];
  } = {},
) {
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = {
    instanceId,
    model: turnSettings.model ?? "anthropic/claude-sonnet",
    options: turnSettings.options ?? [],
  };
  const policy = runtimePolicy("full-access", {
    cwd: "/workspace",
    interactionMode: turnSettings.interactionMode ?? "default",
  });
  const adapter = yield* makeOpenCodeAdapterV2({
    instanceId,
    settings: OPEN_CODE_TEST_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          version: "1.14.19",
          external: turnSettings.exitCode === undefined,
          exitCode: turnSettings.exitCode ?? null,
        }),
      createOpenCodeSdkClient: () => client,
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
    Effect.provideService(ProviderHost.ProviderHost, {
      paths: { cwd: "/workspace" },
      resolveAttachmentPath: () => null,
      compatibility: () => Effect.undefined,
      ...host,
    } as unknown as ProviderHost.ProviderHost["Service"]),
    Effect.provide(NodeServices.layer),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  const now = yield* DateTime.now;
  const startTurn = (
    text = "hello",
    startProviderThread: OrchestrationV2ProviderThread = providerThread,
    turnPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = policy,
    resume = false,
    turnKey = suffix,
    continuation?: { model?: string },
  ) =>
    runtime.startTurn({
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${suffix}`),
        title: suffix,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: policy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-opencode-${turnKey}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt-opencode-${turnKey}`),
      rootNodeId: NodeId.make(`node-opencode-${turnKey}`),
      providerThread: startProviderThread,
      ...(resume ? { resume: true as const } : {}),
      message: {
        createdBy: continuation === undefined ? "user" : "agent",
        creationSource: continuation === undefined ? "web" : "provider",
        messageId: MessageId.make(`message-opencode-${turnKey}`),
        text,
        attachments: turnSettings.attachments ?? [],
      },
      modelSelection: { ...modelSelection, model: continuation?.model ?? modelSelection.model },
      runtimePolicy: turnPolicy,
    });
  return {
    ...trackProviderTurns(runtime),
    nativeSessionId,
    now,
    policy,
    providerThread,
    runId: RunId.make(`run-opencode-${suffix}`),
    runtime,
    startTurn,
    threadId,
  };
});

const subscribe = (nativeEvents: ReturnType<typeof asyncEventStream>) => ({
  subscribe: async (_input?: unknown, options?: { signal?: AbortSignal }) => {
    options?.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
    return { stream: nativeEvents.stream };
  },
});

const baseSession = (id: string) => ({
  create: async () => ({ data: { id, time: { created: 1, updated: 1 } } }),
  promptAsync: async () => ({ data: true }),
  abort: async () => ({ data: true }),
  children: async () => ({ data: [] }),
});

describe("OpenCodeAdapterV2", () => {
  it.effect.each([
    ["supported", "command"],
    ["unsupported", "command"],
    ["unknown", "prompt"],
    ["unset", "prompt"],
  ] as const)("normalizes reasoning variants for %s inventory at %s dispatch", ([kind, request]) =>
    Effect.gen(function* () {
      const suffix = `variant-${kind}-${request}`;
      const nativeEvents = asyncEventStream();
      const inputs: Array<Record<string, unknown>> = [];
      let inventoryCalls = 0;
      const receive = async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { data: true };
      };
      const harness = yield* makeOpenCodeRuntimeHarness(
        suffix,
        suffix,
        {
          event: subscribe(nativeEvents),
          provider: {
            list: async () => {
              inventoryCalls++;
              return {
                data: {
                  all: [
                    {
                      id: "opencode",
                      models:
                        kind === "unknown"
                          ? {}
                          : {
                              "big-pickle": {
                                id: "big-pickle",
                                variants: kind === "supported" ? { medium: {} } : { high: {} },
                              },
                            },
                    },
                  ],
                },
              };
            },
          },
          command: { list: async () => ({ data: [{ name: "review" }] }) },
          session: {
            create: async () => ({ data: { id: suffix, time: { created: 1, updated: 1 } } }),
            promptAsync: receive,
            command: receive,
          },
        },
        {},
        {
          model: "opencode/big-pickle",
          options: [
            ...(kind === "unset" ? [] : [{ id: "variant", value: "medium" }]),
            { id: "agent", value: "plan" },
          ],
        },
      );
      yield* harness.startTurn(request === "command" ? "/review staged" : "hello");
      const payload = inputs[0]!;
      assert.equal(payload.agent, "plan");
      assert.equal(Object.hasOwn(payload, "variant"), kind === "supported" || kind === "unknown");
      if (kind === "unset") assert.equal(inventoryCalls, 0);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect.each([
    {
      message: "provider says no",
      statusCode: 503,
      responseBody: "<title>Unavailable</title>",
      expected: "provider says no",
    },
    {
      message: "<none>",
      statusCode: 503,
      responseBody: "<title>https://user:secret@example.com/error?token=secret</title>",
      expected: "https://example.com/error (HTTP 503).",
    },
  ])("reports readable and sanitized failures: $expected", (sample) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("provider-error", "root", {
        event: subscribe(nativeEvents),
        session: baseSession("root"),
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: { sessionID: "root", error: { name: "APIError", data: sample } },
        }),
      );
      const events = yield* Fiber.join(received);
      assert.strictEqual(
        events.findLast((e) => e.type === "provider_session.updated")?.providerSession.lastError,
        sample.expected,
      );
      assert.strictEqual(
        events.findLast((e) => e.type === "turn.terminal")?.failure?.message,
        sample.expected,
      );
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("classifies APIError 429 as a usage limit", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("usage-limit", "root", {
        event: subscribe(nativeEvents),
        session: baseSession("root"),
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "APIError",
              data: { message: "rate limited", statusCode: 429, isRetryable: true },
            },
          },
        }),
      );
      const terminal = (yield* Fiber.join(received)).find((e) => e.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "usage_limit");
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("applies a changed runtime policy on resume and turn start", () =>
    Effect.gen(function* () {
      const updates: Array<{ sessionID: string; permission: unknown }> = [];
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const harness = yield* makeOpenCodeRuntimeHarness("policy-change", "root", {
        event: subscribe(asyncEventStream()),
        session: {
          ...baseSession("root"),
          create: async (input: { permission: unknown }) => ({
            data: { id: "root", permission: input.permission, time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: {
              id: "root",
              directory: "/workspace",
              permission: openCodePermissionRules(fullAccess),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string; permission: unknown }) => {
            updates.push(input);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
        },
      });
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      assert.deepStrictEqual(updates, []);
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.deepStrictEqual(updates, [
        { sessionID: "root", permission: openCodePermissionRules(supervised) },
      ]);
      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      assert.deepStrictEqual(updates.slice(1), [
        { sessionID: "root", permission: openCodePermissionRules(fullAccess) },
      ]);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("prompts a session bound to the thread's cwd after a worktree handoff", () =>
    Effect.gen(function* () {
      const directories = new Map<string, string>();
      const prompted: string[] = [];
      let created = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("worktree-handoff", "root", {
        event: subscribe(asyncEventStream()),
        session: {
          ...baseSession("root"),
          create: async () => {
            const id = created++ === 0 ? "root" : `ses_worktree_${created}`;
            directories.set(id, id === "root" ? "/repo" : "/workspace");
            return {
              data: { id, directory: directories.get(id), time: { created: 1, updated: 1 } },
            };
          },
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: directories.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string }) => ({
            data: { id: input.sessionID, time: { created: 1, updated: 2 } },
          }),
          promptAsync: async ({ sessionID }: { sessionID: string }) => {
            prompted.push(sessionID);
            return { data: true };
          },
        },
        path: { get: async () => ({ data: { directory: "/workspace" } }) },
        client: {
          post: async (input: {
            url: string;
            body: { sessionID: string; destination: { directory: string } };
          }) => {
            assert.equal(input.url, "/experimental/control-plane/move-session");
            directories.set(input.body.sessionID, input.body.destination.directory);
            return { data: undefined };
          },
        },
      });
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: harness.policy,
      });
      yield* harness.startTurn("continue", resumed);
      assert.equal(directories.get(prompted[0]!), harness.policy.cwd);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("applies a changed runtime policy to existing subagent sessions", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const root = "ses_root";
      const child = "ses_child";
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      const skillDeny = { permission: "skill", pattern: "grill-me", action: "deny" as const };
      const nativePermissions = new Map<string, ReturnType<typeof openCodePermissionRules>>([
        [root, openCodePermissionRules(fullAccess)],
        [child, [skillDeny, taskDeny]],
      ]);
      const harness = yield* makeOpenCodeRuntimeHarness("child-policy-change", root, {
        event: subscribe(nativeEvents),
        session: {
          ...baseSession(root),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: "/workspace",
              ...(sessionID === child ? { parentID: root } : {}),
              permission: nativePermissions.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: {
            sessionID: string;
            permission: ReturnType<typeof openCodePermissionRules>;
          }) => {
            nativePermissions.set(input.sessionID, input.permission);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
        },
      });
      yield* setUserTools(harness.threadId, { disabledSkills: ["grill-me"] });
      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: root,
            part: {
              id: "prt_task",
              sessionID: root,
              messageID: "msg_root_assistant",
              type: "tool",
              tool: "task",
              callID: "call_task",
              state: {
                status: "running",
                input: { description: "Explore", prompt: "look", subagent_type: "general" },
                title: "Explore",
                metadata: { parentSessionId: root, sessionId: child },
                time: { start: 3 },
              },
            },
          },
        }),
      );
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      const childRules = nativePermissions.get(child)!;
      assert.equal(permissionAction(childRules, "bash"), "ask");
      assert.equal(permissionAction(childRules, "task"), "deny");
      assert.equal(skillAction(childRules, "grill-me"), "deny");
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("adds user MCP servers only to an OpenCode server Che started", () =>
    Effect.gen(function* () {
      const register = Effect.fn("register")(function* (suffix: string, owned: boolean) {
        const added: string[] = [];
        yield* setUserTools(ThreadId.make(`thread-opencode-${suffix}`), {
          servers: [
            {
              name: "reports",
              transport: { type: "stdio", command: "reports-mcp", args: [], env: [] },
            },
          ],
        });
        yield* makeOpenCodeRuntimeHarness(
          suffix,
          "root",
          {
            event: subscribe(asyncEventStream()),
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            },
            mcp: {
              add: async ({ name }: { name: string }) => {
                added.push(name);
                return { data: { [name]: { status: "connected" } } };
              },
            },
          },
          {},
          owned ? { exitCode: Effect.never } : {},
        );
        return added;
      });
      assert.deepEqual(yield* register("user-mcp-owned", true), ["che-code", "reports"]);
      assert.deepEqual(yield* register("user-mcp-external", false), []);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("coalesces running text and flushes the final burst before idle", () =>
    Effect.gen(function* () {
      const native = asyncEventStream();
      const push = (type: string, properties: object) =>
        Effect.promise(() =>
          native.push({ type, properties: { sessionID: "root", ...properties } }),
        );
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("delta-window", "root", {
        event: subscribe(native),
        session: {
          ...baseSession("root"),
          promptAsync: async ({ messageID }: { messageID: string }) => {
            promptId = messageID;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* push("message.updated", {
        info: { id: promptId, role: "user", time: { created: 1 } },
      });
      yield* push("session.status", { status: { type: "busy" } });
      yield* push("message.updated", {
        info: { id: "assistant", role: "assistant", parentID: promptId, time: { created: 2 } },
      });
      yield* push("message.part.updated", {
        part: {
          id: "text",
          sessionID: "root",
          messageID: "assistant",
          type: "text",
          text: "a",
          time: { start: 3 },
        },
      });
      yield* push("message.part.delta", {
        messageID: "assistant",
        partID: "text",
        field: "text",
        delta: "bc",
      });
      yield* TestClock.adjust("50 millis");
      yield* push("message.part.delta", {
        messageID: "assistant",
        partID: "text",
        field: "text",
        delta: "de",
      });
      yield* push("session.status", { status: { type: "idle" } });
      const events = yield* Fiber.join(received);
      assert.deepEqual(
        events.flatMap((e) =>
          e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
            ? [[e.turnItem.status, e.turnItem.text]]
            : [],
        ),
        [
          ["running", "a"],
          ["running", "abc"],
          ["running", "abcde"],
          ["completed", "abcde"],
        ],
      );
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect.each(["completed", "failed", "unavailable"] as const)(
    "normalizes OpenCode step usage for %s turns",
    (ending) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness(`usage-${ending}`, "root", {
          event: subscribe(nativeEvents),
          provider: {
            list: async () => ({
              data: {
                all: [
                  {
                    id: "anthropic",
                    models: { "claude-sonnet": { limit: { context: 200_000, output: 8_000 } } },
                  },
                ],
              },
            }),
          },
          session: {
            ...baseSession("root"),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.updated",
            properties: {
              sessionID: "root",
              info: { id: promptId, role: "user", time: { created: 1 } },
            },
          }),
        );
        if (ending !== "unavailable") {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: "root",
                info: {
                  id: "assistant",
                  role: "assistant",
                  time: { created: 1 },
                  parentID: promptId,
                },
              },
            }),
          );
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.updated",
              properties: {
                part: {
                  type: "step-finish",
                  id: "one",
                  sessionID: "root",
                  messageID: "assistant",
                  reason: "stop",
                  cost: 0.01,
                  tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } },
                },
              },
            }),
          );
        }
        yield* Effect.promise(() =>
          nativeEvents.push(
            ending === "failed"
              ? {
                  type: "session.error",
                  properties: {
                    sessionID: "root",
                    error: { name: "UnknownError", data: { message: "failed" } },
                  },
                }
              : {
                  type: "session.status",
                  properties: { sessionID: "root", status: { type: "idle" } },
                },
          ),
        );
        const completed = (yield* Fiber.join(received)).findLast(
          (e) => e.type === "provider_turn.updated",
        );
        assert.deepEqual(
          completed?.providerTurn.turnTokenUsage,
          ending === "unavailable"
            ? { usageStatus: "unavailable", usageScope: "main_agent", hasSubagents: false }
            : {
                usageStatus: ending === "completed" ? "complete" : "partial",
                usageScope: "main_agent",
                inputTokens: 17,
                cachedInputTokens: 3,
                cacheCreationTokens: 4,
                outputTokens: 7,
                reasoningTokens: 2,
                hasSubagents: false,
              },
        );
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("keeps a turn running through a context overflow that OpenCode auto-compacts", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("context-overflow", "root", {
        event: subscribe(nativeEvents),
        session: {
          ...baseSession("root"),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const push = (e: unknown) => Effect.promise(() => nativeEvents.push(e));
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: promptId, role: "user", time: { created: 1 } },
        },
      });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "busy" } },
      });
      yield* push({
        type: "session.error",
        properties: {
          sessionID: "root",
          error: { name: "ContextOverflowError", data: { message: "overflow" } },
        },
      });
      yield* push({ type: "session.compacted", properties: { sessionID: "root" } });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "busy" } },
      });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "idle" } },
      });
      assert.equal(
        (yield* Fiber.join(received)).find((e) => e.type === "turn.terminal")?.status,
        "completed",
      );
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("preserves native multi-select and custom-answer flags through a live reply", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let delivered: unknown;
      const harness = yield* makeOpenCodeRuntimeHarness("question-flags", "root", {
        event: subscribe(nativeEvents),
        session: baseSession("root"),
        question: {
          reply: async (input: unknown) => {
            delivered = input;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.filter(
          (e) =>
            e.type === "runtime_request.updated" ||
            (e.type === "turn_item.updated" && e.turnItem.type === "user_input_request"),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "question.asked",
          properties: {
            id: "question",
            sessionID: "root",
            questions: [
              {
                header: "Drinks",
                question: "Which drinks?",
                multiple: true,
                custom: false,
                options: [
                  { label: "Tea", description: "Hot" },
                  { label: "Water", description: "Cold" },
                ],
              },
            ],
          },
        }),
      );
      const events = yield* Fiber.join(received);
      const item = events.find((e) => e.type === "turn_item.updated");
      const request = events.find((e) => e.type === "runtime_request.updated");
      if (
        item?.type !== "turn_item.updated" ||
        item.turnItem.type !== "user_input_request" ||
        request?.type !== "runtime_request.updated"
      )
        throw new Error("Native question missing");
      assert.equal(item.turnItem.questions[0]?.multiSelect, true);
      assert.equal(item.turnItem.questions[0]?.allowCustomAnswer, false);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: { "question-0-drinks": ["Tea", "Water"] },
      });
      assert.deepInclude(delivered, { answers: [["Tea", "Water"]] });
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("preserves tool lifecycle, approval kinds, and exit codes", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const sid = "native-tool-lifecycle";
      const harness = yield* makeOpenCodeRuntimeHarness("tool-lifecycle", sid, {
        event: subscribe(nativeEvents),
        session: baseSession(sid),
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn_item.updated" && e.turnItem.type === "compaction"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const states: ReadonlyArray<ToolPart["state"]> = [
        {
          status: "completed",
          input: { command: "pwd" },
          output: "/repo\n",
          title: "cwd",
          metadata: {},
          time: { start: 1, end: 2 },
        },
        {
          status: "error",
          input: { command: "sleep 90" },
          error: "Tool execution aborted",
          time: { start: 3, end: 4 },
        },
        {
          status: "completed",
          input: { command: "vp test" },
          output: "1 failed\n",
          title: "test",
          metadata: { output: "1 failed\n", exit: 1, truncated: false },
          time: { start: 5, end: 6 },
        },
      ];
      for (const [i, state] of states.entries()) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: sid,
              part: {
                id: `part-${i}`,
                sessionID: sid,
                messageID: "a",
                type: "tool",
                callID: `call-${i}`,
                tool: "bash",
                state,
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "permission.asked",
          properties: {
            id: "read-perm",
            sessionID: sid,
            permission: "external_directory",
            patterns: ["/outside/*"],
            always: [],
            metadata: {},
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.compacted", properties: { sessionID: sid } }),
      );
      const events = yield* Fiber.join(received);
      const cmds = events.flatMap((e) =>
        e.type === "turn_item.updated" && e.turnItem.type === "command_execution"
          ? [e.turnItem]
          : [],
      );
      assert.deepEqual(
        cmds.map((c) => c.status),
        ["completed", "interrupted", "failed"],
      );
      assert.equal(cmds[2]?.exitCode, 1);
      assert.isTrue(
        events.some(
          (e) => e.type === "runtime_request.updated" && e.runtimeRequest.kind === "file-read",
        ),
      );
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect.each([
    { state: "active", end: null },
    { state: "settled", end: "foreground" },
    { state: "settled", end: "stop" },
  ] as const)("routes root background prompts while $state, ending by $end", ({ state, end }) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (e: unknown) => Effect.promise(() => nativeEvents.push(e));
      const root = "ses_root";
      const promptIds: Array<string> = [];
      const aborted: Array<string> = [];
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const harness = yield* makeOpenCodeRuntimeHarness("root-bg", root, {
        event: subscribe(nativeEvents),
        session: {
          ...baseSession(root),
          promptAsync: async (input: { messageID: string }) => {
            promptIds.push(input.messageID);
            return { data: true };
          },
          children: async (input: { sessionID: string }) => ({
            data: input.sessionID === root ? [{ id: "ses_desc" }] : [],
          }),
          abort: async (input: { sessionID: string }) => {
            aborted.push(input.sessionID);
            return { data: true };
          },
        },
      }).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (o) => Effect.sync(() => void offers.push(o)),
          take: Effect.never,
        }),
      );
      const status = (type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID: root, status: { type } },
      });
      yield* harness.startTurn();
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: promptIds[0]!, sessionID: root, role: "user", time: { created: 1 } },
        },
      });
      yield* push(status("busy"));
      if (state === "settled") {
        yield* push(status("idle"));
        yield* harness.events.pipe(
          Stream.filter((e) => e.type === "turn.terminal"),
          Stream.take(1),
          Stream.runDrain,
        );
      }
      assert.equal(offers.length, 0);
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: "msg_bg", sessionID: root, role: "user", time: { created: 2 } },
        },
      });
      yield* push(status("busy"));
      assert.equal(offers.length, state === "settled" ? 1 : 0);
      if (end === "stop") {
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: ProviderTurnId.make("provider-turn:settled"),
          requestRuntimeRestart: true,
        });
        assert.deepEqual(aborted, [root, "ses_desc"]);
        assert.isTrue(Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("stale"))));
      } else if (end === "foreground") {
        const fg = yield* harness
          .startTurn("follow up", undefined, undefined, false, "next")
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        assert.equal(promptIds.length, 1);
        yield* push(status("idle"));
        yield* Fiber.join(fg);
        assert.equal(promptIds.length, 2);
        assert.isTrue(Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("stale"))));
      }
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("admits a native command on its user receipt and compacts with summarize", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const summarizeCalls: Array<unknown> = [];
      const calls = yield* Queue.unbounded<{
        messageID: string;
        command: string;
        arguments: string;
      }>();
      const harness = yield* makeOpenCodeRuntimeHarness("native-cmd", "native-cmd", {
        event: subscribe(nativeEvents),
        command: { list: async () => ({ data: [{ name: "git/review" }] }) },
        session: {
          ...baseSession("native-cmd"),
          command: async (input: { messageID: string; command: string; arguments: string }) => {
            Queue.offerUnsafe(calls, input);
            return { data: true };
          },
          summarize: async (input: unknown) => {
            summarizeCalls.push(input);
            return { data: true };
          },
        },
      });
      const start = yield* harness.startTurn("/git/review staged").pipe(Effect.forkScoped);
      const call = yield* Queue.take(calls);
      assert.deepInclude(call, { command: "git/review", arguments: "staged" });
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-cmd",
            info: {
              id: call.messageID,
              sessionID: "native-cmd",
              role: "user",
              time: { created: 1 },
            },
          },
        }),
      );
      yield* Fiber.join(start);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-cmd", status: { type: "idle" } },
        }),
      );
      yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runDrain,
      );
      yield* harness.startTurn(
        "/compact",
        harness.providerThread,
        harness.policy,
        false,
        "compact",
      );
      const events = yield* harness.events.pipe(
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(summarizeCalls, [
        { sessionID: "native-cmd", providerID: "anthropic", modelID: "claude-sonnet", auto: false },
      ]);
      assert.equal(
        events.filter(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "compaction" &&
            e.turnItem.status === "completed",
        ).length,
        1,
      );
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("does not restore messages beyond OpenCode's persisted revert boundary", () =>
    Effect.gen(function* () {
      const sid = "native-reverted";
      const harness = yield* makeOpenCodeRuntimeHarness("reverted-snapshot", sid, {
        event: subscribe(asyncEventStream()),
        session: {
          ...baseSession(sid),
          get: async () => ({
            data: {
              id: sid,
              time: { created: 1, updated: 4 },
              revert: { messageID: "user-reverted" },
            },
          }),
          messages: async () => ({
            data: [
              {
                info: { id: "user-kept", sessionID: sid, role: "user", time: { created: 1 } },
                parts: [{ type: "text", text: "keep" }],
              },
              {
                info: { id: "user-reverted", sessionID: sid, role: "user", time: { created: 2 } },
                parts: [{ type: "text", text: "drop" }],
              },
            ],
          }),
        },
      });
      const snapshot = yield* harness.runtime.readThreadSnapshot({
        providerThread: harness.providerThread,
      });
      assert.deepEqual(
        snapshot.messages.map((m) => m.text),
        ["keep"],
      );
      assert.equal(snapshot.providerThread.nativeConversationHeadRef?.nativeId, "user-kept");
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("fails an active turn when the OpenCode event stream ends cleanly", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("clean-eof", "clean-eof", {
        event: subscribe(nativeEvents),
        session: baseSession("clean-eof"),
      });
      yield* harness.startTurn();
      const terminalEvents = yield* harness.events.pipe(Stream.runCollect, Effect.forkScoped);
      nativeEvents.close();
      const terminal = (yield* Fiber.join(terminalEvents)).find((e) => e.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "transport_error");
      assert.equal(terminal?.threadDisposition, "broken");
    }).pipe(Effect.provide(baseLayer)),
  );

  it("releases admission when an assistant completes under a provider-assigned message id", () => {
    const admission = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: true,
    };
    assert.equal(advanceOpenCodePromptAdmission(admission, "assistant-completed"), "release");
    assert.isFalse(admission.admissionPending);
  });

  it.effect("logs bounded structural protocol diagnostics without native payload values", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const records: Array<unknown> = [];
      const nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/provider-native.ndjson",
        write: (event) => Effect.sync(() => void records.push(event)),
        close: () => Effect.void,
      };
      const logProtocolEvent = makeOpenCodeProtocolLogger({
        nativeEventLogger,
        idAllocator,
        providerInstanceId: ProviderInstanceId.make("opencode-test"),
        providerSessionId: ProviderSessionId.make("provider-session-opencode-test"),
        threadId: ThreadId.make("thread-opencode-test"),
      });
      const secret = "secret-opencode-prompt";
      yield* logProtocolEvent({
        direction: "outgoing",
        messageKind: "request",
        method: "session.prompt",
        payload: { prompt: secret, nested: { token: secret } },
      });
      yield* logProtocolEvent({
        direction: "incoming",
        messageKind: "notification",
        method: "message.part.delta",
        payload: { type: "message.part.delta", properties: { delta: secret } },
      });
      assert.lengthOf(records, 1);
      const serialized = encodeUnknownJson(records);
      assert.notInclude(serialized, secret);
      assert.include(serialized, '"fieldCount":2');
    }).pipe(Effect.provide(baseLayer)),
  );

  it("maps runtime modes, sandbox policy, and child recursion guards safely", () => {
    const approval = openCodePermissionRules(runtimePolicy("approval-required"));
    assert.equal(permissionAction(approval, "read"), "allow");
    assert.equal(permissionAction(approval, "edit"), "ask");
    assert.equal(permissionAction(approval, "bash"), "ask");
    assert.equal(permissionAction(approval, "unknown_plugin_tool"), "ask");

    const autoAccept = openCodePermissionRules(runtimePolicy("auto-accept-edits"));
    assert.equal(permissionAction(autoAccept, "edit"), "allow");
    assert.equal(permissionAction(autoAccept, "bash"), "ask");

    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    assert.equal(permissionAction(fullAccess, "bash"), "allow");

    const multiFolder = openCodePermissionRules(
      runtimePolicy("approval-required", {
        workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
      }),
    );
    assert.deepEqual(
      multiFolder
        .filter((r) => r.permission === "external_directory" && r.action === "allow")
        .map((r) => r.pattern),
      ["/repos/api/*"],
    );

    const readOnly = openCodePermissionRules(
      runtimePolicy("full-access", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      }),
    );
    assert.equal(permissionAction(readOnly, "edit"), "deny");
    assert.equal(permissionAction(readOnly, "bash"), "deny");
    assert.equal(permissionAction(readOnly, "webfetch"), "deny");

    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
    const childAllows = [
      { permission: "bash", pattern: "*", action: "allow" as const },
      { permission: "*", pattern: "*", action: "allow" as const },
    ];
    const supervisedChild = openCodeChildPermissionRules(approval, [...childAllows, taskDeny]);
    assert.equal(permissionAction(supervisedChild, "bash"), "ask");
    assert.equal(permissionAction(supervisedChild, "task"), "deny");
    const lowered = openCodeChildPermissionRules(
      approval,
      openCodeChildPermissionRules(fullAccess, [taskDeny]),
    );
    assert.equal(permissionAction(lowered, "bash"), "ask");
    assert.equal(permissionAction(lowered, "task"), "deny");
  });

  it("uses the next native user message as the exclusive fork and revert boundary", () => {
    const first = providerTurn({ id: "turn:first", ordinal: 1, nativeId: "msg-user-1" });
    const synthetic = providerTurn({ id: "turn:synthetic", ordinal: 2, nativeId: null });
    const third = providerTurn({ id: "turn:third", ordinal: 3, nativeId: "msg-user-3" });
    assert.equal(
      openCodeBoundaryAfterProviderTurn([third, first, synthetic], first.id),
      "msg-user-3",
    );
    assert.isUndefined(openCodeBoundaryAfterProviderTurn([first, synthetic, third], third.id));
  });
});

it.effect.each([false, true])(
  "OpenCode rewind forks history and validates the retained boundary (invalid=%s)",
  (invalid) =>
    Effect.gen(function* () {
      const nativeSessionId = "rewind-source";
      const forkId = "rewind-fork";
      const calls: string[] = [];
      const removed = {
        info: { id: "first-user", sessionID: nativeSessionId, role: "user", time: { created: 1 } },
        parts: [],
      };
      const harness = yield* makeOpenCodeRuntimeHarness("rewind-fork", nativeSessionId, {
        event: subscribe(asyncEventStream()),
        session: {
          create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: { id: sessionID, time: { created: 1, updated: 2 } },
          }),
          messages: async ({ sessionID }: { sessionID: string }) => ({
            data: sessionID === nativeSessionId || invalid ? [removed] : [],
          }),
          fork: async ({ sessionID, messageID }: { sessionID: string; messageID: string }) => {
            assert.equal(sessionID, nativeSessionId);
            assert.equal(messageID, "first-user");
            calls.push("fork");
            return { data: { id: forkId, time: { created: 1, updated: 2 } } };
          },
          update: async () => {
            calls.push("permissions");
            return { data: {} };
          },
          revert: async () => {
            throw new Error("Native revert would change workspace files");
          },
        },
      });
      const effect = harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("rewind-checkpoint"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      if (invalid) {
        assert.equal((yield* effect.pipe(Effect.flip))._tag, "ProviderAdapterRollbackThreadError");
        assert.deepEqual(calls, ["fork"]);
      } else {
        const result = yield* effect;
        assert.equal(result.providerThread.nativeThreadRef?.nativeId, forkId);
        assert.deepEqual(calls, ["fork", "permissions"]);
      }
    }).pipe(Effect.provide(baseLayer)),
);

it.live.each([true, false])("opens an authenticated OpenCode session (external=%s)", (external) =>
  Effect.gen(function* () {
    const password = external ? "settings-password" : "environment-password";
    const requests: string[] = [];
    const connected = promiseGate<void>();
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<ReturnType<typeof NodeHttp.createServer>>((resolve) => {
            const server = NodeHttp.createServer((request, response) => {
              if (
                request.headers.authorization !==
                `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
              ) {
                response.writeHead(401).end("Unauthorized");
                return;
              }
              const url = new URL(request.url!, "http://localhost");
              requests.push(url.pathname);
              if (url.pathname === "/event") {
                response.writeHead(200, { "Content-Type": "text/event-stream" });
                response.write(": connected\n\n");
                connected.resolve();
                return;
              }
              response.writeHead(200, { "Content-Type": "application/json" });
              response.end(
                JSON.stringify(
                  url.pathname.endsWith("/children")
                    ? []
                    : url.pathname === "/session"
                      ? { id: "native-auth", time: { created: 1, updated: 1 } }
                      : { healthy: true, version: "1.14.19" },
                ),
              );
            });
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
    );
    const address = server.address();
    if (!address || typeof address === "string") return;
    const url = `http://127.0.0.1:${address.port}`;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let managedStarts = 0;
    const runtimeLayer = OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            assert.equal(command.options.env?.OPENCODE_SERVER_PASSWORD, password);
            managedStarts += 1;
            return spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  "-e",
                  `console.log("server listening on " + process.argv[1]); setInterval(() => {}, 1000)`,
                  url,
                ],
                command.options,
              ),
            );
          }),
        ),
      ),
      Layer.provide(OpenCodeServerLedger.layerTest),
      Layer.provideMerge(NodeServices.layer),
    );
    const instanceId = ProviderInstanceId.make("opencode-auth");
    const adapter = yield* makeOpenCodeAdapterV2({
      instanceId,
      settings: yield* decodeOpenCodeSettings({
        serverUrl: external ? url : "",
        ...(external ? { serverPassword: password } : {}),
      }),
      environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
    }).pipe(Effect.provide(runtimeLayer));
    const session = yield* adapter.openSession({
      threadId: ThreadId.make("thread-opencode-auth"),
      providerSessionId: ProviderSessionId.make("session-opencode-auth"),
      modelSelection: { instanceId, model: "anthropic/claude-sonnet", options: [] },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    yield* session.ensureThread({
      threadId: ThreadId.make("thread-opencode-auth"),
      modelSelection: { instanceId, model: "anthropic/claude-sonnet", options: [] },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    assert.include(requests, "/session");
    yield* Effect.promise(() => connected.promise);
    assert.include(requests, "/event");
    assert.include(requests, "/global/health");
    assert.equal(managedStarts, external ? 0 : 1);
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
      IdAllocator.layer,
      McpProviderSessions.layer,
    ]),
  ),
);

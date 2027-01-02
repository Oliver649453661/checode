// @effect-diagnostics nodeBuiltinImport:off -- A loopback fake of Cursor's backend drives the real SDK.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Agent, type InteractionUpdate } from "@cursor/sdk";
import { toolOutputImages } from "@cheche/shared/toolOutput";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcess from "effect/process/ChildProcess";
import { spawnAndCollect } from "@cheche/provider-core/server/snapshotProbe";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import {
  cursorMcpServers,
  cursorRuntimeAgentPolicy,
  makeCursorAgentOptions,
  makeCursorAdapterV2,
} from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { loadCursorSqlite } from "./sdk.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";

const cursorBackendUrl = await vi.hoisted(async () => {
  const NodeNet = await import("node:net");
  const probe = NodeNet.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  process.env.CURSOR_BACKEND_URL = url;
  return url;
});

const mcpSessionOf = (
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  capabilities?: ReadonlyArray<string>,
  browserToolsAvailable = true,
) => ({
  environmentId: EnvironmentId.make(`${threadId}-env`),
  threadId,
  providerSessionId: `${threadId}-mcp`,
  providerInstanceId: instanceId,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer synthetic-cursor-token",
  browserToolsAvailable,
  ...(capabilities === undefined ? {} : { capabilities: new Set(capabilities) }),
});

describe("CursorAdapterV2", () => {
  it.effect("keeps the SDK session open after a turn start's own scope ends", () =>
    Effect.gen(function* () {
      const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "cursor-v2-scope-",
      });
      const instanceId = ProviderInstanceId.make("cursor-turn-start-scope");
      const threadId = ThreadId.make("cursor-turn-start-scope-thread");
      const modelSelection = { instanceId, model: "auto" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      let closed = 0;
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace, CURSOR_API_KEY: "turn-start-scope-key" },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.serviceOption(Scope.Scope).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (s) =>
                    Scope.addFinalizer(
                      s,
                      Effect.sync(() => {
                        closed += 1;
                      }),
                    ),
                }),
              ),
              Effect.as({
                agentId: "turn-start-scope-agent",
                listMessages: Effect.succeed([]),
                send: () => Effect.die("unused"),
                close: Effect.sync(() => {
                  closed += 1;
                }),
              }),
            ),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-turn-start-scope-session"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Scope.provide(sessionScope));
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy }).pipe(Effect.scoped);
      assert.equal(closed, 0);
      yield* Scope.close(sessionScope, Exit.void);
      assert.isAtLeast(closed, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect(
    "coalesces 1,000-chunk root and subagent text streams and gates node.updated on first/final",
    () =>
      Effect.gen(function* () {
        const chunks = 1_000;
        const {
          threadId,
          runtime,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread,
          collectTurn,
        } = yield* setupCursorRuntime({
          workspacePrefix: "cursor-v2-coalesce-",
          name: "cursor-coalesce",
          runner: singleSessionRunner("native-cursor-coalesce", (input) =>
            Effect.gen(function* () {
              const args = {
                description: "Sub",
                prompt: "Run sub",
                subagentType: { kind: "unspecified" as const },
                agentId: "sub-agent-1",
                mode: "unspecified" as const,
              };
              yield* input.onDelta!({
                type: "tool-call-started",
                modelCallId: "m-1",
                callId: "task-1",
                toolCall: { type: "task", args },
              });
              for (let i = 0; i < chunks; i += 1) {
                yield* input.onDelta!({
                  type: "tool-call-delta",
                  modelCallId: "m-1",
                  callId: "task-1",
                  taskUpdate: { type: "text-delta", text: "b" },
                } as unknown as InteractionUpdate);
              }
              yield* input.onDelta!({
                type: "tool-call-completed",
                modelCallId: "m-1",
                callId: "task-1",
                toolCall: {
                  type: "task",
                  args,
                  result: { status: "success", value: { result: "b".repeat(chunks) } },
                },
              } as unknown as InteractionUpdate);
              for (let i = 0; i < chunks; i += 1) {
                yield* input.onDelta!({
                  type: "text-delta",
                  modelCallId: "m-2",
                  text: "a",
                } as unknown as InteractionUpdate);
              }
              yield* input.onDelta!({
                type: "turn-ended",
                modelCallId: "m-2",
              } as unknown as InteractionUpdate);
              return finishedRun("cursor-coalesce-run", "composer-2.5", {
                result: "a".repeat(chunks),
              });
            }).pipe(Effect.orDie),
          ),
        });
        yield* runtime.startTurn(
          makeTurnStart({
            threadId,
            providerThread,
            modelSelection,
            runtimePolicy,
            prefix: "cursor-coalesce",
            text: "stream",
            appThread,
          }),
        );
        const events = Array.from(yield* collectTurn());
        const count = (kind: "node.updated" | "message.updated", root: boolean) =>
          events.filter((e) =>
            kind === "node.updated"
              ? e.type === "node.updated" &&
                (e.node.threadId === threadId) === root &&
                e.node.kind === "assistant_message"
              : e.type === "message.updated" &&
                (e.message.threadId === threadId) === root &&
                e.message.role === "assistant",
          );
        assert.strictEqual(count("node.updated", true).length, 2);
        assert.isAtMost(count("message.updated", true).length, 5);
        assert.strictEqual(count("node.updated", false).length, 2);
        assert.isAtMost(count("message.updated", false).length, 5);
        const lastRoot = count("message.updated", true).at(-1);
        const lastSub = count("message.updated", false).at(-1);
        assert.strictEqual(
          lastRoot?.type === "message.updated" ? lastRoot.message.text.length : 0,
          chunks,
        );
        assert.strictEqual(
          lastSub?.type === "message.updated" ? lastSub.message.text.length : 0,
          chunks,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(testLayers, ProviderContinuationRequests.layer)),
      ),
  );

  it.effect.each([
    { status: "finished", model: undefined },
    { status: "cancelled", model: "claude-opus-4-6" },
    { status: "error", model: "custom-fable" },
  ] as const)("projects Cursor tasks and unfinished tools: $status", ({ status, model }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-lifecycle-thread");
      yield* (yield* McpProviderSessions.McpProviderSessions).set(
        mcpSessionOf(threadId, instanceId),
      );
      let sentWithMcpOverride = false;
      const {
        workspace,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspacePrefix: "cursor-v2-lifecycle-",
        name: "cursor-lifecycle",
        instanceId,
        runner: singleSessionRunner("native-cursor-lifecycle", (input) =>
          Effect.gen(function* () {
            sentWithMcpOverride = Object.hasOwn(input.options ?? {}, "mcpServers");
            const taskToolCall = {
              type: "task" as const,
              args: {
                description: "Review",
                prompt: "Review.",
                subagentType: { kind: "unspecified" as const },
                ...(model ? { model } : {}),
                agentId: "cursor-task-agent",
                mode: "unspecified" as const,
              },
            };
            for (const type of ["partial-tool-call", "tool-call-started"] as const) {
              yield* input.onDelta!({
                type,
                modelCallId: "m",
                callId: "task-call",
                toolCall: taskToolCall,
              });
            }
            yield* input.onDelta!({
              type: "tool-call-started",
              modelCallId: "m",
              callId: "read-secret",
              toolCall: { type: "read", args: { path: "secret.txt" } },
            });
            yield* input.onDelta!({
              type: "tool-call-started",
              modelCallId: "m",
              callId: "read-open",
              toolCall: { type: "read", args: { path: "open.txt" } },
            });
            yield* input.onDelta!({
              type: "tool-call-completed",
              modelCallId: "m",
              callId: "read-open",
              toolCall: {
                type: "read",
                args: { path: "open.txt" },
                result: {
                  status: "success",
                  value: { fileSize: 3, content: "ok\n", totalLines: 1 },
                },
              },
            });
            yield* input.onDelta!({
              type: "tool-call-completed",
              modelCallId: "m",
              callId: "shell-exit-1",
              toolCall: {
                type: "shell",
                args: { command: "vp test" },
                result: {
                  status: "success",
                  value: {
                    exitCode: 1,
                    signal: "",
                    stdout: "",
                    stderr: "1 failed",
                    executionTime: 1,
                  },
                },
              },
            });
            return finishedRun("native-cursor-run", "composer-2.5", { status });
          }).pipe(Effect.orDie),
        ),
      });
      assert.equal(providerThread.nativeMetadata?.cursorStoreCwd, workspace);
      yield* runtime.startTurn(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-lifecycle",
          text: "Review.",
          appThread,
        }),
      );
      const events = yield* collectTurn();
      assert.isTrue(sentWithMcpOverride);
      const rows = events.filter((e) => e.type === "subagent.updated");
      assert.equal(rows[0]?.subagent.status, "running");
      assert.equal(rows.at(-1)?.subagent.model, model ?? null);
      assert.equal(
        rows.at(-1)?.subagent.status,
        status === "finished" ? "idle" : status === "cancelled" ? "cancelled" : "failed",
      );
      const unfinished =
        status === "finished" ? "interrupted" : status === "error" ? "failed" : "cancelled";
      const finalNodes = Object.fromEntries(
        events.flatMap((e) =>
          e.type === "node.updated" && e.node.kind === "tool_call"
            ? [[String(e.node.nativeItemRef?.nativeId), e.node.status]]
            : [],
        ),
      );
      assert.deepEqual(finalNodes, {
        "read-secret": unfinished,
        "read-open": "completed",
        "shell-exit-1": "failed",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect.each([
    {
      reason: "plan usage limit",
      wait: Effect.succeed({
        id: "r",
        status: "error" as const,
        error: { message: "You've hit your usage limit", code: "PRO_USER_USAGE_LIMIT" },
      }),
      failure: { class: "usage_limit", message: "You've hit your usage limit" },
    },
    {
      reason: "provider error",
      wait: Effect.succeed({
        id: "r",
        requestId: "req",
        status: "error" as const,
        error: { message: "Model Blocked" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: { class: "provider_error", message: "Model Blocked" },
    },
    {
      reason: "HTTP 429 rate limit",
      wait: Effect.fail(
        new CursorAgentSdk.CursorAgentSdkRunnerError({
          method: "run.wait",
          cause: Object.assign(new Error("Too many requests"), {
            code: "resource_exhausted",
            status: 429,
          }),
        }),
      ),
      failure: {
        class: "usage_limit",
        message:
          "Cursor Agent SDK run.wait failed: Too many requests (resource_exhausted, HTTP 429)",
      },
    },
    {
      reason: "transport dump after commentary",
      updates: [
        { type: "text-delta", text: "Checking." },
        { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        { type: "text-delta", text: "Error: RetriableError: WritableIterable is closed" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed(finishedRun("r", "claude-fable-5")),
      failure: {
        class: "transport_error",
        message: "Error: RetriableError: WritableIterable is closed",
      },
    },
    {
      reason: "no-progress resume after turn-ended",
      updates: [
        { type: "text-delta", text: "Answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "Regenerated." },
        { type: "turn-ended" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed(
        finishedRun("r", "claude-fable-5", {
          status: "error",
          error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        }),
      ),
      failure: null,
    },
    {
      reason: "error in continuation after turn-ended",
      updates: [
        { type: "text-delta", text: "Answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "Following up." },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed(
        finishedRun("r", "claude-fable-5", {
          status: "error",
          error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        }),
      ),
      failure: {
        class: "provider_error",
        message: "Agent turn stopped after repeated resume attempts made no progress",
      },
    },
    {
      reason: "empty no-progress resume",
      updates: [{ type: "turn-ended" }] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed(
        finishedRun("r", "claude-fable-5", {
          status: "error",
          result: "Regenerated.",
          error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        }),
      ),
      failure: null,
      answers: [],
    },
    {
      reason: "repeated answer without turn-ended",
      updates: Array.from({ length: 4 }, (_, stepId): InteractionUpdate[] => [
        { type: "step-started", stepId },
        { type: "text-delta", text: "The work is done." },
        { type: "step-completed", stepId, stepDurationMs: 1 },
      ]).flat(),
      wait: Effect.never,
      failure: null,
      repeats: true,
    },
    {
      reason: "token usage and context fill",
      updates: [
        { type: "text-delta", text: "Done." },
        {
          type: "turn-ended",
          usage: {
            inputTokens: 31_961,
            outputTokens: 181,
            cacheReadTokens: 0,
            cacheWriteTokens: 31_955,
          },
        },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed(finishedRun("r", "claude-fable-5")),
      failure: null,
      usage: {
        inputTokens: 31_961,
        cachedInputTokens: 0,
        cacheCreationTokens: 31_955,
        outputTokens: 181,
      },
      contextFill: { usedTokens: 8_304, maxTokens: 200_000 },
    },
  ])(
    "ends the turn with $reason",
    ({ updates = [], wait, failure, answers, usage, contextFill, repeats }) =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const {
          threadId,
          modelSelection,
          runtimePolicy,
          runtime,
          providerThread,
          appThread,
          collectTurn,
        } = yield* setupCursorRuntime({
          workspacePrefix: "cursor-v2-failure-",
          name: "cursor-failure",
          model: "claude-fable-5",
          runner: {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-failure",
                listMessages: Effect.succeed([]),
                readContextUsage: Effect.succeed(contextFill),
                close: Effect.void,
                send: (input) =>
                  Effect.gen(function* () {
                    const emit = Effect.forEach(
                      updates,
                      (u) => input.onDelta!(u).pipe(Effect.orDie),
                      { discard: true },
                    );
                    if (!repeats) yield* emit;
                    return {
                      agentId: "native-cursor-failure",
                      runId: "r",
                      wait: repeats
                        ? emit.pipe(
                            Effect.andThen(Deferred.await(cancelled)),
                            Effect.as(finishedRun("r", "claude-fable-5", { status: "cancelled" })),
                          )
                        : wait,
                      cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
                    };
                  }),
              }),
          },
        });
        yield* runtime.startTurn(
          makeTurnStart({
            threadId,
            providerThread,
            modelSelection,
            runtimePolicy,
            prefix: "cursor-failure",
            text: "hi",
            appThread,
          }),
        );
        const events = yield* collectTurn();
        if (repeats) assert.isTrue(yield* Deferred.isDone(cancelled));
        const terminal = events.find((e) => e.type === "turn.terminal");
        assert.equal(terminal?.status, failure === null ? "completed" : "failed");
        assert.equal(terminal?.failure?.class, failure?.class);
        assert.equal(terminal?.failure?.message, failure?.message);
        if (answers !== undefined) {
          assert.deepEqual(
            events.flatMap((e) =>
              e.type === "message.updated" && e.message.role === "assistant"
                ? [e.message.text]
                : [],
            ),
            answers,
          );
        }
        if (usage !== undefined) {
          const done = events.findLast(
            (e) => e.type === "provider_turn.updated" && e.providerTurn.completedAt !== null,
          );
          assert(done?.type === "provider_turn.updated");
          assert.deepInclude(done.providerTurn.turnTokenUsage, usage);
          assert.deepInclude(done.providerTurn.tokenUsage, contextFill);
        }
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("fails standalone SDK transport diagnostics and compacts with SDK summarize", () =>
    Effect.gen(function* () {
      const summarizeRequests: Array<boolean> = [];
      let sendCalls = 0;
      const {
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspacePrefix: "cursor-v2-errors-",
        name: "cursor-error",
        runner: singleSessionRunner("native-cursor-error", (input) =>
          Effect.sync(() => {
            sendCalls += 1;
            summarizeRequests.push(input.summarize === true);
            return finishedRun(`run-${sendCalls}`, "composer-2.5", {
              result:
                sendCalls === 1
                  ? "Error: RetriableError: WritableIterable is closed"
                  : "Summary of the conversation so far",
            });
          }),
        ),
      });
      yield* runtime.startTurn(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-error",
          text: "continue",
          appThread,
        }),
      );
      const first = yield* runtime.events.pipe(
        Stream.filter((e) => e.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(first));
      if (Option.isSome(first)) {
        assert.equal(first.value.status, "failed");
        assert.equal(first.value.failure?.class, "transport_error");
      }
      yield* runtime.compactThread!(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-compact",
          ordinal: 2,
          text: "ignored",
          appThread,
        }),
      );
      const compactionEvents = yield* collectTurn();
      assert.deepEqual(summarizeRequests, [false, true]);
      assert.notInclude(JSON.stringify(compactionEvents), "Summary of the conversation so far");
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("marks failed turns promptDropped only when Cursor did not checkpoint the run", () =>
    Effect.gen(function* () {
      const checkpointed = new Set<string>();
      let sendCalls = 0;
      const {
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspacePrefix: "cursor-v2-dropped-",
        name: "cursor-dropped",
        model: "gemini-4-neon",
        runner: {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-dropped",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              runCheckpointed: (runId) =>
                Effect.succeed(runId !== undefined && checkpointed.has(runId)),
              send: () =>
                Effect.sync(() => {
                  const runId = `native-cursor-run-${++sendCalls}`;
                  return {
                    agentId: "native-cursor-dropped",
                    runId,
                    cancel: Effect.void,
                    wait: Effect.succeed({
                      id: runId,
                      status: "error" as const,
                      error: { message: "AI Model Not Found" },
                    }),
                  };
                }),
            }),
        },
      });
      const runFailed = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnStart({
              threadId,
              providerThread,
              modelSelection,
              runtimePolicy,
              prefix: "cursor-dropped",
              ordinal,
              text: "Resume",
              appThread,
            }),
          );
          const events = yield* collectTurn();
          return events.find((e) => e.type === "turn.terminal");
        });
      assert.equal((yield* runFailed(1))?.promptDropped, true);
      checkpointed.add("native-cursor-run-2");
      assert.isUndefined((yield* runFailed(2))?.promptDropped);
      assert.isFalse(
        yield* runtime.nativeTurnKept!({ providerThread, nativeTurnId: "native-cursor-run-1" }),
      );
      assert.isTrue(
        yield* runtime.nativeTurnKept!({ providerThread, nativeTurnId: "native-cursor-run-2" }),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect(
    "sends Che instructions per conversation, tracks compaction/rollback, and notices team MCP blocks",
    () =>
      Effect.gen(function* () {
        const sentMessages: Array<string> = [];
        const sentServers: Array<Record<string, unknown> | undefined> = [];
        const rewoundAfter: Array<string> = [];
        let rewindFails = false;
        let nextStatus: "finished" | "error" = "finished";
        let nextSummary: { readonly failed?: boolean } | undefined;
        let teamBlocksChe = false;
        let outage = false;
        let createdAgents = 0;
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-device-thread");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const setDevice = (on: boolean) =>
          mcpSessions.set(mcpSessionOf(threadId, instanceId, on ? ["device"] : []));
        const setup = yield* setupCursorRuntime({
          workspacePrefix: "cursor-v2-device-",
          name: "cursor-device",
          instanceId,
          runner: {
            assertComplete: Effect.void,
            open: (openInput) => {
              const agentId = openInput.agentId ?? `native-cursor-device-${++createdAgents}`;
              return Effect.succeed({
                agentId,
                listMessages: Effect.succeed([]),
                close: Effect.void,
                rewindAfterRun: (runId) =>
                  rewindFails
                    ? Effect.fail(
                        new CursorAgentSdk.CursorAgentSdkRunnerError({
                          method: "agent.rewind",
                          cause: "store unavailable",
                        }),
                      )
                    : Effect.sync(() => void rewoundAfter.push(runId)),
                send: (input) =>
                  Effect.suspend(() => {
                    sentMessages.push(
                      typeof input.message === "string" ? input.message : input.message.text,
                    );
                    sentServers.push(input.options?.mcpServers);
                    if (
                      teamBlocksChe &&
                      [openInput.options.mcpServers, input.options?.mcpServers].some(
                        (s) => s?.["che-code"],
                      )
                    ) {
                      const blocked = Object.assign(new Error("Blocked"), {
                        name: "InlineMcpServersBlockedError",
                        servers: [{ name: "che-code", reason: "teamPolicy" }],
                      });
                      return Effect.fail(
                        new CursorAgentSdk.CursorAgentSdkRunnerError({
                          method: "run.start",
                          cause: Object.assign(new Error(blocked.message, { cause: blocked }), {
                            name: "UnknownAgentError",
                          }),
                        }),
                      );
                    }
                    if (outage) {
                      outage = false;
                      return Effect.fail(
                        new CursorAgentSdk.CursorAgentSdkRunnerError({
                          method: "run.start",
                          cause: new Error("network unreachable"),
                        }),
                      );
                    }
                    const runId = `native-cursor-run-${sentMessages.length}`;
                    const status = nextStatus;
                    const summary = nextSummary;
                    nextStatus = "finished";
                    nextSummary = undefined;
                    return Effect.succeed({
                      agentId,
                      runId,
                      cancel: Effect.void,
                      wait: Effect.gen(function* () {
                        if (summary !== undefined)
                          yield* input.onDelta!({ type: "summary-completed", ...summary }).pipe(
                            Effect.orDie,
                          );
                        return finishedRun(runId, input.options?.model?.id ?? "composer-2.5", {
                          status,
                          ...(status === "error" ? { error: { message: "transient" } } : {}),
                        });
                      }),
                    });
                  }),
              });
            },
          },
        });
        const { modelSelection, runtimePolicy, runtime, appThread, collectTurn } = setup;
        let { providerThread } = setup;
        let runOrdinal = 4;
        let lastTurn: OrchestrationV2ProviderTurn | undefined;
        let notices = 0;
        const send = Effect.fnUntraced(function* (
          compact = false,
          nativeThreadHasTurns?: boolean,
          opts?: { model?: string; status?: "finished" | "error"; summary?: { failed?: boolean } },
        ) {
          runOrdinal += 1;
          nextStatus = opts?.status ?? "finished";
          nextSummary = opts?.summary;
          const turnInput = makeTurnStart({
            threadId,
            providerThread,
            modelSelection: opts?.model ? { instanceId, model: opts.model } : modelSelection,
            runtimePolicy,
            prefix: "cursor-device",
            ordinal: runOrdinal,
            text: "Open.",
            appThread,
            ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
          });
          yield* compact ? runtime.compactThread!(turnInput) : runtime.startTurn(turnInput);
          const events = yield* collectTurn();
          const pt = events.findLast((e) => e.type === "provider_turn.updated");
          if (pt?.type === "provider_turn.updated") lastTurn = pt.providerTurn;
          notices = events.filter(
            (e) => e.type === "turn_item.updated" && e.turnItem.type === "system_notice",
          ).length;
          const sent = sentMessages.at(-1)!;
          return [
            sent.includes("## CheCode orchestration"),
            sent.includes("## CheCode devices"),
            sent.includes("<runtime_info>"),
          ];
        });

        yield* setDevice(true);
        assert.deepEqual(yield* send(), [false, true, true]);
        assert.deepEqual(yield* send(), [false, false, false]);
        yield* send(true);
        assert.deepEqual(yield* send(), [true, true, true]);
        yield* setDevice(false);
        assert.deepEqual(yield* send(), [false, false, false]);
        yield* setDevice(true);
        assert.deepEqual(yield* send(), [false, true, false]);
        assert.deepEqual(
          yield* send(false, undefined, { model: "gemini-4-neon", status: "error" }),
          [false, false, true],
        );
        assert.deepEqual(yield* send(), [false, false, true]);
        assert.deepEqual(
          yield* send(false, undefined, { model: "gemini-4-neon", summary: { failed: true } }),
          [false, false, true],
        );
        assert.deepEqual(yield* send(false, undefined, { model: "gemini-4-neon", summary: {} }), [
          false,
          false,
          false,
        ]);
        assert.deepEqual(yield* send(false, undefined, { model: "gemini-4-neon" }), [
          true,
          true,
          true,
        ]);

        const keptTurn = lastTurn!;
        yield* send(false, undefined, { model: "gemini-4-neon" });
        const rollbackToKept = runtime.rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("ckpt-kept"),
            appRunOrdinal: runOrdinal - 1,
            providerTurn: keptTurn,
          },
          providerThreadTurns: [keptTurn],
        });
        rewindFails = true;
        yield* Effect.flip(rollbackToKept);
        rewindFails = false;
        assert.deepEqual(yield* send(false, true, { model: "gemini-4-neon" }), [
          false,
          false,
          false,
        ]);
        yield* rollbackToKept;
        assert.equal(runtime.providerSession.startupPhase, "launch");
        assert.deepEqual(rewoundAfter, [keptTurn.nativeTurnRef?.nativeId]);
        assert.deepEqual(yield* send(false, true, { model: "gemini-4-neon" }), [true, true, true]);

        const rolledBack = yield* runtime.rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("ckpt-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
        assert.notStrictEqual(
          rolledBack.providerThread.nativeThreadRef?.nativeId,
          providerThread.nativeThreadRef?.nativeId,
        );
        providerThread = rolledBack.providerThread;
        assert.deepEqual(yield* send(false, false, { model: "gemini-4-neon" }), [true, true, true]);

        teamBlocksChe = true;
        outage = true;
        yield* Effect.flip(send(false, false));
        assert.deepEqual(yield* send(false, false), [false, false, true]);
        assert.isUndefined(sentServers.at(-1));
        assert.equal(notices, 1);
        assert.deepEqual(yield* send(), [false, false, false]);
        assert.equal(notices, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("carries a dropped prompt forward and resumes a checkpointed one natively", () =>
    Effect.gen(function* () {
      const sentMessages: Array<string> = [];
      const resumedRuns: Array<number> = [];
      const checkpointed = new Set<string>();
      const runEnds: Array<Deferred.Deferred<"finished" | "cancelled">> = [];
      const runDeltas: Array<(u: InteractionUpdate) => Effect.Effect<void>> = [];
      const {
        instanceId,
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
      } = yield* setupCursorRuntime({
        workspacePrefix: "cursor-v2-steer-",
        name: "cursor-steer",
        runner: {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-steer",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              runCheckpointed: (runId) =>
                Effect.succeed(
                  checkpointed.has(runId ?? `native-cursor-run-${sentMessages.length}`),
                ),
              send: (input) =>
                Effect.gen(function* () {
                  if (input.resume === true) resumedRuns.push(sentMessages.length + 1);
                  sentMessages.push(
                    typeof input.message === "string" ? input.message : input.message.text,
                  );
                  const runId = `native-cursor-run-${sentMessages.length}`;
                  const ended = yield* Deferred.make<"finished" | "cancelled">();
                  runEnds.push(ended);
                  runDeltas.push((u) => input.onDelta!(u).pipe(Effect.orDie));
                  return {
                    agentId: "native-cursor-steer",
                    runId,
                    wait: Deferred.await(ended).pipe(
                      Effect.map((status) => finishedRun(runId, "composer-2.5", { status })),
                    ),
                    cancel: Deferred.succeed(ended, "cancelled"),
                  };
                }),
            }),
        },
      });
      const turnInput = (ordinal: number, text: string) =>
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-steer",
          ordinal,
          text,
          appThread,
        });
      const { message: _m, ...resumeBase } = turnInput(4, "");
      const resumeInput = (runOrdinal: number) => ({
        ...resumeBase,
        runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
        runOrdinal,
        providerTurnOrdinal: runOrdinal,
        attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
        messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
      });
      const waitRunning = Effect.gen(function* () {
        const running = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
            ),
            Stream.runHead,
          ),
        );
        assert(running.type === "provider_turn.updated");
        return running.providerTurn;
      });
      const waitComplete = runtime.events.pipe(
        Stream.filter((e) => e.type === "turn.terminal" && e.status === "completed"),
        Stream.runHead,
      );

      const unknown = yield* Effect.flip(runtime.resumeTurn!(resumeInput(1)));
      assert.strictEqual(
        (unknown.cause as { readonly _tag?: string })._tag,
        "ProviderResumeUnsupportedError",
      );

      yield* runtime.startTurn(turnInput(1, "story about a dog"));
      const firstTurn = yield* waitRunning;
      yield* runtime.interruptTurn({ providerThread, providerTurnId: firstTurn.id });
      assert.isTrue(
        yield* runtime.nativeTurnKept!({
          providerThread,
          nativeTurnId: firstTurn.nativeTurnRef!.nativeId!,
        }),
      );
      yield* runtime.startTurn(turnInput(2, "a pig please"));
      assert.include(sentMessages[1]!, "story about a dog");
      assert.include(sentMessages[1]!, "<runtime_info>");

      yield* Deferred.succeed(runEnds[1]!, "finished");
      yield* waitComplete;
      yield* runtime.startTurn(turnInput(3, "Now a cow."));
      assert.notInclude(sentMessages[2]!, "story about a dog");

      yield* runtime.interruptTurn({ providerThread, providerTurnId: (yield* waitRunning).id });
      yield* runtime.resumeTurn!(resumeInput(4));
      assert.deepEqual(resumedRuns, []);
      assert.strictEqual(sentMessages[3], sentMessages[2]);

      checkpointed.add("native-cursor-run-4");
      yield* runtime.interruptTurn({ providerThread, providerTurnId: (yield* waitRunning).id });
      yield* runtime.resumeTurn!(resumeInput(5));
      assert.deepEqual(resumedRuns, [5]);
      assert.strictEqual(sentMessages[4], "");

      const neon = { instanceId, model: "gemini-4-neon" };
      yield* Deferred.succeed(runEnds[4]!, "finished");
      yield* waitComplete;
      yield* runtime.startTurn({ ...turnInput(6, "Switch."), modelSelection: neon });
      yield* runDeltas[5]!({ type: "summary-completed" });
      checkpointed.add("native-cursor-run-6");
      yield* runtime.interruptTurn({ providerThread, providerTurnId: (yield* waitRunning).id });
      yield* runtime.resumeTurn!({ ...resumeInput(7), modelSelection: neon });
      yield* Deferred.succeed(runEnds[6]!, "finished");
      yield* waitComplete;
      yield* runtime.startTurn({ ...turnInput(8, "After."), modelSelection: neon });
      assert.include(sentMessages[7]!, "as gemini-4-neon");
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("projects Cursor MCP, file search, lints, shell output, and 256 KiB tail", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "cursor-v2-search-",
      });
      const emptyLs = {
        childrenDirs: [],
        childrenFiles: [],
        childrenWereProcessed: true,
        fullSubtreeExtensionCounts: {},
        numFiles: 0,
      };
      const chunks = Array.from({ length: 3000 }, (_, i) => `${i}`.padEnd(255, ".") + "\n");
      const shell = {
        type: "shell" as const,
        args: { command: "yes", workingDirectory: workspace },
      };
      const updates: ReadonlyArray<InteractionUpdate> = [
        {
          type: "tool-call-started",
          modelCallId: "m",
          callId: "mcp-weather",
          toolCall: {
            type: "mcp",
            args: {
              providerIdentifier: "weather",
              toolName: "get_weather",
              args: { city: "Berlin" },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "mcp-weather",
          toolCall: {
            type: "mcp",
            args: {
              providerIdentifier: "weather",
              toolName: "get_weather",
              args: { city: "Berlin" },
            },
            result: {
              status: "success",
              value: {
                content: [
                  { text: { text: "Preview" } },
                  { image: { data: "iVBORw0KGgo=", mimeType: "image/png" } },
                ],
                isError: false,
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "ls-nested",
          toolCall: {
            type: "ls",
            args: { path: workspace },
            result: {
              status: "success",
              value: {
                directoryTreeRoot: {
                  ...emptyLs,
                  absPath: workspace,
                  childrenFiles: [{ name: "README.md" }],
                  childrenDirs: [
                    {
                      ...emptyLs,
                      absPath: path.join(workspace, "src"),
                      childrenFiles: [{ name: "index.ts" }],
                    },
                  ],
                },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "grep-counts",
          toolCall: {
            type: "grep",
            args: { pattern: "TODO", outputMode: "count" },
            result: {
              status: "success",
              value: {
                workspaceResults: {
                  [workspace]: {
                    type: "count",
                    output: { counts: [{ file: "src/a.ts", count: 1 }], total: 1 },
                  },
                },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "lints",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/a.ts"] },
            result: {
              status: "success",
              value: {
                totalFiles: 1,
                totalDiagnostics: 1,
                fileDiagnostics: [
                  {
                    path: "src/a.ts",
                    diagnosticsCount: 1,
                    diagnostics: [
                      {
                        message: "Unused",
                        code: "TS6133",
                        source: "ts",
                        severity: "warning",
                        range: { start: { line: 0, character: 4 } },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "glob-failed",
          toolCall: {
            type: "glob",
            args: { globPattern: "*.ts" },
            result: { status: "error", error: "search failed" },
          },
        },
        { type: "tool-call-started", modelCallId: "m", callId: "shell-call", toolCall: shell },
        ...chunks.map((data): InteractionUpdate => ({
          type: "shell-output-delta",
          event: { case: "stdout", value: { data }, toolCallId: "shell-call" },
        })),
        {
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "shell-call",
          toolCall: {
            ...shell,
            result: {
              status: "success",
              value: { exitCode: 0, signal: "", stdout: "", stderr: "", executionTime: 0 },
            },
          },
        },
      ];
      const {
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspace,
        workspacePrefix: "cursor-v2-search-",
        name: "cursor-search",
        runner: singleSessionRunner("native-cursor-search", (input) =>
          Effect.forEach(updates, (u) => input.onDelta!(u).pipe(Effect.orDie), {
            discard: true,
          }).pipe(Effect.as(finishedRun("r", "composer-2.5"))),
        ),
      });
      yield* runtime.startTurn(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-search",
          text: "inspect",
          appThread,
        }),
      );
      const events = yield* collectTurn();
      const mcp = events.findLast(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "dynamic_tool" &&
          e.turnItem.toolName === "mcp__weather__get_weather",
      );
      assert(mcp?.type === "turn_item.updated" && mcp.turnItem.type === "dynamic_tool");
      assert.deepEqual(toolOutputImages(mcp.turnItem.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      const searches = events.flatMap((e) =>
        e.type === "turn_item.updated" &&
        e.turnItem.type === "file_search" &&
        e.turnItem.status !== "running"
          ? [
              {
                pattern: e.turnItem.pattern,
                status: e.turnItem.status,
                results: e.turnItem.results,
              },
            ]
          : [],
      );
      assert.deepEqual(searches, [
        {
          pattern: workspace,
          status: "completed",
          results: [
            { fileName: path.join(workspace, "README.md") },
            { fileName: path.join(workspace, "src", "index.ts") },
          ],
        },
        {
          pattern: "TODO",
          status: "completed",
          results: [{ fileName: "src/a.ts", preview: "1 match" }],
        },
        {
          pattern: "src/a.ts",
          status: "completed",
          results: [{ fileName: "src/a.ts", line: 1, column: 5, preview: "Unused" }],
        },
        {
          pattern: "*.ts",
          status: "failed",
          results: [{ fileName: ".", preview: "search failed" }],
        },
      ]);
      const cmdOut = events
        .flatMap((e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "command_execution" &&
          e.turnItem.status === "completed"
            ? [e.turnItem.output]
            : [],
        )
        .at(-1);
      assert.equal(cmdOut, chunks.join("").slice(-256 * 1024));
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("streams Cursor Task updates live and fills gaps from saved steps", () =>
    Effect.gen(function* () {
      const read = { type: "read" as const, args: { path: "package.json" } };
      const live = yield* runCursorTaskTurn(
        [
          { type: "thinking-delta", text: "Reading." },
          { type: "text-delta", text: "Looking." },
          { type: "tool-call-started", modelCallId: "n", callId: "open", toolCall: read },
          {
            type: "tool-call-started",
            modelCallId: "n",
            callId: "lost",
            toolCall: { type: "read", args: { path: "lost.json" } },
          },
        ],
        [
          {
            toolCall: {
              toolCallId: "open",
              readToolCall: { args: { path: "package.json" }, result: { success: {} } },
            },
          },
          {
            toolCall: {
              toolCallId: "saved",
              readToolCall: { args: { path: "saved.json" }, result: { success: {} } },
            },
          },
          { assistantMessage: { text: "Saved answer." } },
        ],
      );
      const taskDoneAt = live.events.findIndex(
        (e) => e.type === "subagent.updated" && e.subagent.status === "completed",
      );
      const childEvents = live.events.flatMap((e, index) =>
        e.type === "turn_item.updated" && e.turnItem.threadId === live.childThreadId
          ? [{ index, item: e.turnItem }]
          : [],
      );
      for (const type of ["reasoning", "dynamic_tool", "assistant_message"] as const) {
        assert.isTrue(
          childEvents.some(({ index, item }) => item.type === type && index < taskDoneAt),
        );
      }
      const finals = new Map<string, string>();
      for (const { item } of childEvents) {
        if (item.type === "dynamic_tool") finals.set(item.title ?? "", item.status);
        else if (item.type === "assistant_message") finals.set(item.text, item.status);
      }
      assert.deepEqual(Object.fromEntries(finals), {
        "Looking.": "completed",
        "Read package.json": "completed",
        "Read lost.json": "interrupted",
        "Read saved.json": "completed",
        "Saved answer.": "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("manages background shells across await, rollback, interrupt, and wake", () =>
    Effect.gen(function* () {
      const wakes: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const stopped: Array<string> = [];
      let report: (event: CursorAgentSdk.CursorBackgroundShellEvent) => Effect.Effect<void> = () =>
        Effect.void;
      const shell = (id: string) => ({ id, pid: Number(id) * 10, command: `sleep ${id}` });
      const {
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspacePrefix: "cursor-v2-background-",
        name: "cursor-background",
        continuationRequests: {
          offer: (r) => Effect.sync(() => void wakes.push(r)),
          take: Effect.never,
        },
        runner: {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-background",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  report = input.onBackgroundShell!;
                  yield* input.onStartupPhase!("plugins");
                  yield* input.onStartupPhase!("plugins");
                  for (const id of ["6", "7", "8"])
                    yield* report({
                      ...shell(id),
                      type: "started",
                      stop: () => void stopped.push(id),
                    });
                  return {
                    agentId: "native-cursor-background",
                    runId: "native-cursor-run",
                    cancel: Effect.void,
                    wait: Effect.gen(function* () {
                      yield* input.onDelta!({ type: "turn-ended" }).pipe(Effect.orDie);
                      yield* report({
                        ...shell("6"),
                        type: "ended",
                        stopped: false,
                        exitCode: 0,
                        outputPath: undefined,
                      });
                      return finishedRun("native-cursor-run");
                    }),
                  };
                }),
            }),
        },
      });
      yield* runtime.startTurn(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-background",
          text: "hi",
          appThread,
        }),
      );
      const events = yield* collectTurn();
      assert.deepEqual(
        events.flatMap((e) =>
          e.type === "provider_session.updated" ? [e.providerSession.startupPhase ?? null] : [],
        ),
        ["launch", "plugins", null],
      );
      const nextUpdate = runtime.events.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map((u) =>
          u.flatMap((e) =>
            e.type === "provider_thread.updated"
              ? [
                  (e.providerThread.pendingBackgroundTasks ?? []).map(
                    (t) => `${t.taskId}${t.awaited ? " awaited" : ""}`,
                  ),
                ]
              : [],
          ),
        ),
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.deepStrictEqual(
        yield* runtime.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["70", "missing"],
          awaited: true,
        }),
        { matched: ["70"] },
      );
      assert.deepStrictEqual(yield* nextUpdate, [["7 awaited", "8"]]);
      yield* report({
        ...shell("8"),
        type: "ended",
        stopped: false,
        exitCode: 1,
        outputPath: "/terminals/8.txt",
      });
      assert.deepStrictEqual(yield* nextUpdate, [["7 awaited"]]);
      yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("ckpt-bg"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      assert.deepStrictEqual(stopped, ["7"]);
      assert.deepStrictEqual(
        yield* wakes[0]!.dispatchIfCurrent!(Effect.succeed("woken")),
        Option.none(),
      );
      yield* report({
        ...shell("7"),
        type: "ended",
        stopped: true,
        exitCode: undefined,
        outputPath: undefined,
      });
      assert.deepStrictEqual(
        yield* nextUpdate,
        [{ tasks: [] }].map((x) => x.tasks),
      );
      const terminal = events.find((e) => e.type === "turn.terminal");
      assert(terminal?.type === "turn.terminal");
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: terminal.providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* report({ ...shell("9"), type: "started", stop: () => void stopped.push("9") });
      assert.deepStrictEqual(stopped, ["7", "9"]);
      assert.deepStrictEqual(
        wakes.map((w) => w.notification?.outcome),
        ["completed", "failed"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "loads ancestor Cursor rules, excludes external symlinks, and opens newly added models",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "cursor-ancestor-rules-" });
        const workspace = path.join(home, "repo");
        const rules = path.join(home, ".cursor", "rules");
        yield* fs.makeDirectory(workspace);
        yield* fs.makeDirectory(rules, { recursive: true });
        yield* fs.writeFileString(path.join(home, "AGENTS.md"), "Ancestor markdown fixture.");
        yield* fs.writeFileString(
          path.join(rules, "always.mdc"),
          "---\nalwaysApply: true\n---\nAncestor Cursor fixture.",
        );
        if (symlinksSupported) {
          const outside = path.join(home, "unrelated.mdc");
          yield* fs.writeFileString(outside, "---\nalwaysApply: true\n---\nUnrelated fixture.");
          yield* fs.symlink(outside, path.join(rules, "external.mdc"));
        }
        const backend = yield* fakeCursorBackend;
        yield* scopedProcessEnv({
          HOME: home,
          USERPROFILE: home,
          CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
        });
        const store = yield* Effect.acquireRelease(
          Effect.promise(() =>
            loadCursorSqlite().SqliteLocalAgentStore.open({ workspaceRef: workspace }),
          ),
          (s) => Effect.promise(() => s.dispose()),
        );
        const options = makeCursorAgentOptions({
          apiKey: "synthetic-cursor-api-key",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: workspace },
          threadId: ThreadId.make("cursor-ancestor-rules-thread"),
          platform: "linux",
        });
        const agent = yield* Effect.acquireRelease(
          Effect.promise(() => Agent.create({ ...options, local: { ...options.local, store } })),
          (a) => Effect.sync(() => a.close()),
        );
        yield* Effect.promise(() => agent.send("17 + 25?"));
        const context = yield* Deferred.await(backend.requestContext);
        assert.isTrue(context.includes("Ancestor markdown fixture."));
        assert.isTrue(context.includes("Ancestor Cursor fixture."));
        assert.isFalse(context.includes("Unrelated fixture."));

        const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
          Effect.provide(CursorSdk.layer),
        );
        const open = (model: string) =>
          Effect.acquireRelease(
            runner.open({
              operation: "create",
              options: makeCursorAgentOptions({
                apiKey: "synthetic-cursor-api-key",
                modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model },
                runtimePolicy: {
                  runtimeMode: "auto-accept-edits",
                  interactionMode: "default",
                  cwd: home,
                },
                threadId: ThreadId.make(`cursor-new-model-${model}`),
                platform: "linux",
              }),
              threadId: ThreadId.make(`cursor-new-model-${model}`),
              providerSessionId: ProviderSessionId.make(`cursor-new-model-${model}`),
            }),
            (s) => Effect.ignore(s.close),
          );
        yield* open("composer-2");
        backend.models.push("composer-2.5");
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(open("composer-2.5"))));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("maps runtime modes, gates project settings, and redacts MCP/API secrets", () => {
    const base = { interactionMode: "default" as const, cwd: "/tmp/cursor-adapter" };
    for (const [platform, override, expected] of [
      ["linux", { runtimeMode: "full-access" }, { autoReview: false, sandboxEnabled: false }],
      ["linux", { runtimeMode: "auto" }, { autoReview: true, sandboxEnabled: true }],
      [
        "linux",
        {
          runtimeMode: "full-access",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        },
        { autoReview: false, sandboxEnabled: true },
      ],
      [
        "linux",
        {
          runtimeMode: "approval-required",
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
        { autoReview: false, sandboxEnabled: false },
      ],
      ["win32", { runtimeMode: "auto" }, { autoReview: true, sandboxEnabled: false }],
      [
        "win32",
        { runtimeMode: "auto", sandboxPolicy: { type: "workspaceWrite" } },
        { autoReview: true, sandboxEnabled: true },
      ],
    ] as const) {
      assert.deepEqual(cursorRuntimeAgentPolicy({ ...base, ...override }, platform), expected);
    }
    const input = {
      modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" },
      threadId: ThreadId.make("t"),
      platform: "linux" as const,
    };
    for (const runtimeMode of [
      "approval-required",
      "auto",
      "auto-accept-edits",
      "full-access",
    ] as const) {
      assert.equal(
        makeCursorAgentOptions({
          ...input,
          runtimePolicy: { cwd: "/w", interactionMode: "default", runtimeMode },
        }).local?.settingSources?.includes("project"),
        runtimeMode === "full-access",
      );
    }
    assert.notInclude(
      makeCursorAgentOptions({
        ...input,
        runtimePolicy: {
          cwd: "/w",
          interactionMode: "default",
          runtimeMode: "full-access",
          sandboxPolicy: { type: "readOnly" },
        },
      }).local?.settingSources ?? [],
      "project",
    );
    const mcp = mcpSessionOf(ThreadId.make("t"), ProviderInstanceId.make("cursor"));
    const apiOpts = makeCursorAgentOptions({
      ...input,
      apiKey: "secret-cursor-api-key",
      runtimePolicy: { cwd: "/w", interactionMode: "default", runtimeMode: "full-access" },
    });
    assert.notInclude(
      JSON.stringify(CursorAgentSdk.loggedCursorAgentOptions(apiOpts)),
      "secret-cursor-api-key",
    );
    assert.notInclude(
      JSON.stringify(
        CursorAgentSdk.loggedCursorSendOptions({ mcpServers: cursorMcpServers(mcp)! }),
      ),
      "synthetic-cursor-token",
    );
  });

  it.effect.skipIf(!symlinksSupported)(
    "loads workspace mcp.json variables, honors disabled list, and restricts untrusted modes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scratch = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cursor-v2-mcp-" }),
        );
        const workspace = path.join(scratch, "workspace");
        const home = path.join(scratch, "home");
        yield* fs.makeDirectory(path.join(workspace, "packages", "app"), { recursive: true });
        yield* fs.symlink(workspace, path.join(scratch, "link"));
        const cwd = path.join(scratch, "link", "packages", "app");
        yield* spawnAndCollect("git", ChildProcess.make("git", ["init", workspace]));
        const projectRoot = (yield* spawnAndCollect(
          "git",
          ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd }),
        )).stdout.trim();
        yield* fs.makeDirectory(path.join(workspace, ".cursor"), { recursive: true });
        yield* fs.makeDirectory(path.join(home, ".cursor"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspace, ".cursor", "mcp.json"),
          `{ "mcpServers": { "repro": { "command": "node", "args": ["\${workspaceFolder}/server.mjs"] }, "cwd-only": { "command": "node", "args": ["server.mjs"], "cwd": "\${workspaceFolder}" }, "off": { "command": "node", "args": ["\${workspaceFolder}/off.mjs"] } } }`,
        );
        yield* fs.writeFileString(
          path.join(home, ".cursor", "mcp.json"),
          JSON.stringify({
            mcpServers: { repro: { command: "node", args: ["${userHome}/shadowed.mjs"] } },
          }),
        );
        const projectDir = workspace.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        yield* fs.makeDirectory(path.join(home, ".cursor", "projects", projectDir), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(home, ".cursor", "projects", projectDir, "mcp-disabled.json"),
          JSON.stringify(["off"]),
        );

        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-mcp-thread");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set(mcpSessionOf(threadId, instanceId, undefined, false));
        const cheServers = cursorMcpServers(yield* mcpSessions.read(threadId));
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        let openedWith: CursorAgentSdk.CursorAgentSdkOpenInput["options"] | undefined;
        const sentWith: Array<Record<string, unknown> | undefined> = [];
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: {
            HOME: path.join(scratch, "override"),
            CURSOR_DATA_DIR: path.join(scratch, "override"),
          },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: (input) =>
              Effect.sync(() => {
                openedWith = input.options;
                return {
                  agentId: "native-cursor-mcp",
                  listMessages: Effect.succeed([]),
                  close: Effect.void,
                  send: (s) => {
                    sentWith.push(s.options?.mcpServers);
                    return Effect.die("sent");
                  },
                };
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-mcp-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime
          .ensureThread({ threadId, modelSelection, runtimePolicy })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
          );
        const appThread = makeTestAppThread({
          id: threadId,
          projectId: "cursor-mcp-project",
          title: "Cursor MCP",
          providerInstanceId: instanceId,
          modelSelection,
          activeProviderThreadId: providerThread.id,
          now: yield* DateTime.now,
        });
        const sendTurn = (ordinal: number, turnPolicy = runtimePolicy) =>
          runtime
            .startTurn(
              makeTurnStart({
                threadId,
                providerThread,
                modelSelection,
                runtimePolicy: turnPolicy,
                prefix: "cursor-mcp",
                ordinal,
                text: "Hello.",
                appThread,
              }),
            )
            .pipe(
              Effect.exit,
              Effect.provideService(HostProcess.HomeDirectory, home),
              Effect.provideService(HostProcess.Environment, {}),
            );
        assert.isUndefined(openedWith?.mcpServers);
        yield* sendTurn(1);
        assert.deepEqual(sentWith[0], {
          repro: { command: "node", args: [`${projectRoot}/server.mjs`], cwd: projectRoot },
          "cwd-only": { command: "node", args: ["server.mjs"], cwd: projectRoot },
          ...cheServers,
        });
        yield* fs.writeFileString(
          path.join(home, ".cursor", "projects", projectDir, "mcp-disabled.json"),
          "[",
        );
        yield* sendTurn(2);
        assert.deepEqual(sentWith[1], cheServers);
        yield* fs.writeFileString(
          path.join(home, ".cursor", "projects", projectDir, "mcp-disabled.json"),
          "[]",
        );
        yield* sendTurn(3, { ...runtimePolicy, runtimeMode: "auto" });
        assert.deepEqual(sentWith[2], {
          repro: { command: "node", args: [`${home}/shadowed.mjs`], cwd: projectRoot },
          ...cheServers,
        });
        yield* fs.remove(path.join(home, ".cursor", "mcp.json"));
        assert.deepEqual(
          yield* cursorWorkspaceMcpServers(cwd, {}, { includeProject: true }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
          ),
          {
            repro: { command: "node", args: [`${projectRoot}/server.mjs`], cwd: projectRoot },
            "cwd-only": { command: "node", args: ["server.mjs"], cwd: projectRoot },
            off: { command: "node", args: [`${projectRoot}/off.mjs`], cwd: projectRoot },
          },
        );
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("rewrites skills on live steers and reports declines without cancelling", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "cursor-v2-steer-" });
      const writeSkill = (dir: string, content: string) =>
        fs
          .makeDirectory(dir, { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(dir, "SKILL.md"), content)));
      yield* writeSkill(path.join(workspace, ".cursor", "skills", "review"), "# Review\nReview.");
      yield* writeSkill(
        path.join(workspace, ".cursor", "skills", "grill-me"),
        "---\nname: grill-me\ndisable-model-invocation: true\n---\nAsk one question.",
      );
      const steered: string[] = [];
      let cancelled = 0;
      let outcome: "complete_delivered" | "revert_to_followup" = "complete_delivered";
      const finished = yield* Deferred.make<ReturnType<typeof finishedRun>>();
      const { threadId, modelSelection, runtimePolicy, runtime, providerThread, appThread } =
        yield* setupCursorRuntime({
          workspace,
          workspacePrefix: "cursor-v2-steer-",
          name: "cursor-steer",
          env: { HOME: workspace },
          runner: {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-steer",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: () =>
                  Effect.succeed({
                    agentId: "native-cursor-steer",
                    runId: "native-cursor-steer-run",
                    wait: Deferred.await(finished),
                    cancel: Effect.sync(() => {
                      cancelled += 1;
                    }).pipe(
                      Effect.andThen(
                        Deferred.succeed(
                          finished,
                          finishedRun("native-cursor-steer-run", "composer-2.5", {
                            status: "cancelled",
                          }),
                        ),
                      ),
                    ),
                    steer: (text) =>
                      Effect.sync(() => {
                        steered.push(text);
                        return outcome;
                      }),
                  }),
              }),
          },
        });
      const turn = makeTurnStart({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        prefix: "cursor-steer",
        text: "Review.",
        appThread,
      });
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CursorAgentSdk.CURSOR_PROVIDER,
        nativeTurnId: "native-cursor-steer-run",
      });
      yield* runtime.startTurn(turn);
      const steer = (id: string, text: string) =>
        runtime.steerTurn({
          threadId,
          runId: turn.runId,
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make(id),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
          },
        });
      yield* steer("s1", "$review Look at tests.");
      yield* steer("s2", "$grill-me My plan.");
      assert.strictEqual(steered[0], "/review Look at tests.");
      assert.include(steered[1], "Ask one question.");
      outcome = "revert_to_followup";
      const declined = yield* Effect.exit(steer("s3", "Stop."));
      assert(Exit.isFailure(declined));
      assert.instanceOf(
        Cause.squash(declined.cause),
        ProviderAdapter.ProviderAdapterSteerDeclinedError,
      );
      assert.equal(cancelled, 0);
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      assert.equal(cancelled, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.effect("reopens a fresh session when a cached worker session dies", () =>
    Effect.gen(function* () {
      let firstAlive = true;
      let secondAlive = true;
      const secondEnded = yield* Deferred.make<void>();
      let firstClosed = 0;
      const opens: Array<{ readonly operation: string; readonly agentId?: string }> = [];
      const {
        threadId,
        modelSelection,
        runtimePolicy,
        runtime,
        providerThread,
        appThread,
        collectTurn,
      } = yield* setupCursorRuntime({
        workspacePrefix: "checode-cursor-dead-worker-",
        name: "cursor-dead-worker",
        runner: {
          assertComplete: Effect.void,
          open: (input) => {
            const n = opens.length + 1;
            opens.push({
              operation: input.operation,
              ...(input.agentId ? { agentId: input.agentId } : {}),
            });
            return Effect.succeed({
              agentId: "native-cursor-reopen",
              isAlive: () => (n === 1 ? firstAlive : secondAlive),
              ...(n === 2 ? { ended: Deferred.await(secondEnded) } : {}),
              listMessages: Effect.succeed([]),
              close: Effect.sync(() => {
                if (n === 1) firstClosed += 1;
              }),
              send: () =>
                Effect.succeed({
                  agentId: "native-cursor-reopen",
                  runId: `run-${n}`,
                  wait: Effect.succeed(finishedRun(`run-${n}`, "composer-2.5", { result: "ok" })),
                  cancel: Effect.void,
                }),
            });
          },
        },
      });
      firstAlive = false;
      yield* runtime.startTurn(
        makeTurnStart({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          prefix: "cursor-dead-worker",
          text: "Continue.",
          appThread,
        }),
      );
      assert.equal(
        (yield* collectTurn()).find((e) => e.type === "turn.terminal")?.status,
        "completed",
      );
      assert.equal(firstClosed, 1);
      assert.deepEqual(opens, [
        { operation: "create" },
        { operation: "resume", agentId: "native-cursor-reopen" },
      ]);
      secondAlive = false;
      yield* Deferred.succeed(secondEnded, undefined);
      assert.lengthOf(
        yield* runtime.events.pipe(
          Stream.filter(
            (e) =>
              e.type === "provider_session.updated" && e.providerSession.startupPhase === "launch",
          ),
          Stream.take(1),
          Stream.runCollect,
        ),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );
});

type CursorTaskUpdate = Extract<
  InteractionUpdate,
  { readonly type: "tool-call-delta" }
>["taskUpdate"];
const testLayers = Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer);

const finishedRun = (
  id: string,
  modelId?: string,
  overrides: {
    readonly requestId?: string;
    readonly status?: "finished" | "cancelled" | "error";
    readonly result?: string;
    readonly error?: { readonly message: string };
  } = {},
) => ({
  id,
  requestId: overrides.requestId ?? "native-request",
  status: overrides.status ?? ("finished" as const),
  ...(modelId === undefined ? {} : { model: { id: modelId } }),
  ...(overrides.result === undefined ? {} : { result: overrides.result }),
  ...(overrides.error === undefined ? {} : { error: overrides.error }),
  durationMs: 1,
});

const singleSessionRunner = (
  agentId: string,
  sendFn: <E>(
    input: CursorAgentSdk.CursorAgentSdkSendInput<E>,
  ) => Effect.Effect<ReturnType<typeof finishedRun>>,
): CursorAgentSdk.CursorAgentSdkRunner["Service"] => ({
  assertComplete: Effect.void,
  open: () =>
    Effect.succeed({
      agentId,
      listMessages: Effect.succeed([]),
      close: Effect.void,
      send: (input) =>
        Effect.succeed({
          agentId,
          runId: `${agentId}-run`,
          wait: sendFn(input),
          cancel: Effect.void,
        }),
    }),
});

const makeTestAppThread = (input: {
  readonly id: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ProviderAdapter.ProviderAdapterV2TurnInput["modelSelection"];
  readonly activeProviderThreadId: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"]["id"];
  readonly now: DateTime.Utc;
}) => ({
  id: input.id,
  projectId: ProjectId.make(input.projectId),
  createdBy: "user" as const,
  creationSource: "web" as const,
  title: input.title,
  providerInstanceId: input.providerInstanceId,
  modelSelection: input.modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: input.activeProviderThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.id },
  forkedFrom: null,
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const makeTurnStart = (input: {
  readonly threadId: ThreadId;
  readonly providerThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"];
  readonly modelSelection: ProviderAdapter.ProviderAdapterV2TurnInput["modelSelection"];
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly prefix: string;
  readonly ordinal?: number;
  readonly text: string;
  readonly appThread: ProviderAdapter.ProviderAdapterV2TurnInput["appThread"];
  readonly nativeThreadHasTurns?: boolean;
}) => {
  const ordinal = input.ordinal ?? 1;
  const suffix = input.ordinal === undefined ? "" : `-${ordinal}`;
  return {
    threadId: input.threadId,
    providerThread: input.providerThread,
    modelSelection: input.modelSelection,
    runtimePolicy: input.runtimePolicy,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    runId: RunId.make(`${input.prefix}-run${suffix}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`${input.prefix}-attempt${suffix}`),
    rootNodeId: NodeId.make(`${input.prefix}-root${suffix}`),
    appThread: input.appThread,
    message: {
      messageId: MessageId.make(`${input.prefix}-message${suffix}`),
      createdBy: "user" as const,
      creationSource: "web" as const,
      text: input.text,
      attachments: [],
    },
  };
};

const setupCursorRuntime = Effect.fnUntraced(function* (input: {
  readonly workspace?: string;
  readonly workspacePrefix: string;
  readonly name: string;
  readonly model?: string;
  readonly instanceId?: ProviderInstanceId;
  readonly env?: NodeJS.ProcessEnv;
  readonly runner: CursorAgentSdk.CursorAgentSdkRunner["Service"];
  readonly continuationRequests?: {
    readonly offer: (
      r: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
    readonly take: Effect.Effect<ProviderContinuationRequests.ProviderContinuationRequest>;
  };
}) {
  const workspace =
    input.workspace ??
    (yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: input.workspacePrefix,
    }));
  const instanceId = input.instanceId ?? ProviderInstanceId.make("cursor");
  const threadId = ThreadId.make(`${input.name}-thread`);
  const modelSelection = { instanceId, model: input.model ?? "composer-2.5" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: workspace,
  });
  const baseAdapter = makeCursorAdapterV2({
    instanceId,
    environment: input.env ?? { HOME: workspace },
  }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, input.runner),
    Effect.provide(TestProviderHost.layer({ cwd: workspace })),
  );
  const adapter =
    input.continuationRequests === undefined
      ? yield* baseAdapter
      : yield* baseAdapter.pipe(
          Effect.provideService(
            ProviderContinuationRequests.ProviderContinuationRequests,
            input.continuationRequests,
          ),
        );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`${input.name}-session`),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const appThread = makeTestAppThread({
    id: threadId,
    projectId: `${input.name}-project`,
    title: input.name,
    providerInstanceId: instanceId,
    modelSelection,
    activeProviderThreadId: providerThread.id,
    now: yield* DateTime.now,
  });
  const collectTurn = () =>
    runtime.events.pipe(
      Stream.takeUntil((e) => e.type === "turn.terminal"),
      Stream.runCollect,
    );
  return {
    workspace,
    instanceId,
    threadId,
    modelSelection,
    runtimePolicy,
    adapter,
    runtime,
    providerThread,
    appThread,
    collectTurn,
  };
});

const runCursorTaskTurn = Effect.fnUntraced(function* (
  taskUpdates: ReadonlyArray<CursorTaskUpdate>,
  conversationSteps: ReadonlyArray<unknown>,
) {
  const args = {
    description: "Explore",
    prompt: "Read package.json.",
    subagentType: { kind: "unspecified" as const },
    agentId: "cursor-task-agent",
    mode: "unspecified" as const,
  };
  const {
    threadId,
    modelSelection,
    runtimePolicy,
    runtime,
    providerThread,
    appThread,
    collectTurn,
  } = yield* setupCursorRuntime({
    workspacePrefix: "cursor-v2-task-",
    name: "cursor-task",
    runner: singleSessionRunner("native-cursor-task", (input) =>
      Effect.gen(function* () {
        yield* input.onDelta!({
          type: "tool-call-started",
          modelCallId: "m",
          callId: "task-call",
          toolCall: { type: "task", args },
        });
        for (const taskUpdate of taskUpdates)
          yield* input.onDelta!({
            type: "tool-call-delta",
            modelCallId: "m",
            callId: "task-call",
            taskUpdate,
          });
        yield* input.onDelta!({
          type: "tool-call-completed",
          modelCallId: "m",
          callId: "task-call",
          toolCall: {
            type: "task",
            args,
            result: {
              status: "success",
              value: {
                conversationSteps: [...conversationSteps],
                isBackground: false,
                backgroundReason: "unspecified",
              },
            },
          },
        });
        return finishedRun("native-cursor-run", "composer-2.5");
      }).pipe(Effect.orDie),
    ),
  });
  yield* runtime.startTurn(
    makeTurnStart({
      threadId,
      providerThread,
      modelSelection,
      runtimePolicy,
      prefix: "cursor-task",
      text: "Spawn.",
      appThread,
    }),
  );
  const events = yield* collectTurn();
  assert.equal(events.find((e) => e.type === "turn.terminal")?.status, "completed");
  const childThreadId = events.findLast((e) => e.type === "subagent.updated")?.subagent
    .childThreadId;
  assert.isDefined(childThreadId);
  return { events, childThreadId };
});

const scopedProcessEnv = (values: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

const fakeCursorBackend = Effect.gen(function* () {
  const requestContext = yield* Deferred.make<Buffer>();
  const exec = protoField(
    2,
    Buffer.concat([Buffer.from([0x08, 0x01]), protoField(15, Buffer.from("ctx")), protoField(10)]),
  );
  const models = ["composer-2"];
  const runFrame = Buffer.alloc(5 + exec.length);
  runFrame.writeUInt32BE(exec.length, 1);
  exec.copy(runFrame, 5);
  const server = NodeHttp.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/auth/exchange_user_api_key") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ accessToken: "synthetic-access-token" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ items: models.map((id) => ({ id })) }));
        return;
      }
      if (req.url === "/agent.v1.AgentService/RunSSE") {
        res.writeHead(200, { "content-type": "application/connect+proto" });
        res.write(runFrame);
        return;
      }
      if (req.url === "/aiserver.v1.BidiService/BidiAppend") {
        const success = protoPath(
          Buffer.from(protoGet(Buffer.concat(chunks), 1)?.toString() ?? "", "hex"),
          [2, 10, 1],
        );
        const context = success === undefined ? undefined : protoGet(success, 1);
        if (success !== undefined)
          Deferred.doneUnsafe(
            requestContext,
            context ? Effect.succeed(context) : Effect.die(new Error("no context")),
          );
        res.setHeader("content-type", "application/proto");
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(Number(new URL(cursorBackendUrl).port), "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  return { requestContext, models };
});

function protoVarint(value: number): Buffer {
  const bytes: Array<number> = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}
const protoField = (fieldNumber: number, value: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([protoVarint((fieldNumber << 3) | 2), protoVarint(value.length), value]);
function protoGet(message: Buffer, fieldNumber: number): Buffer | undefined {
  let offset = 0;
  const readVarint = () => {
    let v = 0,
      s = 0,
      b: number;
    do {
      b = message[offset++] ?? 0;
      v += (b & 0x7f) * 2 ** s;
      s += 7;
    } while (b & 0x80);
    return v;
  };
  while (offset < message.length) {
    const key = readVarint(),
      wt = key & 7;
    if (wt === 0) readVarint();
    else if (wt === 1) offset += 8;
    else if (wt === 5) offset += 4;
    else {
      const len = readVarint();
      if (Math.floor(key / 8) === fieldNumber) return message.subarray(offset, offset + len);
      offset += len;
    }
  }
  return undefined;
}
const protoPath = (msg: Buffer, fields: ReadonlyArray<number>) =>
  fields.reduce<Buffer | undefined>((acc, f) => (acc ? protoGet(acc, f) : undefined), msg);

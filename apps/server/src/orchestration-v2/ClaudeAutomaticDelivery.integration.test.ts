import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@cheche/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const sessionId = "automatic-delivery-session";
const settings = Schema.decodeSync(ClaudeSettings)({});
const refusal =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const statusIds = ["status-1", "status-2", "status-3", "status-4"];
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};
const layerBase = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);
const frame = (value: unknown): SDKMessage => value as SDKMessage;
const result = (uuid: string, extra?: Record<string, unknown>) =>
  frame({
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: "completed",
    permission_denials: [],
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    ...extra,
  });
const batch = frame({
  type: "assistant",
  uuid: "batch",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    id: "tool-batch",
    role: "assistant",
    type: "message",
    model: modelSelection.model,
    content: [
      { type: "tool_use", id: "build", name: "Bash", input: { command: "make" } },
      ...statusIds.map((id) => ({
        type: "tool_use",
        id,
        name: "mcp__che-code__task_status",
        input: { taskId: id },
      })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
const toolResult = (id: string, cancelled: boolean) =>
  frame({
    type: "user",
    uuid: `result-${id}`,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: cancelled,
          content: cancelled ? refusal : id === "build" ? "build OK" : "Task completed normally",
        },
      ],
    },
    ...(cancelled ? { tool_result_meta: [{ id, non_execution_kind: "cancelled" }] } : {}),
  });

const makeClaudeAdapter = (options: {
  readonly cwd: string;
  readonly onOpen: (queue: Queue.Queue<SDKMessage, Cause.Done>) => void;
  readonly messages?: (queue: Queue.Queue<SDKMessage, Cause.Done>) => Stream.Stream<SDKMessage>;
  readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
  readonly interrupt?: (queue: Queue.Queue<SDKMessage, Cause.Done>) => Effect.Effect<void>;
  readonly close?: (queue: Queue.Queue<SDKMessage, Cause.Done>) => Effect.Effect<void>;
  readonly continuationRequests?: Parameters<
    typeof ClaudeAdapterV2.makeClaudeAdapterV2
  >[0]["continuationRequests"];
}) =>
  Effect.gen(function* () {
    return yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: options.cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      ...(options.continuationRequests === undefined
        ? {}
        : { continuationRequests: options.continuationRequests }),
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.gen(function* () {
            const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
            options.onOpen(sdkMessages);
            return {
              messages: (options.messages ?? Stream.fromQueue)(sdkMessages),
              offer: options.offer ?? (() => Effect.void),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die(new Error("unexpected MCP resource read")),
              callMcpTool: () => Effect.die(new Error("unexpected MCP tool call")),
              mcpAuthenticate: () => Effect.die(new Error("unexpected MCP sign-in")),
              mcpSubmitOAuthCallbackUrl: () => Effect.die(new Error("unexpected MCP sign-in")),
              reconnectMcpServer: () => Effect.die(new Error("unexpected MCP reconnect")),
              listPermissionRules: Effect.die(new Error("unexpected permission rules read")),
              stopTask: () => Effect.void,
              interrupt:
                options.interrupt === undefined ? Effect.void : options.interrupt(sdkMessages),
              close: options.close === undefined ? Effect.void : options.close(sdkMessages),
            };
          }),
        forkSession: () => Effect.die(new Error("unused")),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
  });

const watchEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    return yield* (yield* Orchestrator.OrchestratorV2).streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

const startFirstTurn = (threadId: ThreadId, cwd: string, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${threadId}`),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* watchEvent(
      (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("first"),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
  });

it.effect.each(["child completion", "user steering"] as const)(
  "delivers %s without Claude cancelling the pending tool calls in its batch",
  (delivery) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("claude-automatic-delivery");
      let sdkMessages!: Queue.Queue<SDKMessage, Cause.Done>;
      const offers: SDKUserMessage[] = [];
      // @effect-diagnostics-next-line abortControllerInEffect:off - The fake SDK interrupts its batch independently of the test fiber.
      const batchAbort = new AbortController();
      const adapter = yield* makeClaudeAdapter({
        cwd,
        onOpen: (queue) => (sdkMessages = queue),
        offer: (message) =>
          Effect.sync(() => {
            offers.push(message);
            if (message.priority === "now") batchAbort.abort({ kind: "interrupt" });
          }),
        interrupt: () => Effect.die(new Error("automatic delivery must never interrupt")),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:automatic-delivery");
        yield* startFirstTurn(threadId, cwd, "Build and check all four tasks.");
        const pending = yield* watchEvent(
          (e) => e.type === "turn-item.updated" && e.payload.nativeItemRef?.nativeId === "status-4",
        );
        yield* Queue.offer(sdkMessages, batch);
        yield* Fiber.join(pending);
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const messageId = MessageId.make("automatic-notice");
        if (delivery === "child completion") {
          const taskId = NodeId.make("completed-child");
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("cohort"),
                type: "run.updated",
                threadId,
                runId: parent.id,
                occurredAt: now,
                payload: {
                  ...parent,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: { generation: 1, messageId, taskIds: [taskId] },
                  },
                },
              },
              {
                id: EventId.make("child"),
                type: "subagent.updated",
                threadId,
                runId: parent.id,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId,
                  runId: parent.id,
                  parentNodeId: parent.rootNodeId!,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Work",
                  title: "Child",
                  model: null,
                  completionWake: "always",
                  completionDelivery: { state: "claimed", observedByRunId: null },
                  status: "completed",
                  result: "done",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          const cmd = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("completion"),
            threadId,
            messageId,
            text: "Child completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" as const },
            createdBy: "agent" as const,
            creationSource: "server" as const,
            delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
          };
          yield* orchestrator.dispatch(cmd);
          yield* orchestrator.dispatch(cmd);
          yield* orchestrator.recoverDelegatedTasks;
        } else {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId,
            text: "Change direction.",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: parent.id },
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* worker.drain();
        assert.deepEqual(
          [batchAbort.signal.aborted, offers.length, offers[1]?.priority],
          [false, 2, "next"],
        );
        const finished = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === parent.id &&
            e.payload.status === "completed",
        );
        yield* Queue.offerAll(sdkMessages, [
          toolResult("build", false),
          ...statusIds.map((id) => toolResult(id, batchAbort.signal.aborted)),
          result(
            "completed",
            delivery === "child completion" ? { user_message_uuid: offers[1]!.uuid } : undefined,
          ),
        ]);
        yield* Fiber.join(finished);
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        const reads = after.turnItems.filter((i) =>
          statusIds.includes(i.nativeItemRef?.nativeId ?? ""),
        );
        assert.lengthOf(reads, 4);
        assert.isTrue(
          reads.every((r) => r.status === "completed" && r.toolNonExecutionKind === undefined),
        );
        if (delivery === "child completion") {
          assert.deepEqual(
            [after.runs.length, after.subagents[0]?.completionDelivery?.state],
            [1, "delivered"],
          );
        }
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.lengthOf(offers, 2);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-automatic-delivery" },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(layerBase)),
);

it.effect("offers a continuation for a later wake after a queued continuation is cancelled", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-cancelled-continuation");
    let sdkMessages!: Queue.Queue<SDKMessage, Cause.Done>;
    const processed = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
    const offerAndWait = Effect.fnUntraced(function* (message: SDKMessage) {
      const done = yield* Deferred.make<void>();
      processed.set(message, done);
      yield* Queue.offer(sdkMessages, message);
      yield* Deferred.await(done);
    });
    const continuations: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
    const services = yield* Effect.context<Effect.Services<ReturnType<typeof makeClaudeAdapter>>>();
    const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const adapter = yield* makeClaudeAdapter({
          cwd,
          onOpen: (queue) => (sdkMessages = queue),
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => continuations.push(request)).pipe(
                Effect.andThen(requests.offer(request)),
              ),
          },
          messages: (queue) =>
            Stream.fromQueue(queue).pipe(
              Stream.flatMap((message) =>
                Stream.make(message).pipe(
                  Stream.concat(
                    Stream.fromEffect(
                      Effect.suspend(() => {
                        const done = processed.get(message);
                        return done === undefined ? Effect.void : Deferred.succeed(done, undefined);
                      }),
                    ).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
        }).pipe(Effect.provideContext(services));
        return [adapter];
      }),
    );
    const taskStarted = (taskId: string) =>
      frame({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        tool_use_id: `tool-${taskId}`,
        description: "Build",
        is_backgrounded: true,
        task_type: "local_bash",
        uuid: `s-${taskId}`,
        session_id: sessionId,
      });
    const taskNote = (taskId: string) =>
      frame({
        type: "system",
        subtype: "task_notification",
        task_id: taskId,
        tool_use_id: `tool-${taskId}`,
        status: "completed",
        output_file: `/tmp/${taskId}.out`,
        summary: `${taskId} done`,
        uuid: `n-${taskId}`,
        session_id: sessionId,
      });
    const wakeMsg = (uuid: string) =>
      frame({
        type: "assistant",
        uuid,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: {
          id: `m-${uuid}`,
          role: "assistant",
          type: "message",
          model: modelSelection.model,
          content: [{ type: "text", text: `Done (${uuid}).` }],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:cancelled-continuation");
      const bgTurn = Effect.fnUntraced(function* (id: string, taskId: string) {
        const running = yield* watchEvent(
          (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
        );
        const done = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === id &&
            e.payload.status === "completed",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: "Run build.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* Queue.offerAll(sdkMessages, [taskStarted(taskId), result(`res-${id}`)]);
        yield* Fiber.join(done);
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make(`project:${threadId}`),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* bgTurn("first-bg", "build-1");
      const queued = yield* watchEvent(
        (e) => e.type === "run.created" && e.payload.status === "queued",
      );
      yield* offerAndWait(taskNote("build-1"));
      yield* offerAndWait(wakeMsg("wake-1"));
      yield* Fiber.join(queued);
      const contRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (r) => r.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: contRun.id,
      });
      yield* offerAndWait(result("wake-1-result"));
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      yield* bgTurn("second-bg", "build-2");
      yield* worker.drain();
      const isSecondCont = (e: OrchestrationV2DomainEvent) =>
        (e.type === "run.created" || e.type === "run.updated") &&
        e.payload.userMessageId !== "first-bg" &&
        e.payload.userMessageId !== "second-bg";
      const secondCreated = yield* watchEvent(
        (e) => e.type === "run.created" && e.payload.status === "starting" && isSecondCont(e),
      );
      const secondRunning = yield* watchEvent(
        (e) => e.type === "run.updated" && e.payload.status === "running" && isSecondCont(e),
      );
      yield* offerAndWait(taskNote("build-2"));
      yield* offerAndWait(wakeMsg("wake-2"));
      assert.lengthOf(continuations, 2);
      yield* Fiber.join(secondCreated);
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      const secondCont = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (r) => r.status === "running",
      )!;
      const secondDone = yield* watchEvent(
        (e) =>
          e.type === "run.updated" &&
          e.payload.id === secondCont.id &&
          e.payload.status === "completed",
      );
      yield* offerAndWait(result("wake-2-result"));
      yield* Fiber.join(secondDone);
      yield* worker.drain();
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((i) =>
          i.runId === secondCont.id && i.type === "assistant_message" ? [i.text] : [],
        ),
        ["Done (wake-2)."],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-cancelled-continuation" },
          registry,
          { runEffectWorker: false, runContinuationWorker: true },
        ),
      ),
    );
  }).pipe(Effect.provide(layerBase)),
);

it.effect.each(["Claude cancels it twice", "the Claude process exits"] as const)(
  "handles an unread steer when %s",
  (outcome) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("claude-unread-steer");
      let sdkMessages!: Queue.Queue<SDKMessage, Cause.Done>;
      const offers: SDKUserMessage[] = [];
      const adapter = yield* makeClaudeAdapter({
        cwd,
        onOpen: (queue) => (sdkMessages = queue),
        offer: (message) => Effect.sync(() => void offers.push(message)),
        interrupt: Queue.shutdown,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:unread-steer");
        const steerId = MessageId.make("steer");
        const answer = (offer: SDKUserMessage) =>
          Queue.offer(sdkMessages, result(`res-${offer.uuid}`, { user_message_uuid: offer.uuid }));
        const cancel = (offer: SDKUserMessage) =>
          Queue.offer(
            sdkMessages,
            frame({
              type: "command_lifecycle",
              command_uuid: offer.uuid,
              state: "cancelled",
              uuid: `c-${offer.uuid}`,
              session_id: sessionId,
            }),
          );
        const send = (
          id: string,
          dispatchMode:
            | { readonly type: "queue_after_active" }
            | { readonly type: "steer_active"; readonly targetRunId: RunId },
          model?: string,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: `Message ${id}`,
            attachments: [],
            ...(model === undefined ? {} : { modelSelection: { ...modelSelection, model } }),
            dispatchMode,
            createdBy: "user",
            creationSource: "web",
          });
        const queued = Effect.map(orchestrator.getThreadProjection(threadId), (p) =>
          p.runs
            .filter((r) => r.status === "queued")
            .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal)),
        );
        yield* startFirstTurn(threadId, cwd, "Message first");
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* send("before", { type: "queue_after_active" });
        const unread = yield* watchEvent(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.type === "user_message" &&
            e.payload.messageId === steerId &&
            e.payload.status === "pending",
        );
        yield* send("steer", { type: "steer_active", targetRunId: parent.id });
        yield* worker.drain();
        yield* Fiber.join(unread);
        yield* send("after", { type: "queue_after_active" }, "claude-opus-4-1");
        assert.deepEqual(
          offers.map((o) => o.priority),
          [undefined, "next"],
        );

        if (outcome === "Claude cancels it twice") {
          const ended = yield* watchEvent(
            (e) =>
              e.type === "run.updated" &&
              e.payload.id === parent.id &&
              e.payload.status === "completed",
          );
          const nextStarting = yield* watchEvent(
            (e) =>
              e.type === "run.updated" &&
              e.payload.id !== parent.id &&
              e.payload.status === "starting",
          );
          const nextRunning = yield* watchEvent(
            (e) =>
              e.type === "provider-turn.updated" &&
              e.payload.status === "running" &&
              e.payload.runAttemptId !== parent.activeAttemptId,
          );
          yield* answer(offers[0]!);
          yield* cancel(offers[1]!);
          yield* Fiber.join(ended);
          yield* worker.drain();
          yield* Fiber.join(nextStarting);
          yield* worker.drain();
          yield* Fiber.join(nextRunning);
          const behind = yield* queued;
          assert.deepEqual(
            behind.map((r) => r.userMessageId),
            [steerId, MessageId.make("after")],
          );
          const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (r) => r.userMessageId === "before",
          )!;
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote"),
            threadId,
            queuedRunId: behind[0]!.id,
            targetRunId: before.id,
          });
          yield* worker.drain();
          const beforeEnded = yield* watchEvent(
            (e) =>
              e.type === "run.updated" &&
              e.payload.id === before.id &&
              e.payload.status === "completed",
          );
          const steerStarting = yield* watchEvent(
            (e) =>
              e.type === "run.updated" &&
              e.payload.userMessageId === steerId &&
              e.payload.status === "starting",
          );
          yield* answer(offers[2]!);
          yield* cancel(offers[3]!);
          yield* Fiber.join(beforeEnded);
          yield* worker.drain();
          yield* Fiber.join(steerStarting);
          yield* worker.drain();
          assert.deepEqual(
            (yield* queued).map((r) => [r.userMessageId, r.queueHeld === true]),
            [[MessageId.make("after"), false]],
          );
          assert.include(JSON.stringify(offers[4]?.message.content ?? null), "Message steer");
          return;
        }
        const requeued = yield* watchEvent(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === steerId &&
            e.payload.status === "queued",
        );
        yield* Queue.shutdown(sdkMessages);
        yield* Fiber.join(requeued);
        yield* worker.drain();
        assert.deepEqual(
          (yield* queued).map((r) => [r.userMessageId, r.queueHeld === true]),
          [
            [MessageId.make("before"), true],
            [steerId, true],
            [MessageId.make("after"), true],
          ],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-unread-steer" },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(layerBase)),
);

const exitWhileIdle = (awaited: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("claude-idle-exit-awaited-task");
      let firstProcess!: Queue.Queue<SDKMessage, Cause.Done>;
      const offers: SDKUserMessage[] = [];
      const taskId = "b8sleep180";
      const registry = Layer.unwrap(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeAdapter({
            cwd,
            continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
            onOpen: (queue) => (firstProcess = queue),
            offer: (message) => Effect.sync(() => void offers.push(message)),
            close: Queue.shutdown,
          });
          return ProviderAdapterRegistry.layerSingle(adapter);
        }),
      ).pipe(Layer.provide(layerBase));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread:idle-exit-awaited-task");
        yield* startFirstTurn(threadId, cwd, "Sleep 180 seconds in the background.");
        const rostered = yield* watchEvent(
          (e) =>
            e.type === "provider-thread.updated" &&
            e.payload.pendingBackgroundTasks?.some((t) => t.taskId === taskId) === true,
        );
        yield* Queue.offer(
          firstProcess,
          frame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: taskId, task_type: "local_bash", description: "sleep 180" }],
            uuid: "roster",
            session_id: sessionId,
          }),
        );
        yield* Fiber.join(rostered);
        if (awaited) {
          const pt = (yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]))
            .providerThreads[0]!;
          const runtime = yield* sessions.get(pt.providerSessionId!);
          if (Option.isNone(runtime) || runtime.value.awaitBackgroundTasks === undefined)
            return yield* Effect.die(new Error("Claude runtime must accept waits"));
          const awaitedRoster = yield* watchEvent(
            (e) =>
              e.type === "provider-thread.updated" &&
              e.payload.pendingBackgroundTasks?.some((t) => t.awaited === true) === true,
          );
          yield* runtime.value.awaitBackgroundTasks({
            providerThread: pt,
            taskIds: [taskId],
            awaited: true,
          });
          yield* Fiber.join(awaitedRoster);
        }
        const settled = yield* watchEvent(
          (e) => e.type === "run.updated" && e.payload.status === "completed",
        );
        yield* Queue.offer(firstProcess, result("waiting-on-sleep"));
        yield* Fiber.join(settled);
        yield* worker.drain();
        const firstRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const recorded = yield* watchEvent((e) => e.type === "run.background-work-cancelled");
        const woken = yield* watchEvent(
          (e) => e.type === "run.updated" && e.payload.id !== firstRun.id,
        );
        yield* Queue.end(firstProcess);
        yield* Fiber.join(recorded);
        yield* worker.drain();
        const afterExit = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterExit.runs
            .find((r) => r.id === firstRun.id)
            ?.restartCancelledBackgroundWork?.map((w) => w.id),
          [taskId],
        );
        assert.equal(
          afterExit.runs.some((r) => r.id !== firstRun.id),
          awaited,
        );
        if (!awaited) return;
        yield* Fiber.join(woken);
        yield* worker.drain();
        assert.lengthOf(offers.slice(1), 1);
        assert.include(JSON.stringify(offers[1]?.message), taskId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-idle-exit-awaited-task" },
            registry,
            { runEffectWorker: false, runContinuationWorker: true },
          ),
        ),
      );
    }).pipe(Effect.provide(layerBase)),
  );

it.effect("wakes the agent when Claude's process exits while it awaits background work", () =>
  exitWhileIdle(true),
);
it.effect("records but does not wake for an unawaited shell lost when Claude's process exits", () =>
  exitWhileIdle(false),
);

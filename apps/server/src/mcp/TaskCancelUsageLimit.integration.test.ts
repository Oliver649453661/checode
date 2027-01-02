import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

type StartedTurn = {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
};

const makeAdapter = (
  cwd: string,
  turns: Array<StartedTurn>,
  interrupt: () => Effect.Effect<void>,
) => {
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.suspend(interrupt),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

const makeLayer = (
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  sweeps: Map<string, Effect.Effect<void>>,
) => {
  const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "task-cancel-usage-limit" },
    layerAdapters,
    { runEffectWorker: false },
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
      ),
    ),
  );
  const layerTest = Layer.merge(
    OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    ),
    layerRecovery,
  ).pipe(
    Layer.provideMerge(layerOrchestration),
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ServerSettings.layerTest(),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  return layerTest;
};

const startParentAndDelegate = Effect.fnUntraced(function* (input: {
  readonly prefix: string;
  readonly projectId: string;
  readonly parentThreadId: string;
  readonly taskPrompt: string;
  readonly otherThreadId?: string;
  readonly interrupt?: () => Effect.Effect<void>;
  readonly registerSweeps?: (sweeps: Map<string, Effect.Effect<void>>) => void;
}) {
  const cwd = yield* checkpointWorkspace(input.prefix);
  const turns: Array<StartedTurn> = [];
  const sweeps = new Map<string, Effect.Effect<void>>();
  const layerTest = makeLayer(
    makeAdapter(cwd, turns, input.interrupt ?? (() => Effect.void)),
    sweeps,
  );
  input.registerSweeps?.(sweeps);
  return { cwd, turns, sweeps, layerTest };
});

const emitTurnTerminal = (
  entry: StartedTurn,
  turn: { readonly id: ProviderTurnId; readonly providerThreadId: ProviderThreadId },
  status: "completed" | "failed" | "interrupted",
  failure: OrchestrationV2ProviderFailure | null,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const terminalEvent: ProviderAdapter.ProviderAdapterV2Event =
      status === "failed"
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: entry.turn.runOrdinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: failure ?? {
              class: "unknown",
              message: "Turn failed.",
              code: null,
              retryable: null,
            },
            threadDisposition: "reusable",
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: entry.turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          };
    yield* Effect.forEach(
      [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status, completedAt: now } as never,
        },
        terminalEvent,
      ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
      (event) => Queue.offer(entry.events, event),
      { discard: true },
    );
  });

const dispatchParentAndChild = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly projectId: ProjectId;
  readonly parentThreadId: ThreadId;
  readonly otherThreadId?: ThreadId;
  readonly taskText: string;
  readonly parentText?: string;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const turnRunning = () =>
    watch((event) => event.type === "provider-turn.updated" && event.payload.status === "running");
  const createThread = (threadId: ThreadId, title: string, key: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(key),
      threadId,
      projectId: input.projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.cwd,
      createdBy: "user",
      creationSource: "web",
    });
  yield* createThread(input.parentThreadId, "Parent", "create-parent");
  if (input.otherThreadId !== undefined) {
    yield* createThread(input.otherThreadId, "Other", "create-other");
  }
  const parentRunning = yield* turnRunning();
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start-parent"),
    threadId: input.parentThreadId,
    messageId: MessageId.make("message:start-parent"),
    text: input.parentText ?? "Delegate a long task",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(parentRunning);
  const parentRun = (yield* orchestrator.getThreadProjection(input.parentThreadId)).runs[0]!;
  const childRunning = yield* turnRunning();
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId: input.parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: input.taskText,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* worker.drain();
  yield* Fiber.join(childRunning);
  const task = (yield* orchestrator.getThreadProjection(input.parentThreadId)).subagents[0]!;
  return { orchestrator, worker, watch, parentRun, task };
});

// A delegated child that fails on a usage limit is armed to continue at the reset.
// Once its parent cancels the task, nothing is waiting for that continuation.
it.effect.each([
  { cancel: "after its limit", cancelStatus: "failed", resumed: false },
  { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
  { cancel: "never", cancelStatus: null, resumed: true },
] as const)(
  "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
  ({ cancel, cancelStatus, resumed }) =>
    Effect.gen(function* () {
      let limitInFlight: Effect.Effect<void> = Effect.void;
      const { cwd, turns, sweeps, layerTest } = yield* startParentAndDelegate({
        prefix: "task-cancel-usage-limit",
        projectId: "project:task-cancel-limit",
        parentThreadId: "thread:task-cancel-limit-parent",
        taskPrompt: "Review the change",
        interrupt: () => limitInFlight,
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
        const { orchestrator, worker, watch, task } = yield* dispatchParentAndChild({
          cwd,
          projectId: ProjectId.make("project:task-cancel-limit"),
          parentThreadId,
          parentText: "Delegate a review",
          taskText: "Review the change",
        });
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-limit"),
          requestNamespace: "provider-session:task-cancel-limit",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-limit",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cancelTask = Effect.gen(function* () {
          const result = yield* service.cancelTask(scope, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          return result.status;
        });

        const now = yield* DateTime.now;
        const childFailed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        const hitLimit = emitTurnTerminal(child, childTurn, "failed", {
          class: "usage_limit",
          message: "Claude usage limit reached.",
          code: null,
          retryable: null,
          resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
        });
        let cancelled: string | null = null;
        if (cancel === "as its limit lands") {
          limitInFlight = hitLimit;
          cancelled = yield* cancelTask;
        } else {
          yield* hitLimit;
        }
        yield* Fiber.join(childFailed);
        yield* worker.drain();

        // The sweep runs every few seconds, so it arms the child before a parent reacts.
        yield* sweep;
        if (cancel === "after its limit") cancelled = yield* cancelTask;
        assert.equal(cancelled, cancelStatus);

        yield* TestClock.adjust("1 minute");
        yield* sweep;
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.messages.flatMap((message) => (message.role === "user" ? [message.text] : [])),
          resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// task_cancel promises to stop the task's queued turns in its child thread. A follow-up the
// parent queued there with che_thread_send is one of them, and a held leftover blocks
// "Turn into project" as unfinished work.
it.effect("task_cancel cancels the follow-up its parent queued in the child", () =>
  Effect.gen(function* () {
    let onInterrupt: Effect.Effect<void> = Effect.void;
    const { cwd, turns, layerTest } = yield* startParentAndDelegate({
      prefix: "task-cancel-queued-follow-up",
      projectId: "project:task-cancel-follow-up",
      parentThreadId: "thread:task-cancel-follow-up-parent",
      taskPrompt: "Run sleep 150",
      interrupt: () => onInterrupt,
    });

    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
      const { orchestrator, worker, task } = yield* dispatchParentAndChild({
        cwd,
        projectId: ProjectId.make("project:task-cancel-follow-up"),
        parentThreadId,
        taskText: "Run sleep 150",
      });
      const childThreadId = task.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      onInterrupt = emitTurnTerminal(child, childTurn, "interrupted", null);

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
        requestNamespace: "provider-session:task-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-follow-up",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const sent = yield* service.sendToThread(scope, {
        threadId: childThreadId,
        message: "Also check the logs",
        mode: "queue",
        clientRequestId: "queue-follow-up",
      });
      yield* worker.drain();
      assert.equal(sent.status, "queued");

      const cancelled = yield* service.cancelTask(scope, {
        taskId: task.id,
        clientRequestId: "cancel-task",
      });
      yield* worker.drain();
      assert.equal(cancelled.status, "cancel_requested");

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(
        childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
        "interrupted",
      );
      const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
      assert.equal(followUp.status, "cancelled");
      assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
    }).pipe(Effect.provide(layerTest));
  }),
);

// A parent whose turn ended while its delegate keeps running, as che_thread_list shows it.
const withListedDelegate = <A, E>(
  check: (input: {
    readonly service: OrchestratorMcpService.OrchestratorMcpService["Service"];
    readonly parentThreadId: ThreadId;
    readonly otherThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly listedTaskId: string;
    readonly scopeOf: (threadId: ThreadId) => McpInvocationScope;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const { cwd, turns, layerTest } = yield* startParentAndDelegate({
      prefix: "task-listed-delegate",
      projectId: "project:task-listed-delegate",
      parentThreadId: "thread:task-listed-delegate-parent",
      taskPrompt: "Run sleep 900",
    });

    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-listed-delegate-parent");
      const otherThreadId = ThreadId.make("thread:task-listed-delegate-other");
      const { orchestrator, worker, watch, parentRun, task } = yield* dispatchParentAndChild({
        cwd,
        projectId: ProjectId.make("project:task-listed-delegate"),
        parentThreadId,
        otherThreadId,
        taskText: "Run sleep 900",
      });
      const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
      const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerTurns[0]!;
      const parentSettled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === parentRun.id &&
          event.payload.status !== "running",
      );
      yield* emitTurnTerminal(parent, parentTurn, "completed", null);
      yield* Fiber.join(parentSettled);
      yield* worker.drain();

      const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:task-listed-delegate"),
        requestNamespace: `provider-session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `provider-session:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const owner = scopeOf(parentThreadId);
      const listed = yield* service.listThreads(owner, { allProjects: true });
      const pending = listed.threads.find(
        (thread) => thread.threadId === parentThreadId,
      )!.pendingBackgroundTasks;
      const row = (pending ?? []).find((entry) => entry.childThreadId === task.childThreadId);
      assert.isDefined(row);

      yield* check({
        service,
        parentThreadId,
        otherThreadId,
        taskId: task.id,
        listedTaskId: row!.taskId,
        scopeOf,
      });
    }).pipe(Effect.provide(layerTest));
  });

// The id che_thread_list shows for a delegate must be one task_status and task_cancel take.
it.effect("task_status takes the id che_thread_list shows for a running delegate", () =>
  withListedDelegate(({ service, parentThreadId, listedTaskId, scopeOf }) =>
    Effect.gen(function* () {
      const status = yield* service
        .taskStatus(scopeOf(parentThreadId), NodeId.make(listedTaskId))
        .pipe(Effect.result);
      assert.isTrue(
        Result.isSuccess(status),
        `task_status rejected the listed id ${listedTaskId}: ${Result.isFailure(status) ? status.failure.message : ""}`,
      );
    }),
  ),
);

// Only the delegating thread can reach its task. Any other thread is told which thread owns it.
it.effect("task_status from another thread names the thread that owns the task", () =>
  withListedDelegate(({ service, parentThreadId, otherThreadId, taskId, scopeOf }) =>
    Effect.gen(function* () {
      const failure = yield* service.taskStatus(scopeOf(otherThreadId), taskId).pipe(Effect.flip);
      assert.equal(failure.code, "task_not_found");
      assert.include(failure.message, parentThreadId);
    }),
  ),
);

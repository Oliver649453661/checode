import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { AgentScope } from "@cheche/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { latestForkReply } from "./ThreadForkService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerDb = SqlitePersistence.layerMemory;
const layerReceiptsTest = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: layerDb, runEffectWorker: false },
  ),
);
const wrapSessions = (
  overrides: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>,
) =>
  Layer.effect(
    ProviderSessionManager.ProviderSessionManagerV2,
    Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (sessions) =>
      ProviderSessionManager.ProviderSessionManagerV2.of({ ...sessions, ...overrides }),
    ),
  ).pipe(Layer.provide(layerHarness));
const wrapOrchestrator = (overrides: Partial<Orchestrator.OrchestratorV2Shape>) =>
  Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
      Orchestrator.OrchestratorV2.of({ ...orchestrator, ...overrides }),
    ),
  ).pipe(Layer.provide(layerHarness));
const layerLegacyImporter = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(
    EventSink.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ),
      ),
    ),
  ),
  Layer.provide(layerDb),
);

const makeServiceLayer = (input: {
  readonly orchestrator: Partial<Orchestrator.OrchestratorV2Shape>;
  readonly sessions?: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>;
  readonly settings?: ReturnType<typeof ServerSettings.layerTest>;
  readonly agentScope?: Layer.Layer<never>;
}) =>
  Layer.fresh(ThreadManagementService.layer).pipe(
    Layer.provide(wrapSessions(input.sessions ?? {})),
    Layer.provide(wrapOrchestrator(input.orchestrator)),
    Layer.provide(input.settings ?? ServerSettings.layerTest()),
    Layer.provide(input.agentScope ?? Layer.succeed(AgentScope, AgentScope.defaultValue())),
    Layer.provideMerge(layerReceiptsTest),
  );

const makeRun = (
  id: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  end: number,
): OrchestrationV2Run =>
  ({
    id,
    ordinal,
    status,
    startedAt: status === "queued" ? null : DateTime.makeUnsafe((end - 1) * 1_000),
    completedAt: status === "completed" ? DateTime.makeUnsafe(end * 1_000) : null,
  }) as unknown as OrchestrationV2Run;

const storedEvent = (
  threadId: ThreadId,
  sequence: number,
  event: object,
): OrchestrationV2StoredEvent =>
  ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect("resolves inherited fork replies across timeline pages", () =>
  Effect.gen(function* () {
    const origin = ThreadId.make("thread:owner");
    const runId = RunId.make("run:inherited");
    const threadId = ThreadId.make("side");
    const before: number[] = [];
    const timeline: Pick<ThreadManagementService.ThreadManagementServiceShape, "getTimelinePage"> =
      {
        getTimelinePage: (_, options) =>
          Effect.sync(() => {
            const latest = options.beforePosition === Infinity;
            before.push(options.beforePosition!);
            const id = TurnItemId.make(latest ? "new" : "reply");
            return {
              totalItems: 2,
              hasMore: !latest,
              hasEarlier: latest,
              items: [
                {
                  position: latest ? 1 : 0,
                  sourceThreadId: origin,
                  sourceItemId: id,
                  visibility: "inherited" as const,
                  item: {
                    id,
                    type: "assistant_message",
                    runId,
                    streaming: latest,
                    status: latest ? "running" : "completed",
                  } as OrchestrationV2ThreadProjection["turnItems"][number],
                },
              ],
            };
          }),
      };
    expect(yield* latestForkReply(timeline, threadId)).toEqual({ sourceThreadId: origin, runId });
    expect(before).toEqual([Infinity, 1]);
  }),
);

it.effect("refuses disabled provider instances unless replaying an accepted command id", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:chokepoint");
    const threadId = ThreadId.make("thread:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const dispatched: Array<string> = [];
    const layer = makeServiceLayer({
      settings: ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
      orchestrator: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              modelSelection: { instanceId, model: "test" },
            },
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      },
    });
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const rejectedId = CommandId.make("command:chokepoint-disabled");
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: rejectedId,
          threadId,
          messageId: MessageId.make("message:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(dispatched).toEqual([]);

      const replayId = CommandId.make("command:chokepoint-replay");
      yield* receipts.insertIfAbsent({
        commandId: replayId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayId,
        threadId,
        messageId: MessageId.make("message:replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "fails a fresh send while a turn runs", running: true, extra: { freshContext: true } },
])("sendToThread with a missing worktree that cannot be recreated $label", ({ running, extra }) => {
  const projectId = ProjectId.make("project:worktree-gone");
  const threadId = ThreadId.make("thread:worktree-gone");
  const dispatched: Array<string> = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.succeed(ThreadWorktreeRestore, {
        markSetupPending: () => Effect.void,
        pendingSetup: () => Effect.undefined,
        setupDone: () => Effect.void,
        runSetupOnce: (_worktreePath, setup) => setup,
        restoreLeased: () => Effect.void,
        restore: () =>
          Effect.fail(
            new WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "che/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    ),
    Layer.provide(
      Layer.effect(
        LegacyV1ThreadImporter.LegacyV1ThreadImporter,
        Effect.map(LegacyV1ThreadImporter.LegacyV1ThreadImporter, (importer) =>
          LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
            ...importer,
            ensureTranscript: () =>
              Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
          }),
        ),
      ).pipe(Layer.provide(layerLegacyImporter)),
    ),
    Layer.provide(wrapSessions({})),
    Layer.provide(
      wrapOrchestrator({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "che/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [{ id: RunId.make("run:wg"), status: "running", activeAttemptId: "attempt:wg" }]
              : [],
            providerTurns: running ? [{ runAttemptId: "attempt:wg", status: "running" }] : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:worktree-gone"),
        messageId: MessageId.make("message:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        ...extra,
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    const steers = running && extra === undefined;
    expect(error._tag).toBe(
      steers ? "ThreadManagementDurableRunProjectionError" : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(steers ? ["message.dispatch"] : []);
  }).pipe(Effect.provide(layerTest));
});

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:wait-restart");
    const threadId = ThreadId.make("thread:wait-restart");
    const runId = RunId.make("run:wait-restart");
    const continuationId = RunId.make("run:wait-restart:2");
    const lastRunId = RunId.make("run:wait-restart:3");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const now = yield* DateTime.now;
    yield* store.apply({
      type: "thread.created",
      id: EventId.make("event:wait-restart:thread"),
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId,
        title: "Restart wait",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const putRun = (
      run: Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "restartContinuationOfRunId">,
      type: "run.created" | "run.updated" = "run.created",
    ) =>
      store.apply({
        type,
        id: EventId.make(`event:wait-restart:${run.id}:${run.status}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${run.id}`),
          rootNodeId: NodeId.make(`node:${run.id}`),
          activeAttemptId: null,
          requestedAt: now,
          startedAt: now,
          completedAt: run.status === "running" ? null : now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    yield* putRun({ id: runId, ordinal: 1, status: "cancelled" });
    const historySize = 10;
    yield* sql`
      WITH RECURSIVE history(ordinal) AS (
        SELECT 2 UNION ALL SELECT ordinal + 1 FROM history WHERE ordinal < ${historySize}
      )
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
        status, requested_at, completed_at, payload_json
      )
      SELECT 'run:wait-history:' || history.ordinal, thread_id, history.ordinal, provider,
        provider_instance_id, provider_thread_id, 'completed', requested_at, completed_at,
        json_set(payload_json, '$.id', 'run:wait-history:' || history.ordinal,
          '$.ordinal', history.ordinal, '$.status', 'completed')
      FROM history CROSS JOIN orchestration_v2_projection_runs WHERE run_id = ${runId}
    `;
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const reads = yield* Queue.unbounded<number>();
    let pending = true;
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
            awaitRestartContinuation: () => Effect.never,
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: (id, fields, filter) =>
              store.getThreadRecords(id, fields, filter).pipe(
                Effect.mapError(
                  (cause) => new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
                ),
                Effect.tap((records) =>
                  Queue.offer(
                    reads,
                    "runs" in records && Array.isArray(records.runs) ? records.runs.length : 0,
                  ),
                ),
              ),
          },
        }),
      ),
    );
    const { queries, trace } = traceSqlRouting();
    const fiber = yield* trace(
      service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const initialRows = yield* Queue.take(reads);
    const continuation = {
      id: continuationId,
      ordinal: historySize + 1,
      restartContinuationOfRunId: runId,
      status: "running",
    } as const;
    yield* putRun(continuation);
    pending = false;
    yield* Queue.offer(
      events,
      storedEvent(threadId, 1, { type: "run.updated", payload: continuation }),
    );
    const continuationRows = yield* Queue.take(reads);
    yield* putRun({ ...continuation, status: "cancelled" }, "run.updated");
    const lastRun = {
      id: lastRunId,
      ordinal: historySize + 3,
      restartContinuationOfRunId: continuationId,
      status: "completed",
    } as const;
    yield* putRun(lastRun);
    yield* Queue.offer(events, storedEvent(threadId, 2, { type: "run.updated", payload: lastRun }));
    const result = yield* Fiber.join(fiber);
    const lastRows = yield* Queue.take(reads);

    expect(result).toMatchObject({ timedOut: false, run: { id: lastRunId, status: "completed" } });
    expect([initialRows, continuationRows, lastRows]).toEqual([1, 2, 3]);
    const statement = queries.find(({ query }) =>
      query.includes("orchestration_v2_projection_runs"),
    );
    expect(statement).toBeDefined();
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement!.query}`, [
      threadId,
      threadId,
      JSON.stringify([runId]),
      threadId,
    ]);
    expect(plan.map(({ detail }) => detail).join("\n")).toMatch(
      /orchestration_v2_projection_runs_restart_continuation_idx/,
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect(
  "waitForThread waits past an ended run for its own delegated work, not queued sends",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:wait-delegated");
      const threadId = ThreadId.make("thread:wait-delegated");
      const runId = RunId.make("run:wait-delegated");
      const queuedRunId = RunId.make("run:wait-queued");
      const wakeRunId = RunId.make("run:wait-wake");
      let subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      let runs: Array<OrchestrationV2Run> = [
        makeRun(runId, 1, "completed", 1),
        makeRun(queuedRunId, 2, "queued", 0),
      ];
      let messages: Array<object> = [{ runId: queuedRunId, role: "user", createdBy: "agent" }];
      let subagents: Array<object> = [];
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(
          makeServiceLayer({
            orchestrator: {
              getThreadEventSequence: () => Effect.succeed(0),
              restartContinuationPending: () => Effect.succeed(false),
              delegatedTaskResultPending: () => Effect.succeed(false),
              streamStoredEventsFrom: (input) =>
                input?.eventType === "subagent.updated"
                  ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(Stream.fromQueue(events)),
                    )
                  : Stream.never,
              getThreadRecords: (_tid, _fields, filter) =>
                Effect.sync(
                  () =>
                    ({
                      thread: { id: threadId, projectId, deletedAt: null },
                      runs,
                      messages: filter?.messageRunIds === undefined ? [] : messages,
                      subagents,
                      providerThreads: [],
                    }) as unknown as OrchestrationV2ThreadProjection,
                ),
            },
          }),
        ),
      );
      const wait = {
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      };
      expect(yield* service.waitForThread(wait)).toMatchObject({
        timedOut: false,
        resultRun: { id: runId, status: "completed" },
      });

      subagents = [{ runId, status: "running" }];
      subscribed = yield* Deferred.make<void>();
      const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      subagents = [{ runId, status: "completed" }];
      runs = [...runs, makeRun(wakeRunId, 3, "completed", 3)];
      messages = [...messages, { runId: wakeRunId, role: "user", delegatedCompletion: {} }];
      yield* Queue.offer(
        events,
        storedEvent(threadId, 1, { type: "subagent.updated", payload: {} }),
      );
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        resultRun: { id: wakeRunId, status: "completed" },
      });
    }),
);

it.effect("a run's delegated work follows its task results into later runs, not a send's", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:wait-attributed");
    const threadId = ThreadId.make("thread:wait-attributed");
    const runId = RunId.make("run:wait-attributed");
    const sendRunId = RunId.make("run:send");
    const sendWakeRunId = RunId.make("run:send-wake");
    let subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let pendingRestartRunId: RunId | undefined;
    const send = (id: RunId) => ({ runId: id, role: "user", createdBy: "agent" });
    const wake = (id: RunId, parentRunId: RunId) => ({
      runId: id,
      role: "user",
      delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
    });
    let runs = [makeRun(runId, 1, "completed", 1), makeRun(sendRunId, 2, "running", 2)];
    let messages: Array<object> = [send(sendRunId), wake(sendRunId, runId)];
    let subagents: Array<object> = [{ runId, status: "completed" }];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: (candidate) =>
              Effect.succeed(candidate.id === pendingRestartRunId),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "subagent.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: (_tid, _fields, filter) =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    messages: filter?.messageRunIds === undefined ? [] : messages,
                    subagents,
                    providerThreads: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          },
        }),
      ),
    );
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 60 * 60 * 1_000,
      untilDelegatedWorkSettled: true,
    };
    const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    runs = [makeRun(runId, 1, "completed", 1), makeRun(sendRunId, 2, "completed", 3)];
    yield* Queue.offer(events, storedEvent(threadId, 1, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(fiber)).toMatchObject({ resultRun: { id: sendRunId } });

    runs = [
      makeRun(runId, 1, "completed", 1),
      makeRun(sendRunId, 2, "completed", 2),
      makeRun(sendWakeRunId, 3, "completed", 3),
    ];
    messages = [send(sendRunId), wake(sendWakeRunId, runId)];
    expect(yield* service.waitForThread({ ...wait, runId: sendRunId })).toMatchObject({
      resultRun: { id: sendRunId },
    });
    runs[1] = { ...runs[1]!, restartContinuationOfRunId: runId };
    expect(yield* service.waitForThread({ ...wait, runId: sendRunId })).toMatchObject({
      resultRun: { id: sendWakeRunId },
    });

    const preparedCutRunId = RunId.make("run:prepared-cut");
    const resumedRunId = RunId.make("run:resumed");
    subscribed = yield* Deferred.make<void>();
    runs = [
      makeRun(runId, 1, "completed", 1),
      makeRun(sendRunId, 2, "completed", 2),
      { ...makeRun(sendWakeRunId, 3, "cancelled", 3), completedAt: DateTime.makeUnsafe(3_000) },
      {
        ...makeRun(preparedCutRunId, 4, "cancelled", 4),
        startedAt: null,
        completedAt: DateTime.makeUnsafe(4_000),
        restartContinuationOfRunId: sendWakeRunId,
      },
    ];
    messages = [send(sendRunId), wake(sendWakeRunId, sendRunId)];
    subagents = [{ runId: sendRunId, status: "completed" }];
    pendingRestartRunId = preparedCutRunId;
    const heldWait = yield* service
      .waitForThread({ ...wait, runId: sendRunId })
      .pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(heldWait));
    pendingRestartRunId = undefined;
    runs = [
      ...runs,
      { ...makeRun(resumedRunId, 5, "completed", 5), restartContinuationOfRunId: preparedCutRunId },
    ];
    yield* Queue.offer(events, storedEvent(threadId, 2, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(heldWait)).toMatchObject({ resultRun: { id: resumedRunId } });
  }),
);

it.effect("waits past a turn that ended without its owed result and accepts submission once", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:owed");
    const threadId = ThreadId.make("thread:owed");
    const runId = RunId.make("run:owed");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const outputSchema = { type: "object", required: ["head"] };
    let runs = [
      { id: runId, ordinal: 1, status: "completed", outputSchema } as unknown as OrchestrationV2Run,
    ];
    const submitted: Array<unknown> = [];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          },
        }),
      ),
    );
    const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
    expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });

    const fiber = yield* service
      .waitForThread({ ...wait, untilOutput: true })
      .pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    runs = [
      ...runs,
      {
        id: RunId.make("run:wake"),
        ordinal: 2,
        status: "running",
      } as unknown as OrchestrationV2Run,
      {
        id: RunId.make("run:queued"),
        ordinal: 3,
        status: "queued",
        outputSchema,
      } as unknown as OrchestrationV2Run,
    ];
    const accepted = yield* service.submitRunOutput({
      threadId,
      commandId: CommandId.make("command:owed"),
      json: '{"head":"abc"}',
    });
    expect(accepted.runId).toBe(runId);
    expect(submitted).toMatchObject([{ type: "run.output.submit", runId, value: { head: "abc" } }]);
    const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
    runs = [
      {
        id: runId,
        ordinal: 1,
        status: "completed",
        outputSchema,
        output,
      } as unknown as OrchestrationV2Run,
      runs[1]!,
      runs[2]!,
    ];
    yield* Queue.offer(
      events,
      storedEvent(threadId, 1, { type: "run.output-submitted", payload: {} }),
    );
    expect(yield* Fiber.join(fiber)).toMatchObject({ timedOut: false, run: { id: runId, output } });
    const again = yield* service
      .submitRunOutput({
        threadId,
        commandId: CommandId.make("command:owed-again"),
        json: '{"head":"def"}',
      })
      .pipe(Effect.flip);
    expect(again.message).toContain("not asked for a result");
  }),
);

it.effect.each(["live", "no-match", "no-match-clear", "no-session"] as const)(
  "marks background work awaited with state %s",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:background-wait");
      const providerThreadId = ProviderThreadId.make("provider-thread:background-wait");
      const providerSessionId = ProviderSessionId.make("provider-session:background-wait");
      const driver = ProviderDriverKind.make("claudeAgent");
      const now = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "tests", kind: "command" }],
        contextUsage: null,
        nativeMetadata: null,
        createdAt: now,
        updatedAt: now,
      };
      const runtime = {
        driver,
        providerSessionId,
        awaitBackgroundTasks: (input: { readonly taskIds: ReadonlyArray<string> }) =>
          Effect.succeed({ matched: input.taskIds.filter((taskId) => taskId === "tests") }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const layer = Layer.merge(
        makeServiceLayer({
          orchestrator: {
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, deletedAt: null, activeProviderThreadId: providerThreadId },
                providerThreads: [providerThread],
              } as unknown as OrchestrationV2ThreadProjection),
          },
          sessions: {
            get: () =>
              Effect.succeed(state === "no-session" ? Option.none() : Option.some(runtime)),
          },
        }),
        ThreadCommandExecutor.layer,
      );
      const result = yield* ThreadManagementService.ThreadManagementService.use((service) =>
        service
          .awaitBackgroundTasks({
            threadId,
            taskIds: state.startsWith("no-match") ? ["finished"] : ["tests", "finished"],
            awaited: state !== "no-match-clear",
          })
          .pipe(Effect.result),
      ).pipe(Effect.provide(layer));
      if (state === "live") {
        expect(result).toMatchObject({ success: { matched: ["tests"], unmatched: ["finished"] } });
      } else if (state === "no-match-clear") {
        expect(result).toMatchObject({ success: { matched: [], unmatched: ["finished"] } });
      } else {
        expect(result).toMatchObject({
          failure: {
            _tag: "ThreadManagementBackgroundWaitError",
            reason: state === "no-session" ? "unavailable" : "unmatched",
          },
        });
      }
    }),
);

it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:settle-after-run");
    const threadId = ThreadId.make("thread:settle-after-run");
    const runId = RunId.make("run:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const runs = [{ id: runId, ordinal: 1, status, userMessageId: MessageId.make("original") }];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      startedAt: null,
    };
    const dispatched: Array<string> = [];
    let raced = false;
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.throughSequence !== undefined
                ? Stream.empty
                : Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  ),
            getThreadRecords: (_tid, _fields, filter) =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs: raced ? [...runs, nextRun] : runs,
                    turnItems: [],
                    messages: [
                      { id: MessageId.make("original"), runId, role: "user" as const },
                      {
                        id: nextRun.userMessageId,
                        runId: followUpId,
                        role: "user" as const,
                        ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      },
                      ...(followUp === "steered-notification"
                        ? [
                            {
                              id: MessageId.make("user-steer"),
                              runId: followUpId,
                              role: "user" as const,
                            },
                          ]
                        : []),
                    ].filter(
                      (message) =>
                        (filter?.messageIds === undefined ||
                          filter.messageIds.includes(message.id)) &&
                        (filter?.messageRunIds === undefined ||
                          filter.messageRunIds.includes(message.runId)) &&
                        (filter?.messageRoles === undefined ||
                          filter.messageRoles.includes(message.role)),
                    ),
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (followUp !== "none" && !raced) {
                  raced = true;
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Thread is still running",
                  });
                }
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          },
        }),
      ),
    );
    const fiber = yield* service
      .settleAfterRun({ projectId, threadId, runId })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      nextRun.status = "completed";
      yield* Queue.offer(
        events,
        storedEvent(threadId, 1, { type: "run.updated", payload: nextRun }),
      );
    }
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

it.effect("settleAfterRun keeps the thread open after a steer read once settle was requested", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:settle-steer");
    const threadId = ThreadId.make("thread:settle-steer");
    const runId = RunId.make("run:settle-steer");
    yield* TestClock.adjust(Duration.millis(60_000));
    const dispatched: Array<string> = [];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: "original" }],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent: "steer",
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          },
        }),
      ),
    );
    yield* service.settleAfterRun({ projectId, threadId, runId });
    expect(dispatched).toEqual([]);
  }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    releaseHangs: false,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a shared process and only detaches this turn",
    others: ["thread:force-stop:other"],
    killed: false,
    releaseHangs: false,
    expected: { outcome: "shared", sharedWithThreadIds: ["thread:force-stop:other"] },
    teardown: ["detach"],
  },
  {
    name: "reports a hanging teardown as releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, releaseHangs, expected, teardown }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    yield* ThreadManagementService.ThreadManagementService.use((service) =>
      Effect.gen(function* () {
        const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(stopping)).toEqual(expected);
        expect(dispatched).toMatchObject([
          { type: "thread.background-work.settle", providerThreadId },
        ]);
        if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
        expect(teardowns).toEqual(teardown);
      }),
    ).pipe(
      Effect.provide(
        makeServiceLayer({
          sessions: {
            isLive: () => Effect.succeed(true),
            otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
            releaseUnlessBusy: () =>
              Effect.sync(() => teardowns.push("release")).pipe(
                Effect.andThen(releaseHangs ? Effect.never : Effect.succeed(true)),
              ),
            detach: () =>
              Effect.sync(() => teardowns.push("detach")).pipe(
                Effect.andThen(Deferred.succeed(tornDown, undefined)),
                Effect.asVoid,
              ),
          },
          orchestrator: {
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, deletedAt: null },
                runs: [
                  { id: runId, ordinal: 1, status: "running", activeAttemptId: "attempt" },
                  { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
                ],
                providerThreads: [
                  { id: providerThreadId, appThreadId: threadId, providerSessionId },
                ],
                providerTurns: [
                  {
                    id: "turn:force-stop",
                    providerThreadId,
                    runAttemptId: "attempt",
                    status: "running",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          },
          agentScope: Layer.succeed(AgentScope, {
            ...AgentScope.defaultValue(),
            kill: () => Effect.succeed(killed),
          }),
        }),
      ),
    );
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:force-stop-superseded");
    let killed = false;
    const error = yield* ThreadManagementService.ThreadManagementService.use((service) =>
      Effect.flip(service.forceStopThread({ threadId, runId: RunId.make("run:stopped") })),
    ).pipe(
      Effect.provide(
        makeServiceLayer({
          orchestrator: {
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, deletedAt: null },
                runs: [
                  { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                  { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
                ],
                providerThreads: [],
                providerTurns: [],
              } as unknown as OrchestrationV2ThreadProjection),
          },
          agentScope: Layer.succeed(AgentScope, {
            ...AgentScope.defaultValue(),
            kill: () => Effect.sync(() => (killed = true)),
          }),
        }),
      ),
    );
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

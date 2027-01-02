import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  VcsProcessExitError,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";

const threadId = ThreadId.make("thread:effect-worker");
const sessionId = ProviderSessionId.make("provider-session:effect-worker");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker");
const runId = RunId.make("run:effect-worker");
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

const makeEffect = (
  id: string,
  request: EffectOutbox.OrchestrationEffectV2["request"],
  now: string,
  workerId = "test-worker",
): EffectOutbox.OrchestrationEffectV2 => ({
  id,
  commandId: CommandId.make(`command:${id}`),
  threadId,
  request,
  status: "running",
  attemptCount: 1,
  availableAt: now,
  leaseOwner: workerId,
  createdAt: now,
  updatedAt: now,
  completedAt: null,
  lastError: null,
});

const layerDb = SqlitePersistence.layerMemory;
const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: layerDb, runEffectWorker: false },
  ),
);
const layerBaseThreads = ThreadManagementService.layer.pipe(
  Layer.provide(layerHarness),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
);
const layerBaseOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
const wrapOutbox = (overrides: Partial<EffectOutbox.EffectOutboxV2Shape>) =>
  Layer.effect(
    EffectOutbox.EffectOutboxV2,
    Effect.map(EffectOutbox.EffectOutboxV2, (outbox) =>
      EffectOutbox.EffectOutboxV2.of({ ...outbox, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseOutbox));

const layerExecutorFor = (input: {
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
}) =>
  Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          ProviderTurnControlService.ProviderTurnControlServiceV2,
          Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) =>
            ProviderTurnControlService.ProviderTurnControlServiceV2.of({
              ...control,
              ...(input.interrupt === undefined ? {} : { interrupt: input.interrupt }),
            }),
          ),
        ).pipe(
          Layer.provide(
            ProviderTurnControlService.layer.pipe(
              Layer.provide(layerHarness),
              Layer.provide(
                ProjectionStore.layer.pipe(
                  Layer.provide(NodeCrypto.layerDigest),
                  Layer.provide(layerDb),
                ),
              ),
              Layer.provide(McpAppModelContext.layerEmpty),
            ),
          ),
        ),
        Layer.succeed(
          ProviderSessionManager.ProviderSessionManagerV2,
          ProviderSessionManager.ProviderSessionManagerV2.of({
            shutdown: Effect.void,
            checkCompatible: () => Effect.void,
            open: () => Effect.die(new Error("unused open")),
            get: () => Effect.succeedNone,
            isLive: () => Effect.succeed(false),
            close: () => Effect.void,
            closeInstance: () => Effect.void,
            release: () => Effect.void,
            detach: () => Effect.void,
            otherWorkingThreads: () => Effect.succeed([]),
            releaseUnlessBusy: () => Effect.succeed(true),
            forgetLoadedProviderThread: () => Effect.void,
            holdForTurnStart: (_input, effect) => effect,
            subscribePromptSuggestion: () => Stream.empty,
          }),
        ),
        Layer.succeed(
          ProviderTurnStartService.ProviderTurnStartServiceV2,
          ProviderTurnStartService.ProviderTurnStartServiceV2.of({
            failStartingRun: () => Effect.void,
            start: () => Effect.void,
          }),
        ),
        Layer.succeed(
          RunFinalizationService.RunFinalizationService,
          RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
        ),
        Layer.succeed(
          CheckpointRollbackService.CheckpointRollbackServiceV2,
          CheckpointRollbackService.CheckpointRollbackServiceV2.of({
            execute: input.rollback ?? (() => Effect.void),
          }),
        ),
        Layer.succeed(
          RuntimeRequestService.RuntimeRequestServiceV2,
          RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
        ),
        Layer.succeed(
          ThreadTitleRegenerationService.ThreadTitleRegenerationService,
          ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
            execute: () => Effect.void,
          }),
        ),
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
            ThreadManagementService.ThreadManagementService.of({ ...threads, ...input.threads }),
          ),
        ).pipe(Layer.provide(layerBaseThreads)),
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDb)),
        ProjectionMaintenance.layer.pipe(Layer.provide(layerDb)),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );

it.effect.each([
  { unresponsive: false, dispatched: ["thread.background-work.settle"] },
  { unresponsive: true, dispatched: ["thread.interrupt.unresponsive"] },
])(
  "interrupt routes lost turns to settle and unresponsive turns to flag ($unresponsive)",
  ({ unresponsive, dispatched }) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
        executor.execute(
          makeEffect(
            "effect:interrupt",
            {
              type: "provider-turn.interrupt",
              providerSessionId: sessionId,
              providerThreadId,
              providerTurnId,
            },
            now,
          ),
        ),
      ).pipe(
        Effect.provide(
          layerExecutorFor({
            interrupt: () =>
              new ProviderTurnControlService.ProviderTurnControlError({
                threadId,
                operation: "interrupt",
                providerTurnId,
                ...(unresponsive ? { unresponsive } : {}),
                cause: unresponsive ? "Timed out." : "Provider turn is not active.",
              }),
            threads: {
              dispatch: (command) =>
                Ref.update(events, (current) => [...current, command.type]).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] }),
                ),
            },
          }),
        ),
      );
      assert.deepEqual(yield* Ref.get(events), dispatched);
    }),
);

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const message =
      "Git's index is locked. Wait for other Git operations to finish, then try again.";
    const now = DateTime.formatIso(yield* DateTime.now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const failure = new CheckpointRollbackService.CheckpointRollbackExecutionError({
      reason: "unexpected-failure",
      threadId,
      providerThreadId,
      checkpointId: rollbackCheckpointId,
      cause: new CheckpointService.CheckpointRestoreError({
        scopeId: rollbackScopeId,
        checkpointId: rollbackCheckpointId,
        cause: new VcsProcessExitError({
          operation: "GitVcsDriverCore.restoreCheckpoint",
          command: "git",
          cwd: "/private/repo",
          exitCode: 128,
          detail: message,
          failureKind: "command-failed",
        }),
      }),
    });
    yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
      Effect.gen(function* () {
        const rollback = makeEffect(
          "effect:rollback",
          {
            type: "provider-thread.rollback",
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            scopeId: rollbackScopeId,
            restoreFiles: true,
          },
          now,
        );
        yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
        assert.deepEqual(yield* Ref.get(failures), []);
        yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
      }),
    ).pipe(
      Effect.provide(
        layerExecutorFor({
          rollback: () => Effect.fail(failure),
          threads: {
            dispatch: (command) =>
              Ref.update(failures, (current) =>
                command.type === "checkpoint.rollback.fail"
                  ? [...current, command.message]
                  : current,
              ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          },
        }),
      ),
    );
    assert.deepEqual(yield* Ref.get(failures), [message]);
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:lock-timeout";
    const claimed = makeEffect(
      effectId,
      { type: "provider-runtime.continue", sourceRunId: runId },
      now,
    );
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(
        Layer.mergeAll(
          wrapOutbox({
            claimNext: () => Effect.succeedSome(claimed),
            get: () => Effect.succeedSome(claimed),
            awaitCancellation: () => Effect.never,
            clearCancellation: () => Effect.void,
            retry: () =>
              Effect.gen(function* () {
                if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
                  yield* Deferred.succeed(firstLockTimeout, undefined);
                  return yield* new EffectOutbox.EffectOutboxError({
                    operation: "retry",
                    effectId,
                    cause: new SqlError.SqlError({
                      reason: new SqlError.LockTimeoutError({ cause: null }),
                    }),
                  });
                }
                yield* Ref.set(requeued, true);
                return true;
              }),
          }),
          Layer.succeed(
            EffectWorker.OrchestrationEffectExecutorV2,
            EffectWorker.OrchestrationEffectExecutorV2.of({
              execute: () =>
                Effect.fail(
                  new EffectWorker.OrchestrationEffectExecutionError({
                    effectId,
                    effectType: "provider-runtime.continue",
                    cause: "simulated database is locked",
                  }),
                ),
            }),
          ),
        ),
      ),
    );
    const fiber = yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
      worker.runOnce(),
    ).pipe(Effect.provide(layerWorker), Effect.forkChild);
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(fiber));
    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const claimed = makeEffect("effect:cancel-race", { type: "terminal.cleanup" }, now);
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(
        Layer.mergeAll(
          wrapOutbox({
            claimNext: () => Effect.succeedSome(claimed),
            awaitCancellation: () => {
              cancellationArmed = true;
              return Deferred.await(signal);
            },
            get: () =>
              Effect.gen(function* () {
                if (cancellationArmed) yield* Deferred.succeed(signal, undefined);
                return Option.some(claimed);
              }),
            clearCancellation: () => Effect.void,
            succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
          }),
          Layer.succeed(
            EffectWorker.OrchestrationEffectExecutorV2,
            EffectWorker.OrchestrationEffectExecutorV2.of({
              execute: () =>
                Effect.yieldNow.pipe(
                  Effect.andThen(Ref.update(executionCount, (count) => count + 1)),
                ),
            }),
          ),
        ),
      ),
    );
    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
      worker.runOnce(),
    ).pipe(Effect.provide(layerWorker), Effect.exit);
    if (Exit.isFailure(exit)) assert.fail(Cause.pretty(exit.cause));
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:settle-fail";
    const claimed = makeEffect(effectId, { type: "provider-turn.start", runId }, now);
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(
        Layer.mergeAll(
          wrapOutbox({
            claimNext: () => Effect.succeedSome(claimed),
            get: () => Effect.succeedSome(claimed),
            awaitCancellation: () => Effect.never,
            clearCancellation: () => Effect.void,
            succeed: () =>
              Effect.fail(
                new EffectOutbox.EffectOutboxError({
                  operation: "succeed",
                  effectId,
                  cause: "simulated success settlement failure",
                }),
              ),
            retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
            fail: ({ error }) =>
              Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
          }),
          Layer.succeed(
            EffectWorker.OrchestrationEffectExecutorV2,
            EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
          ),
        ),
      ),
    );
    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
      worker.runOnce(),
    ).pipe(Effect.provide(layerWorker), Effect.exit);
    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(retries), 0);
    assert.include((yield* Ref.get(terminalErrors))[0] ?? "", "after execution started");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const effect = makeEffect(
      `effect:restart-continuation:${runId}`,
      { type: "provider-runtime.continue", sourceRunId: runId },
      now,
    );
    yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
      Effect.gen(function* () {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
        );
        assert.deepEqual(yield* Ref.get(recovered), []);
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
        );
        assert.deepEqual(yield* Ref.get(recovered), [threadId]);
      }),
    ).pipe(
      Effect.provide(
        layerExecutorFor({
          continueAfterRestart: true,
          threads: {
            getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
            recoverDelegatedTask: (childThreadId) =>
              Ref.update(recovered, (ids) => [...ids, childThreadId]),
          },
        }),
      ),
    );
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const execution = yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
        executor.execute(
          makeEffect(
            "effect:subagent-stop",
            {
              type: "provider-turn.interrupt",
              providerSessionId: sessionId,
              providerThreadId,
              providerTurnId,
              subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
            },
            DateTime.formatIso(now),
          ),
        ),
      ).pipe(
        Effect.provide(
          layerExecutorFor({
            interrupt: () =>
              Ref.update(events, (current) => [...current, "stop-child"]).pipe(
                Effect.andThen(
                  outcome === "failed"
                    ? new ProviderTurnControlService.ProviderTurnControlError({
                        threadId,
                        providerTurnId,
                        operation: "interrupt",
                        cause: "SDK stop failed",
                      })
                    : Effect.succeed(
                        outcome === "confirmed"
                          ? { status: "cancelled" as const, completedAt: now, result: "Stopped" }
                          : undefined,
                      ),
                ),
              ),
            threads: {
              dispatch: () =>
                Ref.update(events, (current) => [...current, "settle-child"]).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] }),
                ),
            },
          }),
        ),
        Effect.exit,
      );
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
        executor.execute(
          makeEffect(
            "effect:loss-cap",
            { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
            DateTime.formatIso(now),
          ),
        ),
      ).pipe(
        Effect.provide(
          layerExecutorFor({
            continueAfterRestart: true,
            threads: {
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId: ProjectId.make("project:executor-recovery"),
                    providerInstanceId: instanceId,
                    archivedAt: null,
                    deletedAt: null,
                    lineage: { parentThreadId: null, relationshipToParent: null },
                  },
                  runs: [
                    {
                      id: runId,
                      providerInstanceId: instanceId,
                      status: "cancelled",
                      requestedAt: DateTime.subtract(now, { minutes: 22 }),
                      completedAt: now,
                      ordinal: 1,
                    },
                  ],
                  messages: [],
                  providerTurns: [],
                  runtimeRequests: [],
                  turnItems: [],
                  attempts: [],
                } as unknown as OrchestrationV2ThreadProjection),
              dispatch: () =>
                Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(
                  Effect.as({} as never),
                ),
              recoverDelegatedTask: () =>
                Ref.update(events, (entries) => [...entries, "recover-child"]),
            },
          }),
        ),
      );
      assert.deepEqual(
        yield* Ref.get(events),
        processLossCount > 3 ? ["recover-child"] : ["dispatch", "recover-child"],
      );
    }),
);

it.effect(
  "isolates control and turn lanes from saturated background slots and reclaims expired leases",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const pastIso = DateTime.formatIso(DateTime.subtract(now, { minutes: 10 }));
      yield* sql`INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json,
        status, attempt_count, available_at, lease_owner, lease_expires_at,
        created_at, updated_at
      ) VALUES (
        'effect:orphan-cleanup', 'cmd:orphan', 'thread:orphan', 'terminal.cleanup',
        '{"type":"terminal.cleanup"}', 'running', 1, ${pastIso}, 'dead-worker', ${pastIso},
        ${pastIso}, ${DateTime.formatIso(now)}
      )`;
      const reclaimed = yield* outbox.claimNext({
        workerId: "live-worker",
        effectTypes: EffectOutbox.BACKGROUND_EFFECT_TYPES,
      });
      assert.equal(Option.getOrThrow(reclaimed).id, "effect:orphan-cleanup");
      yield* outbox.succeed({ effectId: "effect:orphan-cleanup", workerId: "live-worker" });

      const bgBlock = yield* Deferred.make<void>();
      const interruptDone = yield* Deferred.make<void>();
      const startDone = yield* Deferred.make<void>();
      const layerWorker = EffectWorker.layerWithOptions({ workerId: "multi-lane-worker" }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: (effect) => {
                  if (
                    effect.request.type === "checkpoint.capture" ||
                    effect.request.type === "thread-title.generate"
                  ) {
                    return Deferred.await(bgBlock);
                  }
                  if (effect.request.type === "provider-turn.interrupt") {
                    return Deferred.succeed(interruptDone, undefined);
                  }
                  if (effect.request.type === "provider-turn.start") {
                    return Deferred.succeed(startDone, undefined);
                  }
                  return Effect.void;
                },
              }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* outbox.enqueue([
          {
            id: "effect:bg-1",
            commandId: CommandId.make("cmd:bg-1"),
            threadId: ThreadId.make("thread:bg-1"),
            request: {
              type: "checkpoint.capture",
              runId: RunId.make("run:bg-1"),
              scopeId: rollbackScopeId,
            },
          },
          {
            id: "effect:bg-2",
            commandId: CommandId.make("cmd:bg-2"),
            threadId: ThreadId.make("thread:bg-2"),
            request: { type: "thread-title.generate", kind: { type: "regenerate" } },
          },
          {
            id: "effect:ctrl-1",
            commandId: CommandId.make("cmd:ctrl-1"),
            threadId: ThreadId.make("thread:ctrl-1"),
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: sessionId,
              providerThreadId,
              providerTurnId,
            },
          },
          {
            id: "effect:turn-1",
            commandId: CommandId.make("cmd:turn-1"),
            threadId: ThreadId.make("thread:turn-1"),
            request: { type: "provider-turn.start", runId: RunId.make("run:turn-1") },
          },
        ]);
        yield* outbox.notifyAvailable(4);
        yield* Effect.all([Deferred.await(interruptDone), Deferred.await(startDone)]);
        yield* Deferred.succeed(bgBlock, undefined);
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect("routes typed notifyAvailable wakeups only to matching worker lanes", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const claimedTypes: Array<ReadonlyArray<string>> = [];
    const started = yield* Deferred.make<void>();
    const allParked = yield* Deferred.make<void>();
    let initialIdleReads = 0;
    const wrappedOutbox = EffectOutbox.EffectOutboxV2.of({
      ...outbox,
      claimNext: (input) =>
        Effect.sync(() => {
          if (input.effectTypes !== undefined) claimedTypes.push(input.effectTypes);
        }).pipe(Effect.andThen(outbox.claimNext(input))),
      nextClaimableAt: (input) =>
        outbox
          .nextClaimableAt(input)
          .pipe(
            Effect.tap(() =>
              ++initialIdleReads === 8 ? Deferred.succeed(allParked, undefined) : Effect.void,
            ),
          ),
    });
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "typed-wakeup-worker" }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EffectOutbox.EffectOutboxV2, wrappedOutbox),
          Layer.succeed(
            EffectWorker.OrchestrationEffectExecutorV2,
            EffectWorker.OrchestrationEffectExecutorV2.of({
              execute: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
            }),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
      yield* Deferred.await(allParked);
      yield* Effect.yieldNow;
      claimedTypes.length = 0;
      yield* outbox.enqueue([
        {
          id: "effect:typed-turn-1",
          commandId: CommandId.make("cmd:typed-turn-1"),
          threadId: ThreadId.make("thread:typed-turn-1"),
          request: { type: "provider-turn.start", runId: RunId.make("run:typed-turn-1") },
        },
        {
          id: "effect:typed-turn-2",
          commandId: CommandId.make("cmd:typed-turn-2"),
          threadId: ThreadId.make("thread:typed-turn-2"),
          request: { type: "provider-turn.start", runId: RunId.make("run:typed-turn-2") },
        },
      ]);
      yield* outbox.notifyAvailable(["provider-turn.start", "provider-turn.start"]);
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      assert.isAbove(claimedTypes.length, 0);
      assert.isTrue(claimedTypes.every((types) => types.includes("provider-turn.start")));
    }).pipe(Effect.provide(layerWorker), Effect.scoped);
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

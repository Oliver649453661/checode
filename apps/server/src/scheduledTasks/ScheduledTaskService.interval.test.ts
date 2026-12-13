import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

afterEach(() => vi.unstubAllEnvs());

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  Scheduler.layer,
  ManagedPolicy.layerTest(),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
);
const serviceLayer = ScheduledTaskService.layer.pipe(Layer.provide(dependencies));
const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.merge(
      dependencies,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
      }),
    ),
  ),
);

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each([0, 1])(
  "a task paused during its gate (exit %i) stays paused without dispatch or rescheduling",
  (code) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const entered = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const launched = yield* Deferred.make<void>();
      const gatedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Deferred.succeed(launched, undefined).pipe(
                  Effect.andThen(Effect.die("unexpected launch")),
                ),
            }),
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(released)),
                  Effect.as({ code, timedOut: false } as never),
                ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            gateScript: "test -f ready",
            workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        yield* Deferred.await(entered);
        yield* service.setEnabled({ id: task.id, enabled: false });
        // A timestamp alone does not distinguish two transitions on the same clock tick.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET updated_at = ${task.updatedAt} WHERE task_id = ${task.id}`;
        yield* Deferred.succeed(released, undefined);
        yield* TestClock.adjust("65 seconds");
        expect(yield* Deferred.isDone(launched)).toBe(false);
        expect((yield* service.list()).tasks[0]).toMatchObject({
          enabled: false,
          nextRunAt: null,
          lastRunStatus: "never",
          runCount: 0,
        });
      }).pipe(Effect.provide(gatedLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "finishes a gate started during the fixed-time grace period even if a later poll is late",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", "UTC");
      yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00Z"));
      const activate = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const gated = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.merge(
            dependencies,
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(released)),
                  Effect.as({ code: 0, timedOut: false } as never),
                ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            gateScript: "check-ready",
            workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
            schedule: { type: "fixed_time", timeOfDay: "08:00" },
          }),
        );
        yield* TestClock.setTime(Date.parse("2026-11-01T08:09:58Z"));
        yield* Deferred.succeed(activate, undefined);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.succeed(released, undefined);
        yield* TestClock.adjust("6 seconds");
        expect(yield* service.find(task.id)).toMatchObject({
          runCount: 1,
          nextRunAt: "2026-11-02T08:00:00.000Z",
        });
      }).pipe(
        Effect.provide(gated),
        Effect.provideService(ServerActivation, Deferred.await(activate)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("does not poll a corrupt due row every tick or delay the next valid task", () =>
  Effect.gen(function* () {
    const activate = yield* Deferred.make<void>();
    const warnings: unknown[] = [];
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const create = (commandId: string) =>
        decodeInput({ ...input, commandId, schedule: { type: "interval", everyMs: 60_000 } }).pipe(
          Effect.flatMap(service.upsert),
        );
      const bad = yield* create("damaged");
      const good = yield* create("healthy");
      yield* sql`UPDATE scheduled_tasks SET schedule_json = 'broken', next_run_at = ${bad.task.createdAt} WHERE task_id = ${bad.task.id}`;
      yield* Deferred.succeed(activate, undefined);
      yield* TestClock.adjust("21 seconds");
      expect(warnings).toHaveLength(1);
      yield* TestClock.adjust("45 seconds");
      expect((yield* service.findSettled(good.task.id))?.runCount).toBe(1);
      expect(
        (yield* sql`SELECT schedule_json FROM scheduled_tasks WHERE task_id = ${bad.task.id}`)[0]
          ?.schedule_json,
      ).toBe("broken");
    }).pipe(
      Effect.provide(serviceLayer),
      Effect.provideService(ServerActivation, Deferred.await(activate)),
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            if (Array.isArray(message) && message[0] === "Skipping undecodable schedule task row")
              warnings.push(message);
          }),
        ]),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("does not reissue a fixed-time slot when the clock moves back during its gate", () =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "UTC");
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00Z"));
    const activate = yield* Deferred.make<void>();
    const entered = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const gated = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.merge(
          dependencies,
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(released)),
                Effect.as({ code: 1, timedOut: false } as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "check-ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "fixed_time", timeOfDay: "08:00" },
        }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:01Z"));
      yield* Deferred.succeed(activate, undefined);
      yield* Deferred.await(entered);
      yield* TestClock.setTime(Date.parse("2026-11-01T07:59:59Z"));
      yield* Deferred.succeed(released, undefined);
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.gateSkippedAt !== undefined),
        Stream.runHead,
      );
      expect(yield* service.find(task.id)).toMatchObject({
        runCount: 0,
        nextRunAt: "2026-11-02T08:00:00.000Z",
      });
    }).pipe(
      Effect.provide(gated),
      Effect.provideService(ServerActivation, Deferred.await(activate)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "evaluates a quoted Windows gate path before dispatching a timed run",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${repo}/repo ready.txt`, "ready");
      const activate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            gateScript: 'if not exist "repo ready.txt" (exit /b 0) else (exit /b 1)',
            workspaceStrategy: { type: "existing_worktree", worktreePath: repo },
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        const due = "1970-01-01T00:00:00.000Z";
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${due} WHERE task_id = ${task.id}`;
        yield* Deferred.succeed(activate, undefined);
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== due),
          Stream.runHead,
        );
        expect(yield* service.find(task.id)).toMatchObject({
          lastRunStatus: "never",
          runCount: 0,
          gateSkippedAt: expect.any(String),
        });
      }).pipe(
        Effect.provide(serviceLayer.pipe(Layer.provide(ProcessRunner.layer))),
        Effect.provideService(ServerActivation, Deferred.await(activate)),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(SqlitePersistence.layerMemory, NodeServices.layer)),
    ),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
          }),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: ({ cwd }) =>
              Queue.offer(gateCwds, cwd).pipe(
                Effect.andThen(Ref.get(gateExit)),
                Effect.map((code) => ({ code, timedOut: false }) as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* Fiber.join(skipped);
      expect(yield* Deferred.isDone(launched)).toBe(false);
      const [noRun] = (yield* service.list()).tasks;
      expect(noRun).toMatchObject({
        lastRunStatus: "never",
        runCount: 0,
        lastRunAt: null,
        lastRunError: null,
        gateSkippedAt: noRun?.updatedAt,
      });

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
      expect(yield* service.findSettled(task.id)).not.toHaveProperty("gateSkippedAt");
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: null },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: input.projectId,
                  worktreePath,
                  deletedAt: null,
                  archivedAt: null,
                } as never),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    projectId: input.projectId,
                    worktreePath,
                    deletedAt: null,
                    archivedAt: null,
                  },
                  runs: [],
                  messages: [],
                } as never),
            }),
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: ({ cwd }) =>
                cwd === "/cleaned-up"
                  ? Effect.fail(
                      new ProcessRunner.ProcessSpawnError({
                        command: "/bin/sh",
                        argumentCount: 2,
                        cwd,
                        cause: "ENOENT",
                      }),
                    )
                  : Queue.offer(gateCwds, cwd).pipe(
                      Effect.as({ code: 1, timedOut: false } as never),
                    ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        if (expected === null) {
          expect(yield* Queue.size(gateCwds)).toBe(0);
          expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("failed");
        } else {
          expect(yield* Queue.take(gateCwds)).toBe(expected);
        }
      }).pipe(Effect.provide(gatedLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

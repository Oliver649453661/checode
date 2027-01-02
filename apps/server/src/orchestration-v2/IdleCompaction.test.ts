import {
  CheckpointId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ScheduledTask,
} from "@cheche/contracts";
import type { ProviderAdapterV2SessionRuntime } from "@cheche/provider-core/server/ProviderAdapter";
import { makePiBackgroundCompactionSession } from "@cheche/provider-pi/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  backgroundCompactionEnabled,
  backgroundCompactionThreshold,
  codexBackgroundCompactionConfig,
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "./IdleCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

const toProjection = (base: IdleCompactionRecords): OrchestrationV2ThreadProjection => ({
  ...base,
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  plans: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  visibleTurnItems: [],
  updatedAt: at(),
});

const makeScheduledTask = (
  id: ScheduledTaskId,
  everyMs: number,
  threadMode: ScheduledTask["threadMode"] = "continue",
): ScheduledTask => ({
  id,
  title: "Daily check",
  prompt: "Check the build",
  enabled: true,
  schedule: { type: "interval", everyMs },
  projectId: ProjectId.make("project"),
  threadId,
  threadMode,
  workspaceStrategy: { type: "root" },
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: DateTime.formatIso(at(-MINUTE_MS)),
  updatedAt: DateTime.formatIso(at()),
  lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
  nextRunAt: DateTime.formatIso(at(everyMs)),
  lastRunStatus: "succeeded",
  lastRunError: null,
  runCount: 1,
});

const runCompactService = (input: {
  readonly data: OrchestrationV2ThreadProjection;
  readonly events: Stream.Stream<OrchestrationV2DomainEvent>;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly capturing?: boolean;
  readonly managed?: boolean;
  readonly scheduledTask?: ScheduledTask | null;
  readonly filterMessagesByRun?: boolean;
  readonly waitUntilDispatched?: boolean;
  readonly advanceMs?: number;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    let historyReads = 0;
    const dispatched: Array<string> = [];
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "IdleCompactionService.compactWhenDue" &&
            (!input.waitUntilDispatched || dispatched.length > 0)
          ) {
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        return span;
      },
    });
    const dependencies = Layer.mergeAll(
      ServerSettings.layerTest(input.settings),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            managesBackgroundCompaction: () => input.managed === true,
          } as ProviderAdapterV2SessionRuntime),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: input.events,
        hasUnsettledCheckpointCapture: () => Effect.succeed(input.capturing === true),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.commandId);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThread: () => Effect.succeed(input.data.thread),
        getThreadRecords: (_tid, _keys, options) =>
          Effect.sync(() => {
            historyReads++;
            return input.filterMessagesByRun
              ? {
                  ...input.data,
                  messages: input.data.messages.filter(
                    (message) =>
                      options?.messageRunIds === undefined ||
                      (message.runId !== null && options.messageRunIds.includes(message.runId)),
                  ),
                }
              : input.data;
          }),
        getMessagesById: (_tid, ids) =>
          Effect.succeed(
            new Map(
              input.data.messages
                .filter((message) => ids.includes(message.id))
                .map((message) => [message.id, message]),
            ),
          ),
      }),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        findSettled: () => Effect.succeed(input.scheduledTask ?? null),
        list: () => Effect.succeed({ tasks: input.scheduledTask ? [input.scheduledTask] : [] }),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* IdleCompactionService.make;
      yield* service.start();
      if (input.advanceMs !== undefined) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust(input.advanceMs);
      }
      yield* Deferred.await(done);
    }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
    return { historyReads, dispatched };
  });

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, switched threads/models, compactions, settled/snoozed, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();

    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();

    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();

    const remodeled = records(cache);
    remodeled.thread = {
      ...remodeled.thread,
      modelSelection: { ...remodeled.thread.modelSelection, model: "claude-haiku-4-5" },
    };
    expect(idleCompactionWindow(remodeled, NOW_MS)).toBeNull();

    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();

    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();

    for (const patch of [
      { archivedAt: at() },
      { snoozedUntil: at(MINUTE_MS) },
      { settledAt: at() },
      { settledOverride: "settled" as const },
      {
        lineage: {
          ...records(cache).thread.lineage,
          relationshipToParent: "fork" as const,
          sideChat: true,
        },
      },
    ]) {
      const changed = records(cache);
      changed.thread = { ...changed.thread, ...patch };
      expect(idleCompactionWindow(changed, NOW_MS)).toBeNull();
    }
  });
});

describe("background compaction", () => {
  it.effect("prepares Pi only on a copy and publishes one summary until enough growth", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const sessionFile = path.join(root, "live.jsonl");
      const live = '{"type":"message","id":"leaf","parentId":"keep"}\n';
      yield* fs.writeFileString(sessionFile, live);
      let enabled = false;
      let starts = 0;
      const start = makePiBackgroundCompactionSession({
        parentDirectory: root,
        cwd: root,
        projectTrusted: false,
        enabled: Effect.sync(() => enabled),
        compactSnapshot: ({ sessionFile: snapshot, args }) =>
          Effect.gen(function* () {
            starts++;
            expect(snapshot).not.toBe(sessionFile);
            expect(args).toContain("--no-tools");
            yield* fs.writeFileString(
              snapshot,
              '{"type":"compaction","id":"next","parentId":"leaf"}\n',
              {
                flag: "a",
              },
            );
            return { firstKeptEntryId: "keep", summary: "Prepared", tokensBefore: 70_000 };
          }),
      });
      expect(yield* start).toBeUndefined();
      enabled = true;
      const helper = (yield* start)!;
      const usage = {
        modelProvider: "test",
        modelId: "current",
        sessionFile,
        contextWindow: 116_384,
        autoCompactionEnabled: true,
        usedTokens: 70_000,
      };
      const file = path.join(path.dirname(helper.extensionPath), "prepared-compaction.json");
      yield* helper.observeUsage({ ...usage, usedTokens: 64_999 });
      yield* helper.settled;
      expect(starts).toBe(0);
      yield* helper.observeUsage(usage);
      yield* helper.settled;
      expect(yield* fs.readFileString(file)).toContain('"branchLeafId":"leaf"');
      expect(yield* fs.readFileString(sessionFile)).toBe(live);
      yield* helper.observeUsage({ ...usage, usedTokens: 84_999 });
      yield* helper.settled;
      expect(starts).toBe(1);
      yield* helper.observeUsage({ ...usage, usedTokens: 85_000 });
      yield* helper.settled;
      expect(starts).toBe(2);
      enabled = false;
      yield* helper.observeUsage(usage);
      expect(yield* fs.exists(file)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("requires opt-in and preserves provider-specific limits and user settings", () => {
    expect(backgroundCompactionEnabled(DEFAULT_SERVER_SETTINGS, instanceId)).toBe(false);
    expect(codexBackgroundCompactionConfig({ enabled: true, version: "0.162.9" })).toBeUndefined();
    expect(
      codexBackgroundCompactionConfig({ enabled: true, version: "0.163.0", config: {} })?.[
        "features.async_compaction"
      ],
    ).toMatchObject({ model_async_compact_threshold_percent: 85 });
    expect(
      codexBackgroundCompactionConfig({
        enabled: true,
        version: "0.163.0",
        config: { model_auto_compact_token_limit: 50_000 },
      })?.["features.async_compaction"],
    ).toBe(true);
    expect(backgroundCompactionThreshold("pi", { maxTokens: 116_384 })).toBe(65_000);
    expect(backgroundCompactionThreshold("pi", { maxTokens: 8_192 })).toBeNull();
  });

  it.each(["codex", "pi"])("uses an idle %s session only above its threshold", (driver) => {
    const data = records({ usedTokens: 90_000 });
    data.providerThreads = [
      { ...data.providerThreads[0]!, driver: ProviderDriverKind.make(driver) },
    ];
    data.providerTurns = [
      {
        ...data.providerTurns[0]!,
        tokenUsage: { ...data.providerTurns[0]!.tokenUsage!, maxTokens: 100_000 },
      },
    ];
    expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
    expect(idleCompactionWindow(data, NOW_MS, true)?.runId).toBe(runId);
    data.runs = [{ ...data.runs[0]!, status: "running" }];
    expect(idleCompactionWindow(data, NOW_MS, true)).toBeNull();
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", reads: 1, capturing: true },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "off", driver: "pi", instance: "pi", background: true, reads: 1 },
    { mode: "off", driver: "codex", instance: "codex", background: true, managed: true, reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$projectDisabled/$instance",
    (test) =>
      Effect.gen(function* () {
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data = toProjection({
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerTurns: base.providerTurns.map((turn) => ({
            ...turn,
            tokenUsage: { ...turn.tokenUsage!, maxTokens: 300_000 },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
            providerSessionId: ProviderSessionId.make("native"),
          })),
        });
        const result = yield* runCompactService({
          data,
          events: Stream.make({
            id: EventId.make("idle-completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          capturing: "capturing" in test,
          managed: "managed" in test,
          settings: {
            idleCompaction: test.mode,
            backgroundCompactionEnabled: "background" in test,
            providerInstances:
              "unconfigured" in test
                ? {}
                : {
                    [selectedInstance]: {
                      driver,
                      enabled: true,
                      config: { idleCompaction: "override" in test ? test.override : "default" },
                    },
                  },
            projectSettingsOverrides:
              "projectDisabled" in test
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
          },
        });
        expect(result.historyReads).toBe(test.reads);
        expect(result.dispatched.length).toBe(
          "capturing" in test || "managed" in test ? 0 : test.reads,
        );
      }),
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data = toProjection({
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          {
            ...base.messages[0]!,
            id: laterRun.userMessageId,
            runId: laterRun.id,
            text: "Keep going",
          },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
      });
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const { dispatched } = yield* runCompactService({
        data,
        events: Stream.make(completed(laterRun), completed(earlierRun)),
        settings: { idleCompaction: "beforeCacheExpires" },
        filterMessagesByRun: true,
        waitUntilDispatched: true,
        advanceMs: 9 * MINUTE_MS,
      });
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "while checkpoint is capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after capture committed",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session" as const,
      dispatches: 0,
    },
  ])("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data = toProjection({
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
      });
      const { dispatched } = yield* runCompactService({
        data,
        events: Stream.make({
          id: EventId.make("scheduled-completed"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: at(),
          payload: data.runs[0]!,
        }),
        settings: { idleCompaction: "onReturn" },
        capturing: "capturing" in test,
        scheduledTask: makeScheduledTask(
          taskId,
          test.nextRunInMs,
          "threadMode" in test ? test.threadMode : "continue",
        ),
      });
      expect(dispatched.length).toBe(test.dispatches);
    }),
  );

  it.effect("onReturn compacts a scheduled run even after a late earlier run update", () =>
    Effect.gen(function* () {
      const taskId = ScheduledTaskId.make("task-late");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const earlierRun = base.runs[0]!;
      const scheduledRun = {
        ...earlierRun,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
      };
      const data = toProjection({
        ...base,
        runs: [earlierRun, scheduledRun],
        messages: [
          ...base.messages,
          {
            ...base.messages[0]!,
            id: scheduledRun.userMessageId,
            runId: scheduledRun.id,
            scheduledTaskId: taskId,
          },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
      });
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const { dispatched } = yield* runCompactService({
        data,
        events: Stream.make(completed(scheduledRun), completed(earlierRun)),
        settings: { idleCompaction: "onReturn" },
        scheduledTask: makeScheduledTask(taskId, 2 * 60 * MINUTE_MS),
        filterMessagesByRun: true,
        waitUntilDispatched: true,
      });
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );
});

import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  type ScheduledTask,
  type RunId,
  type ThreadId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  BACKGROUND_COMPACT_PREFIX,
  backgroundCompactionEnabled,
  idleCompactionWindow,
} from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** When this task next continues the thread's conversation, or null. */
function nextRunInThreadMs(task: ScheduledTask, threadId: ThreadId): number | null {
  if (
    !task.enabled ||
    task.threadId !== threadId ||
    scheduledTaskThreadMode(task) !== "continue" ||
    task.nextRunAt === null
  )
    return null;
  const nextRunMs = Date.parse(task.nextRunAt);
  return Number.isFinite(nextRunMs) ? nextRunMs : null;
}

/** Per-thread timers run after completion, never on unrelated session or streaming events. */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2);
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    return task === null ? null : nextRunInThreadMs(task, threadId);
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const driver =
          current.providerInstances[thread.providerInstanceId]?.driver ?? thread.providerInstanceId;
        const background =
          backgroundCompactionEnabled(current, thread.providerInstanceId) &&
          (driver === "codex" || driver === "pi");
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          (!background && (driver !== "claudeAgent" || mode === "off")) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const nextRunMs = background
          ? null
          : yield* nextScheduledRunMs(threadId, run.userMessageId);
        if (!background && mode !== "beforeCacheExpires" && nextRunMs === null) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [run.id],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const recordsMode = resolveIdleCompaction(current, records.thread.providerInstanceId);
        if (
          records.thread.providerInstanceId !== thread.providerInstanceId ||
          (!background &&
            (recordsMode === "off" ||
              (recordsMode !== "beforeCacheExpires" && nextRunMs === null))) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs, background);
        if (window?.runId !== run.id) return;
        if (background && Option.isSome(sessions)) {
          const sessionId = records.providerThreads.find(
            (providerThread) => providerThread.id === records.thread.activeProviderThreadId,
          )?.providerSessionId;
          if (sessionId != null) {
            const live = yield* sessions.value
              .get(sessionId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(live) && live.value.managesBackgroundCompaction?.()) return;
          }
        }
        // The next scheduled run would miss the cache, so compact while it is warm.
        let compactNow = background || (nextRunMs !== null && nextRunMs > window.endMs);
        if (!background && compactNow) {
          // Another task may still reuse the warm cache.
          const { tasks } = yield* scheduledTasks.list();
          compactNow = tasks.every((task) => {
            const taskRunMs = nextRunInThreadMs(task, threadId);
            return taskRunMs === null || taskRunMs > window.endMs;
          });
        }
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(
            `${background ? BACKGROUND_COMPACT_PREFIX : "server:idle-compact:"}${threadId}:${run.id}`,
          ),
          messageId: MessageId.make(`idle-compact:${threadId}:${run.id}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer, while a late update
    // for an earlier run is ignored so it never interrupts a newer run's timer or wastes reads.
    const timers = yield* FiberMap.make<ThreadId>();
    const highestOrdinalByThread = new Map<ThreadId, number>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type !== "run.updated" || event.payload.status !== "completed") {
          return Effect.void;
        }
        const highest = highestOrdinalByThread.get(event.threadId);
        if (highest !== undefined && event.payload.ordinal < highest) {
          return Effect.void;
        }
        if (highestOrdinalByThread.size >= 4096 && !highestOrdinalByThread.has(event.threadId)) {
          const oldest = highestOrdinalByThread.keys().next().value;
          if (oldest !== undefined) highestOrdinalByThread.delete(oldest);
        }
        highestOrdinalByThread.set(event.threadId, event.payload.ordinal);
        return FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload));
      }),
    );
  });
  return { start };
});

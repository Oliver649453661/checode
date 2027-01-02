import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ThreadForkService from "./ThreadForkService.ts";

const sourceThreadId = ThreadId.make("thread:fork-source");
const targetThreadId = ThreadId.make("thread:fork-target");
const sourceRunId = RunId.make("run:fork-source");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const at = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");

const planFork = (sourceRun: OrchestrationV2Run, thread: OrchestrationV2AppThread) =>
  Effect.gen(function* () {
    const service = yield* ThreadForkService.ThreadForkServiceV2;
    return yield* service.plan({
      sourceProjection: { thread },
      sourceRun,
      sourceProviderThread: undefined,
      canonicalSourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
      transferId: ContextTransferId.make("transfer:fork"),
      targetThreadId,
      title: "Fork",
      createdBy: "user",
      creationSource: "mobile",
      createdAt: at,
    });
  }).pipe(Effect.provide(ThreadForkService.layer));

it.effect(
  "resets pin, snooze, settle, reviewTarget, and delegation state while keeping origin",
  () =>
    Effect.gen(function* () {
      const linkOrigin = { sessionId: "mcp-session:1", label: "Laptop" };
      const thread: OrchestrationV2AppThread = {
        createdBy: "user",
        creationSource: "web",
        id: sourceThreadId,
        projectId: ProjectId.make("project:fork"),
        title: "Source",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "plan",
        branch: "feature/source",
        worktreePath: "/tmp/source-worktree",
        activeProviderThreadId: ProviderThreadId.make("pt:source"),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: sourceThreadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        snoozedUntil: at,
        snoozedAt: at,
        deletedAt: null,
        lastSnoozeWakeAt: at,
        pinnedAt: at,
        pinOrderKey: "a0",
        activeOrderKey: "a1",
        autoSettleDisabledAt: at,
        delegatedFrom: {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("p"),
          title: "P",
        },
        handoff: {
          state: "departed",
          handoffId: "h",
          environmentId: EnvironmentId.make("env"),
          label: "L",
          threadId: ThreadId.make("m"),
        },
        pullRequests: [
          {
            host: "github.com",
            repository: "a/b",
            number: 42,
            url: "https://github.com/a/b/pull/42",
            source: "agent",
            reviewTarget: true,
            linkedAt: "2026-06-10T12:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
        historyOrigin: "v1_import",
        linkOrigin,
        tags: ["private"],
      };
      const run: OrchestrationV2Run = {
        id: sourceRunId,
        threadId: sourceThreadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: ProviderThreadId.make("pt:source"),
        userMessageId: MessageId.make("msg:source"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        queuePosition: null,
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        checkpointId: null,
        contextHandoffId: null,
      };
      const result = yield* planFork(run, thread);
      assert.isNull(result.targetThread.snoozedUntil);
      assert.isNull(result.targetThread.pinnedAt);
      assert.isNull(result.targetThread.autoSettleDisabledAt);
      assert.isUndefined(result.targetThread.pullRequests?.[0]?.reviewTarget);
      assert.isUndefined(result.targetThread.delegatedFrom);
      assert.isUndefined(result.targetThread.handoff);
      assert.equal(result.targetThread.historyOrigin, "v1_import");
      assert.deepEqual(result.targetThread.linkOrigin, linkOrigin);
      assert.isNull(result.targetThread.activeProviderThreadId);
      assert.equal(
        (yield* planFork({ ...run, status: "rolled_back" }, thread).pipe(Effect.flip))._tag,
        "ThreadForkPlanError",
      );
    }),
);

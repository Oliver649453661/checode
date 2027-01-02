import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import {
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@cheche/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (
  failedAgoMs: number,
  resetAgoMs: number,
): ProjectionStore.ProjectionLimitRecoveryCandidate => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  return {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
};

describe("limitRecoveryCommand arming", () => {
  it("carries per-thread opt-in only to refused continuations and skips stale resets", () => {
    const refused = failedThread(60_000, -60_000);
    const parent = RunId.make("run:armed");
    const candidate = {
      ...refused,
      latestRunCompletedAt: null,
      latestRunRequestedAt: refused.latestRunCompletedAt,
      updatedAt: DateTime.makeUnsafe(nowMs + HOUR_MS),
      refusedContinuationOfRunId: parent,
      limitRecovery: {
        runId: parent,
        autoResume: true,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000)),
      },
    };
    const armed = limitRecoveryCommand(candidate, false, nowMs);
    assert.equal(armed?.type, "thread.metadata.update");
    if (armed?.type === "thread.metadata.update") {
      assert.isTrue(armed.limitRecovery?.autoResume);
      assert.equal(armed.limitRecovery?.resetAt, refused.usageLimitResetAt);
    }
    assert.isNull(
      limitRecoveryCommand(
        { ...candidate, refusedContinuationOfRunId: RunId.make("other") },
        false,
        nowMs,
      ),
    );
    assert.isNull(
      limitRecoveryCommand(
        { ...candidate, limitRecovery: { ...candidate.limitRecovery, autoResume: false } },
        false,
        nowMs,
      ),
    );
    assert.isNull(
      limitRecoveryCommand(failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS), true, nowMs),
    );
    assert.equal(
      limitRecoveryCommand(failedThread(6 * HOUR_MS, HOUR_MS), true, nowMs)?.type,
      "thread.metadata.update",
    );
  });
});

it("backs off for 2, 5, and 15 minutes, stops, and resets on a new provider reset", () => {
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const threadId = ThreadId.make("limited-thread");
  const now = DateTime.makeUnsafe(nowMs);
  const refuse = (resetAt: string | null) => {
    const previous = runs.at(-1);
    const run: OrchestrationV2Run = {
      id: RunId.make("limited-" + runs.length),
      threadId,
      ordinal: runs.length + 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude" },
      providerThreadId: null,
      userMessageId: MessageId.make("message-" + runs.length),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      ...(previous ? { usageLimitContinuationOfRunId: previous.id } : {}),
    };
    runs.push(run);
    items.push({
      type: "error",
      id: TurnItemId.make("failure-" + run.ordinal),
      threadId,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: run.ordinal,
      status: "failed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: { class: "usage_limit", message: "Limited", code: null, retryable: true, resetAt },
    });
    return usageLimitRecoveryResetAt(run, runs, items);
  };
  const inMinutes = (minutes: number) => DateTime.formatIso(DateTime.add(now, { minutes }));
  assert.isNull(refuse(null));
  assert.equal(refuse(null), inMinutes(2));
  assert.equal(refuse(inMinutes(0)), inMinutes(5));
  assert.equal(refuse(null), inMinutes(15));
  assert.isNull(refuse(null));
  assert.lengthOf(usageLimitContinuationChain(runs.at(-1)!, runs), 4);
  assert.equal(refuse(inMinutes(45)), inMinutes(45));
  assert.equal(refuse(null), inMinutes(2));
});

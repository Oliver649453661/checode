import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";

import {
  delegatedTaskRuns,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  restartContinuationNote,
  stoppedDelegatedTasksNote,
} from "./RestartBackgroundNote.ts";

const claudeThread = ProviderThreadId.make("pt:claude");
const codexThread = ProviderThreadId.make("pt:codex");
const lost = [{ kind: "subagent" as const, label: "Background subagent test" }];

const run = (
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run =>
  ({
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerThreadId,
    userMessageId: MessageId.make(`msg:${ordinal}`),
    activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
    status: "completed",
    ...extra,
  }) as OrchestrationV2Run;

const turnFor = (source: OrchestrationV2Run) => ({
  runAttemptId: source.activeAttemptId,
  providerThreadId: source.providerThreadId!,
  status: "completed" as const,
});

it("keeps restart notes per provider thread and handles chained and steered continuations", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const onCodex = run(2, codexThread);
  const back = run(3, claudeThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: runs.filter((s) => s.id !== target.id).map(turnFor),
      compactionMessageIds: () => new Set(),
      run: target,
      attempts: [{ id: target.activeAttemptId!, runId: target.id }],
    });
  assert.deepEqual(pending(onCodex, [root, onCodex]), []);
  assert.deepEqual(pending(back, [root, onCodex, back]), lost);
  assert.deepEqual(pending(run(4, claudeThread), [root, onCodex, back, run(4, claudeThread)]), []);

  const task = NodeId.make("task");
  const source = run(1, codexThread, { delegatedTaskId: task });
  const wake = run(2, codexThread);
  const resumed = run(4, codexThread, { restartContinuationOfRunId: wake.id, status: "running" });
  assert.sameMembers(
    delegatedTaskRuns(
      {
        runs: [
          resumed,
          run(3, codexThread, { delegatedTaskId: NodeId.make("other") }),
          wake,
          source,
        ],
        messages: [
          {
            runId: wake.id,
            delegatedCompletion: {
              parentRunId: source.id,
              generation: 1,
              taskIds: [NodeId.make("n")],
            },
          },
        ],
      },
      task,
    ).map((r) => r.id),
    [source.id, wake.id, resumed.id],
  );

  const cut = run(1, claudeThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const unstarted = run(2, claudeThread, {
    restartContinuationOfRunId: cut.id,
    status: "cancelled",
  });
  const chained = run(3, claudeThread, { restartContinuationOfRunId: unstarted.id });
  assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], [cutTurn], []), {
    work: lost,
    settled: false,
  });
  assert.isTrue(isRestartNoteContinuation(chained, [cut, unstarted, chained], [cutTurn], []));

  const steered = { ...unstarted, activeAttemptId: RunAttemptId.make("attempt:replacement") };
  const attempts = [{ id: unstarted.activeAttemptId!, runId: steered.id }];
  const turns = [
    cutTurn,
    turnFor(unstarted),
    { ...turnFor(steered), status: "cancelled" as const },
  ];
  assert.deepEqual(restartContinuationNote(steered, [cut, steered], turns, attempts).work, []);
  assert.isFalse(isRestartNoteContinuation(chained, [cut, steered, chained], turns, attempts));
});

// regression: #34401 Stop interrupted a parent's delegated tasks without telling its agent
it("delivers stopped delegated tasks once to the next completed turn on the same provider thread", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const spawning = run(1, claudeThread, {
    requestedAt: at(0),
    delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null },
  });
  const task = (id: string, extra: Partial<OrchestrationV2Subagent> = {}) =>
    ({
      id: NodeId.make(id),
      runId: spawning.id,
      origin: "app_owned",
      prompt: `Run ${id}.`,
      title: null,
      status: "interrupted",
      completionDelivery: { state: "disposed", observedByRunId: null },
      completedAt: at(1),
      ...extra,
    }) as OrchestrationV2Subagent;
  const stopped = task("stopped", { title: "Build A" });
  const subagents = [
    stopped,
    task("cancelled", { cancelledRunId: RunId.make("run:child") }),
    task("finished", { status: "completed" }),
    task("delivered", { completionDelivery: { state: "delivered", observedByRunId: null } }),
  ];
  const pending = (runs: ReadonlyArray<OrchestrationV2Run>, providerThreadId = claudeThread) =>
    pendingStoppedDelegatedTasks({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((s) => ({ id: s.activeAttemptId!, runId: s.id })),
      subagents,
      compactionMessageIds: new Set(),
    });
  assert.deepEqual(pending([spawning]), [stopped]);
  assert.deepEqual(pending([spawning], codexThread), []);
  assert.equal(stoppedDelegatedTasksNote([stopped]).split("\n")[1], "- Build A (task stopped)");
  const racing = run(2, claudeThread, { requestedAt: at(0), startedAt: at(2) });
  assert.deepEqual(pending([spawning, racing]), [stopped]);
  assert.deepEqual(pending([spawning, racing, run(3, claudeThread, { requestedAt: at(2) })]), []);
  assert.deepEqual(
    pending([spawning, run(3, claudeThread, { requestedAt: at(2), status: "rolled_back" })]),
    [stopped],
  );
  assert.deepEqual(pending([{ ...spawning, status: "rolled_back" }]), []);
});

import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@cheche/contracts";
import {
  delegatedTaskProgress,
  makeSubagentConversationArtifacts,
  subagentResultForRun,
} from "@cheche/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as ProjectionStore from "./ProjectionStore.ts";

const parentThreadId = ThreadId.make("thread:subagent-parent");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const at = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");

const taskFixture = () => {
  const projection = ProjectionStore.emptyProjection({
    type: "thread.created",
    id: EventId.make("task-fixture"),
    threadId: parentThreadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: parentThreadId,
      projectId: ProjectId.make("project:subagent"),
      title: "Parent",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      branch: "feature",
      worktreePath: "/tmp/worktree",
      activeProviderThreadId: ProviderThreadId.make("pt:parent"),
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentThreadId },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const run: OrchestrationV2Run = {
    id: RunId.make("initial"),
    threadId: parentThreadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: RunAttemptId.make("attempt"),
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  };
  return { projection: { ...projection, runs: [run] }, run };
};

const artifact = (id: string, role: "user" | "assistant", text: string, ordinal: number) =>
  makeSubagentConversationArtifacts({
    messageId: MessageId.make(id),
    turnItemId: TurnItemId.make(id),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role,
    text,
    ordinal,
    now: at,
  });

it("waits for nested work and keeps the report across monitor acknowledgements", () => {
  const { projection, run } = taskFixture();
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      subagents: [
        { status: "completed", completionDelivery: { state: "pending", observedByRunId: null } },
      ],
    }).state,
    "waiting_for_children",
  );
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      subagents: [
        { status: "completed", completionDelivery: { state: "delivered", observedByRunId: null } },
      ],
    }).state,
    "result_available",
  );
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      providerThreads: [
        { pendingBackgroundTasks: [{ taskId: "bg", kind: "command", awaited: true }] },
      ],
    }).state,
    "waiting_for_children",
  );
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      providerThreads: [{ pendingBackgroundTasks: [{ taskId: "bg", kind: "command" }] }],
    }).state,
    "result_available",
  );

  const report = { ...run, id: RunId.make("report"), ordinal: 2 };
  const monitor = { ...report, id: RunId.make("monitor"), ordinal: 3 };
  const update = {
    ...artifact("monitor-msg", "user", "Monitor update", 3).message,
    runId: monitor.id,
    notification: {
      source: { kind: "monitor" as const },
      outcome: "updated" as const,
      summary: "u",
    },
  };
  assert.equal(
    delegatedTaskProgress({ ...projection, runs: [run, report, monitor], messages: [update] })
      .resultRun?.id,
    report.id,
  );
  assert.equal(
    delegatedTaskProgress(
      { ...projection, runs: [run, report, monitor], messages: [update] },
      { unsettled: true },
    ).resultRun?.id,
    monitor.id,
  );
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [run, report, { ...monitor, status: "running", completedAt: null }],
      messages: [update],
    }).state,
    "working",
  );
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [
        run,
        { ...report, status: "failed" },
        { ...monitor, status: "queued", startedAt: null, completedAt: null },
      ],
      messages: [update],
    }).state,
    "result_available",
  );
});

it("keeps the report over a silent follow-up, prefers failure text, and orders by turn item", () => {
  const { projection, run } = taskFixture();
  const progress = artifact("progress", "assistant", "Starting.", 1);
  const report = artifact("report", "assistant", "REPORT-OK", 2);
  const queued = {
    ...run,
    id: RunId.make("queued"),
    ordinal: 2,
    userMessageId: MessageId.make("q"),
  };
  const child = {
    ...projection,
    runs: [run, queued],
    messages: [
      { ...report.message, runId: run.id },
      {
        ...report.message,
        id: MessageId.make("q"),
        runId: queued.id,
        role: "user" as const,
        text: "ACK",
      },
    ],
    turnItems: [{ ...report.turnItem, runId: run.id }],
  };
  assert.equal(
    subagentResultForRun(child, delegatedTaskProgress(child).resultRun!).text,
    "REPORT-OK",
  );
  assert.notInclude(
    subagentResultForRun(
      { ...child, runs: [run, { ...queued, status: "interrupted" }] },
      { ...queued, status: "interrupted" },
    ).text,
    "REPORT-OK",
  );

  const failure = {
    class: "unknown" as const,
    message: "Usage limit hit.",
    code: null,
    retryable: false,
  };
  if (progress.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  assert.equal(
    subagentResultForRun(
      {
        ...projection,
        messages: [{ ...progress.message, runId: run.id }],
        turnItems: [{ ...progress.turnItem, type: "error", runId: run.id, failure }],
      },
      { ...run, status: "failed" },
    ).text,
    failure.message,
  );
  assert.equal(
    subagentResultForRun(
      {
        ...projection,
        messages: [
          { ...progress.message, runId: run.id },
          { ...report.message, runId: run.id },
        ],
        turnItems: [
          { ...report.turnItem, runId: run.id },
          { ...progress.turnItem, runId: run.id },
        ],
      },
      run,
    ).text,
    "REPORT-OK",
  );
});

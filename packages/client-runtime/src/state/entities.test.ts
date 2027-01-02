import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  formatWorkingDurationLabel,
  presentThreadShell,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "./models.ts";
import { v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { deriveLatestThreadRun, deriveThreadRuntime } from "./threadExecution.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { derivePendingThreadRequests } from "./threadRequests.ts";

const environmentId = EnvironmentId.make("environment-v2");
const sampleAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");

const baseItem = {
  threadId: v2Projection.thread.id,
  runId: null as RunId | null,
  nodeId: null as NodeId | null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: null as string | null,
  startedAt: sampleAt,
  completedAt: null as DateTime.Utc | null,
  updatedAt: sampleAt,
};

const makeRun = (
  id: string,
  status: "running" | "waiting" | "queued" | "cancelled" | "completed" | "failed",
  ordinal = 1,
) => ({
  id: RunId.make(id),
  threadId: v2Projection.thread.id,
  ordinal,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("message-user"),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: sampleAt,
  startedAt: sampleAt,
  completedAt: status === "completed" || status === "failed" ? sampleAt : null,
  checkpointId: null,
  contextHandoffId: null,
});

describe("V2 client presentation", () => {
  it("changes the shown working duration exactly when its label changes", () => {
    let changes = 0;
    for (let ms = -1_000; ms <= 2 * 60 * 60 * 1_000; ms += 250) {
      const shown = workingDurationShownMs(ms);
      expect(formatWorkingDurationLabel(shown)).toBe(formatWorkingDurationLabel(ms));
      const labelChanged = formatWorkingDurationLabel(ms) !== formatWorkingDurationLabel(ms - 250);
      expect(shown !== workingDurationShownMs(ms - 250)).toBe(labelChanged);
      if (labelChanged) changes++;
    }
    // Each second up to 59s, then each minute up to 2h 0m.
    expect(changes).toBe(59 + 120);
  });

  it("moves a running thread with any question out of Working", () => {
    for (const capability of [{ blocking: false }, { blocking: true }]) {
      const shell = presentThreadShell(environmentId, {
        ...v2ThreadShell,
        latestRunId: RunId.make("run-blocking-question"),
        activeRunId: RunId.make("run-blocking-question"),
        status: "running",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request-blocking-question"),
          kind: "user_input",
          createdAt: v2ThreadShell.updatedAt,
          ...capability,
        },
      });
      expect(shell.hasPendingUserInput).toBe(true);
      expect(isThreadWorking(shell)).toBe(false);
    }
  });

  it.each([
    { kinds: ["command"], expected: "completed" },
    { kinds: ["command", "subagent"], expected: "idle" },
  ] as const)("presents a completed shell with $kinds as $expected", ({ kinds, expected }) => {
    const pendingBackgroundTasks = kinds.map((kind, index) => ({
      taskId: `bg-${index}`,
      kind,
    }));
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      latestRunId: RunId.make("run-completed"),
      activeRunId: null,
      status: "completed",
      pendingBackgroundTasks,
    });

    expect(shell.latestRun?.status).toBe("completed");
    expect(shell.runtime).toMatchObject({ status: expected, activeRunId: null });
    expect(shell.pendingBackgroundTasks).toEqual(pendingBackgroundTasks);
  });

  it("keeps a failed latest run failed while background tasks are still pending", () => {
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      latestRunId: RunId.make("run-failed"),
      activeRunId: null,
      status: "failed",
      lastError: "Provider turn failed",
      pendingBackgroundTasks: [
        { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
      ],
    });

    expect(shell.runtime).toMatchObject({ status: "failed", lastError: "Provider turn failed" });
    expect(shell.pendingBackgroundTasks).toHaveLength(1);
  });

  it("keeps an older active run visible over a newer cancelled run", () => {
    const activeRunId = RunId.make("run-active");
    const cancelledRunId = RunId.make("run-cancelled");
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      latestRunId: cancelledRunId,
      latestRunStartedAt: null,
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:05:00.000Z"),
      activeRunId,
      activityRunStatus: "running",
      status: "cancelled",
      pendingBackgroundTasks: [],
    });

    expect(shell.latestRun).toMatchObject({ runId: cancelledRunId, status: "cancelled" });
    expect(shell.runtime).toMatchObject({
      status: "running",
      activeRunId,
    });
  });

  it("derives execution summaries without wrapping or copying the projection", () => {
    const activeRun = makeRun("run-1", "running");
    const projection = {
      ...v2Projection,
      runs: [activeRun],
      messages: [
        {
          id: MessageId.make("message-user"),
          threadId: v2Projection.thread.id,
          runId: activeRun.id,
          nodeId: null,
          role: "user" as const,
          text: "Hello",
          attachments: [],
          streaming: false,
          createdBy: "user" as const,
          creationSource: "web" as const,
          createdAt: sampleAt,
          updatedAt: sampleAt,
        },
      ],
      updatedAt: sampleAt,
    };

    expect(deriveLatestThreadRun(projection)).toMatchObject({
      runId: activeRun.id,
      status: "running",
      requestedAt: "2026-06-20T01:00:00.000Z",
      assistantMessageId: null,
    });
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "running",
      activeRunId: activeRun.id,
      providerInstanceId: projection.thread.providerInstanceId,
    });
    for (const status of ["queued", "cancelled"] as const) {
      const later = DateTime.add(sampleAt, { hours: 1 });
      const latest = {
        ...makeRun("newer-run", status, 2),
        requestedAt: later,
        startedAt: null,
        completedAt: status === "cancelled" ? later : null,
      };
      const detail = { ...projection, runs: [...projection.runs, latest], updatedAt: later };
      const shell = presentThreadShell(environmentId, {
        ...v2ThreadShell,
        latestRunId: latest.id,
        latestRunStartedAt: null,
        latestRunRequestedAt: later,
        latestRunCompletedAt: latest.completedAt,
        status,
        activeRunId: activeRun.id,
        activityRunStatus: "running",
        activityRunStartedAt: sampleAt,
        updatedAt: later,
      });
      expect(resolveThreadWorkingStartedAt(shell)).toBe(DateTime.formatIso(sampleAt));
      expect(
        resolveThreadWorkingStartedAt({
          latestRun: deriveLatestThreadRun(detail),
          runtime: deriveThreadRuntime(detail),
        }),
      ).toBe(resolveThreadWorkingStartedAt(shell));
      const stopped = {
        ...detail,
        runs: detail.runs.map((run) => ({
          ...run,
          status: "completed" as const,
          completedAt: later,
        })),
      };
      expect(
        resolveThreadWorkingStartedAt({
          latestRun: deriveLatestThreadRun(stopped),
          runtime: deriveThreadRuntime(stopped),
        }),
      ).toBeNull();
    }
  });

  it("parks waiting runtime for a post-settlement roster without hiding active running work", () => {
    const waitingRun = makeRun("run-background-presentation", "waiting");
    const backgroundItem = {
      ...baseItem,
      id: TurnItemId.make("item-background-subagent"),
      runId: waitingRun.id,
      status: "running" as const,
      title: "Background review",
      type: "subagent" as const,
      subagentId: NodeId.make("subagent-review"),
      origin: "provider_native" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      childThreadId: null,
      prompt: "Review the changes",
      result: null,
    };
    const commandItem = {
      ...backgroundItem,
      id: TurnItemId.make("item-background-command"),
      type: "command_execution" as const,
      input: "npm run dev",
    };

    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [waitingRun], turnItems: [backgroundItem] }),
    ).toMatchObject({ status: "idle", activeRunId: null });
    expect(
      deriveThreadRuntime({
        ...v2Projection,
        runs: [{ ...waitingRun, status: "running" as const }],
        turnItems: [backgroundItem],
      }),
    ).toMatchObject({ status: "running", activeRunId: waitingRun.id });
    expect(
      deriveThreadRuntime({
        ...v2Projection,
        runs: [{ ...waitingRun, status: "failed" as const, completedAt: sampleAt }],
        turnItems: [backgroundItem],
      }),
    ).toMatchObject({ status: "failed", activeRunId: null });
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [waitingRun], turnItems: [commandItem] }),
    ).toMatchObject({ status: "waiting", activeRunId: null });

    for (const [turnItems, status] of [
      [[commandItem], "completed"],
      [[backgroundItem], "idle"],
      [[commandItem, backgroundItem], "idle"],
    ] as const) {
      expect(
        deriveThreadRuntime({
          ...v2Projection,
          runs: [{ ...waitingRun, status: "completed", completedAt: sampleAt }],
          turnItems,
        }),
      ).toMatchObject({ status, activeRunId: null });
    }

    for (const held of [{ kind: "monitor", awaited: true }, { kind: "background_task" }] as const) {
      const providerThread = {
        id: ProviderThreadId.make("provider-thread-background"),
        driver: ProviderDriverKind.make("claudeCode"),
        providerInstanceId: v2Projection.thread.providerInstanceId,
        providerSessionId: null,
        appThreadId: v2Projection.thread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "background-task", ...held }],
        createdAt: sampleAt,
        updatedAt: sampleAt,
      };
      for (const status of ["completed", "failed"] as const) {
        expect(
          deriveThreadRuntime({
            ...v2Projection,
            runs: [{ ...waitingRun, status, completedAt: sampleAt }],
            providerThreads: [providerThread],
          }),
        ).toMatchObject({ status: status === "failed" ? "failed" : "idle", activeRunId: null });
      }
    }
  });

  it("joins pending request entities to their native turn-item display data", () => {
    const requestId = RuntimeRequestId.make("request-approval");
    const nodeId = NodeId.make("node-root");
    const projection = {
      ...v2Projection,
      runtimeRequests: [
        {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command" as const,
          status: "pending" as const,
          responseCapability: {
            type: "not_resumable" as const,
            reason: "provider disconnected",
          },
          createdAt: sampleAt,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          ...baseItem,
          id: TurnItemId.make("item-approval"),
          nodeId,
          completedAt: sampleAt,
          type: "approval_request" as const,
          requestId,
          requestKind: "command" as const,
          prompt: "Allow command?",
        },
      ],
      updatedAt: sampleAt,
    };

    expect(derivePendingThreadRequests(projection).approvals).toEqual([
      {
        requestId,
        requestKind: "command",
        createdAt: "2026-06-20T01:00:00.000Z",
        detail: "Allow command?",
        responseCapability: "not_resumable",
      },
    ]);
    expect(derivePendingThreadRequests(projection).userInputs).toEqual([]);
  });
});

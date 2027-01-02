import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { workspacePreparationRetryRunIds } from "./turnItemPresentation.ts";

const now = DateTime.makeUnsafe("2026-08-03T00:00:00.000Z");

const preparationFailure = (
  code: string | null = ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
): OrchestrationV2TurnItem => ({
  id: TurnItemId.make("item-error"),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "failed",
  title: "Workspace preparation failed",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "error",
  failure: { class: "validation_error", message: "fetch failed", code, retryable: false },
});

const worktree = { type: "worktree", baseRef: "main" } as const;
const run = (
  status: OrchestrationV2Run["status"],
  workspacePreparation?: typeof worktree,
): Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation"> => ({
  id: RunId.make("run-1"),
  status,
  startedAt: null,
  ...(workspacePreparation === undefined ? {} : { workspacePreparation }),
});

describe("workspacePreparationRetryRunIds", () => {
  it("offers a retry while the run still ends in its failed preparation", () => {
    const failure = [preparationFailure()];
    expect([...workspacePreparationRetryRunIds([run("failed", worktree)], failure)]).toEqual([
      RunId.make("run-1"),
    ]);
    expect(workspacePreparationRetryRunIds([run("preparing", worktree)], failure).size).toBe(0);
    expect(workspacePreparationRetryRunIds([run("failed")], failure).size).toBe(0);
    expect(
      workspacePreparationRetryRunIds(
        [run("failed", worktree)],
        [preparationFailure("provider_crashed")],
      ).size,
    ).toBe(0);
  });
});

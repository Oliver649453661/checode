import { describe, expect, it } from "vite-plus/test";

import { mergeClaudeWorkflowProgress } from "./claudeWorkflowProgress.ts";

const snapshotFrame = (
  entries: ReadonlyArray<Record<string, unknown>>,
  usage?: Record<string, number>,
) => ({
  type: "system",
  subtype: "task_progress",
  task_id: "w1",
  description: "Alpha: alpha:one",
  workflow_progress: entries,
  ...(usage === undefined ? {} : { usage }),
});

const phase = (index: number, title: string) => ({ type: "workflow_phase", index, title });

const agent = (overrides: Record<string, unknown>) => ({
  type: "workflow_agent",
  index: 1,
  label: "alpha:one",
  state: "start",
  phaseIndex: 1,
  phaseTitle: "Alpha",
  ...overrides,
});

describe("mergeClaudeWorkflowProgress", () => {
  it("maps provider agent states and per-member metrics", () => {
    const workflow = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        phase(1, "Alpha"),
        agent({
          state: "done",
          agentId: "a1",
          model: "claude-opus-5[1m]",
          attempt: 2,
          tokens: 71_141,
          toolCalls: 3,
          durationMs: 1277,
          startedAt: 1_700_000_000_000,
          lastProgressAt: 1_700_000_004_432,
          queuedAt: 1_699_999_999_000,
          promptPreview: "Reply with exactly: A1",
          resultPreview: "A1",
        }),
        agent({ index: 2, label: "alpha:two", state: "queued", lastProgressAt: 1000 }),
        agent({ index: 3, state: "progress", lastProgressAt: 2000 }),
      ]),
    });
    expect(workflow?.phases).toEqual([{ index: 1, title: "Alpha" }]);
    expect(workflow?.agents[0]).toEqual({
      index: 1,
      label: "alpha:one",
      agentId: "a1",
      state: "completed",
      phaseIndex: 1,
      phaseTitle: "Alpha",
      model: "claude-opus-5[1m]",
      attempt: 2,
      totalTokens: 71_141,
      toolCalls: 3,
      durationMs: 1277,
      queuedAt: 1_699_999_999_000,
      startedAt: 1_700_000_000_000,
      completedAt: 1_700_000_004_432,
      prompt: "Reply with exactly: A1",
      result: "A1",
    });
    expect(workflow?.agents[1]?.state).toBe("queued");
    expect(workflow?.agents[1]).not.toHaveProperty("completedAt");
    expect(workflow?.agents[2]).not.toHaveProperty("completedAt");
  });

  it("keeps roster across usage-only frames, omitted fields, and stale regressions", () => {
    const first = mergeClaudeWorkflowProgress({
      previous: undefined,
      name: "probe-wf",
      message: snapshotFrame(
        [
          phase(1, "Alpha"),
          agent({
            attempt: 2,
            startedAt: 1010,
            model: "claude-opus-5[1m]",
            promptPreview: "Current prompt",
            tokens: 100,
          }),
        ],
        { total_tokens: 100, tool_uses: 1, duration_ms: 40 },
      ),
    });
    const usageOnly = mergeClaudeWorkflowProgress({
      previous: first,
      message: snapshotFrame([], { total_tokens: 250, tool_uses: 2, duration_ms: 900 }),
    });
    expect(usageOnly).toMatchObject({ name: "probe-wf", totalTokens: 250 });
    expect(usageOnly?.agents).toHaveLength(1);
    expect(usageOnly?.phases).toHaveLength(1);

    const regressedFromRunning = mergeClaudeWorkflowProgress({
      previous: first,
      message: snapshotFrame([agent({ state: "queued", attempt: 2, startedAt: 1010 })]),
    });
    expect(regressedFromRunning?.agents).toEqual(first?.agents);

    const completed = mergeClaudeWorkflowProgress({
      previous: first && {
        ...first,
        agents: first.agents.map((member) => ({ ...member, effort: "xhigh", speed: "standard" })),
      },
      message: snapshotFrame([agent({ state: "done", resultPreview: "Current result" })]),
    });
    expect(completed?.agents[0]).toMatchObject({
      state: "completed",
      attempt: 2,
      prompt: "Current prompt",
      result: "Current result",
      totalTokens: 100,
      model: "claude-opus-5[1m]",
      effort: "xhigh",
      speed: "standard",
    });

    const regressedFromDone = mergeClaudeWorkflowProgress({
      previous: completed,
      message: snapshotFrame([
        agent({ state: "start", attempt: 2, startedAt: 1010, resultPreview: "Old result" }),
      ]),
    });
    expect(regressedFromDone?.agents).toEqual(completed?.agents);
  });
});

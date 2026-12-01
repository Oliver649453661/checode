import { describe, expect, it } from "vite-plus/test";

import {
  Che_MCP_TOOL_NAMES,
  resolveCheMcpSummaryAction,
  resolveCheMcpToolDefinition,
  resolveCheMcpToolPresentation,
} from "./cheMcpToolPresentation.ts";

describe("resolveCheMcpToolPresentation", () => {
  it("recognizes every Che tool across provider prefixes and completion suffixes", () => {
    for (const tool of Che_MCP_TOOL_NAMES) {
      const presentation = resolveCheMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__che-code__",
        "mcp__che_code__",
        "mcp__checode__",
        "Che-code.",
        "checode.",
        "che-code-direct.",
        "mcp__che_code_direct__",
        "che_code/",
        "checode:",
        "mcp_che-code_",
        "CheCode ",
        "che-code · ",
      ]) {
        expect(resolveCheMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveCheMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveCheMcpToolPresentation("che-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(
      resolveCheMcpToolPresentation("che-code-thread_opencode2-adapter_not_a_tool"),
    ).toBeNull();
  });
});

describe("resolveCheMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveCheMcpToolDefinition("mcp__che-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveCheMcpToolDefinition("preview_type")?.labels);
    expect(
      resolveCheMcpToolDefinition("che_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolveCheMcpToolDefinition("che_thread_fork")?.displayName);
    expect(resolveCheMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });
});

describe("resolveCheMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveCheMcpSummaryAction("mcp__che-code__che_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveCheMcpSummaryAction("che_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveCheMcpSummaryAction("che_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveCheMcpSummaryAction("che_thread_configure", {})).toBe("thread-configuration");
    expect(resolveCheMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveCheMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

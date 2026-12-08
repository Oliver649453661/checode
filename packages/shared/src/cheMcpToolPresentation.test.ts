import { describe, expect, it } from "vite-plus/test";

import {
  Che_MCP_TOOL_NAMES,
  resolveCheMcpSummaryAction,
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

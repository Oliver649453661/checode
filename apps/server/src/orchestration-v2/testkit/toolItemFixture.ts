import type { OrchestrationV2TurnItem, ThreadId, TurnItemId } from "@cheche/contracts";
import type * as DateTime from "effect/DateTime";

type ToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

export function makeDynamicToolItem(
  threadId: ThreadId,
  id: TurnItemId,
  now: DateTime.Utc,
  overrides: Partial<ToolItem> = {},
): ToolItem {
  return {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: "mcp__test_tool",
    input: {},
    output: { ok: true },
    ...overrides,
  };
}

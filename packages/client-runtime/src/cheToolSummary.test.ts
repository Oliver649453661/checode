import { describe, expect, it, vi } from "vite-plus/test";

import {
  cheToolResultIndicatesFailure,
  summarizeCheToolCalls,
  type CheToolSummaryCall,
} from "./cheToolSummary.ts";

function completed(input: unknown, output?: unknown): CheToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeCheToolCalls", () => {
  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: CheToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeCheToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeCheToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeCheToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeCheToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeCheToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });

  it("fast-rejects plain text and oversized strings without invoking JSON.parse", () => {
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      expect(cheToolResultIndicatesFailure("Plain text tool output")).toBe(false);
      expect(cheToolResultIndicatesFailure("   \n\tnot json")).toBe(false);
      expect(cheToolResultIndicatesFailure("")).toBe(false);
      expect(cheToolResultIndicatesFailure(`{"padding":"${"a".repeat(20_000)}"}`)).toBe(false);
      expect(parseSpy).not.toHaveBeenCalled();

      expect(cheToolResultIndicatesFailure(' \n {"isError":true}')).toBe(true);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const largeThreadRead = JSON.stringify({
        thread: { threadId: "thread-big" },
        messages: ["x".repeat(20_000)],
      });
      expect(summarizeCheToolCalls("thread-read", [completed({}, largeThreadRead)])).toEqual({
        label: "Read 1 thread",
        failedCount: 0,
      });
    } finally {
      parseSpy.mockRestore();
    }
  });
});

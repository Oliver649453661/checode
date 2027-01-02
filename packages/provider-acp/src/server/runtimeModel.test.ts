import { describe, expect, it } from "vite-plus/test";
import type * as EffectAcpSchema from "effect-acp/compat";

import { acpChangedPathsOfToolCall } from "./clientPolicy.ts";
import {
  acpContentBlockDisplayText,
  applyAcpAgentTerminalUpdate,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateCountsAsLoadReplayActivity,
  syntheticLoadSessionResponseFromInitialize,
  toolCallVisibleOutputChanged,
  withTrackedChangedPaths,
  withTrackedPermissionToolCall,
  withUnknownChangedPaths,
  type AcpToolCallState,
} from "./runtimeModel.ts";

const toolCallFrom = (update: EffectAcpSchema.SessionNotification["update"]) => {
  const ev = parseSessionUpdateEvent({ sessionId: "s1", update }).events.find(
    (
      e,
    ): e is Extract<
      ReturnType<typeof parseSessionUpdateEvent>["events"][number],
      { _tag: "ToolCallUpdated" }
    > => e._tag === "ToolCallUpdated",
  );
  if (!ev) throw new Error("expected ToolCallUpdated");
  return ev.toolCall;
};

const track = (
  ...updates: ReadonlyArray<Record<string, unknown>>
): AcpToolCallState | undefined => {
  let state: AcpToolCallState | undefined;
  for (const [i, u] of updates.entries()) {
    state = mergeToolCallState(
      state,
      toolCallFrom({
        sessionUpdate: i === 0 ? "tool_call" : "tool_call_update",
        toolCallId: "t1",
        ...(i === 0 ? { title: "Edit", kind: "edit" } : {}),
        ...u,
      } as EffectAcpSchema.SessionNotification["update"]),
    );
  }
  return state;
};
const idOnlyReq: EffectAcpSchema.RequestPermissionRequest = {
  sessionId: "s1",
  options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
  toolCall: { toolCallId: "t1" },
};
const pathsOf = (tracked: AcpToolCallState | undefined, req = idOnlyReq) =>
  acpChangedPathsOfToolCall(withTrackedChangedPaths(req, tracked).toolCall);

describe("AcpRuntimeModel", () => {
  it("parses modes, replay flags, tool calls, cancellations, plans, and permissions", () => {
    expect(
      parseSessionModeState({
        sessionId: "s1",
        modes: {
          currentModeId: " code ",
          availableModes: [
            { id: " ask ", name: " Ask ", description: " Request " },
            { id: " code ", name: " Code " },
          ],
        },
        configOptions: [],
      }),
    ).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request" },
        { id: "code", name: "Code" },
      ],
    });
    expect(
      parseSessionModeState(
        syntheticLoadSessionResponseFromInitialize({
          protocolVersion: 1,
          _meta: {
            modeState: {
              currentModeId: "code",
              availableModes: [{ id: "ask", name: "Ask", description: null }],
              _meta: null,
            },
          },
        }),
      ),
    ).toEqual({
      currentModeId: "code",
      availableModes: [{ id: "ask", name: "Ask" }],
    });
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
      }),
    ).toBe(false);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        _meta: { isReplay: true },
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "r",
          title: "R",
          kind: "search",
          status: "completed",
        },
      }),
    ).toBe(true);

    const created = toolCallFrom({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Terminal",
      kind: "execute",
      status: "pending",
      rawInput: { executable: "bun", args: ["run", "typecheck"] },
    });
    const done = mergeToolCallState(
      created,
      toolCallFrom({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      }),
    );
    expect(done).toMatchObject({
      toolCallId: "t1",
      status: "completed",
      title: "Ran command",
      command: "bun run typecheck",
    });
    expect(
      mergeToolCallState(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "x",
          kind: "execute",
          status: "in_progress",
        }),
        toolCallFrom({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "cancelled" }),
      ).status,
    ).toBe("failed");

    expect(
      parseSessionUpdateEvent({
        sessionId: "s1",
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: " Inspect ", priority: "high", status: "completed" },
            { content: "", priority: "medium", status: "in_progress" },
          ],
        },
      }).events[0],
    ).toMatchObject({
      _tag: "PlanUpdated",
      payload: {
        nativePlanId: "legacy",
        kind: "items",
        plan: [
          { step: "Inspect", status: "completed" },
          { step: "Step 2", status: "inProgress" },
        ],
      },
    });
    expect(
      parseSessionUpdateEvent({
        sessionId: "s1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "p1",
            entries: [{ content: "Ship", priority: "high", status: "in_progress" }],
          },
        },
      }).events[0],
    ).toMatchObject({ _tag: "PlanUpdated", payload: { nativePlanId: "p1", kind: "items" } });
    expect(
      parseSessionUpdateEvent({
        sessionId: "s1",
        update: { sessionUpdate: "plan_removed", planId: "p1" },
      }).events[0],
    ).toMatchObject({ _tag: "PlanUpdated", payload: { nativePlanId: "p1", kind: "removed" } });

    expect(
      parsePermissionRequest(
        withTrackedPermissionToolCall(
          {
            sessionId: "s1",
            options: [{ optionId: "a", name: "A", kind: "allow_once" }],
            toolCall: { toolCallId: "t1", kind: "read" },
          },
          {
            toolCallId: "t1",
            kind: "execute",
            data: { toolCallId: "t1", title: "git status", rawInput: { command: "git status" } },
          },
        ),
      ),
    ).toMatchObject({ kind: "read", detail: "git status" });
  });

  it("tracks changed paths across updates, clears, and dropped notifications for permission checks", () => {
    const t = track({
      locations: [{ path: "/w/a.ts", line: 3 }],
      content: [{ type: "diff", path: "/x/b.ts", newText: "b" }],
      rawInput: { file_path: "/x/c.ts" },
    });
    expect(pathsOf(t)).toEqual(["/w/a.ts", "/x/b.ts", "/x/c.ts"]);
    expect(
      pathsOf(t, {
        ...idOnlyReq,
        toolCall: { toolCallId: "t1", locations: [{ path: "/w/d.ts" }] },
      }),
    ).toEqual(["/w/d.ts", "/w/a.ts", "/x/b.ts", "/x/c.ts"]);
    expect(pathsOf(withUnknownChangedPaths(t, "t1"))).toBe("unknown");
    expect(pathsOf(withUnknownChangedPaths(undefined, "t1"))).toBe("unknown");
    const cleared = track(
      { locations: [{ path: "/x/a.ts" }], rawInput: { path: "/x/b.ts" } },
      { locations: null, rawInput: null, content: null },
    );
    expect([cleared?.data.locations, pathsOf(cleared)]).toEqual([[], ["/x/a.ts", "/x/b.ts"]]);
  });

  it("bounds oversized tool output, strips binary payloads, and manages compaction & agent terminals", () => {
    const huge = Array.from({ length: 2_000 }, (_, i) => `line ${i}: ${"x".repeat(50)}`).join("\n");
    const bounded = toolCallFrom({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      kind: "other",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: huge } }],
    });
    expect(bounded.detail?.startsWith("[Earlier output truncated]")).toBe(true);
    expect(bounded.detail?.endsWith(huge.slice(-100))).toBe(true);

    const secret = "sensitive-base64-payload";
    const bin = acpContentBlockDisplayText({
      type: "resource",
      resource: { blob: secret, mimeType: "application/octet-stream", uri: "file:///a.bin" },
    });
    const img = acpContentBlockDisplayText({
      type: "image",
      data: secret,
      mimeType: "image/png",
      uri: "file:///a.png",
    });
    expect(`${bin}${img}`).not.toContain(secret);
    const imgTool = toolCallFrom({
      sessionUpdate: "tool_call",
      toolCallId: "ti",
      title: "Img",
      content: [
        {
          type: "content",
          content: {
            type: "image",
            data: secret,
            mimeType: "image/png",
            uri: `data:image/png;base64,${secret}`,
          },
        },
      ],
    });
    expect(JSON.stringify(imgTool)).not.toContain(secret);

    const draft = toolCallFrom({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      content: { type: "text", text: "Draft" },
    });
    const cleared = mergeToolCallState(
      mergeToolCallState(
        draft,
        toolCallFrom({
          sessionUpdate: "compaction_update",
          compactionId: "c1",
          status: "failed",
          error: "Budget",
        }),
      ),
      toolCallFrom({
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "failed",
        summary: null,
      }),
    );
    expect([cleared.data.rawOutput, cleared.data.compactionError]).toEqual([undefined, "Budget"]);

    const term = applyAcpAgentTerminalUpdate(
      applyAcpAgentTerminalUpdate(
        applyAcpAgentTerminalUpdate(undefined, {
          sessionUpdate: "terminal_update",
          terminalId: "term",
          command: "pnpm test",
          cwd: "/w",
          output: { data: Buffer.from("one\n").toString("base64") },
        }),
        {
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term",
          data: Buffer.from("two\n").toString("base64"),
        },
      ),
      { sessionUpdate: "terminal_update", terminalId: "term", exitStatus: { exitCode: 0 } },
    );
    expect(term).toEqual({
      command: "pnpm test",
      cwd: "/w",
      output: "one\ntwo\n",
      outputBytes: 8,
      exitStatus: { exitCode: 0 },
    });

    const usage = parseSessionUpdateEvent({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500,
        size: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    }).events[0];
    expect(usage).toMatchObject({
      _tag: "UsageUpdated",
      usage: { usedTokens: 2_500, maxTokens: 10_000 },
    });
  });

  it("extracts MCP tool call identities across providers and unwraps Che tool_call proxies safely", () => {
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "e1",
          kind: "execute",
          title: "mcp.che-code.orchestrator_capabilities",
          status: "in_progress",
          rawInput: { server: "che-code", tool: "orchestrator_capabilities", arguments: {} },
          _meta: { is_mcp_tool_call: true },
        }),
      ),
    ).toEqual({ server: "che-code", tool: "orchestrator_capabilities" });
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "e2",
          kind: "execute",
          title: "MCP Tool navigate_page",
          status: "in_progress",
          rawInput: {
            ServerName: "chrome-devtools",
            ToolName: "navigate_page",
            Arguments: { url: "https://example.com" },
          },
        }),
      ),
    ).toEqual({
      server: "chrome-devtools",
      tool: "navigate_page",
      input: { url: "https://example.com" },
    });
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "e3",
          kind: "execute",
          title: "Ran command",
          status: "in_progress",
        }),
        {
          embeddedTerminalCommands: [
            '/usr/bin/node /srv/che/bin.ts acp-mcp-call delegate_task {"task":"x"}',
          ],
        },
      ),
    ).toEqual({ server: "che-code", tool: "delegate_task", input: { task: "x" } });
    for (const title of [
      "che-code___delegate_task",
      'mcp__che_code__delegate_task: {"mode":"async"}',
      "delegate_task_che-code",
      "Running delegate_task",
      "Run mcp_che-code_delegate_task?",
    ]) {
      expect(
        extractMcpToolCallIdentity(
          toolCallFrom({
            sessionUpdate: "tool_call",
            toolCallId: "c",
            kind: "other",
            title,
            status: "pending",
          }),
        ),
        title,
      ).toEqual({ server: "che-code", tool: "delegate_task" });
    }
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "p1",
          kind: "other",
          title: "Run mcp_che-code_tool_call",
          status: "pending",
          rawInput: { name: "html_render", arguments: { title: "C" } },
        }),
      ),
    ).toEqual({ server: "che-code", tool: "html_render", input: { title: "C" } });
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "p2",
          kind: "other",
          title: "tool_call",
          status: "pending",
          rawInput: { name: "html_render", arguments: {} },
        }),
      ),
    ).toBeUndefined();
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "k1",
          kind: "other",
          title: "@che-code/che_thread_read",
          status: "pending",
          rawInput: { tool_id: "che-code::che_thread_read" },
        }),
      ),
    ).toEqual({ server: "che-code", tool: "che_thread_read" });
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "w1",
          title: "Forecast",
          status: "in_progress",
          _meta: { claudeCode: { toolName: "mcp__weather__get_weather" } },
        }),
      ),
    ).toEqual({ server: "weather", tool: "get_weather" });
    expect(
      extractMcpToolCallIdentity(
        toolCallFrom({
          sessionUpdate: "tool_call",
          toolCallId: "ex",
          kind: "execute",
          title: "cat package.json",
          status: "in_progress",
          rawInput: { command: "cat package.json" },
        }),
      ),
    ).toBeUndefined();
  });

  it("compares visible tool call outputs structurally without stringifying", () => {
    const shared = [{ type: "content", content: { type: "text", text: "same" } }];
    const base = {
      toolCallId: "t",
      detail: "cmd",
      data: {
        content: shared,
        locations: [{ path: "a.ts", line: 10 }],
        rawOutput: { meta: { ok: true, count: 2 }, items: [{ id: "x", tags: ["a", "b"] }] },
      },
    };
    const clone = {
      toolCallId: "t",
      detail: "cmd",
      data: {
        content: shared,
        locations: [{ line: 10, path: "a.ts", extra: undefined }],
        rawOutput: {
          items: [{ tags: ["a", "b"], id: "x" }],
          meta: { count: 2, ok: true, note: undefined },
        },
      },
    };
    expect(toolCallVisibleOutputChanged(base, clone)).toBe(false);
    expect(
      toolCallVisibleOutputChanged(base, {
        ...base,
        data: { ...base.data, rawOutput: { meta: { ok: true, count: 3 } } },
      }),
    ).toBe(true);
    expect(
      toolCallVisibleOutputChanged(base, {
        ...base,
        data: { ...base.data, locations: [{ path: "a.ts", line: 11 }] },
      }),
    ).toBe(true);
    expect(
      toolCallVisibleOutputChanged(base, { ...base, data: { ...base.data, rawOutput: ["x"] } }),
    ).toBe(true);
  });
});

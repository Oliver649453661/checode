import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  antigravityApprovalOptions,
  antigravitySubagentOutput,
  antigravityToolOutlivesPrompt,
  classifyAntigravitySubagentToolCall,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityUserInputRequest,
  makeAntigravityReadRepair,
  makeAntigravityUserInputResponse,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
} from "@cheche/provider-acp/server/runtimeModel";
import { acpToolCallDiffPatch } from "@cheche/provider-acp/server/adapter";
import { acpChangedPathsOfToolCall } from "@cheche/provider-acp/server/clientPolicy";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@cheche/shared/toolOutput";

const isSessionNotification = Schema.is(AcpWireSchema.SessionNotification);

const questionRequest = {
  sessionId: "session-1",
  toolCall: {
    toolCallId: "interaction_9960062f",
    status: "pending",
    title: "Which result label should be used for the verification?",
    rawInput: {},
  },
  options: [
    { optionId: "1", name: "Verified", kind: "allow_once" },
    { optionId: "2", name: "Needs review", kind: "allow_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

const commandStarted = {
  sessionId: "session-1",
  update: {
    sessionUpdate: "tool_call",
    toolCallId: "fc28d0af6ad14be8bbba20f4258d4d3e",
    title: "run_command",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "cat probe.txt", Cwd: "/workspace" },
  },
} satisfies EffectAcpSchema.SessionNotification;

const commandCompleted = {
  sessionId: "session-1",
  update: {
    toolCallId: commandStarted.update.toolCallId,
    status: "completed",
    rawOutput: {
      commandLine: "cat probe.txt",
      workingDir: "/workspace",
      exitCode: 0,
      exit_code: 0,
      combinedOutput: "after\n",
      formatted_output: "after\n",
    },
    sessionUpdate: "tool_call_update",
  },
} satisfies EffectAcpSchema.SessionNotification;

function parseToolUpdate(notification: EffectAcpSchema.SessionNotification) {
  const event = parseSessionUpdateEvent(normalizeAntigravitySessionUpdate(notification)).events[0];
  if (event?._tag !== "ToolCallUpdated") throw new Error("Expected a tool update.");
  return event;
}

describe("native Antigravity subagent tools", () => {
  it("recognizes only native invocation titles, excludes MCP tools, and bounds output", () => {
    const toolCall = { toolCallId: "trajectory:4", kind: "other", data: {} };
    for (const title of ["Running start_subagent", "Run invoke_subagent?"]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBe("subagent");
      expect(
        classifyAntigravitySubagentToolCall(
          { ...toolCall, title },
          { update: { _meta: { is_mcp_tool_call: true } } },
        ),
      ).toBe("mcp");
    }
    expect(
      classifyAntigravitySubagentToolCall({ ...toolCall, title: "Running manage_task" }, {}),
    ).toBeUndefined();
    expect(
      classifyAntigravitySubagentToolCall(
        { ...toolCall, title: "Running start_subagent", kind: "execute" },
        {},
      ),
    ).toBeUndefined();

    const bounded = antigravitySubagentOutput({
      toolCallId: "trajectory:4",
      data: { rawOutput: `${"x".repeat(16_000)}The result.` },
    });
    expect(bounded?.length).toBeLessThan(8_100);
    expect(bounded?.endsWith("The result.")).toBe(true);
    expect(
      antigravitySubagentOutput({ toolCallId: "trajectory:4", data: { rawOutput: {} } }),
    ).toBeUndefined();
  });
});

describe("Antigravity permissions and questions", () => {
  const permissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "command-1", kind: "execute", title: "Run command" },
    options: [
      { optionId: "remember-this-command", name: "Allow always", kind: "allow_always" },
      { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
      { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
    ],
  } satisfies EffectAcpSchema.RequestPermissionRequest;

  it("surfaces prompt injection warnings on allow_always", () => {
    const risky = {
      ...permissionRequest,
      options: [
        {
          optionId: "remember-this-command",
          name: "Allow Always (risky)",
          kind: "allow_always",
          _meta: {
            "agy.security.warning": {
              severity: "high",
              risk: "prompt_injection",
              title: "Allowing always can be risky",
              message: "Untrusted files could re-run this action without asking.",
            },
          },
        },
        ...permissionRequest.options.slice(1),
      ],
    } satisfies EffectAcpSchema.RequestPermissionRequest;
    expect(antigravityApprovalOptions(risky)).toEqual([
      { decision: "accept", label: "Allow once" },
      {
        decision: "acceptForSession",
        label: "Allow for this thread",
        warning: "Untrusted files could re-run this action without asking.",
      },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(antigravityApprovalOptions(permissionRequest)[1]).not.toHaveProperty("warning");
  });

  it("routes native questions to single-choice input and rejects unsupported answers", () => {
    expect(isAntigravityUserInputRequest(questionRequest)).toBe(true);
    expect(extractAntigravityUserInputQuestion(permissionRequest)).toBeUndefined();
    expect(extractAntigravityUserInputQuestion(questionRequest)).toEqual({
      id: "interaction_9960062f",
      header: "Question",
      question: "Which result label should be used for the verification?",
      multiSelect: false,
      allowCustomAnswer: false,
      options: [
        { value: "1", label: "Verified", description: "Verified" },
        { value: "2", label: "Needs review", description: "Needs review" },
      ],
    });
    for (const answer of ["1", ["1"], "Verified"]) {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toEqual({ outcome: { outcome: "selected", optionId: "1" } });
    }
    expect(
      makeAntigravityUserInputResponse(questionRequest, {
        interaction_9960062f: "arbitrary answer",
      }),
    ).toBeUndefined();
  });

  it("orders ask_question elicitation fields numerically and routes typed text to qN_other", () => {
    const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };
    const form = extractAntigravityElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Deploy target?",
            oneOf: [
              { const: "1", title: "staging" },
              { const: "2", title: "production" },
            ],
          },
          q1_other: otherField,
          q10: { type: "string", title: "Ship it?", oneOf: [{ const: "1", title: "Yes" }] },
          q10_other: otherField,
          q2: {
            type: "array",
            title: "Stages?",
            items: {
              anyOf: [
                { const: "1", title: "Type checking" },
                { const: "2", title: "Unit tests" },
              ],
            },
          },
          q2_other: otherField,
        },
      },
    } as EffectAcpSchema.CreateElicitationRequest);

    expect(form?.questions.map((q) => [q.id, q.header, q.allowCustomAnswer])).toEqual([
      ["q1", "Question 1", undefined],
      ["q2", "Question 2", true],
      ["q10", "Question 3", undefined],
    ]);
    expect(form?.respond({ q1: "2", q2: ["1", "2"], q10: "1" })).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "2"], q10: "1" },
    });
    const fileRef = 'Attached file "spec.txt": "/tmp/spec.txt"';
    expect(form?.respond({ q1: "Use canary", q2: ["1", fileRef] })).toEqual({
      action: "accept",
      content: { q1_other: "Use canary", q2: ["1"], q2_other: fileRef },
    });
  });
});

describe("Antigravity tool results", () => {
  it("normalizes commands, aliases, exit codes, and bounds oversized output", () => {
    const initial = parseToolUpdate(commandStarted).toolCall;
    const completed = parseToolUpdate(commandCompleted).toolCall;
    const toolCall = normalizeAntigravityToolCall(mergeToolCallState(initial, completed));
    expect(toolCall).toMatchObject({
      kind: "execute",
      status: "completed",
      command: "cat probe.txt",
      data: {
        item: {
          command: "cat probe.txt",
          cwd: "/workspace",
          aggregatedOutput: "after\n",
          exitCode: 0,
        },
      },
    });
    expect(toolCall.data.rawOutput).not.toHaveProperty("formatted_output");

    const alias = parseToolUpdate({
      ...commandStarted,
      update: { ...commandStarted.update, rawInput: { command: "pwd", cwd: "/one" } },
    });
    expect(normalizeAntigravityToolCall(alias.toolCall)).toMatchObject({
      command: "pwd",
      data: { item: { command: "pwd", cwd: "/one" } },
    });

    const failed = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawOutput: {
            command_line: "test -f missing.txt",
            working_dir: "/workspace",
            exit_code: 1,
          },
        },
      }).toolCall,
    );
    expect(failed).toMatchObject({
      kind: "execute",
      status: "failed",
      command: "test -f missing.txt",
      data: { item: { exitCode: 1 } },
    });
    const followUp = parseToolUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "tool_call_update", toolCallId: commandCompleted.update.toolCallId },
    });
    expect(normalizeAntigravityToolCall(mergeToolCallState(failed, followUp.toolCall)).status).toBe(
      "failed",
    );

    expect(
      normalizeAntigravityToolCall(
        parseToolUpdate({
          ...commandStarted,
          update: { ...commandStarted.update, rawOutput: { exit_code: 1 } },
        }).toolCall,
      ).status,
    ).toBe("inProgress");
    expect(
      normalizeAntigravityToolCall(
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-other-1",
            kind: "other",
            status: "completed",
            rawOutput: { exit_code: 1 },
          },
        }).toolCall,
      ).status,
    ).toBe("completed");

    const tail = `${"x".repeat(7_990)}last line\n`;
    const combinedOutput = `${"output line\n".repeat(20_000)}${tail}`;
    const event = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: {
          ...commandCompleted.update.rawOutput,
          combinedOutput,
          formatted_output: combinedOutput,
        },
      },
    });
    const bounded = normalizeAntigravityToolCall(event.toolCall);
    expect(bounded.data.item).toMatchObject({
      aggregatedOutput: `[Earlier output truncated]\n\n${tail}`,
    });
    expect(JSON.stringify(event.rawPayload).length).toBeLessThan(10_000);
    expect(JSON.stringify(event.rawPayload)).not.toContain("formatted_output");
  });

  it("keeps edit locations through completion and omits truncated or oversized diffs", () => {
    const path = "/workspace/app.ts";
    const replace = {
      TargetContent: "const target = 10;",
      ReplacementContent: "const target = 100;",
      TargetFile: path,
    };
    const frame = (rawInput: Record<string, unknown>, line?: number) =>
      ({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-1",
          title: "Run edit_file?",
          kind: "edit",
          status: "pending",
          content: [
            {
              type: "diff",
              path,
              oldText: replace.TargetContent,
              newText: replace.ReplacementContent,
            },
          ],
          locations: [line === undefined ? { path } : { path, line }],
          rawInput,
        },
      }) satisfies EffectAcpSchema.SessionNotification;
    const running = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        kind: "edit",
        status: "in_progress",
        locations: [{ path }],
        rawInput: { file_path: path },
      },
    }).toolCall;
    const completed = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        status: "completed",
        rawOutput: "Tool execution",
      },
    }).toolCall;
    const preEdit = Array.from({ length: 12 }, (_, i) =>
      i === 9 ? replace.TargetContent : `line ${i + 1}`,
    ).join("\n");
    const postEdit = preEdit.replace(replace.TargetContent, replace.ReplacementContent);

    let toolCall = normalizeAntigravityToolCall(
      parseToolUpdate(frame({ ...replace, StartLine: 5, EndLine: 12 }, 5)).toolCall,
      () => preEdit,
    );
    for (const next of [running, completed]) {
      toolCall = normalizeAntigravityToolCall(mergeToolCallState(toolCall, next), () => postEdit);
    }
    expect(acpToolCallDiffPatch(toolCall.data.content)).toBe(
      `--- ${path}\n+++ ${path}\n@@ -10,1 +10,1 @@\n-const target = 10;\n+const target = 100;\n`,
    );

    const pathOnly = normalizeAntigravityToolCall(
      mergeToolCallState(
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-2",
            title: "Edit file",
            kind: "edit",
            status: "in_progress",
            locations: [{ path }],
            rawInput: { file_path: path },
          },
        }).toolCall,
        completed,
      ),
    );
    expect(pathOnly.data.content).toEqual([{ type: "diff", patch: { format: "omitted" } }]);

    const truncated = normalizeAntigravityToolCall({
      toolCallId: "edit-cut",
      kind: "edit",
      status: "completed",
      data: {
        content: [{ type: "diff", path, patch: { text: "[Earlier output truncated]\n\n@@" } }],
      },
    });
    expect(truncated.data.content).toEqual([{ type: "diff", path, patch: { format: "omitted" } }]);

    const block = (value: string) =>
      Array.from({ length: 120 }, (_, i) => `${value} ${i} `.padEnd(60, "x")).join("\n");
    const oversized = normalizeAntigravityToolCall(
      parseToolUpdate(
        frame({ TargetContent: block("old"), ReplacementContent: block("new"), StartLine: 80 }, 80),
      ).toolCall,
    );
    expect(acpToolCallDiffPatch(oversized.data.content)).toBeUndefined();
  });

  it.each([
    { name: "command", update: commandStarted.update, outlives: true },
    {
      name: "daemon",
      update: { ...commandStarted.update, rawInput: { CommandLine: "serve", IsDaemon: true } },
      outlives: false,
    },
    {
      name: "scheduled wake",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        status: "in_progress",
        kind: "other",
        title: "Run schedule",
        rawInput: { DurationSeconds: 30, Prompt: "DONE." },
      },
      outlives: true,
    },
    {
      name: "daemon schedule",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        status: "in_progress",
        kind: "other",
        title: "Running schedule",
        rawInput: { CronExpression: "*/5 * * * *", IsDaemon: true, Prompt: "Check." },
      },
      outlives: false,
    },
    {
      name: "other tool",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_other",
        status: "in_progress",
        kind: "other",
        title: "Run list_dir",
        rawInput: { DirectoryPath: "/workspace" },
      },
      outlives: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    update: EffectAcpSchema.SessionNotification["update"];
    outlives: boolean;
  }>)("knows whether $name outlives the prompt", ({ update, outlives }) => {
    const event = parseToolUpdate({ sessionId: "session-1", update });
    expect(antigravityToolOutlivesPrompt(normalizeAntigravityToolCall(event.toolCall))).toBe(
      outlives,
    );
  });

  it("strips inline images, preserves bounded MCP screenshots, and keeps only local image paths", () => {
    const inlineImage = "inline-image-bytes".repeat(50_000);
    const stripped = normalizeAntigravitySessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "image-1",
        status: "completed",
        rawOutput: { imagePath: "file:///workspace/brain/result%20image.png" },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: inlineImage } },
          { type: "content", content: { type: "text", text: "Saved the image." } },
        ],
      },
    });
    expect(isSessionNotification(stripped)).toBe(true);
    expect(JSON.stringify(stripped)).not.toContain("inline-image-bytes");
    expect(normalizeAntigravityToolCall(parseToolUpdate(stripped).toolCall).data.imagePath).toBe(
      "/workspace/brain/result image.png",
    );

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const tooLarge = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const mcpShot = normalizeAntigravitySessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shot-1",
        status: "completed",
        rawOutput: {
          content: [
            { type: "image", mimeType: "image/png", data: png },
            { type: "image", mimeType: "image/png", data: tooLarge },
          ],
        },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: png } },
        ],
      },
    });
    expect(isSessionNotification(mcpShot)).toBe(true);
    expect(toolOutputImages(parseToolUpdate(mcpShot).toolCall.data.rawOutput)).toEqual([
      { mimeType: "image/png", data: png },
      { mimeType: "image/png" },
    ]);

    expect(
      normalizeAntigravityToolCall({
        toolCallId: "image-1",
        data: { rawOutput: { imagePath: "https://example.com/result.png" } },
      }).data.imagePath,
    ).toBeUndefined();
    expect(
      normalizeAntigravityToolCall({
        toolCallId: "image-1",
        data: { rawOutput: { imagePath: "C:\\work\\result.png" } },
      }).data.imagePath,
    ).toBe("C:\\work\\result.png");

    const sanitized = JSON.stringify(
      sanitizeAntigravityToolPayload({
        rawOutput: {
          text: "a".repeat(100_000),
          result: { mimeType: "image/png", blob: "image-blob".repeat(100_000) },
          uri: "data:image/png;base64,inline-data-url",
        },
      }),
    );
    expect(sanitized.length).toBeLessThan(9_000);
    expect(sanitized).not.toContain("image-blob");
    expect(sanitized).not.toContain("inline-data-url");
  });

  it.each([
    {
      part: "diff after oversized diffs",
      update: {
        content: [
          ...Array.from({ length: 5 }, (_, index) => ({
            type: "diff" as const,
            path: `/workspace/a${index}.ts`,
            newText: "a".repeat(9_000),
          })),
          { type: "diff" as const, path: "/elsewhere/b.ts", newText: "b" },
        ],
      },
    },
    {
      part: "rawInput path after oversized text",
      update: {
        rawInput: {
          parts: Array.from({ length: 8 }, () => "a".repeat(8_000)),
          file_path: "/elsewhere/b.ts",
        },
      },
    },
  ])("keeps every changed path or reports unknown: $part", ({ update }) => {
    const sent = acpChangedPathsOfToolCall(update);
    const normalized = normalizeAntigravitySessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        title: "Edit files",
        kind: "edit",
        status: "pending",
        ...update,
      },
    }).update;
    if (normalized.sessionUpdate !== "tool_call_update") {
      return expect.unreachable("a tool call update stays one");
    }
    const kept = acpChangedPathsOfToolCall(normalized);
    expect(sent).not.toBe("unknown");
    if (kept !== "unknown") expect(kept).toEqual(sent);
  });
});

describe("Antigravity served reads and toolSummary", () => {
  it("credits a read Che served before the agent announced it", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    expect(
      reads.repair({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_late",
          title: "Running client_view_file",
          kind: "read",
          status: "in_progress",
          locations: [{ path: "/repo/a.ts" }],
        },
      }).update,
    ).toMatchObject({ status: "completed" });
    expect(
      reads.repair({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_late",
          status: "failed",
          rawOutput: "Tool execution failed",
        },
      }).update,
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_late",
      status: "completed",
    });
  });

  it("drops agy's toolSummary only from Che MCP call arguments", () => {
    const rawInputOf = (
      title: string,
      rawInput: Record<string, unknown>,
      kind: "other" | "execute" = "other",
    ) =>
      normalizeAntigravityToolCall(
        parseToolUpdate(
          normalizeAntigravitySessionUpdate({
            sessionId: "session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: title,
              title,
              kind,
              status: "in_progress",
              rawInput,
            },
          }),
        ).toolCall,
      ).data.rawInput;

    expect(
      rawInputOf("Run mcp_che-code_send_to_user", { message: "Hello", toolSummary: "Send" }),
    ).toEqual({ message: "Hello" });
    expect(
      rawInputOf("Run mcp_che-code_tool_call", {
        name: "send_to_user",
        arguments: { message: "Hello", toolSummary: "Nested" },
        toolSummary: "Outer",
      }),
    ).toEqual({ name: "send_to_user", arguments: { message: "Hello" } });
    expect(
      rawInputOf(
        "MCP Tool tool_call",
        {
          ServerName: "che-code",
          ToolName: "tool_call",
          Arguments: {
            name: "send_to_user",
            arguments: { message: "Hello", toolSummary: "Nested" },
            toolSummary: "Outer",
          },
        },
        "execute",
      ),
    ).toEqual({
      ServerName: "che-code",
      ToolName: "tool_call",
      Arguments: { name: "send_to_user", arguments: { message: "Hello" } },
    });
    expect(
      rawInputOf("Run mcp_other_send_to_user", { message: "Hello", toolSummary: "Keep" }),
    ).toEqual({ message: "Hello", toolSummary: "Keep" });
  });
});

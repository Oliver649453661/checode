import { ThreadId, TurnItemId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImages,
} from "@cheche/shared/toolOutput";

import { openCodeToolOutput, openCodeToolTurnItem } from "./toolItems.ts";

describe("openCodeToolOutput", () => {
  it("preserves inline raster file content and leaves other files unserved", () => {
    const output = openCodeToolOutput("Preview complete", [
      { uri: "https://example.com/preview.png", mime: "image/png" },
      { uri: "file:///tmp/preview.png", mime: "image/png" },
      { uri: "data:image/svg+xml;base64,AAAA", mime: "image/svg+xml" },
      { uri: "data:image/png;base64,AAAA", mime: "image/jpeg" },
      { uri: "data:image/png;base64,", mime: "image/png" },
      { uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
    ]);
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(output).toEqual({
      content: [
        { type: "text", text: "Preview complete" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    expect(openCodeToolOutput("Text result")).toBe("Text result");
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const bounded = openCodeToolOutput(
      "Preview complete",
      Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, (_, index) => ({
        uri: `data:image/png;base64,${index === 0 ? oversized : "AQ=="}`,
        mime: "image/png",
      })),
    );
    expect(typeof bounded === "object" ? bounded.content.length : 0).toBe(
      MAX_TOOL_OUTPUT_IMAGES + 1,
    );
    const images = toolOutputImages(bounded);
    expect(images[0]?.data?.length).toBe(oversized.length);
    expect(images[1]?.data).toBe("AQ==");
  });
});

const baseItem = (
  id: string,
  title: string,
  status: "running" | "completed" | "failed" = "completed",
  updatedAt = "2026-11-04T00:00:00Z",
) => ({
  id: TurnItemId.make(id),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status,
  title,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(updatedAt),
});

describe("openCodeToolTurnItem", () => {
  it("preserves exact file content for deletion", () => {
    const item = openCodeToolTurnItem(baseItem("tool-item", "edit"), {
      name: "edit",
      input: { filePath: "src/index.ts", oldString: "old\n", newString: "", newText: "fallback" },
      output: undefined,
      completedMetadata: undefined,
    });
    expect(item).toMatchObject({
      type: "file_change",
      fileName: "src/index.ts",
      oldStr: "old\n",
      newStr: "",
    });
  });

  it.each([
    ["running", "patch", "*** Update File: src/my file.ts\r\n@@\r\n-old\r\n+new", "src/my file.ts"],
    ["failed", "patch", "*** Add File: new.ts\n+new", "new.ts"],
    ["running", "apply_patch", "*** Delete File: old.ts", "old.ts"],
    ["running", "patch", "*** Delete File: a.ts\n*** Add File: b.ts\n+new", "patch"],
    ["running", "patch", "*** Update File: a.ts\n*** Move to: b.ts", "patch"],
  ] as const)("labels a %s %s without file metadata for %s", (status, name, body, fileName) => {
    const base = baseItem("patch-item", name, status, "2026-12-16T00:00:00Z");
    const output = status === "failed" ? "Patch failed: file already exists\n" : undefined;
    const item = openCodeToolTurnItem(base, {
      name,
      input: { patchText: `*** Begin Patch\n${body}\n*** End Patch\n` },
      output,
      completedMetadata: undefined,
    });
    expect(item).toEqual({ ...base, type: "file_change", fileName, diffStr: output });
  });

  it.each([
    { names: ["first", "second"], listed: true },
    { names: ["first"], listed: false },
  ])("names the files an apply_patch added: $names", ({ names, listed }) => {
    const patch = (name: string) =>
      `Index: /workspace/${name}.txt\n${"=".repeat(67)}\n--- /workspace/${name}.txt\n+++ /workspace/${name}.txt\n@@ -0,0 +1,1 @@\n+${name}\n`;
    const diff = `${names.map(patch).join("\n")}\n`;
    // Captured from OpenCode 1.19.4.
    const item = openCodeToolTurnItem(baseItem("patch-item", "apply_patch"), {
      name: "apply_patch",
      input: { patchText: names.map((name) => `*** Add File: ${name}.txt\n+${name}`).join("\n") },
      output: "Success. Updated the following files",
      completedMetadata: {
        diff,
        files: names.map((name) => ({ filePath: `/workspace/${name}.txt`, type: "add" })),
      },
    });
    const changes = names.map((name) => ({ operation: "add", path: `/workspace/${name}.txt` }));
    expect(item).toMatchObject({ fileName: "/workspace/first.txt", diffStr: diff });
    expect(item.type === "file_change" && item.changes).toEqual(listed ? changes : undefined);
  });

  it("splits grep output into one result per matched line", () => {
    const item = openCodeToolTurnItem(baseItem("grep-item", "grep"), {
      name: "grep",
      input: { pattern: "export const \\w+", path: "/repo/src" },
      // Captured from OpenCode 2.4.1.
      output:
        'Found 2 matches\n/repo/src/one.ts:\n  Line 1: export const heading = "intro";\n\n\n/repo/src/two.ts:\n  Line 1: export const second = 2;',
      completedMetadata: undefined,
    });
    expect(item).toMatchObject({
      type: "file_search",
      pattern: "export const \\w+",
      results: [
        { fileName: "/repo/src/one.ts", line: 1, preview: 'export const heading = "intro";' },
        { fileName: "/repo/src/two.ts", line: 1, preview: "export const second = 2;" },
      ],
    });
  });
});

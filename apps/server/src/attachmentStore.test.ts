// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { attachmentStoragePaths, extractedTextPath } from "./attachmentPaths.ts";
import {
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
  parseThreadSegmentFromAttachmentId,
  planAttachmentClaim,
  removeAttachmentFiles,
  sweepStalePendingAttachments,
  threadHtmlRenderAttachmentIds,
} from "./attachmentStore.ts";

it.layer(NodeServices.layer)("attachmentStore", (it) => {
  it.effect("removes every accessible cache version and reports all failed paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const source = NodePath.join(dir, "report.docx");
      const blocked = [extractedTextPath(source), source + "-v5.txt"];
      for (const path of attachmentStoragePaths(source)) {
        if (blocked.includes(path)) {
          yield* fs.makeDirectory(path);
          yield* fs.writeFileString(NodePath.join(path, "keep"), "text");
        } else yield* fs.writeFileString(path, "text");
      }
      const errors = yield* removeAttachmentFiles(fs, source).pipe(Effect.flip);
      expect(errors).toHaveLength(2);
      expect((yield* fs.readDirectory(dir)).sort()).toEqual(
        blocked.map((file) => NodePath.basename(file)).sort(),
      );
    }),
  );

  it("derives stable ids for retries and separates edited images", () => {
    const keyA = chatAttachmentStableKey("message-1", 0, new Uint8Array([1, 2, 3]));
    const keyB = chatAttachmentStableKey("message-1", 0, new Uint8Array([4, 5, 6]));
    const first = createDeterministicAttachmentId("thread-1", keyA);
    expect(createDeterministicAttachmentId("thread-1", keyA)).toBe(first);
    expect(createDeterministicAttachmentId("thread-1", keyB)).not.toBe(first);
    expect(first && parseThreadSegmentFromAttachmentId(first)).toBe("thread-1");
  });

  it.effect("rejects thread-owned attachments even when thread segments collide", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "checode-attachment-ownership-",
      });
      const attachmentId = "a-b-00000000-0000-4000-8000-000000000003";
      yield* fs.writeFileString(NodePath.join(attachmentsDir, `${attachmentId}.png`), "pixels");
      expect(planAttachmentClaim({ attachmentsDir, threadId: "a b", attachmentId })).toEqual({
        ok: false,
        reason: "attachment must be a pending upload",
      });
    }),
  );

  it.effect("removes expired pending and partial files without touching thread attachments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "checode-attachment-sweep-",
      });
      const now = 1_800_000_000_000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      const pendingFilePath = NodePath.join(attachmentsDir, `pending-${uuid}-docx.docx`);
      const sidecarPath = extractedTextPath(pendingFilePath);
      const threadPath = NodePath.join(attachmentsDir, `thread-1-${uuid}.png`);
      const partialPath = NodePath.join(attachmentsDir, `${uuid}.part`);
      for (const filePath of [pendingPath, pendingFilePath, sidecarPath, threadPath, partialPath]) {
        yield* fs.writeFileString(filePath, "pixels");
        yield* fs.utimes(filePath, oldTimeSeconds, oldTimeSeconds);
      }

      expect(
        yield* Effect.promise(() => sweepStalePendingAttachments({ attachmentsDir, nowMs: now })),
      ).toEqual({ deleted: 4 });
      for (const removed of [pendingPath, pendingFilePath, sidecarPath, partialPath]) {
        expect(yield* fs.exists(removed)).toBe(false);
      }
      expect(yield* fs.exists(threadPath)).toBe(true);
    }),
  );
});

describe("threadHtmlRenderAttachmentIds", () => {
  it("returns only pages this thread published and skips other threads and failed calls", () => {
    const own = createAttachmentId("thread-a", "html")!;
    const other = createAttachmentId("thread-b", "html")!;
    const render = (attachmentId: string, extra = {}) => ({
      toolName: "mcp__che-code__html_render",
      output: [
        {
          type: "text",
          text: JSON.stringify({ htmlRender: { attachmentId, title: "x", height: 300 }, ...extra }),
        },
      ],
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        render(own),
        render(other),
        render(createAttachmentId("thread-a", "html")!, { isError: true }),
        { toolName: "mcp__che-code__html_preview", output: render(own).output },
      ]),
    ).toEqual([own]);
  });
});

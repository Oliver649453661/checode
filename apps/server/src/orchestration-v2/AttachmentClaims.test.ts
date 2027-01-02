// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ChatAttachmentId, type ChatAttachment } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { extractedTextPath } from "../attachmentPaths.ts";
import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  attachmentIsPendingUpload,
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "./AttachmentClaims.ts";

const layerTest = Layer.mergeAll(NodeServices.layer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "che-attachment-claims-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);

const stage = Effect.fn("test.stagePendingUpload")(function* (name: string) {
  const config = yield* ServerConfig.ServerConfig;
  const pendingId = createPendingAttachmentId()!;
  NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(config.attachmentsDir, `${pendingId}.png`),
    new Uint8Array([1, 2, 3, 4]),
  );
  return {
    type: "image",
    id: ChatAttachmentId.make(pendingId),
    name,
    mimeType: "image/png",
    sizeBytes: 4,
  } satisfies ChatAttachment;
});

describe("AttachmentClaims", () => {
  it.effect("releases only exact claims and never expands text cache sidecars", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const original = NodePath.join(config.attachmentsDir, "report.docx");
      const sidecar = extractedTextPath(original);
      const extra = sidecar + ".txt";
      for (const path of [original, sidecar, extra]) NodeFS.writeFileSync(path, "data");
      yield* releaseClaimedAttachments([original, sidecar]);
      expect(NodeFS.existsSync(original)).toBe(false);
      expect(NodeFS.existsSync(sidecar)).toBe(false);
      expect(NodeFS.existsSync(extra)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "claims pending uploads into thread store and cleans up earlier claims on size mismatch",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const claimed = yield* claimPendingAttachments({
          threadId: "thread-claims-1",
          attachments: [yield* stage("a.png")],
        });
        expect(attachmentIsPendingUpload(claimed.attachments[0]!)).toBe(false);
        expect(parseThreadSegmentFromAttachmentId(claimed.attachments[0]!.id)).toBe(
          "thread-claims-1",
        );
        expect(NodeFS.existsSync(claimed.claimedPaths[0]!)).toBe(true);

        const good = yield* stage("one.png");
        const bad = { ...(yield* stage("two.png")), sizeBytes: 999 };
        const exit = yield* Effect.exit(
          claimPendingAttachments({ threadId: "thread-claims-4", attachments: [good, bad] }),
        );
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure")
          expect(String(exit.cause)).toContain("stored size does not match");
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((e) => e.startsWith("thread-claims-4-")),
        ).toHaveLength(0);
      }).pipe(Effect.provide(layerTest)),
  );
});

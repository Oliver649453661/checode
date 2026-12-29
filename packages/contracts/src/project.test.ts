import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import { Project, ProjectFaviconPath, ReceivedProjectIcon } from "./project.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const encodeReceivedIcon = Schema.encodeEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);
const encodeProjectShell = Schema.encodeEffect(OrchestrationProjectShell);
const decodeProject = Schema.decodeUnknownEffect(Project);
const encodeProject = Schema.encodeEffect(Project);

const baseProjectFields = {
  id: "project-1",
  title: "Project",
  workspaceRoot: "/tmp/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const;

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      ...baseProjectFields,
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

effectIt.effect(
  "ReceivedProjectIcon roundtrips undefined, null, legacy monogram, valid icons, and unknown kinds",
  () =>
    Effect.gen(function* () {
      // Null decodes and encodes directly without crashing.
      assert.isNull(yield* decodeReceivedIcon(null));
      assert.isNull(yield* encodeReceivedIcon(null));

      // Omitted (undefined) stays omitted across Project and OrchestrationProjectShell.
      const shellUndefined = yield* decodeProjectShell(baseProjectFields);
      assert.isUndefined(shellUndefined.projectIcon);
      assert.isUndefined((yield* encodeProjectShell(shellUndefined)).projectIcon);

      const projectUndefined = yield* decodeProject({ ...baseProjectFields, deletedAt: null });
      assert.isUndefined(projectUndefined.projectIcon);
      assert.isUndefined((yield* encodeProject(projectUndefined)).projectIcon);

      // Explicit null roundtrips on both schemas.
      const shellNull = yield* decodeProjectShell({ ...baseProjectFields, projectIcon: null });
      assert.isNull(shellNull.projectIcon);
      assert.isNull((yield* encodeProjectShell(shellNull)).projectIcon);

      const projectNull = yield* decodeProject({
        ...baseProjectFields,
        deletedAt: null,
        projectIcon: null,
      });
      assert.isNull(projectNull.projectIcon);
      assert.isNull((yield* encodeProject(projectNull)).projectIcon);

      // Legacy monogram fields normalize to kind: "monogram" and re-encode cleanly.
      const legacyMonogramText = yield* decodeReceivedIcon({
        kind: "lucide",
        name: "folder",
        color: "blue",
        monogramText: "AB",
      });
      assert.deepStrictEqual(legacyMonogramText, { kind: "monogram", text: "AB", color: "blue" });
      assert.deepStrictEqual(yield* encodeReceivedIcon(legacyMonogramText), {
        kind: "monogram",
        text: "AB",
        color: "blue",
      });
      const legacyMonogram = yield* decodeReceivedIcon({
        kind: "lucide",
        name: "folder",
        color: "emerald",
        monogram: "XY",
      });
      assert.deepStrictEqual(legacyMonogram, { kind: "monogram", text: "XY", color: "emerald" });

      // Valid icon kinds roundtrip identically.
      const validIcons = [
        { kind: "lucide", name: "folder-git", color: "indigo" },
        { kind: "emoji", emoji: "🚀" },
        { kind: "monogram", text: "CC", color: "violet" },
      ] as const;
      for (const icon of validIcons) {
        const decoded = yield* decodeReceivedIcon(icon);
        assert.deepStrictEqual(decoded, icon);
        assert.deepStrictEqual(yield* encodeReceivedIcon(decoded), icon);
      }

      // Unknown future kind decodes to null and re-encodes cleanly to null.
      const unknownShell = yield* decodeProjectShell({
        ...baseProjectFields,
        projectIcon: { kind: "svg-v2", path: "custom.svg" },
      });
      assert.isNull(unknownShell.projectIcon);
      assert.isNull((yield* encodeProjectShell(unknownShell)).projectIcon);
    }),
);

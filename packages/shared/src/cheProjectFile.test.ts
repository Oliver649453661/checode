// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCheProjectFileJsonSchema,
  CheProjectFileFromJson,
  parseCheProjectFile,
} from "./cheProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(CheProjectFileFromJson);
const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

describe("CheProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseCheProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseCheProjectFile(`{
        /* See https://checode.dev/schema/che.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });

  it("validates the repository root che.json and keeps docs/schemas/che.schema.json in sync", () => {
    const rootCheJson = NodeFS.readFileSync(NodePath.join(repoRoot, "che.json"), "utf8");
    const parsed = parseCheProjectFile(rootCheJson);
    expect(parsed?.$schema).toBe("./docs/schemas/che.schema.json");
    expect(parsed?.scripts?.length).toBeGreaterThan(0);

    const committedSchema = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "docs/schemas/che.schema.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(committedSchema).toEqual(buildCheProjectFileJsonSchema());
  });
});

import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { auditRepository } from "./audit-independence.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

function writeFixtureFile(root: string, relPath: string, content: string | Buffer): void {
  const full = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content);
}

NodeTest.describe("audit-independence", () => {
  NodeTest.it("passes across the live CheCode repository", () => {
    const findings = auditRepository(REPO_ROOT);
    NodeAssert.deepEqual(findings, []);
  });

  NodeTest.it(
    "flags Tier-1 forbidden paths, Tier-1 SaaS tokens, Tier-2 brand leaks, and Tier-3 integrity regressions",
    () => {
      const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-audit-test-"));
      try {
        writeFixtureFile(fixture, "LICENSE", "MIT License\nCopyright (c) 2026 cheche\n");
        writeFixtureFile(
          fixture,
          "assets/prod/che-black-windows.ico",
          Buffer.from("tampered-icon"),
        );
        writeFixtureFile(
          fixture,
          ".task-cache.json",
          '{"remote":"https://che-task-cache.pinglabs.workers.dev"}',
        );
        writeFixtureFile(
          fixture,
          "apps/web/src/leak.ts",
          'export const url = "https://clerk.t3.codes";\n',
        );
        writeFixtureFile(fixture, "docs/user/brand.md", "Welcome to T3 Code!\n");

        const tracked = [
          "LICENSE",
          "assets/prod/che-black-windows.ico",
          ".task-cache.json",
          "apps/web/src/leak.ts",
          "docs/user/brand.md",
        ];
        const findings = auditRepository(fixture, tracked);
        const tiers = new Set(findings.map((item) => item.tier));

        NodeAssert.ok(tiers.has("tier1-path"));
        NodeAssert.ok(tiers.has("tier1-token"));
        NodeAssert.ok(tiers.has("tier2-brand"));
        NodeAssert.ok(tiers.has("tier3-integrity"));
      } finally {
        NodeFS.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});

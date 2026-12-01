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
    "flags case-insensitive Tier-1/Tier-2 tokens, unallowlisted deps files, and Tier-3 SHA-256 tampering",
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
          'export const envName = "t3code_api_token"; export const saas = "chechat";\n',
        );
        writeFixtureFile(fixture, "docs/user/brand.md", "Forked from pingdotgg / t3 code!\n");
        writeFixtureFile(fixture, "apps/web/deps/rogue-package-1.0.0.tgz", Buffer.from("rogue"));
        writeFixtureFile(
          fixture,
          "apps/mobile/deps/sneaky.ts",
          'export const hidden = "t3code";\n',
        );

        const tracked = [
          "LICENSE",
          "assets/prod/che-black-windows.ico",
          ".task-cache.json",
          "apps/web/src/leak.ts",
          "docs/user/brand.md",
          "apps/web/deps/rogue-package-1.0.0.tgz",
          "apps/mobile/deps/sneaky.ts",
        ];
        const findings = auditRepository(fixture, tracked);
        const tiers = new Set(findings.map((item) => item.tier));

        NodeAssert.ok(tiers.has("tier1-path"));
        NodeAssert.ok(tiers.has("tier1-token"));
        NodeAssert.ok(tiers.has("tier2-brand"));
        NodeAssert.ok(tiers.has("tier3-integrity"));
        NodeAssert.ok(
          findings.some((item) => item.file === "apps/web/deps/rogue-package-1.0.0.tgz"),
        );
        NodeAssert.ok(
          findings.some(
            (item) => item.file === "apps/mobile/deps/sneaky.ts" && item.tier === "tier2-brand",
          ),
        );
      } finally {
        NodeFS.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});

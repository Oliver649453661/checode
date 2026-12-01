import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

interface AuditFinding {
  readonly tier: "tier1-path" | "tier1-token" | "tier2-brand" | "tier3-integrity";
  readonly file: string;
  readonly detail: string;
}

const FORBIDDEN_PATHS = [
  ".task-cache.json",
  "infra/task-cache/",
  "scripts/sync-reference-repos.ts",
  "scripts/lib/reference-repos.ts",
  "apps/mobile/modules/t3-terminal/",
  "apps/marketing/src/lib/tweets.ts",
  "apps/marketing/public/pfps/",
  "apps/marketing/public/95/",
  "apps/marketing/src/pages/95.astro",
  "infra/relay/src/CheChatAccounts.ts",
  "apps/web/src/components/settings/CheChatUserProfilePage.tsx",
  "apps/web/src/hooks/useCheChatLink.ts",
] as const;

const TIER1_FORBIDDEN_TOKENS = [
  "pinglabs.workers.dev",
  "clerk.t3.codes",
  "pk_live_Y2xlcmsudDMuY29kZXMk",
  "t3.chat",
  "che.chat",
  "CheChat",
  "Cheche Chat",
  "discord.gg/jn4EGJjrvv",
  "id6787819824",
  "@t3dotgg",
] as const;

const TIER2_BRAND_TOKENS = ["t3.codes", "T3 Tools", "T3 Code"] as const;

const BINARY_OR_SKIP_EXTENSIONS = new Set([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".icns",
  ".tgz",
  ".gz",
  ".zip",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".a",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".jar",
  ".keystore",
  ".db",
  ".sqlite",
]);

const LOCKED_WINDOWS_ICO_PREFIX = "5a6c4c47262d";

function isSelfAuditScript(relPath: string): boolean {
  return (
    relPath === "scripts/audit-independence.ts" || relPath === "scripts/audit-independence.test.ts"
  );
}

function isVendorOrPatchPath(relPath: string): boolean {
  return (
    relPath.startsWith("patches/") ||
    relPath.startsWith("apps/mobile/deps/") ||
    relPath.startsWith("apps/web/deps/") ||
    relPath === "pnpm-lock.yaml"
  );
}

function isTier2Allowlisted(relPath: string): boolean {
  return (
    relPath === "LICENSE" ||
    relPath === "TRADEMARK.md" ||
    relPath === "third-party-licenses.config.json" ||
    relPath.endsWith("THIRD_PARTY_NOTICES.md") ||
    relPath.endsWith("third-party-licenses.json") ||
    isVendorOrPatchPath(relPath) ||
    isSelfAuditScript(relPath)
  );
}

function listTrackedFiles(rootDir: string, explicitFiles?: readonly string[]): readonly string[] {
  if (explicitFiles) {
    return explicitFiles;
  }
  const stdout = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout
    .split("\0")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function auditRepository(
  rootDir: string,
  explicitFiles?: readonly string[],
): readonly AuditFinding[] {
  const findings: AuditFinding[] = [];
  const trackedFiles = listTrackedFiles(rootDir, explicitFiles);

  for (const relPath of trackedFiles) {
    for (const forbidden of FORBIDDEN_PATHS) {
      if (forbidden.endsWith("/") ? relPath.startsWith(forbidden) : relPath === forbidden) {
        findings.push({
          tier: "tier1-path",
          file: relPath,
          detail: `Forbidden upstream/legacy path remains tracked (${forbidden})`,
        });
      }
    }

    if (isSelfAuditScript(relPath) || isVendorOrPatchPath(relPath)) {
      continue;
    }
    const ext = NodePath.extname(relPath).toLowerCase();
    if (BINARY_OR_SKIP_EXTENSIONS.has(ext)) {
      continue;
    }

    const absPath = NodePath.resolve(rootDir, relPath);
    if (!NodeFS.existsSync(absPath)) {
      continue;
    }
    const raw = NodeFS.readFileSync(absPath);
    if (raw.includes(0)) {
      continue;
    }
    const text = raw.toString("utf8");

    for (const token of TIER1_FORBIDDEN_TOKENS) {
      if (text.includes(token)) {
        findings.push({
          tier: "tier1-token",
          file: relPath,
          detail: `Forbidden upstream service/credential token "${token}" detected`,
        });
      }
    }

    if (!isTier2Allowlisted(relPath)) {
      for (const token of TIER2_BRAND_TOKENS) {
        if (text.includes(token)) {
          findings.push({
            tier: "tier2-brand",
            file: relPath,
            detail: `Unallowlisted upstream brand/domain token "${token}" detected`,
          });
        }
      }
    }
  }

  const licensePath = NodePath.resolve(rootDir, "LICENSE");
  if (!NodeFS.existsSync(licensePath)) {
    findings.push({
      tier: "tier3-integrity",
      file: "LICENSE",
      detail: "Missing root LICENSE file",
    });
  } else {
    const licenseText = NodeFS.readFileSync(licensePath, "utf8");
    if (!licenseText.includes("Copyright (c) 2026 T3 Tools Inc.")) {
      findings.push({
        tier: "tier3-integrity",
        file: "LICENSE",
        detail:
          "Missing preserved upstream MIT copyright notice (Copyright (c) 2026 T3 Tools Inc.)",
      });
    }
    if (!licenseText.includes("Copyright (c) 2026 cheche")) {
      findings.push({
        tier: "tier3-integrity",
        file: "LICENSE",
        detail: "Missing CheCode copyright notice (Copyright (c) 2026 cheche)",
      });
    }
  }

  const icoRel = "assets/prod/che-black-windows.ico";
  const icoPath = NodePath.resolve(rootDir, icoRel);
  if (!NodeFS.existsSync(icoPath)) {
    findings.push({
      tier: "tier3-integrity",
      file: icoRel,
      detail: "Missing locked Windows production icon",
    });
  } else {
    const digest = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(icoPath))
      .digest("hex");
    if (!digest.startsWith(LOCKED_WINDOWS_ICO_PREFIX)) {
      findings.push({
        tier: "tier3-integrity",
        file: icoRel,
        detail: `Windows production icon SHA-256 (${digest.slice(0, 12)}) does not match locked 2A V4 (${LOCKED_WINDOWS_ICO_PREFIX})`,
      });
    }
  }

  const ghosttyRel =
    "apps/mobile/modules/che-terminal/Vendor/libghostty/GhosttyKit.xcframework/Info.plist";
  if (!NodeFS.existsSync(NodePath.resolve(rootDir, ghosttyRel))) {
    findings.push({
      tier: "tier3-integrity",
      file: ghosttyRel,
      detail: "Missing GhosttyKit.xcframework under che-terminal/Vendor/libghostty",
    });
  }

  return findings;
}

const currentFile = NodeURL.fileURLToPath(import.meta.url);
if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodePath.resolve(currentFile)) {
  const repoRoot = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
  const findings = auditRepository(repoRoot);
  if (findings.length > 0) {
    console.error(`Independence audit failed with ${findings.length} finding(s):`);
    for (const finding of findings) {
      console.error(`  [${finding.tier}] ${finding.file}: ${finding.detail}`);
    }
    process.exit(1);
  }
  console.log("Independence audit passed (0 Tier-1/Tier-2/Tier-3 violations).");
}

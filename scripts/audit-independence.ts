import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface AuditFinding {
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

const TIER1_FORBIDDEN_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "pinglabs.workers.dev", pattern: /pinglabs\.workers\.dev/i },
  { label: "clerk.t3.codes", pattern: /clerk\.t3\.codes/i },
  { label: "pk_live_Y2xlcmsudDMuY29kZXMk", pattern: /pk_live_Y2xlcmsudDMuY29kZXMk/i },
  { label: "t3.chat", pattern: /\bt3\.chat\b/i },
  { label: "che.chat", pattern: /\bche\.chat\b/i },
  { label: "chechat", pattern: /\bchechat\b/i },
  { label: "cheche chat", pattern: /\bcheche\s+chat\b/i },
  { label: "T3CODE_* env var", pattern: /\bT3CODE_[A-Z0-9_]+\b/i },
  { label: "discord.gg/jn4EGJjrvv", pattern: /discord\.gg\/jn4EGJjrvv/i },
  { label: "id6787819824", pattern: /\bid6787819824\b/i },
  { label: "@t3dotgg", pattern: /@t3dotgg\b/i },
];

const TIER2_BRAND_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "t3.codes", pattern: /\bt3\.codes\b/i },
  { label: "T3 Tools", pattern: /\bt3\s+tools\b/i },
  { label: "T3 Code", pattern: /\bt3\s+code\b/i },
  { label: "pingdotgg", pattern: /\bpingdotgg\b/i },
  { label: "t3code", pattern: /\bt3code\b/i },
];

/**
 * Exact third-party open-source fork tarballs locked by `pnpm-lock.yaml` integrity hashes.
 * No other `.tgz` or unreviewed file may be added under `apps/*\/deps/` without registering
 * its exact relative path and documenting its upstream license/commit provenance in `README.md`.
 */
const ALLOWED_VENDOR_TARBALLS: Readonly<Record<string, string>> = {
  "apps/mobile/deps/react-native-enriched-markdown-1.2.0-t3.19-9a8bc858.tgz":
    "apps/mobile/deps/README.md",
  "apps/mobile/deps/react-native-screens-5.0.0-t3.63.tgz": "apps/mobile/deps/README.md",
  "apps/web/deps/pierre-words-0.2.2-t3.4-7c04b7f1.tgz": "apps/web/deps/README.md",
};

const VENDOR_PROVENANCE_READMES = new Set([
  "apps/mobile/deps/README.md",
  "apps/web/deps/README.md",
]);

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

const LOCKED_WINDOWS_ICO_SHA256 =
  "5a6c4c47262d315bc76a2016263ebd42b667f9568bc5049b0cce7637d4f395f2";

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

function isSelfAuditScript(relPath: string): boolean {
  return (
    relPath === "scripts/audit-independence.ts" || relPath === "scripts/audit-independence.test.ts"
  );
}

function isDepsPath(relPath: string): boolean {
  return relPath.startsWith("apps/mobile/deps/") || relPath.startsWith("apps/web/deps/");
}

function isTier1SkippedVendorLockOrPatch(relPath: string): boolean {
  return (
    relPath.startsWith("patches/") ||
    relPath === "pnpm-lock.yaml" ||
    Object.hasOwn(ALLOWED_VENDOR_TARBALLS, relPath)
  );
}

function isTier2Allowlisted(relPath: string): boolean {
  return (
    relPath === "LICENSE" ||
    relPath === "TRADEMARK.md" ||
    relPath === "third-party-licenses.config.json" ||
    relPath.endsWith("THIRD_PARTY_NOTICES.md") ||
    relPath.endsWith("third-party-licenses.json") ||
    VENDOR_PROVENANCE_READMES.has(relPath) ||
    isTier1SkippedVendorLockOrPatch(relPath) ||
    isSelfAuditScript(relPath)
  );
}

function listTrackedFiles(rootDir: string, explicitFiles?: readonly string[]): readonly string[] {
  if (explicitFiles) {
    return explicitFiles.map(normalizeRelPath);
  }
  const stdout = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout
    .split("\0")
    .map((entry) => normalizeRelPath(entry.trim()))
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

    // Enforce strict allowlist inside apps/*/deps/ so unreviewed archives or code cannot hide there.
    if (isDepsPath(relPath)) {
      const readmeRel = ALLOWED_VENDOR_TARBALLS[relPath];
      if (readmeRel !== undefined) {
        const readmeAbs = NodePath.resolve(rootDir, readmeRel);
        const tarballBase = NodePath.basename(relPath);
        if (!NodeFS.existsSync(readmeAbs)) {
          findings.push({
            tier: "tier3-integrity",
            file: relPath,
            detail: `Missing vendor provenance documentation (${readmeRel}) for ${tarballBase}`,
          });
        } else {
          const readmeText = NodeFS.readFileSync(readmeAbs, "utf8");
          if (!readmeText.includes(tarballBase)) {
            findings.push({
              tier: "tier3-integrity",
              file: readmeRel,
              detail: `Vendor provenance README does not document ${tarballBase}`,
            });
          }
        }
        continue;
      }

      if (!VENDOR_PROVENANCE_READMES.has(relPath)) {
        const ext = NodePath.extname(relPath).toLowerCase();
        if (ext === ".tgz" || ext === ".gz" || ext === ".zip") {
          findings.push({
            tier: "tier3-integrity",
            file: relPath,
            detail:
              "Unallowlisted vendor archive in deps/; register in ALLOWED_VENDOR_TARBALLS and document provenance in README.md",
          });
          continue;
        }
      }
    }

    if (isSelfAuditScript(relPath) || isTier1SkippedVendorLockOrPatch(relPath)) {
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

    for (const rule of TIER1_FORBIDDEN_PATTERNS) {
      if (rule.pattern.test(text)) {
        findings.push({
          tier: "tier1-token",
          file: relPath,
          detail: `Forbidden upstream service/credential token (${rule.label}) detected`,
        });
      }
    }

    if (!isTier2Allowlisted(relPath)) {
      for (const rule of TIER2_BRAND_PATTERNS) {
        if (rule.pattern.test(text)) {
          findings.push({
            tier: "tier2-brand",
            file: relPath,
            detail: `Unallowlisted upstream brand/domain token (${rule.label}) detected`,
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
    if (digest !== LOCKED_WINDOWS_ICO_SHA256) {
      findings.push({
        tier: "tier3-integrity",
        file: icoRel,
        detail: `Windows production icon SHA-256 (${digest}) does not match locked 2A V4 (${LOCKED_WINDOWS_ICO_SHA256})`,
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

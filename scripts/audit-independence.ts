import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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

type TokenRule = { readonly label: string; readonly pattern: RegExp };

const TIER1_FORBIDDEN_PATTERNS: readonly TokenRule[] = [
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

const TIER2_BRAND_PATTERNS: readonly TokenRule[] = [
  { label: "t3.codes", pattern: /\bt3\.codes\b/i },
  { label: "T3 Tools", pattern: /\bt3\s+tools\b/i },
  { label: "T3 Code", pattern: /\bt3\s+code\b/i },
  { label: "pingdotgg", pattern: /\bpingdotgg\b/i },
  { label: "t3code", pattern: /\bt3code\b/i },
];

const ANY_TOKEN = new RegExp(
  [...TIER1_FORBIDDEN_PATTERNS, ...TIER2_BRAND_PATTERNS]
    .map((rule) => rule.pattern.source)
    .join("|"),
  "i",
);

/**
 * Exact third-party open-source fork tarballs locked by `pnpm-lock.yaml` integrity hashes.
 * No other `.tgz` or unreviewed file may be added under `apps/*\/deps/` without registering
 * its exact relative path and documenting its upstream license/commit provenance in `README.md`.
 */
const ALLOWED_VENDOR_TARBALLS: Readonly<Record<string, string>> = {
  "apps/mobile/deps/react-native-enriched-markdown-1.2.0-t3.21-cc403e25.tgz":
    "apps/mobile/deps/README.md",
  "apps/mobile/deps/react-native-screens-5.0.0-t3.63.tgz": "apps/mobile/deps/README.md",
  "apps/web/deps/pierre-words-0.2.2-t3.4-7c04b7f1.tgz": "apps/web/deps/README.md",
};

const VENDOR_PROVENANCE_READMES = new Set([
  "apps/mobile/deps/README.md",
  "apps/web/deps/README.md",
]);

/**
 * Upstream open-source native TTS runtime manifest (`github.com/pingdotgg/audio.cpp`) whose
 * SHA-256-pinned prebuilt libraries back local Read-Aloud synthesis. Still checked by Tier 1.
 */
const AUDIO_CPP_RUNTIME_FILES = new Set([
  "packages/audio-cpp/src/runtime.ts",
  "apps/server/src/speech/LocalSpeechSynthesis.ts",
  "apps/server/src/speech/LocalSpeechSynthesis.test.ts",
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
  "3635dcc5925d11f475e8378521291a26b427500e45d3b4617f1a12e3c9320088";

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
    relPath === "packaging/licenses/notices.config.json" ||
    relPath.endsWith("THIRD_PARTY_NOTICES.md") ||
    relPath.endsWith("third-party-licenses.json") ||
    VENDOR_PROVENANCE_READMES.has(relPath) ||
    AUDIO_CPP_RUNTIME_FILES.has(relPath) ||
    isTier1SkippedVendorLockOrPatch(relPath) ||
    isSelfAuditScript(relPath)
  );
}

class AuditGitError extends Schema.TaggedError<AuditGitError>()("AuditGitError", {
  exitCode: Schema.Number,
}) {
  override get message() {
    return `git ls-files exited with code ${this.exitCode}.`;
  }
}

const listTrackedFiles = Effect.fn("IndependenceAudit.listTrackedFiles")(function* (
  rootDir: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = yield* spawner.spawn(
    ChildProcess.make("git", ["ls-files", "-z"], {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(git.stdout)), git.exitCode],
    { concurrency: 2 },
  );
  if (exitCode !== 0) return yield* new AuditGitError({ exitCode });
  return stdout.split("\0").filter((entry) => entry.length > 0);
}, Effect.scoped);

export const auditRepository = Effect.fn("IndependenceAudit.auditRepository")(function* (
  rootDir: string,
  explicitFiles?: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const trackedFiles = (explicitFiles ?? (yield* listTrackedFiles(rootDir))).map(normalizeRelPath);
  const decoder = new TextDecoder();

  const auditFile = Effect.fnUntraced(function* (relPath: string) {
    const findings: AuditFinding[] = [];
    for (const forbidden of FORBIDDEN_PATHS) {
      if (forbidden.endsWith("/") ? relPath.startsWith(forbidden) : relPath === forbidden) {
        findings.push({
          tier: "tier1-path",
          file: relPath,
          detail: `Forbidden upstream/legacy path remains tracked (${forbidden})`,
        });
      }
    }

    const ext = path.extname(relPath).toLowerCase();
    // Enforce strict allowlist inside apps/*/deps/ so unreviewed archives or code cannot hide there.
    if (isDepsPath(relPath)) {
      const readmeRel = ALLOWED_VENDOR_TARBALLS[relPath];
      if (readmeRel !== undefined) {
        const readmeAbs = path.resolve(rootDir, readmeRel);
        const tarballBase = path.basename(relPath);
        if (!(yield* fs.exists(readmeAbs))) {
          findings.push({
            tier: "tier3-integrity",
            file: relPath,
            detail: `Missing vendor provenance documentation (${readmeRel}) for ${tarballBase}`,
          });
        } else if (!(yield* fs.readFileString(readmeAbs)).includes(tarballBase)) {
          findings.push({
            tier: "tier3-integrity",
            file: readmeRel,
            detail: `Vendor provenance README does not document ${tarballBase}`,
          });
        }
        return findings;
      }

      if (!VENDOR_PROVENANCE_READMES.has(relPath) && [".tgz", ".gz", ".zip"].includes(ext)) {
        findings.push({
          tier: "tier3-integrity",
          file: relPath,
          detail:
            "Unallowlisted vendor archive in deps/; register in ALLOWED_VENDOR_TARBALLS and document provenance in README.md",
        });
        return findings;
      }
    }

    if (isSelfAuditScript(relPath) || isTier1SkippedVendorLockOrPatch(relPath)) return findings;
    if (BINARY_OR_SKIP_EXTENSIONS.has(ext)) return findings;

    const absPath = path.resolve(rootDir, relPath);
    if (!(yield* fs.exists(absPath))) return findings;
    const raw = yield* fs.readFile(absPath);
    if (raw.includes(0)) return findings;
    const text = decoder.decode(raw);
    if (!ANY_TOKEN.test(text)) return findings;

    for (const { label, pattern } of TIER1_FORBIDDEN_PATTERNS) {
      if (!pattern.test(text)) continue;
      findings.push({
        tier: "tier1-token",
        file: relPath,
        detail: `Forbidden upstream service/credential token (${label}) detected`,
      });
    }

    if (isTier2Allowlisted(relPath)) return findings;
    for (const { label, pattern } of TIER2_BRAND_PATTERNS) {
      if (!pattern.test(text)) continue;
      findings.push({
        tier: "tier2-brand",
        file: relPath,
        detail: `Unallowlisted upstream brand/domain token (${label}) detected`,
      });
    }
    return findings;
  }, Effect.exit);

  // Re-emit exits in tracked order, including when a later read fails first.
  const byFile = yield* Stream.fromIterable(trackedFiles).pipe(
    Stream.mapEffect(auditFile, { concurrency: 16 }),
    Stream.flattenEffect(),
    Stream.runCollect,
  );
  const findings = byFile.flat();

  const licensePath = path.resolve(rootDir, "LICENSE");
  if (!(yield* fs.exists(licensePath))) {
    findings.push({
      tier: "tier3-integrity",
      file: "LICENSE",
      detail: "Missing root LICENSE file",
    });
  } else {
    const licenseText = yield* fs.readFileString(licensePath);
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
  const icoPath = path.resolve(rootDir, icoRel);
  if (!(yield* fs.exists(icoPath))) {
    findings.push({
      tier: "tier3-integrity",
      file: icoRel,
      detail: "Missing locked Windows production icon",
    });
  } else {
    const digest = Hex.encode(yield* crypto.digest(Digest.sha256, yield* fs.readFile(icoPath)));
    if (digest !== LOCKED_WINDOWS_ICO_SHA256) {
      findings.push({
        tier: "tier3-integrity",
        file: icoRel,
        detail: `Windows production icon SHA-256 (${digest}) does not match locked CheCode icon (${LOCKED_WINDOWS_ICO_SHA256})`,
      });
    }
  }

  const ghosttyRel =
    "apps/mobile/modules/che-terminal/Vendor/libghostty/GhosttyKit.xcframework/Info.plist";
  if (!(yield* fs.exists(path.resolve(rootDir, ghosttyRel)))) {
    findings.push({
      tier: "tier3-integrity",
      file: ghosttyRel,
      detail: "Missing GhosttyKit.xcframework under che-terminal/Vendor/libghostty",
    });
  }

  return findings;
});

if (import.meta.main) {
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const findings = yield* auditRepository(
      yield* path.fromFileUrl(new URL("..", import.meta.url)),
    );
    if (findings.length > 0) {
      yield* Console.error(`Independence audit failed with ${findings.length} finding(s):`);
      for (const finding of findings) {
        yield* Console.error(`  [${finding.tier}] ${finding.file}: ${finding.detail}`);
      }
      process.exitCode = 1;
    } else {
      yield* Console.log("Independence audit passed (0 Tier-1/Tier-2/Tier-3 violations).");
    }
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]), NodeRuntime.runMain);
}

#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Standalone Node CLI pack sanity checker.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(HERE, "..");
const DESKTOP_DIR = NodePath.join(REPO_ROOT, "apps", "desktop");

const LOCKED_WINDOWS_ICO_SHA256 =
  "3635dcc5925d11f475e8378521291a26b427500e45d3b4617f1a12e3c9320088";

const NSIS_FLAGS: ReadonlyArray<readonly [key: string, expected: string]> = [
  ["oneClick", "false"],
  ["allowToChangeInstallationDirectory", "true"],
  ["unicode", "true"],
  ["differentialPackage", "true"],
  ["deleteAppDataOnUninstall", "false"],
];

function kib(size: number): string {
  return `${(size / 1024).toFixed(1)} KiB`;
}

function checkBuildDesktopArtifact(file: string): readonly string[] {
  if (!NodeFS.existsSync(file)) {
    return ["missing scripts/build-desktop-artifact.ts"];
  }
  const text = NodeFS.readFileSync(file, "utf8");
  const messages: string[] = [];
  for (const [key, expected] of NSIS_FLAGS) {
    const pattern = new RegExp(`\\b${key}\\s*:\\s*${expected}\\b`);
    if (!pattern.test(text)) {
      messages.push(
        `build-desktop-artifact.ts: missing or mismatched NSIS flag ${key}: ${expected}`,
      );
    }
  }
  return messages;
}

function checkInstallerNsh(file: string): readonly string[] {
  if (!NodeFS.existsSync(file)) {
    return ["missing apps/desktop/resources/installer.nsh"];
  }
  const text = NodeFS.readFileSync(file, "utf8");
  const messages: string[] = [];
  if (!text.includes(String.raw`\Checode\app`)) {
    messages.push(String.raw`installer.nsh: missing non-C <Drive>:\Checode\app default target`);
  }
  if (!text.includes("^[D-Z]:")) {
    messages.push("installer.nsh: missing fixed non-C drive filter (`^[D-Z]:`)");
  }
  if (!text.includes("!macro customInit") || !text.includes('Section "-checodePrepareInstDir"')) {
    messages.push(
      "installer.nsh: missing pre-extract $INSTDIR normalization (`customInit` + `-checodePrepareInstDir`)",
    );
  }
  if (!text.includes("checodeWalkLoop")) {
    messages.push(
      "installer.nsh: missing full ancestor-chain DataHome descendant & reparse-point loop",
    );
  }
  const customInstallBody = /!macro customInstall([\s\S]*?)!macroend/.exec(text)?.[1] ?? "";
  if (customInstallBody.includes('StrCpy $INSTDIR "$INSTDIR\\app"')) {
    messages.push(
      "installer.nsh: late `$INSTDIR` mutation inside `customInstall` (must run before file extraction)",
    );
  }
  if (!text.includes("0x0400")) {
    messages.push("installer.nsh: missing NTFS reparse-point / junction guard (`0x0400`)");
  }
  if (!text.includes(".checode-app-install")) {
    messages.push("installer.nsh: missing `.checode-app-install` ownership marker guard");
  }
  if (!text.includes("!macro customRemoveFiles") || !text.includes("Principals.Principal.UserId")) {
    messages.push(
      "installer.nsh: missing data-safe customRemoveFiles or Scheduled Task owner/path verification",
    );
  }
  return messages;
}

function checkBrandIcons(): readonly string[] {
  const icoPath = NodePath.join(REPO_ROOT, "assets", "prod", "che-black-windows.ico");
  if (!NodeFS.existsSync(icoPath)) {
    return ["missing assets/prod/che-black-windows.ico"];
  }
  const digest = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(icoPath)).digest("hex");
  if (digest !== LOCKED_WINDOWS_ICO_SHA256) {
    return [
      `assets/prod/che-black-windows.ico unexpected digest ${digest} (expected locked CheCode icon ${LOCKED_WINDOWS_ICO_SHA256})`,
    ];
  }
  const dmgLatest = NodePath.join(DESKTOP_DIR, "resources", "dmg", "dmg-background-latest.svg");
  if (
    NodeFS.existsSync(dmgLatest) &&
    NodeFS.readFileSync(dmgLatest, "utf8").includes("M33.4509 93V47.56")
  ) {
    return ["dmg-background-latest.svg still contains legacy T3 glyph path"];
  }
  return [];
}

function checkDesktopDist(): { readonly summary: string; readonly messages: readonly string[] } {
  const distDir = NodePath.join(DESKTOP_DIR, "dist-electron");
  const boot = NodePath.join(distDir, "boot.cjs");
  const main = NodePath.join(distDir, "main.cjs");
  const preload = NodePath.join(distDir, "preload.cjs");
  if (!NodeFS.existsSync(main) && !NodeFS.existsSync(boot)) {
    return { summary: "desktop bundle: skipped (not built yet)", messages: [] };
  }
  const messages: string[] = [];
  const sizes: string[] = [];
  for (const [label, target] of [
    ["boot.cjs", boot],
    ["main.cjs", main],
    ["preload.cjs", preload],
  ] as const) {
    if (!NodeFS.existsSync(target)) {
      messages.push(`missing apps/desktop/dist-electron/${label}`);
    } else {
      sizes.push(`${label} ${kib(NodeFS.statSync(target).size)}`);
    }
  }
  return { summary: sizes.join(", "), messages };
}

function checkServerEntry(arg: string | undefined): {
  readonly summary: string;
  readonly messages: readonly string[];
} {
  if (!arg) {
    return { summary: "server entry: optional argv[2] not passed", messages: [] };
  }
  const entry = NodePath.resolve(arg);
  if (!NodeFS.existsSync(entry)) {
    return { summary: "server entry: failed", messages: [`server entry not found: ${entry}`] };
  }
  return { summary: `server entry: ${kib(NodeFS.statSync(entry).size)}`, messages: [] };
}

function main(): void {
  const desktop = checkDesktopDist();
  const server = checkServerEntry(process.argv[2]);
  const failures: readonly string[] = [
    ...checkBuildDesktopArtifact(NodePath.join(REPO_ROOT, "scripts", "build-desktop-artifact.ts")),
    ...checkInstallerNsh(NodePath.join(DESKTOP_DIR, "resources", "installer.nsh")),
    ...checkBrandIcons(),
    ...desktop.messages,
    ...server.messages,
  ];
  for (const failure of failures) {
    process.stdout.write(`FAIL ${failure}\n`);
  }
  if (failures.length > 0) {
    process.exit(1);
  }
  process.stdout.write(
    `pack check OK: nsis ancestor-chain + ownership + reparse/task guards ok; 2A V4 64-char SHA-256 verified; ${desktop.summary}; ${server.summary}\n`,
  );
}

main();

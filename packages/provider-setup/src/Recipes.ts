// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import { pathForRoot as pathFor } from "@cheche/shared/NodePath";
import type { ReleaseAsset } from "./Types.ts";

const SAFE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SHA512_HEX_LENGTH = 128;
const KIRO_RELEASE_BASE = "https://prod.download.cli.kiro.dev/stable/";

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();
// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostArch = (): string => NodeOS.arch();

export interface ReleaseResolutionContext {
  readonly base: string;
  readonly baseUrlOverride?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly fetchJson: (url: string, label?: string) => Promise<unknown>;
  readonly fetchText: (url: string, label?: string) => Promise<string>;
}

export interface CliRecipe {
  readonly id: string;
  readonly displayName: string;
  readonly commandName: string;
  readonly acpCommand: string | undefined;
  readonly acpArgs: readonly string[];
  readonly releaseBase: string | undefined;
  readonly releaseUrl: (base: string, platform?: NodeJS.Platform, arch?: string) => string;
  readonly selectAsset: (
    platform: NodeJS.Platform,
    arch: string,
    manifest: unknown,
  ) => ReleaseAsset | undefined;
  /** Optional multi-step resolver (e.g. wrapper package -> platform package, channel -> manifest). */
  readonly resolveAsset?: (context: ReleaseResolutionContext) => Promise<ReleaseAsset | undefined>;
  readonly archive: "tar-gz" | "zip" | "msi" | "plain";
  readonly archiveFor?: (platform: NodeJS.Platform) => "tar-gz" | "zip" | "msi" | "plain";
  readonly binaryPath: string;
  readonly binaryPathFor?: (platform: NodeJS.Platform) => string;
  readonly binaryCandidates?: readonly string[];
  readonly needsNode: boolean;
  readonly versionArgs: readonly string[];
  readonly loginArgs: readonly string[];
  readonly profileEnv: (profile: { home: string; tmp: string }) => Record<string, string>;
  readonly maxDownloadBytes: number;
}

export interface Launch {
  readonly command: string;
  readonly args: readonly string[];
}

export function acpLaunch(
  recipe: CliRecipe,
  installedExecutable: string | undefined,
): Launch | undefined {
  if (recipe.acpCommand !== undefined) {
    return { command: recipe.acpCommand, args: recipe.acpArgs };
  }
  if (installedExecutable !== undefined) {
    return { command: installedExecutable, args: recipe.acpArgs };
  }
  return undefined;
}

/** Node `.js`/`.mjs`/`.cjs` entrypoints run under `nodeExecutable`; native binaries run directly. */
export function launchCommand(
  _recipe: CliRecipe,
  executablePath: string,
  nodeExecutable: string,
): Launch {
  const isJsEntry = /\.(?:m|c)?js$/i.test(executablePath);
  return isJsEntry
    ? { command: nodeExecutable, args: [executablePath] }
    : { command: executablePath, args: [] };
}

interface KiroPackage {
  readonly targetTriple: string;
  readonly fileType: string;
  readonly variant: string;
  readonly channel: string;
  readonly download: string;
  readonly sha256: string;
  readonly size: number;
}

function selectKiroAsset(
  platform: NodeJS.Platform,
  arch: string,
  manifest: unknown,
): ReleaseAsset | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const raw = manifest as { version?: unknown; packages?: unknown };
  if (typeof raw["version"] !== "string" || !Array.isArray(raw["packages"])) return undefined;
  const version = raw["version"];
  if (!SAFE_VERSION_PATTERN.test(version)) return undefined;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
  if (cpu === undefined) return undefined;
  const target =
    platform === "win32" && arch === "x64"
      ? "x86_64-pc-windows-msvc"
      : platform === "darwin"
        ? "universal-apple-darwin"
        : platform === "linux"
          ? `${cpu}-unknown-linux-gnu`
          : undefined;
  const file =
    platform === "win32"
      ? "kiro-cli-x86_64-pc-windows-msvc.msi"
      : platform === "darwin"
        ? "kirocli-universal-darwin.tar.gz"
        : `kirocli-${cpu}-linux.tar.gz`;
  for (const item of raw["packages"] as readonly unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const pkg = item as KiroPackage;
    if (
      pkg.channel === "stable" &&
      pkg.targetTriple === target &&
      pkg.download === `${version}/${file}` &&
      SHA256_PATTERN.test(pkg.sha256) &&
      pkg.size > 0
    ) {
      return {
        version,
        url: pkg.download,
        digest: { algorithm: "sha256", value: pkg.sha256 },
        size: pkg.size,
      };
    }
  }
  return undefined;
}

export const KIRO_RECIPE: CliRecipe = {
  id: "kiro",
  displayName: "Kiro CLI",
  commandName: "kiro-cli",
  acpCommand: undefined,
  acpArgs: ["acp", "--agent-engine=v3", "--auth-method=cli"],
  needsNode: false,
  releaseBase: KIRO_RELEASE_BASE,
  // The official stable manifest moved under latest/. Existing mirrors serve manifest.json at their root.
  releaseUrl: (base) => `${base}${base === KIRO_RELEASE_BASE ? "latest/" : ""}manifest.json`,
  selectAsset: selectKiroAsset,
  archive: "msi",
  archiveFor: (platform) => (platform === "win32" ? "msi" : "tar-gz"),
  binaryPath: "kirocli/bin/kiro-cli.exe",
  binaryPathFor: (platform) =>
    platform === "win32" ? "kirocli/bin/kiro-cli.exe" : "kirocli/bin/kiro-cli",
  binaryCandidates: [
    "kirocli/bin/kiro-cli.exe",
    "kirocli/bin/kiro-cli",
    "kiro-cli.exe",
    "kiro-cli",
  ],
  versionArgs: ["--version"],
  loginArgs: ["login"],
  profileEnv: (profile) => {
    const p = pathFor(profile.home);
    return {
      KIRO_HOME: profile.home,
      KIRO_RUNTIME_DIR: p.join(profile.home, "runtime"),
      KIRO_CHAT_LOG_FILE: p.join(profile.tmp, "kiro.log"),
      TMP: profile.tmp,
    };
  },
  maxDownloadBytes: 768 * 1024 * 1024,
};

function decodeNpmVersionEntry(version: string, entry: unknown): ReleaseAsset | undefined {
  if (!SAFE_VERSION_PATTERN.test(version) || typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const dist = (entry as Record<string, unknown>)["dist"] as
    | { tarball?: unknown; integrity?: unknown; unpackedSize?: unknown }
    | undefined;
  if (
    typeof dist?.["tarball"] !== "string" ||
    typeof dist?.["integrity"] !== "string" ||
    !dist["integrity"].startsWith("sha512-")
  ) {
    return undefined;
  }
  const hex = Buffer.from(dist["integrity"].slice("sha512-".length), "base64").toString("hex");
  if (hex.length !== SHA512_HEX_LENGTH) return undefined;
  return {
    version,
    url: dist["tarball"],
    digest: { algorithm: "sha512", value: hex },
    size: typeof dist["unpackedSize"] === "number" ? dist["unpackedSize"] : 0,
  };
}

function selectNpmAsset(
  _platform: NodeJS.Platform,
  _arch: string,
  manifest: unknown,
): ReleaseAsset | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const raw = manifest as { "dist-tags"?: unknown; versions?: unknown };
  const latest =
    typeof raw["dist-tags"] === "object" && raw["dist-tags"] !== null
      ? (raw["dist-tags"] as Record<string, unknown>)["latest"]
      : undefined;
  if (
    typeof latest !== "string" ||
    typeof raw["versions"] !== "object" ||
    raw["versions"] === null
  ) {
    return undefined;
  }
  const versions = raw["versions"] as Record<string, unknown>;
  return decodeNpmVersionEntry(latest, versions[latest]);
}

function claudePlatformPackage(
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): string {
  const normalizedArch = arch === "arm64" ? "arm64" : "x64";
  if (platform === "win32") return `@anthropic-ai%2Fclaude-code-win32-${normalizedArch}`;
  if (platform === "darwin") return `@anthropic-ai%2Fclaude-code-darwin-${normalizedArch}`;
  return `@anthropic-ai%2Fclaude-code-linux-${normalizedArch}`;
}

export const CLAUDE_RECIPE: CliRecipe = {
  id: "claude",
  displayName: "Claude Code",
  commandName: "claude",
  acpCommand: undefined,
  acpArgs: [],
  needsNode: true,
  releaseBase: "https://registry.npmjs.org/",
  releaseUrl: (base, platform = hostPlatform(), arch = hostArch()) =>
    `${base}${claudePlatformPackage(platform, arch)}`,
  selectAsset: selectNpmAsset,
  archive: "tar-gz",
  binaryPath: "package/cli.js",
  binaryPathFor: (platform) => (platform === "win32" ? "package/claude.exe" : "package/claude"),
  binaryCandidates: ["package/claude.exe", "package/claude", "package/cli.js"],
  versionArgs: ["--version"],
  loginArgs: ["auth", "login"],
  profileEnv: (profile) => ({ CLAUDE_CONFIG_DIR: profile.home, TMP: profile.tmp }),
  maxDownloadBytes: 768 * 1024 * 1024,
};

function codexPlatformSuffix(
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): string {
  const normalizedArch = arch === "arm64" ? "arm64" : "x64";
  if (platform === "win32") return `win32-${normalizedArch}`;
  if (platform === "darwin") return `darwin-${normalizedArch}`;
  return `linux-${normalizedArch}`;
}

export function codexPlatformPackage(
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): string {
  return `@openai%2Fcodex-${codexPlatformSuffix(platform, arch)}`;
}

function selectCodexAsset(
  platform: NodeJS.Platform,
  arch: string,
  manifest: unknown,
): ReleaseAsset | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const raw = manifest as { "dist-tags"?: unknown; versions?: unknown };
  const latest =
    typeof raw["dist-tags"] === "object" && raw["dist-tags"] !== null
      ? (raw["dist-tags"] as Record<string, unknown>)["latest"]
      : undefined;
  if (
    typeof latest !== "string" ||
    typeof raw["versions"] !== "object" ||
    raw["versions"] === null
  ) {
    return undefined;
  }
  const versions = raw["versions"] as Record<string, unknown>;
  const taggedVersion = `${latest}-${codexPlatformSuffix(platform, arch)}`;
  // npm publishes the native packages as aliased versions of @openai/codex.
  const wrapper = versions[latest] as
    | { optionalDependencies?: Record<string, unknown> }
    | undefined;
  const alias =
    wrapper?.optionalDependencies?.[decodeURIComponent(codexPlatformPackage(platform, arch))];
  if (alias !== undefined && alias !== `npm:@openai/codex@${taggedVersion}`) return undefined;
  const tagged = decodeNpmVersionEntry(taggedVersion, versions[taggedVersion]);
  return tagged && { ...tagged, version: latest };
}

export const CODEX_RECIPE: CliRecipe = {
  id: "codex",
  displayName: "Codex CLI",
  commandName: "codex",
  acpCommand: undefined,
  acpArgs: ["app-server"],
  needsNode: false,
  releaseBase: "https://registry.npmjs.org/",
  releaseUrl: (base) => `${base}@openai%2Fcodex`,
  selectAsset: selectCodexAsset,
  archive: "tar-gz",
  binaryPath: "package/vendor/codex",
  binaryPathFor: (platform) =>
    platform === "win32" ? "package/vendor/codex.exe" : "package/vendor/codex",
  binaryCandidates: ["package/vendor/codex.exe", "package/vendor/codex", "codex.exe", "codex"],
  versionArgs: ["--version"],
  loginArgs: ["login"],
  profileEnv: (profile) => ({ CODEX_HOME: profile.home, TMP: profile.tmp }),
  maxDownloadBytes: 768 * 1024 * 1024,
};

export const GEMINI_RECIPE: CliRecipe = {
  id: "gemini",
  displayName: "Gemini CLI",
  commandName: "gemini",
  acpCommand: undefined,
  acpArgs: ["--experimental-acp"],
  needsNode: true,
  releaseBase: "https://registry.npmjs.org/",
  releaseUrl: (base) => `${base}@google%2Fgemini-cli`,
  selectAsset: selectNpmAsset,
  archive: "tar-gz",
  binaryPath: "package/bundle/gemini.js",
  binaryCandidates: ["package/bundle/gemini.js"],
  versionArgs: ["--version"],
  loginArgs: [],
  profileEnv: (profile) => ({ GEMINI_CLI_HOME: profile.home, TMP: profile.tmp }),
  maxDownloadBytes: 512 * 1024 * 1024,
};

function opencodePlatformPackage(
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): string {
  const normalizedArch = arch === "arm64" ? "arm64" : "x64";
  if (platform === "win32") return `@opencode%2Fcli-windows-${normalizedArch}`;
  if (platform === "darwin") return `@opencode%2Fcli-darwin-${normalizedArch}`;
  return `@opencode%2Fcli-linux-${normalizedArch}`;
}

export const OPENCODE_RECIPE: CliRecipe = {
  id: "opencode",
  displayName: "OpenCode CLI",
  commandName: "opencode",
  acpCommand: undefined,
  acpArgs: ["acp"],
  needsNode: false,
  releaseBase: "https://registry.npmjs.org/",
  releaseUrl: (base, platform = hostPlatform(), arch = hostArch()) =>
    `${base}${opencodePlatformPackage(platform, arch)}`,
  selectAsset: selectNpmAsset,
  archive: "tar-gz",
  binaryPath: "package/bin/opencode",
  binaryPathFor: (platform) =>
    platform === "win32" ? "package/bin/opencode.exe" : "package/bin/opencode",
  binaryCandidates: [
    "package/bin/opencode.exe",
    "package/bin/opencode",
    "opencode.exe",
    "opencode",
  ],
  versionArgs: ["--version"],
  loginArgs: ["auth", "login"],
  profileEnv: (profile) => {
    const p = pathFor(profile.home);
    return {
      XDG_CONFIG_HOME: p.join(profile.home, ".config"),
      XDG_DATA_HOME: p.join(profile.home, ".local", "share"),
      TMP: profile.tmp,
    };
  },
  maxDownloadBytes: 768 * 1024 * 1024,
};

function selectPiAsset(
  platform: NodeJS.Platform,
  arch: string,
  manifest: unknown,
): ReleaseAsset | undefined {
  if (!isNativeCliPlatform(platform, arch) || typeof manifest !== "object" || manifest === null) {
    return undefined;
  }
  const release = manifest as {
    tag_name?: unknown;
    assets?: unknown;
    draft?: unknown;
    prerelease?: unknown;
  };
  const version = typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
  if (
    !SAFE_VERSION_PATTERN.test(version) ||
    release.draft ||
    release.prerelease ||
    !Array.isArray(release.assets)
  ) {
    return undefined;
  }
  const name = platform === "win32" ? `pi-windows-${arch}.zip` : `pi-${platform}-${arch}.tar.gz`;
  for (const item of release.assets as readonly unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const asset = item as {
      name?: unknown;
      browser_download_url?: unknown;
      digest?: unknown;
      size?: unknown;
    };
    if (
      asset.name !== name ||
      typeof asset.browser_download_url !== "string" ||
      typeof asset.digest !== "string" ||
      typeof asset.size !== "number" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0
    )
      continue;
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest)?.[1];
    if (digest)
      return {
        version,
        url: asset.browser_download_url,
        digest: { algorithm: "sha256", value: digest },
        size: asset.size,
      };
  }
  return undefined;
}

export const PI_RECIPE: CliRecipe = {
  id: "pi",
  displayName: "Pi",
  commandName: "pi",
  acpCommand: undefined,
  acpArgs: ["--mode", "rpc"],
  needsNode: false,
  releaseBase: "https://api.github.com/repos/earendil-works/pi/releases/",
  releaseUrl: (base) => `${base}latest`,
  selectAsset: selectPiAsset,
  archive: "tar-gz",
  archiveFor: (platform) => (platform === "win32" ? "zip" : "tar-gz"),
  binaryPath: "pi/pi",
  binaryPathFor: (platform) => (platform === "win32" ? "pi.exe" : "pi/pi"),
  versionArgs: ["--version"],
  loginArgs: [],
  profileEnv: (profile) => ({ PI_CODING_AGENT_DIR: profile.home, TMP: profile.tmp }),
  maxDownloadBytes: 256 * 1024 * 1024,
};

function grokPlatformPackageName(
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): string | undefined {
  if (!isNativeCliPlatform(platform, arch)) return undefined;
  return `@xai-official/grok-${platform}-${arch}`;
}

async function resolveGrokAsset(
  context: ReleaseResolutionContext,
): Promise<ReleaseAsset | undefined> {
  const platformPkg = grokPlatformPackageName(context.platform, context.arch);
  if (!platformPkg) return undefined;
  const base = context.base.endsWith("/") ? context.base : `${context.base}/`;
  const wrapper = await context.fetchJson(
    `${base}@xai-official%2Fgrok/latest`,
    "Grok release manifest",
  );
  if (typeof wrapper !== "object" || wrapper === null) return undefined;
  const rawWrapper = wrapper as {
    version?: unknown;
    "dist-tags"?: unknown;
    versions?: unknown;
    optionalDependencies?: unknown;
  };
  let latestVersion = typeof rawWrapper.version === "string" ? rawWrapper.version : undefined;
  let optionalDeps =
    typeof rawWrapper.optionalDependencies === "object" && rawWrapper.optionalDependencies !== null
      ? (rawWrapper.optionalDependencies as Record<string, unknown>)
      : undefined;
  if (
    !latestVersion &&
    typeof rawWrapper["dist-tags"] === "object" &&
    rawWrapper["dist-tags"] !== null
  ) {
    const tagLatest = (rawWrapper["dist-tags"] as Record<string, unknown>)["latest"];
    if (typeof tagLatest === "string") {
      latestVersion = tagLatest;
      const versions = rawWrapper.versions as Record<string, unknown> | undefined;
      const entry = versions?.[tagLatest] as { optionalDependencies?: unknown } | undefined;
      if (typeof entry?.optionalDependencies === "object" && entry.optionalDependencies !== null) {
        optionalDeps = entry.optionalDependencies as Record<string, unknown>;
      }
    }
  }
  const pinnedPlatformVersion =
    typeof optionalDeps?.[platformPkg] === "string" ? optionalDeps[platformPkg] : latestVersion;
  if (!pinnedPlatformVersion || !SAFE_VERSION_PATTERN.test(pinnedPlatformVersion)) {
    return undefined;
  }
  const encodedPkg = encodeURIComponent(platformPkg);
  const platformManifest = await context.fetchJson(
    `${base}${encodedPkg}/${encodeURIComponent(pinnedPlatformVersion)}`,
    "Grok platform package manifest",
  );
  return decodeNpmVersionEntry(pinnedPlatformVersion, platformManifest);
}

export const GROK_RECIPE: CliRecipe = {
  id: "grok",
  displayName: "Grok Build CLI",
  commandName: "grok",
  acpCommand: undefined,
  acpArgs: ["agent", "stdio"],
  needsNode: false,
  releaseBase: "https://registry.npmjs.org/",
  releaseUrl: (base) => `${base}@xai-official%2Fgrok/latest`,
  selectAsset: selectNpmAsset,
  resolveAsset: resolveGrokAsset,
  archive: "tar-gz",
  binaryPath: "package/bin/grok",
  binaryPathFor: (platform) => (platform === "win32" ? "package/bin/grok.exe" : "package/bin/grok"),
  binaryCandidates: ["package/bin/grok.exe", "package/bin/grok", "grok.exe", "grok"],
  versionArgs: ["--version"],
  loginArgs: ["login"],
  profileEnv: (profile) => ({ GROK_HOME: profile.home, TMP: profile.tmp }),
  maxDownloadBytes: 512 * 1024 * 1024,
};

function museArtifactKey(platform: NodeJS.Platform, arch: string): string | undefined {
  if (!isNativeCliPlatform(platform, arch)) return undefined;
  const cpu = arch === "arm64" ? "aarch64" : "x86";
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux";
  return `${cpu}_${os}`;
}

function selectMuseAsset(
  platform: NodeJS.Platform,
  arch: string,
  manifest: unknown,
): ReleaseAsset | undefined {
  const key = museArtifactKey(platform, arch);
  if (!key || typeof manifest !== "object" || manifest === null) return undefined;
  const raw = manifest as {
    version?: unknown;
    checksum_algorithm?: unknown;
    artifacts?: unknown;
  };
  if (
    typeof raw.version !== "string" ||
    !SAFE_VERSION_PATTERN.test(raw.version) ||
    (raw.checksum_algorithm !== undefined && raw.checksum_algorithm !== "sha256") ||
    typeof raw.artifacts !== "object" ||
    raw.artifacts === null
  ) {
    return undefined;
  }
  const artifact = (raw.artifacts as Record<string, unknown>)[key] as
    | { url?: unknown; checksum?: unknown; size?: unknown }
    | undefined;
  if (
    !artifact ||
    typeof artifact.url !== "string" ||
    typeof artifact.checksum !== "string" ||
    !SHA256_PATTERN.test(artifact.checksum) ||
    typeof artifact.size !== "number" ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size <= 0
  ) {
    return undefined;
  }
  return {
    version: raw.version,
    url: artifact.url,
    digest: { algorithm: "sha256", value: artifact.checksum.toLowerCase() },
    size: artifact.size,
  };
}

async function resolveMuseAsset(
  context: ReleaseResolutionContext,
): Promise<ReleaseAsset | undefined> {
  const base = context.base.endsWith("/") ? context.base : `${context.base}/`;
  const channel = await context.fetchJson(`${base}muse-stable`, "Muse release channel");
  if (typeof channel !== "object" || channel === null) return undefined;
  const direct = selectMuseAsset(context.platform, context.arch, channel);
  if (direct) return direct;
  const manifestUrl = (channel as { manifest_url?: unknown }).manifest_url;
  if (typeof manifestUrl !== "string" || manifestUrl.trim().length === 0) return undefined;
  let resolvedManifestUrl: string;
  try {
    resolvedManifestUrl = new URL(manifestUrl.trim(), base).toString();
  } catch {
    resolvedManifestUrl = manifestUrl.trim();
  }
  const manifest = await context.fetchJson(resolvedManifestUrl, "Muse release manifest");
  return selectMuseAsset(context.platform, context.arch, manifest);
}

export const MUSE_RECIPE: CliRecipe = {
  id: "muse",
  displayName: "Muse Code CLI",
  commandName: "muse",
  acpCommand: undefined,
  acpArgs: [],
  needsNode: false,
  releaseBase: "https://api.meta.ai/muse-code/channels/",
  releaseUrl: (base) => `${base}muse-stable`,
  selectAsset: selectMuseAsset,
  resolveAsset: resolveMuseAsset,
  archive: "plain",
  binaryPath: "muse",
  binaryPathFor: (platform) => (platform === "win32" ? "muse.exe" : "muse"),
  binaryCandidates: ["muse.exe", "muse"],
  versionArgs: ["--version"],
  loginArgs: ["login"],
  profileEnv: (profile) => ({ TMP: profile.tmp }),
  maxDownloadBytes: 1024 * 1024 * 1024,
};

async function resolveFxAsset(
  context: ReleaseResolutionContext,
): Promise<ReleaseAsset | undefined> {
  if (context.platform !== "darwin" && context.platform !== "linux") return undefined;
  const cpu = context.arch === "arm64" ? "aarch64" : context.arch === "x64" ? "x86_64" : undefined;
  if (!cpu) return undefined;
  const os = context.platform === "darwin" ? "macos" : "linux";
  const base = context.base.endsWith("/") ? context.base : `${context.base}/`;
  const rawTag = (await context.fetchText(`${base}latest.txt`, "fx latest version")).trim();
  const version = rawTag.replace(/^v/i, "");
  if (!rawTag || !SAFE_VERSION_PATTERN.test(version)) return undefined;
  const fileName = `fx-${os}-${cpu}.tar.gz`;
  const checksumText = await context.fetchText(
    `${base}${encodeURIComponent(rawTag)}/${fileName}.sha256`,
    "fx release checksum",
  );
  const sha256 = checksumText.trim().split(/\s+/, 1)[0];
  if (!sha256 || !SHA256_PATTERN.test(sha256)) return undefined;
  return {
    version,
    url: `${base}${encodeURIComponent(rawTag)}/${fileName}`,
    digest: { algorithm: "sha256", value: sha256.toLowerCase() },
    size: 0,
  };
}

export const FX_RECIPE: CliRecipe = {
  id: "fx",
  displayName: "fx CLI",
  commandName: "fx",
  acpCommand: undefined,
  acpArgs: ["acp"],
  needsNode: false,
  releaseBase: "https://releases.fx.sh/",
  releaseUrl: (base) => `${base}latest.txt`,
  selectAsset: () => undefined,
  resolveAsset: resolveFxAsset,
  archive: "tar-gz",
  binaryPath: "fx",
  binaryCandidates: ["fx"],
  versionArgs: ["--version"],
  loginArgs: ["login"],
  profileEnv: (profile) => ({ TMP: profile.tmp }),
  maxDownloadBytes: 256 * 1024 * 1024,
};

function isNativeCliPlatform(platform: NodeJS.Platform, arch: string): boolean {
  return (
    (platform === "win32" || platform === "darwin" || platform === "linux") &&
    (arch === "x64" || arch === "arm64")
  );
}

/** Native releases handled by the in-app installer on the selected environment. */
export function supportsManagedRecipe(
  recipe: CliRecipe,
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = hostArch(),
): boolean {
  return (
    isNativeCliPlatform(platform, arch) &&
    !(recipe.id === "kiro" && platform === "win32" && arch !== "x64") &&
    !(recipe.id === "fx" && platform === "win32")
  );
}

function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && env[key] !== undefined) return env[key];
  }
  return undefined;
}

export function resolveRegistryMirrorOverride(
  recipeId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (recipeId === "kiro" || recipeId === "pi" || recipeId === "muse" || recipeId === "fx") {
    const envVar =
      recipeId === "kiro"
        ? "CHECODE_KIRO_RELEASE_BASE"
        : recipeId === "pi"
          ? "CHECODE_PI_RELEASE_BASE"
          : recipeId === "muse"
            ? "CHECODE_MUSE_RELEASE_BASE"
            : "CHECODE_FX_RELEASE_BASE";
    const base = readEnvValue(env, envVar)?.trim();
    return base ? (base.endsWith("/") ? base : `${base}/`) : undefined;
  }
  const npmMirror = (
    readEnvValue(env, "CHECODE_NPM_REGISTRY") ?? readEnvValue(env, "NPM_CONFIG_REGISTRY")
  )?.trim();
  return npmMirror ? (npmMirror.endsWith("/") ? npmMirror : `${npmMirror}/`) : undefined;
}

export const BUILT_IN_RECIPES: readonly CliRecipe[] = [
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  GROK_RECIPE,
  KIRO_RECIPE,
  MUSE_RECIPE,
  GEMINI_RECIPE,
  OPENCODE_RECIPE,
  PI_RECIPE,
  FX_RECIPE,
];

// Codex and Antigravity have their own installation controllers.
const managedDriverRecipes = new Map<string, CliRecipe>([
  ["claudeAgent", CLAUDE_RECIPE],
  ["grok", GROK_RECIPE],
  ["kiro", KIRO_RECIPE],
  ["muse", MUSE_RECIPE],
  ["opencode", OPENCODE_RECIPE],
  ["pi", PI_RECIPE],
  ["fx", FX_RECIPE],
]);

export const recipeForDriver = (driver: string): CliRecipe | undefined =>
  managedDriverRecipes.get(driver);

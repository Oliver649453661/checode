import * as path from "node:path";
import type { ReleaseAsset } from "./Types.ts";

const SAFE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SHA512_HEX_LENGTH = 128;

export interface CliRecipe {
	readonly id: string;
	readonly displayName: string;
	/** Bare command name used for PATH discovery. */
	readonly commandName: string;
	/**
	 * How an ACP session launches this CLI: when acpCommand is undefined the
	 * CLI executable itself is started with acpArgs (native ACP mode);
	 * otherwise acpCommand is an adapter command (e.g. an npx package).
	 */
	readonly acpCommand: string | undefined;
	readonly acpArgs: readonly string[];
	/** Release base URL; undefined = not manifest-installable (discovery+login only). */
	readonly releaseBase: string | undefined;
	/** Manifest URL for a given base — mirrors/proxies swap the base only. */
	readonly releaseUrl: (base: string) => string;
	/** Pick this machine's asset from a decoded manifest. */
	readonly selectAsset: (
		platform: NodeJS.Platform,
		arch: string,
		manifest: unknown,
	) => ReleaseAsset | undefined;
	readonly archive: "tar-gz" | "zip" | "msi" | "plain";
	/** Executable path relative to the extracted tree. */
	readonly binaryPath: string;
	/** true = the extracted entry is a node script and must run under a node runtime. */
	readonly needsNode: boolean;
	readonly versionArgs: readonly string[];
	readonly loginArgs: readonly string[];
	/** Redirect the CLI's state into the isolated profile (per-instance isolation). */
	readonly profileEnv: (profile: { home: string; tmp: string }) => Record<string, string>;
	readonly maxDownloadBytes: number;
}

export interface Launch {
	readonly command: string;
	readonly args: readonly string[];
}

/** Compose the ACP launch for a recipe given the CLI executable (when used directly). */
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

/**
 * Wrap an installed executable for execution: node scripts run under the
 * provided node runtime, native binaries run directly.
 */
export function launchCommand(
	recipe: CliRecipe,
	executablePath: string,
	nodeExecutable: string,
): Launch {
	return recipe.needsNode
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
	acpArgs: ["chat", "--acp"],
	needsNode: false,
	releaseBase: "https://prod.download.cli.kiro.dev/stable/",
	releaseUrl: (base) => `${base}manifest.json`,
	selectAsset: selectKiroAsset,
	archive: "msi",
	binaryPath: "kirocli/bin/kiro-cli.exe",
	versionArgs: ["--version"],
	loginArgs: ["login"],
	profileEnv: (profile) => ({
		KIRO_HOME: profile.home,
		KIRO_RUNTIME_DIR: path.win32.join(profile.home, "runtime"),
		KIRO_CHAT_LOG_FILE: path.win32.join(profile.tmp, "kiro.log"),
		TMP: profile.tmp,
	}),
	maxDownloadBytes: 768 * 1024 * 1024,
};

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
		!SAFE_VERSION_PATTERN.test(latest) ||
		typeof raw["versions"] !== "object" ||
		raw["versions"] === null
	) {
		return undefined;
	}
	const entry = (raw["versions"] as Record<string, unknown>)[latest];
	if (typeof entry !== "object" || entry === null) return undefined;
	const dist = (entry as Record<string, unknown>)["dist"] as
		| { tarball?: unknown; integrity?: unknown }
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
		version: latest,
		url: dist["tarball"],
		digest: { algorithm: "sha512", value: hex },
		size: 0,
	};
}

export const CLAUDE_RECIPE: CliRecipe = {
	id: "claude",
	displayName: "Claude Code",
	commandName: "claude",
	acpCommand: "npx",
	acpArgs: ["-y", "@zed-industries/claude-code-acp"],
	needsNode: true,
	releaseBase: "https://registry.npmjs.org/",
	releaseUrl: (base) => `${base}@anthropic-ai%2Fclaude-code`,
	selectAsset: selectNpmAsset,
	archive: "tar-gz",
	binaryPath: "package/cli.js",
	versionArgs: ["--version"],
	loginArgs: ["auth", "login"],
	profileEnv: (profile) => ({ CLAUDE_CONFIG_DIR: profile.home, TMP: profile.tmp }),
	maxDownloadBytes: 512 * 1024 * 1024,
};

/**
 * `@openai/codex` publishes its Rust binary inside platform-scoped optional
 * npm packages (`@openai/codex-win32-x64`, etc.); the top-level wrapper tarball
 * contains only a JS launcher without `vendor/codex.exe`.
 */
function codexPlatformPackage(): string {
	if (process.platform === "win32") {
		return process.arch === "arm64"
			? "@openai%2Fcodex-win32-arm64"
			: "@openai%2Fcodex-win32-x64";
	}
	if (process.platform === "darwin") {
		return process.arch === "arm64"
			? "@openai%2Fcodex-darwin-arm64"
			: "@openai%2Fcodex-darwin-x64";
	}
	return process.arch === "arm64" ? "@openai%2Fcodex-linux-arm64" : "@openai%2Fcodex-linux-x64";
}

export const CODEX_RECIPE: CliRecipe = {
	id: "codex",
	displayName: "Codex CLI",
	commandName: "codex",
	acpCommand: "npx",
	acpArgs: ["-y", "@zed-industries/codex-acp"],
	needsNode: false,
	releaseBase: "https://registry.npmjs.org/",
	releaseUrl: (base) => `${base}${codexPlatformPackage()}`,
	selectAsset: selectNpmAsset,
	archive: "tar-gz",
	binaryPath:
		process.platform === "win32" ? "package/vendor/codex.exe" : "package/vendor/codex",
	versionArgs: ["--version"],
	loginArgs: ["login"],
	profileEnv: (profile) => ({ CODEX_HOME: profile.home, TMP: profile.tmp }),
	maxDownloadBytes: 512 * 1024 * 1024,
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
	versionArgs: ["--version"],
	loginArgs: [],
	profileEnv: (profile) => ({ GEMINI_CLI_HOME: profile.home, TMP: profile.tmp }),
	maxDownloadBytes: 512 * 1024 * 1024,
};

export const OPENCODE_RECIPE: CliRecipe = {
	id: "opencode",
	displayName: "OpenCode CLI",
	commandName: "opencode",
	acpCommand: undefined,
	acpArgs: ["acp"],
	needsNode: true,
	releaseBase: "https://registry.npmjs.org/",
	releaseUrl: (base) => `${base}opencode-ai`,
	selectAsset: selectNpmAsset,
	archive: "tar-gz",
	binaryPath: "package/bin/opencode",
	versionArgs: ["--version"],
	loginArgs: ["auth", "login"],
	profileEnv: (profile) => ({ XDG_CONFIG_HOME: path.join(profile.home, ".config"), XDG_DATA_HOME: path.join(profile.home, ".local", "share"), TMP: profile.tmp }),
	maxDownloadBytes: 512 * 1024 * 1024,
};

export function resolveRegistryMirrorOverride(recipeId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (recipeId === "kiro") {
		const kiroMirror = env["CHECODE_KIRO_RELEASE_BASE"]?.trim();
		return kiroMirror ? (kiroMirror.endsWith("/") ? kiroMirror : `${kiroMirror}/`) : undefined;
	}
	const npmMirror = (env["CHECODE_NPM_REGISTRY"] ?? env["NPM_CONFIG_REGISTRY"])?.trim();
	return npmMirror ? (npmMirror.endsWith("/") ? npmMirror : `${npmMirror}/`) : undefined;
}

export const BUILT_IN_RECIPES: readonly CliRecipe[] = [
	CLAUDE_RECIPE,
	CODEX_RECIPE,
	KIRO_RECIPE,
	GEMINI_RECIPE,
	OPENCODE_RECIPE,
];

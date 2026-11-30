// node-only module: import from "@cheche/shared/SpawnCli" in server, provider,
// desktop, and build scripts. Browser-safe code must never import this file.
//
// Solves three Windows process pitfalls in one place:
// 1. Node 24 CVE-2024-27980 throws EINVAL when spawning `.cmd` shims (claude.cmd,
//    codex.cmd, vite.cmd, npx.cmd) without `shell: true`, while `shell: true`
//    risks metacharacter injection. We parse npm/pnpm `.cmd` shims to extract
//    their underlying JS entrypoint and run Node directly without a shell.
// 2. Child processes inherit system temp folders unless `TMP`, `TEMP`, and
//    `NPM_CONFIG_CACHE` are explicitly created and redirected into `<dataRoot>\tmp`.
// 3. `child.kill()` on Windows leaves grandchild orphans; `killProcessTreeSync`
//    reaps the entire PID tree via `taskkill /pid <pid> /T /F`.
import {
	spawn,
	spawnSync,
	type ChildProcess,
	type SpawnOptions,
} from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import process from "node:process";

export interface ResolvedCliCommand {
	readonly file: string;
	readonly args: string[];
	readonly shell: boolean;
}

const isExistingFile = (candidate: string): boolean => {
	try {
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
};

/** Locate `command` along `PATH` on Windows using executable extension precedence. */
function locateOnWindowsPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
	const hasPathSeparator =
		command.includes("\\") || command.includes("/") || command.includes(":");
	const hasExt = path.win32.extname(command) !== "";
	if (hasPathSeparator) {
		if (isExistingFile(command)) return command;
		if (!hasExt) {
			for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
				if (isExistingFile(`${command}${ext}`)) return `${command}${ext}`;
			}
		}
		return undefined;
	}
	const rawPath = env["PATH"] ?? env["Path"] ?? "";
	const dirs = rawPath.split(";").filter((entry) => entry.trim().length > 0);
	const exts = [".exe", ".cmd", ".bat", ".com"];
	for (const dir of dirs) {
		const cleanDir = dir.replace(/^"(.*)"$/, "$1");
		if (hasExt) {
			const exact = path.join(cleanDir, command);
			if (isExistingFile(exact)) return exact;
		} else {
			for (const ext of exts) {
				const full = path.join(cleanDir, `${command}${ext}`);
				if (isExistingFile(full)) return full;
			}
		}
	}
	return undefined;
}

/**
 * Extracts the target `.js` / `.mjs` / `.cjs` entrypoint from a standard npm,
 * pnpm, or corepack `.cmd` wrapper so Node can execute it directly with no shell.
 */
export function parseCmdShimJsEntry(cmdFilePath: string): string | undefined {
	let content: string;
	try {
		content = fs.readFileSync(cmdFilePath, "utf8");
	} catch {
		return undefined;
	}
	const baseDir = path.dirname(cmdFilePath);
	const patterns = [
		/"%~dp0[\\/]([^"]+\.(?:m|c)?js)"/i,
		/"%dp0%[\\/]([^"]+\.(?:m|c)?js)"/i,
		/'%~dp0[\\/]([^']+\.(?:m|c)?js)'/i,
		/'%dp0%[\\/]([^']+\.(?:m|c)?js)'/i,
	];
	for (const regex of patterns) {
		const match = regex.exec(content);
		if (match?.[1] !== undefined) {
			const candidate = path.resolve(baseDir, match[1].replace(/[\\/]/g, path.sep));
			if (isExistingFile(candidate)) return candidate;
		}
	}
	return undefined;
}

function resolveNodeExecutable(env: NodeJS.ProcessEnv): string {
	// Inside packaged Electron main, process.execPath is Checode.exe; passing
	// ELECTRON_RUN_AS_NODE=1 turns it into a standard Node runtime.
	const explicit = env["CHECODE_NODE_EXE"];
	if (explicit !== undefined && isExistingFile(explicit)) return explicit;
	return process.execPath;
}

/**
 * Resolves `command` + `args` into a safe `child_process.spawn` invocation.
 */
export function resolveCliLaunch(
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): ResolvedCliCommand {
	if (platform !== "win32") {
		return { file: command, args: [...args], shell: false };
	}
	const located = locateOnWindowsPath(command, env) ?? command;
	const lower = located.toLowerCase();
	if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
		const jsEntry = parseCmdShimJsEntry(located);
		if (jsEntry !== undefined) {
			return {
				file: resolveNodeExecutable(env),
				args: [jsEntry, ...args],
				shell: false,
			};
		}
		// Non-Node batch script: invoke cmd.exe explicitly with /d /s /c.
		const comspec = env["ComSpec"] ?? "cmd.exe";
		return {
			file: comspec,
			args: ["/d", "/s", "/c", located, ...args],
			shell: false,
		};
	}
	return { file: located, args: [...args], shell: false };
}

export interface IsolatedEnvOptions {
	readonly baseEnv?: NodeJS.ProcessEnv | undefined;
	/** Sanctioned data-root temp directory (never on system drive). */
	readonly tmpDir?: string | undefined;
	/** Per-instance isolated home directory when configured. */
	readonly profileDir?: string | undefined;
	/** Provider-specific home env var (e.g. CODEX_HOME, CLAUDE_CONFIG_DIR). */
	readonly homeEnvKey?: string | undefined;
	/** Explicit user/instance env overrides; merged last. */
	readonly extraEnv?: Readonly<Record<string, string>> | undefined;
}

/**
 * Assembles a child-process environment that guarantees `TMP`, `TEMP`, `TMPDIR`,
 * and `NPM_CONFIG_CACHE` exist on the data drive rather than leaking to C:.
 */
export function buildIsolatedEnv(options: IsolatedEnvOptions): NodeJS.ProcessEnv {
	const base = options.baseEnv ?? process.env;
	const effectiveTmp =
		options.profileDir !== undefined
			? path.join(options.profileDir, "tmp")
			: options.tmpDir;

	const isolated: Record<string, string | undefined> = { ...base };

	if (options.profileDir !== undefined) {
		fs.mkdirSync(options.profileDir, { recursive: true });
		if (options.homeEnvKey !== undefined) {
			isolated[options.homeEnvKey] = options.profileDir;
		}
		isolated["XDG_CONFIG_HOME"] = path.join(options.profileDir, ".config");
		isolated["XDG_CACHE_HOME"] = path.join(options.profileDir, ".cache");
	}

	if (effectiveTmp !== undefined) {
		const npmCache = path.join(effectiveTmp, "npm-cache");
		fs.mkdirSync(effectiveTmp, { recursive: true });
		fs.mkdirSync(npmCache, { recursive: true });
		isolated["TMP"] = effectiveTmp;
		isolated["TEMP"] = effectiveTmp;
		isolated["TMPDIR"] = effectiveTmp;
		isolated["NPM_CONFIG_CACHE"] = npmCache;
	}

	// When process.execPath is Electron, ensure JS CLI shims run in Node mode.
	if (process.versions["electron"] !== undefined) {
		isolated["ELECTRON_RUN_AS_NODE"] = "1";
	}

	if (options.extraEnv !== undefined) {
		for (const [key, value] of Object.entries(options.extraEnv)) {
			isolated[key] = value;
		}
	}
	return isolated;
}

/** Spawns a CLI process safely across Windows `.cmd` shims and POSIX binaries. */
export function spawnCli(
	command: string,
	args: readonly string[],
	options: SpawnOptions = {},
): ChildProcess {
	const env = (options.env ?? process.env) as NodeJS.ProcessEnv;
	const resolved = resolveCliLaunch(command, args, env);
	return spawn(resolved.file, resolved.args, {
		...options,
		env,
		shell: resolved.shell,
		windowsHide: options.windowsHide ?? true,
	});
}

/** Synchronously reaps a process and all of its descendants by captured PID. */
export function killProcessTreeSync(pid: number | undefined): void {
	if (pid === undefined || pid <= 0) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
				windowsHide: true,
				stdio: "ignore",
				timeout: 5_000,
			});
		} catch {
			// Process already exited.
		}
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Process already exited.
		}
	}
}

/** Terminates a `ChildProcess` and awaits its `close` event with a bounded deadline. */
export async function disposeChildProcess(
	child: ChildProcess,
	isClosed: () => boolean,
	graceMs = 3_000,
): Promise<void> {
	if (isClosed()) return;
	killProcessTreeSync(child.pid);
	await new Promise<void>((resolve) => {
		if (isClosed()) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already dead.
			}
			resolve();
		}, graceMs);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		child.once("close", done);
		child.once("error", done);
	});
}

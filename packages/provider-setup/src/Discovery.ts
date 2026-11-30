import * as path from "node:path";
import type { ExecutableKind, LifecycleRuntime, ProviderCandidate } from "./Types.ts";

/**
 * Locate an agent CLI: PATH first (`where`/`which`, no shell), then one
 * well-known install location as fallback. Exotic locations are the user's
 * explicit config job — command fields accept absolute paths.
 */
export async function discoverAgent(options: {
	name: string;
	kind: ExecutableKind;
	homeBin: (env: NodeJS.ProcessEnv) => string | undefined;
	env: NodeJS.ProcessEnv;
	runtime: LifecycleRuntime;
}): Promise<ProviderCandidate | undefined> {
	const { name, kind, homeBin, env, runtime } = options;
	const resolver = process.platform === "win32" ? "where.exe" : "which";
	const result = await runtime.spawn({ command: resolver, args: [name], env, timeoutMs: 5_000 });
	for (const line of result.stdout.split(/\r?\n/)) {
		const candidate = line.trim();
		if (candidate.length > 0 && runtime.fs.isFile(candidate)) {
			return { kind, executablePath: path.normalize(candidate), source: "path" };
		}
	}
	const fallback = homeBin(env);
	if (fallback !== undefined && runtime.fs.isFile(fallback)) {
		return { kind, executablePath: path.normalize(fallback), source: "home-bin" };
	}
	return undefined;
}

/** `%USERPROFILE%\.local\bin\claude.exe` — the native installer's location. */
export function claudeHomeBin(env: NodeJS.ProcessEnv): string | undefined {
	const userHome = env["USERPROFILE"] ?? env["HOME"];
	return userHome === undefined
		? undefined
		: path.win32.join(userHome, ".local", "bin", "claude.exe");
}

/** `%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe` — the Windows installer's location. */
export function codexHomeBin(env: NodeJS.ProcessEnv): string | undefined {
	const localAppData = env["LOCALAPPDATA"];
	if (localAppData === undefined || localAppData.trim().length === 0) return undefined;
	return path.win32.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe");
}

import * as path from "node:path";
import type { CliRecipe } from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { LifecycleError, type InstallRecord, type LifecycleRuntime } from "./Types.ts";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

export interface SetupDirs {
	/** Data root providers dir: `<root>\providers`. */
	readonly providersRoot: string;
}

function assertSafeSegment(segment: string, label: string): string {
	if (!SAFE_ID_PATTERN.test(segment) || segment.includes("..")) {
		throw new LifecycleError("verify", `Invalid ${label}: ${segment}`);
	}
	return segment;
}

export function binDir(dirs: SetupDirs, cliId: string): string {
	return path.win32.join(dirs.providersRoot, "bin", assertSafeSegment(cliId, "cliId"));
}

export function versionDir(dirs: SetupDirs, cliId: string, version: string): string {
	return path.win32.join(binDir(dirs, cliId), "versions", assertSafeSegment(version, "version"));
}

function recordsPath(dirs: SetupDirs): string {
	return path.win32.join(dirs.providersRoot, "setup.json");
}

function readRecords(runtime: LifecycleRuntime, dirs: SetupDirs): Record<string, InstallRecord> {
	const text = runtime.fs.readTextFile(recordsPath(dirs));
	if (text === undefined) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null
			? (parsed as Record<string, InstallRecord>)
			: {};
	} catch {
		return {};
	}
}

function writeRecords(
	runtime: LifecycleRuntime,
	dirs: SetupDirs,
	records: Record<string, InstallRecord>,
): void {
	runtime.fs.mkdir(dirs.providersRoot);
	runtime.fs.writeFile(recordsPath(dirs), `${JSON.stringify(records, null, 2)}\n`);
}

export function installedExecutable(
	runtime: LifecycleRuntime,
	dirs: SetupDirs,
	recipe: CliRecipe,
): string | undefined {
	const record = readRecords(runtime, dirs)[recipe.id];
	if (record === undefined) return undefined;
	return findInstalledBinary(
		versionDir(dirs, recipe.id, record.version),
		recipe.binaryPath,
		runtime,
	);
}

async function downloadCapped(
	url: string,
	runtime: LifecycleRuntime,
	maxBytes: number,
	targetPath: string,
	onProgress: (received: number) => void,
): Promise<void> {
	let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
	try {
		response = await runtime.fetch(url, { redirect: "follow" });
	} catch {
		throw new LifecycleError("fetch", "Failed to connect to release server.");
	}
	if (!response.ok || response.body === null) {
		throw new LifecycleError("fetch", `Download failed (HTTP ${response.status}).`);
	}
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > maxBytes) {
		throw new LifecycleError("verify", `Asset exceeds size cap (${maxBytes} bytes).`);
	}
	runtime.fs.remove(targetPath);
	runtime.fs.mkdir(path.win32.dirname(targetPath));
	const writer = runtime.fs.writeStream(targetPath);
	let received = 0;
	try {
		for await (const chunk of response.body) {
			received += chunk.byteLength;
			if (received > maxBytes) {
				throw new LifecycleError("verify", "Download exceeded size cap; aborted.");
			}
			onProgress(received);
			await writer.write(chunk);
		}
	} finally {
		await writer.end();
	}
}

async function extract(
	archive: CliRecipe["archive"],
	archivePath: string,
	targetDir: string,
	tmpDir: string,
	runtime: LifecycleRuntime,
): Promise<void> {
	runtime.fs.mkdir(targetDir);
	runtime.fs.mkdir(tmpDir);
	const isolatedEnv: NodeJS.ProcessEnv = {
		...process.env,
		TMP: tmpDir,
		TEMP: tmpDir,
		CHECODE_ARCHIVE_PATH: archivePath,
		CHECODE_DEST_DIR: targetDir,
	};
	const result =
		archive === "tar-gz"
			? await runtime.spawn({
					command: "tar",
					args: ["-xzf", archivePath, "-C", targetDir],
					env: isolatedEnv,
					timeoutMs: 600_000,
				})
			: archive === "zip"
				? await runtime.spawn({
						// Pass paths strictly via env vars so single quotes or special chars
						// in paths can never inject PowerShell commands.
						command: "powershell.exe",
						args: [
							"-NoProfile",
							"-NonInteractive",
							"-Command",
							"Expand-Archive -LiteralPath $env:CHECODE_ARCHIVE_PATH -DestinationPath $env:CHECODE_DEST_DIR -Force",
						],
						env: isolatedEnv,
						timeoutMs: 600_000,
					})
				: await runtime.spawn({
						command: "msiexec.exe",
						args: ["/a", archivePath, "/qn", `TARGETDIR=${targetDir}`],
						env: isolatedEnv,
						timeoutMs: 600_000,
					});
	if (result.timedOut || result.exitCode !== 0) {
		throw new LifecycleError(
			"extract",
			`Archive extraction failed (${archive}, exit=${result.exitCode ?? "signal"}).`,
		);
	}
}

/** True breadth-first search bounded by directory tree depth (`maxDepth = 6`). */
export function findInstalledBinary(
	root: string,
	relativePath: string,
	runtime: LifecycleRuntime,
): string | undefined {
	const direct = path.win32.join(root, relativePath);
	if (runtime.fs.isFile(direct)) return direct;
	const targetName = path.win32.basename(relativePath).toLowerCase();
	const queue: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: root, depth: 0 }];
	while (queue.length > 0) {
		const item = queue.shift()!;
		if (item.depth >= 6) continue;
		for (const entry of runtime.fs.readDir(item.dir)) {
			const full = path.win32.join(item.dir, entry);
			if (runtime.fs.isFile(full)) {
				if (entry.toLowerCase() === targetName) return full;
			} else {
				queue.push({ dir: full, depth: item.depth + 1 });
			}
		}
	}
	return undefined;
}

export async function installRecipe(
	recipe: CliRecipe,
	runtime: LifecycleRuntime,
	dirs: SetupDirs,
	options?: {
		baseUrlOverride?: string | undefined;
		onProgress?: ((receivedBytes: number) => void) | undefined;
	},
): Promise<InstallRecord> {
	const asset = await resolveLatest(recipe, runtime, {
		baseUrlOverride: options?.baseUrlOverride,
	});
	assertSafeSegment(asset.version, "version");
	const records = readRecords(runtime, dirs);
	const existing = records[recipe.id];
	if (existing !== undefined && existing.version === asset.version) {
		const executable = findInstalledBinary(
			versionDir(dirs, recipe.id, asset.version),
			recipe.binaryPath,
			runtime,
		);
		if (executable !== undefined) return existing;
	}
	if (recipe.archive === "plain") {
		throw new LifecycleError("unsupported", `${recipe.displayName} has no installable archive.`);
	}

	const tmpDir = path.win32.join(dirs.providersRoot, "tmp");
	const targetDir = versionDir(dirs, recipe.id, asset.version);
	const ext = recipe.archive === "msi" ? ".msi" : recipe.archive === "zip" ? ".zip" : ".tar.gz";
	const archivePath = path.win32.join(tmpDir, `${recipe.id}-${asset.version}${ext}`);
	try {
		await downloadCapped(
			asset.url,
			runtime,
			recipe.maxDownloadBytes,
			archivePath,
			options?.onProgress ?? (() => {}),
		);
		const actualDigest = await runtime.hashFile(archivePath, asset.digest.algorithm);
		if (actualDigest !== asset.digest.value.toLowerCase()) {
			throw new LifecycleError("verify", "Checksum mismatch on downloaded CLI archive.");
		}
		runtime.fs.remove(targetDir);
		await extract(recipe.archive, archivePath, targetDir, tmpDir, runtime);
		const executable = findInstalledBinary(targetDir, recipe.binaryPath, runtime);
		if (executable === undefined) {
			throw new LifecycleError("extract", `Extracted archive did not contain ${recipe.binaryPath}.`);
		}
		const record: InstallRecord = {
			version: asset.version,
			sha256: asset.digest.value,
			installedAt: new Date().toISOString(),
		};
		records[recipe.id] = record;
		writeRecords(runtime, dirs, records);
		return record;
	} finally {
		runtime.fs.remove(archivePath);
	}
}

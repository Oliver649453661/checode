// node-only module: import from "@cheche/shared/DataHome" in server and
// desktop code exclusively. Browser-safe code must never import this file.
//
// Checode rule: zero writes to the Windows system drive (C:). Everything lives
// under `<data drive>:\Checode\`. See docs/internals/02_design.md "DataHome".
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type DataHomeResolvedBy = "env" | "sticky" | "exe-drive" | "auto-drive";

export interface DataHomeLayout {
	/** The data root, e.g. `D:\Checode`. */
	readonly root: string;
	/** SQLite state database directory. */
	readonly userdata: string;
	readonly serverLogs: string;
	readonly desktopLogs: string;
	readonly crashes: string;
	readonly worktrees: string;
	readonly providers: string;
	readonly cache: string;
	/** The only sanctioned temp directory; never system temp. */
	readonly tmp: string;
	readonly resolvedBy: DataHomeResolvedBy;
}

export class DataHomeError extends Error {
	override readonly name = "DataHomeError";
}

export interface DriveCandidate {
	readonly letter: string;
	readonly freeBytes: number;
}

const APP_DIR_NAME = "Checode";
const LOCATION_MARKER = "location.json";
const LOCATION_SCHEMA_VERSION = 1;
const FORBIDDEN_LETTERS = new Set(["A", "B", "C"]);
const DATA_DRIVE_LETTERS = "DEFGHIJKLMNOPQRSTUVWXYZ".split("");

/**
 * Extracts a Windows drive letter across standard (`D:\`), extended-length
 * (`\\?\D:\`), device (`\\.\D:\`), and local admin-share UNC (`\\localhost\d$`)
 * paths. Returns undefined for POSIX paths or remote non-loopback UNC paths.
 */
export function extractWindowsDriveLetter(rawPath: string): string | undefined {
	const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1");
	const deviceMatch = /^(?:\\\\[?.]\\)?([A-Za-z]):(?:[\\/]|$)/.exec(trimmed);
	if (deviceMatch?.[1] !== undefined) {
		return deviceMatch[1].toUpperCase();
	}
	const uncShareMatch = /^\\\\(?:localhost|127\.0\.0\.1)\\([A-Za-z])\$(?:[\\/]|$)/i.exec(
		trimmed,
	);
	if (uncShareMatch?.[1] !== undefined) {
		return uncShareMatch[1].toUpperCase();
	}
	return undefined;
}

function nearestExistingAncestor(targetPath: string): string | undefined {
	let current = targetPath;
	for (let depth = 0; depth < 64; depth += 1) {
		if (fs.existsSync(current)) return current;
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
	return undefined;
}

/**
 * Validates that `rootDir` is an unambiguous absolute path and never resolves
 * onto the Windows system drive (`C:`) or floppy drives (`A:` / `B:`), even via
 * extended-length prefixes, drive-less `\Checode`, `subst`, or NTFS junctions.
 */
export function assertValidDataRoot(
	rootDir: string,
	options?: {
		readonly platform?: NodeJS.Platform | undefined;
		readonly realpath?: ((p: string) => string) | undefined;
	},
): string {
	const platform = options?.platform ?? process.platform;
	const realpathFn = options?.realpath ?? fs.realpathSync.native;
	const normalized = rootDir.trim().replace(/^"(.*)"$/, "$1");
	if (normalized.length === 0) {
		throw new DataHomeError("CHECODE_DATA_HOME must not be empty.");
	}
	if (platform === "win32") {
		// Drive-less root-relative paths (`\Checode`) resolve against process.cwd()'s
		// drive on Windows, which silently lands on C: when launched from C:.
		if (/^[\\/](?![\\/])/.test(normalized)) {
			throw new DataHomeError(
				`Data root must include an explicit non-C drive letter on Windows, got: ${rootDir}`,
			);
		}
		if (!path.win32.isAbsolute(normalized)) {
			throw new DataHomeError(`CHECODE_DATA_HOME must be an absolute path, got: ${rootDir}`);
		}
		const letter = extractWindowsDriveLetter(normalized);
		if (letter === undefined || FORBIDDEN_LETTERS.has(letter)) {
			throw new DataHomeError(
				`Checode strictly forbids writing to drive ${letter ?? "unknown"}: (${rootDir}). Choose a non-C data drive such as D:\\Checode.`,
			);
		}
		const resolved = path.win32.resolve(normalized);
		const ancestor = nearestExistingAncestor(resolved);
		if (ancestor !== undefined) {
			try {
				const physical = realpathFn(ancestor);
				const physicalLetter = extractWindowsDriveLetter(physical);
				if (physicalLetter !== undefined && FORBIDDEN_LETTERS.has(physicalLetter)) {
					throw new DataHomeError(
						`Data root ${rootDir} resolves through a link or subst onto forbidden drive ${physicalLetter}: (${physical}).`,
					);
				}
			} catch (error) {
				if (error instanceof DataHomeError) throw error;
			}
		}
		return resolved;
	}
	if (!path.isAbsolute(normalized)) {
		throw new DataHomeError(`CHECODE_DATA_HOME must be an absolute path, got: ${rootDir}`);
	}
	return path.resolve(normalized);
}

/**
 * Queries Win32_LogicalDisk DriveType=3 (local fixed disks only), excluding
 * cloud-streamed virtual drives (e.g. Google Drive G:\), SMB network mounts,
 * optical drives, and removable USB media. Falls back to `DATA_DRIVE_LETTERS`
 * only if OS process querying is unavailable.
 */
function queryFixedDriveLetters(): readonly string[] {
	if (process.platform !== "win32") return [];
	try {
		const output = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object -ExpandProperty DeviceID",
			],
			{
				encoding: "utf8",
				windowsHide: true,
				timeout: 4_000,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const letters = output
			.split(/\r?\n/)
			.map((line) => line.trim().replace(/:$/, "").toUpperCase())
			.filter((letter) => /^[D-Z]$/.test(letter));
		return letters;
	} catch {
		return DATA_DRIVE_LETTERS;
	}
}

/** Enumerate fixed non-C data drives along with free byte capacity. */
function listDataDrives(): DriveCandidate[] {
	const letters = queryFixedDriveLetters();
	const candidates: DriveCandidate[] = [];
	for (const letter of letters) {
		const driveRoot = `${letter}:\\`;
		try {
			const stats = fs.statfsSync(driveRoot);
			candidates.push({
				letter,
				freeBytes: Number(stats.bavail) * Number(stats.bsize),
			});
		} catch {
			// Drive unavailable or unformatted.
		}
	}
	return candidates;
}

function materialize(
	rootDir: string,
	resolvedBy: DataHomeResolvedBy,
	platform?: NodeJS.Platform,
): DataHomeLayout {
	const root = assertValidDataRoot(rootDir, { platform });
	const joiner = platform === "win32" ? path.win32.join : path.join;
	const layout: DataHomeLayout = {
		root,
		userdata: joiner(root, "userdata"),
		serverLogs: joiner(root, "logs", "server"),
		desktopLogs: joiner(root, "logs", "desktop"),
		crashes: joiner(root, "logs", "crashes"),
		worktrees: joiner(root, "worktrees"),
		providers: joiner(root, "providers"),
		cache: joiner(root, "cache"),
		tmp: joiner(root, "tmp"),
		resolvedBy,
	};
	for (const dir of [
		root,
		layout.userdata,
		layout.serverLogs,
		layout.desktopLogs,
		layout.crashes,
		layout.worktrees,
		layout.providers,
		layout.cache,
		layout.tmp,
	]) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const markerPath = joiner(root, LOCATION_MARKER);
	if (!fs.existsSync(markerPath)) {
		const tempMarker = `${markerPath}.${process.pid}.tmp`;
		fs.writeFileSync(
			tempMarker,
			`${JSON.stringify(
				{
					schemaVersion: LOCATION_SCHEMA_VERSION,
					resolvedBy,
					createdAt: new Date().toISOString(),
				},
				null,
				2,
			)}\n`,
			"utf8",
		);
		try {
			fs.renameSync(tempMarker, markerPath);
		} catch {
			try {
				fs.unlinkSync(tempMarker);
			} catch {
				// Marker raced with sibling process; existing marker wins.
			}
		}
	}
	return layout;
}

/**
 * Derive the single-root data directory when installed onto a non-C fixed drive:
 * - `<Drive>:\Checode\app` -> `<Drive>:\Checode` (protects `userdata` across `app\` upgrades)
 * - `<Drive>:\CustomDir`    -> `<Drive>:\Checode`
 */
function deriveExeDataRoot(exeDir: string, fixedLetters: ReadonlySet<string>): string | undefined {
	const letter = extractWindowsDriveLetter(exeDir);
	if (letter === undefined || FORBIDDEN_LETTERS.has(letter)) return undefined;
	if (fixedLetters.size > 0 && !fixedLetters.has(letter)) return undefined;
	const resolvedExe = path.win32.resolve(exeDir);
	const parent = path.win32.dirname(resolvedExe);
	if (path.win32.basename(resolvedExe).toLowerCase() === "app") {
		return parent;
	}
	return `${letter}:\\${APP_DIR_NAME}`;
}

/**
 * Resolve the Checode data root. Priority:
 * 1. `CHECODE_DATA_HOME` (or `CHECODE_HOME` alias) — validated absolute & non-C.
 * 2. Sticky marker: fixed non-C drive already hosting `<drive>:\Checode\location.json`.
 * 3. Install drive affinity (`exeDir` on a fixed non-C drive -> single-root `<drive>:\Checode`).
 * 4. Fixed non-C drive with the most free space.
 * Throws `DataHomeError` instead of ever touching the C drive.
 */
export function resolveDataHome(options?: {
	env?: NodeJS.ProcessEnv | undefined;
	exeDir?: string | undefined;
	platform?: NodeJS.Platform | undefined;
	/** Test hook: override fixed-drive enumeration. */
	probeDrives?: (() => DriveCandidate[]) | undefined;
}): DataHomeLayout {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	const probe = options?.probeDrives ?? listDataDrives;

	const fromEnv = env["CHECODE_DATA_HOME"] ?? env["CHECODE_HOME"];
	if (fromEnv !== undefined && fromEnv.trim().length > 0) {
		return materialize(fromEnv, "env", platform);
	}

	const drives = [...probe()].filter((d) => !FORBIDDEN_LETTERS.has(d.letter.toUpperCase()));
	const fixedSet = new Set(drives.map((d) => d.letter.toUpperCase()));

	const sticky = drives
		.filter((drive) => fs.existsSync(`${drive.letter}:\\${APP_DIR_NAME}\\${LOCATION_MARKER}`))
		.sort((a, b) => b.freeBytes - a.freeBytes)[0];
	if (sticky !== undefined) {
		return materialize(`${sticky.letter}:\\${APP_DIR_NAME}`, "sticky", platform);
	}

	if (options?.exeDir !== undefined) {
		const exeRoot = deriveExeDataRoot(options.exeDir, fixedSet);
		if (exeRoot !== undefined) {
			return materialize(exeRoot, "exe-drive", platform);
		}
	}

	const bestDrive = drives.sort((a, b) => b.freeBytes - a.freeBytes)[0];
	if (bestDrive !== undefined) {
		return materialize(`${bestDrive.letter}:\\${APP_DIR_NAME}`, "auto-drive", platform);
	}

	throw new DataHomeError(
		"Checode found no fixed non-C data drive to store data on (the C drive is never written to). " +
			"Set the CHECODE_DATA_HOME environment variable to a directory on a fixed data drive, " +
			"e.g. CHECODE_DATA_HOME=D:\\Checode.",
	);
}

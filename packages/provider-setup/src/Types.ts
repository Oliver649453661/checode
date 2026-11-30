// Domain types for the CLI lifecycle. Executable kinds are CLI-land names;
// mapping onto driver kinds ("acp" / "echo") belongs to the caller.
export type ExecutableKind = "claude" | "codex" | "kiro" | "generic";

export type DiscoverySource = "home-bin" | "path";

export interface ProviderCandidate {
	readonly kind: ExecutableKind;
	readonly executablePath: string;
	readonly source: DiscoverySource;
}

/** Integrity digest of a release asset, normalized to lowercase hex. */
export interface ReleaseDigest {
	readonly algorithm: "sha256" | "sha512";
	readonly value: string;
}

/** One asset picked from a release source (vendor manifest or npm registry). */
export interface ReleaseAsset {
	readonly version: string;
	readonly url: string;
	readonly digest: ReleaseDigest;
	readonly size: number;
}

export interface ProfileDirs {
	readonly home: string;
	readonly tmp: string;
}

export interface InstallRecord {
	readonly version: string;
	readonly sha256: string;
	readonly installedAt: string;
}

/** Injected process seams: everything that touches the outside world. */
export interface LifecycleRuntime {
	fs: SetupFs;
	fetch: typeof fetch;
	/** Spawn without shell; resolves when the child exits. */
	spawn(input: SpawnInput): Promise<SpawnResult>;
	/** Streamed digest of a file on disk, lowercase hex. */
	hashFile(path: string, algorithm: "sha256" | "sha512"): Promise<string>;
}

export interface SpawnInput {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly cwd?: string | undefined;
	readonly onStdout?: ((chunk: string) => void) | undefined;
	readonly onStderr?: ((chunk: string) => void) | undefined;
	readonly timeoutMs?: number | undefined;
}

export interface SpawnResult {
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	/** Collected stdout/stderr, each capped at 1 MiB. */
	readonly stdout: string;
	readonly stderr: string;
}

export interface SetupFs {
	isFile(path: string): boolean;
	readDir(path: string): readonly string[];
	readTextFile(path: string): string | undefined;
	mkdir(path: string): void;
	writeFile(path: string, data: string | Uint8Array): void;
	appendFile(path: string, data: string | Uint8Array): void;
	/** Buffered streaming writer for large downloads; write() applies backpressure, end() rejects on write errors. */
	writeStream(path: string): { write(chunk: Uint8Array): Promise<void>; end(): Promise<void> };
	fileSize(path: string): number | undefined;
	remove(path: string): void;
}

export class LifecycleError extends Error {
	override readonly name = "LifecycleError";
	readonly stage: "fetch" | "verify" | "extract" | "spawn" | "unsupported";
	constructor(stage: "fetch" | "verify" | "extract" | "spawn" | "unsupported", message: string) {
		super(message);
		this.stage = stage;
	}
}

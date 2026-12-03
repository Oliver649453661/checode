// @effect-diagnostics extendsNativeError:off -- LifecycleError is used in plain Promise CLI setup helpers outside Effect channels.
export type ExecutableKind =
  | "claude"
  | "codex"
  | "grok"
  | "kiro"
  | "muse"
  | "opencode"
  | "gemini"
  | "pi"
  | "fx"
  | "generic";

export type DiscoverySource = "managed" | "home-bin" | "path";

export interface ProviderCandidate {
  readonly kind: ExecutableKind;
  readonly executablePath: string;
  readonly source: DiscoverySource;
}

export interface ReleaseDigest {
  readonly algorithm: "sha256" | "sha512";
  readonly value: string;
}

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

export interface LifecycleRuntime {
  fs: SetupFs;
  fetch: typeof fetch;
  spawn(input: SpawnInput): Promise<SpawnResult>;
  hashFile(path: string, algorithm: "sha256" | "sha512"): Promise<string>;
  extractTarGz(
    path: string,
    destination: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<void>;
  decompressBrotliFile?(
    sourcePath: string,
    destinationPath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface SpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onStdout?: ((chunk: string) => void) | undefined;
  readonly onStderr?: ((chunk: string) => void) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SpawnResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted?: boolean | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SetupFs {
  isFile(path: string): boolean;
  exists?(path: string): boolean;
  isSymbolicLink?(path: string): boolean;
  readLink?(path: string): string | undefined;
  readDir(path: string): readonly string[];
  readTextFile(path: string): string | undefined;
  readBytes?(path: string): Uint8Array | undefined | Promise<Uint8Array | undefined>;
  readRange?(path: string, offset: number, length: number): Promise<Uint8Array | undefined>;
  mkdir(path: string): void;
  writeFile(path: string, data: string | Uint8Array): void;
  exclusiveCreateFile?(path: string, data: string): boolean;
  rename?(fromPath: string, toPath: string): void;
  copyFile?(fromPath: string, toPath: string): void;
  appendFile(path: string, data: string | Uint8Array): void;
  chmod?(path: string, mode: number): void;
  writeStream(path: string): { write(chunk: Uint8Array): Promise<void>; end(): Promise<void> };
  fileSize(path: string): number | undefined;
  remove(path: string): void;
}

export class LifecycleError extends Error {
  override readonly name = "LifecycleError";
  readonly stage: "fetch" | "verify" | "extract" | "spawn" | "unsupported" | "cancelled";
  constructor(
    stage: "fetch" | "verify" | "extract" | "spawn" | "unsupported" | "cancelled",
    message: string,
  ) {
    super(message);
    this.stage = stage;
  }
}

import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- workspace scans need the host's unpatched file APIs.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- preserve the native promises module on plain Node.
import * as NodeFSP from "node:fs/promises";

const originalFs = process.getBuiltinModule("original-fs") as typeof NodeFS | undefined;

// Electron mounts archives even on lstat, reporting a zero-byte directory and keeping the
// file open on Windows. Workspace scans need physical files; bundled assets still use node:fs.
export const workspaceFs = originalFs ?? NodeFS;
export const workspaceFsPromises = originalFs?.promises ?? NodeFSP;
export const isElectronArchive = (path: string) =>
  originalFs !== undefined && /\.asar$/i.test(path);

const errorTag = (code: unknown): PlatformError.SystemErrorTag => {
  switch (code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EEXIST":
      return "AlreadyExists";
    case "EISDIR":
    case "ENOTDIR":
    case "ELOOP":
      return "BadResource";
    case "EBUSY":
      return "Busy";
    default:
      return "Unknown";
  }
};

const fileError = (method: string, path: string, cause: unknown) =>
  PlatformError.systemError({
    _tag: errorTag(cause instanceof Error && "code" in cause ? cause.code : undefined),
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    cause,
  });

/** Keep the injected file system for normal paths and files inside the app's own archives. */
export function workspaceEntryInfo(
  fileSystem: FileSystem.FileSystem,
  path: string,
  method: "stat" | "lstat",
): Effect.Effect<Pick<FileSystem.File.Info, "type" | "size">, PlatformError.PlatformError> {
  if (!isElectronArchive(path)) return fileSystem[method](path);
  return Effect.tryPromise({
    try: async () => {
      const entry = await workspaceFsPromises[method](path, { bigint: true });
      const type: FileSystem.File.Type = entry.isFile()
        ? "File"
        : entry.isDirectory()
          ? "Directory"
          : entry.isSymbolicLink()
            ? "SymbolicLink"
            : "Unknown";
      return { type, size: ByteSize.bytes(entry.size) };
    },
    catch: (cause) => fileError(method, path, cause),
  });
}

/**
 * Under Electron, `node:fs` treats `.asar` files as folders and never unlinks them, so a recursive
 * delete of a folder holding one (Electron in a worktree's `node_modules`) fails partway with
 * ENOTEMPTY. Recursive deletes go through `original-fs`, Electron's unpatched fs; plain Node has none.
 */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    if (originalFs === undefined) return fileSystem;
    return FileSystem.make({
      ...fileSystem,
      remove: (path, options) =>
        options?.recursive
          ? Effect.tryPromise({
              try: () =>
                originalFs.promises.rm(path, { recursive: true, force: options.force ?? false }),
              catch: (cause) => fileError("remove", path, cause),
            })
          : fileSystem.remove(path, options),
    });
  }),
);

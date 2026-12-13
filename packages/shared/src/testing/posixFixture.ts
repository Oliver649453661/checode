import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "../HostProcess.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

// Linux and macOS fixtures need absolute POSIX names, including inside PATH and systemd units.
// On Windows a slash-rooted path is on the working drive. Create real scoped files there so
// no drive letter becomes a PATH separator. Scope cleanup still owns the native directory.
const onWorkingDrive = (fs: FileSystem.FileSystem): FileSystem.FileSystem => {
  const cwd = HostProcess.WorkingDirectory.defaultValue().replaceAll("\\", "/");
  // NTFS does not expose the Unix execute bits. Remember the mode requested for
  // each fixture inode so that links and renames see it too.
  const modes = new Map<bigint, number>();
  const rememberMode = (name: string, mode: number) =>
    fs.stat(name).pipe(
      Effect.map((info) => {
        if (Option.isSome(info.ino)) modes.set(info.ino.value, mode);
      }),
    );
  const posix = (name: string) => {
    const normalized = name.replaceAll("\\", "/");
    return /^[a-z]:\//i.test(normalized) && normalized[0]?.toLowerCase() === cwd[0]?.toLowerCase()
      ? normalized.slice(2)
      : normalized;
  };
  return {
    ...fs,
    makeTempDirectoryScoped: (options) =>
      Effect.gen(function* () {
        // An ancestor named node_modules would make a global CLI fixture a project dependency.
        const directory = yield* fs.makeTempDirectoryScoped({
          ...options,
          directory: options?.directory ?? cwd,
        });
        return posix(directory);
      }),
    realPath: (name) => fs.realPath(name).pipe(Effect.map(posix)),
    readLink: (name) => fs.readLink(name).pipe(Effect.map(posix)),
    writeFileString: (name, text, options) =>
      fs
        .writeFileString(name, text, options)
        .pipe(Effect.tap(() => rememberMode(name, options?.mode ?? 0o644))),
    chmod: (name, mode) => fs.chmod(name, mode).pipe(Effect.tap(() => rememberMode(name, mode))),
    stat: (name) =>
      fs.stat(name).pipe(
        Effect.map((info) => {
          const mode = Option.isSome(info.ino) ? modes.get(info.ino.value) : undefined;
          return mode === undefined
            ? info
            : { ...info, mode: (info.mode & ~0o777) | (mode & 0o777) };
        }),
      ),
  };
};

/** For tests of POSIX launch paths with a simulated process runner. */
export const posixFixtureServices =
  HostProcess.Platform.defaultValue() === "win32"
    ? Layer.mergeAll(
        NodeServices.layer,
        Layer.effect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, onWorkingDrive)).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodePath.layerPosix,
      )
    : NodeServices.layer;

import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class DualDatabaseWalError extends Schema.TaggedError<DualDatabaseWalError>()(
  "DualDatabaseWalError",
  { path: Schema.String, targetPath: Schema.String },
) {
  override get message() {
    return "Both database paths have a WAL. Close the writers before proceeding.";
  }
}

const walSize = (fs: FileSystem.FileSystem, base: string) =>
  fs.stat(`${base}-wal`).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(-1),
    ),
  );

// Windows SQLite names the WAL after the filename its writer opened, even for a file symlink.
export const resolveOpenPath = Effect.fn("SqlitePersistence.resolveOpenPath")(function* (
  databasePath: string,
  resolved: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let openPath = resolved;
  if (
    (yield* HostProcess.Platform) === "win32" &&
    resolved !== databasePath &&
    path.resolve(resolved).toLowerCase() !== path.resolve(databasePath).toLowerCase() &&
    (yield* fs.lstat(databasePath)).type === "SymbolicLink"
  ) {
    const [atLink, atTarget] = yield* Effect.all([
      walSize(fs, databasePath),
      walSize(fs, resolved),
    ]);
    if (atLink > 0 && atTarget > 0) {
      return yield* new DualDatabaseWalError({ path: databasePath, targetPath: resolved });
    }
    if (!(atTarget > 0 || (atTarget === 0 && atLink < 0))) {
      openPath = databasePath;
    }
  }
  return openPath;
});

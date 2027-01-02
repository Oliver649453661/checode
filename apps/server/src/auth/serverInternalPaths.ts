import { workspaceFsPromises as NodeFSP } from "../AsarSafeFileSystem.ts";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  // Cache once the directory exists on disk so lazily created roots still canonicalize symlinks.
  const makeCachedRealPath = (target: string) => {
    let cached: string | undefined;
    const resolve = () =>
      NodeFSP.realpath(target).then(
        (canonical) => {
          cached = canonical;
          return canonical;
        },
        () => path.resolve(target),
      );
    return Effect.suspend(() =>
      cached !== undefined ? Effect.succeed(cached) : Effect.promise(resolve),
    );
  };
  const stateDir = makeCachedRealPath(config.stateDir);
  const secretsDir = makeCachedRealPath(config.secretsDir);
  // Untraced: called on every file and asset access check.
  return Effect.fnUntraced(function* (filePath: string) {
    const file = yield* realPath(filePath);
    return (
      isWithinRoot(path, file, yield* secretsDir) ||
      (path.basename(file).includes(".sqlite") && path.dirname(file) === (yield* stateDir)) ||
      // macOS does not resolve `/dev/fd/N` to the open file's path.
      isWithinRoot(path, file, "/dev/fd")
    );
  });
});

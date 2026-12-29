import { Persistence, yieldToHostTimer } from "@cheche/client-runtime/platform";
import { EnvironmentQueryStore } from "@cheche/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { chePlatform } from "../platform/native.ts";
import { isListScrolling, waitForScrollIdle } from "../ui/uikit.ts";
import { createNitroEnvironmentCacheStore, nitroCachePaths } from "./environmentCacheStore.ts";
import { createEnvironmentQueryStore } from "./queryCache.ts";

const waitUntilScrollIdle = Effect.suspend(() =>
  isListScrolling()
    ? Effect.tryPromise({
        try: () => waitForScrollIdle(),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    : Effect.void,
);

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

const sharedQueryStore = createEnvironmentQueryStore({
  readFile: (path) => chePlatform().readCacheFile(path),
  writeFile: (path, contents) => chePlatform().writeCacheFile(path, contents),
  waitUntilIdle: waitUntilScrollIdle,
});

export const queryStoreLayer = Layer.succeed(EnvironmentQueryStore, sharedQueryStore.store);

/** Bytes the environment's cached files take on disk; 0 when it has none or the read fails. */
export const environmentCacheSize = (environmentId: EnvironmentId): Promise<number> =>
  chePlatform()
    .cacheFilesSize(nitroCachePaths.environment(environmentId))
    .catch(() => 0);

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.sync(Persistence.EnvironmentCacheStore, () =>
  createNitroEnvironmentCacheStore({
    readCacheFile: (path) => chePlatform().readCacheFile(path),
    writeCacheFile: (path, contents) => chePlatform().writeCacheFile(path, contents),
    removeCacheFiles: (path) => chePlatform().removeCacheFiles(path),
    waitUntilIdle: waitUntilScrollIdle,
    yieldToHost: yieldToScrollIdle,
    clearAuxiliary: (environmentId) => {
      sharedQueryStore.clearEnvironment(environmentId);
      return Effect.void;
    },
  }),
);

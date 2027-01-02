import * as HostProcess from "@cheche/shared/HostProcess";
import { PosixProbeTimeoutStart } from "@cheche/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { resolveLauncherPath } from "./cloud/pinnedRuntime.ts";
import * as ServerConfig from "./config.ts";
import { fixPath } from "./os-jank.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";

const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    // Before anything opens the database: one server per CheCode home.
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);

    // fixPath rewrites PATH, so pin the launcher the shell chose before it does.
    const invokedAs = (yield* resolveLauncherPath) ?? (yield* HostProcess.InvokedAs);
    const platform = yield* HostProcess.Platform;
    // On Windows, load the application first so synchronous imports cannot starve the registry PATH timeout.
    // On POSIX, the login shell runs concurrently while modules load.
    let layerApplication: (typeof import("./server.ts"))["layerApplication"];
    if (platform === "win32") {
      ({ layerApplication } = yield* Effect.promise(() => import("./server.ts")));
      yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });
    } else {
      const modulesLoaded = yield* Deferred.make<void>();
      [, { layerApplication }] = yield* Effect.all(
        [
          fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared }).pipe(
            Effect.provideService(PosixProbeTimeoutStart, Deferred.await(modulesLoaded)),
          ),
          Effect.promise(() => import("./server.ts")).pipe(
            Effect.tap(() => Deferred.succeed(modulesLoaded, undefined)),
          ),
        ],
        { concurrency: 2 },
      );
    }
    return layerApplication.pipe(
      Layer.provide(Layer.succeed(HostProcess.InvokedAs, invokedAs)),
      Layer.provide(Layer.succeed(ServerOwnership.ServerOwnership, ownership)),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));

export const runServer = Layer.launch(
  layerServer.pipe(
    // For the application's layers whose spawner requirement is not met by one of them.
    Layer.provide(ProcessLauncher.layerServer.pipe(Layer.provide(SpawnWorker.layerServer))),
  ),
);

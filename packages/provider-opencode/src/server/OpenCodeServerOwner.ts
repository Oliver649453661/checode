import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

interface OpenCodeServerOwnerState {
  server: OpenCodeRuntime.OpenCodeServerProcess | null;
  serverScope: Scope.Closeable | null;
  /** Never lent again; its last borrower closes it. */
  retired: OpenCodeRuntime.OpenCodeServerProcess | null;
  /** Retired servers a new one took over from while they were still borrowed. */
  readonly replaced: Map<
    OpenCodeRuntime.OpenCodeServerProcess,
    { readonly scope: Scope.Closeable; borrowers: number }
  >;
  borrowers: number;
  retireOnRelease: boolean;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Borrows an existing process for passive checks without starting one. */
    readonly withRunningServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | undefined, E, R>;
    /** Closes an idle managed server immediately so upgrades or new logins take effect without waiting for TTL. */
    readonly closeIdle?: Effect.Effect<void>;
    /** Retire immediately when idle, or after the last live borrower finishes. */
    readonly retireWhenIdle: Effect.Effect<void>;
    /** Lends this server to no one again and closes it on its last release, without the idle TTL. */
    readonly retire: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<void>;
  }
>()("@cheche/provider-opencode/server/OpenCodeServerOwner") {}

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string | (() => string);
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly environmentAtLaunch?: Effect.Effect<NodeJS.ProcessEnv>;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    server: null,
    serverScope: null,
    retired: null,
    replaced: new Map(),
    borrowers: 0,
    retireOnRelease: false,
    idleCloseFiber: null,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (
    expected?: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    if (expected !== undefined && state.server !== expected) {
      return;
    }
    const scope = state.serverScope;
    state.server = null;
    state.serverScope = null;
    state.retireOnRelease = false;
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer(server);
      }),
    );
  });

  // Inspect and borrow under the same lock as idle retirement.
  const borrowRunning = Effect.gen(function* () {
    if (state.server === null) return undefined;
    // Read before `retired`, which Force stop can set during this wait.
    const running = yield* state.server.isRunning;
    if (!running || state.server === state.retired) return undefined;
    state.borrowers += 1;
    return state.server;
  });

  const acquireServer = (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        const running = yield* borrowRunning;
        if (running !== undefined) return running;
        if (state.server !== null) {
          if (state.serverScope !== null && state.borrowers > 0 && state.server === state.retired) {
            state.replaced.set(state.server, {
              scope: state.serverScope,
              borrowers: state.borrowers,
            });
            state.server = null;
            state.serverScope = null;
            state.retireOnRelease = false;
          } else {
            yield* closeServer(state.server);
          }
        }
        const environment = input.environmentAtLaunch
          ? yield* restore(input.environmentAtLaunch)
          : input.environment;

        // A child of the owner's scope, so a replaced server cannot outlive the owner.
        const serverScope = yield* Scope.fork(ownerScope);
        const started = yield* Effect.exit(
          restore(
            runtime
              .startOpenCodeServerProcess({
                binaryPath:
                  typeof input.binaryPath === "function" ? input.binaryPath() : input.binaryPath,
                directory: input.directory,
                ...(input.serverPassword !== undefined
                  ? { serverPassword: input.serverPassword }
                  : {}),
                ...(environment ? { environment } : {}),
                ...(input.verify ? { verify: input.verify } : {}),
              })
              .pipe(Effect.provideService(Scope.Scope, serverScope)),
          ),
        );
        if (Exit.isFailure(started)) {
          yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
          return yield* Effect.failCause(started.cause);
        }

        const server = started.value;
        state.server = server;
        state.serverScope = serverScope;
        state.borrowers = 1;
        yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
        return server;
      }),
    );

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        const replaced = state.replaced.get(server);
        if (replaced !== undefined) {
          replaced.borrowers -= 1;
          if (replaced.borrowers === 0) {
            state.replaced.delete(server);
            yield* Scope.close(replaced.scope, Exit.void).pipe(Effect.ignore);
          }
          return;
        }
        if (state.server !== server) {
          return;
        }
        state.borrowers = Math.max(0, state.borrowers - 1);
        if (state.borrowers > 0) {
          return;
        }
        if (state.retireOnRelease || state.retired === server) {
          yield* cancelIdleClose();
          return yield* closeServer(server);
        }
        // A passive usage read must not extend an existing idle deadline.
        if (state.idleCloseFiber !== null) return;
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.server !== server) return;
                state.idleCloseFiber = null;
                if (state.borrowers > 0) {
                  state.retireOnRelease = true;
                  return;
                }
                yield* closeServer(server);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeServer();
      }),
    ),
  );

  const closeIdle = mutex.withPermit(
    Effect.gen(function* () {
      if (state.borrowers > 0) {
        return;
      }
      yield* cancelIdleClose();
      yield* closeServer();
    }),
  );

  return OpenCodeServerOwner.of({
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (use) {
      return Effect.uninterruptibleMask((restore) =>
        Effect.acquireUseRelease(
          acquireServer(restore),
          (server) => restore(use(server)),
          (server) => releaseServer(server),
        ),
      );
    }),
    withRunningServer: Effect.fn("OpenCodeServerOwner.withRunningServer")(function (use) {
      return Effect.acquireUseRelease(
        mutex.withPermit(borrowRunning),
        (server) => (server === undefined ? Effect.undefined : use(server)),
        (server) => (server === undefined ? Effect.void : releaseServer(server)),
      );
    }),
    closeIdle,
    // Skips the mutex: the next borrow may already hold it, and must not get this server.
    retire: Effect.fn("OpenCodeServerOwner.retire")((server) =>
      Effect.sync(() => {
        if (state.server === server) state.retired = server;
      }),
    ),
    retireWhenIdle: mutex.withPermit(
      Effect.gen(function* () {
        if (state.server === null) return;
        if (state.borrowers > 0) {
          state.retireOnRelease = true;
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer();
      }),
    ),
  });
});

/** @public */
export const layer = (input: {
  readonly binaryPath: string | (() => string);
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) => Layer.effect(OpenCodeServerOwner, make(input));

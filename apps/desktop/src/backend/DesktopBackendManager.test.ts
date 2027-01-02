import {
  SERVER_EXIT_CODE_MANAGED_POLICY,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  DesktopBackendBootstrap,
  DesktopTelemetryControlMessage,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NetService from "@cheche/shared/Net";
import { WindowsPathRegistry } from "@cheche/shared/shell";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    whenReady: () => new Promise<void>(() => {}),
  },
  powerMonitor: {},
}));

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";

const decodeBootstrap = Schema.decodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const readyLine = Schema.encodeSync(Schema.fromJsonString(DesktopTelemetryControlMessage))({
  version: 1,
  type: "serverReady",
});
const readyControlChannel: ChildProcessSpawner.ChildProcessHandle["getOutputFd"] = (fd) =>
  fd === 5 ? Stream.encodeText(Stream.make(`${readyLine}\n`)) : Stream.empty;

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    cheHome: "/tmp/che",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopTelemetryFd: 4,
    desktopTelemetryControlFd: 5,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
  preflightFailure: Option.none(),
};

// WSL backends receive bootstrap on stdin with no control channel, so readiness is polled.
const { desktopTelemetryControlFd: _controlFd, ...pollingBootstrap } = baseConfig.bootstrap;
const pollingConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  ...baseConfig,
  bootstrap: pollingBootstrap,
  bootstrapDelivery: "stdin",
};

const makeProcess = (options?: {
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
  readonly getOutputFd?: ChildProcessSpawner.ChildProcessHandle["getOutputFd"];
}) => {
  const exitCode = options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: options?.getOutputFd ?? readyControlChannel,
    unref: Effect.succeed(Effect.void),
  });
};

const layerHttpClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) => Layer.succeed(HttpClient.HttpClient, HttpClient.make(handler));

const layerHealthyHttpClient = layerHttpClient((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
);

const makeTestInstance = (input: {
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly onReady?: Effect.Effect<void>;
  readonly onShutdown?: Effect.Effect<void>;
  readonly onStateDirOwned?: Effect.Effect<void>;
  readonly onStartupFailure?: (
    failure: DesktopBackendManager.BackendStartupFailure,
  ) => Effect.Effect<void>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
}) =>
  DesktopBackendManager.makeBackendInstance({
    id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    configResolve: Effect.succeed(input.config ?? baseConfig),
    ...(input.onReady ? { onReady: () => input.onReady! } : {}),
    ...(input.onShutdown ? { onShutdown: () => input.onShutdown! } : {}),
    ...(input.onStateDirOwned ? { onStateDirOwned: () => input.onStateDirOwned! } : {}),
    ...(input.onStartupFailure ? { onStartupFailure: input.onStartupFailure } : {}),
  }).pipe(
    Effect.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const nodeFs = yield* FileSystem.FileSystem;
          const tempHome = yield* nodeFs.makeTempDirectoryScoped({
            prefix: "che-backend-manager-test-",
          });
          const envLayer = DesktopEnvironment.layer({
            dirname: tempHome,
            homeDirectory: tempHome,
            platform: "linux",
            processArch: "x64",
            appVersion: "1.0.0",
            appPath: tempHome,
            isPackaged: false,
            resourcesPath: tempHome,
            runningUnderArm64Translation: false,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                DesktopConfig.layerTest({ CHECODE_HOME: tempHome }),
              ),
            ),
          );
          const rendererHistoryLayer = DesktopRendererHistory.layer.pipe(
            Layer.provide(envLayer),
            Layer.provide(NodeServices.layer),
          );
          const shellEnvLayer = DesktopShellEnvironment.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                envLayer,
                NodeServices.layer,
                Layer.succeed(
                  ChildProcessSpawner.ChildProcessSpawner,
                  ChildProcessSpawner.make(() => Effect.succeed(makeProcess())),
                ),
                Layer.succeed(WindowsPathRegistry, async () => []),
              ),
            ),
          );
          const telemetryPublisherLayer = DesktopTelemetryPublisher.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ElectronApp.layer,
                ElectronPowerMonitor.layer,
                rendererHistoryLayer,
                shellEnvLayer,
              ),
            ),
          );
          return Layer.mergeAll(
            FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
            input.spawnerLayer,
            input.httpClientLayer ?? layerHealthyHttpClient,
            NetService.layer,
            Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
              forInstance: () =>
                Effect.succeed({
                  beginSession: () => Effect.void,
                  writeOutputChunk: () => Effect.void,
                  persistFailureSnapshot: () => Effect.void,
                  persistFailure: () => Effect.void,
                  discardSession: Effect.void,
                  ...input.backendOutputLog,
                } satisfies DesktopObservability.DesktopBackendOutputLogShape),
            } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
            telemetryPublisherLayer,
            DesktopBrowserHost.layer,
            DesktopWslEnvironment.layerTest(),
            Layer.succeed(HostProcess.Platform, "linux"),
          );
        }),
      ).pipe(Layer.provide(NodeServices.layer)),
    ),
  );

describe("DesktopBackendManager", () => {
  it.effect(
    "a polled backend waits for its launch proof, notifies waiters, and stops cleanly",
    () =>
      Effect.gen(function* () {
        const answersAsLaunch = yield* Ref.make(false);
        const probedUrls = yield* Ref.make<ReadonlyArray<string>>([]);
        const ready = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const instance = yield* makeTestInstance({
          config: {
            ...pollingConfig,
            readinessProbe: Effect.succeed({
              path: "/launch-proof?challenge=abc",
              accept: (body: string) => Effect.succeed(body === "proof-for-abc"),
            }),
          },
          onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.acquireRelease(
                Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
                () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Ref.update(probedUrls, (urls) => [...urls, request.url]).pipe(
              Effect.andThen(Ref.get(answersAsLaunch)),
              Effect.map((asLaunch) =>
                HttpClientResponse.fromWeb(
                  request,
                  new Response(asLaunch ? "proof-for-abc" : "{}", { status: 200 }),
                ),
              ),
            ),
          ),
        });
        yield* instance.start;
        const waiter = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(5));
        assert.isFalse(yield* Deferred.isDone(ready));
        assert.deepStrictEqual(
          [...new Set(yield* Ref.get(probedUrls))],
          ["http://127.0.0.1:3773/launch-proof?challenge=abc"],
        );
        yield* Ref.set(answersAsLaunch, true);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isTrue(yield* Fiber.join(waiter));
        assert.isTrue(yield* Deferred.isDone(ready));
        yield* instance.stop();
        assert.isFalse(yield* instance.waitForReady(Duration.seconds(15)));
      }),
  );

  it.effect("spawns the backend with fd3 bootstrap, fd4/fd5 channels, and SIGTERM grace", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              spawnedCommand = command;
              const fd3 =
                command._tag === "StandardCommand" ? command.options.additionalFds?.fd3 : undefined;
              if (typeof fd3 === "object" && fd3.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
              return makeProcess({
                exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              });
            }),
          ),
        ),
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        backendOutputLog: {
          persistFailure: () => Queue.offer(exited, undefined).pipe(Effect.asVoid),
        },
      });
      yield* instance.start;
      yield* Queue.take(exited);

      assert.isDefined(spawnedCommand);
      if (spawnedCommand._tag !== "StandardCommand") throw new Error("Expected standard command");
      assert.equal(spawnedCommand.command, "/electron");
      assert.deepEqual(spawnedCommand.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
      assert.equal(
        Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter!)),
        5_000,
      );
      assert.include(spawnedCommand.options.additionalFds?.fd4, { type: "input" });
      assert.include(spawnedCommand.options.additionalFds?.fd5, { type: "output" });
      assert.deepEqual(yield* decodeBootstrap(bootstrapJson), baseConfig.bootstrap);
    }),
  );

  it.effect("a backend with a control channel is ready only once it says so there", () =>
    Effect.gen(function* () {
      const announce = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: (fd) =>
                  fd === 5
                    ? Stream.fromEffect(Deferred.await(announce)).pipe(
                        Stream.flatMap(() => readyControlChannel(fd)),
                      )
                    : Stream.empty,
                exitCode: Deferred.await(exit),
                kill: () =>
                  Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
        httpClientLayer: layerHealthyHttpClient,
      });

      yield* instance.start;
      const early = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(15));
      assert.isFalse(yield* Fiber.join(early));

      yield* Deferred.succeed(announce, undefined);
      assert.isTrue(yield* instance.waitForReady(Duration.seconds(15)));
    }).pipe(Effect.scoped),
  );

  it.effect("stops the scoped process cleanly with output still pending", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      let shutdownCount = 0;
      let persistedFailureCount = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const close = Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishTeardown)),
                Effect.andThen(Deferred.succeed(closed, undefined)),
                Effect.asVoid,
              );
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                stdout: Stream.never,
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                kill: () => close,
              });
            }),
          ),
        ),
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        onShutdown: Effect.sync(() => {
          shutdownCount += 1;
        }),
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
        },
      });
      yield* instance.start;
      yield* Deferred.await(ready);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted);
      assert.equal(shutdownCount, 1);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber);
      assert.equal(persistedFailureCount, 0);
      const stopped = yield* instance.snapshot;
      assert.isFalse(stopped.desiredRunning);
      assert.isFalse(stopped.ready);
      assert.isTrue(Option.isNone(stopped.activePid));
    }),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              startCount += 1;
              yield* Queue.offer(starts, startCount);
              yield* Scope.addFinalizer(
                scope,
                startCount === 1
                  ? Deferred.succeed(teardownStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishTeardown)),
                      Effect.andThen(Deferred.succeed(closed, undefined)),
                      Effect.asVoid,
                    )
                  : Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
              return makeProcess({
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted);
      yield* instance.start;
      assert.isTrue((yield* instance.snapshot).desiredRunning);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber);
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts), 2);
      assert.isTrue((yield* instance.snapshot).desiredRunning);
    }),
  );

  it.effect("reports state-directory ownership once without scheduling another backend", () =>
    Effect.gen(function* () {
      let startCount = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        onStateDirOwned: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(refused);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(startCount, 1);
    }),
  );

  // A policy refusal cannot be fixed by retrying, so report it on the first exit.
  it.effect.each([
    { code: 1, exits: 3, managedPolicy: false },
    { code: SERVER_EXIT_CODE_MANAGED_POLICY, exits: 1, managedPolicy: true },
  ])("reports exit $code with server output after $exits exits", ({ code, exits, managedPolicy }) =>
    Effect.gen(function* () {
      let exitCount = 0;
      const firstExit = yield* Deferred.make<void>();
      const reports = yield* Queue.unbounded<{
        readonly exitCount: number;
        readonly failure: DesktopBackendManager.BackendStartupFailure;
      }>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                stderr: Stream.make(new TextEncoder().encode("Error: startup failed")),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
              }),
            ),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        backendOutputLog: {
          persistFailure: () => {
            exitCount += 1;
            return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
          },
        },
        onStartupFailure: (failure) =>
          Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(firstExit);
      yield* TestClock.adjust(Duration.minutes(1));
      const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
      assert.equal(exitsWhenReported, exits);
      assert.equal(failure.reason, `The server could not start (code=${code}).`);
      assert.equal(failure.managedPolicy, managedPolicy);
      assert.isTrue(failure.output.endsWith("Error: startup failed"));
    }),
  );

  it.effect("the quit stop keeps waiting for a backend that outlasts its deadline", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const teardownFinished = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              yield* Deferred.succeed(spawned, undefined);
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep(Duration.seconds(10))),
                  Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                  Effect.asVoid,
                ),
              );
              return makeProcess({
                exitCode: Deferred.await(teardownFinished).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
      });
      yield* instance.start;
      yield* Deferred.await(spawned);

      const quitDone = yield* Deferred.make<void>();
      const quitFiber = yield* instance
        .stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

      yield* Deferred.await(teardownStarted);
      yield* TestClock.adjust(Duration.seconds(9));
      assert.isFalse(yield* Deferred.isDone(quitDone));

      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(quitFiber);
      assert.isTrue(yield* Deferred.isDone(teardownFinished));
    }),
  );
});

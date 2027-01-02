import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_SIGNAL_EXPORT } from "@cheche/shared/observability";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as OtelEnvironment from "@cheche/shared/otelEnvironment";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ServerLogger from "./serverLogger.ts";
import {
  announceStartupPairingUrl,
  logBrowserAutoOpenUnavailable,
  maybeOpenBrowser,
  openStartupBrowser,
} from "./serverRuntimeStartup.ts";

interface ExportedRequest {
  readonly body: string;
}

const layerCollector = (requests: Array<ExportedRequest>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({
          body:
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        });
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

const layerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-server-logger-test-",
      });
      const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* fileSystem.makeDirectory(derivedPaths.stateDir, { recursive: true });
      return ServerConfig.make({
        logLevel: "Info",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        cwd: baseDir,
        baseDir,
        ...derivedPaths,
        mode: "web",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        port: 0,
        host: undefined,
        desktopBootstrapToken: undefined,
        desktopTelemetryFd: undefined,
        desktopTelemetryControlFd: undefined,
        resourceMonitorPath: undefined,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: false,
        startupPresentation: "browser",
        ...overrides,
      });
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provide(NodePath.layer), Layer.orDie);

const layerBrowserSpawner = (spawn: ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"]) =>
  ExternalLauncher.layer.pipe(
    Layer.provide(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
    ),
    Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provide(NodeServices.layer),
  );

const logInSpanThrough = (
  overrides: Partial<ServerConfig.ServerConfig["Service"]>,
  program: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const requests: Array<ExportedRequest> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const layerTracer = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (spanOptions) => {
          const span = new Tracer.NativeSpan(spanOptions);
          spans.push(span);
          return span;
        },
      }),
    );
    yield* program.pipe(
      Effect.withSpan("server-logger-test"),
      Effect.provide(
        Layer.mergeAll(
          ServerLogger.layer.pipe(
            Layer.provide(layerConfig(overrides)),
            Layer.provide(layerCollector(requests)),
          ),
          layerTracer,
        ),
      ),
    );
    return { requests, spans };
  });

const pairingToken = "PAIRTOKEN7Q4K9";
const pairingUrl = `http://localhost:3773/pair#token=${pairingToken}`;
const otlpLogsUrl = "https://collector.example.com/v1/logs";

describe("ServerLoggerLive redaction", () => {
  it.effect("redacts connection tickets from exported request failures", () =>
    Effect.gen(function* () {
      const { requests } = yield* logInSpanThrough(
        { otlpLogsUrl },
        Effect.logError(
          Cause.die(
            new Error("RequestParseError (GET /ws?wsTicket=ticket-secret&dpop=proof-secret)"),
          ),
        ),
      );
      const body = requests.map((request) => request.body).join("\n");
      assert.include(body, "wsTicket=<redacted>&dpop=<redacted>");
      assert.notInclude(body, "ticket-secret");
      assert.notInclude(body, "proof-secret");
    }),
  );

  it.effect("prints the pairing URL without exporting its token to OTLP logs", () =>
    Effect.gen(function* () {
      const { requests } = yield* logInSpanThrough(
        { otlpLogsUrl },
        announceStartupPairingUrl(pairingUrl).pipe(Effect.andThen(logBrowserAutoOpenUnavailable)),
      );
      const body = requests.map((request) => request.body).join("\n");
      assert.include(body, "Authentication required");
      assert.notInclude(body, pairingToken);
      const printed = (yield* TestConsole.logLines).map((line) =>
        Array.isArray(line) ? line.join(" ") : String(line),
      );
      assert.isTrue(printed.some((line) => line.includes(`pairingUrl: ${pairingUrl}`)));
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("opens the browser without putting the pairing token on the command line", () =>
    Effect.gen(function* () {
      const launched: Array<ReadonlyArray<string>> = [];
      const configLayer = layerConfig({ host: "localhost", port: 3773 });
      const authLayer = EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provideMerge(configLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const launcherLayer = layerBrowserSpawner((command) => {
        if (command._tag === "StandardCommand") {
          launched.push([String(command.command), ...command.args.map(String)]);
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        );
      });
      yield* openStartupBrowser.pipe(
        Effect.provide(Layer.mergeAll(authLayer, launcherLayer)),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      assert.deepStrictEqual(launched, [["xdg-open", "http://localhost:3773"]]);
      const printed = (yield* TestConsole.logLines).map((line) =>
        Array.isArray(line) ? line.join(" ") : String(line),
      );
      assert.isTrue(printed.some((line) => line.includes("http://localhost:3773/pair#token=")));
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("keeps the pairing token out of traces when browser launch fails", () =>
    Effect.gen(function* () {
      const failingLaunch = maybeOpenBrowser(pairingUrl).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerConfig({ noBrowser: false }),
            layerBrowserSpawner(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  pathOrDescriptor: "xdg-open",
                  cause: new Error("spawn xdg-open ENOENT"),
                }),
              ),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const { spans } = yield* logInSpanThrough({}, failingLaunch);
      const recorded = JSON.stringify(
        spans.map((span) => ({
          name: span.name,
          events: span.events.map(([name, , attributes]) => [name, attributes]),
          exit:
            span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
              ? Cause.pretty(span.status.exit.cause)
              : null,
        })),
      );
      assert.include(recorded, "browser auto-open unavailable");
      assert.notInclude(recorded, pairingToken);
    }),
  );
});

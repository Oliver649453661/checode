import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as LocalDeviceHost from "./LocalDeviceHost.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as NetService from "@cheche/shared/Net";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  AGENT_DEVICE_VERSION,
  DEVICE_HUB_VERSION,
  agentDeviceStateDir,
} from "./DeviceToolchain.ts";

const processOutput = (code: number, stdout = "", stderr = "", timedOut = false) => ({
  code: ChildProcessSpawner.ExitCode(code),
  stdout,
  stderr,
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const agentFixture = Effect.fn("agentFixture")(function* (
  startup: (
    stateDir: string,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
  previousDaemon?: typeof LocalDeviceHost.__testing.AgentDeviceDaemonFile.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-device-agent-start-" });
  const hub = {
    cleanup: Effect.void,
    spawnedEnvironments: [] as Array<NodeJS.ProcessEnv | undefined>,
    spawnedArgs: [] as Array<ReadonlyArray<unknown>>,
  };
  const daemonStopRequested = yield* Deferred.make<ReadonlyArray<string>>();
  const stateDir = agentDeviceStateDir(path, path.join(baseDir, "userdata"));
  const daemonHealthy = yield* Ref.make(true);
  const runs: Array<ProcessRunner.ProcessRunInput> = [];
  for (const [name, version, entry] of [
    ["expo-device-hub", DEVICE_HUB_VERSION, "dist/server/cli.mjs"],
    ["agent-device", AGENT_DEVICE_VERSION, "bin/agent-device.mjs"],
  ]) {
    const installDir = path.join(baseDir, "tools", name!, version!);
    const entryPath = path.join(installDir, "node_modules", name!, entry!);
    yield* fs.makeDirectory(path.dirname(entryPath), { recursive: true });
    yield* fs.writeFileString(entryPath, "");
    yield* fs.writeFileString(path.join(installDir, ".install-complete"), version!);
  }
  if (previousDaemon) {
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(path.join(stateDir, "daemon.json"), JSON.stringify(previousDaemon));
  }
  const host = yield* LocalDeviceHost.make().pipe(
    Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    Effect.provideService(HostProcess.Environment, { HOME: baseDir, PATH: "" }),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.addFinalizer(() => hub.cleanup).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (command._tag === "StandardCommand") hub.spawnedArgs.push(command.args);
              return hub.spawnedEnvironments.push(
                (
                  command as unknown as {
                    readonly options: { readonly env?: NodeJS.ProcessEnv };
                  }
                ).options.env,
              );
            }),
          ),
          Effect.as(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.encodeText(
                Stream.make("  Local:   http://localhost:1/?token=hub-token\n"),
              ),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        runs.push(input);
        return input.args.includes("devices")
          ? startup(stateDir)
          : input.args.includes("daemon")
            ? Deferred.succeed(daemonStopRequested, input.args).pipe(Effect.as(processOutput(0)))
            : Effect.succeed(processOutput(0));
      },
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Ref.get(daemonHealthy).pipe(
          Effect.map((healthy) =>
            HttpClientResponse.fromWeb(
              request,
              new Response("ok", {
                status: request.url.endsWith("/health") && !healthy ? 503 : 200,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  yield* host.ensureReady(() => Effect.void);
  return { host, fs, baseDir, stateDir, hub, daemonHealthy, daemonStopRequested, runs };
});

describe("AgentDevice startup", () => {
  it.effect("restarts a cached daemon that no longer answers its health check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const { host, daemonHealthy } = yield* agentFixture((stateDir) =>
        Effect.gen(function* () {
          attempts++;
          yield* fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({ httpPort: 12345 + attempts, token: `token-${attempts}` }),
            )
            .pipe(Effect.orDie);
          return processOutput(0);
        }),
      );
      const first = yield* host.ensureAgentReady(() => Effect.void);
      expect((yield* host.ensureAgentReady(() => Effect.void)).agentDevice).toEqual(
        first.agentDevice,
      );
      expect(attempts).toBe(1);

      yield* Ref.set(daemonHealthy, false);
      const restarted = yield* host.ensureAgentReady(() => Effect.void);
      expect(attempts).toBe(2);
      expect(restarted.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:12347",
        token: "token-2",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #41190 a daemon left by the previous pin keeps answering /health
  it.effect("hands a daemon recorded at another agent-device version to the pinned client", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const previous = { httpPort: 12345, token: "previous-token", version: "0.21.36" };
      const { host } = yield* agentFixture(
        (stateDir) =>
          fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({
                httpPort: 23456,
                token: "next-token",
                version: AGENT_DEVICE_VERSION,
              }),
            )
            .pipe(Effect.orDie, Effect.as(processOutput(0))),
        previous,
      );
      const ready = yield* host.ensureAgentReady(() => Effect.void);
      expect(ready.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:23456",
        token: "next-token",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unknown nonzero exits without exposing arbitrary command output", () =>
    Effect.gen(function* () {
      const result = processOutput(2, "invalid JSON", "private credentials");
      const { host } = yield* agentFixture(() => Effect.succeed(result));
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "command_failed",
        exitCode: 2,
        cause: result,
      });
      expect(error.message).not.toContain("private credentials");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the hub requiring a session token and keeps the one it prints", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, hub, baseDir } = yield* agentFixture(() => Effect.succeed(processOutput(0)));
      expect(hub.spawnedArgs[0]).toContain("--require-token");
      expect(hub.spawnedEnvironments[0]?.EXPO_DEVICE_HUB_STATE_DIR).toBe(
        path.join(baseDir, "userdata", "device", "hub"),
      );
      expect((yield* host.current)?.hub.token).toBe("hub-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #33552 a daemon left by a previous server survived every later graceful quit
  it.effect("stops a previous server's daemon with the current pin when its version is gone", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, baseDir, stateDir, runs } = yield* agentFixture(
        () => Effect.die("A session that never readies agent tools must not start the daemon"),
        { httpPort: 12345, token: "previous-token", pid: process.pid, version: "0.0.1" },
      );
      yield* host.stop;
      expect(runs.find((run) => run.args.includes("daemon"))?.args).toEqual([
        path.join(
          baseDir,
          "tools",
          "agent-device",
          AGENT_DEVICE_VERSION,
          "node_modules",
          "agent-device",
          "bin",
          "agent-device.mjs",
        ),
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops the agent daemon while the hub is still shutting down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { host, hub, stateDir, daemonStopRequested } = yield* agentFixture((stateDir) =>
        fs
          .writeFileString(
            `${stateDir}/daemon.json`,
            JSON.stringify({ httpPort: 12345, token: "test-token" }),
          )
          .pipe(Effect.orDie, Effect.as(processOutput(0))),
      );
      yield* host.ensureAgentReady(() => Effect.void);
      const hubExited = yield* Deferred.make<void>();
      hub.cleanup = Deferred.await(hubExited);
      const stopping = yield* Effect.forkChild(host.stop);
      expect((yield* Deferred.await(daemonStopRequested)).slice(1)).toEqual([
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
      yield* Deferred.succeed(hubExited, undefined);
      yield* Fiber.join(stopping);
      expect(yield* fs.exists(`${stateDir}/hub.json`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

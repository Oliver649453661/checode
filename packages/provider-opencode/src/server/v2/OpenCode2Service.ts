import * as HostProcess from "@cheche/shared/HostProcess";
import { mergeEnvironmentVariables } from "@cheche/provider-core/server/instanceEnvironment";
import { Service } from "@opencode/client/effect/service";
import { AgentScope } from "@cheche/shared/AgentScope";
import { resolveCommandPath, resolveSpawnCommand } from "@cheche/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { probeOpenCodeBinary } from "../versionProbe.ts";
import { openCodeEnvironment, openCodeHome } from "../home.ts";

const decodeServiceConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ env: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

function isRegisteredService(registeredUrl: string, serverUrl: string): boolean {
  const registered = URL.parse(registeredUrl);
  const configured = URL.parse(serverUrl);
  if (
    registered === null ||
    configured === null ||
    registered.protocol !== configured.protocol ||
    registered.port !== configured.port
  ) {
    return false;
  }
  // A wildcard listener covers only its own address family's loopback; `localhost` could be either.
  return (
    registered.hostname === configured.hostname ||
    (registered.hostname === "0.0.0.0" && configured.hostname === "127.0.0.1") ||
    (registered.hostname === "[::]" && configured.hostname === "[::1]")
  );
}

/**
 * Replaces the way the TUI's restart does, which hands persistent terminals to the new process.
 * `opencode service restart` shuts them down instead.
 */
export const replaceOutdatedService = Effect.fn("OpenCode2Service.replaceOutdatedService")(
  function* (input: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const platform = yield* HostProcess.Platform;
    const environment = openCodeEnvironment(input.environment, platform);
    const { generation, version } = yield* probeOpenCodeBinary(input.binaryPath, environment);
    if (generation !== "v2") return;

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* openCodeHome(environment);
    const file = path.join(
      environment.XDG_STATE_HOME?.trim() || path.join(home, ".local", "state"),
      "opencode",
      "service.json",
    );
    // `Service.incumbent` would send the local service's password to the configured URL, which may
    // be another machine. `discover` only contacts the address in the local registration.
    const service = yield* Service.discover({ file });
    if (service === undefined || !isRegisteredService(service.url, input.serverUrl)) return;

    // Configured variables below can change PATH, which a bare name would then resolve against.
    const executable = yield* resolveCommandPath(input.binaryPath, { env: environment });
    if (executable === null) return;
    // A scope of its own keeps the service alive when CheCode's systemd unit stops.
    const launch = yield* (yield* AgentScope).wrap({
      command: executable,
      args: ["serve", "--service"],
      name: "opencode-service",
      env: environment,
      shared: true,
      survivesRestart: true,
    });
    const command = yield* resolveSpawnCommand(launch.command, launch.args, {
      env: environment,
      extendEnv: true,
      bypassNpmShim: true,
    });
    // The service spawns without a shell; stopping it first would leave nothing running.
    if (command.shell) {
      return yield* Effect.logWarning("OpenCode service cannot be replaced through a shell shim");
    }

    const config = yield* fileSystem
      .readFileString(
        path.join(
          environment.OPENCODE_CONFIG_DIR ??
            path.join(environment.XDG_CONFIG_HOME ?? path.join(home, ".config"), "opencode"),
          "service.json",
        ),
      )
      .pipe(Effect.option, Effect.map(Option.flatMap(decodeServiceConfig)));
    // The CLI passes configured variables but never lets them move the registration file.
    const { XDG_STATE_HOME: _state, ...configured } = openCodeEnvironment(
      Option.getOrUndefined(config)?.env ?? {},
      platform,
    );
    const merged = mergeEnvironmentVariables(environment, configured, platform);
    const env: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(merged)) {
      if (value !== undefined) env[name] = value;
    }
    // Che Desktop's backend sets this; undefined overrides any inherited spelling at spawn.
    if (platform === "win32") {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
      }
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") env[key] = undefined;
      }
    }
    env.ELECTRON_RUN_AS_NODE = undefined;

    if ((yield* Service.discover({ file, version })) !== undefined) return;

    // `ensure` with a version would kill every new service whose version never matches the probe,
    // and being interrupted between the stop and the start would leave no service running.
    yield* Service.stop({ file, pty: "handoff" }).pipe(
      Effect.andThen(
        Service.ensure({
          file,
          command: [command.command, ...command.args],
          env: env as unknown as Record<string, string>,
        }),
      ),
      Effect.uninterruptible,
    );
  },
);

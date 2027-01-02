import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
} from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const personalSkill = {
  name: "skill:personal",
  source: "skill",
  sourceInfo: { scope: "user", path: "/home/.pi/agent/skills/personal/SKILL.md" },
};

const makePiSpawner = Effect.fnUntraced(function* (
  discovery: { readonly state?: unknown; readonly models?: ReadonlyArray<unknown> } = {},
  missing?: () => boolean,
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const version = command.args.includes("--version");
      if (version && missing?.())
        return yield* PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: command.command,
          cause: { code: "ENOENT" },
        });
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const cwd = command.options.cwd;
      return ChildProcessSpawner.makeHandle({
        // Outside the valid PID range, so transport cleanup cannot signal a real process.
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
        exitStatus: version
          ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
          : Effect.never,
        isRunning: Effect.succeed(!version),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const request = decodeRequest(new TextDecoder().decode(chunk).trim());
          if (cwd === "/pending" && request.type === "get_commands") {
            return Deferred.succeed(pendingCommand, undefined).pipe(Effect.asVoid);
          }
          const failed = cwd === "/failed" && request.type === "get_commands";
          const data =
            request.type === "get_commands"
              ? {
                  commands: [
                    personalSkill,
                    ...(/[\\/]pi-status-probe$/.test(cwd ?? "")
                      ? []
                      : [
                          {
                            name: `skill:${cwd?.slice(1)}`,
                            source: "skill",
                            sourceInfo: {
                              scope: "project",
                              path: `${cwd}/.agents/skills/SKILL.md`,
                            },
                          },
                          { name: `prompt-${cwd?.slice(1)}`, source: "prompt" },
                        ]),
                  ],
                }
              : request.type === "get_available_models"
                ? { models: discovery.models ?? [{ provider: "test", id: "model" }] }
                : request.type === "get_state"
                  ? (discovery.state ?? {})
                  : {};
          return Queue.offer(
            stdout,
            encoder.encode(
              `${JSON.stringify({ type: "response", id: request.id, success: !failed, data, ...(failed ? { error: "commands unavailable" } : {}) })}\n`,
            ),
          ).pipe(Effect.asVoid);
        }),
        stdout: version ? Stream.succeed(encoder.encode("pi 1.0.2\n")) : Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, launches, pendingCommand };
});

const create = (config: Partial<PiSettings> = {}, enabled = true) =>
  PiDriver.create({
    instanceId: ProviderInstanceId.make("pi-workspace-test"),
    displayName: "My Pi",
    accentColor: "#abcdef",
    environment: [{ name: "PI_CODING_AGENT_DIR", value: "/isolated-pi", sensitive: false }],
    enabled,
    config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi", ...config },
  });

it.layer(layerTest)("PiDriver workspace discovery", (it) => {
  it.effect(
    "uses a runtime installed after the Pi instance was created for version and RPC probes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-pi-install-" });
        const { spawner, launches } = yield* makePiSpawner();
        const instance = yield* create({ binaryPath: "pi" }).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            paths: { ...host.paths, baseDir },
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const root = path.join(baseDir, "providers");
        const dir = path.join(root, "bin", "pi", "versions", "1.7.0");
        const exe =
          (yield* HostProcess.Platform) === "win32"
            ? path.join(dir, "pi.exe")
            : path.join(dir, "pi", "pi");
        yield* fs.makeDirectory(path.dirname(exe), { recursive: true });
        yield* fs.writeFileString(exe, "", { mode: 0o755 });
        yield* fs.writeFileString(
          path.join(root, "setup.json"),
          JSON.stringify({ pi: { version: "1.7.0" } }),
        );
        yield* instance.snapshot.refresh;
        yield* instance.snapshotForCwd!("/after-install");
        assert.isTrue(
          launches.some((launch) => launch.command === exe && launch.args.includes("--version")),
        );
        assert.isTrue(
          launches.some((launch) => launch.command === exe && launch.args.includes("rpc")),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("keeps each workspace's skills and commands separate from the machine catalog", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner();
      const instance = yield* create({ launchArgs: '--approve --skill "extra skill"' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* instance.snapshot.refresh;
      assert.isDefined(instance.snapshotForCwd);
      const [first, second] = yield* Effect.all(
        [instance.snapshotForCwd!("/first"), instance.snapshotForCwd!("/second")],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        first.skills.map((skill) => skill.name),
        ["personal", "first"],
      );
      assert.deepEqual(
        second.skills.map((skill) => skill.name),
        ["personal", "second"],
      );
      assert.deepEqual(
        first.slashCommands.map((command) => command.name),
        ["compact", "prompt-first"],
      );
      const machine = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        machine.skills.map((skill) => skill.name),
        ["personal"],
      );
      assert.deepEqual(
        machine.slashCommands.map((command) => command.name),
        ["compact"],
      );
      assert.equal(first.instanceId, instance.instanceId);
      assert.equal(first.displayName, "My Pi");
      assert.equal(first.accentColor, "#abcdef");
      assert.deepEqual(first.models, machine.models);
      const workspaceLaunch = launches.find((launch) => launch.options.cwd === "/first");
      assert.isDefined(workspaceLaunch);
      assert.equal(workspaceLaunch!.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/isolated-pi");
      // Discovery processes are stopped as soon as they answer, so neither may start Pi's
      // network refresh at launch.
      assert.isFalse(launches.some((launch) => launch.options.cwd === "/machine"));
      for (const isLaunch of [
        (cwd: string | undefined) => /[\\/]pi-status-probe$/.test(cwd ?? ""),
        (cwd: string | undefined) => cwd === "/first",
      ]) {
        const discovery = launches.find(
          (launch) => isLaunch(launch.options.cwd) && launch.args.includes("--mode"),
        );
        assert.deepEqual(
          discovery?.args.filter((arg) => arg === "--offline"),
          ["--offline"],
        );
      }
    }),
  );

  it.effect("limits discovered thinking defaults to the known active model", () =>
    Effect.gen(function* () {
      const { spawner } = yield* makePiSpawner({
        state: {
          thinkingLevel: "high",
          model: { provider: "test", id: "model" },
        },
        models: [
          { provider: "test", id: "model", reasoning: true },
          { provider: "other", id: "model", reasoning: true },
          { provider: "test", id: "other", reasoning: true },
        ],
      });
      const instance = yield* create().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* instance.snapshot.refresh;
      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        snapshot.models.map((model) => [
          model.slug,
          (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
            descriptor.type === "select"
              ? descriptor.options.filter((option) => option.isDefault).map((option) => option.id)
              : [],
          ),
        ]),
        [
          ["default", ["high"]],
          ["test/model", ["high"]],
          ["other/model", []],
          ["test/other", []],
        ],
      );
    }),
  );

  it.effect("recovers uninstalled Pi on interval and skips probes while ready or signed out", () =>
    Effect.gen(function* () {
      let missing = true;
      const a = yield* makePiSpawner({}, () => missing);
      const b = yield* makePiSpawner({ models: [] });
      const [S, H] = [ChildProcessSpawner.ChildProcessSpawner, ProviderHost.ProviderHost];
      const bg = { ...(yield* H), shouldRunBackgroundWork: () => Effect.succeed(true) };
      const [inst, unauth] = yield* Effect.all([
        create().pipe(Effect.provideService(S, a.spawner)),
        create().pipe(Effect.provideService(S, b.spawner)),
      ]).pipe(Effect.provideService(H, bg));
      const wait = (s: typeof inst.snapshot, ok: (v: ServerProvider) => boolean, adj = false) =>
        Effect.gen(function* () {
          const f = yield* s.streamChanges.pipe(
            Stream.filter(ok),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          if (adj) yield* TestClock.adjust("5 minutes");
          yield* ok(yield* s.getSnapshot) ? Fiber.interrupt(f) : Fiber.join(f);
        });
      yield* wait(inst.snapshot, (s) => !s.installed);
      yield* wait(unauth.snapshot, (s) => s.auth.status === "unauthenticated");
      missing = false;
      yield* wait(inst.snapshot, (s) => s.status === "ready", true);
      const counts = [a.launches.length, b.launches.length];
      yield* TestClock.adjust("15 minutes");
      yield* Effect.yieldNow;
      assert.deepEqual([a.launches.length, b.launches.length], counts);
    }).pipe(Effect.scoped),
  );
});

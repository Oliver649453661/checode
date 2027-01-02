import * as NodeServices from "@effect/platform-node/NodeServices";
import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";

import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
} from "./serviceProtocol.ts";
import { posixLauncherScript } from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

class FakeLauncherProcess {
  readonly connected: boolean;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown, connected = true) {
    this.connected = connected;
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  send = (message: ServiceLauncherChildMessage, callback?: (error: Error | null) => void) => {
    this.sent.push(message);
    callback?.(null);
    return true;
  };

  on = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
  };

  off = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    this.#listeners.get(event)?.delete(listener);
  };

  emit(message: ServiceLauncherParentMessage) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }
}

const clientWithHost = (host: FakeLauncherProcess, currentVersion: string) =>
  ServiceLauncherClient.make({ currentVersion }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, host.env),
  );
const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  clientWithHost(host, currentVersion).pipe(Effect.provide(NodeServices.layer));

// regression: #34502 a remote update never replaces the launcher, so an installed one stays protocol 3
it.effect(
  "waits for a protocol-3 launcher to durably commit the trial update ID, then moves owned launchers",
  () =>
    Effect.gen(function* () {
      const protocol = 3;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-trial-" });
      const baseDir = path.join(root, ".che");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "che");
      const installed = path.join(root, ".local/bin/che");
      const recordedLauncher = path.join(root, "custom/bin/che");
      for (const version of ["1.0.0", "1.1.0"]) {
        const file = exe(version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      }
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), installed);
      yield* fs.makeDirectory(path.dirname(recordedLauncher), { recursive: true });
      yield* fs.writeFileString(recordedLauncher, posixLauncherScript(exe("1.0.0")), {
        mode: 0o755,
      });
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${recordedLauncher}\n`);

      const pending = {
        id: "update-1",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending" as const,
      };
      const host = new FakeLauncherProcess({ protocol, childVersion: "1.1.0", update: pending });
      host.env["HOME"] = root;
      // The launcher reloads the user manager after commit, so oomd's watch must already be mirrored.
      const bin = path.join(root, "bin");
      const calls = path.join(root, "systemctl-calls");
      const windows = HostProcess.Platform.defaultValue() === "win32";
      const drive = windows ? (yield* HostProcess.WorkingDirectory).slice(0, 2) : "";
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // MSYS has its own slash root. Translate just the fixture's disk paths and run
      // the actual watch script with the same isolated systemctl as on Linux.
      const shell = windows
        ? ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command) || command.command !== "/bin/sh") {
              return spawner.spawn(command);
            }
            const script =
              'PATH="$(/usr/bin/cygpath -u "$FIXTURE_BIN"):/usr/bin:/bin"\n' + command.args[1];
            return spawner.spawn(
              ChildProcess.make("sh.exe", ["-c", script], {
                ...command.options,
                env: {
                  ...command.options.env,
                  PATH: HostProcess.Environment.defaultValue().PATH,
                  FIXTURE_BIN: drive + bin,
                },
              }),
            );
          })
        : spawner;
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        path.join(bin, "systemctl"),
        [
          "#!/bin/sh",
          `echo "$*" >>'${drive}${calls}'`,
          'case "$*" in',
          "  *ControlGroup*) echo /user.slice/user-1000.slice/user@1000.service ;;",
          "  *ManagedOOMMemoryPressureLimit*) echo 0 ;;",
          "  *ManagedOOMMemoryPressure\\ *) echo kill ;;",
          "esac",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
      host.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const sentPrepared = yield* Deferred.make<void>();
      const send = host.send;
      host.send = (message, callback) => {
        Deferred.doneUnsafe(sentPrepared, Effect.void);
        return send(message, callback);
      };
      const client = yield* clientWithHost(host, "1.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, shell),
      );
      const prepared = yield* Effect.forkChild(client.prepareTrial({ baseDir }), {
        startImmediately: true,
      });
      yield* Deferred.await(sentPrepared);
      // Nothing runs systemctl after "prepared", so the log is what ran before it.
      expect(yield* fs.readFileString(calls)).toContain(
        "--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill",
      );
      expect(host.sent).toEqual([{ type: "prepared", updateId: "update-1" }]);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));

      const committed = {
        id: pending.id,
        fromVersion: pending.fromVersion,
        targetVersion: pending.targetVersion,
        status: "committed" as const,
      };
      host.emit({ type: "committed", updateId: committed.id });
      expect(yield* Fiber.join(prepared)).toEqual(committed);
      assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("1.1.0")));
      const launcher = yield* fs.readFileString(recordedLauncher);
      assert.equal(launcher, posixLauncherScript(exe("1.1.0")));
      const version = yield* spawner.string(
        windows
          ? ChildProcess.make("sh.exe", [
              "-c",
              launcher.replace(root, () => drive + root),
              "che",
              "--version",
            ])
          : ChildProcess.make(recordedLauncher, ["--version"]),
      );
      expect(version.trim()).toBe("1.1.0");

      // A later start replays the stored outcome; user pins made since then stay put.
      yield* fs.remove(installed);
      yield* fs.symlink(exe("1.0.0"), installed);
      const restarted = new FakeLauncherProcess({
        protocol,
        childVersion: "1.1.0",
        update: committed,
      });
      restarted.env["HOME"] = root;
      const restartedClient = yield* makeClient(restarted, "1.1.0");
      expect(yield* restartedClient.prepareTrial({ baseDir })).toEqual(committed);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));
    }).pipe(Effect.scoped, Effect.provide(posixFixtureServices)),
);

it.effect("returns the launcher-generated ID only after update acceptance", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({
      type: "update-accepted",
      updateId: "launcher-id",
    });
    expect(yield* Fiber.join(requested)).toBe("launcher-id");
  }),
);

it.effect("tells the launcher a trial is still migrating, and only then", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: packageJson.version,
      update: {
        id: "update-id",
        fromVersion: "0.0.1",
        targetVersion: packageJson.version,
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    });
    const progress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Layer.build(ServiceLauncherClient.layerReportTrialMigrations).pipe(
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
      Effect.provideService(HostProcess.Environment, host.env),
    );
    yield* TestClock.adjust("1 minute");
    expect(host.sent).toEqual([]);
    yield* Ref.set(progress.current, { current: 1, total: 2 });
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toEqual([
      { type: "migrating", updateId: "update-id" },
      { type: "migrating", updateId: "update-id" },
    ]);
    yield* Ref.set(progress.current, null);
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toHaveLength(2);
  }).pipe(Effect.provide(DatabaseMigrationProgress.layer)),
);

it.effect("preserves a launcher rejection as a distinct error", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({ type: "update-rejected", reason: "requires local update" });
    expect(yield* Fiber.join(requested).pipe(Effect.flip)).toMatchObject({
      _tag: "ServiceLauncherRejectedError",
      targetVersion: "1.1.0",
      reason: "requires local update",
    });
  }),
);

it.effect("stops the server when the launcher asks over IPC", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const stopped = yield* Effect.forkChild(
      ServiceLauncherClient.awaitServiceLauncherStop({ currentVersion: "1.0.0" }).pipe(
        Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
        Effect.provideService(HostProcess.Environment, host.env),
      ),
      { startImmediately: true },
    );
    host.emit({ type: "stop" });
    yield* Fiber.join(stopped);
  }),
);

it.effect("ignores launcher context inherited without an IPC channel", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(
      { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" },
      false,
    );
    const client = yield* makeClient(host, "1.1.0");
    const error = yield* client
      .requestUpdate({ targetVersion: "1.2.0", dbPath: "/tmp/state.sqlite" })
      .pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "ServiceLauncherClientError", operation: "unmanaged" });
    expect(host.sent).toEqual([]);
  }),
);

it.layer(NodeServices.layer)("self-update launchers", (it) => {
  it.effect(
    "updates custom install and PATH launchers, including versions older than fromVersion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-update-" });
        const baseDir = path.join(root, ".che");
        const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "che");
        const installed = path.join(root, "custom/bin/che");
        const onPath = path.join(root, "bin/che");
        for (const file of [exe("1.0.0"), exe("1.5.0"), exe("2.0.0")]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(installed, posixLauncherScript(exe("1.5.0")), { mode: 0o755 });
        yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
        yield* fs.symlink(exe("1.0.0"), onPath);

        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: root,
            CHECODE_INSTALL_BIN_DIR: path.dirname(installed),
            PATH: path.dirname(onPath),
          }),
        );

        // The script is rewritten and the legacy symlink becomes one.
        assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("2.0.0")));
        assert.equal(yield* fs.readFileString(onPath), posixLauncherScript(exe("2.0.0")));
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(posixFixtureServices),
      ),
  );

  // regression: #45698 an update from the app left the Windows che.cmd shim on the old runtime
  it.effect("moves the Windows che.cmd shim the installer wrote to the new runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-update-" });
      const baseDir = path.join(root, ".che");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "che.exe");
      const shim = path.join(root, ".local/bin/che.cmd");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, `@echo off\r\n"${exe("1.0.0")}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${shim}\n`);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          USERPROFILE: root,
          CHECODE_INSTALL_BIN_DIR: path.dirname(shim),
          PATH: path.dirname(shim),
        }),
      );

      assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${exe("2.0.0")}" %*`);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("leaves unowned install files and PATH symlinks untouched after self-update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-update-" });
      const baseDir = path.join(root, ".che");
      const installed = path.join(root, ".local/bin/che");
      const onPath = path.join(root, "bin/che");
      const foreign = path.join(root, "other-home/runtime/versions/1.0.0/che");
      const target = path.join(baseDir, "runtime/versions/2.0.0/che");
      for (const file of [installed, foreign, target]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "user-owned file");
      }
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.symlink(foreign, onPath);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: path.dirname(onPath),
        }),
      );

      assert.equal(yield* fs.readFileString(installed), "user-owned file");
      assert.equal(yield* fs.readLink(onPath), foreign);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

// @effect-diagnostics-next-line nodeBuiltinImport:off -- executes the generated distro launcher in a scoped fixture.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "userdata"),
    desktopSettingsPath: path.join(input.baseDir, "userdata", "desktop-settings.json"),
    serverRoot: "/opt/CheCode/resources/app.asar",
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
    /** Turns WSL-only mode on for this distro. */
    wslOnly?: string;
    wslAvailable?: boolean;
    localEnvironmentEnabled?: boolean;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
  userPathStore?: DesktopCliCommand.WindowsUserPathStoreService,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".che");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
      Effect.provideService(DesktopCliCommand.WindowsUserPathStore, userPathStore),
      Effect.provide(
        Layer.mergeAll(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            ...(input.wslOnly === undefined
              ? {}
              : { wslOnly: true, wslBackendEnabled: true, wslDistro: input.wslOnly }),
            localEnvironmentEnabled: input.localEnvironmentEnabled ?? true,
          }),
          DesktopWslEnvironment.layerTest({
            isAvailable: true,
            recheckAvailability: () => input.wslAvailable ?? true,
          }),
        ),
      ),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (initial: string, inherited: Record<string, string> = {}) => {
  const registry = {
    path: initial,
    failReads: false,
    failAfterWrite: false,
    failWrites: false,
    writes: 0,
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { options } = command as unknown as {
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      const env = { ...(options.extendEnv ? inherited : {}), ...options.env };
      let exitCode = 0;
      let stdout = "";
      if (env.Che_SET === "1" && registry.failWrites) {
        exitCode = 1;
        registry.failReads = true;
      } else if (env.Che_SET === "1") {
        registry.path = env.Che_PATH ?? "";
        registry.writes += 1;
        if (registry.failAfterWrite) exitCode = 1;
      } else if (registry.failReads) {
        exitCode = 1;
      } else {
        stdout = Buffer.from(registry.path, "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

const hasPosixShell =
  NodeChildProcess.spawnSync("sh", ["-c", "command -v mktemp"], { windowsHide: true }).status === 0;

it.layer(posixFixtureServices)("DesktopCliCommand", (it) => {
  it.effect("links the launcher onto PATH and removes only that link", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "che");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      yield* command.installOnFirstLaunch;
      expect((yield* command.state).installedPath).toBe(link);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(path.join(home, ".che", "bin", "che"));
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });
      expect(yield* fs.readLink(link)).toBe(path.join(home, ".che", "bin", "che"));
      expect((yield* command.install).installedPath).toBe(link);

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by CheCode\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(path.join(home, ".che", "bin", "che"))).toBe(true);
      // Removed stays removed: first launch never installs again.
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(link)).toBe(false);

      // An app that ran before may have removed che or chosen another, so first launch skips it.
      const upgradedHome = yield* fs.makeTempDirectoryScoped();
      const leftFile = path.join(upgradedHome, ".che", "userdata", "desktop-settings.json");
      yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
      yield* fs.writeFileString(leftFile, "{}");
      const upgraded = yield* commandIn({ home: upgradedHome, env });
      yield* upgraded.installOnFirstLaunch;
      const upgradedLink = path.join(upgradedHome, ".local", "bin", "che");
      expect(yield* fs.exists(upgradedLink)).toBe(false);
      expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
    }),
  );

  it.effect("never replaces or removes a che it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "che");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "npm's che\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "che"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("Another che command is already in");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("npm's che\n");
      expect(yield* fs.readLink(path.join(home, "bin", "che"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's che (even off PATH or a dangling link) adds no second
      // che in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "che");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "npm's che\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "che"))).toBe(false);
      }

      const launcher = path.join(home, ".che", "bin", "che");
      yield* fs.writeFileString(launcher, "npm's che\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("Could not set up");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("npm's che\n");
    }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("left unchanged");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.che`, platform: "win32" }),
      ).replace(/[\\/]che\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\Che;Home`, platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('has a ";"');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited Che_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { Che_SET: "1", Che_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("uses the native user PATH store and falls back to PowerShell when it fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(path, { home, baseDir: `${home}/.che`, platform: "win32" }),
      ).replace(/[\\/]che\.cmd$/, "");
      const native = { path: "C:\\Tools", fail: false };
      const store: DesktopCliCommand.WindowsUserPathStoreService = {
        read: async () => {
          if (native.fail) throw new Error("native read failed");
          return native.path;
        },
        write: async (value) => {
          if (native.fail) throw new Error("native write failed");
          native.path = value;
        },
      };
      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("PowerShell should not be spawned when the native store works"),
      );
      const command = yield* commandIn({ home, platform: "win32" }, noSpawn, store);
      yield* command.install;
      expect(native.path).toBe(`C:\\Tools;${launcherDir}`);
      yield* command.uninstall;
      expect(native.path).toBe("C:\\Tools");

      native.fail = true;
      const { registry, spawner } = fakePowerShell("C:\\Tools");
      yield* (yield* commandIn({ home, platform: "win32" }, spawner, store)).install;
      expect(registry).toMatchObject({ path: `C:\\Tools;${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("keeps the registry PATH type and closes the key even when Win32 rejects a write", () =>
    Effect.gen(function* () {
      const path = "C:\\Tools;%USERPROFILE%\\开发";
      const writes: Array<readonly [number, string]> = [];
      let closed = 0;
      let kind = 1;
      let notified = 0;
      const functions: Record<string, (args: unknown[]) => number> = {
        RegGetValueW: (args) => {
          const raw = Buffer.from(`${path}\0`, "utf16le");
          raw.copy(args[5] as Buffer);
          (args[6] as Buffer).writeUInt32LE(raw.length);
          return 0;
        },
        RegCreateKeyExW: (args) => {
          (args[7] as unknown[])[0] = 42n;
          return 0;
        },
        RegQueryValueExW: (args) => {
          (args[3] as Buffer).writeUInt32LE(kind);
          return 0;
        },
        RegSetValueExW: (args) => {
          writes.push([args[3] as number, (args[4] as Buffer).toString("utf16le")]);
          return kind === 1 ? 0 : 5;
        },
        RegCloseKey: () => ++closed,
        SendMessageTimeoutW: () => ++notified,
      };
      const store = DesktopCliCommand.makeWindowsUserPathStore(
        async () =>
          ({
            pointer: (value: unknown) => value,
            out: (value: unknown) => value,
            load: () => ({
              func: (_convention: string, name: string) =>
                Object.assign((...args: unknown[]) => functions[name]!(args), {
                  async: (...args: unknown[]) => {
                    const done = args.pop() as (error: null, result: number) => void;
                    done(null, functions[name]!(args));
                  },
                }),
            }),
          }) as unknown as typeof import("koffi"),
      );
      expect(yield* Effect.promise(store.read)).toBe(path);
      yield* Effect.promise(() => store.write(path));
      kind = 2;
      yield* Effect.promise(() => expect(store.write(path)).rejects.toThrow("status 5"));
      kind = 3;
      yield* Effect.promise(() =>
        expect(store.write(path)).rejects.toThrow("unexpected registry type"),
      );
      expect(writes).toEqual([
        [1, `${path}\0`],
        [2, `${path}\0`],
      ]);
      expect(closed).toBe(3);
      expect(notified).toBe(1);
    }),
  );

  it.effect("does not change Windows PATH when a configured WSL distro becomes unavailable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("must not start wsl.exe or PowerShell"),
      );
      const input = { home, platform: "win32", wslOnly: "Ubuntu", wslAvailable: false } as const;
      const command = yield* commandIn(input, noSpawn);
      expect((yield* command.state).supported).toBe(false);
      expect((yield* Effect.flip(command.install)).message).toContain("Ubuntu");
      expect(yield* fs.exists(`${home}/.che/bin/che.cmd`)).toBe(false);
      const remote = yield* commandIn({ ...input, localEnvironmentEnabled: false }, noSpawn);
      expect((yield* remote.state).supported).toBe(true);
    }),
  );
});

const wslCliFixture = Effect.fn("DesktopCliCommand.test.wslCliFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "che-cli-host-" });
  const distroHome = yield* fs.makeTempDirectoryScoped({ prefix: "che-cli-wsl-" });
  const login = path.join(distroHome, "fixture-login");
  yield* fs.writeFileString(login, '#!/bin/sh\necho "Welcome"\nexec /bin/sh -c "$2"\n', {
    mode: 0o755,
  });
  const preamble = [
    'export HOME="$(pwd -P)" WSL_DISTRO_NAME=Ubuntu',
    'export PATH="$HOME/alias:$HOME/.local/bin:/usr/bin:/bin"',
    "unset CHECODE_HOME",
    'getent() { echo "user:x:1:1::$HOME:$HOME/fixture-login"; }',
    "",
  ].join("\n");
  const real = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "wsl.exe") {
      return Effect.die("WSL-only mode must not run a Windows installer");
    }
    expect(command.args).toEqual(["-d", "Ubuntu", "--exec", "sh", "-s"]);
    const script = command.options.stdin;
    if (!Stream.isStream(script)) return Effect.die("Expected the WSL script on stdin");
    return real.spawn(
      ChildProcess.make("sh", ["-s"], {
        ...command.options,
        cwd: distroHome,
        stdin: Stream.concat(Stream.encodeText(Stream.make(preamble)), script),
      }),
    );
  });
  const command = yield* commandIn({ home, platform: "win32", wslOnly: "Ubuntu" }, spawner);

  const alias = path.join(distroHome, "alias", "che");
  const installed = path.join(distroHome, ".local", "bin", "che");
  yield* fs.makeDirectory(path.dirname(alias));
  return { fs, path, alias, installed, command };
});

it.live.skipIf(!hasPosixShell)(
  "refuses a competing che on WSL PATH and removes only the owned launcher",
  () =>
    Effect.gen(function* () {
      const { fs, path, alias, installed, command } = yield* wslCliFixture();
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.writeFileString(installed, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`, {
        mode: 0o755,
      });
      yield* fs.writeFileString(alias, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      expect((yield* Effect.flip(command.install)).message).toContain("Another che");
      const removed = yield* command.uninstall;
      expect(removed.shadowedBy).toMatch(/\/alias\/che$/);
      expect(removed.installedPath).toBeNull();
      expect(yield* fs.exists(alias)).toBe(true);
      expect(yield* fs.exists(installed)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);

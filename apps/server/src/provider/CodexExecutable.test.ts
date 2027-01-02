// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  extractCodexCliPathsFromConfigToml,
  isDefaultCodexBinaryPath,
  type LocalCodexProbeCacheEntry,
  parseCodexCliVersion,
  parseWindowsCodexMsixPackageVersion,
  resolveLocalCodexExecutable,
  WindowsAppxInstallLocations,
  type WindowsAppxLocationsCacheEntry,
} from "./CodexExecutable.ts";
import * as ModelManifest from "./ModelManifest.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const MTIME = Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_000_000)));
const NOT_FOUND = (method: string, pathOrDescriptor: string) =>
  Effect.fail(
    PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor }),
  );
const baseStat = {
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
};

interface VirtualCodexBinary {
  readonly versionOutput?: string;
  readonly versionExitCode?: number;
  readonly appServerExitCode?: number;
}

function makeWindowsVirtualFs(input: {
  readonly files: Readonly<Record<string, string>>;
  readonly directories: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly permissionDeniedDirs?: ReadonlyArray<string>;
}) {
  const files = new Map(Object.entries(input.files).map(([p, c]) => [p.toLowerCase(), c]));
  const dirs = new Map(Object.entries(input.directories).map(([p, e]) => [p.toLowerCase(), e]));
  const denied = new Set((input.permissionDeniedDirs ?? []).map((dir) => dir.toLowerCase()));
  return FileSystem.makeNoop({
    stat: (filePath) => {
      const key = filePath.toLowerCase();
      const content = files.get(key);
      if (content !== undefined) {
        return Effect.succeed({
          ...baseStat,
          type: "File",
          mtime: MTIME,
          ino: Option.some(1n),
          mode: 0o644,
          nlink: Option.some(1n),
          size: BigInt(Math.max(1, content.length)) as FileSystem.File.Info["size"],
        } satisfies FileSystem.File.Info);
      }
      if (dirs.has(key)) {
        return Effect.succeed({
          ...baseStat,
          type: "Directory",
          mtime: Option.none(),
          ino: Option.none(),
          mode: 0o755,
          nlink: Option.none(),
          size: 0n as FileSystem.File.Info["size"],
        } satisfies FileSystem.File.Info);
      }
      return NOT_FOUND("stat", filePath);
    },
    realPath: (filePath) =>
      files.has(filePath.toLowerCase()) || dirs.has(filePath.toLowerCase())
        ? Effect.succeed(filePath)
        : NOT_FOUND("realPath", filePath),
    readFileString: (filePath) => {
      const content = files.get(filePath.toLowerCase());
      return content !== undefined
        ? Effect.succeed(content)
        : NOT_FOUND("readFileString", filePath);
    },
    readDirectory: (dirPath) => {
      const key = dirPath.toLowerCase();
      if (denied.has(key)) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readDirectory",
            pathOrDescriptor: dirPath,
          }),
        );
      }
      const entries = dirs.get(key);
      return entries !== undefined
        ? Effect.succeed([...entries])
        : NOT_FOUND("readDirectory", dirPath);
    },
    exists: (filePath) =>
      Effect.succeed(files.has(filePath.toLowerCase()) || dirs.has(filePath.toLowerCase())),
  });
}

function makeVirtualCodexSpawner(binaries: Readonly<Record<string, VirtualCodexBinary>>) {
  const byLower = new Map(Object.entries(binaries).map(([exe, spec]) => [exe.toLowerCase(), spec]));
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die(new Error("Expected standard command"));
    }
    const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
    const spec = byLower.get(command.command.toLowerCase());
    if (!spec) {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcessSpawner",
          method: "spawn",
          pathOrDescriptor: command.command,
        }),
      );
    }
    const isVersion = args[0] === "--version";
    const isAppServerHelp = args[0] === "app-server" && args[1] === "--help";
    const exitCode = isVersion
      ? (spec.versionExitCode ?? 0)
      : isAppServerHelp
        ? (spec.appServerExitCode ?? 0)
        : 1;
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(100),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(isVersion ? `${spec.versionOutput ?? ""}\n` : "")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

const bundledCompatibility = (version: string) =>
  Effect.succeed(
    ModelManifest.providerCompatibility(
      ModelManifest.BUNDLED_MODEL_MANIFEST,
      CODEX_DRIVER,
      version,
    ),
  );

const discoverWindows = (input: {
  readonly fs: FileSystem.FileSystem;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly environment: NodeJS.ProcessEnv;
  readonly cache?: Map<string, LocalCodexProbeCacheEntry>;
  readonly appxCache?: Map<string, WindowsAppxLocationsCacheEntry>;
  readonly appxLocations?: () => Effect.Effect<ReadonlyArray<string>>;
}) =>
  resolveLocalCodexExecutable({
    platform: "win32",
    environment: input.environment,
    ...(input.cache ? { cache: input.cache } : {}),
    ...(input.appxCache ? { appxCache: input.appxCache } : {}),
    compatibility: bundledCompatibility,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fs),
    Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.provideService(
      WindowsAppxInstallLocations,
      input.appxLocations ?? (() => Effect.succeed([])),
    ),
  );

describe("CodexExecutable", () => {
  it("parses version strings, default binary names, and MSIX package versions", () => {
    expect(parseCodexCliVersion("codex-cli 0.173.0-alpha.4.1\n")).toBe("0.173.0-alpha.4.1");
    expect(parseCodexCliVersion("codex-cli 0.156.1")).toBe("0.156.1");
    expect(parseCodexCliVersion("codex-cli unknown")).toBeNull();
    expect(parseCodexCliVersion("not-codex 1.0.0")).toBeNull();
    expect(isDefaultCodexBinaryPath("CODEX.EXE")).toBe(true);
    expect(isDefaultCodexBinaryPath("C:\\custom\\codex.exe")).toBe(false);
    expect(
      parseWindowsCodexMsixPackageVersion("OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0"),
    ).toEqual([26, 1123, 13983, 0]);
  });

  it("extracts CODEX_CLI_PATH from literal and inline TOML entries while skipping comments", () => {
    const configToml = [
      "# CODEX_CLI_PATH = 'C:\\ignored\\codex.exe'",
      "[mcp_servers.node_repl.env]",
      "CODEX_CLI_PATH = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe' # comment",
      'env = { OTHER = "1", CODEX_CLI_PATH = "D:\\\\Tools\\\\Codex\\\\codex.exe" }',
    ].join("\n");
    expect(extractCodexCliPathsFromConfigToml(configToml)).toEqual([
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe",
      "D:\\Tools\\Codex\\codex.exe",
    ]);
  });

  it.effect(
    "discovers MSIX Codex from config.toml CODEX_CLI_PATH without spawning Get-AppxPackage",
    () =>
      Effect.gen(function* () {
        const userProfile = "C:\\Users\\tester";
        const msixExe =
          "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
        const appDataExe = `${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin\\9e1da79431da526b\\codex.exe`;
        let appxLookups = 0;
        const discovered = yield* discoverWindows({
          fs: makeWindowsVirtualFs({
            files: {
              [`${userProfile}\\.codex\\config.toml`]: `CODEX_CLI_PATH = '${msixExe}'\n`,
              [msixExe]: "msix",
              [appDataExe]: "appdata",
            },
            directories: {
              [`${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin`]: ["9e1da79431da526b"],
            },
            permissionDeniedDirs: ["C:\\Program Files\\WindowsApps"],
          }),
          spawner: makeVirtualCodexSpawner({
            [msixExe]: { versionOutput: "codex-cli 0.171.0-alpha.13" },
            [appDataExe]: { versionOutput: "codex-cli 0.167.0-alpha.4.1" },
          }),
          environment: {
            PATH: "",
            USERPROFILE: userProfile,
            LOCALAPPDATA: `${userProfile}\\AppData\\Local`,
            ProgramFiles: "C:\\Program Files",
          },
          appxLocations: () => Effect.sync(() => (appxLookups++, [])),
        });
        expect(discovered).toMatchObject({ executablePath: msixExe, version: "0.171.0-alpha.13" });
        expect(appxLookups).toBe(0);
      }),
  );

  it.effect(
    "finds registered Store CLI when WindowsApps is unreadable or obsolete and caches positive and empty Appx lookups",
    () =>
      Effect.gen(function* () {
        const msixRoot = "D:\\应用\\WindowsApps\\OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0";
        const msixExe = `${msixRoot}\\app\\resources\\codex.exe`;
        const windowsApps = "C:\\Program Files\\WindowsApps";
        const appxCache = new Map<string, WindowsAppxLocationsCacheEntry>();
        let appxCalls = 0;
        const spawner = makeVirtualCodexSpawner({
          [msixExe]: { versionOutput: "codex-cli 0.173.0-alpha.4.1" },
        });
        for (const readable of [false, true]) {
          const discovered = yield* discoverWindows({
            fs: makeWindowsVirtualFs({
              files: { [msixExe]: "msix" },
              directories: { [windowsApps]: ["OpenAI.Codex_25.100.1.0_x64__2p2nqsd0c76g0"] },
              permissionDeniedDirs: readable ? [] : [windowsApps],
            }),
            spawner,
            environment: {
              PATH: "",
              USERPROFILE: "C:\\Users\\tester",
              ProgramFiles: "C:\\Program Files",
            },
            appxCache,
            appxLocations: () => Effect.sync(() => (appxCalls++, [msixRoot])),
          });
          expect(discovered).toMatchObject({
            executablePath: msixExe,
            version: "0.173.0-alpha.4.1",
          });
        }
        expect(appxCalls).toBe(1);

        const emptyCache = new Map<string, WindowsAppxLocationsCacheEntry>();
        let emptyCalls = 0;
        const miss = discoverWindows({
          fs: makeWindowsVirtualFs({
            files: {},
            directories: {},
            permissionDeniedDirs: [windowsApps],
          }),
          spawner: makeVirtualCodexSpawner({}),
          environment: {
            PATH: "",
            USERPROFILE: "C:\\Users\\tester",
            ProgramFiles: "C:\\Program Files",
          },
          appxCache: emptyCache,
          appxLocations: () => Effect.sync(() => (emptyCalls++, [])),
        });
        expect(yield* miss).toBeNull();
        expect(yield* miss).toBeNull();
        expect(emptyCalls).toBe(1);
      }),
  );

  it.effect(
    "picks highest compatible AppData Codex, skipping broken 0.130.0 and failing app-server",
    () =>
      Effect.gen(function* () {
        const userProfile = "C:\\Users\\tester";
        const binRoot = `${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin`;
        const brokenPath = "C:\\old-path\\codex.exe";
        const older = `${binRoot}\\1111aaaa\\codex.exe`;
        const newest = `${binRoot}\\9e1da79431da526b\\codex.exe`;
        const crashing = `${binRoot}\\ffffffff\\codex.exe`;
        const discovered = yield* discoverWindows({
          fs: makeWindowsVirtualFs({
            files: { [brokenPath]: "old", [older]: "older", [newest]: "new", [crashing]: "crash" },
            directories: {
              "C:\\old-path": ["codex.exe"],
              [binRoot]: ["1111aaaa", "9e1da79431da526b", "ffffffff"],
            },
            permissionDeniedDirs: ["C:\\Program Files\\WindowsApps"],
          }),
          spawner: makeVirtualCodexSpawner({
            [brokenPath]: { versionOutput: "codex-cli 0.130.0-alpha.5" },
            [older]: { versionOutput: "codex-cli 0.160.0-alpha.1" },
            [newest]: { versionOutput: "codex-cli 0.167.0-alpha.4.1" },
            [crashing]: { versionOutput: "codex-cli 0.172.0-alpha.1", appServerExitCode: 2 },
          }),
          environment: {
            PATH: "C:\\old-path",
            PATHEXT: ".EXE",
            USERPROFILE: userProfile,
            LOCALAPPDATA: `${userProfile}\\AppData\\Local`,
            ProgramFiles: "C:\\Program Files",
          },
        });
        expect(discovered).toMatchObject({ executablePath: newest, version: "0.167.0-alpha.4.1" });
      }),
  );

  it.effect(
    "sorts WindowsApps MSIX packages by version descending and evicts stale cache after update",
    () =>
      Effect.gen(function* () {
        const oldMsix =
          "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
        const newMsix =
          "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
        const cache = new Map<string, LocalCodexProbeCacheEntry>();
        const spawner = makeVirtualCodexSpawner({
          [oldMsix]: { versionOutput: "codex-cli 0.165.0-alpha.1" },
          [newMsix]: { versionOutput: "codex-cli 0.171.0-alpha.13" },
        });
        const first = yield* discoverWindows({
          fs: makeWindowsVirtualFs({
            files: { [oldMsix]: "old", [newMsix]: "new" },
            directories: {
              "C:\\Program Files\\WindowsApps": [
                "OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0",
                "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
                "Microsoft.WindowsTerminal_1.0.0.0_x64__8wekyb3d8bbwe",
              ],
            },
          }),
          spawner,
          environment: { PATH: "", ProgramFiles: "C:\\Program Files" },
          cache,
        });
        expect(first).toMatchObject({ executablePath: newMsix, version: "0.171.0-alpha.13" });

        cache.delete(newMsix);
        const beforeUpdate = yield* discoverWindows({
          fs: makeWindowsVirtualFs({
            files: { [oldMsix]: "old" },
            directories: {
              "C:\\Program Files\\WindowsApps": ["OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0"],
            },
          }),
          spawner,
          environment: { PATH: "", ProgramFiles: "C:\\Program Files" },
          cache,
        });
        expect(beforeUpdate?.executablePath).toBe(oldMsix);
        expect(cache.has(oldMsix)).toBe(true);

        const afterUpdate = yield* discoverWindows({
          fs: makeWindowsVirtualFs({
            files: {
              "C:\\Users\\tester\\.codex\\config.toml": `CODEX_CLI_PATH = '${oldMsix}'\n`,
              [newMsix]: "new",
            },
            directories: {
              "C:\\Program Files\\WindowsApps": ["OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0"],
            },
          }),
          spawner,
          environment: {
            PATH: "",
            USERPROFILE: "C:\\Users\\tester",
            ProgramFiles: "C:\\Program Files",
          },
          cache,
        });
        expect(afterUpdate).toMatchObject({ executablePath: newMsix, version: "0.171.0-alpha.13" });
        expect(cache.has(oldMsix)).toBe(false);
      }),
  );

  it.effect("retries a transient CLI probe failure without changing the executable", () =>
    Effect.gen(function* () {
      const executablePath = "D:\\Tools\\codex.exe";
      const binary = { versionOutput: "codex-cli 0.171.0", versionExitCode: 1 };
      const discover = discoverWindows({
        fs: makeWindowsVirtualFs({ files: { [executablePath]: "native" }, directories: {} }),
        spawner: makeVirtualCodexSpawner({ [executablePath]: binary }),
        environment: { PATH: "", CODEX_CLI_PATH: executablePath },
        cache: new Map(),
      });
      expect(yield* discover).toBeNull();
      binary.versionExitCode = 0;
      expect(yield* discover).toMatchObject({ executablePath, version: "0.171.0" });
    }),
  );
});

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
  const filesByLower = new Map(
    Object.entries(input.files).map(([filePath, content]) => [filePath.toLowerCase(), content]),
  );
  const dirsByLower = new Map(
    Object.entries(input.directories).map(([dirPath, entries]) => [dirPath.toLowerCase(), entries]),
  );
  const deniedDirs = new Set((input.permissionDeniedDirs ?? []).map((dir) => dir.toLowerCase()));

  const notFound = (method: string, pathOrDescriptor: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method,
        pathOrDescriptor,
      }),
    );

  return FileSystem.makeNoop({
    stat: (filePath) => {
      const key = filePath.toLowerCase();
      const content = filesByLower.get(key);
      if (content !== undefined) {
        return Effect.succeed({
          type: "File",
          mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_000_000))),
          atime: Option.none(),
          birthtime: Option.none(),
          dev: 0n,
          ino: Option.some(1n),
          mode: 0o644,
          nlink: Option.some(1n),
          uid: Option.none(),
          gid: Option.none(),
          rdev: Option.none(),
          size: BigInt(Math.max(1, content.length)) as FileSystem.File.Info["size"],
          blksize: Option.none(),
          blocks: Option.none(),
        } satisfies FileSystem.File.Info);
      }
      if (dirsByLower.has(key)) {
        return Effect.succeed({
          type: "Directory",
          mtime: Option.none(),
          atime: Option.none(),
          birthtime: Option.none(),
          dev: 0n,
          ino: Option.none(),
          mode: 0o755,
          nlink: Option.none(),
          uid: Option.none(),
          gid: Option.none(),
          rdev: Option.none(),
          size: 0n as FileSystem.File.Info["size"],
          blksize: Option.none(),
          blocks: Option.none(),
        } satisfies FileSystem.File.Info);
      }
      return notFound("stat", filePath);
    },
    realPath: (filePath) =>
      filesByLower.has(filePath.toLowerCase()) || dirsByLower.has(filePath.toLowerCase())
        ? Effect.succeed(filePath)
        : notFound("realPath", filePath),
    readFileString: (filePath) => {
      const content = filesByLower.get(filePath.toLowerCase());
      return content !== undefined ? Effect.succeed(content) : notFound("readFileString", filePath);
    },
    readDirectory: (dirPath) => {
      const key = dirPath.toLowerCase();
      if (deniedDirs.has(key)) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readDirectory",
            pathOrDescriptor: dirPath,
          }),
        );
      }
      const entries = dirsByLower.get(key);
      return entries !== undefined
        ? Effect.succeed([...entries])
        : notFound("readDirectory", dirPath);
    },
    exists: (filePath) =>
      Effect.succeed(
        filesByLower.has(filePath.toLowerCase()) || dirsByLower.has(filePath.toLowerCase()),
      ),
  });
}

function makeVirtualCodexSpawner(binaries: Readonly<Record<string, VirtualCodexBinary>>) {
  const byLower = new Map(
    Object.entries(binaries).map(([exePath, spec]) => [exePath.toLowerCase(), spec]),
  );
  const invocations: Array<{
    readonly command: string;
    readonly args: ReadonlyArray<string>;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die("Expected standard command");
    }
    const args = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
    invocations.push({ command: command.command, args });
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
    const stdout = isVersion ? `${spec.versionOutput ?? ""}\n` : "";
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
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { spawner, invocations };
}

const bundledCompatibility = (version: string) =>
  Effect.succeed(
    ModelManifest.providerCompatibility(
      ModelManifest.BUNDLED_MODEL_MANIFEST,
      CODEX_DRIVER,
      version,
    ),
  );

describe("CodexExecutable", () => {
  it("parses stable and prerelease codex-cli version strings", () => {
    expect(parseCodexCliVersion("codex-cli 0.173.0-alpha.4.1\n")).toBe("0.173.0-alpha.4.1");
    expect(parseCodexCliVersion("codex-cli 0.171.0-alpha.13\n")).toBe("0.171.0-alpha.13");
    expect(parseCodexCliVersion("codex-cli 0.167.0-alpha.4.1")).toBe("0.167.0-alpha.4.1");
    expect(parseCodexCliVersion("codex-cli 0.130.0-alpha.5")).toBe("0.130.0-alpha.5");
    expect(parseCodexCliVersion("codex-cli 0.156.1")).toBe("0.156.1");
    expect(parseCodexCliVersion("codex-cli unknown")).toBeNull();
    expect(parseCodexCliVersion("not-codex 1.0.0")).toBeNull();
    expect(isDefaultCodexBinaryPath("codex")).toBe(true);
    expect(isDefaultCodexBinaryPath("CODEX.EXE")).toBe(true);
    expect(isDefaultCodexBinaryPath("C:\\custom\\codex.exe")).toBe(false);
    expect(
      parseWindowsCodexMsixPackageVersion("OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0"),
    ).toEqual([26, 1123, 13983, 0]);
  });

  it("extracts CODEX_CLI_PATH from literal, double-quoted, and inline TOML entries", () => {
    const configToml = [
      'model_reasoning_effort = "max"',
      "# CODEX_CLI_PATH = 'C:\\ignored\\codex.exe'",
      "[mcp_servers.node_repl.env]",
      "CODEX_CLI_PATH = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe' # inline comment",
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
        const configPath = `${userProfile}\\.codex\\config.toml`;
        const msixExe =
          "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
        const appDataExe = `${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin\\9e1da79431da526b\\codex.exe`;
        const fs = makeWindowsVirtualFs({
          files: {
            [configPath]: `[mcp_servers.node_repl.env]\nCODEX_CLI_PATH = '${msixExe}'\n`,
            [msixExe]: "msix-binary",
            [appDataExe]: "appdata-binary",
          },
          directories: {
            [`${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin`]: ["9e1da79431da526b"],
          },
          permissionDeniedDirs: ["C:\\Program Files\\WindowsApps"],
        });
        const { spawner } = makeVirtualCodexSpawner({
          [msixExe]: { versionOutput: "codex-cli 0.171.0-alpha.13" },
          [appDataExe]: { versionOutput: "codex-cli 0.167.0-alpha.4.1" },
        });
        let appxLookups = 0;

        const discovered = yield* resolveLocalCodexExecutable({
          platform: "win32",
          environment: {
            PATH: "",
            USERPROFILE: userProfile,
            LOCALAPPDATA: `${userProfile}\\AppData\\Local`,
            ProgramFiles: "C:\\Program Files",
          },
          compatibility: bundledCompatibility,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(WindowsAppxInstallLocations, () =>
            Effect.sync(() => {
              appxLookups += 1;
              return [];
            }),
          ),
        );

        expect(discovered).toMatchObject({
          executablePath: msixExe,
          version: "0.171.0-alpha.13",
        });
        expect(appxLookups).toBe(0);
      }),
  );

  it.effect(
    "finds the registered Store CLI when WindowsApps is unreadable or contains only an obsolete package and caches Appx lookups",
    () =>
      Effect.gen(function* () {
        const userProfile = "C:\\Users\\tester";
        const msixRoot = "D:\\应用\\WindowsApps\\OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0";
        const msixExe = `${msixRoot}\\app\\resources\\codex.exe`;
        const { spawner } = makeVirtualCodexSpawner({
          [msixExe]: { versionOutput: "codex-cli 0.173.0-alpha.4.1" },
        });

        const windowsApps = "C:\\Program Files\\WindowsApps";
        const appxCache = new Map<string, WindowsAppxLocationsCacheEntry>();
        let appxCalls = 0;
        for (const readable of [false, true]) {
          const fs = makeWindowsVirtualFs({
            files: { [msixExe]: "msix-binary" },
            directories: { [windowsApps]: ["OpenAI.Codex_25.100.1.0_x64__2p2nqsd0c76g0"] },
            permissionDeniedDirs: readable ? [] : [windowsApps],
          });
          const discovered = yield* resolveLocalCodexExecutable({
            platform: "win32",
            environment: {
              PATH: "",
              USERPROFILE: userProfile,
              ProgramFiles: "C:\\Program Files",
            },
            appxCache,
            compatibility: bundledCompatibility,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(WindowsAppxInstallLocations, () =>
              Effect.sync(() => {
                appxCalls += 1;
                return [msixRoot];
              }),
            ),
          );

          expect(discovered).toMatchObject({
            executablePath: msixExe,
            version: "0.173.0-alpha.4.1",
          });
        }
        expect(appxCalls).toBe(1);
      }),
  );

  it.effect(
    "picks the highest compatible AppData Codex and skips broken 0.130.0 and failing app-server",
    () =>
      Effect.gen(function* () {
        const userProfile = "C:\\Users\\tester";
        const binRoot = `${userProfile}\\AppData\\Local\\OpenAI\\Codex\\bin`;
        const brokenRootExe = `${binRoot}\\codex.exe`;
        const olderCompatibleExe = `${binRoot}\\1111aaaa\\codex.exe`;
        const newestCompatibleExe = `${binRoot}\\9e1da79431da526b\\codex.exe`;
        const crashingNewerExe = `${binRoot}\\ffffffff\\codex.exe`;
        const brokenPathExe = "C:\\old-path\\codex.exe";

        const fs = makeWindowsVirtualFs({
          files: {
            [brokenPathExe]: "old-path-binary",
            [brokenRootExe]: "broken-binary",
            [olderCompatibleExe]: "older-binary",
            [newestCompatibleExe]: "newest-binary",
            [crashingNewerExe]: "crashing-binary",
          },
          directories: {
            "C:\\old-path": ["codex.exe"],
            [binRoot]: ["codex.exe", "1111aaaa", "9e1da79431da526b", "ffffffff"],
          },
          permissionDeniedDirs: ["C:\\Program Files\\WindowsApps"],
        });
        const { spawner } = makeVirtualCodexSpawner({
          [brokenPathExe]: { versionOutput: "codex-cli 0.130.0-alpha.5" },
          [brokenRootExe]: { versionOutput: "codex-cli 0.130.0-alpha.5" },
          [olderCompatibleExe]: { versionOutput: "codex-cli 0.160.0-alpha.1" },
          [newestCompatibleExe]: { versionOutput: "codex-cli 0.167.0-alpha.4.1" },
          [crashingNewerExe]: {
            versionOutput: "codex-cli 0.172.0-alpha.1",
            appServerExitCode: 2,
          },
        });

        const discovered = yield* resolveLocalCodexExecutable({
          platform: "win32",
          environment: {
            PATH: "C:\\old-path",
            PATHEXT: ".EXE",
            USERPROFILE: userProfile,
            LOCALAPPDATA: `${userProfile}\\AppData\\Local`,
            ProgramFiles: "C:\\Program Files",
          },
          compatibility: bundledCompatibility,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
        );

        expect(discovered).toMatchObject({
          executablePath: newestCompatibleExe,
          version: "0.167.0-alpha.4.1",
        });
      }),
  );

  it.effect("sorts readable WindowsApps MSIX packages by package version descending", () =>
    Effect.gen(function* () {
      const olderMsix =
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
      const newerMsix =
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
      const fs = makeWindowsVirtualFs({
        files: {
          [olderMsix]: "older-msix",
          [newerMsix]: "newer-msix",
        },
        directories: {
          "C:\\Program Files\\WindowsApps": [
            "OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0",
            "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
            "Microsoft.WindowsTerminal_1.0.0.0_x64__8wekyb3d8bbwe",
          ],
        },
      });
      const { spawner } = makeVirtualCodexSpawner({
        [olderMsix]: { versionOutput: "codex-cli 0.165.0-alpha.1" },
        [newerMsix]: { versionOutput: "codex-cli 0.171.0-alpha.13" },
      });

      const discovered = yield* resolveLocalCodexExecutable({
        platform: "win32",
        environment: {
          PATH: "",
          ProgramFiles: "C:\\Program Files",
        },
        compatibility: bundledCompatibility,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
      );

      expect(discovered).toMatchObject({
        executablePath: newerMsix,
        version: "0.171.0-alpha.13",
      });
    }),
  );

  it.effect("evicts missing cached MSIX executable paths and re-resolves after Store update", () =>
    Effect.gen(function* () {
      const oldMsixRoot =
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0";
      const newMsixRoot =
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0";
      const oldMsixExe = `${oldMsixRoot}\\app\\resources\\codex.exe`;
      const newMsixExe = `${newMsixRoot}\\app\\resources\\codex.exe`;
      const cache = new Map<string, LocalCodexProbeCacheEntry>();

      const { spawner } = makeVirtualCodexSpawner({
        [oldMsixExe]: { versionOutput: "codex-cli 0.165.0-alpha.1" },
        [newMsixExe]: { versionOutput: "codex-cli 0.171.0-alpha.13" },
      });

      const fsBeforeUpdate = makeWindowsVirtualFs({
        files: { [oldMsixExe]: "old-msix-binary" },
        directories: {
          "C:\\Program Files\\WindowsApps": ["OpenAI.Codex_26.801.1000.0_x64__2p2nqsd0c76g0"],
        },
      });
      const first = yield* resolveLocalCodexExecutable({
        platform: "win32",
        environment: { PATH: "", ProgramFiles: "C:\\Program Files" },
        cache,
        compatibility: bundledCompatibility,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fsBeforeUpdate),
        Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
      );
      expect(first?.executablePath).toBe(oldMsixExe);
      expect(cache.has(oldMsixExe)).toBe(true);

      // Simulate Microsoft Store removing oldMsixExe and installing newMsixExe while config.toml still mentions oldMsixExe.
      const userProfile = "C:\\Users\\tester";
      const fsAfterUpdate = makeWindowsVirtualFs({
        files: {
          [`${userProfile}\\.codex\\config.toml`]: `CODEX_CLI_PATH = '${oldMsixExe}'\n`,
          [newMsixExe]: "new-msix-binary",
        },
        directories: {
          "C:\\Program Files\\WindowsApps": ["OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0"],
        },
      });
      const second = yield* resolveLocalCodexExecutable({
        platform: "win32",
        environment: {
          PATH: "",
          USERPROFILE: userProfile,
          ProgramFiles: "C:\\Program Files",
        },
        cache,
        compatibility: bundledCompatibility,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fsAfterUpdate),
        Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
      );
      expect(second).toMatchObject({
        executablePath: newMsixExe,
        version: "0.171.0-alpha.13",
      });
      expect(cache.has(oldMsixExe)).toBe(false);
      expect(cache.has(newMsixExe)).toBe(true);
    }),
  );

  it.effect("retries a transient CLI probe failure without changing the executable", () =>
    Effect.gen(function* () {
      const executablePath = "D:\\Tools\\codex.exe";
      const fs = makeWindowsVirtualFs({
        files: { [executablePath]: "native-codex" },
        directories: {},
      });
      const binary = { versionOutput: "codex-cli 0.171.0", versionExitCode: 1 };
      const { spawner } = makeVirtualCodexSpawner({ [executablePath]: binary });
      const discover = resolveLocalCodexExecutable({
        platform: "win32",
        environment: { PATH: "", CODEX_CLI_PATH: executablePath },
        cache: new Map(),
        compatibility: bundledCompatibility,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
      );
      expect(yield* discover).toBeNull();
      binary.versionExitCode = 0;
      expect(yield* discover).toMatchObject({ executablePath, version: "0.171.0" });
    }),
  );

  it.effect(
    "probes multiple candidates in a tier concurrently up to 4 and picks highest version",
    () =>
      Effect.gen(function* () {
        const binRoot = "C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin";
        const entries = ["a", "b", "c", "d", "e", "f"];
        const files: Record<string, string> = {};
        for (const entry of entries) {
          files[`${binRoot}\\${entry}\\codex.exe`] = `native-${entry}`;
        }
        let active = 0;
        let peak = 0;
        const versionByDir: Record<string, string> = {
          a: "codex-cli 0.168.0",
          b: "codex-cli 0.170.0",
          c: "codex-cli 0.171.0",
          d: "codex-cli 0.169.0",
          e: "codex-cli 0.172.0",
          f: "codex-cli 0.167.0",
        };
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("expected standard");
          const isVersion = command.args[0] === "--version";
          const match = /\\bin\\([a-f])\\codex\.exe$/i.exec(command.command);
          const dirKey = match?.[1] ?? "a";
          return Effect.gen(function* () {
            active += 1;
            peak = Math.max(peak, active);
            yield* Effect.yieldNow;
            active -= 1;
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(100),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(isVersion ? `${versionByDir[dirKey]}\n` : "")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          });
        });
        const fs = makeWindowsVirtualFs({
          files,
          directories: { [binRoot]: entries },
        });
        const discovered = yield* resolveLocalCodexExecutable({
          platform: "win32",
          environment: { PATH: "", USERPROFILE: "C:\\Users\\tester" },
          cache: new Map(),
          compatibility: bundledCompatibility,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, NodePath.win32 as unknown as Path.Path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
        );
        expect(discovered).toMatchObject({
          executablePath: `${binRoot}\\e\\codex.exe`,
          version: "0.172.0",
        });
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(4);
      }),
  );
});

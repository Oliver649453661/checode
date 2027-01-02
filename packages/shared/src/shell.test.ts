// @effect-diagnostics nodeBuiltinImport:off -- The synchronous shell probe runs real commands with isolated config files.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { DesktopHostTelemetryMessage } from "@cheche/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyShellEnvironment,
  buildEnvironmentCaptureCommand,
  CommandAvailability,
  CommandResolutionCache,
  gitForWindowsBash,
  hasWindowsProcessInSnapshot,
  isCommandAvailable,
  isProcessAlive,
  makePathDirectoryListings,
  makeWindowsPathReader,
  mergePathEntries,
  mergePathValues,
  npmShimExecutable,
  PathDirectoryListings,
  pathSetupCommand,
  preferGitForWindowsBinary,
  readEnvironmentFromLoginShell,
  readEnvironmentFromWindowsShell,
  readWindowsRegistryPath,
  resolveCommandPath,
  resolveSpawnCommand,
  resolveWindowsEnvironment,
  runsGitWithoutConsole,
  SpawnExecutableResolution,
  WindowsPathRegistry,
  WindowsShellEnvironment,
  type WindowsRegistryKoffiBinding,
  XcodeGitLocation,
} from "./shell.ts";

const decodeDesktopHostMessage = Schema.decodeUnknownSync(DesktopHostTelemetryMessage);
const fakeRegKoffi = (
  handler: (root: number, valueName: string) => readonly [string | undefined, number, number?],
): WindowsRegistryKoffiBinding => ({
  load: () => ({
    func: () => ({
      async: (...args) => {
        const [root, _k, valueName, _f, typeBuf, dataBuf, bytesBuf, cb] = args as [
          number,
          string,
          string,
          number,
          Buffer,
          Buffer,
          Buffer,
          (e: Error | null, s: number) => void,
        ];
        expect(dataBuf.every((byte) => byte === 0)).toBe(true);
        const [text, regType, overrideLen] = handler(root, valueName);
        if (text === undefined) {
          cb(null, 2);
          return;
        }
        const encoded = Buffer.from(text, "utf16le");
        encoded.copy(dataBuf);
        bytesBuf.writeUInt32LE(overrideLen ?? encoded.length, 0);
        typeBuf.writeUInt32LE(regType, 0);
        cb(null, 0);
      },
    }),
  }),
});

describe("shell environment and path helpers", () => {
  effectIt.effect(
    "captures login-shell and PowerShell variables with unset guards and fallback",
    () =>
      Effect.gen(function* () {
        const probe = vi.fn(() =>
          Effect.succeed(
            "__CHECODE_ENV_PATH_START__\n/a:/b\n__CHECODE_ENV_PATH_END__\n__CHECODE_ENV_SSH_AUTH_SOCK_START__\n/tmp/s.sock\n__CHECODE_ENV_SSH_AUTH_SOCK_END__",
          ),
        );
        expect(
          yield* readEnvironmentFromLoginShell("/bin/zsh", ["PATH", "SSH_AUTH_SOCK"], probe),
        ).toEqual({ PATH: "/a:/b", SSH_AUTH_SOCK: "/tmp/s.sock" });
        expect(probe).toHaveBeenCalledWith(
          "/bin/zsh",
          ["-ilc", expect.any(String)],
          Duration.seconds(5),
        );
        expect(yield* readEnvironmentFromLoginShell("/bin/zsh", [], probe)).toEqual({});
        expect(probe).toHaveBeenCalledOnce();
        const bash = buildEnvironmentCaptureCommand("/bin/bash", ["PATH", "1DIGIT"]);
        expect(bash).toContain(
          '! \\test -R PATH 2>/dev/null && \\test -z "${PATH+x}" || printenv PATH',
        );
        expect(bash).not.toContain("\\test -R 1DIGIT");
        expect(buildEnvironmentCaptureCommand("/usr/bin/fish", ["PATH"])).toContain(
          "not set -q PATH; or printenv PATH",
        );
        expect(
          mergePathEntries(
            "/opt/homebrew/bin:/usr/bin",
            "/Users/test/.local/bin:/usr/bin",
            "darwin",
          ),
        ).toBe("/opt/homebrew/bin:/usr/bin:/Users/test/.local/bin");
        expect(
          mergePathValues(
            'C:\\npm;"C:\\Program Files\\node"',
            "c:\\npm;C:\\Windows\\System32",
            "win32",
          ),
        ).toBe("C:\\npm;C:\\Program Files\\node;C:\\Windows\\System32");

        const winExec = vi.fn((file: string) => {
          if (file === "pwsh.exe") throw new Error("ENOENT");
          return "__CHECODE_ENV_PATH_START__\r\nC:\\Tools\r\n__CHECODE_ENV_PATH_END__\r\n";
        });
        expect(
          yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...a) =>
            Effect.sync(() => Option.liftThrowable(winExec)(a[0])),
          ),
        ).toEqual({ PATH: "C:\\Tools" });
        expect(winExec).toHaveBeenNthCalledWith(2, "powershell.exe");

        const psFallback = vi.fn(() =>
          Effect.succeedSome(
            "__CHECODE_ENV_PATH_START__\nC:\\PowerShell\n__CHECODE_ENV_PATH_END__\n",
          ),
        );
        expect(
          yield* readEnvironmentFromWindowsShell(["PATH"], {}, psFallback).pipe(
            Effect.provideService(WindowsPathRegistry, async () => [
              { value: "C:\\Tools;%ROOT%", expand: false },
              { value: "C:\\100%;%root%\\Jürgen\\bin;%missing%", expand: true },
            ]),
            Effect.provideService(HostProcess.Environment, {
              Path: "C:\\Inherited",
              Root: "C:\\Users",
            }),
          ),
        ).toEqual({
          PATH: "C:\\Inherited;C:\\Tools;%ROOT%;C:\\100%;C:\\Users\\Jürgen\\bin;%missing%",
        });
        expect(psFallback).not.toHaveBeenCalled();
      }),
  );

  effectIt.effect.each([
    ["denied", () => Promise.reject(new Error("Access denied")), {}],
    ["hanging", () => new Promise<never>(() => {}), {}],
    ["profile load", async () => [{ value: "C:\\Registry", expand: false }], { loadProfile: true }],
  ] as const)("falls back to PowerShell when registry read is %s", ([_name, read, opts]) =>
    Effect.gen(function* () {
      const exec = vi.fn(() =>
        Effect.succeedSome("__CHECODE_ENV_PATH_START__\nC:\\PS\n__CHECODE_ENV_PATH_END__\n"),
      );
      const f = yield* readEnvironmentFromWindowsShell(["PATH"], opts, exec).pipe(
        Effect.provideService(WindowsPathRegistry, read),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(f)).toEqual({ PATH: "C:\\PS" });
      expect(exec).toHaveBeenCalledOnce();
    }),
  );

  effectIt.effect(
    "decodes Windows registry PATH via koffi, caches binding, expands new vars, and rejects bad byteLength",
    () =>
      Effect.gen(function* () {
        let loads = 0;
        const koffi = fakeRegKoffi((root, name) =>
          name === "Path"
            ? [
                root === -0x7ffffffe ? "C:\\System\\Bin\0\0" : "%NEW_HOME%\\bin\0\0",
                root === -0x7ffffffe ? 1 : 2,
              ]
            : name === "NEW_HOME" && root === -0x7fffffff
              ? ["D:\\NewTool\0\0", 1]
              : [undefined, 1],
        );
        const reader = makeWindowsPathReader(async () => (loads++, koffi));
        expect(
          yield* readWindowsRegistryPath({ Path: "C:\\Inherited" }).pipe(
            Effect.provideService(WindowsPathRegistry, reader),
          ),
        ).toBe("C:\\Inherited;C:\\System\\Bin;D:\\NewTool\\bin");
        expect(
          yield* readWindowsRegistryPath({ Path: "C:\\Inherited" }).pipe(
            Effect.provideService(WindowsPathRegistry, reader),
          ),
        ).toBe("C:\\Inherited;C:\\System\\Bin;D:\\NewTool\\bin");
        expect(loads).toBe(1);
        for (const badLen of [3, 128 * 1024 + 2]) {
          const badReader = makeWindowsPathReader(async () =>
            fakeRegKoffi(() => ["C:\\Bin\0", 1, badLen]),
          );
          yield* Effect.promise(() =>
            expect(badReader()).rejects.toThrow("Unexpected Windows PATH encoding"),
          );
        }
      }),
  );

  it("verifies Windows EPERM against Toolhelp32 and checks live PID", () => {
    const mockBinding = (entries: ReadonlyArray<number>, endErrno = 18) => {
      let i = 0;
      return {
        DataType: FfiRs.DataType,
        load: (call: {
          readonly funcName: string;
          readonly paramsValue: ReadonlyArray<unknown>;
          readonly errno?: boolean;
        }) => {
          const reply = (value: number, errnoCode: number) =>
            call.errno ? { value, errnoCode } : value;
          if (call.funcName === "CreateToolhelp32Snapshot") {
            i = 0;
            return 1n;
          }
          if (call.funcName === "Process32FirstW" || call.funcName === "Process32NextW") {
            if (i >= entries.length) return reply(0, endErrno);
            (call.paramsValue[1] as Buffer).writeUInt32LE(entries[i++]!, 8);
            return reply(1, 0);
          }
          return 1;
        },
      } as unknown as typeof FfiRs;
    };
    const pid = process.pid + 100_000;
    using _kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    expect(
      isProcessAlive(pid, { platform: "win32", arch: "x64", binding: mockBinding([process.pid]) }),
    ).toBe(false);
    expect(
      isProcessAlive(pid, {
        platform: "win32",
        arch: "x64",
        binding: mockBinding([process.pid, pid]),
      }),
    ).toBe(true);
    expect(
      isProcessAlive(pid, {
        platform: "win32",
        arch: "x64",
        binding: mockBinding([process.pid], 5),
      }),
    ).toBe(true);
    expect(isProcessAlive(pid, { platform: "win32", arch: "x64", binding: null })).toBe(true);
    expect(
      isProcessAlive(pid, { platform: "linux", arch: "x64", binding: mockBinding([process.pid]) }),
    ).toBe(true);
    if (
      HostProcess.Platform.defaultValue() === "win32" &&
      ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue())
    ) {
      expect([
        hasWindowsProcessInSnapshot(process.pid),
        hasWindowsProcessInSnapshot(999_999_999),
      ]).toEqual([true, false]);
    }
  });
});

effectIt.layer(NodeServices.layer)("command resolution and spawn safety", (it) => {
  it.effect(
    "caches PATH listings with 8.3 alias fallback and preserves PATH/PATHEXT precedence",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const d1 = yield* fs.makeTempDirectoryScoped();
        const d2 = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(d1, "cursor.CMD"), "");
        yield* fs.writeFileString(path.join(d1, "MyToolLongName.cmd"), "");
        yield* fs.writeFileString(path.join(d2, "cursor.EXE"), "");
        const AGED = 4_102_444_800;
        yield* fs.utimes(d1, AGED, AGED);
        yield* fs.utimes(d2, AGED, AGED);
        yield* TestClock.setTime((AGED + 60) * 1000);
        const env = { PATH: `${d1};${d2}`, PATHEXT: ".EXE;.CMD" };
        const alias = path.join(d1, "MYTOOL~1.CMD");
        const listed: string[] = [];
        yield* Effect.gen(function* () {
          expect(yield* resolveCommandPath("cursor", { env })).toBe(path.join(d1, "cursor.CMD"));
          expect(yield* isCommandAvailable("absent", { env })).toBe(false);
          expect(yield* resolveCommandPath("MYTOOL~1", { env })).toBe(alias);
          expect(listed).toEqual([d1, d2]);
          yield* fs.writeFileString(path.join(d2, "late.EXE"), "");
          yield* fs.utimes(d2, AGED + 30, AGED + 30);
          expect(yield* resolveCommandPath("late", { env })).toBe(path.join(d2, "late.EXE"));
          expect(listed).toEqual([d1, d2, d2]);
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (f) => fs.stat(f === alias ? path.join(d1, "MyToolLongName.cmd") : f),
            readDirectory: (dir, opts) => (listed.push(dir), fs.readDirectory(dir, opts)),
          }),
        );

        const fixture = NodePath.join(d1, "tool.EXE");
        yield* fs.writeFileString(fixture, "");
        const stat = yield* Effect.promise(() => NodeFS.promises.stat(fixture));
        const files = new Set<string>();
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (c) => {
          if (!files.has(String(c))) throw new Error("ENOENT");
          return stat;
        });
        const lookup = resolveSpawnCommand("tool", ["status"], {
          env: { PATH: "C:\\first;C:\\later", PATHEXT: ".EXE;.CMD" },
        });
        expect((yield* lookup).command).toBe("tool");
        files.add("C:\\first\\tool.CMD");
        files.add("C:\\first\\tool.EXE");
        expect(yield* lookup).toEqual({
          command: "C:\\first\\tool.EXE",
          args: ["status"],
          shell: false,
        });
        files.delete("C:\\first\\tool.EXE");
        expect(
          yield* Effect.promise(async () =>
            SpawnExecutableResolution.defaultValue()("tool", "win32", {
              PATH: "C:\\first;C:\\later",
              PATHEXT: ".EXE;.CMD",
            }),
          ),
        ).toBe("C:\\first\\tool.CMD");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
      ),
  );

  it.effect(
    "escapes cmd.exe shims safely, never falls back to shell for unresolved commands, and runs .js via real node.exe",
    () =>
      Effect.gen(function* () {
        const direct = yield* resolveSpawnCommand("node.exe", ["a.js", "hello & goodbye"], {
          env: { PATH: "", PATHEXT: ".EXE;.CMD" },
        });
        expect(direct).toEqual({
          command: "node.exe",
          args: ["a.js", "hello & goodbye"],
          shell: false,
        });
        const unresolved = yield* resolveSpawnCommand("missing & calc", ["unsafe & value"], {
          env: { PATH: "", PATHEXT: ".EXE;.CMD" },
        });
        expect(unresolved).toEqual({
          command: "missing & calc",
          args: ["unsafe & value"],
          shell: false,
        });

        const shim = yield* resolveSpawnCommand(
          "vp",
          [
            "run",
            "value & calc",
            "%PATH%",
            'quote"value',
            "C:\\dir with space\\",
            'slash\\"quote',
            "x|y<z>^",
          ],
          { env: { PATH: "", PATHEXT: ".EXE;.CMD" } },
        ).pipe(
          Effect.provideService(
            SpawnExecutableResolution,
            () => "C:\\Program Files\\npm & tools\\vp.cmd",
          ),
        );
        expect(shim).toEqual({
          command: [
            String.raw`^"C:\Program^ Files\npm^ ^&^ tools\vp.cmd^"`,
            String.raw`^"run^"`,
            String.raw`^"value^ ^&^ calc^"`,
            String.raw`^"^%PATH^%^"`,
            String.raw`^"quote\^"value^"`,
            String.raw`^"C:\dir^ with^ space\\^"`,
            String.raw`^"slash\\\^"quote^"`,
            String.raw`^"x^|y^<z^>^^^"`,
          ].join(" "),
          args: [],
          shell: true,
        });

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-node-exe-" });
        const shimDir = path.join(root, "shim");
        const realDir = path.join(root, "real");
        yield* fs.makeDirectory(shimDir, { recursive: true });
        yield* fs.makeDirectory(realDir, { recursive: true });
        const script = path.join(root, "entry.js");
        yield* fs.writeFileString(script, "console.log('ok');\n");
        yield* fs.writeFileString(path.join(shimDir, "node.cmd"), "@echo off\r\n");
        const realNode = path.join(realDir, "node.exe");
        yield* fs.writeFileString(realNode, "MZ");
        expect(
          yield* resolveSpawnCommand(script, ["--version"], {
            env: { PATH: `${shimDir};${realDir}`, PATHEXT: ".CMD;.EXE" },
          }),
        ).toEqual({ command: realNode, args: [script, "--version"], shell: false });
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      ),
  );

  it.effect(
    "resolves macOS xcrun git once, skips Homebrew/Linux, and loads Windows profile when node is absent",
    () =>
      Effect.gen(function* () {
        const XCODE = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";
        let calls = 0;
        const mac = resolveSpawnCommand("git", ["status"], { env: { PATH: "/fake/bin" } }).pipe(
          Effect.map((r) => r.command),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(SpawnExecutableResolution, (c) =>
            c === "git" ? "/usr/bin/git" : c === XCODE ? XCODE : undefined,
          ),
          Effect.provideService(XcodeGitLocation, async () => (calls++, XCODE)),
        );
        expect([yield* mac, yield* mac, calls]).toEqual([XCODE, XCODE, 1]);
        expect(
          yield* resolveSpawnCommand("git", ["status"], { env: { PATH: "/fake/bin" } }).pipe(
            Effect.map((r) => r.command),
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(SpawnExecutableResolution, (c) =>
              c === "git" ? "/opt/homebrew/bin/git" : undefined,
            ),
            Effect.provideService(XcodeGitLocation, () => XCODE),
          ),
        ).toBe("git");

        const readEnv = vi.fn((_n: ReadonlyArray<string>, o?: { loadProfile?: boolean }) =>
          o?.loadProfile
            ? { PATH: "C:\\Profile\\Node;C:\\Windows\\System32", FNM_DIR: "C:\\fnm" }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
        );
        const env = yield* resolveWindowsEnvironment({
          PATH: "C:\\Windows\\System32",
          APPDATA: "C:\\A",
          LOCALAPPDATA: "C:\\L",
          USERPROFILE: "C:\\U",
        }).pipe(
          Effect.provideService(WindowsShellEnvironment, (...a) =>
            Effect.sync(() => readEnv(...a)),
          ),
          Effect.provideService(CommandAvailability, () => Effect.succeed(false)),
        );
        expect(env.FNM_DIR).toBe("C:\\fnm");
        expect(
          env.PATH?.startsWith("C:\\Profile\\Node;C:\\Windows\\System32;C:\\Shell\\Bin;"),
        ).toBe(true);
        expect(readEnv).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
  );
});

describe("Git for Windows, npm shims, desktop env updates, and pathSetupCommand", () => {
  const git = "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe";
  const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
  const shim = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
    "",
  ].join("\r\n");

  it("checks console suppression, binary preference, Git Bash lookup, and pure npm shims", () => {
    for (const [args, expected] of [
      [["rev-parse", "--git-path", "index"], true],
      [["-C", "C:\\repo", "commit", "-m", "msg"], false],
      [["config", "--get", "--edit"], false],
      [["cat-file", "--filters", "HEAD:README.md"], false],
      [["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "HEAD^{tree}"], false],
    ] as const) {
      expect(runsGitWithoutConsole("win32", git, args)).toBe(expected);
    }
    expect(runsGitWithoutConsole("linux", git, ["rev-parse", "--show-toplevel"])).toBe(false);
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.EXE",
        {},
        (p) => p.includes("ucrt64") || p.includes("mingw64"),
      ),
    ).toBe(git);
    expect(gitForWindowsBash("C:\\Program Files\\Git\\cmd\\git.exe", (p) => p === bash)).toBe(bash);
    const exe = "C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe";
    expect(
      npmShimExecutable(
        "C:\\npm\\opencode.CMD",
        () => shim,
        (p) => p === exe,
      ),
    ).toBe(exe);
    expect(
      npmShimExecutable(
        "C:\\npm\\opencode.cmd",
        () => shim.replace("SETLOCAL", "SETLOCAL\r\nSET X=1"),
        (p) => p === exe,
      ),
    ).toBeUndefined();
    expect(
      npmShimExecutable(
        "C:\\npm\\opencode.cmd",
        () => shim.replace("opencode.exe", "opencode.js"),
        () => true,
      ),
    ).toBeUndefined();
  });

  it.each(["win32", "linux"] as const)(
    "applies desktop shellEnvironment updates with %s PATH semantics",
    (platform) => {
      const msg = decodeDesktopHostMessage({
        version: 1,
        type: "shellEnvironment",
        discovered: true,
        platform,
        environment: {
          PATH: "C:\\fresh",
          FNM_DIR: null,
          __MISE_DIFF: null,
          SSH_AUTH_SOCK: "/current.sock",
          NODE_OPTIONS: "--bad",
        },
      });
      if (msg.type !== "shellEnvironment") throw new Error("expected shellEnvironment");
      const env: NodeJS.ProcessEnv = {
        Path: "C:\\stale",
        FNM_DIR: "stale",
        __MISE_DIFF: "stale",
        UNRELATED: "keep",
      };
      applyShellEnvironment(env, msg.environment, platform);
      expect(env).toEqual({
        PATH: "C:\\fresh",
        ...(platform === "win32" ? {} : { Path: "C:\\stale" }),
        SSH_AUTH_SOCK: "/current.sock",
        UNRELATED: "keep",
      });
    },
  );

  it.each([
    [
      "/home/theo/.local/bin",
      "/bin/bash",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/home/theo/.local/bin"' >> ~/.bashrc`,
    ],
    [
      "/Users/theo/.local/bin",
      "/usr/bin/fish",
      "linux",
      `mkdir -p ~/.config/fish && printf '\\n%s\\n' 'fish_add_path --append --path $HOME/.local/bin' >> ~/.config/fish/config.fish`,
    ],
    ["C:\\Users\\theo\\.local\\bin", "pwsh", "win32", undefined],
    ["/Users/theo/it's here", "/bin/zsh", "darwin", undefined],
  ] as const)("pathSetupCommand(%s, %s, %s)", (dir, shell, platform, expected) => {
    expect(pathSetupCommand({ directory: dir, home: "/Users/theo", shell, platform })).toBe(
      expected,
    );
  });
});

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "./HostProcess.ts";
import { afterAll, describe, expect, it } from "@effect/vitest";
import {
  DataHomeError,
  applyDataHomeTempEnvironment,
  assertValidDataRoot,
  deriveExeDataRoot,
  expandCheHomePath,
  extractWindowsDriveLetter,
  isNonSystemWindowsDrivePath,
  pruneCompileCacheDirectory,
  resolveConfiguredCheDataHomeEnv,
  resolveDataHome,
  resolveDefaultCheBaseDir,
  resolveManagedProviderExecutable,
  resolveWindowsServiceDir,
  withInAppProviderEnvironment,
} from "./DataHome.ts";
import { parseCmdShimJsEntry, resolveCliLaunch } from "./SpawnCli.ts";
import { windowsSystem32Path } from "./windowsSystem.ts";
import { readWindowsPortableLayout } from "./WindowsPortableLayout.ts";

const sandboxRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-datahome-test-"));

afterAll(() => {
  NodeFS.rmSync(sandboxRoot, { recursive: true, force: true });
});

describe("DataHome & Zero-C-Drive routing", () => {
  it("uses CHECODE_DATA_HOME and materializes full in-app layout", () => {
    const customRoot = NodePath.join(sandboxRoot, "custom-home");
    const layout = resolveDataHome({
      env: { CHECODE_DATA_HOME: customRoot },
      platform: "linux",
    });
    expect(layout.root).toBe(NodePath.resolve(customRoot));
    expect(layout.resolvedBy).toBe("env");
    expect(NodeFS.existsSync(layout.userdata)).toBe(true);
    expect(NodeFS.existsSync(layout.worktrees)).toBe(true);
    expect(NodeFS.existsSync(layout.providers)).toBe(true);
    expect(NodeFS.existsSync(layout.tmp)).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(layout.root, "location.json"))).toBe(true);
  });

  it("accepts CHECODE_HOME alias", () => {
    const aliasRoot = NodePath.join(sandboxRoot, "alias-home");
    const layout = resolveDataHome({
      env: { CHECODE_HOME: aliasRoot },
      platform: "linux",
    });
    expect(layout.root).toBe(NodePath.resolve(aliasRoot));
    expect(layout.resolvedBy).toBe("env");
  });

  it("strictly rejects C:, A:, B:, drive-less paths, and subst/junction links to C: on Windows", () => {
    const badSamples = [
      "C:\\Checode",
      "c:\\Users\\test\\Checode",
      "\\\\localhost\\c$\\Checode",
      "A:\\Checode",
      "B:\\Checode",
      "\\Checode",
      "relative\\Checode",
    ];
    for (const bad of badSamples) {
      expect(() => assertValidDataRoot(bad, { platform: "win32" })).toThrow(DataHomeError);
    }
    expect(extractWindowsDriveLetter("D:\\Checode")).toBe("D");
    expect(extractWindowsDriveLetter("\\\\?\\e:\\Checode")).toBe("E");
    expect(extractWindowsDriveLetter("\\\\localhost\\d$\\Checode")).toBe("D");

    expect(() =>
      assertValidDataRoot("D:\\ChecodeLink", {
        platform: "win32",
        realpath: () => "C:\\Users\\RealTarget",
      }),
    ).toThrow(DataHomeError);
  });

  it("derives parent <Drive>:\\Checode from <Drive>:\\Checode\\app so app updates never overwrite userdata", () => {
    const fixed = new Set(["D", "E"]);
    expect(deriveExeDataRoot("D:\\Checode\\app", fixed)).toBe("D:\\Checode");
    expect(deriveExeDataRoot("E:\\CustomInstall", fixed)).toBe("E:\\Checode");
    expect(deriveExeDataRoot("C:\\Program Files\\CheCode", fixed)).toBeUndefined();
    expect(deriveExeDataRoot("G:\\CloudStream\\Checode\\app", fixed)).toBeUndefined();
  });

  it.skipIf(NodePath.sep !== "\\" || !isNonSystemWindowsDrivePath(sandboxRoot))(
    "reopens user and machine portable data through both default startup paths",
    () => {
      const account = NodeChildProcess.execFileSync(
        windowsSystem32Path(process.env, "whoami.exe"),
        ["/user", "/fo", "csv", "/nh"],
        { encoding: "utf8", windowsHide: true },
      );
      const sid = /"(S-1-[\d-]+)"\s*$/i.exec(account)?.[1];
      expect(sid).toBeDefined();
      for (const scope of [`user:${sid}`, "all"]) {
        const installRoot = NodePath.join(sandboxRoot, scope === "all" ? "machine" : "personal");
        const data =
          scope === "all"
            ? NodePath.join(installRoot, "data", sid!)
            : NodePath.join(installRoot, "data");
        const exeDir = NodePath.join(installRoot, "app");
        NodeFS.mkdirSync(exeDir, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(data, "userdata"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(installRoot, ".checode-layout"), scope);
        const options = {
          platform: "win32" as const,
          env: {},
          exeDir,
          homeDirectory: NodePath.join(sandboxRoot, "profile"),
          locatorFile: NodePath.join(installRoot, "profile", "locator.json"),
          probeDrives: () => [{ letter: extractWindowsDriveLetter(installRoot)!, freeBytes: 1 }],
          readLocationMarker: () => undefined,
        };
        expect(resolveDefaultCheBaseDir({ ...options, persistMarker: false })).toBe(data);
        expect(NodeFS.existsSync(options.locatorFile)).toBe(false);
        expect(resolveDataHome(options).root).toBe(data);
        expect(JSON.parse(NodeFS.readFileSync(options.locatorFile, "utf8")).root).toBe(data);
        expect(NodeFS.existsSync(NodePath.join(installRoot, "userdata"))).toBe(false);
        NodeFS.writeFileSync(NodePath.join(installRoot, ".checode-layout"), "user:S-1-5-1");
        expect(() => resolveDefaultCheBaseDir(options)).toThrow(/another Windows account/);
        expect(() => resolveDataHome(options)).toThrow(/another Windows account/);
        const otherHome = NodePath.join(installRoot, "restored-copy");
        NodeFS.mkdirSync(otherHome);
        NodeFS.writeFileSync(
          options.locatorFile,
          JSON.stringify({ schemaVersion: 1, root: otherHome }),
        );
        expect(resolveDefaultCheBaseDir({ ...options, persistMarker: false })).toBe(otherHome);
      }
    },
  );

  it("respects portable scope receipts and requires provisioned directories", () => {
    const root = NodePath.join(sandboxRoot, "portable-scope");
    const app = NodePath.join(root, "app");
    const data = NodePath.join(root, "data");
    const receipt = NodePath.join(root, ".checode-layout");
    const sid = "S-1-5-21-1-2-3-1001";
    const inspect = () => readWindowsPortableLayout(root, () => sid);
    NodeFS.mkdirSync(app, { recursive: true });
    expect(inspect()).toBeUndefined();
    NodeFS.writeFileSync(receipt, "broken");
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/invalid/i) });
    NodeFS.writeFileSync(receipt, "user:S-1-5-21-1-2-3-1002");
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/another Windows account/) });
    NodeFS.writeFileSync(receipt, "all");
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/missing or linked/) });
    NodeFS.mkdirSync(data);
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/missing or linked/) });
    const external = NodePath.join(root, "external");
    const account = NodePath.join(data, sid);
    NodeFS.mkdirSync(external);
    NodeFS.symlinkSync(external, account, "junction");
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/missing or linked/) });
    NodeFS.unlinkSync(account);
    NodeFS.mkdirSync(account);
    expect(inspect()).toEqual({ dataRoot: account });
    NodeFS.writeFileSync(NodePath.join(app, "checode-install-scope"), `user:${sid}`);
    expect(inspect()).toMatchObject({ error: expect.stringMatching(/disagree/) });
  });

  it("prefers an existing flat binding and skips other accounts during standalone drive discovery", () => {
    const opts = {
      platform: "win32" as const,
      env: {},
      homeDirectory: "C:\\Users\\Fixture",
      exeDir: "C:\\tools",
      probeDrives: () => [
        { letter: "D", freeBytes: 1000 },
        { letter: "E", freeBytes: 20 },
      ],
      readLocationMarker: () => undefined,
      isDriveMounted: () => true,
      persistMarker: false,
      readPortableLayout: (root: string) =>
        root.startsWith("D:") ? { error: "Other account" } : { dataRoot: "E:\\Checode\\data" },
    };
    expect(resolveDefaultCheBaseDir(opts)).toBe("E:\\Checode\\data");
    expect(
      resolveDefaultCheBaseDir({
        ...opts,
        readLocationMarker: (letter) => (letter === "D" ? {} : undefined),
      }),
    ).toBe("D:\\Checode");
    expect(() => resolveDefaultCheBaseDir({ ...opts, exeDir: "D:\\Checode\\app" })).toThrow(
      "Other account",
    );
    expect(
      resolveDefaultCheBaseDir({
        ...opts,
        readPortableLayout: (root) =>
          root.startsWith("D:") ? { error: "Other account" } : undefined,
      }),
    ).toBe("E:\\Checode");
    expect(
      resolveDefaultCheBaseDir({
        ...opts,
        env: { CHECODE_DATA_HOME: "F:\\explicit" },
        isDriveMounted: () => true,
      }),
    ).toBe("F:\\explicit");
  });

  it("auto-selects largest non-C fixed data drive on Windows when home is on C: and routes ~/.che to it", () => {
    const baseDir = resolveDefaultCheBaseDir({
      homeDirectory: "C:\\Users\\Alice",
      platform: "win32",
      env: {},
      exeDir: "C:\\Program Files\\CheCode",
      probeDrives: () => [
        { letter: "D", freeBytes: 80 * 1024 * 1024 * 1024 },
        { letter: "E", freeBytes: 240 * 1024 * 1024 * 1024 },
      ],
      readLocationMarker: () => undefined,
      readPortableLayout: () => undefined,
      isDriveMounted: () => true,
      persistMarker: false,
    });
    expect(baseDir).toBe("E:\\Checode");
    expect(
      expandCheHomePath("~/.che/accounts/claude/work", "C:\\Users\\Alice", {
        baseDir,
        platform: "win32",
      }),
    ).toBe("E:\\Checode\\accounts\\claude\\work");
  });

  it("resolves in-app managed CLI executables from <baseDir>/providers/setup.json", () => {
    const fakeBase = NodePath.join(sandboxRoot, "in-app-providers");
    const verDir = NodePath.join(
      fakeBase,
      "providers",
      "bin",
      "opencode",
      "versions",
      "1.19.6",
      "package",
      "bin",
    );
    NodeFS.mkdirSync(verDir, { recursive: true });
    const binFile = NodePath.join(verDir, "opencode");
    NodeFS.writeFileSync(binFile, "#!/bin/sh\n", "utf8");
    NodeFS.writeFileSync(
      NodePath.join(fakeBase, "providers", "setup.json"),
      JSON.stringify({
        opencode: { version: "1.19.6", sha256: "abc", installedAt: "2026-01-01T00:00:00Z" },
      }),
      "utf8",
    );
    expect(resolveManagedProviderExecutable(fakeBase, "opencode")).toBe(binFile);
  });

  it("resolves unified DataHome env priority CHECODE_DATA_HOME > CHECODE_HOME > CHE_HOME", () => {
    expect(
      resolveConfiguredCheDataHomeEnv({
        CHECODE_DATA_HOME: "  /data/primary  ",
        CHECODE_HOME: "/data/secondary",
        CHE_HOME: "/data/legacy",
      }),
    ).toBe("/data/primary");
    expect(
      resolveConfiguredCheDataHomeEnv({
        CHECODE_DATA_HOME: "   ",
        CHECODE_HOME: "/data/secondary",
        CHE_HOME: "/data/legacy",
      }),
    ).toBe("/data/secondary");
    expect(
      resolveConfiguredCheDataHomeEnv({
        CHE_HOME: "/data/legacy",
      }),
    ).toBe("/data/legacy");

    const cheAliasRoot = NodePath.join(sandboxRoot, "che-home-alias");
    const layout = resolveDataHome({
      env: { CHE_HOME: cheAliasRoot },
      platform: "linux",
    });
    expect(layout.root).toBe(NodePath.resolve(cheAliasRoot));
    expect(layout.resolvedBy).toBe("env");
  });

  it("resolves identical sticky DataHome across Desktop and standalone CLI regardless of free space or exeDir", () => {
    const markers: Record<string, { createdAt?: string }> = {
      D: { createdAt: "2026-03-01T00:00:00.000Z" },
      E: { createdAt: "2026-06-01T00:00:00.000Z" },
    };
    const cliResolved = resolveDefaultCheBaseDir({
      homeDirectory: "C:\\Users\\Alice",
      platform: "win32",
      env: {},
      exeDir: "C:\\Program Files\\CheCode",
      probeDrives: () => [
        { letter: "D", freeBytes: 10 * 1024 * 1024 * 1024 },
        { letter: "E", freeBytes: 900 * 1024 * 1024 * 1024 },
      ],
      readLocationMarker: (letter) => markers[letter],
      isDriveMounted: () => true,
      persistMarker: false,
    });
    const desktopOnDriveEResolved = resolveDefaultCheBaseDir({
      homeDirectory: "C:\\Users\\Alice",
      platform: "win32",
      env: {},
      exeDir: "E:\\Checode\\app",
      probeDrives: () => [
        { letter: "D", freeBytes: 10 * 1024 * 1024 * 1024 },
        { letter: "E", freeBytes: 900 * 1024 * 1024 * 1024 },
      ],
      readLocationMarker: (letter) => markers[letter],
      isDriveMounted: () => true,
      persistMarker: false,
    });
    expect(cliResolved).toBe("D:\\Checode");
    expect(desktopOnDriveEResolved).toBe("D:\\Checode");
  });

  // A real Windows data-home fixture must live on a non-system drive.
  it.runIf(
    HostProcess.Platform.defaultValue() === "win32" && isNonSystemWindowsDrivePath(sandboxRoot),
  )("honors the saved root during read-only startup", () => {
    const homeDirectory = NodePath.join(sandboxRoot, "startup-profile");
    const locatorFile = NodePath.join(homeDirectory, ".che", "locator.json");
    const savedRoot = NodePath.join(sandboxRoot, "saved-root");
    NodeFS.mkdirSync(savedRoot);
    NodeFS.mkdirSync(NodePath.dirname(locatorFile), { recursive: true });
    const record = JSON.stringify({ schemaVersion: 1, root: savedRoot });
    NodeFS.writeFileSync(locatorFile, record);
    const options = { homeDirectory, platform: "win32", env: {}, persistMarker: false } as const;

    expect(resolveDefaultCheBaseDir({ ...options, isDriveMounted: () => true })).toBe(savedRoot);
    expect(() => resolveDefaultCheBaseDir({ ...options, isDriveMounted: () => false })).toThrow(
      /offline or disconnected/i,
    );
    expect(NodeFS.readFileSync(locatorFile, "utf8")).toBe(record);
    NodeFS.renameSync(savedRoot, savedRoot + "-moved");
    for (const persistMarker of [true, false]) {
      expect(() => resolveDefaultCheBaseDir({ ...options, persistMarker })).toThrow(
        /saved.*missing/i,
      );
    }
    expect(NodeFS.existsSync(savedRoot)).toBe(false);
  });

  it("requires a recorded data directory to exist but allows a new explicit root", () => {
    const parent = NodePath.join(sandboxRoot, "relocation");
    const root = NodePath.join(parent, "data");
    const locatorFile = NodePath.join(parent, "locator.json");
    NodeFS.mkdirSync(root, { recursive: true });
    NodeFS.writeFileSync(locatorFile, JSON.stringify({ schemaVersion: 1, root }));
    const options = { platform: "linux", locatorFile, env: {} } as const;
    expect(resolveDataHome(options).root).toBe(root);
    NodeFS.renameSync(root, root + "-moved");
    expect(() => resolveDataHome(options)).toThrow(/saved.*missing/i);
    expect(NodeFS.existsSync(root)).toBe(false);
    expect(resolveDataHome({ ...options, env: { CHECODE_DATA_HOME: root + "-new" } }).root).toBe(
      root + "-new",
    );
  });

  it("refuses to select a Windows data root when no eligible drive is available", () => {
    const options = {
      platform: "win32",
      env: {},
      exeDir: "D:\\Checode\\app",
      probeDrives: () => [],
      readLocationMarker: () => undefined,
      isDriveMounted: () => false,
    } as const;

    expect(() => resolveDataHome(options)).toThrow(DataHomeError);
    expect(() =>
      resolveDefaultCheBaseDir({
        ...options,
        homeDirectory: "C:\\Users\\Alice",
        persistMarker: false,
      }),
    ).toThrow(DataHomeError);
  });

  it("persists shared locator.json and blocks silent fallback to E: when primary drive D: goes offline without env vars", () => {
    const locatorFile = NodePath.join(sandboxRoot, "locator-test", "locator.json");
    NodeFS.mkdirSync(NodePath.dirname(locatorFile), { recursive: true });
    NodeFS.writeFileSync(
      locatorFile,
      JSON.stringify({
        schemaVersion: 1,
        root: "D:\\Checode",
        updatedAt: "2026-05-01T00:00:00.000Z",
      }),
      "utf8",
    );

    // D: is unplugged while E: is still online -> MUST throw offline error instead of silently creating E:\Checode!
    expect(() =>
      resolveDefaultCheBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        platform: "win32",
        env: {},
        locatorFile,
        isDriveMounted: (letter) => letter !== "D",
        probeDrives: () => [{ letter: "E", freeBytes: 500 * 1024 * 1024 * 1024 }],
        persistMarker: false,
      }),
    ).toThrow(/offline or disconnected/i);

    expect(() =>
      resolveDataHome({
        env: {},
        platform: "win32",
        locatorFile,
        isDriveMounted: (letter) => letter !== "D",
        probeDrives: () => [{ letter: "E", freeBytes: 500 * 1024 * 1024 * 1024 }],
      }),
    ).toThrow(/offline or disconnected/i);
  });

  it("throws a clear DataHomeError instead of creating an empty fallback DB when explicit Windows data drive is offline", () => {
    expect(() =>
      resolveDataHome({
        env: { CHECODE_DATA_HOME: "F:\\Checode" },
        platform: "win32",
        isDriveMounted: (letter) => letter !== "F",
      }),
    ).toThrow(/offline or disconnected/i);

    expect(() =>
      resolveDefaultCheBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        platform: "win32",
        env: { CHECODE_DATA_HOME: "F:\\Checode" },
        isDriveMounted: (letter) => letter !== "F",
      }),
    ).toThrow(/offline or disconnected/i);
  });

  it("refuses offline cached sticky drive via shared process cache instead of falling back", () => {
    const cacheSymbol = Symbol.for("checode.dataHomeCache");
    const holder = globalThis as Record<PropertyKey, unknown>;
    const previousCache = holder[cacheSymbol];
    const homeDirectory = "C:\\Users\\__checode_offline_sticky_test__";
    const exeDir = "C:\\Program Files\\CheCode";
    holder[cacheSymbol] = {
      fixedDriveLetters: ["Z", "Y"],
      windowsAutoBaseDir: {
        key: `${homeDirectory}|${exeDir}`,
        selection: { root: "Z:\\Checode", resolvedBy: "sticky" },
      },
    };
    try {
      expect(
        resolveDefaultCheBaseDir({
          homeDirectory,
          exeDir,
          platform: "win32",
          env: {},
          isDriveMounted: (letter) => letter === "Z",
          persistMarker: false,
        }),
      ).toBe("Z:\\Checode");

      expect(() =>
        resolveDefaultCheBaseDir({
          homeDirectory,
          exeDir,
          platform: "win32",
          env: {},
          isDriveMounted: (letter) => letter !== "Z",
          persistMarker: false,
        }),
      ).toThrow(/offline or disconnected/i);
    } finally {
      if (previousCache === undefined) {
        delete holder[cacheSymbol];
      } else {
        holder[cacheSymbol] = previousCache;
      }
    }
  });

  it("resolves bare .cmd/.exe on Windows PATH and parses forward-slash pnpm shims", () => {
    const binDir = NodePath.join(sandboxRoot, "win-bin");
    const pkgDir = NodePath.join(sandboxRoot, "node_modules", "@anthropic-ai", "claude-code");
    NodeFS.mkdirSync(binDir, { recursive: true });
    NodeFS.mkdirSync(pkgDir, { recursive: true });
    const cliJs = NodePath.join(pkgDir, "cli.js");
    NodeFS.writeFileSync(cliJs, "console.log('ok');\n", "utf8");
    const relativeForward = NodePath.relative(binDir, cliJs).replace(/\\/g, "/");
    const cmdShim = NodePath.join(binDir, "claude.cmd");
    NodeFS.writeFileSync(cmdShim, `@ECHO off\r\nnode "%~dp0/${relativeForward}" %*\r\n`, "utf8");

    expect(parseCmdShimJsEntry(cmdShim)).toBe(cliJs);
    const launch = resolveCliLaunch("claude", ["--version"], { PATH: binDir }, "win32");
    expect(launch.shell).toBe(false);
    expect(launch.args[0]).toBe(cliJs);
    expect(launch.args[1]).toBe("--version");
  });
});

describe("pruneCompileCacheDirectory & resolveWindowsServiceDir", () => {
  it("prunes inactive compile-cache subdirectories older than 14 days while keeping active & recent dirs", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-cc-test-"));
    try {
      const staleDir = NodePath.join(tmp, "v22.0.0-stale");
      const activeDir = NodePath.join(tmp, "v22.23.5-active");
      const freshDir = NodePath.join(tmp, "v22.23.5-fresh");
      const preparedServerCache = NodePath.join(tmp, "server");
      for (const dir of [staleDir, activeDir, freshDir, preparedServerCache]) {
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "cache.bin"), "x");
      }
      const nowMs = 1_769_300_000_000;
      const twentyDaysAgoSec = (nowMs - 20 * 24 * 60 * 60 * 1_000) / 1_000;
      const twoDaysAgoSec = (nowMs - 2 * 24 * 60 * 60 * 1_000) / 1_000;
      NodeFS.utimesSync(NodePath.join(staleDir, "cache.bin"), twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(staleDir, twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(
        NodePath.join(preparedServerCache, "cache.bin"),
        twentyDaysAgoSec,
        twentyDaysAgoSec,
      );
      NodeFS.utimesSync(preparedServerCache, twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(NodePath.join(activeDir, "cache.bin"), twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(activeDir, twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(NodePath.join(freshDir, "cache.bin"), twoDaysAgoSec, twoDaysAgoSec);
      NodeFS.utimesSync(freshDir, twoDaysAgoSec, twoDaysAgoSec);

      const removed = pruneCompileCacheDirectory({
        cacheRoot: tmp,
        activeDir,
        runtimeKind: "node",
        nowMs,
      });
      expect(removed).toBe(1);
      expect(NodeFS.existsSync(staleDir)).toBe(false);
      expect(NodeFS.existsSync(activeDir)).toBe(true);
      expect(NodeFS.existsSync(freshDir)).toBe(true);
      expect(NodeFS.existsSync(preparedServerCache)).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(activeDir, ".checode-runtime"), "utf8")).toBe(
        "node",
      );
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("places Windows service directory inside <baseDir>\\service when baseDir is configured", () => {
    expect(
      resolveWindowsServiceDir({
        baseDir: "D:\\Checode",
        localAppData: "C:\\Users\\dev\\AppData\\Local",
      }),
    ).toBe("D:\\Checode\\service");
    expect(
      resolveWindowsServiceDir({
        localAppData: "C:\\Users\\dev\\AppData\\Local",
      }),
    ).toBe("C:\\Users\\dev\\AppData\\Local\\checode");
  });

  it("deduplicates Windows Temp/Tmp/npm_config_cache and preserves unusual PATH casings", () => {
    const tempBase = NodePath.join(sandboxRoot, "win-temp-test");
    const winRoot = isNonSystemWindowsDrivePath(tempBase) ? tempBase : "D:\\Checode";
    const tempEnv = applyDataHomeTempEnvironment(winRoot, {
      Temp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      Tmp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      TmpDir: "C:\\Users\\dev\\AppData\\Local\\Temp",
      npm_config_cache: "C:\\Users\\dev\\AppData\\Local\\npm-cache",
      SystemDrive: "C:",
    });
    expect(tempEnv.Temp).toBeUndefined();
    expect(tempEnv.Tmp).toBeUndefined();
    expect(tempEnv.TmpDir).toBeUndefined();
    expect(tempEnv.npm_config_cache).toBeUndefined();
    expect(tempEnv.TEMP).toBe(NodePath.win32.join(winRoot, "tmp"));
    expect(tempEnv.TMP).toBe(NodePath.win32.join(winRoot, "tmp"));
    expect(tempEnv.NPM_CONFIG_CACHE).toBe(NodePath.win32.join(winRoot, "cache", "npm"));
    expect(tempEnv.SystemDrive).toBe("C:");

    const winInApp = withInAppProviderEnvironment(winRoot, {
      PAth: "C:\\Windows\\System32",
      SystemDrive: "C:",
    });
    expect(winInApp.PAth).toBeUndefined();
    expect(winInApp.PATH).toBe(
      `${NodePath.win32.join(winRoot, "providers", "shims")};C:\\Windows\\System32`,
    );

    const preserved = applyDataHomeTempEnvironment(winRoot, {
      Temp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      TmpDir: "D:\\R\\temp",
      npm_config_cache: "E:\\Dev\\cache\\npm",
    });
    expect(preserved.TEMP).toBe(NodePath.win32.join(winRoot, "tmp"));
    expect(preserved.TMP).toBe(NodePath.win32.join(winRoot, "tmp"));
    expect(preserved.TMPDIR).toBe("D:\\R\\temp");
    expect(preserved.NPM_CONFIG_CACHE).toBe("E:\\Dev\\cache\\npm");
    expect(preserved.TmpDir).toBeUndefined();
    expect(preserved.npm_config_cache).toBeUndefined();

    const posixInApp = withInAppProviderEnvironment("/opt/checode", {
      path: "unrelated-lowercase",
      PATH: "/usr/bin",
    });
    expect(posixInApp.path).toBe("unrelated-lowercase");
    expect(posixInApp.PATH).toBe("/opt/checode/providers/shims:/usr/bin");
  });
});

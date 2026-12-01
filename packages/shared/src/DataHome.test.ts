// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it } from "@effect/vitest";
import {
  DataHomeError,
  assertValidDataRoot,
  deriveExeDataRoot,
  expandCheHomePath,
  extractWindowsDriveLetter,
  pruneCompileCacheDirectory,
  resolveConfiguredCheDataHomeEnv,
  resolveDataHome,
  resolveDefaultCheBaseDir,
  resolveManagedProviderExecutable,
  resolveWindowsServiceDir,
} from "./DataHome.ts";
import { parseCmdShimJsEntry, resolveCliLaunch } from "./SpawnCli.ts";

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
      persistMarker: false,
    });
    expect(cliResolved).toBe("D:\\Checode");
    expect(desktopOnDriveEResolved).toBe("D:\\Checode");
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

    // Once D: is reconnected, resolves cleanly back to D:\Checode
    expect(
      resolveDefaultCheBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        platform: "win32",
        env: {},
        locatorFile,
        isDriveMounted: () => true,
        persistMarker: false,
      }),
    ).toBe("D:\\Checode");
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
      for (const dir of [staleDir, activeDir, freshDir]) {
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "cache.bin"), "x");
      }
      const nowMs = 1_769_300_000_000;
      const twentyDaysAgoSec = (nowMs - 20 * 24 * 60 * 60 * 1_000) / 1_000;
      const twoDaysAgoSec = (nowMs - 2 * 24 * 60 * 60 * 1_000) / 1_000;
      NodeFS.utimesSync(NodePath.join(staleDir, "cache.bin"), twentyDaysAgoSec, twentyDaysAgoSec);
      NodeFS.utimesSync(staleDir, twentyDaysAgoSec, twentyDaysAgoSec);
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
});

// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { DataHomeError } from "@cheche/shared/DataHome";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveEarlyLinuxPasswordStorePreference } from "./DesktopEarlyElectronStartup.ts";
import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

describe("DesktopStatePaths & unified DataHome precedence", () => {
  it("honors explicit cheHome Option, then CHECODE_DATA_HOME > CHECODE_HOME > CHE_HOME in env", () => {
    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/alice",
        joinPath: NodePath.posix.join,
        cheHome: Option.some("/explicit/flag-dir"),
        env: { CHECODE_DATA_HOME: "/env/data-home" },
      }),
    ).toBe("/explicit/flag-dir");

    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/alice",
        joinPath: NodePath.posix.join,
        cheHome: Option.none(),
        env: {
          CHECODE_DATA_HOME: "/env/data-home",
          CHECODE_HOME: "/env/checode-home",
          CHE_HOME: "/env/che-home",
        },
      }),
    ).toBe("/env/data-home");

    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/alice",
        joinPath: NodePath.posix.join,
        cheHome: Option.none(),
        env: {
          CHECODE_DATA_HOME: "   ",
          CHECODE_HOME: "/env/checode-home",
          CHE_HOME: "/env/che-home",
        },
      }),
    ).toBe("/env/checode-home");

    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/alice",
        joinPath: NodePath.posix.join,
        cheHome: Option.none(),
        env: { CHE_HOME: "/env/che-home" },
      }),
    ).toBe("/env/che-home");
  });

  it("rejects forbidden C: paths and offline drives even when explicitly passed via cheHome or env", () => {
    expect(() =>
      resolveDesktopBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        joinPath: NodePath.win32.join,
        cheHome: Option.some("C:\\Checode"),
        platform: "win32",
      }),
    ).toThrow(DataHomeError);

    expect(() =>
      resolveDesktopBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        joinPath: NodePath.win32.join,
        cheHome: Option.some("F:\\Checode"),
        platform: "win32",
        isDriveMounted: (letter) => letter !== "F",
      }),
    ).toThrow(/offline or disconnected/i);

    expect(() =>
      resolveDesktopBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        joinPath: NodePath.win32.join,
        cheHome: Option.some("C:\\Checode"),
      }),
    ).toThrow(DataHomeError);

    expect(
      resolveDesktopBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        joinPath: NodePath.win32.join,
        cheHome: Option.some("D:\\Checode"),
        platform: "win32",
        isDriveMounted: () => true,
      }),
    ).toBe("D:\\Checode");

    // Non-Windows tests running on Windows hosts may pass os.tmpdir() paths on drive C:.
    expect(
      resolveDesktopBaseDir({
        homeDirectory: "C:\\Users\\Alice",
        joinPath: NodePath.posix.join,
        cheHome: Option.some("C:\\Users\\Alice\\AppData\\Local\\Temp\\che-test"),
        platform: "linux",
      }),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\Temp\\che-test");
  });

  it("uses userdata instead of dev subdirectory when CHECODE_DATA_HOME is explicitly configured in dev mode", () => {
    const baseDir = "/env/data-home";
    expect(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: true,
        joinPath: NodePath.posix.join,
        cheHome: Option.none(),
        env: { CHECODE_DATA_HOME: baseDir },
      }),
    ).toBe("/env/data-home/userdata");

    expect(
      resolveDesktopStateDir({
        baseDir: "/home/alice/.che",
        isDevelopment: true,
        joinPath: NodePath.posix.join,
        cheHome: Option.none(),
        env: {},
      }),
    ).toBe("/home/alice/.che/dev");
  });

  it.effect(
    "resolves DesktopConfig.cheHome and early Electron startup settings from CHECODE_DATA_HOME and CHE_HOME",
    () =>
      Effect.gen(function* () {
        const fromDataHome = yield* DesktopConfig.DesktopConfig.pipe(
          Effect.provide(
            DesktopConfig.layerTest({
              CHECODE_DATA_HOME: "/custom/data-home",
              CHECODE_HOME: "/custom/legacy-home",
            }),
          ),
        );
        expect(Option.getOrUndefined(fromDataHome.cheHome)).toBe("/custom/data-home");

        const fromCheHome = yield* DesktopConfig.DesktopConfig.pipe(
          Effect.provide(
            DesktopConfig.layerTest({
              CHE_HOME: "/custom/che-alias",
            }),
          ),
        );
        expect(Option.getOrUndefined(fromCheHome.cheHome)).toBe("/custom/che-alias");

        const readPaths: string[] = [];
        const pref = resolveEarlyLinuxPasswordStorePreference({
          env: { CHECODE_DATA_HOME: "/early/data-home" },
          homeDirectory: "/home/alice",
          joinPath: NodePath.posix.join,
          readFileString: (target) => {
            readPaths.push(target);
            return JSON.stringify({ linuxPasswordStore: "gnome-libsecret" });
          },
        });
        expect(readPaths).toEqual(["/early/data-home/userdata/desktop-settings.json"]);
        expect(pref).toBe("gnome-libsecret");
      }),
  );
});

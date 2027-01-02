// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  ClaudeExecutableFileCheck,
  claudeProgramReader,
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "./ClaudeExecutable.ts";

const NPM_DIR = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const NPM_PACKAGE_EXE = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NPM_PACKAGE_CLI = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const WINGET_DIR = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet";
const WINGET_EXE = `${WINGET_DIR}\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe`;

function windowsResolutionLayer(
  resolvedCommand: string | undefined,
  existingFiles: ReadonlyArray<string>,
) {
  const existing = new Set(existingFiles);
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(SpawnExecutableResolution, () => resolvedCommand),
    Layer.succeed(ClaudeExecutableFileCheck, (filePath) => existing.has(filePath)),
  );
}

describe("resolveClaudeSdkExecutablePath", () => {
  it.effect("uses a Windows installation found outside PATH, including an npm launcher", () =>
    Effect.gen(function* () {
      const env = { LOCALAPPDATA: "D:\\profile\\Local", APPDATA: "D:\\profile\\Roaming" };
      const native = NodePath.win32.join(env.LOCALAPPDATA, "Programs", "claude", "claude.exe");
      const npm = NodePath.win32.join(env.APPDATA, "npm");
      const shim = NodePath.win32.join(npm, "claude.cmd");
      const cli = NodePath.win32.join(
        npm,
        "node_modules",
        "@anthropic-ai",
        "claude-code",
        "cli.js",
      );
      for (const [files, target] of [
        [[native], native],
        [[shim, cli], cli],
      ] as const) {
        expect(
          yield* resolveClaudeSdkExecutablePath("claude", env).pipe(
            Effect.provide(windowsResolutionLayer(undefined, files)),
          ),
        ).toBe(target);
      }
    }),
  );

  it.effect.each([
    {
      name: "npm shim",
      shim: `${NPM_DIR}\\claude.cmd`,
      files: [NPM_PACKAGE_EXE, NPM_PACKAGE_CLI],
      target: NPM_PACKAGE_EXE,
    },
    {
      name: "WinGet shim",
      shim: `${WINGET_DIR}\\Links\\claude.cmd`,
      files: [WINGET_EXE],
      target: WINGET_EXE,
    },
  ])("follows a $name to the packaged native binary", ({ shim, files, target }) =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          Effect.provide(windowsResolutionLayer(shim, files)),
        ),
      ).toBe(target);
    }),
  );

  it.effect("follows a pnpm global launcher to the hashed package native binary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const binDir = NodePath.join(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "pnpm-home-" }),
          "bin",
        );
        const shim = NodePath.join(binDir, "claude.CMD");
        const target =
          "global\\v11\\7674-1a16f3bff9d-6efed413fb25d243\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        NodeFS.mkdirSync(binDir);
        NodeFS.writeFileSync(shim, `@SETLOCAL\r\n@"%~dp0\\..\\${target}"  %*\r\n`);
        const packageExe = NodePath.win32.join(binDir, "..", target);
        expect(
          yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
            Effect.provide(windowsResolutionLayer(shim, [packageExe])),
          ),
        ).toBe(packageExe);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "follows a third-party npm wrapper to its own entry without falling back to stock Claude",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
          const shim = NodePath.join(npmDir, "codemie-claude.cmd");
          NodeFS.writeFileSync(
            shim,
            'endLocal & "%_prog%"  "%dp0%\\node_modules\\@codemieai\\code\\bin\\codemie-claude.js" %*\r\n',
          );
          const scriptEntry = NodePath.win32.join(
            npmDir,
            "node_modules\\@codemieai\\code\\bin\\codemie-claude.js",
          );
          const stockClaudeExe = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          );

          expect(
            yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
              Effect.provide(windowsResolutionLayer(shim, [stockClaudeExe, scriptEntry])),
            ),
          ).toBe(scriptEntry);
          expect(
            yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
              Effect.provide(windowsResolutionLayer(shim, [stockClaudeExe])),
            ),
          ).toBe("codemie-claude");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("claudeProgramReader", () => {
  it.effect("detects replacement via PATH link swap and in-place rename", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
        const isWindows = (yield* HostProcess.Platform) === "win32";
        const bin = NodePath.join(root, "bin");
        const makeVersion = (name: string) => {
          const dir = NodePath.join(root, "versions", name);
          NodeFS.mkdirSync(dir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(dir, isWindows ? "claude.exe" : "claude"), "v", {
            mode: 0o755,
          });
          return dir;
        };
        NodeFS.symlinkSync(makeVersion("1.0.0"), bin, isWindows ? "junction" : "dir");
        const readLinked = yield* claudeProgramReader("claude", { PATH: bin });
        const beforeLink = yield* readLinked;
        expect(claudeProgramWasReplaced(beforeLink, yield* readLinked)).toBe(false);
        NodeFS.unlinkSync(bin);
        NodeFS.symlinkSync(makeVersion("1.0.1"), bin, isWindows ? "junction" : "dir");
        expect(claudeProgramWasReplaced(beforeLink, yield* readLinked)).toBe(true);

        const program = NodePath.join(root, "claude.exe");
        NodeFS.writeFileSync(program, "1.0.0", { mode: 0o755 });
        const readDirect = yield* claudeProgramReader(program, {});
        const beforeRename = yield* readDirect;
        NodeFS.writeFileSync(`${program}.new`, "1.0.1 update", { mode: 0o755 });
        NodeFS.renameSync(program, `${program}.old`);
        NodeFS.renameSync(`${program}.new`, program);
        expect(claudeProgramWasReplaced(beforeRename, yield* readDirect)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

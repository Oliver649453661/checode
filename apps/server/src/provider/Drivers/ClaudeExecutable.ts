// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderDriverKind } from "@cheche/contracts";
import { claudeHomeBin } from "@cheche/provider-setup/Discovery";
import * as HostProcess from "@cheche/shared/HostProcess";
import { parseCmdShimJsEntry } from "@cheche/shared/SpawnCli";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../../config.ts";
import { resolveManagedRecipeExecutable } from "../ManagedRecipeInstallation.ts";

/** Node 20.12+ cannot spawn Windows launcher scripts without a shell; the SDK cannot use these as executables. */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * npm: new packages provide bin/claude.exe or platform claude.exe; older ones ship cli.js / cli-wrapper.cjs.
 * WinGet: Links\claude.cmd forwards to the package's native executable under ..\Packages.
 */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code-win32-x64", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code-win32-arm64", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli-wrapper.cjs"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

export type ExecutableFileCheck = (filePath: string) => boolean;

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFile,
  },
);

/**
 * Resolves the Claude executable with in-app deployment priority:
 * 1. Explicit custom `binaryPath` when set.
 * 2. CheCode's in-app managed deployment (`<baseDir>/providers/bin/claude/versions/...`).
 * 3. Locally installed CLI on `PATH` (unwrapping Windows `.cmd`/`.bat`/`.ps1` shims) or `~/.local/bin/claude[.exe]`.
 */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    const isFile = yield* ClaudeExecutableFileCheck;
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const baseDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.baseDir : undefined;
    const isDefaultClaude = binaryPath.trim() === "" || binaryPath.trim() === "claude";

    // Priority 1 (when default): CheCode's in-app managed Claude runtime under `<baseDir>/providers`.
    if (isDefaultClaude && (baseDir !== undefined || isFile === isExistingFile)) {
      const managed = resolveManagedRecipeExecutable(
        ProviderDriverKind.make("claudeAgent"),
        baseDir,
      );
      if (managed && isFile(managed)) {
        return managed;
      }
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    if (platform !== "win32") {
      if (isDefaultClaude) {
        const resolvedPosix = yield* Effect.promise(async () =>
          resolveExecutable("claude", platform, environment),
        );
        if (resolvedPosix) return resolvedPosix;
        const nativePosix = claudeHomeBin(environment, platform);
        if (nativePosix && isFile(nativePosix)) return nativePosix;
      }
      return binaryPath;
    }

    const resolved =
      (yield* Effect.promise(async () => resolveExecutable(binaryPath, platform, environment))) ??
      binaryPath;
    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (!WINDOWS_SHIM_EXTENSIONS.has(extension)) {
      if (resolved !== binaryPath || isFile(resolved)) {
        return resolved;
      }
      if (isDefaultClaude) {
        const nativeHome = claudeHomeBin(environment, "win32");
        if (nativeHome && isFile(nativeHome)) return nativeHome;
      }
      return resolved;
    }

    const shimDirectory = NodePath.win32.dirname(resolved);
    for (const entrySegments of PACKAGE_ENTRY_CANDIDATES) {
      const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
      if (isFile(candidate)) {
        return candidate;
      }
    }

    const parsedShimJs = parseCmdShimJsEntry(resolved);
    if (parsedShimJs && isFile(parsedShimJs)) {
      return parsedShimJs;
    }
    if (isDefaultClaude) {
      const nativeHome = claudeHomeBin(environment, "win32");
      if (nativeHome && isFile(nativeHome)) return nativeHome;
    }
    yield* Effect.logWarning(
      "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
      { binaryPath, resolvedShimPath: resolved },
    );
    return binaryPath;
  },
);

/**
 * Returns an effect reading the real path of the installed Claude binary.
 * Updates repoint the installed link/record to a new version file, so comparing this
 * detects when a live CLI process was started from an older version.
 */
export const claudeProgramReader = Effect.fn("claudeProgramReader")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Effect.Effect<string | undefined>> {
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const baseDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.baseDir : undefined;
  const isDefaultClaude = binaryPath.trim() === "" || binaryPath.trim() === "claude";
  return Effect.promise(async () => {
    try {
      if (isDefaultClaude && baseDir !== undefined) {
        const managed = resolveManagedRecipeExecutable(
          ProviderDriverKind.make("claudeAgent"),
          baseDir,
        );
        if (managed && isExistingFile(managed)) {
          return await NodeFS.promises.realpath(managed);
        }
      }
      const resolved = await resolveExecutable(binaryPath, platform, environment);
      return resolved === undefined ? undefined : await NodeFS.promises.realpath(resolved);
    } catch {
      return undefined;
    }
  });
});

export const claudeProgramWasReplaced = (
  startedFrom: string | undefined,
  now: string | undefined,
): boolean => startedFrom !== undefined && now !== undefined && startedFrom !== now;

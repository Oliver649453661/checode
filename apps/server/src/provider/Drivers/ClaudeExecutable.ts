// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderDriverKind } from "@cheche/contracts";
import {
  findOffPathProviderExecutable,
  resolveManagedProviderExecutable,
} from "@cheche/shared/DataHome";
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

/**
 * pnpm installs global packages under a content-hashed directory, so only its launcher
 * records where the package lives: a line `@"%~dp0\..\global\v11\<hash>\node_modules\...\claude.exe"  %*`.
 */
const PNPM_LAUNCHER_TARGET = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/m;
const CLAUDE_PACKAGE_EXECUTABLE_SUFFIX =
  "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
/**
 * npm's cmd-shim for a package bin run by node ends `"%_prog%"  "%dp0%\\node_modules\\<pkg>\\<bin>.js" %*`.
 * Third-party wrappers around Claude Code install this way; the SDK runs such script entries through node.
 */
const NPM_NODE_LAUNCHER_TARGET = /"%_prog%"[ \t]+"%dp0%\\([^"%\r\n]+\.(?:m|c)?js)"[ \t]+%\*/;

function readLauncherTarget(shimPath: string): string | undefined {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const shimDirectory = NodePath.win32.dirname(shimPath);
  const pnpmTarget = PNPM_LAUNCHER_TARGET.exec(contents)?.[1];
  if (pnpmTarget !== undefined) {
    const executable = NodePath.win32.join(shimDirectory, pnpmTarget);
    return executable.toLowerCase().endsWith(CLAUDE_PACKAGE_EXECUTABLE_SUFFIX)
      ? executable
      : undefined;
  }
  const scriptTarget = NPM_NODE_LAUNCHER_TARGET.exec(contents)?.[1];
  return scriptTarget === undefined ? undefined : NodePath.win32.join(shimDirectory, scriptTarget);
}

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
      const managed =
        baseDir !== undefined
          ? resolveManagedProviderExecutable(baseDir, "claude")
          : resolveManagedRecipeExecutable(ProviderDriverKind.make("claudeAgent"), baseDir);
      if (managed && isFile(managed)) {
        return managed;
      }
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    if (platform !== "win32" && !isDefaultClaude) return binaryPath;
    const local = { env: environment, platform };
    const onPath = yield* Effect.promise(async () =>
      resolveExecutable(isDefaultClaude ? "claude" : binaryPath, platform, environment),
    );
    const resolved =
      onPath ??
      (isDefaultClaude ? findOffPathProviderExecutable("claude", local, isFile) : undefined) ??
      binaryPath;
    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (platform !== "win32" || !WINDOWS_SHIM_EXTENSIONS.has(extension)) return resolved;

    const launcherTarget = readLauncherTarget(resolved);
    if (launcherTarget !== undefined && isFile(launcherTarget)) {
      return launcherTarget;
    }
    const parsedShimJs = parseCmdShimJsEntry(resolved);
    if (parsedShimJs && isFile(parsedShimJs)) {
      return parsedShimJs;
    }
    // Global npm keeps every package in one directory, so only a claude launcher may fall back to stock entries.
    if (NodePath.win32.basename(resolved).toLowerCase() === `claude${extension}`) {
      const shimDirectory = NodePath.win32.dirname(resolved);
      for (const entrySegments of PACKAGE_ENTRY_CANDIDATES) {
        const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
        if (isFile(candidate)) {
          return candidate;
        }
      }
    }
    if (isDefaultClaude) {
      const native = findOffPathProviderExecutable(
        "claude",
        local,
        (candidate) => !isWindowsClaudeLauncherShimPath(candidate) && isFile(candidate),
      );
      if (native) return native;
    }
    yield* Effect.logWarning(
      "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
      { binaryPath, resolvedShimPath: resolved },
    );
    return binaryPath;
  },
);

// Windows installers replace the executable in place instead of repointing a symlink.
async function programIdentity(file: string): Promise<string> {
  const program = await NodeFS.promises.realpath(file);
  const { ino, size, mtimeMs } = await NodeFS.promises.stat(program);
  return [program, ino, size, mtimeMs].join("\0");
}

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
          return await programIdentity(managed);
        }
      }
      const resolved =
        (await resolveExecutable(isDefaultClaude ? "claude" : binaryPath, platform, environment)) ??
        (isDefaultClaude
          ? findOffPathProviderExecutable("claude", { env: environment, platform })
          : undefined);
      return resolved === undefined ? undefined : await programIdentity(resolved);
    } catch {
      return undefined;
    }
  });
});

export const claudeProgramWasReplaced = (
  startedFrom: string | undefined,
  now: string | undefined,
): boolean => startedFrom !== undefined && now !== undefined && startedFrom !== now;

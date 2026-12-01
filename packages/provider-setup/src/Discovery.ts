// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ExecutableKind, LifecycleRuntime, ProviderCandidate } from "./Types.ts";

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host platform when caller omits explicit platform.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();

/** Locate an agent CLI on PATH first (`where`/`which`), then well-known local fallback locations. */
export async function discoverAgent(options: {
  name: string;
  kind: ExecutableKind;
  homeBin: (
    env: NodeJS.ProcessEnv,
    platform?: NodeJS.Platform,
  ) => string | readonly string[] | undefined;
  env: NodeJS.ProcessEnv;
  runtime: LifecycleRuntime;
  platform?: NodeJS.Platform | undefined;
}): Promise<ProviderCandidate | undefined> {
  const { name, kind, homeBin, env, runtime } = options;
  const platform = options.platform ?? hostPlatform();
  const resolver = platform === "win32" ? "where.exe" : "which";
  const result = await runtime.spawn({ command: resolver, args: [name], env, timeoutMs: 5_000 });
  for (const line of result.stdout.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate.length > 0 && runtime.fs.isFile(candidate)) {
      return { kind, executablePath: NodePath.normalize(candidate), source: "path" };
    }
  }
  const rawFallbacks = homeBin(env, platform);
  const candidates =
    rawFallbacks === undefined
      ? []
      : typeof rawFallbacks === "string"
        ? [rawFallbacks]
        : rawFallbacks;
  for (const fallback of candidates) {
    if (fallback.length > 0 && runtime.fs.isFile(fallback)) {
      return { kind, executablePath: NodePath.normalize(fallback), source: "home-bin" };
    }
  }
  return undefined;
}

/** Native Claude installer location (`~/.local/bin/claude[.exe]`). */
export function claudeHomeBin(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = "win32",
): string | undefined {
  const userHome = env["USERPROFILE"] ?? env["HOME"];
  if (userHome === undefined || userHome.trim().length === 0) return undefined;
  return platform === "win32"
    ? NodePath.win32.join(userHome, ".local", "bin", "claude.exe")
    : NodePath.posix.join(userHome, ".local", "bin", "claude");
}

/** Native Codex Windows installer location (`%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe`). */
export function codexHomeBin(env: NodeJS.ProcessEnv): string | undefined {
  const localAppData = env["LOCALAPPDATA"];
  if (localAppData === undefined || localAppData.trim().length === 0) return undefined;
  return NodePath.win32.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe");
}

/** Well-known Kiro CLI local installer locations. */
export function kiroHomeBin(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = hostPlatform(),
): readonly string[] {
  const home = env["USERPROFILE"] ?? env["HOME"];
  const localAppData = env["LOCALAPPDATA"];
  if (platform === "win32") {
    return [
      ...(localAppData
        ? [NodePath.win32.join(localAppData, "Programs", "Kiro CLI", "bin", "kiro-cli.exe")]
        : []),
      ...(home
        ? [
            NodePath.win32.join(home, ".kiro", "bin", "kiro-cli.exe"),
            NodePath.win32.join(home, ".local", "bin", "kiro-cli.exe"),
          ]
        : []),
    ];
  }
  return [
    ...(home
      ? [
          NodePath.posix.join(home, ".local", "bin", "kiro-cli"),
          NodePath.posix.join(home, ".kiro", "bin", "kiro-cli"),
        ]
      : []),
    "/opt/homebrew/bin/kiro-cli",
    "/usr/local/bin/kiro-cli",
  ];
}

/** Well-known OpenCode CLI local installer locations (`~/.opencode/bin/opencode[.exe]`). */
export function opencodeHomeBin(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = hostPlatform(),
): readonly string[] {
  const home = env["USERPROFILE"] ?? env["HOME"];
  if (platform === "win32") {
    return home
      ? [
          NodePath.win32.join(home, ".opencode", "bin", "opencode.exe"),
          NodePath.win32.join(home, "scoop", "shims", "opencode.exe"),
        ]
      : [];
  }
  return [
    ...(home
      ? [
          NodePath.posix.join(home, ".opencode", "bin", "opencode"),
          NodePath.posix.join(home, ".local", "bin", "opencode"),
        ]
      : []),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
  ];
}

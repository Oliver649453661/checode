// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ExecutableKind, LifecycleRuntime, ProviderCandidate } from "./Types.ts";

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host platform when caller omits explicit platform.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();

const DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"] as const;

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  const target = key.toLowerCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toLowerCase() === target) return value;
  }
  return undefined;
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = readEnvCaseInsensitive(env, "PATHEXT");
  const parsed = (raw ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(".") && entry.length > 1);
  return parsed.length > 0 ? parsed : DEFAULT_WINDOWS_PATHEXT;
}

function candidateNamesForPlatform(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): readonly string[] {
  if (platform !== "win32") return [name];
  const extensions = windowsPathExtensions(env);
  const existingExt = NodePath.win32.extname(name).toLowerCase();
  if (existingExt.length > 0 && extensions.some((ext) => ext.toLowerCase() === existingExt)) {
    return [name];
  }
  // Never probe extensionless names on Windows; npm/pnpm install POSIX shims beside .cmd files.
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const ext of extensions) {
    for (const variant of [ext.toLowerCase(), ext]) {
      const candidate = `${name}${variant}`;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/** Locate an agent CLI on PATH in-process, then well-known local fallback locations. */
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
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const trimmedName = name.trim();
  if (trimmedName.length > 0) {
    const pathValue = platform === "win32" ? readEnvCaseInsensitive(env, "PATH") : env["PATH"];
    const delimiter = platform === "win32" ? ";" : ":";
    const fileNames = candidateNamesForPlatform(trimmedName, env, platform);
    for (const rawDir of (pathValue ?? "").split(delimiter)) {
      const dir = platform === "win32" ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir.trim();
      if (dir.length === 0) continue;
      for (const fileName of fileNames) {
        const candidate = pathApi.join(dir, fileName);
        if (runtime.fs.isFile(candidate)) {
          return { kind, executablePath: pathApi.normalize(candidate), source: "path" };
        }
      }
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
      return { kind, executablePath: pathApi.normalize(fallback), source: "home-bin" };
    }
  }
  return undefined;
}

/** Native Claude installer location (`~/.local/bin/claude[.exe]`). */
export function claudeHomeBin(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = "win32",
): string | undefined {
  const userHome =
    platform === "win32"
      ? (readEnvCaseInsensitive(env, "USERPROFILE") ?? readEnvCaseInsensitive(env, "HOME"))
      : (env["USERPROFILE"] ?? env["HOME"]);
  if (userHome === undefined || userHome.trim().length === 0) return undefined;
  return platform === "win32"
    ? NodePath.win32.join(userHome, ".local", "bin", "claude.exe")
    : NodePath.posix.join(userHome, ".local", "bin", "claude");
}

/** Native Codex Windows installer location (`%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe`). */
export function codexHomeBin(env: NodeJS.ProcessEnv): string | undefined {
  const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA");
  if (localAppData === undefined || localAppData.trim().length === 0) return undefined;
  return NodePath.win32.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe");
}

/** Well-known Kiro CLI local installer locations. */
export function kiroHomeBin(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = hostPlatform(),
): readonly string[] {
  const home =
    platform === "win32"
      ? (readEnvCaseInsensitive(env, "USERPROFILE") ?? readEnvCaseInsensitive(env, "HOME"))
      : (env["USERPROFILE"] ?? env["HOME"]);
  const localAppData =
    platform === "win32" ? readEnvCaseInsensitive(env, "LOCALAPPDATA") : env["LOCALAPPDATA"];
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
  const home =
    platform === "win32"
      ? (readEnvCaseInsensitive(env, "USERPROFILE") ?? readEnvCaseInsensitive(env, "HOME"))
      : (env["USERPROFILE"] ?? env["HOME"]);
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

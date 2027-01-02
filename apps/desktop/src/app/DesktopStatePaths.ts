// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as Option from "effect/Option";
import {
  assertValidDataRoot,
  extractWindowsDriveLetter,
  resolveConfiguredCheDataHomeEnv,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(
  cheHome: Option.Option<string>,
  env?: NodeJS.ProcessEnv | undefined,
): Option.Option<string> {
  if (Option.isSome(cheHome)) {
    const trimmed = cheHome.value.trim();
    if (trimmed.length > 0) return Option.some(trimmed);
  }
  const fromEnv = env !== undefined ? resolveConfiguredCheDataHomeEnv(env) : undefined;
  return fromEnv !== undefined ? Option.some(fromEnv) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly cheHome: Option.Option<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly isDriveMounted?: ((letter: string) => boolean) | undefined;
  readonly realpath?: ((p: string) => string) | undefined;
}): string {
  const explicit = normalizeConfiguredBaseDir(input.cheHome, input.env);
  if (Option.isSome(explicit)) {
    const candidate = explicit.value;
    const isWinTarget =
      input.platform === undefined
        ? extractWindowsDriveLetter(candidate) !== undefined || candidate.startsWith("\\\\")
        : input.platform === "win32";
    if (isWinTarget) {
      return assertValidDataRoot(candidate, {
        platform: "win32",
        isDriveMounted: input.isDriveMounted,
        realpath: input.realpath,
      });
    }
    if (!NodePath.isAbsolute(candidate)) {
      return assertValidDataRoot(candidate, { platform: input.platform ?? "linux" });
    }
    return candidate;
  }
  return resolveDefaultCheBaseDir({
    homeDirectory: input.homeDirectory,
    joinPath: input.joinPath,
    env: input.env ?? {},
    platform: input.platform,
    isDriveMounted: input.isDriveMounted,
  });
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly cheHome: Option.Option<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.cheHome, input.env));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

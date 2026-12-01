import * as Option from "effect/Option";
import { resolveDefaultCheBaseDir } from "@cheche/shared/DataHome";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(cheHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(cheHome)) {
    return Option.none();
  }
  const trimmed = cheHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly cheHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.cheHome), () =>
    resolveDefaultCheBaseDir({
      homeDirectory: input.homeDirectory,
      joinPath: input.joinPath,
      env: {},
    }),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly cheHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.cheHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

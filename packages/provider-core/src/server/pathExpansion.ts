// @effect-diagnostics nodeBuiltinImport:off
import { expandCheHomePath } from "@cheche/shared/DataHome";

// Spawned processes lack shell expansion and would treat literal ~/ paths as relative.
export function expandHomePath(value: string, home: string, baseDir?: string): string {
  return expandCheHomePath(value, home, baseDir ? { baseDir } : undefined);
}

const HOME_PATH_VARIABLES = new Set([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GROK_HOME",
  "KIRO_HOME",
  "GEMINI_CLI_HOME",
]);

export function expandHomeVariable(
  name: string,
  value: string,
  home: string,
  baseDir?: string,
): string {
  return HOME_PATH_VARIABLES.has(name) ? expandHomePath(value, home, baseDir) : value;
}

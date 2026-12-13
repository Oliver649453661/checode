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
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DATA_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
]);

export function expandHomeVariable(
  name: string,
  value: string,
  home: string,
  baseDir?: string,
): string {
  return HOME_PATH_VARIABLES.has(name) ? expandHomePath(value, home, baseDir) : value;
}

import * as HostProcess from "@cheche/shared/HostProcess";
import { normalizeProviderEnvironmentKeys } from "@cheche/provider-core/server/instanceEnvironment";
import { isAbsolutePath } from "@cheche/shared/path";
import * as Effect from "effect/Effect";

const OPEN_CODE_VARIABLES = new Set([
  "USERPROFILE",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DATA_DIR",
  "OPENCODE_AUTH_CONTENT",
  "OPENCODE_API_KEY",
  "OPENCODE_DB",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_PASSWORD",
]);

export function openCodeEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  return normalizeProviderEnvironmentKeys(env, platform, OPEN_CODE_VARIABLES);
}

/** The CLI uses the Windows profile even when Git Bash has exported a different HOME. */
export const openCodeHome = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const windows = yield* HostProcess.isWindows;
  const home = windows
    ? env.USERPROFILE?.trim() || env.HOME?.trim()
    : env.HOME?.trim() || env.USERPROFILE?.trim();
  return home && isAbsolutePath(home) ? home : yield* HostProcess.HomeDirectory;
});

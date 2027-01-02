import { normalizeProviderEnvironmentKeys } from "@cheche/provider-core/server/instanceEnvironment";
import * as HostProcess from "@cheche/shared/HostProcess";
import { isAbsolutePath } from "@cheche/shared/path";
import * as Effect from "effect/Effect";

const PROFILE_VARIABLES = new Set([
  "HOME",
  "USERPROFILE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_ACCOUNT_UUID",
  "CLAUDE_CODE_ORGANIZATION_UUID",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
]);

export function claudeProfileEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  return normalizeProviderEnvironmentKeys(env, platform, PROFILE_VARIABLES);
}

export const claudeProfile = Effect.fnUntraced(function* (environment: NodeJS.ProcessEnv = {}) {
  const platform = yield* HostProcess.Platform;
  const env = claudeProfileEnvironment(environment, platform);
  const profile = (platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  const home = profile && isAbsolutePath(profile) ? profile : yield* HostProcess.HomeDirectory;
  return { home, env };
});

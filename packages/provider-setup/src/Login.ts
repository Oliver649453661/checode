// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { pathForRoot as pathFor } from "@cheche/shared/NodePath";
import type { CliRecipe, Launch } from "./Recipes.ts";
import { parseVersionOutput } from "./Versions.ts";
import {
  LifecycleError,
  type LifecycleRuntime,
  type ProfileDirs,
  type SpawnResult,
} from "./Types.ts";

export function profileDirs(providersRoot: string, cliId: string, instanceId: string): ProfileDirs {
  const p = pathFor(providersRoot);
  const key = NodeCrypto.createHash("sha256").update(instanceId).digest("hex").slice(0, 16);
  const home = p.join(providersRoot, "profiles", cliId, key);
  return { home, tmp: p.join(home, "tmp") };
}

/** Redirects profile state & `TMP`/`TEMP`/`NPM_CONFIG_CACHE` onto the profile's data-drive dir. */
export function buildProfileEnv(
  recipe: CliRecipe,
  profile: ProfileDirs,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const p = pathFor(profile.home);
  const overrides = recipe.profileEnv(profile);
  const tmp = overrides["TMP"] ?? profile.tmp;
  const isWin = /^[A-Za-z]:[\\/]/.test(profile.home) || profile.home.startsWith("\\\\");
  const additions: Record<string, string> = {
    ...overrides,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    NPM_CONFIG_CACHE: p.join(tmp, "npm-cache"),
    XDG_CONFIG_HOME: p.join(profile.home, ".config"),
    XDG_CACHE_HOME: p.join(profile.home, ".cache"),
  };
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (isWin) {
    const replaced = new Set(Object.keys(additions).map((key) => key.toUpperCase()));
    for (const key of Object.keys(next)) {
      if (replaced.has(key.toUpperCase())) delete next[key];
    }
  }
  return { ...next, ...additions };
}

export function prepareProfile(runtime: LifecycleRuntime, profile: ProfileDirs): void {
  const p = pathFor(profile.home);
  runtime.fs.mkdir(profile.home);
  runtime.fs.mkdir(profile.tmp);
  runtime.fs.mkdir(p.join(profile.tmp, "npm-cache"));
}

export async function runLogin(
  recipe: CliRecipe,
  launch: Launch,
  profile: ProfileDirs,
  runtime: LifecycleRuntime,
  options?: {
    env?: NodeJS.ProcessEnv | undefined;
    onStdout?: ((chunk: string) => void) | undefined;
    onStderr?: ((chunk: string) => void) | undefined;
  },
): Promise<SpawnResult> {
  prepareProfile(runtime, profile);
  const result = await runtime.spawn({
    command: launch.command,
    args: [...launch.args, ...recipe.loginArgs],
    env: buildProfileEnv(recipe, profile, options?.env ?? process.env),
    onStdout: options?.onStdout,
    onStderr: options?.onStderr,
    timeoutMs: 10 * 60_000,
  });
  if (result.timedOut) {
    throw new LifecycleError("spawn", "Login timed out after 10 minutes.");
  }
  return result;
}

export async function probeVersion(
  recipe: CliRecipe,
  launch: Launch,
  runtime: LifecycleRuntime,
  options?: { env?: NodeJS.ProcessEnv | undefined },
): Promise<string | undefined> {
  const result = await runtime.spawn({
    command: launch.command,
    args: [...launch.args, ...recipe.versionArgs],
    env: options?.env ?? process.env,
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || result.timedOut) return undefined;
  return parseVersionOutput(`${result.stdout}\n${result.stderr}`);
}

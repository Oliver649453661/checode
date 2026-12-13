import type { ProviderInstanceEnvironment } from "@cheche/contracts";
import { stripAppImageRuntimeEnv } from "@cheche/shared/appImageRuntimeEnv";
import * as HostProcess from "@cheche/shared/HostProcess";
import { isAbsolutePath } from "@cheche/shared/path";
import { vendorCliInstallDirectories } from "@cheche/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI CheCode just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return windows ? trimmed.toLowerCase() : trimmed;
  };
  const present = new Set(current.split(delimiter).map(normalize));
  const missing = vendorCliInstallDirectories({
    platform,
    home: yield* HostProcess.HomeDirectory,
    env: installEnv,
  }).filter((directory) => !present.has(normalize(directory)));
  if (missing.length === 0) return env;
  return { ...env, [key]: [current, ...missing].join(delimiter) };
});

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const windows = (yield* HostProcess.Platform) === "win32";
  // Expand a provider's ~/ paths against its own effective home, even if HOME is set last.
  const configuredHome = environment.findLast(({ name }) =>
    windows ? name.toUpperCase() === "USERPROFILE" : name === "HOME",
  )?.value;
  const home =
    typeof configuredHome === "string" && isAbsolutePath(configuredHome)
      ? configuredHome
      : yield* HostProcess.HomeDirectory;
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  // Scan the copy in place. Avoid allocating a list of every inherited key
  // for a single override, and scan just once for accounts with many overrides.
  if (windows && environment.length === 1) {
    const name = environment[0]!.name.toUpperCase();
    for (const inherited in next) {
      // Uppercasing can expand a name (e.g. ß into SS), so shorter aliases
      // still need a comparison even though configured names are ASCII.
      if (inherited.length <= name.length && inherited.toUpperCase() === name) {
        delete next[inherited];
      }
    }
  } else if (windows) {
    const replaced = new Set(environment.map((variable) => variable.name.toUpperCase()));
    for (const inherited in next) {
      if (replaced.has(inherited.toUpperCase())) delete next[inherited];
    }
  }
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows && environment.length > 1 && Object.hasOwn(next, name)) delete next[name];
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});

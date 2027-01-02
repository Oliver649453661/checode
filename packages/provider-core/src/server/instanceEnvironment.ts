import type { ProviderInstanceEnvironment } from "@cheche/contracts";
import { stripAppImageRuntimeEnv } from "@cheche/shared/appImageRuntimeEnv";
import { withInAppProviderEnvironment } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import { isAbsolutePath } from "@cheche/shared/path";
import {
  ensureLoopbackNoProxy,
  INSTANCE_PROXY_ENV_NAMES,
  isHttpOrHttpsProxyUrl,
  normalizeInstanceProxyUrl,
} from "@cheche/shared/proxyEnv";
import { vendorCliInstallDirectories } from "@cheche/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

const ELECTRON_RUN_AS_NODE_KEY = "ELECTRON_RUN_AS_NODE";
const POSIX_PROXY_OVERRIDE_NAMES = new Set([
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
]);

/** Reads an environment variable case-insensitively on Windows and exact-case on POSIX. */
export function readEnvironmentValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (!env) return undefined;
  if (platform !== "win32") return env[name];
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
}

/**
 * Merges `overrides` onto `base` without leaving duplicate case-variant keys on Windows.
 * An `undefined` override deletes matching keys (all case variants on Windows).
 */
export function mergeEnvironmentVariables(
  base: Readonly<Record<string, string | undefined>> | undefined,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = base ? { ...base } : {};
  if (!overrides) return next;
  const entries = Object.entries(overrides);
  if (entries.length === 0) return next;
  if (platform !== "win32") {
    for (const [name, value] of entries) {
      if (value === undefined) delete next[name];
      else next[name] = value;
    }
    return next;
  }
  // A Windows child receives the first spelling in sort order. Keep only the last override.
  const replaced = new Map<string, [string, string | undefined]>();
  for (const entry of entries) replaced.set(entry[0].toUpperCase(), entry);
  for (const existing of Object.keys(next)) {
    if (replaced.has(existing.toUpperCase())) {
      delete next[existing];
    }
  }
  for (const [name, value] of replaced.values()) {
    if (value === undefined) continue;
    next[name] = value;
  }
  return next;
}

/** Strips the named variables (case-insensitively on Windows) and returns a shallow copy if changed. */
export function omitEnvironmentKeys(
  env: Readonly<Record<string, string | undefined>>,
  names: ReadonlySet<string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (names.size === 0) return { ...env };
  const windows = platform === "win32";
  const matchSet = windows ? new Set(Array.from(names, (name) => name.toUpperCase())) : names;
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (matchSet.has(windows ? key.toUpperCase() : key)) continue;
    next[key] = value;
  }
  return next;
}

/** An environment copied from process.env loses Windows' case-insensitive lookup. */
export function normalizeProviderEnvironmentKeys(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  names: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  let normalized: NodeJS.ProcessEnv | undefined;
  for (const key of Object.keys(env)) {
    const canonical = key.toUpperCase();
    if (key === canonical || !names.has(canonical)) continue;
    normalized ??= { ...env };
    // An explicit canonical key can clear an inherited alias even when its value is undefined.
    if (!Object.hasOwn(normalized, canonical)) {
      normalized[canonical] = env[key] ?? readEnvironmentValue(env, canonical, platform);
    }
    delete normalized[key];
  }
  return normalized ?? env;
}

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
  const pathKeys = windows
    ? Object.keys(env).filter((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? ["PATH"]
      : [];
  const current = windows
    ? (env["PATH"] ??
      env["Path"] ??
      env["path"] ??
      pathKeys.map((name) => env[name]).find((value) => value !== undefined))
    : env["PATH"];
  if (pathKeys.length === 0 || current === undefined) return env;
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
  const nextValue = [current, ...missing].join(delimiter);
  if (!windows) return { ...env, PATH: nextValue };
  const targetKey = pathKeys.length === 1 ? pathKeys[0]! : "PATH";
  const next: NodeJS.ProcessEnv = { ...env };
  for (const name of pathKeys) {
    if (name !== targetKey) delete next[name];
  }
  next[targetKey] = nextValue;
  return next;
});

function isElectronRunAsNodeKey(key: string, windows: boolean): boolean {
  return (
    key.length === ELECTRON_RUN_AS_NODE_KEY.length &&
    (windows ? key.toUpperCase() === ELECTRON_RUN_AS_NODE_KEY : key === ELECTRON_RUN_AS_NODE_KEY)
  );
}

function stripElectronRunAsNode(env: NodeJS.ProcessEnv, windows: boolean): NodeJS.ProcessEnv {
  let found = env[ELECTRON_RUN_AS_NODE_KEY] !== undefined;
  if (!found && windows) {
    for (const key in env) {
      if (isElectronRunAsNodeKey(key, true) && env[key] !== undefined) {
        found = true;
        break;
      }
    }
  }
  if (!found) return env;
  const next: NodeJS.ProcessEnv = {};
  for (const key in env) {
    if (!isElectronRunAsNodeKey(key, windows)) next[key] = env[key];
  }
  return next;
}

function applyInstanceProxyGuards(
  next: NodeJS.ProcessEnv,
  environment: ProviderInstanceEnvironment,
  windows: boolean,
): void {
  let touchedProxy = false;
  let clearedHttpOrHttps = false;
  let setNonEmptyAllProxy = false;
  let explicitlySetNodeUseEnvProxy = false;

  for (const variable of environment) {
    const key = windows ? variable.name.toUpperCase() : variable.name;
    const isProxyKey = windows
      ? INSTANCE_PROXY_ENV_NAMES.has(key) || key === "NODE_USE_ENV_PROXY"
      : POSIX_PROXY_OVERRIDE_NAMES.has(key);
    if (!isProxyKey) continue;
    touchedProxy = true;
    const upper = key.toUpperCase();
    const trimmed = typeof variable.value === "string" ? variable.value.trim() : "";
    if (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY") {
      if (trimmed.length === 0) clearedHttpOrHttps = true;
    } else if (upper === "ALL_PROXY") {
      if (trimmed.length > 0) setNonEmptyAllProxy = true;
    } else if (upper === "NODE_USE_ENV_PROXY") {
      explicitlySetNodeUseEnvProxy = true;
    }
  }
  if (!touchedProxy) return;

  // Single length-guarded pass to collect proxy keys without repeated Object.keys allocations.
  let httpRaw = "";
  let httpsRaw = "";
  let allRaw = "";
  let httpKey: string | undefined;
  let httpsKey: string | undefined;
  let allKey: string | undefined;
  let noProxyRaw: string | undefined;
  let nodeUseEnvProxy = "";
  const allProxyKeys: Array<string> = [];
  const noProxyKeys: Array<string> = [];
  const nodeUseKeys: Array<string> = [];

  if (windows) {
    for (const key in next) {
      const value = next[key];
      if (value === undefined) continue;
      const len = key.length;
      if (len !== 8 && len !== 9 && len !== 10 && len !== 11 && len !== 18) continue;
      const upper = key.toUpperCase();
      if (upper === "HTTP_PROXY" && (key === "HTTP_PROXY" || !httpRaw)) {
        httpRaw = value.trim();
        httpKey = key;
      } else if (upper === "HTTPS_PROXY" && (key === "HTTPS_PROXY" || !httpsRaw)) {
        httpsRaw = value.trim();
        httpsKey = key;
      } else if (upper === "ALL_PROXY") {
        allProxyKeys.push(key);
        if (key === "ALL_PROXY" || !allRaw) {
          allRaw = value.trim();
          allKey = key;
        }
      } else if (upper === "NO_PROXY") {
        noProxyKeys.push(key);
        if (key === "NO_PROXY" || noProxyRaw === undefined) noProxyRaw = value;
      } else if (upper === "NODE_USE_ENV_PROXY") {
        nodeUseKeys.push(key);
        if (key === "NODE_USE_ENV_PROXY" || !nodeUseEnvProxy) nodeUseEnvProxy = value.trim();
      }
    }
  } else {
    httpKey =
      next.http_proxy !== undefined
        ? "http_proxy"
        : next.HTTP_PROXY !== undefined
          ? "HTTP_PROXY"
          : undefined;
    httpsKey =
      next.https_proxy !== undefined
        ? "https_proxy"
        : next.HTTPS_PROXY !== undefined
          ? "HTTPS_PROXY"
          : undefined;
    allKey =
      next.all_proxy !== undefined
        ? "all_proxy"
        : next.ALL_PROXY !== undefined
          ? "ALL_PROXY"
          : undefined;
    httpRaw = (httpKey ? next[httpKey] : "")?.trim() ?? "";
    httpsRaw = (httpsKey ? next[httpsKey] : "")?.trim() ?? "";
    allRaw = (allKey ? next[allKey] : "")?.trim() ?? "";
    noProxyRaw =
      [next.no_proxy, next.NO_PROXY].filter((value) => Boolean(value?.trim())).join(",") ||
      undefined;
    nodeUseEnvProxy = (next.NODE_USE_ENV_PROXY ?? "").trim();
  }

  // Explicit proxy clears (`HTTP_PROXY=""` & `HTTPS_PROXY=""`) must not fall back to host `ALL_PROXY`
  // or trigger Windows registry re-hydration inside Node workers.
  if (clearedHttpOrHttps && !httpRaw && !httpsRaw && !setNonEmptyAllProxy) {
    if (allRaw) {
      if (windows) {
        for (const key of allProxyKeys) delete next[key];
      } else {
        delete next.all_proxy;
      }
      next.ALL_PROXY = "";
    }
    if (!explicitlySetNodeUseEnvProxy) {
      if (windows) {
        for (const key of nodeUseKeys) delete next[key];
      }
      next.NODE_USE_ENV_PROXY = "0";
    }
    return;
  }

  if (!httpRaw && !httpsRaw && !allRaw) return;

  // Node's `NODE_USE_ENV_PROXY=1` (undici) rejects scheme-less `host:port` values; normalize them.
  const normalizedHttp = normalizeInstanceProxyUrl(httpRaw);
  const normalizedHttps = normalizeInstanceProxyUrl(httpsRaw);
  const normalizedAll = normalizeInstanceProxyUrl(allRaw);
  if (httpKey && normalizedHttp && normalizedHttp !== httpRaw) next[httpKey] = normalizedHttp;
  if (httpsKey && normalizedHttps && normalizedHttps !== httpsRaw) next[httpsKey] = normalizedHttps;
  if (allKey && normalizedAll && normalizedAll !== allRaw) next[allKey] = normalizedAll;

  const loopbackSafeNoProxy = ensureLoopbackNoProxy(noProxyRaw);
  if (windows) {
    for (const key of noProxyKeys) {
      if (key !== "NO_PROXY") delete next[key];
    }
    next.NO_PROXY = loopbackSafeNoProxy;
  } else {
    next.NO_PROXY = loopbackSafeNoProxy;
    if (next.no_proxy !== undefined) next.no_proxy = loopbackSafeNoProxy;
  }

  const hasActiveHttpProxy =
    isHttpOrHttpsProxyUrl(normalizedHttp) || isHttpOrHttpsProxyUrl(normalizedHttps);
  if (hasActiveHttpProxy && nodeUseEnvProxy !== "0" && !nodeUseEnvProxy) {
    if (windows) {
      for (const key of nodeUseKeys) {
        if (key !== "NODE_USE_ENV_PROXY") delete next[key];
      }
    }
    next.NODE_USE_ENV_PROXY = "1";
  }
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const windows = (yield* HostProcess.Platform) === "win32";
  // Commands the agent runs inherit this env; AppImage mounts and desktop Electron-as-Node must not leak.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  if (!environment || environment.length === 0) {
    return stripElectronRunAsNode(hostEnv, windows);
  }

  // Expand a provider's ~/ paths against its own effective home, even if HOME is set last.
  const configuredHome = environment.findLast(({ name }) =>
    windows ? name.toUpperCase() === "USERPROFILE" : name === "HOME",
  )?.value;
  const home =
    typeof configuredHome === "string" && isAbsolutePath(configuredHome)
      ? configuredHome
      : yield* HostProcess.HomeDirectory;

  const singleUpperName =
    windows && environment.length === 1 ? environment[0]!.name.toUpperCase() : undefined;
  let replacedUpperNames: Set<string> | undefined;
  let maxReplacedLength = 0;
  if (windows && environment.length > 1) {
    replacedUpperNames = new Set<string>();
    for (const variable of environment) {
      const upper = variable.name.toUpperCase();
      replacedUpperNames.add(upper);
      if (upper.length > maxReplacedLength) maxReplacedLength = upper.length;
    }
  }

  // Single-pass copy avoids V8 dictionary transitions from post-clone deletes on Windows.
  const next: NodeJS.ProcessEnv = {};
  for (const inherited in hostEnv) {
    if (isElectronRunAsNodeKey(inherited, windows)) continue;
    if (windows) {
      // Unicode `.toUpperCase()` can expand length (e.g. `ß` -> `SS`), never shrink it.
      if (singleUpperName !== undefined) {
        if (
          inherited.length <= singleUpperName.length &&
          inherited.toUpperCase() === singleUpperName
        ) {
          continue;
        }
      } else if (
        replacedUpperNames !== undefined &&
        inherited.length <= maxReplacedLength &&
        replacedUpperNames.has(inherited.toUpperCase())
      ) {
        continue;
      }
    }
    next[inherited] = hostEnv[inherited];
  }

  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") {
      delete next[name];
    } else {
      if (windows && environment.length > 1 && Object.hasOwn(next, name)) delete next[name];
      next[name] = expandHomeVariable(name, variable.value, home);
    }
  }

  applyInstanceProxyGuards(next, environment, windows);
  return next;
});

/** Applies in-app shims and non-C temp defaults before instance overrides so explicit settings win. */
export const resolveInAppProviderEnvironment = Effect.fnUntraced(function* (
  baseDir: string,
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv?: NodeJS.ProcessEnv,
) {
  const inherited = baseEnv ?? (yield* HostProcess.Environment);
  return yield* mergeProviderInstanceEnvironment(
    environment,
    withInAppProviderEnvironment(baseDir, inherited),
  );
});

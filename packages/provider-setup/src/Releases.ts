// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import type { CliRecipe, ReleaseResolutionContext } from "./Recipes.ts";
import {
  LifecycleError,
  type LifecycleRuntime,
  type ReleaseAsset,
  type ReleaseDigest,
} from "./Types.ts";

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();
// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostArch = (): string => NodeOS.arch();

function assertAllowedReleaseUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LifecycleError("verify", `Invalid ${label} URL: ${rawUrl}`);
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]")
  ) {
    return parsed.toString();
  }
  throw new LifecycleError("verify", `Refusing insecure non-HTTPS ${label} URL: ${rawUrl}`);
}

function assertValidReleaseDigest(digest: ReleaseDigest, displayName: string): void {
  const expectedHexLen = digest.algorithm === "sha512" ? 128 : 64;
  if (digest.value.length !== expectedHexLen || !/^[0-9a-f]+$/i.test(digest.value)) {
    throw new LifecycleError(
      "verify",
      `Release manifest for ${displayName} is missing a valid ${digest.algorithm} integrity digest.`,
    );
  }
}

/** Fetch the recipe's manifest and pick this machine's asset (enforcing HTTPS & integrity digests). */
export async function resolveLatest(
  recipe: CliRecipe,
  runtime: LifecycleRuntime,
  options?: {
    baseUrlOverride?: string | undefined;
    platform?: NodeJS.Platform | undefined;
    arch?: string | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<ReleaseAsset> {
  if (options?.signal?.aborted) {
    throw new LifecycleError("cancelled", "Download cancelled.");
  }
  const platform = options?.platform ?? hostPlatform();
  const arch = options?.arch ?? hostArch();
  const base = options?.baseUrlOverride ?? recipe.releaseBase;
  if (base === undefined) {
    throw new LifecycleError(
      "unsupported",
      `${recipe.displayName} does not support in-app installation; configure its executable path manually.`,
    );
  }
  assertAllowedReleaseUrl(base, "release mirror/base");

  const MANIFEST_FETCH_TIMEOUT_MS = 30_000;

  const fetchChecked = async <T>(
    rawUrl: string,
    label: string,
    readBody: (response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>) => Promise<T>,
  ): Promise<T> => {
    const allowedUrl = assertAllowedReleaseUrl(rawUrl, label);
    const timeoutSignal = AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS);
    const requestSignal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
    try {
      response = await runtime.fetch(allowedUrl, {
        redirect: "follow",
        signal: requestSignal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new LifecycleError("cancelled", "Download cancelled.");
      }
      if (timeoutSignal.aborted) {
        throw new LifecycleError("fetch", `Timed out reaching ${label} for ${recipe.displayName}.`);
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new LifecycleError("cancelled", "Download cancelled.");
      }
      throw new LifecycleError("fetch", `Failed to reach ${label} for ${recipe.displayName}.`);
    }
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => undefined);
      throw new LifecycleError("fetch", `${label} request failed (HTTP ${response.status}).`);
    }
    try {
      return await readBody(response);
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new LifecycleError("cancelled", "Download cancelled.");
      }
      if (timeoutSignal.aborted) {
        throw new LifecycleError("fetch", `Timed out reading ${label} for ${recipe.displayName}.`);
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new LifecycleError("cancelled", "Download cancelled.");
      }
      throw new LifecycleError("fetch", `Failed to parse ${label} for ${recipe.displayName}.`);
    }
  };

  let asset: ReleaseAsset | undefined;
  if (recipe.resolveAsset) {
    const context: ReleaseResolutionContext = {
      base,
      baseUrlOverride: options?.baseUrlOverride,
      platform,
      arch,
      fetchJson: (url, label = "release manifest") =>
        fetchChecked(url, label, (response) => response.json()),
      fetchText: (url, label = "release manifest") =>
        fetchChecked(url, label, (response) => response.text()),
    };
    asset = await recipe.resolveAsset(context);
  } else {
    const manifestUrl = recipe.releaseUrl(base, platform, arch);
    const manifest: unknown = await fetchChecked(manifestUrl, "release manifest", (response) =>
      response.json(),
    );
    asset = recipe.selectAsset(platform, arch, manifest);
  }
  if (asset === undefined) {
    throw new LifecycleError(
      "fetch",
      `No compatible ${recipe.displayName} release asset found for ${platform}/${arch}.`,
    );
  }
  assertValidReleaseDigest(asset.digest, recipe.displayName);

  let resolvedUrl = asset.url;
  if (!resolvedUrl.startsWith("http:") && !resolvedUrl.startsWith("https:")) {
    resolvedUrl = `${base.replace(/\/+$/, "")}/${resolvedUrl.replace(/^\/+/, "")}`;
  }
  const NPM_OFFICIAL_ORIGIN = "https://registry.npmjs.org/";
  if (
    options?.baseUrlOverride !== undefined &&
    recipe.releaseBase?.replace(/\/+$/, "") === "https://registry.npmjs.org" &&
    resolvedUrl.startsWith(NPM_OFFICIAL_ORIGIN)
  ) {
    const mirrorPrefix = `${options.baseUrlOverride.replace(/\/+$/, "")}/`;
    resolvedUrl = `${mirrorPrefix}${resolvedUrl.slice(NPM_OFFICIAL_ORIGIN.length)}`;
  }
  assertAllowedReleaseUrl(resolvedUrl, "release asset");
  return { ...asset, url: resolvedUrl };
}

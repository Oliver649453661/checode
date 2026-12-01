// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import type { CliRecipe } from "./Recipes.ts";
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
  const manifestUrl = recipe.releaseUrl(base, platform, arch);
  assertAllowedReleaseUrl(manifestUrl, "release manifest");

  let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
  try {
    response = await runtime.fetch(manifestUrl, {
      redirect: "follow",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (options?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    throw new LifecycleError(
      "fetch",
      `Failed to reach release manifest for ${recipe.displayName}.`,
    );
  }
  if (!response.ok) {
    throw new LifecycleError("fetch", `Release manifest request failed (HTTP ${response.status}).`);
  }
  const manifest: unknown = await response.json();
  const asset = recipe.selectAsset(platform, arch, manifest);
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

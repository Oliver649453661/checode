// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import type { CliRecipe } from "./Recipes.ts";
import { LifecycleError, type LifecycleRuntime, type ReleaseAsset } from "./Types.ts";

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();
// oxlint-disable-next-line checode/no-global-process-runtime -- Default host values when caller omits explicit platform/arch.
const hostArch = (): string => NodeOS.arch();

/** Fetch the recipe's manifest and pick this machine's asset (supporting mirrors & cancellation). */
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
  const platform = options?.platform ?? hostPlatform();
  const arch = options?.arch ?? hostArch();
  const base = options?.baseUrlOverride ?? recipe.releaseBase;
  if (base === undefined) {
    throw new LifecycleError(
      "unsupported",
      `${recipe.displayName} does not support in-app installation; configure its executable path manually.`,
    );
  }
  let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
  try {
    response = await runtime.fetch(recipe.releaseUrl(base, platform, arch), {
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
  if (!asset.url.startsWith("http:") && !asset.url.startsWith("https:")) {
    return { ...asset, url: `${base}${asset.url}` };
  }
  const NPM_OFFICIAL_ORIGIN = "https://registry.npmjs.org/";
  if (
    options?.baseUrlOverride !== undefined &&
    recipe.releaseBase?.replace(/\/+$/, "") === "https://registry.npmjs.org" &&
    asset.url.startsWith(NPM_OFFICIAL_ORIGIN)
  ) {
    const mirrorPrefix = `${options.baseUrlOverride.replace(/\/+$/, "")}/`;
    return { ...asset, url: `${mirrorPrefix}${asset.url.slice(NPM_OFFICIAL_ORIGIN.length)}` };
  }
  return asset;
}

import type { CliRecipe } from "./Recipes.ts";
import { LifecycleError, type LifecycleRuntime, type ReleaseAsset } from "./Types.ts";

/**
 * Fetch the recipe's manifest and pick this machine's asset. The base URL can
 * be overridden (mirror / reverse proxy) per CLI — the package never reads
 * proxy config from env; the server injects fetch and the override.
 */
export async function resolveLatest(
	recipe: CliRecipe,
	runtime: LifecycleRuntime,
	options?: { baseUrlOverride?: string | undefined },
): Promise<ReleaseAsset> {
	const base = options?.baseUrlOverride ?? recipe.releaseBase;
	if (base === undefined) {
		throw new LifecycleError(
			"unsupported",
			`${recipe.displayName} does not support in-app installation; configure its executable path manually.`,
		);
	}
	let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
	try {
		response = await runtime.fetch(recipe.releaseUrl(base), { redirect: "follow" });
	} catch {
		throw new LifecycleError("fetch", `Failed to reach release manifest for ${recipe.displayName}.`);
	}
	if (!response.ok) {
		throw new LifecycleError(
			"fetch",
			`Release manifest request failed (HTTP ${response.status}).`,
		);
	}
	const manifest: unknown = await response.json();
	const asset = recipe.selectAsset(process.platform, process.arch, manifest);
	if (asset === undefined) {
		throw new LifecycleError(
			"fetch",
			`No compatible ${recipe.displayName} release asset found for ${process.platform}/${process.arch}.`,
		);
	}
	if (!asset.url.startsWith("http:") && !asset.url.startsWith("https:")) {
		return { ...asset, url: `${base}${asset.url}` };
	}
	return asset;
}

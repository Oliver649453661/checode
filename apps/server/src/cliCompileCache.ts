// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { pruneCompileCacheDirectory, resolveCliDataRoot } from "@cheche/shared/DataHome";

function cliCacheDirectory(platform: NodeJS.Platform): string {
  if (platform !== "win32") {
    const cache =
      process.env.XDG_CACHE_HOME ||
      (platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir());
    return NodePath.join(cache, "checode", "compile-cache");
  }
  const { values } = NodeUtil.parseArgs({
    args: process.argv.slice(2),
    options: { "base-dir": { type: "string" } },
    strict: false,
    allowPositionals: true,
  });
  const raw = values["base-dir"];
  const root = resolveCliDataRoot(typeof raw === "string" ? raw : undefined, {
    homeDirectory: NodeOS.homedir(),
    platform,
    env: process.env,
    persistMarker: false,
  });
  return NodePath.win32.join(root, "cache", "compile-cache");
}

export function enableCliCompileCache(): void {
  try {
    // Packaged desktop preloads its prepared cache before entering the CLI.
    if (
      !process.env.APPIMAGE &&
      (process.env.NODE_DISABLE_COMPILE_CACHE === "1" || NodeModule.getCompileCacheDir?.())
    )
      return;
    // oxlint-disable-next-line checode/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
    const directory = cliCacheDirectory(process.platform);
    if (process.env.APPIMAGE) {
      // AppImage paths change each launch. Defer cleanup of older engine folders off cold start.
      // @effect-diagnostics-next-line globalTimers:off -- Pre-Effect bootstrap; unreffed timer avoids keeping CLI exits alive.
      setTimeout(() => {
        try {
          for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory() && /^v\d/.test(entry.name)) {
              NodeFS.rmSync(NodePath.join(directory, entry.name), { recursive: true, force: true });
            }
          }
        } catch {}
      }, 0).unref();
      return;
    }
    NodeModule.enableCompileCache(directory);
    const activeDir = NodeModule.getCompileCacheDir?.();
    if (activeDir) {
      // Defer stale compile-cache pruning off the critical cold-start path.
      // @effect-diagnostics-next-line globalTimers:off -- Pre-Effect bootstrap; unreffed timer avoids keeping CLI exits alive.
      setTimeout(() => {
        try {
          pruneCompileCacheDirectory({ cacheRoot: directory, activeDir, runtimeKind: "node" });
        } catch {}
      }, 0).unref();
    }
  } catch {}
}

// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import {
  applyDataHomeTempEnvironment,
  isNonSystemWindowsDrivePath,
  pruneCompileCacheDirectory,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";

type CompileCacheModule = typeof NodeModule & {
  readonly getCompileCacheDir?: () => string | undefined;
};

export function enableCliCompileCache(): void {
  try {
    // SEA has no separate modules to cache.
    if (NodeSea.isSea()) return;
    // oxlint-disable-next-line checode/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
    const platform = process.platform;
    const baseDir = resolveDefaultCheBaseDir({
      homeDirectory: NodeOS.homedir(),
      platform,
      persistMarker: false,
    });
    if (platform === "win32" && isNonSystemWindowsDrivePath(baseDir)) {
      const redirected = applyDataHomeTempEnvironment(baseDir, process.env);
      for (const key of ["TMP", "TEMP", "TMPDIR", "NPM_CONFIG_CACHE"] as const) {
        if (redirected[key]) process.env[key] = redirected[key];
      }
    }
    const directory =
      platform === "win32" && isNonSystemWindowsDrivePath(baseDir)
        ? NodePath.win32.join(baseDir, "cache", "compile-cache")
        : NodePath.join(
            process.env.XDG_CACHE_HOME ||
              (platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir()),
            "checode",
            "compile-cache",
          );
    if (process.env.APPIMAGE) {
      // AppImage paths change each launch. Older shims cached anyway, filling Node's engine folders.
      for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && /^v\d/.test(entry.name)) {
          NodeFS.rmSync(NodePath.join(directory, entry.name), { recursive: true, force: true });
        }
      }
      return;
    }
    const result = NodeModule.enableCompileCache(directory);
    const activeDir =
      (typeof result === "object" && result !== null && "directory" in result
        ? (result as { readonly directory?: string }).directory
        : undefined) ?? (NodeModule as CompileCacheModule).getCompileCacheDir?.();
    pruneCompileCacheDirectory({
      cacheRoot: directory,
      activeDir,
      runtimeKind: "node",
    });
  } catch {}
}

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  applyDataHomeTempEnvironment,
  isNonSystemWindowsDrivePath,
  pruneCompileCacheDirectory,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

type CompileCacheModule = typeof NodeModule & {
  readonly getCompileCacheDir?: () => string | undefined;
};

// Redirect temp & V8 compile cache onto the data drive on Windows before any runtime module loads.
try {
  // oxlint-disable-next-line checode/no-global-process-runtime -- Loads before any Effect runtime.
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
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    const directory =
      platform === "win32" && isNonSystemWindowsDrivePath(baseDir)
        ? NodePath.win32.join(baseDir, "cache", "compile-cache")
        : NodePath.join(
            platform === "linux"
              ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
              : NodeOS.tmpdir(),
            "checode",
            "compile-cache",
          );
    const prepared =
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      const result = NodeModule.enableCompileCache(directory);
      const activeDir =
        (typeof result === "object" && result !== null && "directory" in result
          ? (result as { readonly directory?: string }).directory
          : undefined) ?? (NodeModule as CompileCacheModule).getCompileCacheDir?.();
      pruneCompileCacheDirectory({
        cacheRoot: directory,
        activeDir,
        runtimeKind: process.env.ELECTRON_RUN_AS_NODE === "1" ? "node" : "electron",
      });
    }
  }
} catch {}

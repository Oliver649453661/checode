// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  isNonSystemWindowsDrivePath,
  pruneCompileCacheDirectory,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Enable the V8 cache before the desktop module graph loads.
try {
  // oxlint-disable-next-line checode/no-global-process-runtime -- Loads before any Effect runtime.
  const platform = process.platform;
  const baseDir = resolveDefaultCheBaseDir({
    homeDirectory: NodeOS.homedir(),
    platform,
    persistMarker: false,
  });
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
      NodeModule.enableCompileCache(directory);
      const activeDir = NodeModule.getCompileCacheDir?.();
      if (activeDir) {
        const runtimeKind = process.env.ELECTRON_RUN_AS_NODE === "1" ? "node" : "electron";
        // Defer stale compile-cache pruning off the critical cold-start path.
        // @effect-diagnostics-next-line globalTimers:off -- Pre-Effect bootstrap; unreffed timer avoids keeping CLI exits alive.
        setTimeout(() => {
          try {
            pruneCompileCacheDirectory({ cacheRoot: directory, activeDir, runtimeKind });
          } catch {}
        }, 0).unref();
      }
    }
  }
} catch {}

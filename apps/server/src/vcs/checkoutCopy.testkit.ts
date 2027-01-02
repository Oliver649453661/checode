// @effect-diagnostics nodeBuiltinImport:off - Copy the Git fixture with its original mtimes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as HostProcess from "@cheche/shared/HostProcess";

/** Emulates clonefile for the checkout and index fixtures. */
export function checkoutCopy(git: (args: ReadonlyArray<string>) => string) {
  const windows = HostProcess.Platform.defaultValue() === "win32";
  if (windows) {
    // Git for Windows reports zero inodes and creation time, unlike Node's NTFS stats.
    git(["config", "--local", "core.symlinks", "true"]);
    git(["config", "--local", "core.checkStat", "minimal"]);
    git(["config", "--local", "core.trustctime", "false"]);
  }
  // Another MSYS installation's cp can silently turn a symlink into a regular file.
  const cp = windows
    ? NodePath.resolve(git(["--exec-path"]).trim(), "../../../usr/bin/cp.exe")
    : "cp";
  const options = windows ? { env: { ...process.env, MSYS: "winsymlinks:nativestrict" } } : {};
  return (source: string, destination: string) => {
    NodeChildProcess.execFileSync(cp, ["-a", source, destination], options);
  };
}

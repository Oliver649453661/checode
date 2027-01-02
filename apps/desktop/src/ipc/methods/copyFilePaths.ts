// @effect-diagnostics nodeBuiltinImport:off -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isNetworkPath } from "@cheche/shared/path";

/** One path segment this OS accepts. A remote environment chose the name, so it is untrusted. */
export function copiedFileName(name: string, platform: NodeJS.Platform): string {
  const windows = platform === "win32";
  // On Windows, one byte is left for the prefix below.
  const maxBytes = windows ? 254 : 255;
  const safe = name.replace(windows ? /[<>:"/\\|?*\p{Cc}]/gu : /[/\0]/g, "_");
  const extension = /\.[^.]{1,32}$/.exec(safe)?.[0] ?? "";
  let remaining = maxBytes - Buffer.byteLength(extension);
  let short = "";
  for (const char of safe.slice(0, safe.length - extension.length)) {
    remaining -= Buffer.byteLength(char);
    if (remaining < 0) break;
    short += char;
  }
  short += extension;
  if (windows) {
    // Windows drops trailing dots and spaces, and device names stay reserved with an extension.
    short = short
      .replace(/[. ]+$/, "")
      .replace(/^(?=(?:con|prn|aux|nul|(?:com|lpt)[\d¹²³]) *(?:\.|$))/i, "_");
  }
  return /^\.{0,2}$/.test(short) ? "file" : short;
}

function isPosixFdPath(filePath: string): boolean {
  return (
    filePath === "/dev/fd" ||
    filePath.startsWith("/dev/fd/") ||
    filePath === "/proc/self/fd" ||
    filePath.startsWith("/proc/self/fd/")
  );
}

export function protectedRoots(environment: {
  readonly stateDir?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly appDataDirectory?: string | undefined;
}): ReadonlyArray<string> {
  return [environment.stateDir, environment.baseDir, environment.appDataDirectory].filter(
    (root): root is string => typeof root === "string" && root.length > 0,
  );
}

// Let the server enforce access rules for files in CheCode's own directories.
export async function hostFileOutsideState(
  requested: string,
  protectedRoots: ReadonlyArray<string>,
): Promise<string | null> {
  // Resolving a network path makes Windows sign in to its host; the server decides on those.
  if (!NodePath.isAbsolute(requested) || isNetworkPath(requested) || isPosixFdPath(requested)) {
    return null;
  }
  try {
    const roots = Array.from(new Set(protectedRoots.filter((root) => root.length > 0)));
    const [file, ...resolvedRoots] = await Promise.all([
      NodeFSP.realpath(requested),
      ...roots.map((root) => NodeFSP.realpath(root).catch(() => NodePath.resolve(root))),
    ]);
    if (isPosixFdPath(file)) return null;
    for (const root of resolvedRoots) {
      const relative = NodePath.relative(root, file);
      if (
        !NodePath.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(`..${NodePath.sep}`)
      ) {
        return null;
      }
    }
    return (await NodeFSP.stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

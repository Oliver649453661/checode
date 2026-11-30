// @effect-diagnostics nodeBuiltinImport:off -- Windows file-link fallback needs exclusive creation and atomic replacement.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { acquireServiceSelectionLock } from "../../cloud/serviceSelectionLock.ts";

export const WINDOWS_SHADOW_METADATA = ".checode-shadow-config";

export const isShadowConfigFile = (name: string) =>
  /\.(?:toml|md|rules|ya?ml)$/iu.test(name) || /^instructions\.txt$/iu.test(name);

const digest = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await NodeFSP.readFile(file);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function publishFile(
  destination: string,
  bytes: Buffer | string,
  directory: string,
  exclusive = false,
) {
  const temporary = NodePath.join(directory, NodeCrypto.randomUUID());
  try {
    await NodeFSP.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    if (exclusive) await NodeFSP.link(temporary, destination);
    else await NodeFSP.rename(temporary, destination);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}

/** Return false when a separately edited or pre-existing shadow file needs the user's choice. */
export async function syncWindowsShadowConfig(shared: string, shadow: string, name: string) {
  const metadata = NodePath.join(shadow, WINDOWS_SHADOW_METADATA);
  const marker = NodePath.join(metadata, name + ".sha256");
  const destination = NodePath.join(shadow, name);
  const release = await acquireServiceSelectionLock(marker);
  try {
    const previous = (await readOptional(marker))?.toString("utf8").trim().split("\n");
    const info = await NodeFSP.lstat(destination).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (info && (!info.isFile() || !previous)) return false;
    const source = await readOptional(NodePath.join(shared, name));
    const existing = info && digest(await NodeFSP.readFile(destination));
    const owned = !existing || previous?.includes(existing);
    if (source === undefined) {
      if (!owned) return false;
      if (info) await NodeFSP.unlink(destination);
      await NodeFSP.rm(marker, { force: true });
      return true;
    }
    const next = digest(source);
    if (existing !== next && !owned) return false;
    if (next === existing && previous?.length === 1 && previous[0] === next) return true;
    // Accept either version after an interruption between the file and receipt renames.
    await publishFile(marker, existing ? existing + "\n" + next : next, metadata);
    if (existing !== next) await publishFile(destination, source, metadata, !info);
    await publishFile(marker, next, metadata);
    return true;
  } finally {
    release();
  }
}

export async function listMirroredWindowsConfigs(shadow: string): Promise<ReadonlyArray<string>> {
  try {
    return (await NodeFSP.readdir(NodePath.join(shadow, WINDOWS_SHADOW_METADATA)))
      .filter((name) => name.endsWith(".sha256"))
      .map((name) => name.slice(0, -".sha256".length))
      .filter(isShadowConfigFile);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

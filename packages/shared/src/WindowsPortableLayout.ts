// @effect-diagnostics nodeBuiltinImport:off -- The desktop and CLI both select their data before Effect starts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { pathForRoot } from "./NodePath.ts";
import { windowsSystem32Path } from "./windowsSystem.ts";

export const PORTABLE_LAYOUT_RECEIPT = ".checode-layout";
const SID = /^S-1-\d+(?:-\d+){1,15}$/i;
let accountSid: string | undefined;

function currentAccountSid(): string {
  if (accountSid) return accountSid;
  const csv = NodeChildProcess.execFileSync(
    windowsSystem32Path(process.env, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
  );
  const sid = /,"([^"]+)"\s*$/.exec(csv)?.[1];
  if (!sid || !SID.test(sid)) throw new Error("Could not identify the Windows account.");
  accountSid = sid.toUpperCase();
  return accountSid;
}

function readReceipt(file: string): string | undefined {
  try {
    return NodeFS.readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Older per-user installs keep data in data/, and machine installs provision data/<SID>/ for each account. */
export function readWindowsPortableLayout(
  root: string,
  getSid = currentAccountSid,
): { readonly dataRoot: string } | { readonly error: string } | undefined {
  const path = pathForRoot(root);
  try {
    const receipt = readReceipt(path.join(root, PORTABLE_LAYOUT_RECEIPT));
    if (receipt === undefined) return undefined;
    const appScope = readReceipt(path.join(root, "app", "checode-install-scope"));
    if (appScope !== undefined && appScope !== receipt)
      return { error: `The CheCode program and data installation scopes disagree in ${root}.` };
    const owner = receipt.startsWith("user:") ? receipt.slice(5) : "";
    if (receipt !== "all" && !SID.test(owner))
      return { error: `Invalid CheCode installation scope in ${root}.` };
    const sid = getSid().toUpperCase();
    if (!SID.test(sid)) return { error: "Could not identify the Windows account." };
    if (owner && owner.toUpperCase() !== sid)
      return { error: `The CheCode installation at ${root} belongs to another Windows account.` };
    const data = path.join(root, "data");
    const dataRoot = receipt === "all" ? path.join(data, sid) : data;
    for (const directory of new Set([data, dataRoot])) {
      if (!NodeFS.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
        return { error: `The portable CheCode data directory is missing or linked: ${directory}.` };
    }
    return { dataRoot };
  } catch (cause) {
    return {
      error: `Could not read the portable CheCode installation at ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/** A saved locator can outlive a change from a user installation to a machine installation. */
export function savedPortableLayoutRoot(dataRoot: string): string | undefined {
  const path = pathForRoot(dataRoot);
  const data = SID.test(path.basename(dataRoot)) ? path.dirname(dataRoot) : dataRoot;
  return path.basename(data).toLowerCase() === "data" ? path.dirname(data) : undefined;
}

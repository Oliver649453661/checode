// @effect-diagnostics nodeBuiltinImport:off -- native packages in the bundled server resolve through createRequire.
import * as NodeModule from "node:module";

const requireForFfi = NodeModule.createRequire(import.meta.url);
const library = "checode-agent-jobs";
let ffi: typeof import("ffi-rs") | undefined;
const loadKernel = () => {
  if (!ffi) {
    const binding = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    binding.open({ library, path: "kernel32.dll" });
    ffi = binding;
  }
  return ffi;
};

function call(funcName: string, args: readonly (bigint | number)[], handle = false) {
  const { DataType, load } = loadKernel();
  return load({
    library,
    funcName,
    retType: handle ? DataType.BigInt : DataType.I32,
    paramsType: args.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
    paramsValue: [...args],
  }) as bigint | number;
}

function release(handle: bigint) {
  if (!handle) return;
  try {
    call("CloseHandle", [handle]);
  } catch {
    // A native teardown failure must not prevent the regular process finalizer.
  }
}

/** Bind the just-spawned agent to a private job. Only the owning session's teardown ends it. */
export function windowsKillJob(pid: number): (() => void) | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid || pid > 0xffff_ffff) return;
  let job = 0n;
  let child = 0n;
  try {
    // PROCESS_SET_QUOTA | PROCESS_TERMINATE are required by AssignProcessToJobObject.
    child = call("OpenProcess", [0x0101, 0, pid], true) as bigint;
    if (!child) return;
    job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (!job || !call("AssignProcessToJobObject", [job, child])) return;
    let owned = job;
    job = 0n;
    return () => {
      if (!owned) return;
      const handle = owned;
      owned = 0n;
      try {
        call("TerminateJobObject", [handle, 1]);
      } catch {
        // The normal process teardown still owns the direct child.
      } finally {
        release(handle);
      }
    };
  } catch {
    // Some hosts forbid nested jobs. Keep ordinary process teardown working.
    return undefined;
  } finally {
    release(child);
    release(job);
  }
}

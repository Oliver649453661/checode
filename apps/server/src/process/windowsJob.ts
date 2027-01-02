import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";

const KERNEL32 = "checode-agent-jobs";
// AssignProcessToJobObject needs the first two rights; GetProcessTimes needs the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows: LimitFlags DWORD at byte offset 16.
const EXTENDED_LIMIT_INFO_BYTES = 144;

let ffi: typeof import("ffi-rs") | null | undefined;
const loadKernel = () => {
  if (ffi === undefined) {
    const binding = resolveNativeModule<typeof import("ffi-rs")>("ffi-rs", {
      moduleUrl: import.meta.url,
    });
    if (binding !== null) {
      binding.open({ library: KERNEL32, path: "kernel32.dll" });
    }
    ffi = binding;
  }
  return ffi ?? undefined;
};

function call(
  kernel: typeof import("ffi-rs"),
  funcName: string,
  args: readonly (bigint | number)[],
  handle = false,
) {
  const { DataType, load } = kernel;
  return load({
    library: KERNEL32,
    funcName,
    retType: handle ? DataType.BigInt : DataType.I32,
    paramsType: args.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
    paramsValue: [...args],
  }) as bigint | number;
}

function release(kernel: typeof import("ffi-rs"), handle: bigint) {
  if (!handle || handle === -1n || handle === 0xffffffffffffffffn) return;
  try {
    call(kernel, "CloseHandle", [handle]);
  } catch {
    // A native teardown failure must not prevent the regular process finalizer.
  }
}

const openProcess = (kernel: typeof import("ffi-rs"), pid: number) =>
  call(
    kernel,
    "OpenProcess",
    [PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
    true,
  ) as bigint;

/** Creation time as a FILETIME count; GetProcessTimes also writes exit, kernel and user times. */
const creationTime = (kernel: typeof import("ffi-rs"), handle: bigint): bigint | undefined => {
  const { DataType, load } = kernel;
  const created = Buffer.alloc(8);
  const exit = Buffer.alloc(8);
  const kernelTime = Buffer.alloc(8);
  const user = Buffer.alloc(8);
  const ok = load({
    library: KERNEL32,
    funcName: "GetProcessTimes",
    retType: DataType.I32,
    paramsType: [
      DataType.BigInt,
      DataType.U8Array,
      DataType.U8Array,
      DataType.U8Array,
      DataType.U8Array,
    ],
    paramsValue: [handle, created, exit, kernelTime, user],
  }) as number;
  return ok !== 0 ? created.readBigUInt64LE(0) : undefined;
};

const parentByPid = (kernel: typeof import("ffi-rs")) => {
  const parents = new Map<number, number>();
  const { DataType, load } = kernel;
  const snapshot = call(
    kernel,
    "CreateToolhelp32Snapshot",
    [TH32CS_SNAPPROCESS, 0],
    true,
  ) as bigint;
  if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return parents;
  try {
    const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
    for (let next = "Process32FirstW"; ; next = "Process32NextW") {
      entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
      const ok = load({
        library: KERNEL32,
        funcName: next,
        retType: DataType.I32,
        paramsType: [DataType.BigInt, DataType.U8Array],
        paramsValue: [snapshot, entry],
      }) as number;
      if (ok === 0) return parents;
      parents.set(entry.readUInt32LE(8), entry.readUInt32LE(32));
    }
  } finally {
    release(kernel, snapshot);
  }
};

const enableKillOnJobClose = (kernel: typeof import("ffi-rs"), job: bigint) => {
  const { DataType, load } = kernel;
  const info = Buffer.alloc(EXTENDED_LIMIT_INFO_BYTES);
  info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
  return (
    (load({
      library: KERNEL32,
      funcName: "SetInformationJobObject",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32],
      paramsValue: [job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, info.length],
    }) as number) !== 0
  );
};

const assign = (kernel: typeof import("ffi-rs"), job: bigint, processHandle: bigint) =>
  call(kernel, "AssignProcessToJobObject", [job, processHandle], false) !== 0;

// JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
const jobPids = (kernel: typeof import("ffi-rs"), job: bigint): ReadonlyArray<number> => {
  try {
    const { DataType, load } = kernel;
    let capacity = 64;
    while (capacity <= 65536) {
      const buffer = Buffer.alloc(8 + capacity * 8);
      const ok = load({
        library: KERNEL32,
        funcName: "QueryInformationJobObject",
        retType: DataType.I32,
        paramsType: [
          DataType.BigInt,
          DataType.U32,
          DataType.U8Array,
          DataType.U32,
          DataType.BigInt,
        ],
        paramsValue: [job, 3, buffer, buffer.length, 0n],
      }) as number;
      const assigned = buffer.readUInt32LE(0);
      const count = buffer.readUInt32LE(4);
      if (assigned > capacity) {
        capacity = Math.max(assigned + 16, capacity * 2);
        continue;
      }
      if (ok === 0 || count > capacity) break;
      return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
    }
  } catch {
    // Teardown races return an empty PID list rather than throwing.
  }
  return [];
};

/**
 * A launcher such as cmd.exe for a `.cmd` shim can start the real agent before it joins the job,
 * so its descendants that already run join too. Only processes created at or after their parent count.
 */
const assignDescendants = (
  kernel: typeof import("ffi-rs"),
  job: bigint,
  rootPid: number,
  rootCreated: bigint,
) => {
  const parents = parentByPid(kernel);
  const held = new Set([rootPid]);
  const createdByPid = new Map<number, bigint>([[rootPid, rootCreated]]);
  const seen = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, parent] of parents) {
      if (seen.has(pid) || !held.has(parent)) continue;
      seen.add(pid);
      const child = openProcess(kernel, pid);
      if (!child || child === -1n || child === 0xffffffffffffffffn) continue;
      try {
        const created = creationTime(kernel, child);
        const parentCreated = createdByPid.get(parent) ?? rootCreated;
        if (created !== undefined && created >= parentCreated && assign(kernel, job, child)) {
          held.add(pid);
          createdByPid.set(pid, created);
          grew = true;
        }
      } finally {
        release(kernel, child);
      }
    }
  }
};

export interface WindowsKillJob {
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

/**
 * Puts a running process and what it has started so far in a new job object. What they start
 * later joins the job and stays in it after its launching shell exits, so ending the job also
 * ends background work no tree kill reaches. Undefined when the process could not be put in a job.
 */
export function windowsKillJob(
  pid: number,
  options?: {
    readonly arch?: NodeJS.Architecture;
    readonly binding?: typeof import("ffi-rs");
  },
): WindowsKillJob | undefined {
  // oxlint-disable-next-line checode/no-global-process-runtime -- synchronous Win32 JobObject helper outside Effect.
  const arch = options?.arch ?? process.arch;
  // PROCESSENTRY32W and JobObjectBasicProcessIdList offsets assume 64-bit pointers.
  if (arch !== "x64" && arch !== "arm64") return;
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid || pid > 0xffff_ffff) return;
  let kernel: typeof import("ffi-rs") | undefined;
  let job = 0n;
  let child = 0n;
  try {
    kernel = options?.binding ?? loadKernel();
    if (kernel === undefined) return;
    child = openProcess(kernel, pid);
    if (!child || child === -1n || child === 0xffffffffffffffffn) return;
    job = call(kernel, "CreateJobObjectW", [0n, 0n], true) as bigint;
    if (
      !job ||
      job === -1n ||
      job === 0xffffffffffffffffn ||
      !enableKillOnJobClose(kernel, job) ||
      !assign(kernel, job, child)
    ) {
      return;
    }
    const created = creationTime(kernel, child);
    release(kernel, child);
    child = 0n;
    if (created !== undefined) {
      try {
        assignDescendants(kernel, job, pid, created);
      } catch {
        // Best effort: the root process is already bound to the job.
      }
    }
    const activeKernel = kernel;
    let owned = job;
    job = 0n;
    const stop = () => {
      if (!owned) return;
      const handle = owned;
      owned = 0n;
      try {
        call(activeKernel, "TerminateJobObject", [handle, 1]);
      } catch {
        // The normal process teardown still owns the direct child.
      } finally {
        release(activeKernel, handle);
      }
    };
    return { stop, pids: () => (!owned ? [] : jobPids(activeKernel, owned)) };
  } catch {
    // Some hosts forbid nested jobs. Keep ordinary process teardown working.
    return undefined;
  } finally {
    if (kernel !== undefined) {
      release(kernel, child);
      release(kernel, job);
    }
  }
}

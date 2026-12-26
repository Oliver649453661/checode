import * as koffi from "koffi";

const kernel = koffi.load("kernel32.dll");
const open = kernel.func("void *OpenProcess(uint32_t access, int inherit, uint32_t pid)");
const close = kernel.func("int CloseHandle(void *handle)");
const wait = kernel.func("uint32_t WaitForSingleObject(void *handle, uint32_t timeout)");
const times = kernel.func(
  "int GetProcessTimes(void *handle, void *created, void *exited, void *kernel, void *user)",
);
const memory = kernel.func(
  "int K32GetProcessMemoryInfo(void *handle, void *counters, uint32_t size)",
);
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x0010_0000;
const WAIT_TIMEOUT = 0x102;

/** Read both counters from the same process, without starting another process in the window. */
export function readWindowsProcess(pid: number) {
  const handle: bigint | null = open(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (!handle) return undefined;
  try {
    const kernelTime = Buffer.alloc(8);
    const userTime = Buffer.alloc(8);
    // On x64 PROCESS_MEMORY_COUNTERS starts with two DWORDs followed by eight SIZE_Ts.
    const counters = Buffer.alloc(72);
    if (
      !times(handle, Buffer.alloc(8), Buffer.alloc(8), kernelTime, userTime) ||
      !memory(handle, counters, counters.length) ||
      // Windows can still return counters for an exited process while a handle exists.
      wait(handle, 0) !== WAIT_TIMEOUT
    ) {
      return undefined;
    }
    return {
      cpuSeconds: Number(kernelTime.readBigUInt64LE() + userTime.readBigUInt64LE()) / 10_000_000,
      rss: Number(counters.readBigUInt64LE(16)),
    };
  } finally {
    close(handle);
  }
}

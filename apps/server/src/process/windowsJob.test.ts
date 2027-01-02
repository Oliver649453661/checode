// @effect-diagnostics nodeBuiltinImport:off -- spawns a real Windows child process to verify JobObject PID tracking.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@cheche/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FfiRs from "ffi-rs";

import { windowsKillJob } from "./windowsJob.ts";

it("compares each descendant creation time against its direct parent instead of only the root", () => {
  const createdTimes = new Map<number, bigint>([
    [100, 1_000n], // root
    [200, 2_000n], // direct child of 100
    [300, 1_500n], // stale process whose recorded ppid 200 predates the reused PID 200
    [400, 2_500n], // real grandchild spawned by 200
  ]);
  const snapshotRows: ReadonlyArray<readonly [number, number]> = [
    [100, 1],
    [200, 100],
    [300, 200],
    [400, 200],
  ];
  let snapshotIndex = 0;
  const assignedPids: Array<number> = [];
  const handleToPid = new Map<bigint, number>();
  let nextHandle = 10n;

  let limitFlags = 0;
  let limitInfoLength = 0;
  const queryCapacities: Array<number> = [];

  const binding = {
    DataType: FfiRs.DataType,
    load: (call: { readonly funcName: string; readonly paramsValue: ReadonlyArray<unknown> }) => {
      switch (call.funcName) {
        case "OpenProcess": {
          const pid = call.paramsValue[2] as number;
          if (!createdTimes.has(pid)) return 0n;
          const handle = nextHandle++;
          handleToPid.set(handle, pid);
          return handle;
        }
        case "CreateJobObjectW":
          return 999n;
        case "SetInformationJobObject": {
          const info = call.paramsValue[2] as Buffer;
          limitInfoLength = call.paramsValue[3] as number;
          limitFlags = info.readUInt32LE(16);
          return call.paramsValue[1] === 9 && limitInfoLength === 144 ? 1 : 0;
        }
        case "QueryInformationJobObject": {
          const buffer = call.paramsValue[2] as Buffer;
          const cap = (buffer.length - 8) / 8;
          queryCapacities.push(cap);
          if (cap < 90) {
            buffer.writeUInt32LE(90, 0);
            buffer.writeUInt32LE(cap, 4);
            return 0;
          }
          buffer.writeUInt32LE(2, 0);
          buffer.writeUInt32LE(2, 4);
          buffer.writeBigUInt64LE(100n, 8);
          buffer.writeBigUInt64LE(200n, 16);
          return 1;
        }
        case "AssignProcessToJobObject": {
          const procHandle = call.paramsValue[1] as bigint;
          const pid = handleToPid.get(procHandle);
          if (pid !== undefined) assignedPids.push(pid);
          return 1;
        }
        case "GetProcessTimes": {
          const procHandle = call.paramsValue[0] as bigint;
          const pid = handleToPid.get(procHandle);
          const created = pid === undefined ? undefined : createdTimes.get(pid);
          if (created === undefined) return 0;
          (call.paramsValue[1] as Buffer).writeBigUInt64LE(created, 0);
          return 1;
        }
        case "CreateToolhelp32Snapshot":
          snapshotIndex = 0;
          return 777n;
        case "Process32FirstW":
        case "Process32NextW": {
          if (snapshotIndex >= snapshotRows.length) return 0;
          const [pid, ppid] = snapshotRows[snapshotIndex++]!;
          const entry = call.paramsValue[1] as Buffer;
          entry.writeUInt32LE(pid, 8);
          entry.writeUInt32LE(ppid, 32);
          return 1;
        }
        default:
          return 1;
      }
    },
  } as unknown as typeof FfiRs;

  const job = windowsKillJob(100, { arch: "x64", binding });
  expect(job).toBeDefined();
  expect(limitInfoLength).toBe(144);
  expect(limitFlags).toBe(0x2000);
  expect(assignedPids).toEqual([100, 200, 400]);
  expect(job!.pids()).toEqual([100, 200]);
  expect(queryCapacities).toEqual([64, 128]);
  job!.stop();
});

const nativeWindowsHost =
  HostProcess.Platform.defaultValue() === "win32" &&
  ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

it.live.skipIf(!nativeWindowsHost)(
  "tracks live job PIDs via QueryInformationJobObject and clears them on stop",
  () =>
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
            windowsHide: true,
          }),
        ),
        (proc) =>
          Effect.sync(() => {
            if (!proc.killed) proc.kill();
          }),
      );
      const job = windowsKillJob(child.pid!);
      expect(job).toBeDefined();
      try {
        expect(job!.pids()).toContain(child.pid!);
      } finally {
        job!.stop();
      }
      expect(job!.pids()).toEqual([]);
    }).pipe(Effect.scoped),
);

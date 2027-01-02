import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FfiRs from "ffi-rs";

import * as WindowsProcessTable from "./windowsProcessTable.ts";

describe("readWindowsProcessTableNative", () => {
  it.effect(
    "returns null when Process32NextW terminates with a non-ERROR_NO_MORE_FILES error",
    () =>
      Effect.gen(function* () {
        const binding = {
          DataType: FfiRs.DataType,
          load: (call: {
            readonly funcName: string;
            readonly paramsValue: ReadonlyArray<unknown>;
            readonly errno?: boolean;
          }) => {
            const reply = (value: number, errnoCode: number) =>
              call.errno ? { value, errnoCode } : value;
            if (call.funcName === "CreateToolhelp32Snapshot") return 1n;
            if (call.funcName === "Process32FirstW") {
              const entry = call.paramsValue[1] as Buffer;
              entry.writeUInt32LE(42, 8);
              entry.writeUInt32LE(1, 32);
              entry.write("node.exe\0", 44, "utf16le");
              return reply(1, 0);
            }
            if (call.funcName === "Process32NextW") return reply(0, 5);
            return 1;
          },
        } as unknown as typeof FfiRs;

        const rows = yield* WindowsProcessTable.readWindowsProcessTableNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(WindowsProcessTable.NativeBinding, binding),
        );
        expect(rows).toBeNull();
      }),
  );

  const nativeWindowsHost =
    HostProcess.Platform.defaultValue() === "win32" &&
    ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

  it.live.skipIf(!nativeWindowsHost)(
    "lists the current Windows process via Toolhelp32 snapshot",
    () =>
      Effect.gen(function* () {
        const rows = yield* WindowsProcessTable.readWindowsProcessTableNative();
        expect(rows).not.toBeNull();
        const self = rows!.find((row) => row.pid === process.pid);
        expect(self).toBeDefined();
        expect(self?.ppid).toBe(process.ppid);
        expect(self?.name.toLowerCase()).toBe(process.execPath.split(/[\\/]/).pop()!.toLowerCase());
      }),
  );
});

import * as HostProcess from "@cheche/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { ProcessRunOutput } from "../processRunner.ts";
import { ResourceMonitorBinary } from "../resourceTelemetry/ResourceMonitorBinary.ts";
import {
  makeWindowsProcessNameReader,
  NativeBinding,
  readWindowsProcessNamesNative,
} from "./windowsProcessNames.ts";

const output = (stdout: string): ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: null,
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

it.effect("coalesces Windows metadata lookups and replaces a recycled PID's identity", () =>
  Effect.gen(function* () {
    let snapshot = '[[11,"node.exe",710],[22,"终端.exe",730]]';
    const read = yield* makeWindowsProcessNameReader({
      run: () => Effect.sync(() => output(snapshot)),
    });
    const pids = new Set([11, 22]);
    expect((yield* read(pids)).get(22)?.name).toBe("终端");
    expect((yield* read(pids)).get(11)?.name).toBe("node");
    snapshot = '[[11,"新进程.exe",819]]';
    expect((yield* read(pids)).get(11)?.startedAt).toBe(710);
    yield* TestClock.adjust("2 seconds");
    const changed = yield* read(pids);
    expect(changed.get(11)).toEqual({ name: "新进程", startedAt: 819 });
    expect(changed.has(22)).toBe(false);
  }).pipe(
    Effect.provideService(ResourceMonitorBinary, { resolve: Effect.succeed("fixture-monitor") }),
    Effect.provideService(NativeBinding, null),
  ),
);

const nativeWindowsHost =
  HostProcess.Platform.defaultValue() === "win32" &&
  ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

it.live.skipIf(!nativeWindowsHost)(
  "resolves the current process image name via QueryFullProcessImageNameW",
  () =>
    Effect.gen(function* () {
      const expected = process.execPath
        .replace(/^.*[\\/]/, "")
        .replace(/\.exe$/i, "")
        .toLowerCase();
      const native = yield* readWindowsProcessNamesNative([process.pid, 999_999_999]);
      expect(native.get(process.pid)?.toLowerCase()).toBe(expected);
      expect(native.has(999_999_999)).toBe(false);
    }),
);

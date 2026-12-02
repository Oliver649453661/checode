import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { ProcessRunOutput } from "../processRunner.ts";
import { ResourceMonitorBinary } from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { makeWindowsProcessNameReader } from "./windowsProcessNames.ts";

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
    let calls = 0;
    let snapshot = '[[11,"node.exe",710],[22,"终端.exe",730]]';
    const read = yield* makeWindowsProcessNameReader({
      run: (input) =>
        Effect.sync(() => {
          calls++;
          expect(input.args).toEqual(["--process-names"]);
          return output(snapshot);
        }),
    });
    const pids = new Set([11, 22]);
    expect((yield* read(pids)).get(22)?.name).toBe("终端");
    expect((yield* read(pids)).get(11)?.name).toBe("node");
    expect(calls).toBe(1);
    yield* TestClock.adjust("2 seconds");
    snapshot = '[[11,"新进程.exe",819]]';
    const changed = yield* read(pids);
    expect(changed.get(11)).toEqual({ name: "新进程", startedAt: 819 });
    expect(changed.has(22)).toBe(false);
    expect(calls).toBe(2);
  }).pipe(
    Effect.provideService(ResourceMonitorBinary, { resolve: Effect.succeed("fixture-monitor") }),
  ),
);

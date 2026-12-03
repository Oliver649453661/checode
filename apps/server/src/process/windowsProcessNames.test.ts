import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { ProcessRunOutput } from "../processRunner.ts";
import { ResourceMonitorBinary } from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { makeWindowsProcessNameReader } from "./windowsProcessNames.ts";
import { ProcessSpawnError } from "../processRunner.ts";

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

it.effect.each(["missing", "older protocol", "timed out"] as const)(
  "uses the system snapshot in the same scan when the native helper is %s",
  (failure) =>
    Effect.gen(function* () {
      const commands: string[] = [];
      const read = yield* makeWindowsProcessNameReader({
        run: (input) => {
          commands.push(input.command);
          if (input.command !== "fixture-monitor")
            return Effect.succeed(output('"node.exe","11","Console","1","200 K"'));
          if (failure === "missing")
            return Effect.fail(
              new ProcessSpawnError({
                command: input.command,
                resolvedCommand: input.command,
                argumentCount: 1,
                resolvedArgumentCount: 1,
                cause: new Error("not found"),
              }),
            );
          return Effect.succeed({
            ...output(failure === "older protocol" ? "{}" : "[]"),
            timedOut: failure === "timed out",
          });
        },
      }).pipe(
        Effect.provideService(ResourceMonitorBinary, {
          resolve: Effect.succeed("fixture-monitor"),
        }),
      );
      const pids = new Set([11]);
      expect((yield* read(pids)).get(11)).toEqual({ name: "node", startedAt: null });
      yield* read(pids);
      expect(commands).toHaveLength(2);
      expect(commands[1]).toMatch(/tasklist\.exe$/i);
      yield* TestClock.adjust("2 seconds");
      yield* read(pids);
      expect(commands.filter((name) => name === "fixture-monitor")).toHaveLength(1);
    }),
);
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

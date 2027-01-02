import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FfiRs from "ffi-rs";

import {
  ES_CONTINUOUS,
  NativeBinding,
  POWER_REQUEST_DISPLAY_REQUIRED,
  POWER_REQUEST_EXECUTION_REQUIRED,
  POWER_REQUEST_SYSTEM_REQUIRED,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

describe("holdWindowsSleepInhibitorNative", () => {
  it.effect.each([true, false])(
    "cleans up the display hold when Windows grants it = %s",
    (granted) =>
      Effect.gen(function* () {
        const acquired = yield* Deferred.make<void>();
        const cleared: number[] = [];
        let closed = false;
        const flags: number[] = [];
        const binding = {
          DataType: FfiRs.DataType,
          load: ({ funcName, paramsValue }: { funcName: string; paramsValue: number[] }) => {
            if (funcName === "PowerCreateRequest") return 42n;
            if (
              funcName === "PowerSetRequest" &&
              paramsValue[1] === POWER_REQUEST_DISPLAY_REQUIRED
            ) {
              Deferred.doneUnsafe(acquired, Effect.void);
              return granted ? 1 : 0;
            }
            if (funcName === "CloseHandle") closed = true;
            if (funcName === "SetThreadExecutionState") flags.push(paramsValue[0]!);
            if (funcName === "PowerClearRequest") cleared.push(paramsValue[1]!);
            return 1;
          },
        } as unknown as typeof FfiRs;
        const fiber = yield* holdWindowsSleepInhibitorNative(true).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(NativeBinding, binding),
          Effect.forkScoped,
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
        expect(closed).toBe(true);
        expect(cleared.sort()).toEqual(
          [
            POWER_REQUEST_SYSTEM_REQUIRED,
            POWER_REQUEST_EXECUTION_REQUIRED,
            ...(granted ? [POWER_REQUEST_DISPLAY_REQUIRED] : []),
          ].sort(),
        );
        expect(flags).toEqual(granted ? [] : [0x80000003, ES_CONTINUOUS]);
      }),
  );
});

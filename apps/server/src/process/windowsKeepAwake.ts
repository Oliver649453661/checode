import * as HostProcess from "@cheche/shared/HostProcess";
import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "che-keep-awake-kernel32";

export const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x00000001;
const ES_DISPLAY_REQUIRED = 0x00000002;
const ES_CONTINUOUS_SYSTEM_REQUIRED = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0;
export const windowsExecutionState = (keepScreenOn = false) =>
  (ES_CONTINUOUS_SYSTEM_REQUIRED | (keepScreenOn ? ES_DISPLAY_REQUIRED : 0)) >>> 0;

export const POWER_REQUEST_DISPLAY_REQUIRED = 0;
export const POWER_REQUEST_SYSTEM_REQUIRED = 1;
export const POWER_REQUEST_EXECUTION_REQUIRED = 3;
const POWER_REQUEST_CONTEXT_VERSION = 0;
const POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x00000001;
const KEEP_AWAKE_REASON = "CheCode is keeping this computer awake while agents work";

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "che/process/windowsKeepAwake/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = resolveNativeModule<typeof import("ffi-rs")>("ffi-rs", {
          moduleUrl: import.meta.url,
        });
        if (loaded === null) return null;
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

interface HeldPowerRequest {
  readonly handle: bigint;
  readonly types: ReadonlyArray<number>;
}

const isValidHandle = (handle: unknown): handle is bigint =>
  typeof handle === "bigint" && handle !== 0n && handle !== -1n && handle !== 0xffffffffffffffffn;

const closeHandle = (loaded: typeof import("ffi-rs"), handle: bigint): void => {
  try {
    loaded.load({
      library: KERNEL32,
      funcName: "CloseHandle",
      retType: loaded.DataType.I32,
      paramsType: [loaded.DataType.BigInt],
      paramsValue: [handle],
    });
  } catch {
    // Cleanup errors must not mask shutdown or fallback.
  }
};

const acquirePowerRequest = (
  loaded: typeof import("ffi-rs"),
  arch: NodeJS.Architecture,
  keepScreenOn: boolean,
): HeldPowerRequest | null => {
  // PowerRequest handles and REASON_CONTEXT pointers cross FFI as 64-bit values.
  if (arch !== "x64" && arch !== "arm64") return null;
  let handle: unknown;
  try {
    handle = loaded.load({
      library: KERNEL32,
      funcName: "PowerCreateRequest",
      retType: loaded.DataType.BigInt,
      paramsType: [
        {
          version: loaded.DataType.U32,
          flags: loaded.DataType.U32,
          simpleReasonString: loaded.DataType.WString,
          pad1: loaded.DataType.I64,
          pad2: loaded.DataType.I64,
        },
      ],
      paramsValue: [
        {
          version: POWER_REQUEST_CONTEXT_VERSION,
          flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
          simpleReasonString: KEEP_AWAKE_REASON,
          pad1: 0,
          pad2: 0,
        },
      ],
    });
  } catch {
    return null;
  }
  if (!isValidHandle(handle)) return null;

  // Hold both System (S3/RDP) and Execution (Win11 Modern Standby); keep whichever Windows grants.
  const granted: Array<number> = [];
  const types = [POWER_REQUEST_SYSTEM_REQUIRED, POWER_REQUEST_EXECUTION_REQUIRED];
  if (keepScreenOn) types.push(POWER_REQUEST_DISPLAY_REQUIRED);
  for (const type of types) {
    // A display grant alone cannot replace the system sleep inhibitor.
    if (type === POWER_REQUEST_DISPLAY_REQUIRED && granted.length === 0) break;
    try {
      const ok = loaded.load({
        library: KERNEL32,
        funcName: "PowerSetRequest",
        retType: loaded.DataType.I32,
        paramsType: [loaded.DataType.BigInt, loaded.DataType.I32],
        paramsValue: [handle, type],
      }) as number;
      if (typeof ok === "number" && ok !== 0) granted.push(type);
    } catch {
      // Partial refusal leaves already-acquired request types intact.
    }
  }
  if (granted.length === 0) {
    closeHandle(loaded, handle);
    return null;
  }
  return { handle, types: granted };
};

const releasePowerRequest = (loaded: typeof import("ffi-rs"), held: HeldPowerRequest): void => {
  for (const type of held.types) {
    try {
      loaded.load({
        library: KERNEL32,
        funcName: "PowerClearRequest",
        retType: loaded.DataType.I32,
        paramsType: [loaded.DataType.BigInt, loaded.DataType.I32],
        paramsValue: [held.handle, type],
      });
    } catch {
      // Continue clearing remaining types and closing the handle.
    }
  }
  closeHandle(loaded, held.handle);
};

const setThreadExecutionState = (loaded: typeof import("ffi-rs"), flags: number): boolean => {
  try {
    const previous = loaded.load({
      library: KERNEL32,
      funcName: "SetThreadExecutionState",
      retType: loaded.DataType.U32,
      paramsType: [loaded.DataType.U32],
      paramsValue: [flags >>> 0],
    }) as number;
    return typeof previous === "number" && previous >>> 0 !== 0;
  } catch {
    return false;
  }
};

type NativeHold =
  | {
      readonly kind: "power-request";
      readonly request: HeldPowerRequest;
      readonly threadState: boolean;
    }
  | { readonly kind: "thread-execution-state" };

/**
 * Holds a Windows sleep inhibitor natively via `kernel32.dll!PowerCreateRequest`/`PowerSetRequest`
 * (System + Execution for S3 and Win11 Modern Standby), falling back to `SetThreadExecutionState`.
 * Returns `false` if unavailable or rejected so callers can fall back to PowerShell.
 */
export const holdWindowsSleepInhibitorNative = Effect.fn(
  "background.holdWindowsSleepInhibitorNative",
)(function* (keepScreenOn = false): Effect.fn.Return<boolean> {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const arch = yield* HostProcess.Architecture;
  const binding = yield* NativeBinding;
  if (binding === null) return false;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const held = yield* Effect.acquireRelease(
        Effect.sync((): NativeHold | null => {
          const request = acquirePowerRequest(binding, arch, keepScreenOn);
          if (request !== null) {
            const threadState =
              keepScreenOn &&
              !request.types.includes(POWER_REQUEST_DISPLAY_REQUIRED) &&
              setThreadExecutionState(binding, windowsExecutionState(true));
            return { kind: "power-request", request, threadState };
          }
          const held =
            setThreadExecutionState(binding, windowsExecutionState(keepScreenOn)) ||
            (keepScreenOn && setThreadExecutionState(binding, ES_CONTINUOUS_SYSTEM_REQUIRED));
          return held ? { kind: "thread-execution-state" } : null;
        }),
        (current) => {
          if (current === null) return Effect.void;
          return Effect.sync(() => {
            if (current.kind === "power-request") {
              releasePowerRequest(binding, current.request);
            }
            if (current.kind === "thread-execution-state" || current.threadState) {
              setThreadExecutionState(binding, ES_CONTINUOUS);
            }
          }).pipe(Effect.andThen(Effect.logInfo("keep-awake released sleep inhibitor")));
        },
      );
      if (held === null) return false;
      yield* Effect.logInfo("keep-awake holding sleep inhibitor", {
        mode: "native",
        method: held.kind,
      });
      return yield* Effect.never;
    }),
  );
});

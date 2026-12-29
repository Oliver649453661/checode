import * as HostProcess from "@cheche/shared/HostProcess";
import { windowsSystem32Path } from "@cheche/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DEFAULT_TERMINATION_GRACE = Duration.seconds(1);
const DEFAULT_TERMINATION_POLL_INTERVAL = Duration.millis(20);
const wallClock = Clock.Clock.defaultValue();

export class ProcessTreeTerminationError extends Schema.TaggedError<ProcessTreeTerminationError>()(
  "ProcessTreeTerminationError",
  {
    detail: Schema.String,
    pid: Schema.optionalKey(Schema.Int),
    exitCode: Schema.optionalKey(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isProcessTreeTerminationError = Schema.is(ProcessTreeTerminationError);

/** `kill(0)` signals this server's group; `kill(-1)` signals every process the user owns. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`kill ESRCH: not a spawned process group (${pid})`), {
      code: "ESRCH",
    });
  }
  process.kill(-pid, signal);
}

/** EPERM means a process in the group is still alive; only ESRCH proves the group is gone. */
export function isProcessGroupAlive(pid: number): boolean {
  try {
    signalProcessGroup(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

export interface TerminateProcessTreeOptions {
  readonly pid: number;
  readonly platform?: NodeJS.Platform;
  readonly grace?: Duration.Input;
  readonly pollInterval?: Duration.Input;
  /** Checked before each signal or taskkill so an exited PID is never raced or double-killed. */
  readonly hasExited?: () => boolean;
  readonly environment?: NodeJS.ProcessEnv;
  /** When true, fail with ProcessTreeTerminationError on non-zero taskkill or signal error. */
  readonly strict?: boolean;
}

const terminateWindowsProcessTree = Effect.fn("processGroup.terminateWindowsProcessTree")(
  function* (options: TerminateProcessTreeOptions) {
    const { pid, hasExited, strict = false } = options;
    if (hasExited?.() === true) return;
    if (!strict && !isProcessAlive(pid)) return;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const environment = options.environment ?? (yield* HostProcess.Environment);
    const runTaskkill = Effect.scoped(
      Effect.gen(function* () {
        if (hasExited?.() === true) return;
        const taskkill = yield* spawner.spawn(
          ChildProcess.make(
            windowsSystem32Path(environment, "taskkill.exe"),
            ["/PID", String(pid), "/T", "/F"],
            {
              stdin: "ignore",
              stdout: strict ? "pipe" : "ignore",
              stderr: strict ? "pipe" : "ignore",
            },
          ),
        );
        const outputFiber = strict
          ? yield* Stream.decodeText(taskkill.all).pipe(Stream.mkString, Effect.forkScoped)
          : undefined;
        const exitCode = Number(yield* taskkill.exitCode);
        const output = outputFiber === undefined ? "" : yield* Fiber.join(outputFiber);
        if (strict && exitCode !== 0) {
          const trimmed = output.trim();
          return yield* new ProcessTreeTerminationError({
            detail: `taskkill exited ${exitCode} for process tree ${pid}`,
            pid,
            exitCode,
            ...(trimmed.length === 0
              ? {}
              : { cause: trimmed.length > 500 ? trimmed.slice(0, 500) : trimmed }),
          });
        }
      }),
    );
    if (strict) {
      yield* runTaskkill.pipe(
        Effect.mapError((cause) =>
          isProcessTreeTerminationError(cause)
            ? cause
            : new ProcessTreeTerminationError({
                cause,
                detail: `Failed to run taskkill for process tree ${pid}`,
                pid,
              }),
        ),
      );
    } else {
      yield* runTaskkill.pipe(Effect.ignore);
    }
  },
);

/**
 * Unifies cross-platform process-tree teardown: checks exit state before every signal/taskkill
 * to avoid Windows duplicate-taskkill races and POSIX PID-reuse kills.
 */
export const terminateProcessTree = Effect.fn("processGroup.terminateProcessTree")(function* (
  options: TerminateProcessTreeOptions,
): Effect.fn.Return<void, ProcessTreeTerminationError, ChildProcessSpawner.ChildProcessSpawner> {
  const { pid, hasExited, strict = false } = options;
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (hasExited?.() === true) return;

  const platform = options.platform ?? (yield* HostProcess.Platform);
  if (platform === "win32") {
    return yield* terminateWindowsProcessTree(options);
  }

  const sendGroupSignal = (signal: NodeJS.Signals) =>
    Effect.try({
      try: () => {
        signalProcessGroup(pid, signal);
        return true;
      },
      catch: (cause) =>
        new ProcessTreeTerminationError({
          cause,
          detail: `Failed to signal process group ${pid} with ${signal}`,
          pid,
        }),
    }).pipe(
      Effect.catch((error) => {
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ESRCH" || !strict) return Effect.succeed(false);
        return Effect.fail(error);
      }),
    );

  const grace = options.grace ?? DEFAULT_TERMINATION_GRACE;
  const pollInterval = options.pollInterval ?? DEFAULT_TERMINATION_POLL_INTERVAL;
  const graceMs = Duration.toMillis(Duration.fromInputUnsafe(grace));

  if (graceMs <= 0) {
    yield* sendGroupSignal("SIGKILL");
    return;
  }

  const signalled = yield* sendGroupSignal("SIGTERM");
  if (!signalled) return;

  yield* Effect.sleep(pollInterval).pipe(
    Effect.repeat({ until: () => hasExited?.() === true || !isProcessGroupAlive(pid) }),
    Effect.timeoutOption(grace),
    Effect.provideService(Clock.Clock, wallClock),
  );

  if (hasExited?.() === true || !isProcessGroupAlive(pid)) return;
  yield* sendGroupSignal("SIGKILL");
});

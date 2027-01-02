import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@cheche/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as HostProcess from "@cheche/shared/HostProcess";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { windowsPowerShellPath } from "@cheche/shared/windowsSystem";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import {
  holdWindowsSleepInhibitorNative,
  windowsExecutionState,
} from "../process/windowsKeepAwake.ts";

// Bridges gaps between back-to-back runs, so a long-idle machine does not sleep mid-queue.
const RELEASE_GRACE = Duration.seconds(60);

const windowsHoldScript = (keepScreenOn: boolean) => {
  const rejected = (display: boolean) =>
    `!$t::SetThreadExecutionState([uint32]${windowsExecutionState(display)})`;
  const failed = keepScreenOn ? `${rejected(true)} -and ${rejected(false)}` : rejected(false);
  return `$t = Add-Type -Name Power -Namespace Che -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; if (${failed}) { exit 1 }; [Console]::Out.WriteLine()`;
};

/**
 * Each command writes a line to stdout once it holds its inhibitor, holds it until it exits, and
 * exits on its own if the server dies.
 */
export function inhibitorCommand(
  platform: NodeJS.Platform,
  serverPid: number,
  isWsl: boolean,
  env: NodeJS.ProcessEnv,
  keepScreenOn = false,
):
  | {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin: "ignore" | "pipe";
    }
  | undefined {
  // logind inside the WSL VM cannot block Windows sleep. Windows cannot wait on a Linux pid, so
  // the hold ends when its stdin pipe closes, which also happens if the server dies.
  if (isWsl) {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${windowsHoldScript(keepScreenOn)}; [void][Console]::In.ReadToEnd()`,
      ],
      stdin: "pipe",
    };
  }
  switch (platform) {
    case "darwin":
      return {
        command: "sh",
        args: [
          "-c",
          `echo && exec caffeinate ${keepScreenOn ? "-di" : "-i"} -w "$0"`,
          String(serverPid),
        ],
        stdin: "ignore",
      };
    case "linux":
      return {
        command: "systemd-inhibit",
        args: [
          keepScreenOn ? "--what=sleep:idle" : "--what=sleep",
          "--who=CheCode",
          "--why=Agents are working",
          "--mode=block",
          // systemd-inhibit starts this only after logind grants the lock.
          "sh",
          "-c",
          'echo && exec tail --pid="$0" -f /dev/null',
          String(serverPid),
        ],
        stdin: "ignore",
      };
    case "win32":
      return {
        command: windowsPowerShellPath(env),
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${windowsHoldScript(keepScreenOn)}; Wait-Process -Id ${serverPid}`,
        ],
        stdin: "ignore",
      };
    default:
      return undefined;
  }
}

type KeepAwakeSettings = Pick<ServerSettings, "keepAwakeWhileAgentsWork" | "keepScreenOn">;

// Debounce idle gaps only. A settings change must release or replace an existing hold immediately.
const holdWhileWanted = <E, R>(
  active: Stream.Stream<boolean, E, R>,
  settings: Stream.Stream<KeepAwakeSettings, E, R>,
  hold: (keepScreenOn: boolean) => Effect.Effect<void>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  active.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep(grace), false)),
    ),
    Stream.zipLatestWith(settings, (busy, value) =>
      busy && value.keepAwakeWhileAgentsWork ? value.keepScreenOn : undefined,
    ),
    Stream.changes,
    Stream.switchMap((screen) =>
      screen === undefined ? Stream.empty : Stream.fromEffect(hold(screen)),
    ),
    Stream.runDrain,
  );

// Reads, the event subscription and the inhibitor retry until they succeed; the cap keeps a
// host without an inhibitor (e.g. no logind) from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);
const retryWithBackoff =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(message, { cause })),
      Effect.retry(backoff),
    );

class KeepAwakeInhibitorExited extends Schema.TaggedError<KeepAwakeInhibitorExited>()(
  "KeepAwakeInhibitorExited",
  { exitCode: Schema.Number, stderr: Schema.String },
) {
  override get message(): string {
    return `sleep inhibitor exited with code ${this.exitCode}${this.stderr ? `: ${this.stderr}` : ""}`;
  }
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const fileSystem = yield* FileSystem.FileSystem;
    // Services started by systemd lack WSL_DISTRO_NAME and WSL_INTEROP; the kernel release does not.
    const isWsl =
      platform === "linux" &&
      (yield* fileSystem.readFileString("/proc/sys/kernel/osrelease").pipe(
        Effect.map((release) => release.toLowerCase().includes("microsoft")),
        Effect.orElseSucceed(() => false),
      ));
    if (platform !== "win32" && platform !== "darwin" && platform !== "linux") return;
    const environment = yield* HostProcess.Environment;
    const settings = yield* Settings.ServerSettingsService;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const hasActiveRun = sql<{ readonly active: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'starting', 'running')
      ) AS active
    `.pipe(
      Effect.map((rows) => rows[0]?.active === 1),
      retryWithBackoff("keep-awake could not read active runs"),
    );
    // Read the cursor before the snapshot so a run changing in between is replayed, not missed.
    const active = Stream.unwrap(
      events.latestApplicationSequence.pipe(
        retryWithBackoff("keep-awake could not read the event cursor"),
        Effect.map((afterSequence) =>
          Stream.concat(
            Stream.succeed(undefined),
            events
              .streamApplicationEvents({ afterSequence })
              .pipe(
                Stream.filter(
                  (stored) =>
                    "event" in stored &&
                    (stored.event.type === "run.created" || stored.event.type === "run.updated"),
                ),
              ),
          ),
        ),
      ),
    ).pipe(
      Stream.mapEffect(() => hasActiveRun),
      // A failed subscription resubscribes, which re-reads the cursor and the snapshot.
      Stream.tapCause((cause) =>
        Effect.logWarning("keep-awake run event stream failed", { cause }),
      ),
      Stream.retry(backoff),
    );
    const preferences = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
        );
        return Stream.concat(Stream.succeed(current), changes);
      }),
    );

    const holdSubprocess = Effect.fn("KeepAwake.holdSubprocess")(function* (
      command: NonNullable<ReturnType<typeof inhibitorCommand>>,
    ) {
      const child = yield* spawner.spawn(
        ChildProcess.make(command.command, command.args, {
          detached: false,
          shell: false,
          stdin: command.stdin,
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const stderr = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.mkString,
        Effect.forkScoped,
      );
      const held = yield* Ref.make(false);
      yield* Effect.addFinalizer(() =>
        Effect.when(Effect.logInfo("keep-awake released sleep inhibitor"), Ref.get(held)),
      );
      yield* child.stdout.pipe(
        Stream.take(1),
        Stream.runForEach(() =>
          Ref.set(held, true).pipe(
            Effect.andThen(
              Effect.logInfo("keep-awake holding sleep inhibitor", { pid: Number(child.pid) }),
            ),
          ),
        ),
        Effect.forkScoped,
      );
      const exitCode = yield* child.exitCode;
      return yield* new KeepAwakeInhibitorExited({
        exitCode: Number(exitCode),
        stderr: (yield* Fiber.join(stderr)).trim(),
      });
    }, Effect.scoped);
    const holdOnce = Effect.fn("KeepAwake.holdOnce")(function* (keepScreenOn: boolean) {
      if (platform === "win32") {
        // Holds until interrupted on success; returns false when FFI is unavailable or rejected.
        yield* holdWindowsSleepInhibitorNative(keepScreenOn);
      }
      const command = inhibitorCommand(platform, process.pid, isWsl, environment, keepScreenOn);
      if (command !== undefined) return yield* holdSubprocess(command);
    });
    const hold = (keepScreenOn: boolean) =>
      holdOnce(keepScreenOn).pipe(
        retryWithBackoff("keep-awake sleep inhibitor stopped"),
        Effect.ignore,
      );

    yield* forkParked(
      holdWhileWanted(active, preferences, hold).pipe(
        Effect.catchCause((cause) => Effect.logWarning("keep-awake stopped", { cause })),
      ),
    );
  }),
);

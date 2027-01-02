// @effect-diagnostics nodeBuiltinImport:off - Tests kill the server or its helper and watch commands through a FIFO.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import { windowsSystem32Path } from "@cheche/shared/windowsSystem";

import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as ProcessRunner from "./processRunner.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: { readonly shell?: boolean | string };
};

function makeHandle(input: {
  readonly stdout?: string;
  readonly code?: number;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  const exitCode = input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout: input.stdout ? Stream.encodeText(Stream.make(input.stdout)) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const makeSpawner = (
  f: (
    command: ChildProcessCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
) => ChildProcessSpawner.make((command) => f(command as ChildProcessCommand));

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (input: ProcessRunner.ProcessRunInput) =>
    Effect.service(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((runner) => runner.run(input)),
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

describe("runProcess", () => {
  it.effect("resolves and escapes Windows command shims before spawning", () =>
    runWith(
      makeSpawner((command) =>
        Effect.sync(() => {
          expect(command.command).toBe(
            '^"C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd^" ^"repos^" ^"pr^" ^"list^" ^"--source-branch^" ^"feature^ ^&^ release^"',
          );
          expect(command.args).toEqual([]);
          expect(command.options.shell).toBe(true);
          return makeHandle({ stdout: "[]" });
        }),
      ),
    )({
      command: "az",
      args: ["repos", "pr", "list", "--source-branch", "feature & release"],
      env: { AZURE_CONFIG_DIR: "C:\\Users\\tester\\.azure" },
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {
            PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (_command, _platform, env) =>
            env.PATH === "C:\\Users\\tester\\AppData\\Roaming\\npm" &&
            env.AZURE_CONFIG_DIR === "C:\\Users\\tester\\.azure"
              ? "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd"
              : undefined,
          ),
        ),
      ),
      Effect.tap((result) => Effect.sync(() => expect(result.stdout).toBe("[]"))),
    ),
  );

  it.effect("passes shellCommand verbatim to the specified shell without PATH resolution", () =>
    runWith(
      makeSpawner((command) =>
        Effect.sync(() => {
          expect(command.command).toBe('echo "%VAR%" && echo "ok"');
          expect(command.args).toEqual([]);
          expect(command.options.shell).toBe("C:\\Windows\\System32\\cmd.exe");
          return makeHandle({ stdout: "ok\n" });
        }),
      ),
    )({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [],
      shellCommand: 'echo "%VAR%" && echo "ok"',
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "runs Windows cmd.exe shellCommand verbatim without escaping inner double quotes",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const env = yield* HostProcess.Environment;
        const result = yield* runner.run({
          command: windowsSystem32Path(env, "cmd.exe"),
          args: [],
          shellCommand: `"${process.execPath}" -e "process.stdout.write(process.env.CHE_TEST_QUOTE)"`,
          env: { ...env, CHE_TEST_QUOTE: "quoted value" },
        });
        expect(result.code).toBe(0);
        expect(result.stdout).toBe("quoted value");
      }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.effect("types synchronous spawn defects as ProcessSpawnError", () =>
    Effect.gen(function* () {
      const defect = Object.assign(new Error("spawn jj ENOTDIR"), { code: "ENOTDIR" });
      const spawner = makeSpawner(() =>
        Effect.callback<never, never>(() => {
          throw defect;
        }),
      );
      const error = yield* runWith(spawner)({
        command: "jj",
        args: ["--version"],
        cwd: "/repo",
      }).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "ProcessSpawnError",
        command: "jj",
        argumentCount: 1,
        cwd: "/repo",
        cause: defect,
      });
    }),
  );

  it.effect("reports child startup before delivering cancellation during acquisition", () =>
    Effect.gen(function* () {
      let started = false;
      const spawner = makeSpawner(() =>
        Effect.withFiber((fiber) =>
          Effect.sync(() => {
            fiber.interruptUnsafe();
            return makeHandle({});
          }),
        ),
      );
      const result = yield* runWith(spawner)({
        command: "git",
        args: ["restore"],
        onSpawn: () => {
          started = true;
        },
      }).pipe(Effect.exit);
      expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(started).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("enforces maxOutputBytes by failing or truncating", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));
      const error = yield* runWith(spawner)({
        command: "fake",
        args: [],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "ProcessOutputLimitError",
        stream: "stdout",
        maxBytes: 128,
        observedBytes: 2048,
      });
      const truncated = yield* runWith(spawner)({
        command: "fake",
        args: [],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });
      expect(truncated.stdout.length).toBeLessThanOrEqual(128);
      expect(truncated.stdoutTruncated).toBe(true);
    }),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) =>
              decoder.decode(chunk, { stream: true }).includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void,
            ),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );
      const result = yield* runWith(spawner)({
        command: "fake",
        args: [],
        stdin: "stdin payload",
      });
      expect(result.stdout).toBe("stdin payload");
    }),
  );

  // macOS `U` and Linux `D` states survive SIGKILL, so spawner release never completes.
  it.effect("times out even when the child never exits after being killed", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.acquireRelease(
          Effect.succeed(makeHandle({ exitCode: Effect.never })),
          () => Effect.never,
        ),
      );
      const fiber = yield* runWith(spawner)({
        command: "lsof",
        args: [],
        timeout: "1 second",
      }).pipe(Effect.flip, Effect.forkDetach);
      yield* TestClock.adjust("30 seconds");
      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value._tag : exit).toBe("ProcessTimeoutError");
    }),
  );

  it.effect("returns from interruption even when the child never exits after being killed", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.acquireRelease(
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(makeHandle({ exitCode: Effect.never })),
          ),
          () => Effect.never,
        ),
      );
      const fiber = yield* runWith(spawner)({
        command: "git",
        args: ["status"],
        timeout: "30 seconds",
      }).pipe(Effect.forkDetach);
      yield* Deferred.await(spawned);
      const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach);
      yield* TestClock.adjust("5 seconds");
      expect(interrupted.pollUnsafe()).toBeDefined();
    }),
  );
});

const layerLaunched = ProcessRunner.layer.pipe(Layer.provide(ProcessLauncher.layerServer));
const expectHelperPid = (stdout: string) => {
  expect(stdout.trim()).toMatch(/^[1-9]\d*$/);
  const pid = Number(stdout.trim());
  expect(pid).not.toBe(process.pid);
  return pid;
};

describe("ProcessRunner.layer", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "launches commands from a helper process with isolated stdio",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const helper = expectHelperPid(
          (yield* runner.run({ command: "sh", args: ["-c", "echo $PPID"] })).stdout,
        );
        for (const fd of [1, 2]) {
          const own = NodeFS.readlinkSync(`/proc/${process.pid}/fd/${fd}`);
          if (own !== "/dev/null") {
            expect(NodeFS.readlinkSync(`/proc/${helper}/fd/${fd}`)).not.toBe(own);
          }
        }
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills descendants that ignore SIGTERM when a run is interrupted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const started = yield* Deferred.make<number>();
        const run = yield* runner
          .run({
            command: "sh",
            args: ["-c", `sh -c 'trap "" TERM; echo $$; exec sleep 1000' & wait`],
            onStdoutChunk: (chunk) =>
              Deferred.doneUnsafe(started, Exit.succeed(Number(new TextDecoder().decode(chunk)))),
          })
          .pipe(Effect.forkChild);
        const descendant = yield* Deferred.await(started);
        const ignored = (yield* fs.readFileString(`/proc/${descendant}/status`)).match(
          /^SigIgn:\s*([0-9a-f]+)$/m,
        )?.[1];
        expect(BigInt(`0x${ignored ?? "0"}`) & (1n << 14n)).not.toBe(0n);
        yield* Fiber.interrupt(run);
        const state = yield* fs.readFileString(`/proc/${descendant}/stat`).pipe(
          Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]),
          Effect.orElseSucceed(() => "gone"),
        );
        expect(["gone", "Z"]).toContain(state);
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves an unreferenced command running when the server closes the helper",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        let helper: NodeChildProcess.ChildProcess | undefined;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((
              command: string,
              args: ReadonlyArray<string>,
              ...rest: Array<never>
            ) => {
              if (helper !== undefined) return spawn(command, args, ...rest);
              const preload =
                "--import=data:text/javascript,process.on('disconnect',()=>setImmediate(()=>process.kill(process.pid,'SIGKILL')))";
              helper = spawn(command, [preload, ...args], ...rest);
              return helper;
            }) as typeof spawn;
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = spawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(ProcessLauncher.layerServer, scope);
        const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
        const pid = yield* spawner
          .spawn(
            ChildProcess.make("sleep", ["1000"], {
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.tap((handle) => handle.unref),
            Effect.map((handle) => handle.pid),
            Effect.scoped,
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        );
        const launcher = helper;
        if (launcher === undefined) return expect.fail("the helper was not started");
        const exited = Effect.callback<void>((resume) => {
          if (launcher.exitCode !== null || launcher.signalCode !== null) resume(Effect.void);
          else launcher.once("exit", () => resume(Effect.void));
        });
        yield* Scope.close(scope, Exit.void);
        yield* exited;
        const status = yield* fs.readFileString(`/proc/${pid}/status`);
        const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
        const [state, , , , , , flags] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const pending = ["SigPnd", "ShdPnd"].map((name) =>
          BigInt(`0x${new RegExp(`^${name}:\\s*(\\w+)`, "m").exec(status)?.[1]}`),
        );
        expect(state).not.toMatch(/^[ZX]$/);
        expect(Number(flags) & 0x4).toBe(0);
        expect(pending.map((mask) => mask & 0x100n)).toEqual([0n, 0n]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps launching commands after the helper's socket directory is deleted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpdir = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("TMPDIR", tmpdir);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const runner = Context.get(yield* Layer.build(layerLaunched), ProcessRunner.ProcessRunner);
        expectHelperPid((yield* runner.run({ command: "sh", args: ["-c", "echo $PPID"] })).stdout);
        const proxyDirectories = (yield* fs.readDirectory(tmpdir)).filter((name) =>
          name.startsWith("effect-proxy-"),
        );
        expect(proxyDirectories).toHaveLength(1);
        yield* fs.remove(`${tmpdir}/${proxyDirectories[0]}`, { recursive: true });
        yield* Effect.ignore(runner.run({ command: "true", args: [] }));
        expect(
          (yield* runner.run({ command: "echo", args: ["still launching"] })).stdout.trim(),
        ).toBe("still launching");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

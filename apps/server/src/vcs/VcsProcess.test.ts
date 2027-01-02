import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError, VcsProcessSpawnError } from "@cheche/contracts";
import * as ProcessRunner from "../processRunner.ts";
import { withGitRefMetadataLease } from "./gitLocking.ts";
import * as VcsProcess from "./VcsProcess.ts";

const encodeExitError = Schema.encodeEffect(Schema.fromJsonString(VcsProcessExitError));

const run = (input: VcsProcess.VcsProcessInput) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    return yield* process.run(input);
  });

const layerLive = Layer.mergeAll(
  VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
  NodeServices.layer,
);

const provideLive = <A, E, R>(
  effect: Effect.Effect<A, E, R | VcsProcess.VcsProcess | FileSystem.FileSystem | Path.Path>,
) => effect.pipe(Effect.provide(layerLive));

const baseInput = {
  operation: "test.process-boundary",
  command: "git",
  args: ["status", "--short"],
  cwd: "/workspace",
} satisfies VcsProcess.VcsProcessInput;

const mockOutput = (code: number, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const captureProcessResult = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  VcsProcess.make.pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({ run: () => result }),
    ),
    Effect.flatMap((service) => service.run(baseInput)),
    Effect.flip,
  );

describe("VcsProcess.run", () => {
  it.effect("appends Git safeguards after the last Windows count override", () =>
    Effect.sync(() => {
      expect(
        VcsProcess.serverGitConfigEnv({ GIT_CONFIG_COUNT: "0", Git_Config_Count: "1" }, "win32"),
      ).toEqual({
        GIT_CONFIG_COUNT: "4",
        Git_Config_Count: "4",
        GIT_CONFIG_KEY_1: "safe.bareRepository",
        GIT_CONFIG_VALUE_1: "explicit",
        GIT_CONFIG_KEY_2: "maintenance.auto",
        GIT_CONFIG_VALUE_2: "false",
        GIT_CONFIG_KEY_3: "gc.auto",
        GIT_CONFIG_VALUE_3: "0",
      });
      expect(VcsProcess.serverGitConfigEnv({ GIT_CONFIG_COUNT: "x" }, "linux")).toEqual({});
    }),
  );

  it.effect("explains a locked Git index and allows restore after the lock is released", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-index-lock-" });
      const git = (args: readonly string[]) =>
        run({ operation: "test.checkpoint.restore", command: "git", cwd, args });
      yield* git(["init"]);
      const file = path.join(cwd, "README.md");
      yield* fs.writeFileString(file, "before\n");
      yield* git(["add", "README.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      yield* fs.writeFileString(file, "after\n");
      const lock = path.join(cwd, ".git", "index.lock");
      yield* fs.writeFileString(lock, "held by another process\n");
      const restore = ["restore", "--source=HEAD", "--worktree", "--staged", "--", "README.md"];

      const error = yield* Effect.flip(git(restore));
      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        exitCode: 128,
        failureKind: "command-failed",
        detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
      });
      expect(error.message).not.toContain("index.lock");
      expect(yield* fs.readFileString(file)).toBe("after\n");
      expect(yield* fs.readFileString(lock)).toBe("held by another process\n");

      yield* fs.remove(lock);
      yield* git(restore);
      expect(yield* fs.readFileString(file)).toBe("before\n");
    }).pipe(provideLive),
  );

  it.effect.each([
    {
      stderr: "fatal: Unable to create 'C:\\private\\repo\\.git\\index.lock': File exists.",
      retryable: true,
      detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/.git/config.lock': File exists.",
      retryable: true,
    },
    { stderr: 'error: open("/private/repo/file"): No such file or directory', retryable: true },
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': Permission denied",
      retryable: false,
    },
  ])(
    "classifies Git exit retryability and safe detail without retaining stderr: $stderr",
    ({ stderr, retryable, detail = "Process exited with a non-zero status." }) =>
      Effect.gen(function* () {
        const error = yield* captureProcessResult(Effect.succeed(mockOutput(128, stderr)));
        assert.instanceOf(error, VcsProcessExitError);
        expect(error.retryable === true).toBe(retryable);
        expect(error.detail).toBe(detail);
        expect(yield* encodeExitError(error)).not.toContain("private");
      }),
  );

  // Without LANG, macOS Git follows the system language, as in an app launched from Finder.
  it.effect("reads Git failures in English when Git would follow the system language", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                attempts += 1;
                if (attempts % 2 === 0) return mockOutput(0);
                return mockOutput(
                  128,
                  input.env?.LANGUAGE === "C"
                    ? "fatal: Unable to create '/private/repo/.git/index.lock': File exists.\n"
                    : "致命錯誤: 無法建立「/private/repo/.git/index.lock」：File exists。\n",
                );
              }),
          }),
        ),
      );

      const capture = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["add", "--all"],
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(Exit.isSuccess(yield* Fiber.join(capture))).toBe(true);
      expect(attempts).toBe(2);

      attempts = 0;
      const error = yield* Effect.flip(service.run(baseInput));
      assert.instanceOf(error, VcsProcessExitError);
      expect(error.detail).toBe(VcsProcess.GIT_INDEX_LOCKED_DETAIL);
    }),
  );

  it.effect.each([
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/che/checkpoints/x': cannot update ref 'refs/che/checkpoints/x': couldn't write '/Volumes/share/.git/refs/che/checkpoints/x.lock'",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    { stderr: "fatal: Operation not supported", fsyncMethods: ["fsync"] },
    {
      platform: "linux",
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      operation: baseInput.operation,
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/bulk_fsync_Pseg66': Operation not supported",
      fsyncMethods: ["batch", "writeout-only"],
    },
  ] as const)(
    "falls back to writeout-only only for unsupported flushes on macOS ($fsyncMethods): $stderr",
    ({ stderr, fsyncMethods, ...scenario }) =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const service = yield* VcsProcess.make.pipe(
          Effect.provideService(
            HostProcess.Platform,
            "platform" in scenario ? scenario.platform : "darwin",
          ),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                seen.push(input.args);
                const failed = input.args.includes(`core.fsyncMethod=${fsyncMethods[0]}`);
                return mockOutput(failed ? 128 : 0, failed ? stderr : "");
              }),
          }),
        );
        const argsFor = (method: string) => [
          "-c",
          "core.fsync=objects,reference",
          "-c",
          ...(fsyncMethods[0] === "batch"
            ? [`core.fsyncMethod=${method === "batch" ? "fsync" : method}`, "-c"]
            : []),
          `core.fsyncMethod=${method}`,
          "add",
        ];
        const exit = yield* service
          .run({
            ...baseInput,
            operation:
              "operation" in scenario
                ? scenario.operation
                : VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
            args: argsFor(fsyncMethods[0]),
          })
          .pipe(Effect.exit);
        expect(seen).toEqual(fsyncMethods.map(argsFor));
        expect(Exit.isSuccess(exit)).toBe(fsyncMethods.length === 2);
        if (Exit.isFailure(exit)) {
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "VcsProcessExitError", exitCode: 128 },
          });
        }
      }),
  );

  it.effect("bounds a burst of processes that share a concurrency key", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<number>();
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const total = yield* Ref.make(0);
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(active, (held) => held + 1);
                yield* Ref.update(peak, (held) => Math.max(held, count));
                yield* Ref.update(total, (held) => held + 1);
                yield* Queue.offer(starts, count);
                yield* Deferred.await(gate);
                return mockOutput(0);
              }).pipe(Effect.ensuring(Ref.update(active, (count) => count - 1))),
          }),
        ),
      );

      const burst = yield* Effect.all(
        Array.from({ length: 32 }, (_, index) =>
          service.run({
            operation: `synthetic.cli.${index}`,
            command: "host-cli",
            args: ["api", "user"],
            cwd: "/workspace",
            concurrency: { key: "host-cli", limit: 4 },
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* Effect.all(Array.from({ length: 4 }, () => Queue.take(starts)));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);
      expect(yield* Ref.get(peak)).toBe(4);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(total)).toBe(32);
      expect(yield* Ref.get(peak)).toBe(4);
    }),
  );

  it.effect("leaves git a slot while slow forge CLI processes are running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              (input.command === "git" ? Effect.void : Deferred.await(gate)).pipe(
                Effect.as(mockOutput(0)),
              ),
          }),
        ),
      );

      const forgeRuns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        service
          .run({
            operation: "synthetic.forge.listChangeRequests",
            command: "tea",
            args: ["pulls", "list"],
            cwd: "/workspace",
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      const checkpoint = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["rev-parse", "HEAD"],
        })
        .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");

      const gitResult = yield* Fiber.join(checkpoint);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll(forgeRuns);
      expect(
        Option.isSome(gitResult),
        "git waited behind forge CLI runs that held every VCS process slot",
      ).toBe(true);
    }),
  );

  it.effect("keeps git from opening a folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-vcs-bare-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "objects", "info"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "refs", "heads"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "config"),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      const result = yield* run({
        operation: "test.bare-repository",
        command: "git",
        args: ["status"],
        cwd,
        allowNonZeroExit: true,
      });

      expect(result.exitCode).not.toBe(0);
      expect(yield* fileSystem.exists(path.join(cwd, "fsmonitor-runs"))).toBe(false);
    }).pipe(Effect.scoped, provideLive),
  );

  it.effect.each([
    {
      operation: "test.authentication",
      stderr: "authentication failed for token super-secret-token",
      secret: "super-secret-token",
      detail: "Authentication failed.",
      failureKind: "authentication",
    },
    {
      operation: "test.rate-limit",
      stderr:
        "GraphQL: API rate limit already exceeded for user ID 51714798 and token secret-value.",
      secret: "secret-value",
      detail: "API rate limit exceeded.",
      failureKind: "rate-limited",
    },
  ] as const)(
    "classifies $failureKind failures without retaining stderr",
    ({ operation, stderr, secret, detail, failureKind }) =>
      Effect.gen(function* () {
        const error = yield* run({
          operation,
          command: "node",
          args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", stderr],
          cwd: process.cwd(),
        }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(VcsProcessExitError);
        expect(error).toMatchObject({
          operation,
          command: "node",
          exitCode: 1,
          detail,
          failureKind,
          stderrLength: stderr.length,
          stderrTruncated: false,
        });
        expect(error.message).not.toContain(stderr);
        expect(error.message).not.toContain(secret);
      }).pipe(provideLive),
  );

  it.effect("retains spawn causes without exposing process arguments in the error message", () =>
    Effect.gen(function* () {
      const secretArgument = "--token=super-secret-token";
      const error = yield* run({
        operation: "test.spawn",
        command: "definitely-not-a-checode-executable",
        args: [secretArgument],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessSpawnError);
      expect(error).toMatchObject({
        operation: "test.spawn",
        command: "definitely-not-a-checode-executable",
        argumentCount: 1,
      });
      expect(error).toHaveProperty("cause");
      expect(error.message).not.toContain(secretArgument);
    }).pipe(provideLive),
  );

  it.effect("streams all stdout bytes beyond the buffered output cap", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const result = yield* run({
        operation: "test.stream-output",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(131072) + '\\0S final\\0')"],
        cwd: process.cwd(),
        maxOutputBytes: 8,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });

      expect(result.stdout).toBe("xxxxxxxx");
      expect(result.stdoutTruncated).toBe(true);
      expect(Buffer.concat(chunks).toString()).toBe("x".repeat(131072) + "\0S final\0");
    }).pipe(provideLive),
  );

  it.effect(
    "retries checkpoint ref deletion on transient lock contention and does not retry CAS failures",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const lockErrors = [
          "fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.\n",
          "error: could not lock config file /repo/.git/config: File exists\n",
          "error: cannot lock ref 'refs/che/checkpoints/a/0': Unable to create '/repo/.git/refs/che/checkpoints/a/0.lock': File exists.\n",
          "fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.\n",
        ];
        const service = yield* VcsProcess.make.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: () =>
                Effect.sync(() => {
                  const stderr = lockErrors[attempts++] ?? "";
                  return mockOutput(stderr === "" ? 0 : 128, stderr);
                }),
            }),
          ),
        );

        const deleted = yield* service
          .run({
            ...baseInput,
            operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
            args: ["update-ref", "-d", "refs/che/checkpoints/a/0"],
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        // Total backoff across 4 retries is 50 + 150 + 350 + 800 = 1350ms.
        yield* TestClock.adjust("1400 millis");
        expect(Exit.isSuccess(yield* Fiber.join(deleted))).toBe(true);
        expect(attempts).toBe(5);

        let casAttempts = 0;
        const casService = yield* VcsProcess.make.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: () =>
                Effect.sync(() => {
                  casAttempts += 1;
                  return mockOutput(
                    128,
                    "error: cannot lock ref 'refs/che/checkpoints/a/0': is at aaaa but expected bbbb\n",
                  );
                }),
            }),
          ),
        );
        const casError = yield* Effect.flip(
          casService.run({
            ...baseInput,
            operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
            args: ["update-ref", "-d", "refs/che/checkpoints/a/0"],
          }),
        );
        assert.instanceOf(casError, VcsProcessExitError);
        expect(casError.retryable).toBeUndefined();
        expect(casAttempts).toBe(1);
      }),
  );

  it.effect("serializes checkpoint update-ref against shared withGitRefMetadataLease", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-shared-ref-lock-" });
      const gitDir = path.join(repoDir, ".git");
      yield* fs.makeDirectory(gitDir, { recursive: true });
      const canonicalGitDir = yield* fs.realPath(gitDir);
      const lockHeld = yield* Deferred.make<void>();
      const releaseLock = yield* Deferred.make<void>();
      const updateRefStarted = yield* Deferred.make<void>();

      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () => Deferred.succeed(updateRefStarted, undefined).pipe(Effect.as(mockOutput(0))),
          }),
        ),
      );

      const holder = yield* Effect.forkChild(
        withGitRefMetadataLease(
          canonicalGitDir.toUpperCase(),
          "win32",
          Deferred.succeed(lockHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseLock))),
        ),
      );
      yield* Deferred.await(lockHeld);

      const updateRef = yield* Effect.forkChild(
        service.run({
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          command: "git",
          args: ["update-ref", "refs/che/checkpoints/a/0", "HEAD"],
          cwd: repoDir,
        }),
      );
      yield* Effect.yieldNow;
      assert.isFalse(Deferred.isDoneUnsafe(updateRefStarted));

      yield* Deferred.succeed(releaseLock, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(updateRef);
      assert.isTrue(Deferred.isDoneUnsafe(updateRefStarted));
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@cheche/shared/HostProcess";

import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";

const makeStubChildHandle = (
  overrides: Partial<Parameters<typeof ChildProcessSpawner.makeHandle>[0]> = {},
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
    ...overrides,
  });

const withTerminals = <A, E>(use: (terminals: AcpClientTerminals) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
    });
    return yield* use(terminals).pipe(Effect.ensuring(terminals.disposeAll));
  }).pipe(Effect.provide(NodeServices.layer));

describe("AcpClientTerminals", () => {
  it.live("runs a command, buffers output, and reports the exit status", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "console.log('hello from acp'); process.exit(3);"],
        });

        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(3);

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.output).toContain("hello from acp");
        expect(output.truncated).toBe(false);
        expect(output.exitStatus?.exitCode).toBe(3);
      }),
    ),
  );

  it.live("resolves terminal environment from the requesting ACP session", () =>
    Effect.gen(function* () {
      const inheritedEnvironment = yield* HostProcess.Environment;
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environmentForSession: (sessionId) =>
          sessionId === "unknown"
            ? undefined
            : {
                Che_ACP_MCP_AUTHORIZATION: sessionId === "session-a" ? "token-a" : "token-b",
                CHECODE_THREAD_ID: sessionId,
              },
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      inheritedEnvironment.Che_TEST_INHERITED = "refreshed";

      for (const [sessionId, expected] of [
        ["session-a", "token-a||session-a|refreshed|Che_TEST_OVERRIDE=request"],
        ["session-b", "token-b||session-b|refreshed|Che_TEST_OVERRIDE=request"],
        ["unknown", "|||refreshed|Che_TEST_OVERRIDE=inherited"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: [
            "-e",
            "const env = process.env; process.stdout.write([env.Che_ACP_MCP_AUTHORIZATION ?? '', env.che_Acp_Mcp_Endpoint ?? '', env.CHECODE_THREAD_ID ?? '', env.Che_TEST_INHERITED, ...Object.keys(env).filter((name) => name.toUpperCase() === 'CHE_TEST_OVERRIDE').map((name) => name + '=' + env[name])].join('|'))",
          ],
          ...(sessionId === "unknown"
            ? {}
            : {
                env: [
                  { name: "Che_TEST_OVERRIDE", value: "first" },
                  { name: "che_Test_Override", value: "second" },
                  { name: "Che_TEST_OVERRIDE", value: "request" },
                  { name: "checode_THREAD_ID", value: "not-this-thread" },
                  { name: "CHE_ACP_MCP_AUTHORIZATION", value: "other-token" },
                  { name: "che_acp_mcp_ENDPOINT", value: "other-endpoint" },
                ],
              }),
        });
        yield* terminals.waitForExit({ sessionId, terminalId: created.terminalId });
        const output = yield* terminals.output({ sessionId, terminalId: created.terminalId });
        expect(output.output).toBe(expected);
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        Che_ACP_MCP_AUTHORIZATION: "launching-thread-token",
        che_Acp_Mcp_Endpoint: "launching-thread-endpoint",
        CHECODE_THREAD_ID: "launching-thread",
        Che_TEST_INHERITED: "kept",
        Che_TEST_OVERRIDE: "inherited",
      }),
      // Exercise Windows' case-insensitive variable names on every OS.
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("runs Devin shell source with arguments, pipes, and session fallback variables", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environmentForSession: () => ({ Che_ACP_MCP_NODE: "mailbox-probe" }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: 'printf "%s\\n" "$Che_ACP_MCP_NODE" | tr a-z A-Z',
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("MAILBOX-PROBE");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("truncates buffered output from the beginning at the 16 byte limit", () => {
    const text = "a".repeat(64) + "TAIL";
    const limit = 16;
    return withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", `process.stdout.write(${JSON.stringify(text)});`],
          outputByteLimit: limit,
        });
        yield* terminals.waitForExit({ sessionId: "session", terminalId: created.terminalId });

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.truncated).toBe(true);
        expect(output.output.endsWith("TAIL")).toBe(true);
        expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(limit);
        expect(output.output).not.toContain("\uFFFD");
      }),
    );
  });

  it.live("kills long-running commands and rejects released terminal handles", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
        });
        yield* terminals.kill({ sessionId: "session", terminalId: created.terminalId });
        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode === 0 ? null : exit.exitCode).not.toBe(0);
        // Windows has no signals: a killed process only reports an exit code.
        if (yield* HostProcess.isWindows) {
          expect(exit.signal).toBeNull();
        } else {
          expect(exit.signal).toBe("SIGTERM");
        }

        yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
        const rejected = yield* Effect.flip(
          terminals.output({ sessionId: "session", terminalId: created.terminalId }),
        );
        expect(rejected.message).toContain("unknown terminal ID");

        expect(terminals.readOutputSnapshot("session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.effect("answers wait_for_exit when a background child keeps the output pipes open", () =>
    Effect.gen(function* () {
      // Models `sh -c "setsid server & echo done"`: sh exits, the orphan inherits stdout/stderr.
      const orphanExited = yield* Deferred.make<void>();
      const heldOpen = Stream.fromEffectDrain(Deferred.await(orphanExited));
      const child = makeStubChildHandle({
        stdout: Stream.make(new TextEncoder().encode("done\n")).pipe(Stream.concat(heldOpen)),
        stderr: heldOpen,
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(orphanExited, undefined).pipe(Effect.andThen(terminals.disposeAll)),
      );
      const terminal = yield* terminals.create({ sessionId: "session", command: "fixture" });
      const request = { sessionId: "session", ...terminal };
      const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

      yield* TestClock.adjust("5 seconds");
      expect(waiting.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 0, signal: null });
      const output = yield* terminals.output(request);
      expect(output.output).toBe("done\n");
      expect(output.exitStatus).toEqual({ exitCode: 0, signal: null });
    }),
  );

  it.effect(
    "interrupts inherited pipe pumps on eviction so evicted terminals cannot starve live buffers",
    () =>
      Effect.gen(function* () {
        const orphanStdout = yield* Queue.unbounded<Uint8Array>();
        const stdoutInterrupted = yield* Deferred.make<void>();
        const stderrInterrupted = yield* Deferred.make<void>();
        let spawnIndex = 0;

        const spawner = ChildProcessSpawner.make(() => {
          const current = ++spawnIndex;
          if (current === 1) {
            return Effect.succeed(
              makeStubChildHandle({
                pid: ChildProcessSpawner.ProcessId(current),
                stdout: Stream.fromQueue(orphanStdout).pipe(
                  Stream.onExit(() =>
                    Deferred.succeed(stdoutInterrupted, undefined).pipe(Effect.asVoid),
                  ),
                ),
                stderr: Stream.fromEffectDrain(
                  Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Deferred.succeed(stderrInterrupted, undefined).pipe(Effect.asVoid),
                    ),
                  ),
                ),
              }),
            );
          }
          const isLive = current === 34;
          return Effect.succeed(
            makeStubChildHandle({
              pid: ChildProcessSpawner.ProcessId(current),
              stdout: isLive ? Stream.make(new TextEncoder().encode("live-output")) : Stream.empty,
            }),
          );
        });

        const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* Effect.addFinalizer(() => terminals.disposeAll);

        const orphan = yield* terminals.create({ sessionId: "session", command: "orphan" });
        yield* TestClock.adjust("2 seconds");
        yield* terminals.waitForExit({ sessionId: "session", ...orphan });
        yield* terminals.release({ sessionId: "session", ...orphan });

        // Exceed MAX_RETAINED_TERMINALS (32) so the first released terminal is evicted.
        for (let index = 0; index < 32; index += 1) {
          const quick = yield* terminals.create({ sessionId: "session", command: "quick" });
          yield* terminals.waitForExit({ sessionId: "session", ...quick });
          yield* terminals.release({ sessionId: "session", ...quick });
        }

        expect(terminals.readOutputSnapshot("session", orphan.terminalId)).toBeUndefined();
        yield* Deferred.await(stdoutInterrupted);
        yield* Deferred.await(stderrInterrupted);

        // Even if the orphaned pipe emits a large chunk after eviction, live terminals stay intact.
        yield* Queue.offer(orphanStdout, new Uint8Array(8 * 1024 * 1024));
        const live = yield* terminals.create({ sessionId: "session", command: "live" });
        yield* terminals.waitForExit({ sessionId: "session", ...live });
        const output = yield* terminals.output({ sessionId: "session", ...live });
        expect(output.output).toBe("live-output");
        expect(output.truncated).toBe(false);
      }),
  );

  it.effect("waits for the default deadline before force-killing a SIGTERM-ignoring terminal", () =>
    Effect.gen(function* () {
      const deadlineMillis = 5000;
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const child = makeStubChildHandle({
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({
          _tag: "Exited",
          code,
        })),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        // Model a process that only exits when the spawner escalates after its deadline.
        kill: (options) =>
          options?.forceKillAfter === undefined
            ? Deferred.await(exited).pipe(Effect.asVoid)
            : Effect.sleep(options.forceKillAfter).pipe(
                Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137))),
                Effect.asVoid,
              ),
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137)).pipe(
          Effect.andThen(terminals.disposeAll),
        ),
      );
      const terminal = yield* terminals.create({
        sessionId: "session",
        command: "ignores-SIGTERM",
      });
      const request = { sessionId: "session", ...terminal };
      const killing = yield* terminals.kill(request).pipe(Effect.forkChild);
      const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

      yield* TestClock.adjust(deadlineMillis - 1);
      expect(yield* child.isRunning).toBe(true);
      expect(killing.pollUnsafe()).toBeUndefined();
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      expect(yield* child.isRunning).toBe(false);
      yield* Fiber.join(killing);
      expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 137, signal: null });
    }),
  );

  it.live("rejects terminal handles from a different ACP session", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "owner-session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned');"],
        });
        const foreignRequest = {
          sessionId: "foreign-session",
          terminalId: created.terminalId,
        };
        const results = yield* Effect.forEach(
          [
            terminals.output(foreignRequest),
            terminals.waitForExit(foreignRequest),
            terminals.kill(foreignRequest),
            terminals.release(foreignRequest),
          ],
          (effect) => effect.pipe(Effect.result),
          { concurrency: "unbounded" },
        );

        expect(results.every(Result.isFailure)).toBe(true);
        expect(terminals.readOutputSnapshot("foreign-session", created.terminalId)).toBeUndefined();
        expect(terminals.readOutputSnapshot("owner-session", created.terminalId)).toBeDefined();
      }),
    ),
  );
});

describe("resolveEmbeddedTerminalContent", () => {
  it("rewrites terminal content into text from the buffered snapshot", () => {
    const notification = {
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "call-1",
        content: [
          { type: "content" as const, content: { type: "text" as const, text: "before" } },
          { type: "terminal" as const, terminalId: "che-term-1" },
          { type: "terminal" as const, terminalId: "che-term-unknown" },
        ],
      },
    };

    const resolved = resolveEmbeddedTerminalContent(notification, (sessionId, terminalId) =>
      sessionId === "session" && terminalId === "che-term-1"
        ? { output: "compiled 3 files", truncated: false, exitStatus: undefined }
        : undefined,
    );

    expect(resolved.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: { type: "text", text: "compiled 3 files" } },
        { type: "content", content: { type: "text", text: "[terminal che-term-unknown]" } },
      ],
    });
  });
});

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@cheche/contracts";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe } from "vite-plus/test";

import { hasCliTerminalAuthRuntime, makeCliTerminalAuthController } from "./cliTerminalAuth.ts";
import {
  extractLatestTerminalSignInUrl,
  lastTerminalOutputSummary,
} from "./providerAuthTerminal.ts";

const instanceId = ProviderInstanceId.make("cli-terminal-auth-test");

interface MockPtyHandle {
  readonly spawned: Array<PtyAdapter.PtySpawnInput>;
  readonly writes: Array<string | Buffer>;
  readonly resizes: Array<{ readonly cols: number; readonly rows: number }>;
  readonly emitData: (chunk: string) => void;
  readonly emitExit: (exitCode: number) => void;
  readonly layer: Layer.Layer<PtyAdapter.PtyAdapter>;
}

function makeMockPty(): MockPtyHandle {
  const spawned: Array<PtyAdapter.PtySpawnInput> = [];
  const writes: Array<string | Buffer> = [];
  const resizes: Array<{ readonly cols: number; readonly rows: number }> = [];
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();

  const ptyProcess: PtyAdapter.PtyProcess = {
    pid: 4242,
    write(data) {
      writes.push(data);
    },
    resize(cols, rows) {
      resizes.push({ cols, rows });
    },
    kill() {
      for (const listener of exitListeners) {
        listener({ exitCode: 130, signal: null });
      }
    },
    onData(callback) {
      dataListeners.add(callback);
      return () => {
        dataListeners.delete(callback);
      };
    },
    onExit(callback) {
      exitListeners.add(callback);
      return () => {
        exitListeners.delete(callback);
      };
    },
  };

  return {
    spawned,
    writes,
    resizes,
    emitData(chunk) {
      for (const listener of dataListeners) listener(chunk);
    },
    emitExit(exitCode) {
      for (const listener of exitListeners) listener({ exitCode, signal: null });
    },
    layer: Layer.succeed(PtyAdapter.PtyAdapter, {
      spawn: (input) =>
        Effect.sync(() => {
          spawned.push(input);
          return ptyProcess;
        }),
    }),
  };
}

function makeMockSpawner(exitCode: number) {
  const commands: Array<unknown> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        commands.push(command);
        return {
          pid: ChildProcessSpawner.ProcessId(4243),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: undefined as never,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => undefined as never,
          getOutputFd: () => Stream.empty,
        } as unknown as ChildProcessSpawner.ChildProcessHandle;
      }),
    ),
  );
  return { commands, layer };
}

describe("providerAuthTerminal helpers", () => {
  it("extracts the latest clean HTTP(S) sign-in URL from ANSI terminal output", () => {
    const raw =
      "\u001b[36mDocs: https://opencode.ai/docs.\u001b[0m\r\n" +
      "Open \u001b[4mhttps://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=123).\u001b[0m\r\n" +
      "Ignored: file:///etc/passwd javascript:alert(1)";
    assert.strictEqual(
      extractLatestTerminalSignInUrl(raw),
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=123",
    );
    assert.isUndefined(extractLatestTerminalSignInUrl("No links here ftp://example.com"));
  });

  it("summarizes terminal error lines without ANSI noise or redraw artifacts", () => {
    const raw =
      "\u001b[31mConnecting...\rAuthentication failed: invalid client.\u001b[0m\n" +
      "Run `cli login` again.\n";
    assert.strictEqual(
      lastTerminalOutputSummary(raw),
      "Authentication failed: invalid client. Run `cli login` again.",
    );
    const longOutput = "x".repeat(400);
    const summary = lastTerminalOutputSummary(longOutput);
    assert.isAtMost(summary.length, 240);
    assert.isTrue(summary.startsWith("…"));
  });
});

describe("makeCliTerminalAuthController", () => {
  it.effect("returns undefined when PtyAdapter is unavailable", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* hasCliTerminalAuthRuntime);
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "OpenCode",
        credentialBinding: { owner: "provider", key: "opencode:test" },
        methods: [{ id: "login", name: "Login", args: ["auth", "login"] }],
        resolveBinary: () => "opencode",
        cwd: ".",
        environment: () => ({}),
        onAfterAuth: Effect.void,
      });
      assert.isUndefined(controller);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("runs interactive PTY auth, surfaces sign-in URLs, forwards input, and refreshes", () =>
    Effect.gen(function* () {
      const pty = makeMockPty();
      const refreshed = yield* Deferred.make<void>();
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "OpenCode",
        credentialBinding: { owner: "provider", key: "opencode:test" },
        methods: [{ id: "login", name: "Connect provider", args: ["auth", "login"] }],
        resolveBinary: () => "opencode",
        cwd: ".",
        environment: () => ({ TEST_ENV: "1" }),
        onAfterAuth: Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.provide(pty.layer));

      assert.isDefined(controller);
      const started = yield* controller!.start("owner");
      const waiting = yield* controller!.subscribe("owner").pipe(
        Stream.filter(
          (state) => state.phase === "waiting" && state.interaction?.type === "terminal",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(waiting.interaction?.type, "terminal");
      assert.isNull(waiting.authorizationUrl);

      pty.emitData("Open https://auth.example.com/oauth?step=1 to sign in.\r\n");
      const withUrl = yield* controller!.subscribe("owner").pipe(
        Stream.filter(
          (state) =>
            state.phase === "waiting" &&
            state.interaction?.type === "terminal" &&
            state.interaction.url === "https://auth.example.com/oauth?step=1",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(withUrl.authorizationUrl, "https://auth.example.com/oauth?step=1");

      yield* controller!.respond!("owner", {
        instanceId,
        flowId: started.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "\r", size: { cols: 100, rows: 30 } },
      });
      assert.deepStrictEqual(pty.resizes, [{ cols: 100, rows: 30 }]);
      assert.deepStrictEqual(pty.writes, ["\r"]);

      pty.emitExit(0);
      yield* Deferred.await(refreshed);
      const done = yield* controller!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(done.phase, "succeeded");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("treats non-zero exit as success when allowNonZeroExit is enabled", () =>
    Effect.gen(function* () {
      const pty = makeMockPty();
      let afterAuthCount = 0;
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "Pi",
        credentialBinding: { owner: "provider", key: "pi:test" },
        methods: [{ id: "tui", name: "Open Pi", args: [], allowNonZeroExit: true }],
        resolveBinary: () => "pi",
        cwd: ".",
        environment: () => ({}),
        onAfterAuth: Effect.sync(() => {
          afterAuthCount += 1;
        }),
      }).pipe(Effect.provide(pty.layer));

      yield* controller!.start("owner");
      yield* controller!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      pty.emitExit(130);
      const done = yield* controller!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(done.phase, "succeeded");
      assert.strictEqual(afterAuthCount, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports cleaned terminal output when sign-in exits non-zero", () =>
    Effect.gen(function* () {
      const pty = makeMockPty();
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "Kiro",
        credentialBinding: { owner: "provider", key: "kiro:test" },
        methods: [{ id: "login", name: "Sign in", args: ["login"] }],
        resolveBinary: () => "kiro-cli",
        cwd: ".",
        environment: () => ({}),
        onAfterAuth: Effect.void,
      }).pipe(Effect.provide(pty.layer));

      yield* controller!.start("owner");
      yield* controller!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      pty.emitData("\u001b[31mError: device authorization denied\u001b[0m\r\n");
      pty.emitExit(1);
      const failed = yield* controller!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(failed.message, "Error: device authorization denied");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("runs non-interactive logoutArgs and refreshes when configured", () =>
    Effect.gen(function* () {
      const pty = makeMockPty();
      const spawner = makeMockSpawner(0);
      let afterAuthCount = 0;
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "Kiro",
        credentialBinding: { owner: "provider", key: "kiro:logout" },
        methods: [{ id: "login", name: "Sign in", args: ["login"] }],
        logoutArgs: ["logout"],
        resolveBinary: () => "kiro-cli",
        cwd: ".",
        environment: () => ({}),
        onAfterAuth: Effect.sync(() => {
          afterAuthCount += 1;
        }),
      }).pipe(Effect.provide(Layer.mergeAll(pty.layer, spawner.layer)));

      const state = yield* controller!.logout(Effect.void);
      assert.strictEqual(state.phase, "idle");
      assert.strictEqual(spawner.commands.length, 1);
      assert.strictEqual(afterAuthCount, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("does not deadlock logout when the CLI prints >256 KB to stdout and stderr", () =>
    Effect.gen(function* () {
      const pty = makeMockPty();
      let afterAuthCount = 0;
      const controller = yield* makeCliTerminalAuthController({
        instanceId,
        displayName: "VerboseCli",
        credentialBinding: { owner: "provider", key: "verbose:logout" },
        methods: [{ id: "login", name: "Sign in", args: ["login"] }],
        logoutArgs: [
          "-e",
          'process.stdout.write("x".repeat(300 * 1024)); process.stderr.write("y".repeat(300 * 1024));',
        ],
        resolveBinary: () => process.execPath,
        cwd: ".",
        environment: () => ({}),
        onAfterAuth: Effect.sync(() => {
          afterAuthCount += 1;
        }),
      }).pipe(Effect.provide(pty.layer));

      const state = yield* controller!.logout(Effect.void);
      assert.strictEqual(state.phase, "idle");
      assert.strictEqual(afterAuthCount, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

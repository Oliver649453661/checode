import * as NodeNet from "node:net";
import * as Duration from "effect/Duration";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import {
  CommandAvailability,
  PosixProbeTimeoutError,
  WindowsShellEnvironment,
} from "@cheche/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Observe Windows child process launches.
import * as NodeChildProcess from "node:child_process";
import { assert, vi } from "vite-plus/test";

import { fixPath, PosixAccountShell, PosixShellProbe, refreshWindowsPath } from "./os-jank.ts";

vi.mock("node:child_process", { spy: true });

effectIt.effect("hydrates a missing WSL shell without overriding user or disabled shells", () =>
  Effect.gen(function* () {
    for (const [initial, account, expected] of [
      [undefined, "/bin/zsh", "/bin/zsh"],
      ["/bin/bash", "/bin/zsh", "/bin/bash"],
      [undefined, "/usr/sbin/nologin", undefined],
      [undefined, "/bin/false", undefined],
    ] as const) {
      const env: NodeJS.ProcessEnv = { SHELL: initial, PATH: "/usr/bin" };
      yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Environment, env),
            Layer.succeed(PosixAccountShell, () => account),
          ),
        ),
      );
      assert.equal(env.SHELL, expected);
    }
  }),
);

effectIt.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps the event loop free while the login shell runs",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const node = yield* HostProcess.ExecutablePath;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => NodeNet.createServer((socket) => socket.end("answer"))),
        (server) => Effect.sync(() => server.close()),
      );
      yield* Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const { port } = server.address() as NodeNet.AddressInfo;
      const shell = `${directory}/login-shell`;
      yield* fileSystem.writeFileString(
        shell,
        `#!/bin/sh
"${node}" -e 'require("node:net").connect(${port}, "127.0.0.1").resume()' || exit 1
PATH="/opt/tools/bin:$PATH"
export PATH
eval "$2"
`,
        { mode: 0o755 },
      );
      const env: NodeJS.ProcessEnv = { HOME: "/home/user", SHELL: shell, PATH: "/usr/bin" };

      yield* fixPath().pipe(Effect.provideService(HostProcess.Environment, env));

      assert.equal(env.PATH?.split(":")[0], "/opt/tools/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect("falls back to existing CLI dirs when probes return no PATH", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const localBin of [true, false]) {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      if (localBin) yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
      const inherited = `${home}/.nvm/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin`;
      const env: NodeJS.ProcessEnv = { HOME: home, SHELL: "/bin/zsh", PATH: inherited };

      yield* fixPath().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.Environment, env),
            Layer.succeed(PosixShellProbe, () => Effect.succeed("")),
          ),
        ),
      );

      assert.equal(env.PATH, localBin ? `${inherited}:${home}/.local/bin` : inherited);
    }
  }).pipe(Effect.provide(posixFixtureServices)),
);

effectIt.effect("waits longer for a login shell that times out at startup", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, env),
          Layer.succeed(PosixShellProbe, (file, _args, timeout) =>
            Duration.toSeconds(timeout) < 8
              ? Effect.fail(new PosixProbeTimeoutError({ file }))
              : Effect.succeed(
                  "__CHECODE_ENV_PATH_START__\n/opt/tools/bin\n__CHECODE_ENV_PATH_END__\n",
                ),
          ),
        ),
      ),
    );

    assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
  }),
);

effectIt.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };

    yield* fixPath().pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, env),
          Layer.succeed(WindowsShellEnvironment, () => Effect.succeed({ PATH: "C:\\Tools" })),
          Layer.succeed(CommandAvailability, () => Effect.succeed(true)),
        ),
      ),
    );

    assert.deepEqual(env, { PATH: "C:\\Tools;C:\\Windows" });
  }),
);

effectIt.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "refreshes Windows PATH from the registry via koffi without spawning PowerShell",
  () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { Path: "C:\\CheCodeTestOnly" };
      const execSpy = vi.spyOn(NodeChildProcess, "execFile");
      try {
        const changed = yield* refreshWindowsPath().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, env),
            ),
          ),
        );
        assert.isTrue(changed);
        assert.include(env.PATH ?? "", "C:\\CheCodeTestOnly");
        assert.equal(execSpy.mock.calls.length, 0);
      } finally {
        execSpy.mockRestore();
      }
    }),
);

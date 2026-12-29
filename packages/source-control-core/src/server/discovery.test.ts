import { SourceControlProviderKind } from "@cheche/contracts";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import {
  refineUnknownRemoteProvider,
  type SourceControlCliDiscoverySpec,
  type SourceControlManagedCliDiscoverySpec,
} from "./discovery.ts";
import { parseGitRemoteHost, unknownRemoteProvider } from "../shared/definition.ts";

class MockRefinementError extends Schema.TaggedError<MockRefinementError>()(
  "MockRefinementError",
  {},
) {}

const cliSpec = (name: string, executable: string): SourceControlCliDiscoverySpec => ({
  type: "cli",
  kind: SourceControlProviderKind.make(name),
  label: name,
  installHint: `Install ${executable}`,
  executable,
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  parseAuth: () => ({
    status: "unknown",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
  }),
  refineUnknownRemote: ({ context, auth }) =>
    auth.stdout.includes(`claim:${name}`)
      ? {
          kind: SourceControlProviderKind.make(name),
          name,
          baseUrl: context.provider.baseUrl,
        }
      : auth.stdout.includes("unanswered")
        ? undefined
        : null,
});

const remoteUrl = "https://git.internal.test/org/repo.git";
const context = {
  provider: unknownRemoteProvider(parseGitRemoteHost(remoteUrl)!),
  remoteName: "origin",
  remoteUrl,
};

const procOut = (stdout: string) => ({
  stdout,
  stderr: "",
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdoutTruncated: false,
  stderrTruncated: false,
});

describe("refineUnknownRemoteProvider", () => {
  it.effect("performs zero spawns for CLI executables absent from PATH", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const verdict = yield* refineUnknownRemoteProvider({
        specs: [cliSpec("gitlab", "glab"), cliSpec("forgejo", "gt")],
        cwd: "/repo",
        context,
        process: {
          run: () => {
            spawns += 1;
            return Effect.succeed(procOut(""));
          },
        },
      });
      assert.strictEqual(spawns, 0);
      assert.deepStrictEqual(verdict, { provider: null, settled: true });
    }).pipe(Effect.provideService(SpawnExecutableResolution, () => undefined)),
  );

  it.effect(
    "runs specs in parallel while preserving spec-order priority and settled semantics",
    () =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const specs = [
          cliSpec("first", "first-cli"),
          cliSpec("second", "second-cli"),
          cliSpec("third", "third-cli"),
        ];

        // First spec is slower (1s) than second (100ms), yet still wins in spec order.
        const fiber = yield* refineUnknownRemoteProvider({
          specs,
          cwd: "/repo",
          context,
          process: {
            run: ({ command }) =>
              Effect.gen(function* () {
                started.push(command);
                yield* Effect.sleep(
                  command === "first-cli" ? Duration.seconds(1) : Duration.millis(100),
                );
                return procOut(command === "first-cli" ? "claim:first" : "claim:second");
              }),
          },
        }).pipe(Effect.forkChild);

        yield* TestClock.adjust(Duration.millis(10));
        assert.deepStrictEqual(started, ["first-cli", "second-cli", "third-cli"]);
        yield* TestClock.adjust(Duration.seconds(1));
        const verdict = yield* Fiber.join(fiber);
        assert.strictEqual(verdict.provider?.kind, "first");
        assert.isTrue(verdict.settled);

        // An earlier failure marks `settled: false` even when a later spec claims the host.
        const managedFail: SourceControlManagedCliDiscoverySpec = {
          type: "managed-cli",
          kind: SourceControlProviderKind.make("managed-fail"),
          label: "managed-fail",
          installHint: "unused",
          probe: () => Effect.die("unused"),
          refineUnknownRemote: () => Effect.fail(new MockRefinementError()),
        };
        const unsettled = yield* refineUnknownRemoteProvider({
          specs: [managedFail, cliSpec("second", "second-cli")],
          cwd: "/repo",
          context,
          process: {
            run: () => Effect.succeed(procOut("claim:second")),
          },
        });
        assert.strictEqual(unsettled.provider?.kind, "second");
        assert.isFalse(unsettled.settled);
      }).pipe(Effect.provideService(SpawnExecutableResolution, (cmd) => `/usr/bin/${cmd}`)),
  );
});

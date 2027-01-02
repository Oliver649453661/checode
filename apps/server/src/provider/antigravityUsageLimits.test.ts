import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@cheche/shared/HostProcess";

import {
  classifyAntigravityUsageFailure,
  makeAntigravityUsageProbe,
  parseAntigravityUsageOutput,
} from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              disabled: true,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
      ],
    },
  },
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const makeHandle = (stdout: string, stderr = "", code = 0) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(new TextEncoder().encode(stdout)) : Stream.empty,
    stderr: stderr ? Stream.make(new TextEncoder().encode(stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const commandArgs = (command: ChildProcess.Command) =>
  ChildProcess.isStandardCommand(command)
    ? command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg))
    : [];

describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads `agy usage --json` with the instance's sign-in and clears email on replacement",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-usage-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "instance-token");
          const executablePath = path.join(root, "agy");
          yield* fs.writeFileString(
            executablePath,
            [
              "#!/bin/sh",
              `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
              `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
              `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
          );
          yield* fs.chmod(executablePath, 0o755);
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: { PATH: "/usr/bin:/bin" },
            executable: Effect.succeed({ executablePath, version: "1.5.22" }),
          });
          const limits = yield* usage.probe;
          expect(limits.unavailable).toBeUndefined();
          expect(yield* usage.accountEmail).toBe("person@x.com");
          yield* fs.writeFileString(tokenPath, "another-token");
          expect(yield* usage.accountEmail).toBeUndefined();
        }).pipe(Effect.scoped),
    );

    it.effect(
      "probes unified tokens in a private temp dir, retries on replacement, and cleans up",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped({
            prefix: "che-agy-cross-platform-",
          });
          const acpDir = path.join(profileDirectory, "antigravity-acp");
          yield* fs.makeDirectory(acpDir, { recursive: true });
          const legacyPath = path.join(acpDir, "antigravity-oauth-token");
          const unifiedPath = path.join(acpDir, "antigravity-oauth-token-unified");
          const markerPath = path.join(acpDir, "antigravity-oauth-token-unified-session");
          yield* fs.writeFileString(legacyPath, JSON.stringify({ id_token_email: "old@x.com" }));
          yield* fs.writeFileString(unifiedPath, "opaque-unified-token-v1");
          yield* fs.writeFileString(markerPath, "");

          const oldCopy = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(oldCopy), { recursive: true });
          yield* fs.writeFileString(oldCopy, "stale-copy");

          const observed: Array<{
            readonly cwd: string | undefined;
            readonly hasUnified: boolean;
            readonly hasMarker: boolean;
            readonly hasLegacy: boolean;
            readonly forceFile: string | undefined;
            readonly proxy: string | undefined;
          }> = [];
          let calls = 0;

          const mockSpawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              calls += 1;
              const std = ChildProcess.isStandardCommand(command) ? command : undefined;
              const args = commandArgs(command);
              const unwrap = (value: string | Redacted.Redacted<string> | undefined) =>
                value === undefined
                  ? undefined
                  : Redacted.isRedacted(value)
                    ? Redacted.value(value)
                    : value;
              const home = unwrap(std?.options.env?.HOME) ?? "";
              const cliDir = path.join(home, ".gemini", "antigravity-cli");
              observed.push({
                cwd: std?.options.cwd,
                hasUnified: yield* fs.exists(path.join(cliDir, "antigravity-oauth-token-unified")),
                hasMarker: yield* fs.exists(
                  path.join(cliDir, "antigravity-oauth-token-unified-session"),
                ),
                hasLegacy: yield* fs.exists(path.join(cliDir, "antigravity-oauth-token")),
                forceFile: unwrap(std?.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE),
                proxy: unwrap(std?.options.env?.HTTPS_PROXY),
              });
              if (calls === 1) {
                yield* fs.writeFileString(unifiedPath, "opaque-unified-token-v2");
                return makeHandle(JSON.stringify(USAGE_OUTPUT));
              }
              const logFile = args[args.indexOf("--log-file") + 1];
              if (logFile) {
                yield* fs.writeFileString(
                  logFile,
                  "I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=active@x.com, authMethod=consumer, quotaProject=\n",
                );
              }
              return makeHandle(JSON.stringify(USAGE_OUTPUT));
            }),
          );

          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: { PATH: "/usr/bin:/bin", HTTPS_PROXY: "http://127.0.0.1:7897" },
            executable: Effect.succeed({ executablePath: "/mock/agy.exe", version: "1.5.30" }),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner));

          const limits = yield* usage.probe;
          expect(calls).toBe(2);
          expect(limits.windows).toHaveLength(3);
          expect(yield* usage.accountEmail).toBe("active@x.com");
          expect(yield* fs.exists(oldCopy)).toBe(false);
          for (const run of observed) {
            expect(run).toMatchObject({
              hasUnified: true,
              hasMarker: true,
              hasLegacy: false,
              forceFile: "1",
              proxy: "http://127.0.0.1:7897",
            });
            expect(yield* fs.exists(run.cwd!)).toBe(false);
          }

          yield* fs.writeFileString(unifiedPath, "opaque-unified-token-v3");
          expect(yield* usage.accountEmail).toBeUndefined();

          yield* fs.remove(unifiedPath);
          const missing = yield* usage.probe;
          expect(calls).toBe(2);
          expect(missing.windows).toEqual([]);
          expect(missing.unavailable?.reason).toBe("unsupported");
        }).pipe(Effect.scoped),
    );

    it.effect(
      "returns quota and unlinks copied credentials even when Windows temp-dir removal stays locked",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const clock = yield* Clock.Clock;
          const profileDirectory = yield* fs.makeTempDirectoryScoped({
            prefix: "che-agy-cleanup-fail-",
          });
          const acpDir = path.join(profileDirectory, "antigravity-acp");
          yield* fs.makeDirectory(acpDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(acpDir, "antigravity-oauth-token"),
            JSON.stringify({ id_token_email: "stored@x.com" }),
          );

          let usageHome: string | undefined;
          const busyFs = FileSystem.FileSystem.of({
            ...fs,
            remove: (target, options) =>
              options?.recursive && usageHome !== undefined && target === usageHome
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "remove",
                      pathOrDescriptor: target,
                    }),
                  )
                : fs.remove(target, options),
          });
          const mockSpawner = ChildProcessSpawner.make((command) => {
            usageHome = ChildProcess.isStandardCommand(command) ? command.options.cwd : undefined;
            return Effect.succeed(makeHandle(JSON.stringify(USAGE_OUTPUT)));
          });

          try {
            const usage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: { PATH: "/usr/bin:/bin" },
              executable: Effect.succeed({ executablePath: "/mock/agy.exe", version: "1.5.30" }),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, busyFs),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
              Effect.provideService(HostProcess.Platform, "win32"),
            );
            const limits = yield* usage.probe.pipe(
              Effect.provideService(Clock.Clock, {
                ...clock,
                sleep: (duration) =>
                  Duration.toMillis(duration) <= 1_000 ? Effect.void : clock.sleep(duration),
              }),
            );
            expect(limits.unavailable).toBeUndefined();
            expect(limits.windows).toHaveLength(3);
            expect(
              yield* fs.exists(
                path.join(usageHome!, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
              ),
            ).toBe(false);
          } finally {
            if (usageHome !== undefined) {
              yield* fs.remove(usageHome, { recursive: true, force: true }).pipe(Effect.ignore);
            }
          }
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's trimmed email",
        token: JSON.stringify({ id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-email-" });
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          token,
        );
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin", HOME: profileDirectory },
          executable: Effect.die(new Error("not spawned")),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });

  it("parses usage output, orders Gemini before 3p windows, and skips disabled buckets", () => {
    const limits = parseAntigravityUsageOutput(
      JSON.stringify(USAGE_OUTPUT),
      "2026-12-09T05:00:00.000Z",
    );
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toEqual([
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini Models · 5-hour",
        usedPercent: 100,
        resetsAt: "2026-12-02T20:37:12.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini Models · Weekly",
        usedPercent: expect.closeTo(56.72, 2),
        resetsAt: "2026-12-08T06:54:52.000Z",
        windowDurationMins: 10080,
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude and GPT models · 5-hour",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it.each([
    {
      stderr: "Error: Antigravity is not available in your country.",
      reason: "probeFailed",
      contains: "regional restriction",
    },
    {
      stderr: "Error: Please sign in to view account usage.",
      reason: "unsupported",
      contains: "Sign in",
    },
    {
      stderr: 'Error: unexpected argument "usage".',
      reason: "unsupported",
      contains: "1.5.22",
    },
  ])("classifies failure stderr: $stderr", ({ stderr, reason, contains }) => {
    const classified = classifyAntigravityUsageFailure(stderr, "2026-12-09T05:00:00.000Z");
    expect(classified?.windows).toEqual([]);
    expect(classified?.unavailable?.reason).toBe(reason);
    expect(classified?.unavailable?.message).toContain(contains);
  });

  it("reports managed accounts that direct users to their administrator as unsupported with externalUsage", () => {
    const limits = parseAntigravityUsageOutput(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                description: "Contact your administrator for usage details.",
                buckets: [],
              },
              { name: "Third-Party Models", buckets: [] },
            ],
          },
        },
      }),
      "2026-12-09T05:00:00.000Z",
    );
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("unsupported");
    expect(limits.unavailable?.message).toContain("administrator");
    expect(limits.externalUsage).toEqual({
      label: "Antigravity quota",
      url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
    });

    const unexplained = parseAntigravityUsageOutput(
      JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
      "2026-12-09T05:00:00.000Z",
    );
    expect(unexplained.unavailable?.reason).toBe("probeFailed");
    expect(unexplained.externalUsage).toBeUndefined();
  });

  it("leaves generic errors unclassified", () => {
    expect(
      classifyAntigravityUsageFailure("Error: network unreachable", "2026-12-09T05:00:00.000Z"),
    ).toBeUndefined();
  });
});

import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { enrichProviderSnapshotWithVersionAdvisory } from "@cheche/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";

const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.1.314",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-31T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const fixture = Effect.fn("ClaudeMaintenance.test.fixture")(function* (
  install: "native" | "npm" = "native",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const binaryPath =
    install === "npm"
      ? path.join(directory, "lib/node_modules/@anthropic-ai/claude-code/cli.js")
      : path.join(directory, ".local/bin/claude");
  // Native installs symlink the launcher to a versioned binary.
  const realBinaryPath =
    install === "native"
      ? path.join(directory, ".local/share/claude/versions/2.1.314")
      : binaryPath;
  yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
  yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
  yield* fs.chmod(realBinaryPath, 0o755);
  if (realBinaryPath !== binaryPath) {
    yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
    yield* fs.symlink(realBinaryPath, binaryPath);
  }
  const configDirectory = path.join(directory, "config");
  yield* fs.makeDirectory(configDirectory);
  const npmPath = path.join(directory, "bin/npm");
  if (install === "npm") {
    yield* fs.makeDirectory(path.dirname(npmPath), { recursive: true });
    yield* fs.writeFileString(npmPath, "#!/bin/sh\n");
    yield* fs.chmod(npmPath, 0o755);
  }
  const npmProbes: Array<ReadonlyArray<string>> = [];
  const makeResolution = makeClaudeMaintenanceResolution({
    binaryPath,
    env: { PATH: install === "npm" ? path.dirname(npmPath) : "" },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command) || command.command !== npmPath) {
              return Effect.die(new Error("version checks may only ask npm"));
            }
            npmProbes.push(command.args.map(String));
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(1),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(
                    JSON.stringify({ "@anthropic-ai/claude-code": { latest: "2.1.316" } }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }),
        ),
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, { PATH: "", CLAUDE_CONFIG_DIR: configDirectory }),
      ),
    ),
  );
  return {
    fs,
    settingsPath: path.join(configDirectory, "settings.json"),
    npmProbes,
    makeResolution,
  };
});

it.layer(posixFixtureServices)("ClaudeMaintenance", (it) => {
  it.effect.each([
    {
      name: "stable channel",
      settings: '{"autoUpdatesChannel":"stable"}',
      channel: "stable",
      body: "2.1.308",
      expected: "2.1.308",
      advisory: "current",
      npm: false,
    },
    {
      name: "new native release",
      settings: undefined,
      channel: "latest",
      body: "2.1.315",
      expected: "2.1.315",
      advisory: "behind_latest",
      npm: false,
    },
    {
      name: "malformed feed",
      settings: undefined,
      channel: "latest",
      body: "<html>error</html>",
      expected: null,
      advisory: "unknown",
      npm: false,
    },
    {
      name: "npm install",
      settings: '{"autoUpdatesChannel":"stable"}',
      channel: "latest",
      body: "",
      expected: "2.1.316",
      advisory: "behind_latest",
      npm: true,
    },
  ])("advertises the installable version for $name", (row) =>
    Effect.gen(function* () {
      const f = yield* fixture(row.npm ? "npm" : "native");
      if (row.settings) yield* f.fs.writeFileString(f.settingsPath, row.settings);
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.includes("claude-code-releases/")
              ? new Response(row.body, { status: 200 })
              : Response.json({ version: "2.1.316" }),
          ),
        );
      });
      const maintenance = yield* (yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ))();
      const versions = yield* ProviderLatestVersions.make();
      const enrich = enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenance).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, client),
            Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, versions),
          ),
        ),
      );
      expect((yield* enrich).versionAdvisory).toMatchObject({
        status: row.advisory,
        latestVersion: row.expected,
      });
      const lookups = row.npm ? f.npmProbes : requests;
      expect(lookups).toHaveLength(1);
      if (row.npm) expect(f.npmProbes[0]?.[0]).toBe("outdated");
      else expect(requests[0]).toMatch(new RegExp(`claude-code-releases/${row.channel}$`));
      yield* enrich;
      expect(lookups).toHaveLength(1);
    }),
  );

  it.effect("bounds stalled feed bodies and skips disabled update checks", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let requests = 0;
      const client = HttpClient.make((request) => {
        requests++;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(new ReadableStream())),
        );
      });
      const capabilities = yield* (yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ))();
      const enrich = (enabled: boolean) =>
        enrichProviderSnapshotWithVersionAdvisory(snapshot, capabilities, {
          enableProviderUpdateChecks: enabled,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ProviderLatestVersions.layer,
              Layer.succeed(HttpClient.HttpClient, client),
            ),
          ),
        );
      expect((yield* enrich(false)).versionAdvisory?.status).toBe("unknown");
      expect(requests).toBe(0);
      const pending = yield* enrich(true).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 seconds");
      expect((yield* Fiber.join(pending)).versionAdvisory?.status).toBe("unknown");
      expect(requests).toBe(1);
    }),
  );
});

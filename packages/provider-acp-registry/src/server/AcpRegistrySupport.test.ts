import { DEFAULT_SERVER_SETTINGS, ProviderDriverKind, ProviderInstanceId } from "@cheche/contracts";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const registryUrl = "https://registry.test/registry.json";
const archiveUrl = "https://registry.test/example-agent.bin";
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const makeAgent = (
  distribution: AcpRegistrySupport.AcpRegistryAgent["distribution"],
): AcpRegistrySupport.AcpRegistryAgent => ({
  id: "example-agent",
  name: "Example Agent",
  version: "1.2.3",
  description: "ACP test agent",
  distribution,
});
const makeRegistry = (agent: AcpRegistrySupport.AcpRegistryAgent) =>
  JSON.stringify({ version: "1.0.0", agents: [agent] });
const settings = (input: Partial<AcpRegistrySettings> = {}) =>
  decodeSettings({ agentId: "example-agent", ...input });

const fixtureShell = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const drive = HostProcess.WorkingDirectory.defaultValue().slice(0, 2);
    const host = HostProcess.Environment.defaultValue();
    return ChildProcessSpawner.make((cmd) =>
      !ChildProcess.isStandardCommand(cmd) ||
      !/\/(?:fake-node\/bin\/npm|fake-uv\/bin\/uv)$/.test(cmd.command)
        ? delegate.spawn(cmd)
        : delegate.spawn(
            ChildProcess.make("sh.exe", [drive + cmd.command, ...cmd.args], {
              ...cmd.options,
              shell: false,
              env: { ...cmd.options.env, PATH: host.PATH, FAKE_HOST_DRIVE: drive },
            }),
          ),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerResolver = (
  execute: Parameters<typeof HttpClient.make>[0],
  environment: NodeJS.ProcessEnv = process.env,
) =>
  Layer.mergeAll(
    posixFixtureServices,
    HostProcess.Platform.defaultValue() === "win32" ? fixtureShell : Layer.empty,
    NodeCrypto.layer,
    TestProviderHost.layer().pipe(
      Layer.provide(Layer.mergeAll(posixFixtureServices, NodeCrypto.layer)),
    ),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
    Layer.succeed(HostProcess.LinuxLibc, "gnu"),
    Layer.succeed(HostProcess.Environment, environment),
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute)),
  );

const makeCatalog = Effect.fn("AcpRegistrySupport.test.makeCatalog")(function* (prefix?: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cacheDir = yield* fileSystem.makeTempDirectoryScoped(prefix ? { prefix } : undefined);
  const toolsDir = `${cacheDir}/tools`;
  const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
    cacheDir,
    toolsDir,
    registryUrl,
  });
  return { fileSystem, cacheDir, toolsDir, resolver };
});

const makeToolchain = Effect.fn("AcpRegistrySupport.test.makeToolchain")(function* (
  root: string,
  kind: "npm" | "uv",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binDir = path.join(root, kind === "npm" ? "fake-node" : "fake-uv", "bin");
  const globalBin = path.join(
    root,
    "tools",
    "example-agent",
    "1.2.3",
    kind === "npm" ? "npm" : "python",
    "bin",
  );
  const executablePath = path.join(globalBin, kind === "npm" ? "example-agent" : "fast-agent");
  const toolPath = path.join(binDir, kind);
  const logPath = path.join(root, `${kind}.log`);
  yield* fs.makeDirectory(binDir, { recursive: true });
  if (kind === "npm") yield* fs.makeDirectory(path.dirname(globalBin), { recursive: true });
  yield* fs.writeFileString(logPath, "");
  yield* fs.copyFile(
    path.join(import.meta.dirname, "testing", `AcpRegistrySupport.${kind}.fixture.sh`),
    toolPath,
  );
  yield* fs.chmod(toolPath, 0o755);
  const hostEnv = HostProcess.Environment.defaultValue();
  const extra: NodeJS.ProcessEnv =
    kind === "npm"
      ? {
          FAKE_NPM_LOG: logPath,
          FAKE_NPM_PREFIX: path.join(root, "external-npm-global"),
          FAKE_NPM_MANIFEST: encodeJson({
            name: "@example/acp",
            version: "1.2.3",
            bin: { "example-agent": "dist/cli.js" },
          }),
        }
      : {
          FAKE_UV_LOG: logPath,
          FAKE_UV_BIN: path.join(root, "external-uv-bin"),
          FAKE_UV_EXECUTABLE: executablePath,
        };
  return {
    environment: {
      ...hostEnv,
      PATH: `${binDir}:${hostEnv.PATH ?? ""}`,
      ...extra,
    } satisfies NodeJS.ProcessEnv,
    executablePath,
    globalBin,
    logPath,
  };
});

const archiveHttp = (agent: AcpRegistrySupport.AcpRegistryAgent, archive: Uint8Array) =>
  HttpClient.make((req) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        req,
        req.url === registryUrl ? new Response(makeRegistry(agent)) : new Response(archive.slice()),
      ),
    ),
  );

describe("AcpRegistrySupport", () => {
  it("selects compatible distribution including Windows arm64/x64 fallback", () => {
    const both = makeAgent({
      binary: { "linux-x86_64": { archive: archiveUrl, cmd: "./bin/ex", args: ["acp"] } },
      npx: { package: "@example/acp@1.2.3", args: ["--stdio"] },
    });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: both,
        preference: "auto",
        platformTarget: "linux-x86_64",
      }),
    ).toMatchObject({ kind: "binary", args: ["acp"] });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: both,
        preference: "npx",
        platformTarget: "linux-x86_64",
      }),
    ).toEqual({ kind: "npx", packageName: "@example/acp@1.2.3", args: ["--stdio"], env: {} });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: both,
        preference: "binary",
        platformTarget: "darwin-aarch64",
      }),
    ).toBeUndefined();
    const winX64 = makeAgent({
      binary: { "windows-x86_64": { archive: archiveUrl, cmd: "./x64.exe", args: ["acp"] } },
    });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: winX64,
        preference: "auto",
        platformTarget: "windows-aarch64",
      }),
    ).toMatchObject({ binaryTarget: { cmd: "./x64.exe" } });
  });

  it.effect(
    "resolves local commands safely without registry calls and reports missing/non-exec targets",
    () => {
      const requests: string[] = [];
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-local-" });
        const cmd = `${dir}/dsh`;
        yield* fs.writeFileString(cmd, "#!/bin/sh\n");
        yield* fs.chmod(cmd, 0o755);
        const env = { PATH: dir, OVERRIDE: "provider" };
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir: dir,
          toolsDir: `${dir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: "/none", OVERRIDE: "host" }),
        );
        const local = decodeSettings({
          source: "local",
          commandPath: "dsh",
          commandArgs: ["--profile", "acp", "$(touch injected); $VALUE"],
        });
        expect(yield* resolver.inspect(local)).toMatchObject({ status: "missing_runner" });
        expect(yield* resolver.resolve(local, "/ws", env)).toEqual({
          distribution: "local",
          spawn: {
            command: cmd,
            args: ["--profile", "acp", "$(touch injected); $VALUE"],
            cwd: "/ws",
            env,
            shell: false,
          },
        });
        expect(requests).toEqual([]);
        expect(yield* resolver.inspect(decodeSettings({ source: "local" }), env)).toEqual({
          status: "unconfigured",
        });
        const nonExec = `${dir}/noexec`;
        yield* fs.writeFileString(nonExec, "#!/bin/sh\n");
        yield* fs.chmod(nonExec, 0o644);
        const badPath =
          HostProcess.Platform.defaultValue() === "win32" ? `${dir}/missing` : nonExec;
        expect(
          yield* resolver
            .resolve(decodeSettings({ source: "local", commandPath: badPath }), "/ws", env)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "runner_unavailable" });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((r) => {
            requests.push(r.url);
            return Effect.die("unexpected");
          }),
        ),
      );
    },
  );

  it.effect(
    "handles musl selection, command overrides, managed npm repair, and uv PATH shadowing",
    () => {
      const gnu = {
        archive: "https://ex/gnu.tar.gz",
        cmd: "./vtcode",
        args: ["acp"],
        env: { REG: "1" },
      };
      const musl = { ...gnu, archive: "https://ex/musl.tar.gz" };
      const agent = makeAgent({ binary: { "linux-x86_64": gnu, "linux-x86_64-musl": musl } });
      const reqs: string[] = [];
      return Effect.gen(function* () {
        const { fileSystem, cacheDir, resolver } = yield* makeCatalog("che-acp-musl-");
        yield* Effect.flip(resolver.resolve(settings(), "/ws")).pipe(
          Effect.provideService(HostProcess.LinuxLibc, "musl"),
        );
        expect(reqs.filter((u) => u !== registryUrl)).toEqual([musl.archive]);

        const override = `${cacheDir}/example-agent`;
        yield* fileSystem.writeFileString(override, "#!/bin/sh\n");
        yield* fileSystem.chmod(override, 0o755);
        expect(
          (yield* resolver.resolve(settings({ commandPath: override }), "/ws", { HOST: "1" }))
            .spawn,
        ).toMatchObject({ command: override, args: ["acp"], env: { HOST: "1", REG: "1" } });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            layerResolver((r) => {
              reqs.push(r.url);
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  r,
                  r.url === registryUrl
                    ? new Response(makeRegistry(agent))
                    : new Response("stop", { status: 404 }),
                ),
              );
            }),
            Layer.succeed(HostProcess.LinuxLibc, "musl"),
          ),
        ),
      );
    },
  );

  it.effect("installs and repairs npm packages and prefers managed uv over PATH collisions", () =>
    Effect.gen(function* () {
      const npmAgent = makeAgent({ npx: { package: "@example/acp@V1.2.3", args: ["--stdio"] } });
      const { fileSystem, cacheDir } = yield* makeCatalog("che-acp-npm-");
      const npm = yield* makeToolchain(cacheDir, "npm");
      const npmResolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Environment, npm.environment),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((r) =>
            Effect.succeed(HttpClientResponse.fromWeb(r, new Response(makeRegistry(npmAgent)))),
          ),
        ),
      );
      expect((yield* npmResolver.resolve(settings(), "/ws", npm.environment)).spawn.command).toBe(
        npm.executablePath,
      );
      expect((yield* npmResolver.resolve(settings(), "/ws", npm.environment)).spawn.command).toBe(
        npm.executablePath,
      );
      expect(
        (yield* fileSystem.readFileString(npm.logPath)).match(/^install --global /gmu),
      ).toHaveLength(1);
      yield* fileSystem.remove(npm.executablePath);
      const userBin = `${cacheDir}/user-bin`;
      yield* fileSystem.makeDirectory(userBin);
      yield* fileSystem.writeFileString(`${userBin}/example-agent`, "#!/bin/sh\n");
      yield* fileSystem.chmod(`${userBin}/example-agent`, 0o755);
      expect(
        (yield* npmResolver.resolve(settings(), "/ws", {
          ...npm.environment,
          PATH: `${userBin}:${npm.environment.PATH}`,
        })).spawn.command,
      ).toBe(npm.executablePath);
      yield* fileSystem.remove(npm.executablePath);
      expect(
        (yield* npmResolver
          .resolve(settings(), "/ws", { ...npm.environment, npm_config_bin_links: "false" })
          .pipe(Effect.flip)).reason,
      ).toBe("install_failed");

      const uvDir = `${cacheDir}/uv-root`;
      yield* fileSystem.makeDirectory(uvDir, { recursive: true });
      const uvAgent = makeAgent({ uvx: { package: "fast-agent-acp==0.10.1", args: ["--acp"] } });
      const uv = yield* makeToolchain(uvDir, "uv");
      const uvResolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir: uvDir,
        toolsDir: `${uvDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Environment, uv.environment),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((r) =>
            Effect.succeed(HttpClientResponse.fromWeb(r, new Response(makeRegistry(uvAgent)))),
          ),
        ),
      );
      expect(
        (yield* uvResolver.resolve(settings(), "/ws", {
          ...uv.environment,
          PATH: `${userBin}:${uv.environment.PATH}`,
        })).spawn.command,
      ).toBe(uv.executablePath);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((r) => Effect.succeed(HttpClientResponse.fromWeb(r, new Response("{}")))),
      ),
    ),
  );

  it.effect(
    "installs verified binaries, follows registry version advances, supports parallel downloads, and checks uninstall references",
    () => {
      const bytes = new TextEncoder().encode("#!/bin/sh\necho example\n");
      const mk = (version: string, sha256?: string) => ({
        ...makeAgent({
          binary: {
            "linux-x86_64": {
              archive: `https://registry.test/ex-${version}.bin`,
              cmd: "./bin/example-agent",
              ...(sha256 ? { sha256 } : {}),
            },
          },
        }),
        version,
      });
      let current = mk("1.2.3", "97b29a636d7ddf7bf3567ae4d48c0f2a9b03943fd808b6efbf74f1dd3db131b7");
      const slowUrl = "https://registry.test/slow.bin";
      const slowAgent = {
        ...makeAgent({ binary: { "linux-x86_64": { archive: slowUrl, cmd: "./bin/slow" } } }),
        id: "slow-agent",
        name: "Slow",
      };
      let started: Deferred.Deferred<void> | undefined;
      let release: Deferred.Deferred<void> | undefined;
      return Effect.gen(function* () {
        started = yield* Deferred.make<void>();
        release = yield* Deferred.make<void>();
        const { fileSystem, resolver } = yield* makeCatalog("che-acp-bin-");
        const first = yield* resolver.resolve(settings(), "/ws");
        const second = yield* resolver.resolve(settings(), "/ws");
        expect(first.spawn.command).toBe(second.spawn.command);
        expect(yield* fileSystem.readFileString(first.spawn.command)).toBe(
          "#!/bin/sh\necho example\n",
        );

        const slowFiber = yield* resolver
          .prepare({ agentId: slowAgent.id })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        expect((yield* resolver.resolve(settings(), "/ws")).spawn.command).toBe(
          first.spawn.command,
        );
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(slowFiber)).toMatchObject({ prepared: true });

        current = mk("1.2.4");
        yield* TestClock.adjust("6 minutes");
        yield* resolver.search({ query: "example" });
        expect((yield* resolver.resolve(settings(), "/ws", {})).spawn.command).toContain("/1.2.4/");

        const hostSettings = yield* TestProviderHost.TestProviderHostSettings;
        const id = ProviderInstanceId.make("ref");
        yield* hostSettings.set({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Ref",
              enabled: true,
              config: { agentId: "example-agent", source: "registry" },
            },
          },
        });
        expect(yield* resolver.uninstallManagedBinary({ agentId: "example-agent" })).toEqual({
          agentId: "example-agent",
          removed: false,
        });
        yield* hostSettings.set({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Local",
              enabled: true,
              config: { agentId: "example-agent", source: "local", commandPath: "/local/a" },
            },
          },
        });
        expect(yield* resolver.uninstallManagedBinary({ agentId: "example-agent" })).toEqual({
          agentId: "example-agent",
          removed: true,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((req) => {
            if (req.url === registryUrl)
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ version: "1.0.0", agents: [slowAgent, current] })),
                ),
              );
            const res = HttpClientResponse.fromWeb(req, new Response(bytes.slice()));
            return req.url === slowUrl && started && release
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(res),
                )
              : Effect.succeed(res);
          }),
        ),
      );
    },
  );

  it.effect(
    "enforces security checks: unsafe cmd paths, SHA-256 mismatch, unpinned/blank agents, and outside symlink modes",
    () =>
      Effect.gen(function* () {
        const valid = makeAgent({
          binary: {
            "linux-x86_64": { archive: archiveUrl, cmd: "example-agent", sha256: "0".repeat(64) },
          },
        });
        const reqs: string[] = [];
        const badAgents = [
          { ...valid, id: "blank-name", name: "   " },
          { ...valid, id: "blank-ver", version: "\t" },
          { ...valid, id: "parent-ver", version: ".." },
          { ...makeAgent({ npx: { package: "@example/acp@latest" } }), id: "unpinned" },
          {
            ...makeAgent({
              binary: { "linux-x86_64": { archive: archiveUrl, cmd: "../outside" } },
            }),
            id: "escape",
          },
          valid,
        ];
        const { resolver } = yield* makeCatalog("che-acp-sec-");
        const found = yield* resolver.search({ query: "" });
        expect(found.agents.map((a) => a.id)).toEqual(["escape", "example-agent"]);
        expect(
          (yield* resolver.resolve(settings({ agentId: "escape" }), "/ws").pipe(Effect.flip))
            .reason,
        ).toBe("archive_invalid");
        expect(reqs.filter((u) => u !== registryUrl)).toEqual([]);
        expect(
          (yield* resolver.prepare({ agentId: "example-agent" }).pipe(Effect.flip)).reason,
        ).toBe("checksum_mismatch");

        if (HostProcess.Platform.defaultValue() !== "win32") {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-link-" });
          const outside = `${dir}/outside`;
          yield* fs.writeFileString(outside, "private\n");
          yield* fs.chmod(outside, 0o600);
          yield* fs.makeDirectory(`${dir}/src`);
          yield* fs.symlink(outside, `${dir}/src/agent`);
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          expect(
            yield* (yield* spawner.spawn(
              ChildProcess.make("tar", ["-czf", `${dir}/a.tar.gz`, "-C", `${dir}/src`, "agent"]),
            )).exitCode,
          ).toBe(0);
          const linkAgent = makeAgent({
            binary: {
              "linux-x86_64": { archive: "https://registry.test/a.tar.gz", cmd: "./agent" },
            },
          });
          const linkRes = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
            cacheDir: dir,
            toolsDir: `${dir}/tools`,
            registryUrl,
          }).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              archiveHttp(linkAgent, yield* fs.readFile(`${dir}/a.tar.gz`)),
            ),
          );
          expect((yield* linkRes.prepare({ agentId: linkAgent.id }).pipe(Effect.flip)).reason).toBe(
            "archive_invalid",
          );
          expect((yield* fs.stat(outside)).mode & 0o777).toBe(0o600);
        }
        return badAgents.length;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((req) => {
            if (req.url === registryUrl) {
              const valid = makeAgent({
                binary: {
                  "linux-x86_64": {
                    archive: archiveUrl,
                    cmd: "example-agent",
                    sha256: "0".repeat(64),
                  },
                },
              });
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      version: "1.0.0",
                      agents: [
                        { ...valid, id: "blank-name", name: "   " },
                        { ...valid, id: "blank-ver", version: "\t" },
                        { ...valid, id: "parent-ver", version: ".." },
                        {
                          ...makeAgent({ npx: { package: "@example/acp@latest" } }),
                          id: "unpinned",
                        },
                        {
                          ...makeAgent({
                            binary: { "linux-x86_64": { archive: archiveUrl, cmd: "../outside" } },
                          }),
                          id: "escape",
                        },
                        valid,
                      ],
                    }),
                  ),
                ),
              );
            }
            return Effect.succeed(HttpClientResponse.fromWeb(req, new Response("wrong")));
          }),
        ),
      ),
  );

  it.effect(
    "ranks search deterministically, refreshes disk index with backoff/invalidation, and lists managed binary dirs",
    () =>
      Effect.gen(function* () {
        const v1 = makeAgent({ npx: { package: "example-agent@1.0.0" } });
        let current = {
          ...makeAgent({ npx: { package: "example-agent@2.0.0" } }),
          version: "2.0.0",
        };
        let fail = false;
        let reqs = 0;
        const { fileSystem, cacheDir } = yield* makeCatalog("che-acp-refresh-");
        const path = yield* Path.Path;
        yield* fileSystem.makeDirectory(`${cacheDir}/acp-registry`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${cacheDir}/acp-registry/registry.json`,
          makeRegistry(v1),
        );
        const npm = yield* makeToolchain(cacheDir, "npm");
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(HostProcess.Environment, npm.environment),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((r) => {
              reqs++;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  r,
                  fail ? new Response(null, { status: 503 }) : new Response(makeRegistry(current)),
                ),
              );
            }),
          ),
        );
        expect(yield* resolver.inspect(settings())).toMatchObject({
          status: "ready",
          version: "1.2.3",
        });
        expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
          true,
        );
        expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
          false,
        );
        expect(reqs).toBe(1);
        yield* resolver.invalidateIndex();
        fail = true;
        expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
          false,
        );
        expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
          false,
        );
        expect(reqs).toBe(2);
        fail = false;
        current = {
          ...makeAgent({ npx: { package: "example-agent@2.0.0", args: ["--flag"] } }),
          version: "2.0.0",
        };
        yield* resolver.invalidateIndex();
        expect(yield* resolver.inspect(settings())).toMatchObject({
          status: "ready",
          version: "2.0.0",
        });
        expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
          true,
        );
        expect(reqs).toBe(3);

        yield* fileSystem.makeDirectory(
          path.join(cacheDir, "tools", "kimi", "1.50.0", "linux-x86_64", "cmd"),
          { recursive: true },
        );
        yield* fileSystem.writeFileString(
          path.join(cacheDir, "acp-registry", "registry.json"),
          encodeJson({
            version: "1.0.0",
            agents: [
              {
                ...makeAgent({
                  binary: { "linux-x86_64": { archive: archiveUrl, cmd: "cmd/kimi" } },
                }),
                id: "kimi",
                name: "Kimi",
                version: "1.50.0",
              },
            ],
          }),
        );
        const dirs = yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
          cacheDir,
          toolsDir: path.join(cacheDir, "tools"),
          platform: "linux",
          architecture: "x64",
        });
        expect(dirs).toEqual([
          path.join(cacheDir, "tools", "kimi", "1.50.0", "linux-x86_64", "cmd"),
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerResolver(() => Effect.die("unused")))),
  );
});

describe("on a Windows host", () => {
  it.effect(
    "never builds a Node report and deduplicates Path/npm/uv env keys case-insensitively",
    () => {
      const getReport = vi.spyOn(process.report, "getReport");
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-win32-" });
        const toolsDir = path.join(cacheDir, "tools");
        const fakeBin = path.join(cacheDir, "fake-bin");
        const npmPath = path.join(fakeBin, "npm.exe");
        const uvPath = path.join(fakeBin, "uv.exe");
        yield* fs.makeDirectory(fakeBin, { recursive: true });
        yield* fs.writeFileString(npmPath, "npm");
        yield* fs.writeFileString(uvPath, "uv");
        const npmRoot = path.join(toolsDir, "example-agent", "1.2.3", "npm");
        const uvBin = path.join(toolsDir, "example-uv-agent", "1.2.3", "python", "bin");
        const npmExe = path.join(npmRoot, "example-agent.cmd");
        const uvExe = path.join(uvBin, "example-uv-agent.exe");
        const envs: Array<Record<string, string | undefined> | undefined> = [];
        let uvInstalled = false;
        const handle = (stdout: string) =>
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: stdout ? Stream.make(new TextEncoder().encode(stdout)) : Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        const spawner = ChildProcessSpawner.make((cmd) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(cmd)) return handle("");
            envs.push(
              cmd.options.env
                ? Object.fromEntries(
                    Object.entries(cmd.options.env).map(([k, v]) => [
                      k,
                      typeof v === "string" ? v : undefined,
                    ]),
                  )
                : undefined,
            );
            if (cmd.args[0] === "root") return handle(`${path.join(npmRoot, "node_modules")}\n`);
            if (cmd.args[0] === "prefix") return handle(`${npmRoot}\n`);
            if (cmd.args[0] === "install") {
              yield* fs.makeDirectory(path.join(npmRoot, "node_modules", "example-agent"), {
                recursive: true,
              });
              yield* fs.writeFileString(
                path.join(npmRoot, "node_modules", "example-agent", "package.json"),
                JSON.stringify({ name: "example-agent", version: "1.2.3", bin: "cli.js" }),
              );
              yield* fs.writeFileString(npmExe, "@echo off\r\n");
            } else if (cmd.args[0] === "tool" && cmd.args[1] === "list")
              return handle(uvInstalled ? "example-uv-agent v1.2.3\n" : "");
            else if (cmd.args[0] === "tool" && cmd.args[1] === "install") {
              uvInstalled = true;
              yield* fs.makeDirectory(uvBin, { recursive: true });
              yield* fs.writeFileString(uvExe, "uv");
            } else if (cmd.args[0] === "tool" && cmd.args[1] === "dir") return handle(`${uvBin}\n`);
            return handle("");
          }),
        );
        const agents = [
          makeAgent({ npx: { package: "example-agent@1.2.3" } }),
          {
            ...makeAgent({ uvx: { package: "example-uv-agent@1.2.3" } }),
            id: "example-uv-agent",
            name: "UV",
          },
        ];
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir,
          registryUrl,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Architecture, "x64"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.succeed(SpawnExecutableResolution, (c) =>
                c === "npm" || c === npmPath
                  ? npmPath
                  : c === "uv" || c === uvPath
                    ? uvPath
                    : c === path.join(npmRoot, "example-agent")
                      ? npmExe
                      : c === "example-uv-agent"
                        ? uvExe
                        : undefined,
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((r) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      r,
                      new Response(JSON.stringify({ version: "1.0.0", agents })),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        const winEnv = {
          Path: "C:\\Windows\\System32",
          NPM_CONFIG_PREFIX: "C:\\bad",
          NPM_CONFIG_CACHE: "C:\\bad",
          uv_tool_dir: "C:\\bad",
          uv_tool_bin_dir: "C:\\bad",
          uv_cache_dir: "C:\\bad",
        };
        const rNpm = yield* resolver.resolve(
          settings({ agentId: "example-agent", distribution: "npx" }),
          cacheDir,
          winEnv,
        );
        const rUv = yield* resolver.resolve(
          settings({ agentId: "example-uv-agent", distribution: "uvx" }),
          cacheDir,
          winEnv,
        );
        expect(getReport).not.toHaveBeenCalled();
        expect(Object.keys(rNpm.spawn.env ?? {}).filter((k) => /^path$/i.test(k))).toEqual([
          "PATH",
        ]);
        expect(Object.keys(rUv.spawn.env ?? {}).filter((k) => /^path$/i.test(k))).toEqual(["PATH"]);
        expect(
          envs.some((e) => e?.npm_config_prefix === npmRoot && e.UV_CACHE_DIR === undefined),
        ).toBe(true);
        expect(
          envs.some((e) => e?.UV_CACHE_DIR === path.join(cacheDir, "acp-registry", "uv-cache")),
        ).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => getReport.mockRestore())),
      );
    },
  );
});

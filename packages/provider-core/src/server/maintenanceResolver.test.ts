// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  homebrewOwnershipFromCommandPath,
  invalidateLatestProviderVersion,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  makeTargetedProviderUpdateAction,
  normalizeCommandPath,
  npmGlobalPrefixFromCommandPath,
  parseHomebrewLatestVersion,
  resolveLatestProviderVersion,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "./maintenanceResolver.ts";
import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

const driver = (v: string) => ProviderDriverKind.make(v);
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const makeTempDir = (name: string) =>
  Effect.acquireRelease(
    SecureRandom.SecureRandom.pipe(
      Effect.flatMap((r) => r.uuidV4()),
      Effect.map((id) => NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), `${name}-${id}`)),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })),
  );
const isNative = (seg: string) => (p: string) => normalizeCommandPath(p).includes(seg);
const pkgResolver = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  nativeUpdate: null,
});
const nativeResolver = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  nativeUpdate: { args: ["update"], isCommandPath: isNative("/.local/bin/native-package-tool") },
});
const miseResolver = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  mise: { tool: "package-tool" },
  nativeUpdate: null,
});
const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("packageTool"),
  driver: driver("packageTool"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const manualCaps: ProviderMaintenanceCapabilities = {
  provider: driver("packageTool"),
  packageName: "@example/package-tool",
  update: null,
};
const writeExec = (p: string) => {
  NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true });
  NodeFS.writeFileSync(p, "#!/bin/sh\n");
  NodeFS.chmodSync(p, 0o755);
};
const linkPkg = (dir: string, name: string, segs: ReadonlyArray<string>) => {
  const target = NodePath.join(dir, ...segs, "bin", `${name}.js`);
  writeExec(target);
  const link = NodePath.join(dir, "bin", NodePath.sep === "\\" ? `${name}.cmd` : name);
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  return link;
};
const noSpawn = ChildProcessSpawner.make(() => Effect.die("unexpected spawn"));
const stdoutSpawner = (
  onSpawn: (cmd: string, args: ReadonlyArray<string>) => string,
  exitOf: (args: ReadonlyArray<string>) => number = () => 0,
) =>
  ChildProcessSpawner.make((c) => {
    const { command, args } = c as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitOf(args))),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitOf(args)),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(onSpawn(command, args))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
const miseSpawner = (
  answers: {
    readonly which: string;
    readonly latest?: string;
    readonly installed: Record<string, ReadonlyArray<unknown>>;
  },
  spawned: Array<ReadonlyArray<string>>,
) =>
  stdoutSpawner((cmd, args) => {
    spawned.push([cmd, ...args]);
    if (args[0] === "which") return `${answers.which}\n`;
    if (args[0] === "latest") return `${answers.latest ?? ""}\n`;
    const tool = args.slice(1).find((a) => !a.startsWith("-"));
    const cfg = tool
      ? Object.keys(answers.installed).find((n) => n.replace(/^[^:]+:/, "") === tool)
      : undefined;
    return JSON.stringify(
      tool ? (answers.installed[tool] ?? answers.installed[cfg ?? ""] ?? []) : answers.installed,
    );
  });

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Environment, { PATH: "" }),
  ),
)("providerMaintenance", (it) => {
  it.effect(
    "reads npm registry version, skips when disabled, and caches/invalidates native npm view",
    () =>
      Effect.gen(function* () {
        expect(
          yield* resolveLatestProviderVersion(manualCaps).pipe(
            Effect.provide(ProviderLatestVersions.layer),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((r) =>
                Effect.succeed(HttpClientResponse.fromWeb(r, Response.json({ version: "1.2.3" }))),
              ),
            ),
          ),
        ).toBe("1.2.3");
        const disabled = yield* enrichProviderSnapshotWithVersionAdvisory(
          { ...snapshot, installedVersion: "1.1.0" },
          manualCaps,
          { enableProviderUpdateChecks: false },
        ).pipe(
          Effect.provide(ProviderLatestVersions.layer),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no http")),
          ),
        );
        expect(disabled.versionAdvisory).toMatchObject({ status: "unknown", latestVersion: null });

        if (symlinksSupported && !windowsHost) {
          const dir = yield* makeTempDir("che-reg");
          const npmBin = NodePath.join(dir, "npm-bin");
          writeExec(NodePath.join(npmBin, "npm"));
          const bin = NodePath.join(dir, ".local/bin/native-package-tool");
          writeExec(bin);
          let probes = 0;
          const caps = yield* resolveProviderMaintenanceCapabilitiesEffect(nativeResolver, {
            binaryPath: bin,
            env: { PATH: "" },
          }).pipe(
            Effect.provideService(HostProcess.Environment, { PATH: npmBin }),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner(() => {
                probes++;
                return '"1.2.0"';
              }),
            ),
          );
          yield* Effect.gen(function* () {
            expect(
              (yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, caps)).versionAdvisory
                ?.latestVersion,
            ).toBe("1.2.0");
            expect(yield* resolveLatestProviderVersion(caps)).toBe("1.2.0");
            expect(probes).toBe(1);
            yield* invalidateLatestProviderVersion(caps);
            expect(yield* resolveLatestProviderVersion(caps)).toBe("1.2.0");
            expect(probes).toBe(2);
          }).pipe(
            Effect.provideServiceEffect(
              ProviderLatestVersions.ProviderLatestVersions,
              ProviderLatestVersions.make([["@example/native-package-tool", "9.9.9"]]),
            ),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no http")),
            ),
          );
        }
      }),
  );

  it("handles advisories, npm global prefix parsing, Homebrew parsing, and targeted update pinning safety", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: { ...manualCaps, installPath: "/Apps/Tool.app/bin/tool" },
      }),
    ).toMatchObject({ status: "behind_latest", canUpdate: false });
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "npm",
          updateArgs: ["install", "-g", "@example/package-tool@latest"],
          updateLockKey: "npm-global:/usr/local",
        }),
      }),
    ).toMatchObject({ status: "behind_latest", canUpdate: true });

    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/usr/local");
    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/other/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBeNull();
    expect(
      npmGlobalPrefixFromCommandPath(
        "/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/");
    expect(
      homebrewOwnershipFromCommandPath("/opt/homebrew/Cellar/claude-code@latest/2.1.0/bin/claude"),
    ).toEqual({ kind: "formula", name: "claude-code@latest", prefix: "/opt/homebrew" });
    expect(homebrewOwnershipFromCommandPath("/usr/local/Caskroom/codex/0.148.0/codex")).toEqual({
      kind: "cask",
      name: "codex",
      prefix: "/usr/local",
    });
    expect(homebrewOwnershipFromCommandPath("/usr/local/bin/codex")).toBeNull();
    expect(
      parseHomebrewLatestVersion(
        JSON.stringify({ formulae: [{ versions: { stable: "2.1.5" } }] }),
        { kind: "formula", name: "claude-code", prefix: "/opt/homebrew" },
      ),
    ).toBe("2.1.5");
    expect(
      parseHomebrewLatestVersion("bad", {
        kind: "formula",
        name: "claude-code",
        prefix: "/opt/homebrew",
      }),
    ).toBeNull();

    const caps = makeProviderMaintenanceCapabilities({
      provider: driver("codex"),
      packageName: "@openai/codex",
      updateExecutable: "npm",
      updateLockKey: "npm-global:/opt/node",
      updateArgs: [
        "install",
        "-g",
        "--prefix",
        "/opt/node",
        "--allow-scripts=@openai/codex",
        "@openai/codex@latest",
      ],
      env: { PATH: "/opt/node/bin" },
    });
    expect(makeTargetedProviderUpdateAction(caps, "2.0.0")?.args).toEqual([
      "install",
      "-g",
      "--prefix",
      "/opt/node",
      "--allow-scripts=@openai/codex",
      "@openai/codex@2.0.0",
    ]);
    for (const lockKey of ["codex-native", "homebrew", "manual"])
      expect(
        makeTargetedProviderUpdateAction(
          { ...caps, update: { ...caps.update!, lockKey } },
          "2.0.0",
        ),
      ).toBeNull();
    // Security: reject shell injection version strings.
    expect(makeTargetedProviderUpdateAction(caps, "2.0.0; rm -rf /")).toBeNull();
  });

  it.effect("resolves WinGet/Chocolatey/native/Windows-npm ownership safely", () =>
    Effect.gen(function* () {
      const claude = {
        provider: driver("claudeAgent"),
        npmPackageName: "@anthropic-ai/claude-code",
        nativeUpdate: { args: ["update"], isCommandPath: isNative("/.local/bin/claude") },
      };
      const res = (resolved: string, real = resolved) =>
        resolvePackageManagedProviderMaintenance(claude, {
          binaryPath: "claude",
          resolvedCommandPath: resolved,
          realCommandPath: real,
          env: {},
          platform: "win32",
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );
      expect(
        (yield* res(
          "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe",
          "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe",
        )).update,
      ).toBeNull();
      expect(yield* res("C:\\ProgramData\\chocolatey\\bin\\claude.exe")).toMatchObject({
        update: null,
        manualCommand: "choco upgrade claude-code",
      });
      expect((yield* res("C:\\Users\\me\\.local\\bin\\claude.exe")).update).toMatchObject({
        args: ["update"],
        lockKey: "claudeAgent-native",
      });

      const dir = yield* makeTempDir("che-win-npm");
      const shim = NodePath.join(dir, "package-tool.cmd");
      NodeFS.mkdirSync(NodePath.join(dir, "node_modules", "@example", "package-tool"), {
        recursive: true,
      });
      NodeFS.writeFileSync(shim, "@echo off\r\n");
      NodeFS.writeFileSync(NodePath.join(dir, "npm.cmd"), "@echo off\r\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, "node_modules", "@example", "package-tool", "package.json"),
        "{}",
      );
      expect(
        (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
          binaryPath: shim,
          env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        )).update,
      ).toMatchObject({
        executable: "npm",
        args: ["install", "-g", "--prefix", dir, expect.any(String), expect.any(String)],
      });
    }),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "resolves npm, pnpm, bun, native, brew, and custom installs with cooldown handling",
    () =>
      Effect.gen(function* () {
        const npmDir = yield* makeTempDir("che-npm");
        const npmLink = linkPkg(npmDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        const npmBin = NodePath.join(npmDir, "bin");
        writeExec(NodePath.join(npmBin, "npm"));
        const npmCaps = yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
          binaryPath: npmLink,
          env: { PATH: npmBin },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (_c, a) =>
                JSON.stringify(
                  a[0] === "outdated"
                    ? { "@example/package-tool": { current: "1.0.0", latest: "1.1.0" } }
                    : { dependencies: { "@example/package-tool": { version: "1.0.0" } } },
                ),
              (a) => (a[0] === "outdated" ? 1 : 0),
            ),
          ),
        );
        expect(npmCaps.update?.args).toEqual([
          "install",
          "-g",
          "--prefix",
          npmDir.replaceAll("\\", "/"),
          "--allow-scripts=@example/package-tool",
          "@example/package-tool@latest",
        ]);
        expect(
          (yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, npmCaps).pipe(
            Effect.provideServiceEffect(
              ProviderLatestVersions.ProviderLatestVersions,
              ProviderLatestVersions.make([["@example/package-tool", "9.9.9"]]),
            ),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("cached")),
            ),
          )).versionAdvisory,
        ).toMatchObject({ status: "behind_latest", latestVersion: "1.1.0" });

        const pnpmDir = yield* makeTempDir("che-pnpm");
        const pnpmLink = linkPkg(pnpmDir, "package-tool", [
          ".local",
          "share",
          "pnpm",
          "global",
          "5",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        const pnpmBin = NodePath.join(pnpmDir, "pnpm-bin");
        writeExec(NodePath.join(pnpmBin, "pnpm"));
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: pnpmLink,
            env: { PATH: pnpmBin },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner(() => "11.1.3\n"),
            ),
          )).update?.command,
        ).toBe("pnpm add -g --allow-build=@example/package-tool @example/package-tool@latest");
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: pnpmLink,
            env: { PATH: pnpmBin },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner(() => "10.3.0\n"),
            ),
          )).update?.command,
        ).toBe("pnpm add -g @example/package-tool@latest");
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: pnpmLink,
            env: { PATH: "" },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn))).update,
        ).toBeNull();

        const bunDir = yield* makeTempDir("che-bun");
        const bunBin = NodePath.join(bunDir, ".bun", "bin");
        writeExec(NodePath.join(bunBin, "bun"));
        writeExec(NodePath.join(bunBin, "package-tool"));
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: "package-tool",
            env: { PATH: bunBin },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          )).update?.command,
        ).toBe("bun i -g @example/package-tool@latest");

        const brewDir = yield* makeTempDir("che-brew");
        const brewPath = NodePath.join(brewDir, "bin", "brew");
        writeExec(brewPath);
        const keg = NodePath.join(brewDir, "Cellar", "package-tool", "1.0.0", "bin", "tool");
        writeExec(keg);
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: keg,
            env: { PATH: "" },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner((_c, a) => (a[0] === "--prefix" ? `${brewDir}\n` : "{}")),
            ),
          )).update,
        ).toMatchObject({
          executable: brewPath,
          args: ["upgrade", "package-tool"],
          lockKey: "homebrew",
        });

        const customDir = yield* makeTempDir("che-custom");
        const custom = NodePath.join(customDir, "tools", "package-tool");
        writeExec(custom);
        expect(
          (yield* resolveProviderMaintenanceCapabilitiesEffect(pkgResolver, {
            binaryPath: custom,
            env: { PATH: "" },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn))).update,
        ).toBeNull();
      }),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "handles mise ownership, latest/shim/backend upgrades, pinned manual fallback, and cached retry on interrupt",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempDir("che-mise");
        const miseBin = NodePath.join(dir, "mise-bin");
        const misePath = NodePath.join(miseBin, "mise");
        writeExec(misePath);
        const toolDir = NodePath.join(dir, "mise", "installs", "npm-package-tool");
        NodeFS.mkdirSync(toolDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(toolDir, ".mise.backend.toml"),
          'short = "npm:package-tool"\nfull = "npm:package-tool"\nexplicit_backend = true\n',
        );
        const inst = NodePath.join(toolDir, "1.0.0");
        const bin = NodePath.join(inst, "bin", "package-tool");
        writeExec(bin);
        NodeFS.symlinkSync(inst, NodePath.join(toolDir, "latest"));
        const shim = NodePath.join(dir, "mise", "shims", "package-tool");
        NodeFS.mkdirSync(NodePath.dirname(shim), { recursive: true });
        NodeFS.symlinkSync(misePath, shim);
        const spawned: Array<ReadonlyArray<string>> = [];
        const caps = yield* resolveProviderMaintenanceCapabilitiesEffect(miseResolver, {
          binaryPath: shim,
          env: { PATH: miseBin },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              {
                which: bin,
                latest: "1.1.0",
                installed: {
                  "npm:package-tool": [
                    { install_path: inst, requested_version: "latest", active: true },
                  ],
                },
              },
              spawned,
            ),
          ),
        );
        expect(caps.update).toMatchObject({
          command: "mise upgrade npm:package-tool",
          executable: misePath,
          args: ["upgrade", "npm:package-tool"],
        });
        expect(spawned.some((a) => a[1] === "latest")).toBe(false);

        const pinned = yield* resolveProviderMaintenanceCapabilitiesEffect(miseResolver, {
          binaryPath: shim,
          env: { PATH: miseBin },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              {
                which: bin,
                installed: {
                  "npm:package-tool": [
                    { install_path: inst, requested_version: "1.0.0", active: true },
                  ],
                },
              },
              [],
            ),
          ),
        );
        expect(pinned.update).toBeNull();
      }),
  );

  it.effect("resolves again after the first cached read is interrupted", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let runs = 0;
      const resolve = yield* makeCachedProviderMaintenanceResolution(
        Effect.suspend(() =>
          ++runs === 1 ? Effect.never : Deferred.await(release).pipe(Effect.as(manualCaps)),
        ),
      );
      yield* Fiber.interrupt(yield* Effect.forkChild(resolve(), { startImmediately: true }));
      const owner = yield* Effect.forkChild(resolve(), { startImmediately: true });
      const waiter = yield* Effect.forkChild(resolve(), { startImmediately: true });
      yield* Fiber.interrupt(owner);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiter)).toEqual(manualCaps);
      expect(runs).toBe(2);
    }),
  );
});

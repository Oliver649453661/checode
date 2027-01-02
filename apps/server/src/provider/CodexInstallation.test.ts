import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as CodexInstallation from "./CodexInstallation.ts";
import { WindowsAppxInstallLocations } from "./CodexExecutable.ts";
import * as ModelManifest from "./ModelManifest.ts";

const windows = HostProcess.Platform.defaultValue() === "win32";
const target = windows ? "aarch64-pc-windows-msvc" : "aarch64-apple-darwin";
const suffix = windows ? ".exe" : "";
const localName = windows ? "codex.cmd" : "codex";

function localProbe(
  version: string,
  options: {
    probeLog?: string;
    unavailable?: string;
    checkName?: boolean;
    appServerFails?: boolean;
  } = {},
) {
  if (windows)
    return (
      [
        "@echo off",
        options.checkName && 'if /I not "%~nx0"=="codex.cmd" exit /b 1',
        options.probeLog && 'set "probeArgs=%*"',
        options.probeLog && `>>"${options.probeLog}" echo %probeArgs:"=%`,
        options.unavailable && `if exist "${options.unavailable}" exit /b 1`,
        `if "%~1"=="--version" echo codex-cli ${version}`,
        `if "%~1"=="app-server" exit /b ${options.appServerFails ? 1 : 0}`,
        "exit /b 0",
      ]
        .filter(Boolean)
        .join("\r\n") + "\r\n"
    );
  return (
    [
      "#!/bin/sh",
      options.checkName && 'case "$0" in */codex) ;; *) exit 1;; esac',
      options.probeLog && `printf '%s\\n' "$*" >> '${options.probeLog}'`,
      options.unavailable && `[ -f '${options.unavailable}' ] && exit 1`,
      `case "$1" in --version) printf '%s\\n' 'codex-cli ${version}';; app-server) exit ${options.appServerFails ? 1 : 0};; esac`,
    ]
      .filter(Boolean)
      .join("\n") + "\n"
  );
}

const archive = windows
  ? Buffer.from(
      "H4sIAAAAAAACCu3XT2uDMBzG8bwUybnaX9RY6AvZPdqgbmsiSfqPsfc+4tgoXnqZYdDnc0hUAh7CV2I7mm1nD/pa6Ktm6yAi2kk5z0S0nIlI3l0TI0FVSSwjlsDJB+UYJXnXPzTvPYNn1f70n8cxP8ZhsD785efgcf/1ov9KlDX6TyHuNSp4Xt/tTyoMW9evdAZ43H+56F8I2qH/FFyPBtD/pLo31evi1VuTvn8hm2X/VY3zfxIf/F3d7Cm8aOdHa/g+E5uMn3/vOBVCNoXgm4wH5Xod4kOlXDc0dT51+WU0B3vx+dGfu7hIm+Bukx3NvLC9/73kn+gNAAAAAAAAAAAAAABgbV8o//SfACgAAA==",
      "base64",
    )
  : Buffer.from(
      "H4sIAAAAAAAC/+3W0W6DIBQGYB/FcD0sKNSkD7J7aom6tmAQtzXL3n3QZM3qdWVt+n8XoCckJp78wLY3q8bu9Ge2HBbUUp7nYD4H8s9zrNdSsCxnWQLT6JULn8ye09K9h/u2/c0/jSM9xqGzo0+bf3Gdf15WQiD/Kdy61/CA+z8dlO9Wrv2387+c5Z9VZY38p7BY0+Gh8t/sVauLt9Ga9Pnnop7ln1e4/6fxRQ7qZCf/qt3YW0M2OX/JyfvljbCCy3XBSaiGH9VqH4tKuaZbC6qG4aDpTrmP3sQV2nh3Gmxvzqsud0vyjaABAAAAAAAAAAAAAAAk8gOq19rvACgAAA==",
      "base64",
    );
const asset = {
  version: "0.156.1",
  target,
  url: "https://github.com/openai/codex/releases/download/test/package.tar.gz",
  archiveBytes: archive.length,
};

const makeHarness = Effect.fn("test.makeCodexInstallation")(function* (
  input: {
    options?: Partial<CodexInstallation.CodexInstallationOptions>;
    manifestCurrent?: Effect.Effect<ModelManifest.ModelManifestData>;
    body?: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>;
    baseDir?: string;
    local?: { version: string; appServerFails?: boolean };
    responses?: Readonly<Record<string, () => Response>>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir =
    input.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-install-test-" }));
  const path = yield* Path.Path;
  const localDirectory = path.join(baseDir, "local");
  const localBinaryPath = path.join(localDirectory, localName);
  const probeLog = path.join(baseDir, "local-probes.txt");
  if (input.local && !(yield* fs.exists(localBinaryPath))) {
    yield* fs.makeDirectory(localDirectory, { recursive: true });
    yield* fs.writeFileString(
      localBinaryPath,
      localProbe(input.local.version, { ...input.local, probeLog }),
      { mode: 0o755 },
    );
  }
  let downloads = 0;
  const digest = yield* Digest.Digest;
  const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, archive).pipe(Effect.orDie));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const installation = yield* CodexInstallation.makeCodexInstallation({
    baseDir,
    releaseAsset: { ...asset, sha256 },
    validate: () => Effect.void,
    ...input.options,
  }).pipe(
    Effect.provideService(ModelManifest.ModelManifest, {
      current: input.manifestCurrent ?? Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshInBackground: Effect.void,
    }),
    Effect.provideService(HostProcess.Platform, windows ? "win32" : "darwin"),
    Effect.provideService(WindowsAppxInstallLocations, () => Effect.succeed([])),
    Effect.provideService(HostProcess.Architecture, "arm64"),
    Effect.provideService(HostProcess.Environment, {
      PATH: input.local ? localDirectory : "",
      SystemRoot: "C:\\Windows",
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          downloads++;
          const respond = input.responses?.[request.url];
          if (respond) return HttpClientResponse.fromWeb(request, respond());
          return Object.defineProperty(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
            "stream",
            { value: input.body ?? Stream.succeed(archive) },
          );
        }),
      ),
    ),
  );
  return { installation, fs, baseDir, localBinaryPath, probeLog, downloads: () => downloads };
});

const terminalState = (installation: CodexInstallation.CodexInstallation["Service"]) =>
  installation.changes.pipe(
    Stream.filter((state) => ["succeeded", "failed", "cancelled"].includes(state.phase)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const upstreamVersion = "0.163.0";
const upstreamArchive = windows
  ? Buffer.from(
      "H4sIAAAAAAACCu3XTWuDMBzH8bwUybnaf3wq9IXsHtOgbmsiSfrE2HsfcWwUL73MMOjvc0hUAh7CV2I3mq2yB30t9FWzdRAR7ZpmnoloORNRc3dNjARVJbGMWAInH6RjlORd/9C89wyeVffTfx7H/BiHwfrwl5+Dx/3Xi/4rUdboP4W416jgeX23P8kwbF2/0hngcf/lon8haIf+U3A9GkD/k1RvstfFq7cmff+iaZf9VzXO/0l88Hd5s6fwop0freH7TGwyfv6941SItiqIbzIepOt1iA+ldGpo63xS+WU0B3vx+dGfVVykTXC3yY5mXtjd/17yT/QGAAAAAAAAAAAAAACwti9XRhWqACgAAA==",
      "base64",
    )
  : Buffer.from(
      "H4sIAAAAAAACA+3WzY7CIBQF4D5Kw1oqtNQmPoh7rKStP9BQdMaYefcBE43T9RQ1nm8B7Q1Jk94cYN3peW026juZDvOqsrzO3nj2yofnUK9KwZKUJREcByet/2TymabuPby29S3/NIz0EIbWDC5u/sXf/PO8EAL5j+G/ew1vuP/TXrp2bpunnf/5KP+syCvkP4bJmg5vlf96JxuVbQej4+efi2qUf17g/h/Hhezl2RzdStmhM5osUz5Lyen+RljGF0XGiK/6H9UoF4pS2rpdCCr7fq/oRtqvTocVSjt77k2nr6vud0vyg6ABAAAAAAAAAAAAAABE8gvVbjvaACgAAA==",
      "base64",
    );
const upstreamReleaseUrl = `https://github.com/openai/codex/releases/download/rust-v${upstreamVersion}`;
const upstreamResponses = (checksum: string) => ({
  "https://registry.npmjs.org/@openai/codex/latest": () =>
    Response.json({ version: upstreamVersion }),
  [`${upstreamReleaseUrl}/codex-package_SHA256SUMS`]: () =>
    new Response(
      `${"0".repeat(64)}  codex-package-x86_64-apple-darwin.tar.gz\n${checksum}  codex-package-${target}.tar.gz\n`,
    ),
  [`${upstreamReleaseUrl}/codex-package-${target}.tar.gz`]: () => new Response(upstreamArchive),
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("CodexInstallation", (it) => {
  it.effect("reuses installed Codex without downloading or taking ownership of it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version: "0.156.0" } });
      expect(yield* h.installation.start).toMatchObject({
        source: "local",
        phase: "succeeded",
        installedVersion: "0.156.0",
        executablePath: h.localBinaryPath,
        canRemove: false,
      });
      yield* h.installation.acquire().pipe(Effect.scoped);
      expect(h.downloads()).toBe(0);
      expect(yield* h.fs.exists(h.installation.managedDirectory)).toBe(false);
      expect((yield* h.fs.readFileString(h.probeLog)).trim().split(/\r?\n/u)).toEqual([
        "--version",
        "app-server --help",
      ]);
      yield* h.installation.remove();
      expect(yield* h.fs.exists(h.localBinaryPath)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each([{ version: "0.155.9" }, { version: "0.156.1", appServerFails: true }])(
    "downloads the pinned release when the local CLI is unsupported or broken: %j",
    (local) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ local });
        expect((yield* h.installation.state).installedVersion).toBeNull();
        yield* h.installation.start;
        const installed = yield* terminalState(h.installation);
        expect(installed.phase).toBe("succeeded");
        const executable = yield* h.installation.resolve();
        expect(executable.source).toBe("managed");
        expect(h.downloads()).toBe(1);
        expect(yield* h.fs.exists(h.localBinaryPath)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers local detection after a transient probe failure and caches npm symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-probe-retry-" });
        const packageDirectory = `${baseDir}/npm/lib/node_modules/@openai/codex`;
        const payload = `${packageDirectory}/bin/codex.js`;
        const unavailable = `${baseDir}/unavailable`;
        yield* fs.makeDirectory(`${packageDirectory}/bin`, { recursive: true });
        yield* fs.makeDirectory(`${baseDir}/local`);
        yield* fs.writeFileString(
          `${packageDirectory}/package.json`,
          JSON.stringify({ name: "@openai/codex", version: "0.156.1" }),
        );
        yield* fs.writeFileString(unavailable, "");
        yield* fs.writeFileString(
          payload,
          localProbe("0.156.1", { unavailable, probeLog: `${baseDir}/local-probes.txt` }),
          { mode: 0o755 },
        );
        yield* fs.symlink(payload, `${baseDir}/local/${localName}`);
        const h = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
        expect((yield* h.installation.state).installedVersion).toBeNull();

        yield* fs.remove(unavailable);
        yield* TestClock.adjust("10 minutes");
        expect((yield* h.installation.resolve()).source).toBe("local");
        const probesBeforeRestart = (yield* fs.readFileString(h.probeLog)).trim().split(/\r?\n/u);

        const restarted = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
        expect((yield* restarted.installation.resolve()).source).toBe("local");
        expect((yield* fs.readFileString(h.probeLog)).trim().split(/\r?\n/u)).toEqual(
          probesBeforeRestart,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("rechecks compatibility when the local binary or manifest policy changes", () =>
    Effect.gen(function* () {
      let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
      const h = yield* makeHarness({
        local: { version: "0.156.0" },
        manifestCurrent: Effect.sync(() => manifest),
      });
      expect((yield* h.installation.resolve()).source).toBe("local");
      manifest = {
        ...manifest,
        compatibility: [
          {
            driver: "codex",
            cheCodeRange: ">=0.0.42",
            ranges: [
              { range: ">=0.156.1", status: "supported" },
              { range: "<0.156.1", status: "broken" },
            ],
          },
        ],
      };
      yield* h.installation.start;
      expect((yield* terminalState(h.installation)).phase).toBe("succeeded");
      expect((yield* h.installation.resolve()).source).toBe("managed");
      expect(h.downloads()).toBe(1);

      const replaced = yield* makeHarness({ local: { version: "0.156.1" } });
      expect((yield* replaced.installation.resolve()).source).toBe("local");
      yield* replaced.fs.remove(replaced.localBinaryPath);
      yield* replaced.fs.writeFileString(replaced.localBinaryPath, localProbe("0.128.9"), {
        mode: 0o755,
      });
      yield* replaced.installation.start;
      expect((yield* terminalState(replaced.installation)).phase).toBe("succeeded");
      expect((yield* replaced.installation.resolve()).source).toBe("managed");
    }).pipe(Effect.scoped),
  );

  it.effect("preserves the invoked name of volta-shim launcher symlinks", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version: "0.156.1" } });
      const launcher = `${h.baseDir}/volta-shim`;
      yield* h.fs.writeFileString(launcher, localProbe("0.156.1", { checkName: true }), {
        mode: 0o755,
      });
      yield* h.fs.remove(h.localBinaryPath);
      yield* h.fs.symlink(launcher, h.localBinaryPath);
      expect(yield* h.installation.start).toMatchObject({ source: "local", phase: "succeeded" });
      expect((yield* h.installation.resolve()).executablePath).toBe(h.localBinaryPath);
      expect(h.downloads()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "installs the verified package, requires updates for unsupported versions, and auto-updates supported older ones",
    () =>
      Effect.gen(function* () {
        const first = yield* makeHarness();
        yield* first.installation.start;
        expect((yield* terminalState(first.installation)).phase).toBe("succeeded");
        const executable = yield* first.installation.resolve();
        expect(executable.executablePath).toBe(
          (yield* Path.Path).join(
            first.baseDir,
            "tools",
            "codex",
            "0.156.1",
            "bin",
            `codex${suffix}`,
          ),
        );
        expect(
          yield* first.fs.readFileString(
            `${executable.managedVersionDirectory}/codex-path/rg${suffix}`,
          ),
        ).toBe("rg");

        const rewriteActive = Effect.fnUntraced(function* (from: string, to: string) {
          const oldDir = `${first.installation.managedDirectory}/${to}`;
          const currentDir = `${first.installation.managedDirectory}/${from}`;
          yield* first.fs.rename(currentDir, oldDir);
          for (const name of ["codex-package.json", ".install-complete.json"]) {
            const file = `${oldDir}/${name}`;
            yield* first.fs.writeFileString(
              file,
              (yield* first.fs.readFileString(file)).replaceAll(from, to),
            );
          }
          yield* first.fs.writeFileString(
            `${first.installation.managedDirectory}/active.json`,
            JSON.stringify({ version: to }),
          );
        });

        yield* rewriteActive("0.156.1", "0.155.1");
        const unsupported = yield* makeHarness({ baseDir: first.baseDir });
        expect((yield* Effect.flip(unsupported.installation.resolve())).detail).toContain(
          "outside the supported range",
        );
        yield* unsupported.installation.start;
        expect((yield* terminalState(unsupported.installation)).phase).toBe("succeeded");
        expect((yield* unsupported.installation.resolve()).version).toBe("0.156.1");

        yield* rewriteActive("0.156.1", "0.156.0");
        const outdated = yield* makeHarness({ baseDir: first.baseDir });
        expect((yield* outdated.installation.state).operationId).not.toBeNull();
        expect((yield* terminalState(outdated.installation)).phase).toBe("succeeded");
        expect((yield* outdated.installation.resolve()).version).toBe("0.156.1");
      }).pipe(Effect.scoped),
  );

  it.effect("rejects corrupted downloads, cancels cleanly, and protects active leases", () =>
    Effect.gen(function* () {
      const bad = yield* makeHarness({
        options: { releaseAsset: { ...asset, sha256: "0".repeat(64) } },
      });
      yield* bad.installation.start;
      expect(yield* terminalState(bad.installation)).toMatchObject({
        phase: "failed",
        message: expect.stringContaining("SHA-256"),
      });
      expect(yield* bad.fs.exists(`${bad.installation.managedDirectory}/active.json`)).toBe(false);

      const downloading = yield* Deferred.make<void>();
      const body = Stream.fromEffect(
        Deferred.succeed(downloading, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const cancelled = yield* makeHarness({ body });
      const started = yield* cancelled.installation.start;
      yield* Deferred.await(downloading);
      expect((yield* cancelled.installation.cancel(started.operationId!)).phase).toBe("cancelled");
      expect(
        (yield* cancelled.fs.readDirectory(cancelled.installation.managedDirectory)).filter(
          (name) => name.startsWith(".install-"),
        ),
      ).toEqual([]);

      const leased = yield* makeHarness();
      yield* leased.installation.start;
      yield* terminalState(leased.installation);
      const leaseScope = yield* Scope.make();
      yield* leased.installation.acquire().pipe(Effect.provideService(Scope.Scope, leaseScope));
      expect((yield* Effect.flip(leased.installation.remove())).detail).toContain(
        "Stop Codex sessions",
      );
      yield* Scope.close(leaseScope, Exit.void);
      yield* leased.installation.remove();
      expect(yield* leased.fs.exists(leased.installation.managedDirectory)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("updates to OpenAI's newest release, keeps leased releases, and never downgrades", () =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const checksum = Hex.encode(
        yield* digest.digest(Digest.sha256, upstreamArchive).pipe(Effect.orDie),
      );
      const h = yield* makeHarness({ responses: upstreamResponses(checksum) });
      yield* h.installation.checkForUpdate;
      expect((yield* h.installation.state).version).toBe("0.156.1");
      yield* h.installation.start;
      expect(yield* terminalState(h.installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: "0.156.1",
        version: upstreamVersion,
      });
      const sessionScope = yield* Scope.make();
      const previous = yield* h.installation.acquire().pipe(Scope.provide(sessionScope));
      yield* h.installation.start;
      expect((yield* terminalState(h.installation)).installedVersion).toBe(upstreamVersion);
      expect(yield* h.fs.exists(previous.managedVersionDirectory!)).toBe(true);
      yield* Scope.close(sessionScope, Exit.void);

      const restarted = yield* makeHarness({ baseDir: h.baseDir });
      expect(yield* h.fs.exists(previous.managedVersionDirectory!)).toBe(false);
      yield* restarted.installation.start;
      expect((yield* terminalState(restarted.installation)).installedVersion).toBe(upstreamVersion);
      expect(restarted.downloads()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects bad upstream checksums and rolls back manifest-withdrawn releases", () =>
    Effect.gen(function* () {
      const bad = yield* makeHarness({ responses: upstreamResponses("f".repeat(64)) });
      yield* bad.installation.start;
      yield* terminalState(bad.installation);
      yield* bad.installation.checkForUpdate;
      yield* bad.installation.start;
      expect(yield* terminalState(bad.installation)).toMatchObject({
        phase: "failed",
        installedVersion: "0.156.1",
      });

      const digest = yield* Digest.Digest;
      const checksum = Hex.encode(
        yield* digest.digest(Digest.sha256, upstreamArchive).pipe(Effect.orDie),
      );
      let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
      const withdraw = () => {
        manifest = {
          ...manifest,
          compatibility: [
            {
              driver: "codex",
              cheCodeRange: ">=0.0.42",
              ranges: [
                { range: ">=0.160.0", status: "unsupported" },
                { range: ">=0.156.0 <0.160.0", status: "supported" },
              ],
            },
          ],
        };
      };
      const h = yield* makeHarness({
        responses: upstreamResponses(checksum),
        manifestCurrent: Effect.sync(() => manifest),
      });
      yield* h.installation.checkForUpdate;
      yield* h.installation.start;
      yield* terminalState(h.installation);
      yield* h.installation.start;
      expect((yield* terminalState(h.installation)).installedVersion).toBe(upstreamVersion);

      withdraw();
      yield* h.installation.checkForUpdate;
      yield* h.installation.start;
      expect(yield* terminalState(h.installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: "0.156.1",
        version: "0.156.1",
      });
    }).pipe(Effect.scoped),
  );
});

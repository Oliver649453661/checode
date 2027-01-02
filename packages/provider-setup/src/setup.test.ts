// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
import { discoverAgent } from "./Discovery.ts";
import {
  binDir,
  findInstalledBinary,
  installRecipe,
  readInstallRecords,
  removeRecipeInstallation,
  shimsDir,
  sweepStaleProviderStaging,
  versionDir,
} from "./Install.ts";
import { buildProfileEnv, probeVersion, profileDirs } from "./Login.ts";
import {
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  FX_RECIPE,
  GROK_RECIPE,
  KIRO_RECIPE,
  MUSE_RECIPE,
  OPENCODE_RECIPE,
  PI_RECIPE,
  launchCommand,
  recipeForDriver,
  resolveRegistryMirrorOverride,
  supportsManagedRecipe,
} from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { createNodeRuntime } from "./Runtime.ts";
import { LifecycleError, type LifecycleRuntime, type SetupFs } from "./Types.ts";
import { compareVersions, parseVersionOutput } from "./Versions.ts";

const TEST_ROOT = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-provider-setup-"));
NodeTest.after(() => NodeFS.rmSync(TEST_ROOT, { recursive: true, force: true }));

function buildTarGz(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content?: string | Uint8Array;
    readonly typeFlag?: string;
    readonly declaredSizeOverride?: number;
  }>,
): Uint8Array {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const payload =
      e.content === undefined
        ? Buffer.alloc(0)
        : typeof e.content === "string"
          ? Buffer.from(e.content, "utf8")
          : Buffer.from(e.content);
    const h = Buffer.alloc(512, 0);
    h.write(e.name, 0, Math.min(100, Buffer.byteLength(e.name)), "utf8");
    h.write("0000755\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write(
      `${(e.declaredSizeOverride ?? payload.length).toString(8).padStart(11, "0")}\0`,
      124,
      12,
      "ascii",
    );
    h.write(`${Math.floor(1_700_000_000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    h.fill(0x20, 148, 156);
    h.write(e.typeFlag ?? "0", 156, 1, "ascii");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i += 1) chksum += h[i]!;
    h.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(h);
    if (payload.length > 0) {
      blocks.push(payload);
      if (payload.length % 512 !== 0) blocks.push(Buffer.alloc(512 - (payload.length % 512), 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return NodeZlib.gzipSync(Buffer.concat(blocks));
}

function fakeFs(files: Readonly<Record<string, string>>): SetupFs {
  const map = new Map<string, string>();
  const dirs = new Set<string>();
  for (const [k, v] of Object.entries(files)) {
    const n = k.replace(/\//g, "\\");
    map.set(n, v);
    for (let cur = NodePath.win32.dirname(n); cur && !dirs.has(cur);) {
      dirs.add(cur);
      const next = NodePath.win32.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return {
    isFile: (p) => map.has(p.replace(/\//g, "\\")),
    readDir: (dir) => {
      const prefix = dir.replace(/\//g, "\\").replace(/\\$/, "");
      return [
        ...new Set(
          [...map.keys(), ...dirs]
            .filter((i) => i.startsWith(`${prefix}\\`))
            .map((i) => i.slice(prefix.length + 1).split("\\")[0]!),
        ),
      ];
    },
    readTextFile: (p) => map.get(p.replace(/\//g, "\\")),
    mkdir: () => {},
    writeFile: () => {},
    appendFile: () => {},
    writeStream: () => ({ write: async () => {}, end: async () => {} }),
    fileSize: () => undefined,
    remove: () => {},
  };
}
const mockRt = (over: Partial<LifecycleRuntime>): LifecycleRuntime => ({
  fs: fakeFs({}),
  fetch: async () => {
    throw new Error("unexpected fetch");
  },
  spawn: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
  hashFile: async () => "",
  extractTarGz: async () => {
    throw new Error("unexpected extraction");
  },
  ...over,
});
const npmRt = (
  realRt: LifecycleRuntime,
  cli: string,
  version: string,
  tgz: Uint8Array,
  digestHex = "a".repeat(128),
  extra?: Partial<LifecycleRuntime>,
): LifecycleRuntime => {
  const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;
  return {
    ...realRt,
    fetch: (async (input: string | URL | Request) =>
      String(input).endsWith(".tgz")
        ? new Response(Buffer.from(tgz), {
            status: 200,
            headers: { "content-length": String(tgz.byteLength) },
          })
        : new Response(
            JSON.stringify({
              "dist-tags": { latest: version },
              versions: {
                [version]: {
                  dist: {
                    tarball: `https://registry.npmjs.org/${cli}/-/pkg-${version}.tgz`,
                    integrity: sri,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
    hashFile: async () => digestHex,
    ...extra,
  };
};

NodeTest.describe("versions, recipes, paths & discovery", () => {
  NodeTest.it(
    "compares versions and selects Kiro, Claude, Codex, OpenCode, Pi, and Fx assets safely",
    async () => {
      NodeAssert.ok(
        compareVersions("2.1.0", "2.0.9") > 0 && compareVersions("1.0.0", "1.0.0-rc1") > 0,
      );
      NodeAssert.equal(parseVersionOutput("claude-code 2.1.333 (Claude Code)\n"), "2.1.333");

      const kiroManifest = {
        version: "1.9.2",
        packages: [
          {
            targetTriple: "x86_64-pc-windows-msvc",
            fileType: "msi",
            variant: "full",
            channel: "stable",
            download: "1.9.2/kiro-cli-x86_64-pc-windows-msvc.msi",
            sha256: "a".repeat(64),
            size: 1,
          },
          {
            targetTriple: "x86_64-unknown-linux-gnu",
            fileType: "tar.gz",
            variant: "full",
            channel: "stable",
            download: "1.9.2/kirocli-x86_64-linux.tar.gz",
            sha256: "b".repeat(64),
            size: 1,
          },
        ],
      };
      NodeAssert.equal(supportsManagedRecipe(KIRO_RECIPE, "win32", "arm64"), false);
      NodeAssert.equal(KIRO_RECIPE.archiveFor?.("win32"), "msi");
      NodeAssert.equal(
        KIRO_RECIPE.selectAsset("linux", "x64", kiroManifest)?.url,
        "1.9.2/kirocli-x86_64-linux.tar.gz",
      );
      NodeAssert.equal(
        KIRO_RECIPE.releaseUrl("https://mirror.example/kiro/"),
        "https://mirror.example/kiro/manifest.json",
      );

      const sri = `sha512-${Buffer.alloc(64, 0x42).toString("base64")}`;
      const urls: string[] = [];
      const rt = mockRt({
        fetch: (async (input: string | URL | Request) => {
          urls.push(String(input));
          return new Response(
            JSON.stringify({
              "dist-tags": { latest: "2.1.333" },
              versions: {
                "2.1.333-win32-x64": {
                  dist: {
                    tarball: "https://registry.npmjs.org/@openai/codex/-/c.tgz",
                    integrity: sri,
                  },
                },
                "2.1.333": {
                  dist: {
                    tarball:
                      "https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/p.tgz",
                    integrity: sri,
                  },
                },
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      const claudeAsset = await resolveLatest(CLAUDE_RECIPE, rt, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "win32",
        arch: "x64",
      });
      await resolveLatest(OPENCODE_RECIPE, rt, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "linux",
        arch: "x64",
      });
      const codexAsset = await resolveLatest(CODEX_RECIPE, rt, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "win32",
        arch: "x64",
      });
      NodeAssert.equal(
        claudeAsset.url,
        "https://mirror.example/npm/@anthropic-ai/claude-code-win32-x64/-/p.tgz",
      );
      NodeAssert.equal(codexAsset.url, "https://mirror.example/npm/@openai/codex/-/c.tgz");
      NodeAssert.equal(
        CODEX_RECIPE.selectAsset("win32", "arm64", {
          "dist-tags": { latest: "2.1.333" },
          versions: { "2.1.333": { dist: { tarball: "w", integrity: sri } } },
        }),
        undefined,
      );
      NodeAssert.equal(urls[1], "https://mirror.example/npm/@opencode%2Fcli-linux-x64");

      const piSha = "b".repeat(64);
      const piManifest = {
        tag_name: "v1.7.0",
        assets: [
          {
            name: "pi-windows-x64.zip",
            size: 1,
            digest: `sha256:${piSha}`,
            browser_download_url:
              "https://github.com/earendil-works/pi/releases/download/v1.7.0/pi-windows-x64.zip",
          },
        ],
      };
      NodeAssert.equal(recipeForDriver("pi"), PI_RECIPE);
      NodeAssert.equal(PI_RECIPE.selectAsset("win32", "x64", piManifest)?.digest.value, piSha);
      NodeAssert.equal(
        PI_RECIPE.selectAsset("win32", "x64", {
          ...piManifest,
          assets: [{ ...piManifest.assets[0]!, digest: null }],
        }),
        undefined,
      );
      NodeAssert.equal(
        resolveRegistryMirrorOverride("pi", { NPM_CONFIG_REGISTRY: "https://npm.example/" }),
        undefined,
      );
      NodeAssert.equal(
        resolveRegistryMirrorOverride("pi", {
          CHECODE_PI_RELEASE_BASE: "https://mirror.example/pi",
        }),
        "https://mirror.example/pi/",
      );

      NodeAssert.equal(supportsManagedRecipe(FX_RECIPE, "win32", "x64"), false);
      const fxAsset = await resolveLatest(
        FX_RECIPE,
        mockRt({
          fetch: (async (u: string) =>
            new Response(u.endsWith("latest.txt") ? "v0.0.18\n" : `${"a".repeat(64)}  fx\n`, {
              status: 200,
            })) as typeof fetch,
        }),
        { platform: "linux", arch: "x64" },
      );
      NodeAssert.equal(fxAsset.version, "0.0.18");
    },
  );

  NodeTest.it(
    "guards path traversal, derives isolated profile dirs, finds binaries, and scans PATH without spawning",
    async () => {
      NodeAssert.throws(() => binDir({ providersRoot: "D:\\p" }, "../evil"), LifecycleError);
      NodeAssert.throws(
        () => versionDir({ providersRoot: "D:\\p" }, "codex", "1.0/../../x"),
        LifecycleError,
      );
      NodeAssert.equal(
        findInstalledBinary(
          "D:\\r",
          "kirocli/bin/kiro-cli.exe",
          mockRt({ fs: fakeFs({ "D:\\r\\a\\b\\kiro-cli.exe": "MZ" }) }),
        ),
        "D:\\r\\a\\b\\kiro-cli.exe",
      );
      NodeAssert.deepEqual(launchCommand(CLAUDE_RECIPE, "D:\\cli.js", "node.exe"), {
        command: "node.exe",
        args: ["D:\\cli.js"],
      });
      NodeAssert.deepEqual(launchCommand(CLAUDE_RECIPE, "D:\\claude.exe", "node.exe"), {
        command: "D:\\claude.exe",
        args: [],
      });

      const a = profileDirs("D:\\p", "kiro", "i1");
      const b = profileDirs("D:\\p", "kiro", "i2");
      NodeAssert.notEqual(a.home, b.home);
      NodeAssert.equal(buildProfileEnv(KIRO_RECIPE, a, { TEMP: "C:\\Temp" })["TMP"], a.tmp);
      NodeAssert.equal(
        await probeVersion(
          KIRO_RECIPE,
          { command: "k", args: [] },
          mockRt({
            spawn: async () => ({
              exitCode: 0,
              timedOut: false,
              stdout: "kiro-cli 1.9.2\n",
              stderr: "",
            }),
          }),
        ),
        "1.9.2",
      );

      const winRt = mockRt({
        fs: fakeFs({
          "C:\\npm\\codex": "#!/bin/sh\n",
          "C:\\npm\\codex.cmd": "@echo off\r\n",
          "C:\\only\\claude": "#!/bin/sh\n",
          "C:\\hb\\claude.exe": "MZ",
        }),
        spawn: async () => {
          throw new Error("must not spawn");
        },
      });
      NodeAssert.equal(
        (
          await discoverAgent({
            name: "codex",
            kind: "codex",
            homeBin: () => undefined,
            env: { Path: '"C:\\npm"', PATHEXT: ".EXE;.CMD" },
            runtime: winRt,
            platform: "win32",
          })
        )?.executablePath,
        "C:\\npm\\codex.cmd",
      );
      NodeAssert.equal(
        (
          await discoverAgent({
            name: "claude",
            kind: "claude",
            homeBin: () => "C:\\hb\\claude.exe",
            env: { Path: "C:\\only", PATHEXT: ".EXE;.CMD" },
            runtime: winRt,
            platform: "win32",
          })
        )?.source,
        "home-bin",
      );
      NodeAssert.equal(
        (
          await discoverAgent({
            name: "opencode",
            kind: "opencode",
            homeBin: () => undefined,
            env: { PATH: "/usr/local/bin" },
            runtime: mockRt({ fs: fakeFs({ "/usr/local/bin/opencode": "#!/bin/sh\n" }) }),
            platform: "linux",
          })
        )?.source,
        "path",
      );
    },
  );
});

NodeTest.describe("transactional install, WAL recovery, locks & archive guards", () => {
  NodeTest.it(
    "rejects insecure mirrors, missing parent writes, cancelled/truncated tar.gz, traversal, symlinks, and bombs",
    async () => {
      const realRt = createNodeRuntime();
      const writer = realRt.fs.writeStream(NodePath.join(TEST_ROOT, "absent", "dl"));
      await NodeAssert.rejects(writer.write(Buffer.alloc(4 * 1024 * 1024)), /ENOENT/);
      await NodeAssert.rejects(writer.end(), /ENOENT/);

      await NodeAssert.rejects(
        () =>
          resolveLatest(OPENCODE_RECIPE, mockRt({}), {
            baseUrlOverride: "http://evil.example.com/npm/",
            platform: "linux",
            arch: "x64",
          }),
        /non-HTTPS/i,
      );

      const root = NodePath.join(TEST_ROOT, "tar-guard");
      NodeFS.mkdirSync(root, { recursive: true });
      const archive = NodePath.join(TEST_ROOT, "g.tgz");
      const normal = buildTarGz([{ name: "readme.txt", content: "ok" }]);
      NodeFS.writeFileSync(archive, normal);
      await NodeAssert.rejects(
        realRt.extractTarGz(archive, root, 1024, AbortSignal.abort()),
        /cancelled/i,
      );
      NodeFS.writeFileSync(archive, normal.subarray(0, Math.floor(normal.length / 2)));
      await NodeAssert.rejects(realRt.extractTarGz(archive, root, 1024));

      const dirs = { providersRoot: NodePath.join(TEST_ROOT, "evil-guard") };
      let spawns = 0;
      for (const [entries, pattern] of [
        [[{ name: "../../outside/pwned.sh", content: "echo pwn" }], /path traversal/i],
        [
          [{ name: "package/bin/opencode", typeFlag: "2" }],
          /unsafe tar entry type|linkpath required/i,
        ],
        [
          [
            {
              name: "package/bin/opencode",
              content: "tiny",
              declaredSizeOverride: OPENCODE_RECIPE.maxDownloadBytes * 9,
            },
          ],
          /Truncated tar archive|exceeds cap/i,
        ],
      ] as const) {
        await NodeAssert.rejects(
          () =>
            installRecipe(
              OPENCODE_RECIPE,
              npmRt(realRt, "opencode", "1.0.0-evil", buildTarGz(entries), "b".repeat(128), {
                spawn: async () => (
                  spawns++,
                  { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
                ),
              }),
              dirs,
              { platform: "linux", arch: "x64" },
            ),
          pattern,
        );
      }
      NodeAssert.equal(spawns, 0);
      NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"], undefined);
    },
  );

  NodeTest.it(
    "serializes concurrent install/remove, protects active binaries, rolls back shim failures, and recovers WAL",
    async () => {
      const providersRoot = NodePath.join(TEST_ROOT, "tx-providers");
      const dirs = { providersRoot };
      const realRt = createNodeRuntime();
      const tmp = NodePath.join(providersRoot, "tmp");
      NodeFS.mkdirSync(tmp, { recursive: true });
      for (const f of [
        "opencode-1.5.0-99999998-deadbeef.tar.gz",
        `opencode-1.5.0-${process.pid}-12345678.tar.gz`,
        "claude-1.0.0-99999998-abcdef01.tar.gz",
      ])
        NodeFS.writeFileSync(NodePath.join(tmp, f), "part");
      NodeAssert.equal(
        await sweepStaleProviderStaging(realRt, dirs, "opencode", { isPidAlive: () => false }),
        1,
      );
      NodeAssert.equal(NodeFS.readdirSync(tmp).length, 2);

      const ocTar = buildTarGz([
        { name: "package/bin/opencode", content: "#!/bin/sh\necho 1.5.0\n" },
      ]);
      const clTar = buildTarGz([{ name: "package/claude", content: "#!/bin/sh\necho 1.5.0\n" }]);
      await Promise.all([
        installRecipe(OPENCODE_RECIPE, npmRt(realRt, "opencode", "1.5.0", ocTar), dirs, {
          platform: "linux",
          arch: "x64",
        }),
        installRecipe(CLAUDE_RECIPE, npmRt(realRt, "claude", "1.5.0", clTar), dirs, {
          platform: "linux",
          arch: "x64",
        }),
      ]);
      NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"]?.version, "1.5.0");
      NodeAssert.equal(readInstallRecords(realRt, dirs)["claude"]?.version, "1.5.0");

      const activeBin = NodePath.join(
        versionDir(dirs, "opencode", "1.5.0"),
        "package",
        "bin",
        "opencode",
      );
      await NodeAssert.rejects(
        () =>
          removeRecipeInstallation(realRt, dirs, OPENCODE_RECIPE, {
            protectedBinaryPaths: [activeBin],
          }),
        /active session is using/i,
      );

      const events: string[] = [];
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const slowRt = npmRt(realRt, "opencode", "2.0.0", ocTar, "a".repeat(128), {
        extractTarGz: async (...args) => {
          events.push("start");
          started.resolve();
          await gate.promise;
          await realRt.extractTarGz(...args);
          events.push("done");
        },
      });
      const instP = installRecipe(OPENCODE_RECIPE, slowRt, dirs, {
        platform: "linux",
        arch: "x64",
      });
      await started.promise;
      const remP = removeRecipeInstallation(realRt, dirs, OPENCODE_RECIPE).then(() =>
        events.push("removed"),
      );
      gate.resolve();
      await Promise.all([instP, remP]);
      NodeAssert.deepEqual(events, ["start", "done", "removed"]);
      NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"], undefined);

      const walRoot = NodePath.join(TEST_ROOT, "wal");
      const walDirs = { providersRoot: walRoot };
      const shimFailRt = npmRt(realRt, "opencode", "1.2.0", ocTar, "c".repeat(128), {
        fs: {
          ...realRt.fs,
          writeFile: (p, d) => {
            if (p.startsWith(shimsDir(walDirs))) throw new Error("disk full");
            realRt.fs.writeFile(p, d);
          },
        },
      });
      await NodeAssert.rejects(
        () =>
          installRecipe(OPENCODE_RECIPE, shimFailRt, walDirs, { platform: "linux", arch: "x64" }),
        /disk full/,
      );
      NodeAssert.equal(readInstallRecords(realRt, walDirs)["opencode"], undefined);
      NodeAssert.equal(NodeFS.existsSync(versionDir(walDirs, "opencode", "1.2.0")), false);

      const v1Target = versionDir(walDirs, "opencode", "1.0.0");
      const v1Rollback = `${v1Target}.rollback-99999998-abcd`;
      NodeFS.mkdirSync(NodePath.join(v1Rollback, "package", "bin"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(v1Rollback, "package", "bin", "opencode"), "#!/bin/sh\n");
      const locks = NodePath.join(walRoot, "locks");
      NodeFS.mkdirSync(locks, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(locks, "opencode.txn.json"),
        JSON.stringify({
          schemaVersion: 1,
          cliId: "opencode",
          commandName: "opencode",
          binaryCandidates: ["package/bin/opencode"],
          targetVersion: "1.0.0",
          targetSha256: "f".repeat(64),
          installedAt: "2026-02-01T00:00:00.000Z",
          targetDir: v1Target,
          stagingDir: NodePath.join(binDir(walDirs, "opencode"), ".staging-1.0.0-99999998-abcd"),
          rollbackDir: v1Rollback,
          previousRecord: {
            version: "1.0.0",
            sha256: "e".repeat(64),
            installedAt: "2026-01-01T00:00:00.000Z",
          },
          stage: "target-swapped",
          pid: 99999998,
          updatedAtMs: 1_700_000_000_000,
        }),
      );
      await sweepStaleProviderStaging(realRt, walDirs, "opencode", { isPidAlive: () => false });
      NodeAssert.equal(
        NodeFS.existsSync(NodePath.join(v1Target, "package", "bin", "opencode")),
        true,
      );
      NodeAssert.equal(NodeFS.existsSync(v1Rollback), false);
      NodeAssert.equal(readInstallRecords(realRt, walDirs)["opencode"]?.version, "1.0.0");
    },
  );

  NodeTest.it("installs GROK brotli binary and MUSE SHA-256 plain binary cleanly", async () => {
    const realRt = createNodeRuntime();
    const { rename: _r, ...noRenameFs } = realRt.fs;

    const grokRoot = NodePath.join(TEST_ROOT, "grok");
    const rawGrok = Buffer.from("MZ-grok-1.0.100", "utf8");
    const tgz = buildTarGz([
      { name: "package/package.json", content: "{}" },
      { name: "package/bin/grok.exe.br", content: NodeZlib.brotliCompressSync(rawGrok) },
    ]);
    const grokSri = `sha512-${NodeCrypto.createHash("sha512").update(tgz).digest("base64")}`;
    await installRecipe(
      GROK_RECIPE,
      {
        ...realRt,
        fs: noRenameFs,
        fetch: (async (u: string) =>
          u.endsWith(".tgz")
            ? new Response(Buffer.from(tgz), { status: 200 })
            : new Response(
                JSON.stringify(
                  u.endsWith("/latest")
                    ? {
                        name: "@xai-official/grok",
                        version: "1.0.100",
                        optionalDependencies: { "@xai-official/grok-win32-x64": "1.0.100" },
                      }
                    : {
                        version: "1.0.100",
                        dist: {
                          tarball:
                            "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-1.0.100.tgz",
                          integrity: grokSri,
                          unpackedSize: tgz.length,
                        },
                      },
                ),
                { status: 200 },
              )) as typeof fetch,
      },
      { providersRoot: grokRoot },
      { platform: "win32", arch: "x64" },
    );
    NodeAssert.deepEqual(
      NodeFS.readFileSync(
        NodePath.join(
          versionDir({ providersRoot: grokRoot }, "grok", "1.0.100"),
          "package",
          "bin",
          "grok.exe",
        ),
      ),
      rawGrok,
    );

    const museRoot = NodePath.join(TEST_ROOT, "muse");
    const rawMuse = Buffer.from([0x4d, 0x5a, 0xff, 0xfe]);
    const sha256 = NodeCrypto.createHash("sha256").update(rawMuse).digest("hex");
    await installRecipe(
      MUSE_RECIPE,
      {
        ...realRt,
        fs: noRenameFs,
        fetch: (async (u: string) =>
          u.endsWith(".exe")
            ? new Response(rawMuse, { status: 200 })
            : new Response(
                JSON.stringify(
                  u.includes("channels")
                    ? { version: "1.4.25", manifest_url: "https://cdn.meta.ai/m.json" }
                    : {
                        version: "1.4.25",
                        checksum_algorithm: "sha256",
                        artifacts: {
                          x86_windows: {
                            url: "https://cdn.meta.ai/m.exe",
                            checksum: sha256,
                            size: rawMuse.length,
                          },
                        },
                      },
                ),
                { status: 200 },
              )) as typeof fetch,
      },
      { providersRoot: museRoot },
      { platform: "win32", arch: "x64" },
    );
    NodeAssert.deepEqual(
      NodeFS.readFileSync(
        NodePath.join(versionDir({ providersRoot: museRoot }, "muse", "1.4.25"), "muse.exe"),
      ),
      rawMuse,
    );
  });
});

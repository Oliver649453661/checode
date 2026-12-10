// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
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
NodeTest.after(() => {
  NodeFS.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function buildTarGz(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content?: string | Uint8Array;
    readonly typeFlag?: string;
    readonly declaredSizeOverride?: number;
  }>,
): Uint8Array {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const payload =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : Buffer.from(entry.content);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), "utf8");
    header.write("0000755\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    const sizeToEncode = entry.declaredSizeOverride ?? payload.length;
    header.write(`${sizeToEncode.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(1_700_000_000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.typeFlag ?? "0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i += 1) chksum += header[i]!;
    header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (payload.length > 0) {
      blocks.push(payload);
      const rem = payload.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return NodeZlib.gzipSync(Buffer.concat(blocks));
}

function fakeFs(files: Readonly<Record<string, string>>): SetupFs {
  const normalized = new Map<string, string>();
  const dirs = new Set<string>();
  for (const [rawKey, value] of Object.entries(files)) {
    const key = rawKey.replace(/\//g, "\\");
    normalized.set(key, value);
    let cur = NodePath.win32.dirname(key);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const next = NodePath.win32.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return {
    isFile: (p) => normalized.has(p.replace(/\//g, "\\")),
    readDir: (dir) => {
      const prefix = dir.replace(/\//g, "\\").replace(/\\$/, "");
      const children = new Set<string>();
      for (const item of [...normalized.keys(), ...dirs]) {
        if (!item.startsWith(`${prefix}\\`)) continue;
        const rest = item.slice(prefix.length + 1);
        const first = rest.split("\\")[0];
        if (first) children.add(first);
      }
      return [...children];
    },
    readTextFile: (p) => normalized.get(p.replace(/\//g, "\\")),
    mkdir: () => {},
    writeFile: () => {},
    appendFile: () => {},
    writeStream: () => ({ write: async () => {}, end: async () => {} }),
    fileSize: () => undefined,
    remove: () => {},
  };
}

function mockRuntime(overrides: Partial<LifecycleRuntime>): LifecycleRuntime {
  return {
    fs: fakeFs({}),
    fetch: async () => {
      throw new Error("unexpected fetch");
    },
    spawn: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
    hashFile: async () => "",
    extractTarGz: async () => {
      throw new Error("unexpected extraction");
    },
    ...overrides,
  };
}

NodeTest.describe("compareVersions & parseVersionOutput", () => {
  NodeTest.it("sorts semver and extracts version tokens", () => {
    NodeAssert.ok(compareVersions("2.1.0", "2.0.9") > 0);
    NodeAssert.ok(compareVersions("1.0.0", "1.0.0-rc1") > 0);
    NodeAssert.equal(compareVersions("1.2.3", "1.2.3"), 0);
    NodeAssert.equal(parseVersionOutput("claude-code 2.1.333 (Claude Code)\n"), "2.1.333");
  });
});

NodeTest.describe("kiro & opencode & claude asset selection", () => {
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
        size: 123456,
      },
      {
        targetTriple: "x86_64-unknown-linux-gnu",
        fileType: "tar.gz",
        variant: "full",
        channel: "stable",
        download: "1.9.2/kirocli-x86_64-linux.tar.gz",
        sha256: "b".repeat(64),
        size: 234567,
      },
    ],
  };

  NodeTest.it("picks Windows MSI and Linux tarball with dynamic archiveFor/binaryPathFor", () => {
    const win = KIRO_RECIPE.selectAsset("win32", "x64", kiroManifest);
    NodeAssert.equal(
      KIRO_RECIPE.releaseUrl(KIRO_RECIPE.releaseBase!),
      "https://prod.download.cli.kiro.dev/stable/latest/manifest.json",
    );
    NodeAssert.equal(
      KIRO_RECIPE.releaseUrl("https://mirror.example/kiro/"),
      "https://mirror.example/kiro/manifest.json",
    );
    NodeAssert.equal(supportsManagedRecipe(KIRO_RECIPE, "win32", "arm64"), false);
    NodeAssert.equal(win?.url, "1.9.2/kiro-cli-x86_64-pc-windows-msvc.msi");
    NodeAssert.equal(KIRO_RECIPE.archiveFor?.("win32"), "msi");
    NodeAssert.equal(KIRO_RECIPE.binaryPathFor?.("win32"), "kirocli/bin/kiro-cli.exe");

    const linux = KIRO_RECIPE.selectAsset("linux", "x64", kiroManifest);
    NodeAssert.equal(linux?.url, "1.9.2/kirocli-x86_64-linux.tar.gz");
    NodeAssert.equal(KIRO_RECIPE.archiveFor?.("linux"), "tar-gz");
    NodeAssert.equal(KIRO_RECIPE.binaryPathFor?.("linux"), "kirocli/bin/kiro-cli");
  });

  NodeTest.it(
    "resolves platform-scoped Claude, Codex, and OpenCode npm manifests with mirror override",
    async () => {
      const rawDigest = Buffer.alloc(64, 0x42);
      const sri = `sha512-${rawDigest.toString("base64")}`;
      const urls: string[] = [];
      const runtime = mockRuntime({
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          urls.push(url);
          return new Response(
            JSON.stringify({
              "dist-tags": { latest: "2.1.333" },
              versions: {
                "2.1.333-win32-x64": {
                  dist: {
                    tarball:
                      "https://registry.npmjs.org/@openai/codex/-/codex-2.1.333-win32-x64.tgz",
                    integrity: sri,
                  },
                },
                "2.1.333": {
                  dist: {
                    tarball:
                      "https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/pkg-2.1.333.tgz",
                    integrity: sri,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      });

      const claudeAsset = await resolveLatest(CLAUDE_RECIPE, runtime, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "win32",
        arch: "x64",
      });
      NodeAssert.equal(claudeAsset.version, "2.1.333");
      NodeAssert.equal(claudeAsset.digest.value, rawDigest.toString("hex"));
      NodeAssert.equal(urls[0], "https://mirror.example/npm/@anthropic-ai%2Fclaude-code-win32-x64");
      NodeAssert.equal(
        claudeAsset.url,
        "https://mirror.example/npm/@anthropic-ai/claude-code-win32-x64/-/pkg-2.1.333.tgz",
      );

      await resolveLatest(OPENCODE_RECIPE, runtime, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "linux",
        arch: "x64",
      });
      NodeAssert.equal(urls[1], "https://mirror.example/npm/@opencode%2Fcli-linux-x64");

      const codexAsset = await resolveLatest(CODEX_RECIPE, runtime, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "win32",
        arch: "x64",
      });
      NodeAssert.equal(urls[2], "https://mirror.example/npm/@openai%2Fcodex");
      NodeAssert.equal(
        codexAsset.url,
        "https://mirror.example/npm/@openai/codex/-/codex-2.1.333-win32-x64.tgz",
      );
      NodeAssert.equal(
        CODEX_RECIPE.selectAsset("win32", "arm64", {
          "dist-tags": { latest: "2.1.333" },
          versions: { "2.1.333": { dist: { tarball: "wrapper", integrity: sri } } },
        }),
        undefined,
      );
    },
  );

  NodeTest.it(
    "selects a verified Pi archive for the environment independently of npm mirrors",
    () => {
      const digest = "b".repeat(64);
      const archives = [
        "pi-windows-x64.zip",
        "pi-windows-arm64.zip",
        "pi-linux-x64.tar.gz",
        "pi-darwin-arm64.tar.gz",
      ];
      const assets = archives.map((name) => ({
        name,
        size: 1024,
        digest: `sha256:${digest}`,
        browser_download_url: `https://github.com/earendil-works/pi/releases/download/v1.7.0/${name}`,
      }));
      const manifest = { tag_name: "v1.7.0", assets };
      NodeAssert.equal(recipeForDriver("pi"), PI_RECIPE);
      NodeAssert.equal(
        PI_RECIPE.releaseUrl(PI_RECIPE.releaseBase!),
        "https://api.github.com/repos/earendil-works/pi/releases/latest",
      );
      for (const [platform, arch, name] of [
        ["win32", "x64", archives[0]],
        ["win32", "arm64", archives[1]],
        ["linux", "x64", archives[2]],
        ["darwin", "arm64", archives[3]],
      ] as const) {
        const asset = PI_RECIPE.selectAsset(platform, arch, manifest);
        NodeAssert.equal(asset?.version, "1.7.0");
        NodeAssert.equal(asset?.digest.value, digest);
        NodeAssert.equal(asset?.url.split("/").at(-1), name);
      }
      NodeAssert.equal(PI_RECIPE.selectAsset("win32", "ia32", manifest), undefined);
      NodeAssert.equal(
        PI_RECIPE.selectAsset("win32", "x64", {
          ...manifest,
          assets: [{ ...assets[0], digest: null }],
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
    },
  );
});

NodeTest.describe("cross-platform paths, install safety & launchCommand", () => {
  NodeTest.it("uses Windows separators for D:\\ roots and POSIX separators for /home roots", () => {
    NodeAssert.equal(
      binDir({ providersRoot: "D:\\Checode\\providers" }, "claude"),
      "D:\\Checode\\providers\\bin\\claude",
    );
    NodeAssert.equal(
      binDir({ providersRoot: "/home/dev/.che/providers" }, "claude"),
      "/home/dev/.che/providers/bin/claude",
    );
    NodeAssert.throws(
      () => binDir({ providersRoot: "D:\\Checode\\providers" }, "../evil"),
      LifecycleError,
    );
    NodeAssert.throws(
      () => versionDir({ providersRoot: "D:\\Checode\\providers" }, "codex", "1.0.0/../../x"),
      LifecycleError,
    );
  });

  NodeTest.it("finds nested binaries within depth 6 and wraps only JS scripts under node", () => {
    const root = "D:\\Checode\\providers\\bin\\kiro\\versions\\1.0.0";
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i++) files[`${root}\\dir${i}\\readme.txt`] = "x";
    files[`${root}\\dir7\\sub\\kiro-cli.exe`] = "MZ";
    const rt = mockRuntime({ fs: fakeFs(files) });
    NodeAssert.equal(
      findInstalledBinary(root, "kirocli/bin/kiro-cli.exe", rt),
      `${root}\\dir7\\sub\\kiro-cli.exe`,
    );

    NodeAssert.deepEqual(
      launchCommand(
        CLAUDE_RECIPE,
        "D:\\Checode\\providers\\bin\\claude\\versions\\2.0.14\\package\\cli.js",
        "node.exe",
      ),
      {
        command: "node.exe",
        args: ["D:\\Checode\\providers\\bin\\claude\\versions\\2.0.14\\package\\cli.js"],
      },
    );
    NodeAssert.deepEqual(
      launchCommand(
        CLAUDE_RECIPE,
        "D:\\Checode\\providers\\bin\\claude\\versions\\2.1.333\\package\\claude.exe",
        "node.exe",
      ),
      {
        command: "D:\\Checode\\providers\\bin\\claude\\versions\\2.1.333\\package\\claude.exe",
        args: [],
      },
    );
  });

  NodeTest.it(
    "derives isolated profile dirs, redirects TMP/TEMP, and hashes real files",
    async () => {
      const a = profileDirs("D:\\Checode\\providers", "kiro", "instance-1");
      const b = profileDirs("D:\\Checode\\providers", "kiro", "instance-2");
      NodeAssert.notEqual(a.home, b.home);
      NodeAssert.ok(a.home.startsWith("D:\\Checode\\providers\\profiles\\kiro\\"));
      const env = buildProfileEnv(KIRO_RECIPE, a, { TEMP: "C:\\Temp" });
      NodeAssert.equal(env["TEMP"], a.tmp);
      NodeAssert.equal(env["TMP"], a.tmp);

      const sampleFile = NodePath.join(TEST_ROOT, "sample.bin");
      NodeFS.writeFileSync(sampleFile, "checode-test");
      const realRt = createNodeRuntime();
      const digest = await realRt.hashFile(sampleFile, "sha256");
      NodeAssert.equal(digest.length, 64);

      const ver = await probeVersion(
        KIRO_RECIPE,
        { command: "kiro-cli", args: [] },
        mockRuntime({
          spawn: async () => ({
            exitCode: 0,
            timedOut: false,
            stdout: "kiro-cli 1.9.2\n",
            stderr: "",
          }),
        }),
      );
      NodeAssert.equal(ver, "1.9.2");
    },
  );
});

NodeTest.describe(
  "transactional provider installation, WAL crash recovery, unified locks & pre-extract guards",
  () => {
    NodeTest.it("rejects a pending buffered write and close after a filesystem error", async () => {
      const writer = createNodeRuntime().fs.writeStream(
        NodePath.join(TEST_ROOT, "absent-parent", "download"),
      );
      await NodeAssert.rejects(writer.write(Buffer.alloc(4 * 1024 * 1024)), /ENOENT/);
      await NodeAssert.rejects(writer.end(), /ENOENT/);
    });

    NodeTest.it("sweeps interrupted downloads while keeping live and unrelated files", async () => {
      const dirs = { providersRoot: NodePath.join(TEST_ROOT, "interrupted-download") };
      const tmp = NodePath.join(dirs.providersRoot, "tmp");
      NodeFS.mkdirSync(tmp, { recursive: true });
      const abandoned = "opencode-1.5.0-99999998-deadbeef.tar.gz";
      const keep = [
        `opencode-1.5.0-${process.pid}-12345678.tar.gz`,
        "claude-1.0.0-99999998-abcdef01.tar.gz",
        "notes.zip",
      ];
      for (const name of [abandoned, ...keep])
        NodeFS.writeFileSync(NodePath.join(tmp, name), "part");
      const runtime = createNodeRuntime();
      NodeAssert.equal(
        await sweepStaleProviderStaging(runtime, dirs, "opencode", { isPidAlive: () => false }),
        1,
      );
      NodeAssert.deepEqual(NodeFS.readdirSync(tmp).sort(), keep.sort());
    });

    NodeTest.it(
      "finishes cleanup when a streaming extraction is cancelled or truncated",
      async () => {
        const root = NodePath.join(TEST_ROOT, "incomplete-archive");
        NodeFS.mkdirSync(root, { recursive: true });
        const archive = NodePath.join(TEST_ROOT, "incomplete.tgz");
        const normal = buildTarGz([{ name: "readme.txt", content: "ordinary fixture" }]);
        NodeFS.writeFileSync(archive, normal);
        const runtime = createNodeRuntime();
        await NodeAssert.rejects(
          runtime.extractTarGz(archive, root, 1024, AbortSignal.abort()),
          /cancelled/i,
        );
        NodeFS.writeFileSync(archive, normal.subarray(0, Math.floor(normal.length / 2)));
        await NodeAssert.rejects(runtime.extractTarGz(archive, root, 1024));
      },
    );
    NodeTest.it(
      "rejects insecure non-HTTPS mirrors and missing/malformed integrity digests",
      async () => {
        const rt = mockRuntime({
          fetch: (async () =>
            new Response(
              JSON.stringify({
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    dist: {
                      tarball: "https://registry.npmjs.org/opencode-linux-x64/-/pkg-1.0.0.tgz",
                      integrity: "sha512-notvalidbase64hex",
                    },
                  },
                },
              }),
              { status: 200 },
            )) as typeof fetch,
        });
        await NodeAssert.rejects(
          () =>
            resolveLatest(OPENCODE_RECIPE, rt, {
              baseUrlOverride: "http://evil-mirror.example.com/npm/",
              platform: "linux",
              arch: "x64",
            }),
          /non-HTTPS/i,
        );
      },
    );

    NodeTest.it(
      "extracts real tar.gz once into staging, preserves concurrent setup.json records, and serializes install vs remove via providers/locks",
      async () => {
        const providersRoot = NodePath.join(TEST_ROOT, "tx-providers");
        const dirs = { providersRoot };
        const realRt = createNodeRuntime();

        // Seed a stale staging dir from a dead PID (99999999)
        const staleDir = NodePath.join(
          binDir(dirs, "opencode"),
          ".staging-0.9.0-99999999-deadbeef",
        );
        NodeFS.mkdirSync(staleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(staleDir, "leftover.txt"), "stale");
        NodeAssert.equal(await sweepStaleProviderStaging(realRt, dirs, "opencode"), 1);
        NodeAssert.equal(NodeFS.existsSync(staleDir), false);

        const opencodeTarGz = buildTarGz([
          { name: "package/bin/opencode", content: "#!/bin/sh\necho 1.5.0\n" },
        ]);
        const claudeTarGz = buildTarGz([
          { name: "package/claude", content: "#!/bin/sh\necho 1.5.0\n" },
        ]);
        const digestHex = "a".repeat(128);
        const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;
        let opencodeExtracts = 0;
        let claudeExtracts = 0;

        const makeTestRt = (cliName: "opencode" | "claude"): LifecycleRuntime => ({
          ...realRt,
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              const bytes = cliName === "opencode" ? opencodeTarGz : claudeTarGz;
              return new Response(Buffer.from(bytes), {
                status: 200,
                headers: { "content-length": String(bytes.byteLength) },
              });
            }
            return new Response(
              JSON.stringify({
                "dist-tags": { latest: "1.5.0" },
                versions: {
                  "1.5.0": {
                    dist: {
                      tarball: `https://registry.npmjs.org/${cliName}/-/pkg-1.5.0.tgz`,
                      integrity: sri,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }) as typeof fetch,
          hashFile: async () => digestHex,
          extractTarGz: async (...args) => {
            if (cliName === "opencode") opencodeExtracts += 1;
            else claudeExtracts += 1;
            return realRt.extractTarGz(...args);
          },
        });

        const lateFailure = makeTestRt("opencode");
        const openWriter = lateFailure.fs.writeStream;
        lateFailure.fs = {
          ...lateFailure.fs,
          writeStream(file) {
            const writer = openWriter(file);
            return {
              write: writer.write,
              end: async () => {
                await writer.end();
                throw new Error("failed to flush download");
              },
            };
          },
        };
        await NodeAssert.rejects(
          installRecipe(OPENCODE_RECIPE, lateFailure, dirs, { platform: "linux", arch: "x64" }),
          /failed to flush download/,
        );
        NodeAssert.equal(opencodeExtracts, 0);

        await Promise.all([
          installRecipe(OPENCODE_RECIPE, makeTestRt("opencode"), dirs, {
            platform: "linux",
            arch: "x64",
          }),
          installRecipe(CLAUDE_RECIPE, makeTestRt("claude"), dirs, {
            platform: "linux",
            arch: "x64",
          }),
        ]);

        NodeAssert.equal(opencodeExtracts, 1);
        NodeAssert.equal(claudeExtracts, 1);

        const records = readInstallRecords(realRt, dirs);
        NodeAssert.equal(records["opencode"]?.version, "1.5.0");
        NodeAssert.equal(records["claude"]?.version, "1.5.0");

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
        NodeAssert.equal(NodeFS.existsSync(activeBin), true);

        // Concurrent install + remove must serialize cleanly through providers/locks/opencode.lock without deleting active lockfiles!
        const events: string[] = [];
        let releaseSlowExtract!: () => void;
        let markExtractStarted!: () => void;
        const extractStarted = new Promise<void>((resolve) => {
          markExtractStarted = resolve;
        });
        const slowGate = new Promise<void>((resolve) => {
          releaseSlowExtract = resolve;
        });
        const v2TarGz = buildTarGz([
          { name: "package/bin/opencode", content: "#!/bin/sh\necho 2.0.0\n" },
        ]);
        const slowInstallRt: LifecycleRuntime = {
          ...realRt,
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              return new Response(Buffer.from(v2TarGz), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                "dist-tags": { latest: "2.0.0" },
                versions: {
                  "2.0.0": {
                    dist: {
                      tarball: "https://registry.npmjs.org/opencode-linux-x64/-/pkg-2.0.0.tgz",
                      integrity: sri,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }) as typeof fetch,
          hashFile: async () => digestHex,
          extractTarGz: async (...args) => {
            events.push("install-extract-start");
            markExtractStarted();
            await slowGate;
            await realRt.extractTarGz(...args);
            events.push("install-extract-done");
          },
        };

        const installPromise = installRecipe(OPENCODE_RECIPE, slowInstallRt, dirs, {
          platform: "linux",
          arch: "x64",
        });
        await extractStarted;
        const removePromise = removeRecipeInstallation(realRt, dirs, OPENCODE_RECIPE).then(() => {
          events.push("remove-done");
        });
        releaseSlowExtract();
        await Promise.all([installPromise, removePromise]);

        // Remove must wait until install completely finishes releasing opencode.lock!
        NodeAssert.deepEqual(events, [
          "install-extract-start",
          "install-extract-done",
          "remove-done",
        ]);
        NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"], undefined);
        NodeAssert.equal(readInstallRecords(realRt, dirs)["claude"]?.version, "1.5.0");
      },
    );

    NodeTest.it(
      "blocks path traversal, symlink entries, and decompression bombs BEFORE extracting to disk",
      async () => {
        const providersRoot = NodePath.join(TEST_ROOT, "pre-extract-guard");
        const dirs = { providersRoot };
        const realRt = createNodeRuntime();
        const digestHex = "b".repeat(128);
        const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;

        let spawnCalls = 0;
        const makeEvilArchiveRt = (archiveBytes: Uint8Array): LifecycleRuntime => ({
          ...realRt,
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              return new Response(Buffer.from(archiveBytes), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                "dist-tags": { latest: "1.0.0-evil" },
                versions: {
                  "1.0.0-evil": {
                    dist: {
                      tarball: "https://registry.npmjs.org/opencode-linux-x64/-/pkg-1.0.0-evil.tgz",
                      integrity: sri,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }) as typeof fetch,
          hashFile: async () => digestHex,
          spawn: async () => {
            spawnCalls += 1;
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          },
        });

        const traversalTarGz = buildTarGz([
          { name: "../../outside/pwned.sh", content: "echo pwn" },
        ]);
        await NodeAssert.rejects(
          () =>
            installRecipe(OPENCODE_RECIPE, makeEvilArchiveRt(traversalTarGz), dirs, {
              platform: "linux",
              arch: "x64",
            }),
          /path traversal/i,
        );

        const symlinkTarGz = buildTarGz([{ name: "package/bin/opencode", typeFlag: "2" }]);
        await NodeAssert.rejects(
          () =>
            installRecipe(OPENCODE_RECIPE, makeEvilArchiveRt(symlinkTarGz), dirs, {
              platform: "linux",
              arch: "x64",
            }),
          /unsafe tar entry type|TAR_ENTRY_INVALID: linkpath required/i,
        );

        // Declared uncompressed size > 8x maxDownloadBytes
        const bombTarGz = buildTarGz([
          {
            name: "package/bin/opencode",
            content: "tiny",
            declaredSizeOverride: OPENCODE_RECIPE.maxDownloadBytes * 9,
          },
        ]);
        await NodeAssert.rejects(
          () =>
            installRecipe(OPENCODE_RECIPE, makeEvilArchiveRt(bombTarGz), dirs, {
              platform: "linux",
              arch: "x64",
            }),
          /Truncated tar archive|exceeds cap/i,
        );

        NodeAssert.equal(spawnCalls, 0);
        NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"], undefined);
      },
    );

    NodeTest.it(
      "rolls back both setup.json and targetDir on shim write failure, cleans fresh-install partial dirs, and recovers WAL journals after crash",
      async () => {
        const providersRoot = NodePath.join(TEST_ROOT, "wal-crash-recovery");
        const dirs = { providersRoot };
        const realRt = createNodeRuntime();
        const digestHex = "c".repeat(128);
        const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;
        const validTarGz = buildTarGz([
          { name: "package/bin/opencode", content: "#!/bin/sh\necho 1.2.0\n" },
        ]);

        // 1. Fresh install where shim write throws -> must leave NO partial targetDir AND NO setup.json record!
        const shimFailRt: LifecycleRuntime = {
          ...realRt,
          fs: {
            ...realRt.fs,
            writeFile: (targetPath, data) => {
              if (targetPath.startsWith(shimsDir(dirs))) {
                throw new Error("simulated disk full writing shim");
              }
              realRt.fs.writeFile(targetPath, data);
            },
          },
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              return new Response(Buffer.from(validTarGz), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                "dist-tags": { latest: "1.2.0" },
                versions: {
                  "1.2.0": {
                    dist: {
                      tarball: "https://registry.npmjs.org/opencode-linux-x64/-/pkg-1.2.0.tgz",
                      integrity: sri,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }) as typeof fetch,
          hashFile: async () => digestHex,
        };

        await NodeAssert.rejects(
          () =>
            installRecipe(OPENCODE_RECIPE, shimFailRt, dirs, {
              platform: "linux",
              arch: "x64",
            }),
          /simulated disk full writing shim/,
        );
        NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"], undefined);
        NodeAssert.equal(NodeFS.existsSync(versionDir(dirs, "opencode", "1.2.0")), false);

        // 2. Simulate a crashed process (dead PID 99999998) that moved v1.0.0 -> v1.0.0.rollback-99999998-abcd
        //    at stage "target-swapped" BEFORE committing -> sweepStaleProviderStaging MUST restore v1.0.0, NEVER delete rollback!
        const v1Target = versionDir(dirs, "opencode", "1.0.0");
        const v1Rollback = `${v1Target}.rollback-99999998-abcd`;
        NodeFS.mkdirSync(NodePath.join(v1Rollback, "package", "bin"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(v1Rollback, "package", "bin", "opencode"),
          "#!/bin/sh\necho 1.0.0\n",
        );
        const locksFolder = NodePath.join(providersRoot, "locks");
        NodeFS.mkdirSync(locksFolder, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(locksFolder, "opencode.txn.json"),
          JSON.stringify({
            schemaVersion: 1,
            cliId: "opencode",
            commandName: "opencode",
            binaryCandidates: ["package/bin/opencode"],
            targetVersion: "1.0.0",
            targetSha256: "f".repeat(64),
            installedAt: "2026-02-01T00:00:00.000Z",
            targetDir: v1Target,
            stagingDir: NodePath.join(binDir(dirs, "opencode"), ".staging-1.0.0-99999998-abcd"),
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

        const recoveryLocks: string[] = [];
        const recoveryRt: LifecycleRuntime = {
          ...realRt,
          fs: {
            ...realRt.fs,
            exclusiveCreateFile(file, contents) {
              const acquired = realRt.fs.exclusiveCreateFile!(file, contents);
              if (acquired) recoveryLocks.push(NodePath.basename(file));
              return acquired;
            },
          },
        };
        await Promise.all([
          sweepStaleProviderStaging(recoveryRt, dirs, "opencode", { isPidAlive: () => false }),
          sweepStaleProviderStaging(recoveryRt, dirs, "opencode", { isPidAlive: () => false }),
        ]);
        NodeAssert.deepEqual(recoveryLocks, ["opencode.lock", "setup-json.lock"]);
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.join(v1Target, "package", "bin", "opencode")),
          true,
        );
        NodeAssert.equal(NodeFS.existsSync(v1Rollback), false);
        NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"]?.version, "1.0.0");

        // 3. Simulate a crashed process at stage "records-committed" (target & setup.json succeeded, shim missing)
        //    -> sweepStaleProviderStaging MUST roll forward and write the missing shim!
        const shim = NodePath.join(
          shimsDir(dirs),
          NodePath.sep === "\\" ? "opencode.cmd" : "opencode",
        );
        NodeFS.unlinkSync(shim);
        NodeFS.writeFileSync(
          NodePath.join(locksFolder, "opencode.txn.json"),
          JSON.stringify({
            schemaVersion: 1,
            cliId: "opencode",
            commandName: "opencode",
            binaryCandidates: ["package/bin/opencode"],
            targetVersion: "1.0.0",
            targetSha256: "e".repeat(64),
            installedAt: "2026-01-01T00:00:00.000Z",
            targetDir: v1Target,
            stagingDir: NodePath.join(binDir(dirs, "opencode"), ".staging-1.0.0-99999997-efgh"),
            rollbackDir: null,
            previousRecord: null,
            stage: "records-committed",
            pid: 99999997,
            updatedAtMs: 1_700_000_000_000,
          }),
        );
        await sweepStaleProviderStaging(realRt, dirs, "opencode", { isPidAlive: () => false });
        NodeAssert.equal(NodeFS.existsSync(shim), true);
        NodeAssert.equal(NodeFS.existsSync(NodePath.join(locksFolder, "opencode.txn.json")), false);
      },
    );
  },
);

NodeTest.test(
  "GROK_RECIPE resolves pinned platform package and decompresses brotli binary",
  async () => {
    const grokRoot = NodePath.join(TEST_ROOT, "grok-install");
    NodeFS.mkdirSync(grokRoot, { recursive: true });
    const dirs = { root: grokRoot, providersRoot: grokRoot };
    const realRt = createNodeRuntime();

    const rawBinary = Buffer.from("MZ-fake-grok-binary-v1.0.100", "utf8");
    const compressedBinary = NodeZlib.brotliCompressSync(rawBinary);
    const tgz = buildTarGz([
      { name: "package/package.json", content: '{"name":"@xai-official/grok-win32-x64"}' },
      { name: "package/bin/grok.exe.br", content: compressedBinary },
    ]);
    const digestHex = NodeCrypto.createHash("sha512").update(tgz).digest("hex");
    const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;

    const fetchedUrls: string[] = [];
    const rt: LifecycleRuntime = {
      ...realRt,
      fetch: (async (url: string) => {
        fetchedUrls.push(url);
        if (url === "https://registry.npmjs.org/@xai-official%2Fgrok/latest") {
          return new Response(
            JSON.stringify({
              name: "@xai-official/grok",
              version: "1.0.100",
              optionalDependencies: {
                "@xai-official/grok-win32-x64": "1.0.100",
              },
            }),
            { status: 200 },
          );
        }
        if (url === "https://registry.npmjs.org/%40xai-official%2Fgrok-win32-x64/1.0.100") {
          return new Response(
            JSON.stringify({
              version: "1.0.100",
              dist: {
                tarball:
                  "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-1.0.100.tgz",
                integrity: sri,
                unpackedSize: tgz.length,
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("grok-1.0.100.tgz")) {
          return new Response(Buffer.from(tgz), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    };

    const result = await installRecipe(GROK_RECIPE, rt, dirs, {
      platform: "win32",
      arch: "x64",
    });

    NodeAssert.equal(result.version, "1.0.100");
    const installedExecutable = findInstalledBinary(
      versionDir(dirs, "grok", result.version),
      "package/bin/grok.exe",
      realRt,
    );
    NodeAssert.equal(
      installedExecutable,
      NodePath.join(versionDir(dirs, "grok", "1.0.100"), "package", "bin", "grok.exe"),
    );
    NodeAssert.deepEqual(NodeFS.readFileSync(installedExecutable!), rawBinary);
    NodeAssert.equal(NodeFS.existsSync(`${installedExecutable!}.br`), false);
    NodeAssert.equal(readInstallRecords(realRt, dirs)["grok"]?.version, "1.0.100");
    NodeAssert.ok(
      fetchedUrls.includes("https://registry.npmjs.org/%40xai-official%2Fgrok-win32-x64/1.0.100"),
    );
    NodeAssert.equal(recipeForDriver("grok"), GROK_RECIPE);
    NodeAssert.equal(
      resolveRegistryMirrorOverride("grok", { CHECODE_NPM_REGISTRY: "https://mirror.example/npm" }),
      "https://mirror.example/npm/",
    );
  },
);

NodeTest.test(
  "MUSE_RECIPE resolves channel manifest and installs plain binary with SHA-256",
  async () => {
    const museRoot = NodePath.join(TEST_ROOT, "muse-install");
    NodeFS.mkdirSync(museRoot, { recursive: true });
    const dirs = { root: museRoot, providersRoot: museRoot };
    const realRt = createNodeRuntime();

    const binaryPayload = Buffer.from("MZ-fake-muse-executable-1.4.25", "utf8");
    const sha256 = NodeCrypto.createHash("sha256").update(binaryPayload).digest("hex");

    const rt: LifecycleRuntime = {
      ...realRt,
      fetch: (async (url: string) => {
        if (url === "https://api.meta.ai/muse-code/channels/muse-stable") {
          return new Response(
            JSON.stringify({
              version: "1.4.25-R9361.1",
              manifest_url: "https://cdn.meta.ai/muse/1.4.25-R9361.1/manifest.json",
            }),
            { status: 200 },
          );
        }
        if (url === "https://cdn.meta.ai/muse/1.4.25-R9361.1/manifest.json") {
          return new Response(
            JSON.stringify({
              version: "1.4.25-R9361.1",
              checksum_algorithm: "sha256",
              artifacts: {
                x86_windows: {
                  url: "https://cdn.meta.ai/muse/1.4.25-R9361.1/muse-x86_windows.exe",
                  checksum: sha256,
                  size: binaryPayload.length,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (url === "https://cdn.meta.ai/muse/1.4.25-R9361.1/muse-x86_windows.exe") {
          return new Response(binaryPayload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    };

    const result = await installRecipe(MUSE_RECIPE, rt, dirs, {
      platform: "win32",
      arch: "x64",
    });

    NodeAssert.equal(result.version, "1.4.25-R9361.1");
    const installedExecutable = findInstalledBinary(
      versionDir(dirs, "muse", result.version),
      "muse.exe",
      realRt,
    );
    NodeAssert.equal(
      installedExecutable,
      NodePath.join(versionDir(dirs, "muse", "1.4.25-R9361.1"), "muse.exe"),
    );
    NodeAssert.deepEqual(NodeFS.readFileSync(installedExecutable!), binaryPayload);
    NodeAssert.equal(readInstallRecords(realRt, dirs)["muse"]?.version, "1.4.25-R9361.1");
    NodeAssert.equal(recipeForDriver("muse"), MUSE_RECIPE);
    NodeAssert.equal(
      resolveRegistryMirrorOverride("muse", {
        CHECODE_MUSE_RELEASE_BASE: "https://mirror.example/muse",
      }),
      "https://mirror.example/muse/",
    );
  },
);

NodeTest.test(
  "FX_RECIPE resolves latest.txt + sha256 on Linux/macOS and rejects native win32",
  async () => {
    NodeAssert.equal(supportsManagedRecipe(FX_RECIPE, "win32", "x64"), false);
    NodeAssert.equal(supportsManagedRecipe(FX_RECIPE, "linux", "x64"), true);
    NodeAssert.equal(supportsManagedRecipe(FX_RECIPE, "darwin", "arm64"), true);
    NodeAssert.equal(recipeForDriver("fx"), FX_RECIPE);
    NodeAssert.equal(
      resolveRegistryMirrorOverride("fx", {
        CHECODE_FX_RELEASE_BASE: "https://mirror.example/fx",
      }),
      "https://mirror.example/fx/",
    );

    const sha = "a".repeat(64);
    const rt = mockRuntime({
      fetch: (async (url: string) => {
        if (url === "https://releases.fx.sh/latest.txt") {
          return new Response("v0.0.18\n", { status: 200 });
        }
        if (url === "https://releases.fx.sh/v0.0.18/fx-linux-x86_64.tar.gz.sha256") {
          return new Response(`${sha}  fx-linux-x86_64.tar.gz\n`, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const asset = await resolveLatest(FX_RECIPE, rt, { platform: "linux", arch: "x64" });
    NodeAssert.deepEqual(asset, {
      version: "0.0.18",
      url: "https://releases.fx.sh/v0.0.18/fx-linux-x86_64.tar.gz",
      digest: { algorithm: "sha256", value: sha },
      size: 0,
    });
  },
);

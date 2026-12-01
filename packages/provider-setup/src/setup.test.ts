// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  binDir,
  findInstalledBinary,
  installRecipe,
  readInstallRecords,
  removeRecipeInstallation,
  sweepStaleProviderStaging,
  versionDir,
} from "./Install.ts";
import { buildProfileEnv, profileDirs } from "./Login.ts";
import {
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  KIRO_RECIPE,
  OPENCODE_RECIPE,
  launchCommand,
} from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { createNodeRuntime } from "./Runtime.ts";
import { LifecycleError, type LifecycleRuntime, type SetupFs } from "./Types.ts";
import { compareVersions, parseVersionOutput } from "./Versions.ts";
import { probeVersion } from "./Login.ts";

const TEST_ROOT = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-provider-setup-"));
NodeTest.after(() => {
  NodeFS.rmSync(TEST_ROOT, { recursive: true, force: true });
});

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
      NodeAssert.equal(urls[1], "https://mirror.example/npm/opencode-linux-x64");

      await resolveLatest(CODEX_RECIPE, runtime, {
        baseUrlOverride: "https://mirror.example/npm/",
        platform: "win32",
        arch: "x64",
      });
      NodeAssert.equal(urls[2], "https://mirror.example/npm/@openai%2Fcodex-win32-x64");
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
  "transactional provider installation, concurrency locks & supply-chain guards",
  () => {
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
      "extracts archive only once into staging, preserves concurrent setup.json records, and sweeps dead-PID staging dirs",
      async () => {
        const providersRoot = NodePath.join(TEST_ROOT, "tx-providers");
        const dirs = { providersRoot };
        const realRt = createNodeRuntime();

        // Seed a stale staging dir from a non-existent dead PID (99999999)
        const staleDir = NodePath.join(
          binDir(dirs, "opencode"),
          ".staging-0.9.0-99999999-deadbeef",
        );
        NodeFS.mkdirSync(staleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(staleDir, "leftover.txt"), "stale");
        NodeAssert.equal(sweepStaleProviderStaging(realRt, dirs, "opencode"), 1);
        NodeAssert.equal(NodeFS.existsSync(staleDir), false);

        const digestHex = "a".repeat(128);
        const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;
        let opencodeExtracts = 0;
        let claudeExtracts = 0;

        const makeTestRt = (cliName: "opencode" | "claude"): LifecycleRuntime => ({
          ...realRt,
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              return new Response(new Uint8Array([1, 2, 3, 4]), {
                status: 200,
                headers: { "content-length": "4" },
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
          spawn: async (spawnInput) => {
            const destIdx = spawnInput.args.indexOf("-C");
            const destDir =
              destIdx >= 0 ? spawnInput.args[destIdx + 1]! : spawnInput.env.CHECODE_DEST_DIR!;
            if (cliName === "opencode") {
              opencodeExtracts += 1;
              const binPath = NodePath.join(destDir, "package", "bin");
              NodeFS.mkdirSync(binPath, { recursive: true });
              NodeFS.writeFileSync(NodePath.join(binPath, "opencode"), "#!/bin/sh\necho 1.5.0\n");
            } else {
              claudeExtracts += 1;
              const pkgPath = NodePath.join(destDir, "package");
              NodeFS.mkdirSync(pkgPath, { recursive: true });
              NodeFS.writeFileSync(NodePath.join(pkgPath, "claude"), "#!/bin/sh\necho 1.5.0\n");
            }
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          },
        });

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

        // Each archive must be extracted ONCE (into staging and atomically renamed, never double-extracted!)
        NodeAssert.equal(opencodeExtracts, 1);
        NodeAssert.equal(claudeExtracts, 1);

        // Both concurrent setup.json records must survive intact without overwriting each other!
        const records = readInstallRecords(realRt, dirs);
        NodeAssert.equal(records["opencode"]?.version, "1.5.0");
        NodeAssert.equal(records["claude"]?.version, "1.5.0");

        // Protected binary path must block removal while in use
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

        // Unprotected removal succeeds and preserves sibling `claude` record in setup.json
        await removeRecipeInstallation(realRt, dirs, OPENCODE_RECIPE, {
          protectedBinaryPaths: [],
        });
        const afterRemove = readInstallRecords(realRt, dirs);
        NodeAssert.equal(afterRemove["opencode"], undefined);
        NodeAssert.equal(afterRemove["claude"]?.version, "1.5.0");
      },
    );

    NodeTest.it(
      "rejects escaping symlinks in extracted staging archive without touching existing version",
      async () => {
        const providersRoot = NodePath.join(TEST_ROOT, "symlink-guard-providers");
        const dirs = { providersRoot };
        const realRt = createNodeRuntime();

        // Seed a working v1.0.0 installation
        const v1BinDir = NodePath.join(versionDir(dirs, "opencode", "1.0.0"), "package", "bin");
        NodeFS.mkdirSync(v1BinDir, { recursive: true });
        const v1Exe = NodePath.join(v1BinDir, "opencode");
        NodeFS.writeFileSync(v1Exe, "#!/bin/sh\necho 1.0.0\n");
        NodeFS.writeFileSync(
          NodePath.join(providersRoot, "setup.json"),
          JSON.stringify({
            opencode: {
              version: "1.0.0",
              sha256: "f".repeat(64),
              installedAt: "2026-01-01T00:00:00Z",
            },
          }),
        );

        const digestHex = "b".repeat(128);
        const sri = `sha512-${Buffer.from(digestHex, "hex").toString("base64")}`;
        const evilRt: LifecycleRuntime = {
          ...realRt,
          fetch: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(".tgz")) {
              return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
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
          spawn: async (spawnInput) => {
            const destIdx = spawnInput.args.indexOf("-C");
            const destDir = spawnInput.args[destIdx + 1]!;
            NodeFS.mkdirSync(destDir, { recursive: true });
            NodeFS.symlinkSync("../../../outside-secret", NodePath.join(destDir, "escape-link"));
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          },
        };

        await NodeAssert.rejects(
          () =>
            installRecipe(OPENCODE_RECIPE, evilRt, dirs, {
              platform: "linux",
              arch: "x64",
            }),
          /symbolic link escaping/i,
        );
        // Existing v1.0.0 remains completely intact!
        NodeAssert.equal(NodeFS.existsSync(v1Exe), true);
        NodeAssert.equal(readInstallRecords(realRt, dirs)["opencode"]?.version, "1.0.0");
      },
    );
  },
);

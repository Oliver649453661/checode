import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { binDir, findInstalledBinary, versionDir } from "./Install.ts";
import { buildProfileEnv, probeVersion, profileDirs } from "./Login.ts";
import { CLAUDE_RECIPE, CODEX_RECIPE, KIRO_RECIPE, launchCommand } from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { createNodeRuntime } from "./Runtime.ts";
import { LifecycleError, type LifecycleRuntime, type SpawnInput, type SpawnResult } from "./Types.ts";
import { compareVersions, parseVersionOutput } from "./Versions.ts";

const TEST_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../.checode-test/provider-setup",
);

after(() => {
	fs.rmSync(path.dirname(TEST_ROOT), { recursive: true, force: true });
});

describe("compareVersions", () => {
	it("sorts semver correctly", () => {
		assert.ok(compareVersions("1.2.10", "1.2.9") > 0);
		assert.ok(compareVersions("1.0.0rc1", "1.0.0") < 0);
		assert.equal(compareVersions("3.1.4", "3.1.4"), 0);
	});
});

describe("parseVersionOutput", () => {
	it("extracts the first version token", () => {
		assert.equal(parseVersionOutput("kiro-cli 1.2.3 (abc123)\n"), "1.2.3");
		assert.equal(parseVersionOutput("no digits here"), undefined);
	});
});

describe("kiro asset selection", () => {
	const manifest = {
		version: "3.4.1",
		packages: [
			{
				targetTriple: "x86_64-pc-windows-msvc",
				fileType: "msi",
				variant: "full",
				channel: "stable",
				download: "3.4.1/kiro-cli-x86_64-pc-windows-msvc.msi",
				sha256: "a".repeat(64),
				size: 1024,
			},
			{
				targetTriple: "x86_64-unknown-linux-gnu",
				fileType: "tarGz",
				variant: "headless",
				channel: "stable",
				download: "3.4.1/kirocli-x86_64-linux.tar.gz",
				sha256: "b".repeat(64),
				size: 2048,
			},
			{
				targetTriple: "x86_64-unknown-linux-gnu",
				fileType: "tarGz",
				variant: "headless",
				channel: "stable",
				download: "3.4.1/kirocli-x86_64-linux.tar.gz",
				sha256: "not-hex",
				size: 2048,
			},
		],
	};

	it("picks the Windows MSI for win32 x64", () => {
		const asset = KIRO_RECIPE.selectAsset("win32", "x64", manifest);
		assert.equal(asset?.version, "3.4.1");
		assert.equal(asset?.digest.algorithm, "sha256");
		assert.equal(asset?.digest.value, "a".repeat(64));
	});

	it("picks the Linux tarball for linux x64", () => {
		const asset = KIRO_RECIPE.selectAsset("linux", "x64", manifest);
		assert.equal(asset?.digest.value, "b".repeat(64));
	});

	it("rejects manifests with invalid sha256 entries", () => {
		const broken = { ...manifest, packages: [manifest.packages[2]] };
		assert.equal(KIRO_RECIPE.selectAsset("linux", "x64", broken), undefined);
	});
});

describe("npm registry resolution (claude / codex)", () => {
	const validSha512Hex = "c".repeat(128);
	const npmIntegrityB64 = Buffer.from(validSha512Hex, "hex").toString("base64");
	const registryJson = {
		"dist-tags": { latest: "2.0.14" },
		versions: {
			"2.0.14": {
				dist: {
					tarball: "https://registry.npmjs.org/pkg/-/pkg-2.0.14.tgz",
					integrity: `sha512-${npmIntegrityB64}`,
				},
			},
		},
	};

	function runtimeWithFetch(body: unknown): LifecycleRuntime {
		return {
			...createNodeRuntime(),
			fetch: (async () =>
				new Response(JSON.stringify(body), { status: 200 })) as typeof fetch,
		};
	}

	it("resolves the latest dist-tag with a full 512-bit sha512 digest", async () => {
		const asset = await resolveLatest(CLAUDE_RECIPE, runtimeWithFetch(registryJson), {});
		assert.equal(asset.version, "2.0.14");
		assert.equal(asset.digest.algorithm, "sha512");
		assert.equal(asset.digest.value, validSha512Hex);
		assert.equal(asset.url, "https://registry.npmjs.org/pkg/-/pkg-2.0.14.tgz");
	});

	it("swaps the metadata base and resolves platform-scoped codex package", async () => {
		let requestedUrl = "";
		const runtime: LifecycleRuntime = {
			...createNodeRuntime(),
			fetch: (async (input: string | URL) => {
				requestedUrl = String(input);
				return new Response(JSON.stringify(registryJson), { status: 200 });
			}) as typeof fetch,
		};
		await resolveLatest(CODEX_RECIPE, runtime, {
			baseUrlOverride: "https://registry.npmmirror.com/",
		});
		assert.ok(requestedUrl.startsWith("https://registry.npmmirror.com/@openai%2Fcodex-"));
	});
});

describe("install safety & BFS binary lookup", () => {
	it("rejects path traversal in cliId and version segments", () => {
		assert.throws(
			() => binDir({ providersRoot: "D:\\Checode\\providers" }, "../evil"),
			LifecycleError,
		);
		assert.throws(
			() => versionDir({ providersRoot: "D:\\Checode\\providers" }, "codex", "1.0.0/../../x"),
			LifecycleError,
		);
	});

	it("finds nested binaries beyond 6 sibling directories within depth 6", () => {
		const fakeTree: Record<string, readonly string[]> = {
			"D:\\root": ["d1", "d2", "d3", "d4", "d5", "d6", "d7"],
			"D:\\root\\d7": ["sub"],
			"D:\\root\\d7\\sub": ["kiro-cli.exe"],
		};
		const fakeFiles = new Set(["D:\\root\\d7\\sub\\kiro-cli.exe"]);
		const runtime: LifecycleRuntime = {
			...createNodeRuntime(),
			fs: {
				...createNodeRuntime().fs,
				isFile: (p) => fakeFiles.has(p),
				readDir: (p) => fakeTree[p] ?? [],
			},
		};
		assert.equal(
			findInstalledBinary("D:\\root", "kirocli/bin/kiro-cli.exe", runtime),
			"D:\\root\\d7\\sub\\kiro-cli.exe",
		);
	});
});

describe("launchCommand", () => {
	it("wraps node scripts under the provided node runtime", () => {
		const launch = launchCommand(
			CLAUDE_RECIPE,
			"D:\\Checode\\providers\\bin\\claude\\versions\\2.0.14\\package\\cli.js",
			"D:\\tools\\node.exe",
		);
		assert.deepEqual(launch, {
			command: "D:\\tools\\node.exe",
			args: ["D:\\Checode\\providers\\bin\\claude\\versions\\2.0.14\\package\\cli.js"],
		});
	});

	it("runs native binaries directly", () => {
		const launch = launchCommand(
			KIRO_RECIPE,
			"D:\\Checode\\providers\\bin\\kiro\\versions\\3.4.1\\kirocli\\bin\\kiro-cli.exe",
			"node.exe",
		);
		assert.deepEqual(launch, {
			command:
				"D:\\Checode\\providers\\bin\\kiro\\versions\\3.4.1\\kirocli\\bin\\kiro-cli.exe",
			args: [],
		});
	});
});

describe("profiles", () => {
	it("derives stable, distinct profile dirs and redirects TMP/TEMP/NPM_CONFIG_CACHE", () => {
		const a = profileDirs("D:\\Checode\\providers", "kiro", "instance-1");
		const a2 = profileDirs("D:\\Checode\\providers", "kiro", "instance-1");
		const b = profileDirs("D:\\Checode\\providers", "kiro", "instance-2");
		assert.equal(a.home, a2.home);
		assert.notEqual(a.home, b.home);
		assert.ok(a.home.startsWith("D:\\Checode\\providers\\profiles\\kiro\\"));

		const env = buildProfileEnv(KIRO_RECIPE, a, {
			PATH: "x",
			TEMP: "C:\\Users\\leak\\Temp",
			TMP: "C:\\Users\\leak\\Temp",
		});
		assert.equal(env["KIRO_HOME"], a.home);
		assert.equal(env["TMP"], a.tmp);
		assert.equal(env["TEMP"], a.tmp);
		assert.ok(env["NPM_CONFIG_CACHE"]?.startsWith(a.tmp));
	});
});

describe("probeVersion & sha256File", () => {
	it("parses --version output through the runtime seam", async () => {
		const runtime: LifecycleRuntime = {
			...createNodeRuntime(),
			spawn: async (input: SpawnInput): Promise<SpawnResult> =>
				input.args.includes("--version")
					? { exitCode: 0, timedOut: false, stdout: "Claude Code 2.0.14\n", stderr: "" }
					: { exitCode: 1, timedOut: false, stdout: "", stderr: "" },
		};
		const launch = launchCommand(CLAUDE_RECIPE, "cli.js", "node.exe");
		assert.equal(await probeVersion(CLAUDE_RECIPE, launch, runtime), "2.0.14");
	});

	it("hashes a real file inside repo-local temp", async () => {
		fs.rmSync(TEST_ROOT, { recursive: true, force: true });
		fs.mkdirSync(TEST_ROOT, { recursive: true });
		const file = path.join(TEST_ROOT, "sample.bin");
		fs.writeFileSync(file, "hello checode");
		const runtime = createNodeRuntime();
		const digest = await runtime.hashFile(file, "sha256");
		assert.ok(/^[a-f0-9]{64}$/.test(digest));
		assert.equal(await runtime.hashFile(file, "sha256"), digest);
	});
});

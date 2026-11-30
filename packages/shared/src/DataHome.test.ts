import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { enableDataHomeCompileCache, pruneCompileCacheDirectory } from "./CompileCache.ts";
import {
	DataHomeError,
	assertValidDataRoot,
	extractWindowsDriveLetter,
	resolveDataHome,
} from "./DataHome.ts";
import { parseCmdShimJsEntry, resolveCliLaunch } from "./SpawnCli.ts";

const TEST_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	".checode-test",
	"data-home",
);

after(() => {
	fs.rmSync(path.dirname(TEST_ROOT), { recursive: true, force: true });
});

test("resolveDataHome uses CHECODE_DATA_HOME and materializes full layout", () => {
	const target = path.join(TEST_ROOT, "env");
	const layout = resolveDataHome({
		env: { CHECODE_DATA_HOME: target },
		platform: "linux",
		probeDrives: () => [],
	});
	assert.equal(layout.root, path.resolve(target));
	assert.equal(layout.resolvedBy, "env");
	assert.ok(fs.existsSync(layout.userdata));
	assert.ok(fs.existsSync(layout.tmp));
	assert.ok(fs.existsSync(path.join(layout.root, "location.json")));
});

test("resolveDataHome accepts CHECODE_HOME alias", () => {
	const target = path.join(TEST_ROOT, "alias");
	const layout = resolveDataHome({
		env: { CHECODE_HOME: target },
		platform: "linux",
		probeDrives: () => [],
	});
	assert.equal(layout.root, path.resolve(target));
	assert.equal(layout.resolvedBy, "env");
});

test("assertValidDataRoot rejects all Windows C-drive and drive-less path forms", () => {
	const cDriveSample = `${String.fromCharCode(67)}:\\Checode`;
	const lowerCSample = `${String.fromCharCode(99)}:\\Users\\test\\Checode`;
	const uncLocalC = `\\\\localhost\\${String.fromCharCode(99)}$\\Checode`;
	for (const bad of [
		cDriveSample,
		lowerCSample,
		`\\\\?\\${cDriveSample}`,
		`\\\\.\\${cDriveSample}`,
		uncLocalC,
		"\\Checode",
		"relative/path",
	]) {
		assert.throws(
			() => assertValidDataRoot(bad, { platform: "win32", realpath: (p) => p }),
			DataHomeError,
			`Expected DataHomeError for ${bad}`,
		);
	}
	assert.equal(extractWindowsDriveLetter("D:\\Checode"), "D");
	assert.equal(extractWindowsDriveLetter("\\\\?\\e:\\Checode"), "E");
	assert.equal(extractWindowsDriveLetter("\\\\localhost\\d$\\Checode"), "D");
});

test("assertValidDataRoot rejects NTFS junctions pointing onto system drive", () => {
	const targetOnSystem = `${String.fromCharCode(67)}:\\Users\\real\\target`;
	assert.throws(
		() =>
			assertValidDataRoot("D:\\ChecodeLink", {
				platform: "win32",
				realpath: () => targetOnSystem,
			}),
		DataHomeError,
	);
});

test("resolveDataHome fails closed when no non-system fixed drive exists", () => {
	const exeDirOnSystem = `${String.fromCharCode(67)}:\\Program Files\\Checode`;
	assert.throws(
		() =>
			resolveDataHome({
				env: {},
				platform: "win32",
				exeDir: exeDirOnSystem,
				probeDrives: () => [],
			}),
		DataHomeError,
	);
});

test("CompileCache materializes cache directory on data drive and prunes stale runtime subdirs", () => {
	const cacheRoot = path.join(TEST_ROOT, "cache");
	const activeCacheDir = enableDataHomeCompileCache(cacheRoot, "node");
	assert.equal(activeCacheDir, path.join(cacheRoot, "compile-cache"));
	assert.ok(activeCacheDir !== undefined && fs.existsSync(activeCacheDir));

	const staleRuntimeDir = path.join(activeCacheDir!, "node-v20-old");
	const freshRuntimeDir = path.join(activeCacheDir!, "node-v22-current");
	fs.mkdirSync(staleRuntimeDir, { recursive: true });
	fs.mkdirSync(freshRuntimeDir, { recursive: true });
	const staleBin = path.join(staleRuntimeDir, "cache.bin");
	fs.writeFileSync(staleBin, "old", "utf8");
	fs.writeFileSync(path.join(freshRuntimeDir, "cache.bin"), "new", "utf8");
	const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
	fs.utimesSync(staleBin, twentyDaysAgo, twentyDaysAgo);
	fs.utimesSync(staleRuntimeDir, twentyDaysAgo, twentyDaysAgo);

	const removed = pruneCompileCacheDirectory({
		cacheRoot: activeCacheDir!,
		activeDir: freshRuntimeDir,
		runtimeKind: "node",
	});
	assert.equal(removed, 1);
	assert.equal(fs.existsSync(staleRuntimeDir), false);
	assert.equal(fs.existsSync(freshRuntimeDir), true);
});

test("SpawnCli resolves bare .cmd/.exe on Windows PATH and parses forward-slash pnpm shims", () => {
	const binDir = path.join(TEST_ROOT, "win-bin");
	const pkgDir = path.join(TEST_ROOT, "node_modules", "sample-cli");
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(pkgDir, { recursive: true });
	const jsEntry = path.join(pkgDir, "cli.mjs");
	fs.writeFileSync(jsEntry, "console.log('ok');\n", "utf8");
	const cmdFile = path.join(binDir, "sample.cmd");
	const relForward = path.relative(binDir, jsEntry).split(path.sep).join("/");
	fs.writeFileSync(cmdFile, `@ECHO off\r\n"%_prog%" "%dp0%/${relForward}" %*\r\n`, "utf8");

	const npmBackslashCmd = path.join(binDir, "npm-style.cmd");
	const relBackslash = path.relative(binDir, jsEntry).split(path.sep).join("\\");
	fs.writeFileSync(npmBackslashCmd, `@ECHO off\r\nnode "%~dp0\\${relBackslash}" %*\r\n`, "utf8");
	const parsedBackslash = parseCmdShimJsEntry(npmBackslashCmd);
	assert.ok(parsedBackslash !== undefined && parsedBackslash.endsWith("cli.mjs"));

	const parsed = parseCmdShimJsEntry(cmdFile);
	assert.ok(parsed !== undefined && parsed.endsWith("cli.mjs"));

	const launchedBare = resolveCliLaunch("sample", ["--version"], { PATH: binDir }, "win32");
	assert.equal(launchedBare.shell, false);
	assert.ok(launchedBare.args[0]?.endsWith("cli.mjs"));
	assert.equal(launchedBare.args[1], "--version");

	const launchedWithExt = resolveCliLaunch("sample.cmd", ["--help"], { PATH: binDir }, "win32");
	assert.equal(launchedWithExt.shell, false);
	assert.ok(launchedWithExt.args[0]?.endsWith("cli.mjs"));
	assert.equal(launchedWithExt.args[1], "--help");
});

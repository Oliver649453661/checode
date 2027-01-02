// @effect-diagnostics nodeBuiltinImport:off -- These functions run on Node's filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { copiedFileName, hostFileOutsideState } from "./copyFilePaths.ts";

it("turns any remote name into one safe path segment", () => {
  const names = (platform: NodeJS.Platform, ...values: string[]) =>
    values.map((name) => copiedFileName(name, platform));
  expect(names("linux", "..", "", "../../a.sh", "a\\b:c.txt", `${"é".repeat(200)}.apk`)).toEqual([
    "file",
    "file",
    ".._.._a.sh",
    "a\\b:c.txt",
    `${"é".repeat(125)}.apk`,
  ]);
  expect(
    names(
      "win32",
      "..\\..\\x.exe",
      "a.txt:stream",
      "nul.txt",
      "nul ",
      "COM¹.txt",
      "report. ",
      "..",
    ),
  ).toEqual([".._.._x.exe", "a.txt_stream", "_nul.txt", "_nul", "_COM¹.txt", "report", "file"]);
});

it("vouches only for regular files outside CheCode's own state", async () => {
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "che-copy-file-"),
  );
  const root = await NodeFSP.realpath(directory.path);
  const baseDir = NodePath.join(root, "checode");
  const stateDir = NodePath.join(baseDir, "userdata");
  const appDataDir = NodePath.join(root, "appdata");
  const localState = NodePath.join(appDataDir, "checode-v2", "Local State");
  const providerFile = NodePath.join(baseDir, "providers", "codex", "auth.json");
  const file = NodePath.join(root, "report.txt");
  const secret = NodePath.join(stateDir, "statev2.sqlite");
  const link = NodePath.join(root, "link");
  const protectedRoots = [stateDir, baseDir, appDataDir];
  await NodeFSP.mkdir(stateDir, { recursive: true });
  await NodeFSP.mkdir(NodePath.dirname(localState), { recursive: true });
  await NodeFSP.mkdir(NodePath.dirname(providerFile), { recursive: true });
  await NodeFSP.writeFile(file, "report");
  await NodeFSP.writeFile(secret, "secret");
  await NodeFSP.writeFile(localState, "encrypted-key");
  await NodeFSP.writeFile(providerFile, "token");
  await NodeFSP.symlink(stateDir, link, "junction");

  expect(await hostFileOutsideState(file, protectedRoots)).toBe(file);
  for (const refused of [
    secret,
    localState,
    providerFile,
    NodePath.join(link, "statev2.sqlite"),
    "\\\\attacker.example\\share\\report.txt",
    root,
    `/${file}`,
    "report.txt",
    `${file}.missing`,
  ]) {
    expect(await hostFileOutsideState(refused, protectedRoots)).toBeNull();
  }
});

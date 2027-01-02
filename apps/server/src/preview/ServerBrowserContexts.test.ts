// @effect-diagnostics nodeBuiltinImport:off - Exercises Playwright's on-disk profile storage.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const makePool = async () => {
  const profilesDir = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "che-preview-profiles-"),
  );
  const pool = new ServerBrowserContexts({
    profilesDir,
    // Let Playwright resolve its bundled headless shell.
    executable: async () => "",
    chrome: { version: "157.0.8103.78", platform: HostProcess.Platform.defaultValue() },
  });
  return {
    pool,
    profilesDir,
    async [Symbol.asyncDispose]() {
      await pool.close();
      await NodeFSP.rm(profilesDir, { recursive: true, force: true });
    },
  };
};

it("isolates concurrent agents and private browsing from a human profile even when it is cleared", async () => {
  await using fixture = await makePool();
  const { pool, profilesDir } = fixture;
  const profile = "work/team";
  const [human, a, reused, b, incognito] = await Promise.all([
    pool.contextFor(profile),
    pool.contextFor(profile, "a"),
    pool.contextFor(profile, "a"),
    pool.contextFor(profile, "b"),
    pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID),
  ]);
  const url = "https://preview.test/";
  await human.addCookies([{ name: "account", value: "human", url }]);
  await a.addCookies([{ name: "account", value: "agent", url }]);
  expect(await reused.cookies(url)).toMatchObject([{ value: "agent" }]);
  expect(await human.cookies(url)).toMatchObject([{ value: "human" }]);
  expect(await b.cookies(url)).toEqual([]);
  expect(await incognito.cookies(url)).toEqual([]);
  expect(await NodeFSP.readdir(profilesDir)).toEqual(["work%2Fteam"]);
  await pool.clearProfile(profile);
  expect(await NodeFSP.readdir(profilesDir)).toEqual([]);
  expect(await (await pool.contextFor(profile, "a")).cookies(url)).toMatchObject([
    { value: "agent" },
  ]);
  expect(await (await pool.contextFor(profile)).cookies(url)).toEqual([]);
});

it.each([INCOGNITO_BROWSER_PROFILE_ID, "default"])(
  "never retries a failed %s launch without the sandbox",
  async (profile) => {
    await using fixture = await makePool();
    using shared = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("sandbox unavailable"));
    using persistent = vi
      .spyOn(chromium, "launchPersistentContext")
      .mockRejectedValue(new Error("sandbox unavailable"));
    await expect(fixture.pool.contextFor(profile)).rejects.toThrow("sandbox unavailable");
    const attempts = [
      ...shared.mock.calls.map(([options]) => options),
      ...persistent.mock.calls.map(([, options]) => options),
    ];
    expect(attempts).toMatchObject([{ chromiumSandbox: true }]);
  },
);

import * as NodeOS from "node:os";

import { ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  it.effect("resolves configured or inherited CLAUDE_CONFIG_DIR and stamps keys", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const homePath = "~/.claude-work";
      const resolved = path.resolve(NodeOS.homedir(), ".claude-work");
      const inherited = path.resolve("/tmp/claude-inherited");
      const env = { CLAUDE_CONFIG_DIR: inherited };

      expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
      expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
      expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
      expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
        `claude\0${resolved}\0`,
      );
      expect(yield* resolveClaudeHomePath({ homePath: "" }, env)).toBe(inherited);
      expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, env)).toBe(
        `claude:home:${inherited}`,
      );
      expect(yield* resolveClaudeHomePath({ homePath }, env)).toBe(resolved);
    }),
  );

  it.effect("handles Windows mixed-case profile and isolates inherited OAuth tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = path.resolve(yield* fs.makeTempDirectoryScoped());
      const env = { UserProfile: home, HOME: path.join(home, "other") };
      const directory = path.join(home, ".claude");
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(
        path.join(directory, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "profile" } }),
      );
      expect(yield* resolveClaudeHomePath({ homePath: "" }, env)).toBe(directory);
      expect(
        (yield* mergeClaudeProcessEnvironment({ homePath: "", enabled: true }, undefined, env))
          .CLAUDE_CODE_ENTRYPOINT,
      ).toBe("profile");
      const pinned = yield* makeClaudeEnvironment(
        { homePath: "~/account" },
        { ...env, Claude_Config_Dir: home },
      );
      expect(pinned.CLAUDE_CONFIG_DIR).toBe(path.join(home, "account"));
      expect(pinned.Claude_Config_Dir).toBeUndefined();

      const host = { Claude_Code_OAuth_Token: "host", ANTHROPIC_API_KEY: "gateway" };
      const settings = { homePath: "", enabled: true };
      expect(
        (yield* mergeClaudeProcessEnvironment(settings, undefined, host)).CLAUDE_CODE_OAUTH_TOKEN,
      ).toBe("host");
      for (const isolated of [
        yield* mergeClaudeProcessEnvironment({ ...settings, homePath: home }, undefined, host),
        yield* mergeClaudeProcessEnvironment(settings, undefined, host, {
          stateDir: home,
          instanceId: ProviderInstanceId.make("claude-work"),
        }),
        yield* mergeClaudeProcessEnvironment(
          settings,
          [{ name: "Claude_Config_Dir", value: home, sensitive: false }],
          host,
        ),
      ]) {
        expect(isolated.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
        expect(isolated.Claude_Code_OAuth_Token).toBeUndefined();
        expect(isolated.ANTHROPIC_API_KEY).toBe("gateway");
      }
      expect(
        (yield* mergeClaudeProcessEnvironment(
          { ...settings, homePath: home },
          [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "instance", sensitive: false }],
          host,
        )).CLAUDE_CODE_OAUTH_TOKEN,
      ).toBe("instance");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "scrubs launching session flags, respects settings.json, and handles auto-isolation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [{ name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false }];
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({ CLAUDE_CODE_ENTRYPOINT: "che-code", KEEP: "1" });
        yield* fs.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");

        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-state-" });
        const isolatedDir = path.join(stateDir, "accounts", "claude", "claude-work");
        yield* fs.makeDirectory(isolatedDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(isolatedDir, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "isolated-work" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: true },
            undefined,
            {},
            { instanceId: ProviderInstanceId.make("claude-work"), stateDir },
          )).CLAUDE_CODE_ENTRYPOINT,
        ).toBe("isolated-work");
      }),
  );
});

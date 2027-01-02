import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@cheche/shared/HostProcess";

import {
  mergeEnvironmentVariables,
  mergeProviderInstanceEnvironment,
  normalizeProviderEnvironmentKeys,
  omitEnvironmentKeys,
  readEnvironmentValue,
  resolveInAppProviderEnvironment,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

describe("normalizeProviderEnvironmentKeys", () => {
  it("canonicalizes only requested Windows names, preserving explicit overrides and the source", () => {
    const keys = new Set(["USERPROFILE", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_CONTENT"]);
    const env = {
      UserProfile: "profile",
      Xdg_Config_Home: "host",
      XDG_CONFIG_HOME: "instance",
      Opencode_Config_Content: "{}",
      Path: "bin",
    };
    expect(normalizeProviderEnvironmentKeys(env, "linux", keys)).toBe(env);
    expect(normalizeProviderEnvironmentKeys(env, "win32", keys)).toEqual({
      USERPROFILE: "profile",
      XDG_CONFIG_HOME: "instance",
      OPENCODE_CONFIG_CONTENT: "{}",
      Path: "bin",
    });
    expect(env.UserProfile).toBe("profile");
    expect(
      normalizeProviderEnvironmentKeys(
        {
          UserProfile: undefined,
          userprofile: "profile",
          Xdg_Config_Home: "old",
          XDG_CONFIG_HOME: undefined,
        },
        "win32",
        keys,
      ),
    ).toStrictEqual({ USERPROFILE: "profile", XDG_CONFIG_HOME: undefined });
  });
});

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each(["win32", "linux"] as const)(
    "keeps a provider's session directory in the selected account when home is listed last on %s",
    (platform) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = path.resolve("instance-home");
        const variable = platform === "win32" ? "UserProfile" : "HOME";
        const env = yield* mergeProviderInstanceEnvironment(
          [
            { name: "PI_CODING_AGENT_DIR", value: "~/sessions", sensitive: false },
            { name: "XDG_CACHE_HOME", value: "~/provider-cache", sensitive: false },
            { name: variable, value: path.resolve("earlier"), sensitive: false },
            { name: variable, value: home, sensitive: false },
          ],
          { HOME: "/inherited", USERPROFILE: "/inherited" },
        ).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.HomeDirectory, path.resolve("other")),
        );
        expect(env.PI_CODING_AGENT_DIR).toBe(path.join(home, "sessions"));
        expect(env.XDG_CACHE_HOME).toBe(path.join(home, "provider-cache"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("expands configured provider homes set to ~/.account", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const value = "~/.account";
      const tail = ".account";
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "GROK_HOME", value, sensitive: false },
          { name: "PI_CODING_AGENT_DIR", value, sensitive: false },
          { name: "OPENCODE_CONFIG_DIR", value, sensitive: false },
          { name: "XDG_DATA_HOME", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        GROK_HOME: path.join("/home/ada", tail),
        PI_CODING_AGENT_DIR: path.join("/home/ada", tail),
        OPENCODE_CONFIG_DIR: path.join("/home/ada", tail),
        XDG_DATA_HOME: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect(
    "overrides inherited environment values, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  const appDir = "/tmp/.mount_Che-CodXXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
  ])(
    "drops the AppImage runtime from the inherited environment $label",
    ({ environment, libraryPath, keptLibraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/Che-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/Che-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          PATH: ":/usr/bin",
          LD_LIBRARY_PATH: keptLibraryPath,
          XDG_DATA_DIRS: "/usr/share",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.effect("clears adjacent aliases and applies duplicate Windows overrides in order", () =>
    Effect.gen(function* () {
      const host = Object.freeze({ Path: "old", PATH: "also old", path: "other", Keep: "ok" });
      const first = { name: "path", value: "one", sensitive: false };
      expect(yield* mergeProviderInstanceEnvironment([first], host)).toEqual({
        Keep: "ok",
        PATH: "one",
      });
      expect(
        yield* mergeProviderInstanceEnvironment([{ ...first, name: "TEST_SS" }], {
          test_ß: "old",
          TEST_SSH: "keep",
        }),
      ).toEqual({ TEST_SSH: "keep", TEST_SS: "one" });
      const result = yield* mergeProviderInstanceEnvironment(
        [
          first,
          { ...first, name: "kEeP", value: "two" },
          { ...first, name: "PaTh", value: "last" },
        ],
        host,
      );
      expect(Object.entries(result)).toEqual([
        ["KEEP", "two"],
        ["PATH", "last"],
      ]);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Https_Proxy", value: "http://gateway", sensitive: false }],
          { HTTPS_PROXY: "http://mine", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ CODEX_HOME: path.join("/home/ada", "corp") });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        HTTPS_PROXY: "http://gateway",
        NO_PROXY: "localhost,127.0.0.1,::1,[::1]",
        NODE_USE_ENV_PROXY: "1",
        PATH: "/bin",
      });
      expect(yield* merge("linux")).toEqual({
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        PATH: "/bin",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "strips inherited ELECTRON_RUN_AS_NODE, guards loopback NO_PROXY, and honors explicit proxy clears",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(undefined, {
            ELECTRON_RUN_AS_NODE: "1",
            PATH: "/bin",
          }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
        ).toEqual({ PATH: "/bin" });

        expect(
          yield* mergeProviderInstanceEnvironment(
            [{ name: "NO_PROXY", value: "corp.local", sensitive: false }],
            {
              Electron_Run_As_Node: "1",
              HTTP_PROXY: "http://127.0.0.1:7897",
              no_proxy: "stale.local",
            },
          ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
        ).toEqual({
          HTTP_PROXY: "http://127.0.0.1:7897",
          NO_PROXY: "localhost,127.0.0.1,::1,[::1],corp.local",
          NODE_USE_ENV_PROXY: "1",
        });

        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "HTTP_PROXY", value: "", sensitive: false },
              { name: "HTTPS_PROXY", value: "", sensitive: false },
            ],
            {
              HTTP_PROXY: "http://127.0.0.1:7897",
              HTTPS_PROXY: "http://127.0.0.1:7897",
              ALL_PROXY: "http://127.0.0.1:7897",
              NODE_USE_ENV_PROXY: "1",
            },
          ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
        ).toEqual({
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
          NODE_USE_ENV_PROXY: "0",
        });

        expect(
          yield* mergeProviderInstanceEnvironment(
            [{ name: "ALL_PROXY", value: "", sensitive: false }],
            {
              HTTP_PROXY: "http://127.0.0.1:7897",
              HTTPS_PROXY: "http://127.0.0.1:7897",
              ALL_PROXY: "socks5://127.0.0.1:7897",
            },
          ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
        ).toEqual({
          HTTP_PROXY: "http://127.0.0.1:7897",
          HTTPS_PROXY: "http://127.0.0.1:7897",
          ALL_PROXY: "",
          NO_PROXY: "localhost,127.0.0.1,::1,[::1]",
          NODE_USE_ENV_PROXY: "1",
        });
      }),
  );

  it.effect("normalizes scheme-less host:port proxy overrides for Node NODE_USE_ENV_PROXY", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(
          [
            { name: "HTTP_PROXY", value: "127.0.0.1:7897", sensitive: false },
            { name: "HTTPS_PROXY", value: "127.0.0.1:7897", sensitive: false },
          ],
          {},
        ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
      ).toEqual({
        HTTP_PROXY: "http://127.0.0.1:7897",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "localhost,127.0.0.1,::1,[::1]",
        NODE_USE_ENV_PROXY: "1",
      });
    }),
  );

  it.effect("lets instance overrides win over in-app DataHome temp and cache defaults", () =>
    Effect.gen(function* () {
      const env = yield* resolveInAppProviderEnvironment(
        "D:\\Checode",
        [
          { name: "TEMP", value: "C:\\CustomTemp", sensitive: false },
          { name: "NPM_CONFIG_CACHE", value: "F:\\CustomNpm", sensitive: false },
        ],
        {
          ELECTRON_RUN_AS_NODE: "1",
          TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
          TMPDIR: "E:\\Dev\\tmp",
          NPM_CONFIG_CACHE: "C:\\Users\\dev\\AppData\\Local\\npm-cache",
          Path: "C:\\Windows\\System32",
        },
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(env.TEMP).toBe("C:\\CustomTemp");
      expect(env.TMP).toBe("D:\\Checode\\tmp");
      expect(env.TMPDIR).toBe("E:\\Dev\\tmp");
      expect(env.NPM_CONFIG_CACHE).toBe("F:\\CustomNpm");
      expect(env.PATH).toBe("D:\\Checode\\providers\\shims;C:\\Windows\\System32");
    }),
  );
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "appends them after the user's entries",
      path: "/usr/bin",
      expected: "/usr/bin:/home/ada/.local/bin",
    },
    {
      label: "keeps an entry the user already has",
      path: "/home/ada/.local/bin/:/usr/bin",
      expected: "/home/ada/.local/bin/:/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: ":/home/ada/.local/bin" },
    {
      label: "follows the instance's HOME, where its installer writes",
      path: "/usr/bin",
      home: "/srv/work",
      expected: "/usr/bin:/srv/work/.local/bin",
    },
  ])("puts vendor CLI install folders on PATH: $label", ({ path, home, expected }) =>
    Effect.gen(function* () {
      const env = home === undefined ? { PATH: path } : { PATH: path, HOME: home };
      expect((yield* withVendorCliInstallPath(env)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("puts each Windows vendor CLI install folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          Path: "C:\\Windows;c:\\users\\ada\\.local\\bin",
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
        }),
      ).toEqual({
        Path: "C:\\Windows;c:\\users\\ada\\.local\\bin;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin",
        USERPROFILE: "C:\\Users\\ada",
        LOCALAPPDATA: "D:\\Local",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("deduplicates duplicate Windows PATH spellings when appending vendor CLI dirs", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          PATH: "C:\\Windows",
          Path: "C:\\Stale",
          USERPROFILE: "C:\\Users\\ada",
        }),
      ).toEqual({
        PATH: "C:\\Windows;C:\\Users\\ada\\.local\\bin;C:\\Users\\ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin;C:\\Users\\ada\\AppData\\Local\\agy\\bin",
        USERPROFILE: "C:\\Users\\ada",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});

describe("mergeEnvironmentVariables / readEnvironmentValue / omitEnvironmentKeys", () => {
  it("handles Windows case-insensitive merges, reads, and removals while preserving exact POSIX keys", () => {
    const base = {
      SystemDrive: "C:",
      gh_token: "old",
      npm_config_cache: "C:\\old-cache",
    };
    expect(readEnvironmentValue(base, "GH_TOKEN", "win32")).toBe("old");
    expect(readEnvironmentValue(base, "GH_TOKEN", "linux")).toBeUndefined();

    expect(
      mergeEnvironmentVariables(base, { GH_TOKEN: "new", NPM_CONFIG_CACHE: undefined }, "win32"),
    ).toEqual({
      SystemDrive: "C:",
      GH_TOKEN: "new",
    });

    const overrides = {
      GH_TOKEN: "stale",
      Gh_Token: "",
      Npm_Config_Cache: "stale",
      NPM_CONFIG_CACHE: undefined,
    };
    expect(mergeEnvironmentVariables(base, overrides, "win32")).toEqual({
      SystemDrive: "C:",
      Gh_Token: "",
    });
    expect(mergeEnvironmentVariables(base, overrides, "linux")).toEqual({
      ...base,
      GH_TOKEN: "stale",
      Gh_Token: "",
      Npm_Config_Cache: "stale",
    });

    expect(
      omitEnvironmentKeys(
        { SystemDrive: "C:", opencode_password: "secret", OPENCODE_CONFIG_CONTENT: "{}" },
        new Set(["OPENCODE_PASSWORD", "OPENCODE_CONFIG_CONTENT"]),
        "win32",
      ),
    ).toEqual({ SystemDrive: "C:" });
  });
});

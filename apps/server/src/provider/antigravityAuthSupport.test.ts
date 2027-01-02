import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  type AntigravityProfile,
  antigravityLoginResponse,
  antigravityUsageEnvironment,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
} from "./antigravityAuthSupport.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code" +
  "&client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F" +
  "&state=test-opaque-state&code_challenge=test-challenge&code_challenge_method=S256";
const authLine = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`;
const encode = (text: string) => new TextEncoder().encode(text);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity process environment", () => {
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/che/userdata/providers/antigravity/profile",
    acpDirectory: "/che/userdata/providers/antigravity/profile/antigravity-acp",
    tokenPath: "/che/userdata/providers/antigravity/profile/antigravity-acp/acp_token.json",
    browserCommand: "managed-browser-helper",
  };

  it("isolates `agy acp` without mutating the base env or leaking ambient API keys", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ACP_CCPA_PROJECT: "do-not-use-consumer-project",
      AGY_ACP_ENABLE_OAUTH: "1",
      GEMINI_HOME: "/shared-gemini-home",
      gemini_home: "/alias-shared-home",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      agy_cli_disable_auto_update: "0",
      BROWSER: "open-real-browser",
      browser: "another-real-browser",
      ELECTRON_RUN_AS_NODE: "1",
      CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_stale",
      chrome_crashpad_pipe_name: "\\\\.\\pipe\\crashpad_stale_alias",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: "/project",
      baseEnv,
    });
    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/usr/bin/agy",
      args: ["acp", "--gemini-dir", profile.geminiHome, "--app-data-dir", "antigravity-acp"],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        GEMINI_HOME: profile.geminiHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
      },
    });
    expect(
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile: { ...profile, needsElectronRunAsNode: true },
        cwd: "/project",
        baseEnv,
      }).env?.ELECTRON_RUN_AS_NODE,
    ).toBe("1");
  });

  it("isolates usage probe env and forwards only proxy names through WSLENV", () => {
    const linux = antigravityUsageEnvironment(
      {
        PATH: "/usr/bin",
        HTTP_PROXY: "http://127.0.0.1:7897",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
        GEMINI_HOME: "/shared-gemini",
      },
      "/acct-2/usage-home",
      undefined,
      "linux",
    );
    expect(linux).toEqual({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7897",
      HOME: "/acct-2/usage-home",
      USERPROFILE: "/acct-2/usage-home",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });

    const host = {
      WslEnv: "KEEP/p:HTTP_PROXY/u",
      HTTP_PROXY: "http://proxy.invalid",
      https_proxy: "http://secure-proxy.invalid",
      No_Proxy: "localhost",
      UserProfile: "other",
      GEMINI_API_KEY: "ignored",
    };
    const win = antigravityUsageEnvironment(host, "private", undefined, "win32");
    expect(win.WSLENV).toBe("KEEP/p:HTTP_PROXY/u:HTTPS_PROXY/u:NO_PROXY/u");
    expect(win.HTTPS_PROXY).toBe(host.https_proxy);
    expect(win).not.toHaveProperty("UserProfile");
    expect(win).not.toHaveProperty("GEMINI_API_KEY");
    expect(host.WslEnv).toBe("KEEP/p:HTTP_PROXY/u");
  });

  it("passes only the configured auth method's credential and keeps GCP pair out of env", () => {
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile,
        cwd: "/project",
        baseEnv: { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" },
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();
    for (const env of [geminiKey, vertexKey, business]) expect(env.SSH_CONNECTION).toBeUndefined();
    expect(
      spawnFor({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" })
        .SSH_CONNECTION,
    ).toBe("127.0.0.1 0 127.0.0.1 0");
  });
});

describe("Antigravity authorization URLs and code sign-in", () => {
  it.effect(
    "rejects other origins, ambiguous state, and non-loopback redirects without leaking secrets",
    () =>
      Effect.gen(function* () {
        for (const invalidUrl of [
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/v2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", "opaque%0astate"),
          authorizationUrl.replace("127.0.0.1", "localhost"),
          authorizationUrl.replace("46353", "80"),
          authorizationUrl.replace("46353%2F", "46353%2Fother"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ]) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          const serialized = encodeUnknownJson(result.failure);
          expect(serialized).not.toContain("test-opaque-state");
          expect(serialized).not.toContain("secret-code");
          expect(serialized).not.toContain(invalidUrl);
        }
      }),
  );

  it.effect("accepts the agy CLI's code link and only a valid code or callback page", () =>
    Effect.gen(function* () {
      const loginUrl =
        "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";
      const pending = yield* parseAntigravityAuthorizationUrl(loginUrl, "code");
      expect(pending.redirectUri).toBe("https://antigravity.google/oauth-callback");
      expect(
        Result.isFailure(
          yield* parseAntigravityAuthorizationUrl(
            loginUrl.replace("antigravity.google", "evil.example"),
            "code",
          ).pipe(Effect.result),
        ),
      ).toBe(true);
      expect(
        Result.isFailure(yield* parseAntigravityAuthorizationUrl(loginUrl).pipe(Effect.result)),
      ).toBe(true);

      const page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
      expect(antigravityLoginResponse(pending, " 4/0Ab-code_1.x~ ")).toBe("4/0Ab-code_1.x~");
      expect(antigravityLoginResponse(pending, page)).toBe(page);
      for (const invalid of [
        "",
        "4/0Ab code",
        page.replace("login-state", "other-state"),
        page.replace("antigravity.google", "evil.example"),
        `${page}&code=again`,
      ]) {
        expect(antigravityLoginResponse(pending, invalid)).toBeUndefined();
      }
    }),
  );

  it("recognizes CLI 1.5 headless sign-in errors", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        AcpErrors.AcpRequestError.internalError(
          "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.",
        ),
      ),
    ).toBe(true);
  });
});

describe("Antigravity stdout and stderr compatibility", () => {
  it.effect(
    "strips fragmented login lines without changing JSON bytes and redacts unexpected sign-in",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const jsonBefore = '{"jsonrpc":"2.0","id":1,"result":{}}\r\n';
        const jsonAfter = '{"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n';
        const chunks = [
          encode(`${jsonBefore}${ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(0, 7)}`),
          encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(7)),
          encode(authorizationUrl.slice(0, 40)),
          encode(`${authorizationUrl.slice(40)}\r`),
          encode(`\n${jsonAfter}`),
        ];
        const result = yield* makeAntigravityStdoutTransform({
          onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
        })(Stream.fromIterable(chunks)).pipe(Stream.decodeText(), Stream.mkString);
        expect(result).toBe(`${jsonBefore}${jsonAfter}`);
        expect(urls).toEqual([authorizationUrl]);

        const failure = yield* makeAntigravityStdoutTransform()(Stream.make(encode(authLine))).pipe(
          Stream.runDrain,
          Effect.result,
        );
        expect(Result.isFailure(failure)).toBe(true);
        if (Result.isFailure(failure)) {
          expect(failure.failure).toMatchObject({
            _tag: "AcpTransportError",
            detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          });
          expect(encodeUnknownJson(failure.failure)).not.toContain("test-opaque-state");
        }
      }),
  );

  it.effect("rejects unexpected stderr sign-in and forwards fragmented browser markers", () =>
    Effect.gen(function* () {
      const error = yield* makeAntigravityStderrHandler()(authLine).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);

      const urls: string[] = [];
      const markerLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });
      yield* handleStderr(`native log\n${markerLine.slice(0, 12)}`);
      yield* handleStderr(markerLine.slice(12, 70));
      yield* handleStderr(`${markerLine.slice(70)}another native log\n`);
      expect(urls).toEqual([authorizationUrl]);
    }),
  );
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  const prepareSpawn = Effect.fn(function* (
    bundles: ReadonlyArray<string>,
    baseEnv: NodeJS.ProcessEnv = {},
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const profile = yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath: process.execPath,
      platform: "linux",
      baseEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (candidate) => Effect.succeed(bundles.includes(candidate)),
      }),
    );
    return buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: directory,
      baseEnv,
    }).env;
  });

  // A Windows Node path cannot preflight the browser helper as a POSIX host.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "prefers absolute Nix CA bundles over system bundles on Linux",
    () =>
      Effect.gen(function* () {
        const system = ["/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        const nix = "/nix/store/nss-cacert/etc/ssl/certs/ca-bundle.crt";
        expect((yield* prepareSpawn(system))?.SSL_CERT_FILE).toBe(system[0]);
        expect(
          (yield* prepareSpawn([nix, ...system], { NIX_SSL_CERT_FILE: nix }))?.SSL_CERT_FILE,
        ).toBe(nix);
        expect(
          (yield* prepareSpawn(["certs/local.pem", ...system], {
            NIX_SSL_CERT_FILE: "certs/local.pem",
          }))?.SSL_CERT_FILE,
        ).toBe(system[0]);
        expect((yield* prepareSpawn([]))?.SSL_CERT_FILE).toBeUndefined();
      }),
  );

  it.effect(
    "uses installed Node in standalone builds and keeps private dirs and token intact",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const profile = yield* prepareAntigravityProfile({
          profileDirectory: path.join(dir, "profile"),
          baseEnv: { PATH: path.dirname(process.execPath) },
        });
        expect(profile.browserCommand).not.toContain("/packaged/che");
        expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
          expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
        }
        yield* fs.writeFileString(profile.tokenPath, "synthetic-token-fixture");
        yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
        expect(yield* fs.readFileString(profile.tokenPath)).toBe("synthetic-token-fixture");
      }).pipe(
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.ExecutablePath, "/packaged/che"),
      ),
  );

  it.effect("generates config/skills.json without overwriting custom user configs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(dir, "home");
      const profileDir = path.join(dir, "profile");
      const configSkills = path.join(userHome, ".gemini", "config", "skills");
      const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
      const profileSkillsJson = path.join(profileDir, "config", "skills.json");
      yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome });
      expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
        entries: [{ path: configSkills }],
      });

      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      const customConfig = JSON.stringify({
        inherits: [{ path: userSkillsJson, include_only: ["safe"] }],
      });
      yield* fs.writeFileString(profileSkillsJson, customConfig);
      yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome });
      expect(yield* fs.readFileString(profileSkillsJson)).toBe(customConfig);

      yield* fs.remove(profileSkillsJson);
      yield* fs.remove(path.join(userHome, ".gemini"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome });
      expect(yield* fs.exists(profileSkillsJson)).toBe(false);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "migrates legacy skill links safely without mutating user files or symlinked external dirs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(dir, "home");
        const profileDir = path.join(dir, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
        const profileSkillsJson = path.join(profileDir, "config", "skills.json");
        const configLink = path.join(profileDir, "config", "skills");
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.writeFileString(userSkillsJson, '{"entries":[{"path":"/shared"}]}');
        yield* fs.makeDirectory(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(configSkills, configLink);
        yield* fs.symlink(userSkillsJson, profileSkillsJson);

        yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (oldPath, newPath) =>
              newPath === profileSkillsJson
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                    }),
                  )
                : fs.rename(oldPath, newPath),
          }),
        );
        expect(yield* fs.readLink(profileSkillsJson)).toBe(userSkillsJson);

        yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome });
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: configSkills }],
        });
        expect(yield* fs.readFileString(userSkillsJson)).toBe('{"entries":[{"path":"/shared"}]}');

        const external = path.join(dir, "external");
        yield* fs.makeDirectory(external);
        yield* fs.remove(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(external, path.dirname(configLink));
        yield* prepareAntigravityProfile({ profileDirectory: profileDir, userHome });
        expect(yield* fs.readDirectory(external)).toEqual([]);
      }),
  );

  it.effect("copies global rule files on Windows and preserves the profile's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(dir, "home");
      const profileDir = path.join(dir, "profile");
      const userGemini = path.join(userHome, ".gemini");
      const prepare = prepareAntigravityProfile({
        profileDirectory: profileDir,
        userHome,
        platform: "win32",
      });
      yield* fs.makeDirectory(path.join(userGemini, "config"), { recursive: true });
      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* prepare;
      expect(yield* fs.readFileString(path.join(profileDir, "AGENTS.md"))).toBe(
        "global agents rule",
      );
      expect(yield* fs.readFileString(path.join(profileDir, "GEMINI.md"))).toBe(
        "global gemini rule",
      );

      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
      yield* fs.remove(path.join(userGemini, "GEMINI.md"));
      yield* prepare;
      expect(yield* fs.readFileString(path.join(profileDir, "AGENTS.md"))).toBe(
        "edited agents rule",
      );
      expect(yield* fs.exists(path.join(profileDir, "GEMINI.md"))).toBe(false);

      yield* fs.writeFileString(path.join(profileDir, "GEMINI.md"), "profile's own rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* prepare;
      expect(yield* fs.readFileString(path.join(profileDir, "GEMINI.md"))).toBe(
        "profile's own rule",
      );
    }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: dir,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: dir });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );

  it.effect(
    "serializes concurrent Windows profile updates and deduplicates browser preflight within TTL",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(dir, "home");
        const profileDir = path.join(dir, "profile");
        yield* fs.makeDirectory(path.join(userHome, ".gemini", "config"), { recursive: true });
        yield* fs.writeFileString(path.join(userHome, ".gemini", "AGENTS.md"), "shared rule");

        let preflightSpawns = 0;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const output = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"https://example.invalid/che-antigravity-browser-preflight"\n`;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            preflightSpawns += 1;
            if (preflightSpawns === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make(output)),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const prepareOnce = prepareAntigravityProfile({
          profileDirectory: profileDir,
          userHome,
          platform: "win32",
          runtimeExecutablePath: "node.exe",
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const burst = yield* Effect.forEach(Array.from({ length: 20 }), () =>
          prepareOnce.pipe(Effect.forkChild({ startImmediately: true })),
        );
        yield* Deferred.await(started);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.joinAll(burst);
        expect(preflightSpawns).toBe(1);

        yield* prepareOnce;
        expect(preflightSpawns).toBe(1);

        yield* TestClock.adjust("61 seconds");
        yield* prepareOnce;
        expect(preflightSpawns).toBe(2);
      }),
  );
});

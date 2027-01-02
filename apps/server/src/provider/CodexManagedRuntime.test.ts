// @effect-diagnostics nodeBuiltinImport:off - resolves this entrypoint for the token helper subprocess.
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import { CodexSettings, EnvironmentId, ProviderInstanceId } from "@cheche/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexManagedRuntime } from "./CodexManagedRuntime.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import { TOKEN_RENEWAL_MARGIN_MS } from "./CodexManagedTokenProtocol.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";
import { codexAppServerArgs } from "./codexLaunchArgs.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeSync(CodexSettings);
const decodeCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])),
);

it.live.each(["primary", "additional"] as const)(
  "managed Codex %s account isolates home state and renews owned tokens via helper",
  (account) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make(
        account === "primary" ? "codex" : "codex-personal",
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "codex-shared-home-" });
      yield* fs.writeFileString(path.join(sharedHome, "auth.json"), "native-auth-unchanged");
      yield* fs.writeFileString(path.join(sharedHome, "config.toml"), "# shared config\n");

      let renewals = 0;
      let leases = 0;
      const executable = {
        executablePath: "/isolated/tools/codex/0.156.1/bin/codex",
        managedVersionDirectory: "/isolated/tools/codex/0.156.1",
        source: "managed" as const,
        version: "0.156.1",
      };
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          assert.isTrue(
            [
              "https://auth.openai.com/.well-known/openid-configuration",
              "https://auth.openai.com/revoke",
              "https://auth.openai.com/api/accounts/oauth/token",
            ].includes(request.url),
          );
          if (request.url.endsWith("/token")) {
            renewals++;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                access_token: "renewed-access",
                refresh_token: "renewed-refresh",
                token_type: "Bearer",
                expires_in: 3600,
                scope: "chatgpt.tokens.use.direct",
              }),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/revoke")
              ? new Response(null, { status: 200 })
              : Response.json({
                  issuer: "https://auth.openai.com",
                  authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                  token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                  jwks_uri: "https://auth.openai.com/jwks",
                  revocation_endpoint: "https://auth.openai.com/revoke",
                }),
          );
        }),
      );
      const baseInstallation = yield* CodexInstallation.makeCodexInstallation({
        baseDir: config.baseDir,
        validate: () => Effect.void,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ModelManifest.layerTest, Layer.succeed(HttpClient.HttpClient, http)),
        ),
      );
      const installation = CodexInstallation.CodexInstallation.of({
        ...baseInstallation,
        resolve: () => Effect.succeed(executable),
        acquire: () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              leases++;
              return executable;
            }),
            () =>
              Effect.sync(() => {
                leases--;
              }),
          ),
      });

      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeJson({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: (yield* Clock.currentTimeMillis) + 3_600_000,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: null,
        });
        yield* store.set(new TextEncoder().encode(json));

        const hostEnv = yield* HostProcess.Environment;
        const ambient = {
          CODEX_HOME: "/user/.codex",
          ACCESS_TOKEN: "ambient-bearer",
          CHECODE_HOME: path.join(sharedHome, "wrong-server-home"),
          OPENAI_API_KEY: "dummy-global-key",
          OPENAI_BASE_URL: "https://user-proxy.test",
          CHECODE_CODEX_LAUNCH_ARGS: "--config model_provider=global-proxy",
          ...((yield* HostProcess.Platform) === "win32"
            ? {
                Access_Token: "ambient-bearer",
                openai_base_url: "https://mixed-case.test",
                checode_codex_launch_args: "--profile wrong",
              }
            : {}),
          PATH: hostEnv.PATH,
          SystemRoot: hostEnv.SystemRoot,
        };
        const runtime = yield* makeCodexManagedRuntime({
          instanceId,
          enabled: true,
          config: decodeSettings({ setupMode: "managed", homePath: sharedHome }),
          environment: ambient,
        });

        yield* Effect.gen(function* () {
          const effective = yield* runtime.resolve;
          assert.strictEqual(leases, 1);
          assert.strictEqual(effective.config.binaryPath, executable.executablePath);
          assert.notStrictEqual(effective.config.homePath, ambient.CODEX_HOME);
          if (account === "primary") {
            assert.isUndefined(effective.environment.CODEX_SQLITE_HOME);
            assert.equal(effective.config.homePath, sharedHome);
            assert.equal(runtime.homeLayout.mode, "direct");
          } else {
            assert.equal(effective.environment.CODEX_SQLITE_HOME, sharedHome);
            assert.include(effective.config.homePath, instanceId);
            assert.equal(runtime.homeLayout.mode, "authOverlay");
            assert.equal(
              yield* fs.realPath(path.join(effective.config.homePath, "sessions")),
              yield* fs.realPath(path.join(sharedHome, "sessions")),
            );
            assert.isFalse(yield* fs.exists(path.join(effective.config.homePath, "auth.json")));
          }
          for (const key of [
            "ACCESS_TOKEN",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "CHECODE_CODEX_LAUNCH_ARGS",
            "openai_base_url",
            "checode_codex_launch_args",
          ]) {
            assert.isUndefined(effective.environment[key]);
          }
          const args = codexAppServerArgs(effective.config.launchArgs);
          const provider = args.find((arg) =>
            arg.startsWith("model_providers.openai_token_sharing="),
          )!;
          assert.include(provider, 'base_url="https://api.openai.com/v1"');
          assert.notInclude(provider, "env_key");
          const refreshIntervalMs = Number(/refresh_interval_ms=(\d+)/u.exec(provider)?.[1]);
          // regression: #33701 / #45656 0 caches the launch token forever.
          assert.isAbove(refreshIntervalMs, 0);
          assert.isAtMost(refreshIntervalMs, 60_000);
          assert.isBelow(refreshIntervalMs, TOKEN_RENEWAL_MARGIN_MS);

          // regression: #16132 Codex fetches renewed tokens through this helper at runtime.
          if (account === "primary") {
            const commandMatch = /auth=\{command=(.*),args=(\[.*\]),timeout_ms=/u.exec(provider);
            assert.isNotNull(commandMatch);
            const [command, helperArgs] = decodeCommand(
              `[${commandMatch![1]},${commandMatch![2]}]`,
            );
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const runHelper = Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make(command, helperArgs, {
                  extendEnv: false,
                  env: effective.environment,
                }),
              );
              const [stdout, stderr, code] = yield* Effect.all(
                [
                  child.stdout.pipe(Stream.decodeText(), Stream.mkString),
                  child.stderr.pipe(Stream.decodeText(), Stream.mkString),
                  child.exitCode,
                ],
                { concurrency: "unbounded" },
              );
              return { stdout, stderr, code: Number(code) };
            }).pipe(Effect.scoped);

            assert.deepEqual(yield* runHelper, {
              stdout: "dummy-owned-access",
              stderr: "",
              code: 0,
            });
            const saved = Option.getOrThrow(yield* runtime.auth.read);
            const nearExpiry = yield* encodeJson({
              ...saved,
              expiresAt: (yield* Clock.currentTimeMillis) + 120_000,
            });
            yield* store.set(new TextEncoder().encode(nearExpiry));
            assert.deepEqual(yield* runHelper, { stdout: "renewed-access", stderr: "", code: 0 });
            assert.equal(renewals, 1);
            assert.equal(
              Option.getOrThrow(yield* runtime.auth.read).refreshToken,
              "renewed-refresh",
            );
            assert.equal((yield* runtime.resolve).revision, effective.revision);
            const replaced = yield* encodeJson({ ...saved, subject: "replacement-user" });
            yield* store.set(new TextEncoder().encode(replaced));
            const refused = yield* runHelper;
            assert.equal(refused.code, 1);
            assert.equal(refused.stdout, "");
            assert.isFalse(yield* fs.exists(ambient.CHECODE_HOME));
          }

          for (const secret of ["dummy-owned-access", "dummy-refresh", "ambient-bearer"]) {
            assert.notInclude(effective.config.launchArgs, secret);
            assert.notInclude(JSON.stringify(effective.environment), secret);
          }
        }).pipe(Effect.scoped);

        assert.strictEqual(leases, 0);
        yield* runtime.auth.controller.logout(Effect.void);
        assert.equal(
          yield* fs.readFileString(path.join(sharedHome, "auth.json")),
          "native-auth-unchanged",
        );
      }).pipe(
        Effect.provide(
          (() => {
            const sharedLayer = Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(
                  EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
                ),
              }),
              Layer.succeed(HttpClient.HttpClient, http),
            );
            return Layer.mergeAll(
              CodexManagedTokenBroker.layer.pipe(Layer.provideMerge(sharedLayer)),
              Layer.succeed(HostProcess.Arguments, [
                process.execPath,
                NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
              ]),
              Layer.succeed(CodexInstallation.CodexInstallation, installation),
            );
          })(),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "che-managed-runtime-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

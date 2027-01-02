// @effect-diagnostics nodeBuiltinImport:off -- The fixture isolates os.tmpdir/userInfo across synthetic platforms.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { WindowsPathRegistry, type WindowsPathReader } from "@cheche/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

const osModule = NodeModule.createRequire(import.meta.url)("node:os") as {
  userInfo: typeof NodeOS.userInfo;
};

const textEncoder = new TextEncoder();
const cacheCodec = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Number,
    key: Schema.String,
    environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    fromUserShell: Schema.optionalKey(Schema.Boolean),
  }),
);
const encodeCache = Schema.encodeSync(cacheCodec);
const decodeCache = Schema.decodeUnknownEffect(cacheCodec);

const envOutput = (values: Readonly<Record<string, string>>): string =>
  Object.entries(values)
    .flatMap(([name, value]) => [
      `__CHECODE_ENV_${name}_START__`,
      value,
      `__CHECODE_ENV_${name}_END__`,
    ])
    .join("\n");

const makeProcess = (output: string, exitCode = 0): ChildProcessSpawner.ChildProcessHandle => {
  const stdout = output.length === 0 ? Stream.empty : Stream.make(textEncoder.encode(output));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout,
    stderr: Stream.empty,
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const runShellEnvironment = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly userShell?: string;
  readonly windowsPath?: WindowsPathReader;
  readonly stateDir?: string;
  readonly use?: (
    service: DesktopShellEnvironment.DesktopShellEnvironment["Service"],
  ) => Effect.Effect<boolean, never, Scope.Scope>;
  readonly handler: (
    command: ChildProcess.Command,
  ) => string | { output: string; exitCode: number };
  readonly processSpawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
}) => {
  const temporaryDirectory = NodeOS.tmpdir();
  const layerEnvironment = Layer.effect(
    DesktopEnvironment.DesktopEnvironment,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir =
        input.stateDir ?? (yield* fs.makeTempDirectoryScoped({ directory: temporaryDirectory }));
      return DesktopEnvironment.DesktopEnvironment.of({
        platform: input.platform,
        stateDir,
        homeDirectory: "/test-home",
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
    }),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (input.processSpawner) return input.processSpawner.spawn(command);
      const result = input.handler(command);
      return Effect.succeed(
        typeof result === "string"
          ? makeProcess(result)
          : makeProcess(result.output, result.exitCode),
      );
    }),
  );

  const program = Effect.gen(function* () {
    const service = yield* DesktopShellEnvironment.DesktopShellEnvironment;
    if (input.use) return yield* input.use(service);
    return yield* service.awaitDiscovery;
  }).pipe(
    Effect.provide(
      DesktopShellEnvironment.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerEnvironment,
            NodeServices.layer,
            layerSpawner,
            Layer.succeed(WindowsPathRegistry, input.windowsPath),
          ),
        ),
      ),
    ),
  );

  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const originalUserInfo = osModule.userInfo;
      const syntheticUserInfo = {
        ...originalUserInfo(),
        shell: input.userShell ?? null,
      };
      osModule.userInfo = (() => syntheticUserInfo) as typeof NodeOS.userInfo;
      NodeModule.syncBuiltinESMExports();
      return originalUserInfo;
    }),
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const previous = process.env;
          process.env = input.env;
          return previous;
        }),
        () => program,
        (previous) =>
          Effect.sync(() => {
            process.env = previous;
          }),
      ),
    (originalUserInfo) =>
      Effect.sync(() => {
        osModule.userInfo = originalUserInfo;
        NodeModule.syncBuiltinESMExports();
      }),
  );
};

describe("DesktopShellEnvironment", () => {
  it.effect("keeps AppImage mounts out of cached and discovered PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const cachePath = `${stateDir}/shell-environment-cache.json`;
      const retainedPath = "/tmp/tools:/tmp/.mount_Other123/usr/bin:/opt/che.AppDir-backup/bin";
      const env: NodeJS.ProcessEnv = {
        APPDIR: "/opt/che.AppDir/",
        SHELL: "/bin/bash",
        PATH: `/tmp/.mount_Che-Codold123/usr/bin:/launcher/bin:/opt/che.AppDir/usr/bin:${retainedPath}`,
      };
      yield* fs.writeFileString(
        cachePath,
        encodeCache({
          version: 1,
          key: JSON.stringify(["linux", "/test-home", "/bin/bash", ""]),
          environment: {
            PATH: "/cached/bin:/tmp/.mount_Che-Codcache1/usr/bin",
            __MISE_DIFF: "cached-mise",
          },
        }),
      );
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const probePath = yield* Deferred.make<string | undefined>();
      yield* runShellEnvironment({
        env,
        platform: "linux",
        stateDir,
        handler: () => "",
        processSpawner: ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const path =
              command._tag === "StandardCommand" && typeof command.options.env?.PATH === "string"
                ? command.options.env.PATH
                : undefined;
            yield* Deferred.succeed(probePath, path);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return makeProcess(
              envOutput({
                PATH: `/fresh/bin:/tmp/.mount_Che-Codprobe1/usr/bin:${path}`,
                __MISE_DIFF: "fresh-mise",
              }),
            );
          }),
        ),
        use: (service) =>
          Effect.gen(function* () {
            yield* service.installIntoProcess;
            assert.equal(env.PATH, `/cached/bin:/launcher/bin:${retainedPath}`);
            assert.equal(env.__MISE_DIFF, "cached-mise");
            yield* Deferred.await(started);
            assert.equal(yield* Deferred.await(probePath), `/launcher/bin:${retainedPath}`);
            yield* Deferred.succeed(release, undefined);
            yield* service.awaitDiscovery;
            assert.equal(env.PATH, `/fresh/bin:/launcher/bin:${retainedPath}`);
            assert.equal(env.__MISE_DIFF, "fresh-mise");
            return true;
          }),
      });
      const cached = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
      assert.equal(cached.environment.PATH, env.PATH);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached paths immediately and streams fresh discovery without keeping removed vars",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        yield* runShellEnvironment({
          env: { SHELL: "/bin/zsh", PATH: "/usr/bin" },
          stateDir,
          platform: "darwin",
          handler: () =>
            envOutput({
              PATH: "/old/bin:/usr/bin",
              __MISE_DIFF: "old-mise",
              SSH_AUTH_SOCK: "/old-session.sock",
              JAVA_HOME: "/old/java",
              PNPM_HOME: "/old/pnpm",
              SSL_CERT_FILE: "/old/cert.pem",
            }),
        });
        const cachePath = `${stateDir}/shell-environment-cache.json`;
        const cached = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
        assert.isTrue(cached.fromUserShell);
        assert.notProperty(cached.environment, "SSH_AUTH_SOCK");

        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const env: NodeJS.ProcessEnv = {
          SHELL: "/bin/zsh",
          PATH: "/launcher/bin",
          SSH_AUTH_SOCK: "/current-session.sock",
        };
        let calls = 0;
        yield* runShellEnvironment({
          env,
          stateDir,
          platform: "darwin",
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) => {
            calls++;
            const inheritedPath =
              command._tag === "StandardCommand" ? (command.options.env?.PATH ?? "") : "";
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(
                makeProcess(
                  envOutput({ PATH: `/fresh/bin:${inheritedPath}`, __MISE_DIFF: "fresh-mise" }),
                ),
              ),
            );
          }),
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              yield* service.installIntoProcess;
              assert.equal(env.PATH, "/old/bin:/usr/bin:/launcher/bin");
              assert.equal(env.SSH_AUTH_SOCK, "/current-session.sock");
              yield* Deferred.await(started);
              assert.equal(calls, 1);
              yield* Deferred.succeed(release, undefined);
              yield* service.awaitDiscovery;
              assert.equal(env.PATH, "/fresh/bin:/launcher/bin");
              assert.equal(env.__MISE_DIFF, "fresh-mise");
              assert.isUndefined(env.JAVA_HOME);
              assert.isUndefined(env.PNPM_HOME);
              assert.isUndefined(env.SSL_CERT_FILE);
              return true;
            }),
        });
        const refreshed = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
        assert.equal(refreshed.environment.PATH, "/fresh/bin:/launcher/bin");
        assert.notProperty(refreshed.environment, "JAVA_HOME");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores an unusable cache and still starts before discovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${stateDir}/shell-environment-cache.json`, "not json");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
      yield* runShellEnvironment({
        env,
        stateDir,
        platform: "darwin",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(makeProcess(envOutput({ PATH: "/fresh/bin" }))),
          ),
        ),
        use: (service) =>
          Effect.gen(function* () {
            const startup = yield* service.installIntoProcess.pipe(Effect.forkChild);
            yield* Deferred.await(started);
            assert.isDefined(startup.pollUnsafe());
            assert.equal(env.PATH, "/usr/bin");
            yield* Deferred.succeed(release, undefined);
            return yield* service.awaitDiscovery;
          }),
      });
      assert.equal(env.PATH, "/fresh/bin:/usr/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains the last successful cache when the user shell fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const contents = encodeCache({
        version: 1,
        key: '["darwin","/test-home","/opt/homebrew/bin/fish",""]',
        environment: {
          PATH: "/cached/bin",
          JAVA_HOME: "/cached/java",
          PNPM_HOME: "/cached/pnpm",
          NODE_EXTRA_CA_CERTS: "/cached/ca.pem",
          SSL_CERT_FILE: "/cached/cert.pem",
          SSH_AUTH_SOCK: "/stale.sock",
          NODE_OPTIONS: "--bad",
        },
        fromUserShell: true,
      });
      const cachePath = `${stateDir}/shell-environment-cache.json`;
      yield* fs.writeFileString(cachePath, contents);
      const env: NodeJS.ProcessEnv = {
        SHELL: "/opt/homebrew/bin/fish",
        PATH: "/usr/bin",
        JAVA_HOME: "/launcher/java",
        NODE_EXTRA_CA_CERTS: "/launcher/ca.pem",
        SSL_CERT_FILE: "",
        SSH_AUTH_SOCK: "/current.sock",
      };
      yield* runShellEnvironment({
        env,
        stateDir,
        platform: "darwin",
        handler: (command) =>
          command._tag === "StandardCommand" && command.command === "/bin/zsh"
            ? envOutput({ PATH: "/fallback/bin", DO_NOT_TRACK: "1" })
            : { output: "", exitCode: 7 },
      });
      assert.equal(env.PATH, "/cached/bin:/usr/bin:/fallback/bin");
      assert.equal(env.DO_NOT_TRACK, "1");
      assert.equal(env.JAVA_HOME, "/launcher/java");
      assert.equal(env.PNPM_HOME, "/cached/pnpm");
      assert.equal(env.NODE_EXTRA_CA_CERTS, "/launcher/ca.pem");
      assert.equal(env.SSL_CERT_FILE, "");
      assert.equal(env.SSH_AUTH_SOCK, "/current.sock");
      assert.isUndefined(env.NODE_OPTIONS);
      assert.equal(yield* fs.readFileString(cachePath), contents);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects PATH output from a failed shell and tries the next candidate", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/failing", PATH: "/usr/bin" };
      const commands: string[] = [];
      const fromUserShell = yield* runShellEnvironment({
        env,
        platform: "linux",
        userShell: "/usr/local/bin/fish",
        use: (service) =>
          Effect.all([service.awaitDiscovery, service.awaitUserShellDiscovery]).pipe(
            Effect.map(([, answered]) => answered),
          ),
        handler: (command) => {
          if (command._tag !== "StandardCommand") return "";
          commands.push(command.command);
          return command.command === "/bin/failing"
            ? { output: envOutput({ PATH: "/failed/bin" }), exitCode: 7 }
            : envOutput({ PATH: "/home/test/.local/bin:/usr/bin" });
        },
      }).pipe(Effect.provide(Logger.layer([])));
      assert.deepEqual(commands, ["/bin/failing", "/usr/local/bin/fish"]);
      assert.equal(env.PATH, "/home/test/.local/bin:/usr/bin");
      assert.isTrue(fromUserShell);
    }),
  );

  it.effect("hydrates missing CA trust variables from the login shell", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        SSL_CERT_DIR: "/etc/ssl/certs",
      };
      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/opt/zerobrew/bin:/usr/bin",
            SSL_CERT_FILE: "/opt/zerobrew/etc/ca-certificates/cacert.pem",
            SSL_CERT_DIR: "/opt/zerobrew/etc/ca-certificates",
            NODE_EXTRA_CA_CERTS: "/Users/me/corp-root.pem",
          }),
      });
      assert.equal(env.SSL_CERT_FILE, "/opt/zerobrew/etc/ca-certificates/cacert.pem");
      assert.equal(env.SSL_CERT_DIR, "/etc/ssl/certs");
      assert.equal(env.NODE_EXTRA_CA_CERTS, "/Users/me/corp-root.pem");
    }),
  );

  it.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
      yield* runShellEnvironment({
        env,
        platform: "win32",
        handler: (command) =>
          command._tag === "StandardCommand" && command.args.includes("-NoProfile")
            ? envOutput({ PATH: "C:\\Shell\\Bin" })
            : "",
      });
      assert.deepEqual(env, { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" });
    }),
  );

  it.effect("preserves a Path-spelled Windows PATH when restoring a cache without PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        `${stateDir}/shell-environment-cache.json`,
        encodeCache({
          version: 1,
          key: JSON.stringify(["win32", "/test-home", "", ""]),
          environment: { DO_NOT_TRACK: "1" },
        }),
      );
      const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
      const release = yield* Deferred.make<void>();
      yield* runShellEnvironment({
        env,
        platform: "win32",
        stateDir,
        windowsPath: async () => [],
        handler: () => "",
        processSpawner: ChildProcessSpawner.make(() =>
          Deferred.await(release).pipe(
            Effect.as(makeProcess(envOutput({ PATH: "C:\\Windows\\System32" }))),
          ),
        ),
        use: (service) =>
          Effect.gen(function* () {
            yield* service.installIntoProcess;
            assert.equal(env.PATH, "C:\\Windows\\System32");
            assert.isUndefined(env.Path);
            assert.equal(env.DO_NOT_TRACK, "1");
            const replay = yield* Stream.runHead(service.updates);
            assert.isTrue(Option.isSome(replay));
            if (Option.isSome(replay)) {
              assert.equal(replay.value.environment.PATH, "C:\\Windows\\System32");
              assert.equal(replay.value.environment.DO_NOT_TRACK, "1");
            }
            yield* Deferred.succeed(release, undefined);
            return yield* service.awaitDiscovery;
          }),
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Windows profile variables and telemetry opt-outs from the registry without spawning PowerShell",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const userProfile = yield* fs.makeTempDirectoryScoped({ prefix: "che-win-noprofile-" });
        const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32", USERPROFILE: userProfile };
        let spawns = 0;
        const windowsPath: WindowsPathReader = Object.assign(
          async () => [
            { value: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd", expand: false },
            { value: `${userProfile}\\bin`, expand: false },
          ],
          {
            readVariables: async () => ({
              FNM_DIR: { value: `${userProfile}\\AppData\\Roaming\\fnm`, expand: false },
              CHECODE_TELEMETRY_ENABLED: { value: "false", expand: false },
              DO_NOT_TRACK: { value: "1", expand: false },
            }),
          },
        );
        const fromUserShell = yield* runShellEnvironment({
          env,
          platform: "win32",
          windowsPath,
          use: (service) =>
            Effect.all([service.awaitDiscovery, service.awaitUserShellDiscovery]).pipe(
              Effect.map(([prepared, userShell]) => prepared && userShell),
            ),
          handler: () => {
            spawns += 1;
            return "";
          },
        });
        assert.isTrue(fromUserShell);
        assert.equal(spawns, 0);
        assert.include(env.PATH, "C:\\Program Files\\Git\\cmd");
        assert.include(env.PATH, `${userProfile}\\bin`);
        assert.equal(env.FNM_DIR, `${userProfile}\\AppData\\Roaming\\fnm`);
        assert.equal(env.CHECODE_TELEMETRY_ENABLED, "false");
        assert.equal(env.DO_NOT_TRACK, "1");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

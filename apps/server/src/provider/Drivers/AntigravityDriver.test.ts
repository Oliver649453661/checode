import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ProviderInstallState,
  type ServerProvider,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@cheche/provider-core/server/ModelCatalog";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import { knownProviderFailureMessage } from "@cheche/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ModelManifest from "../ModelManifest.ts";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};
const outdatedManagedRuntime: ProviderInstallState = {
  ...noManagedRuntime,
  version: "1.5.18",
  installedVersion: "1.5.17",
  canRemove: true,
};

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly installState?: ProviderInstallState;
    readonly installSteps?: ReadonlyArray<ProviderInstallState>;
    readonly defaultChatModel?: string;
    readonly usageAccess?: Effect.Effect<boolean>;
    readonly signedIn?: boolean;
    readonly usageVersion?: string;
    readonly usageStdout?: string;
  } = {},
) {
  const { usageStdout } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const bundledCatalog = yield* ModelCatalog.ModelCatalog;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-antigravity-driver-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}:${baseEnv.HOME?.trim() || (yield* HostProcess.HomeDirectory)}/.local/bin`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    opts: {
      readonly loginRequired?: boolean;
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        usageStdout === undefined
          ? `if [ "$3" = "usage" ]; then echo 'Error: unexpected argument "usage".' >&2; exit 1; fi`
          : `if [ "$3" = "usage" ]; then printf '%s\\n' ${shellQuote(usageStdout)}; exit 0; fi`,
        ...(opts.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authUrl)}`]
          : []),
        ...(opts.newSessionErrorData === undefined
          ? []
          : [
              `export Che_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(opts.newSessionErrorData))}`,
            ]),
        ...(opts.initialMode === undefined
          ? []
          : [`export Che_ACP_INITIAL_MODE=${shellQuote(opts.initialMode)}`]),
        `export Che_ACP_AGENT_VERSION=${shellQuote(opts.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
  } = {
    selected:
      options.usageVersion === undefined ? first : { ...first, version: options.usageVersion },
    failResolution: false,
  };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    agent: boolean;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const installState = yield* SubscriptionRef.make(options.installState ?? noManagedRuntime);
  const manifestVersion = yield* SubscriptionRef.make<string | null>(
    options.installState?.version ?? null,
  );
  const updateChecked = yield* Deferred.make<void>();
  let updateCheckInvalidations = 0;
  const installSteps = options.installSteps ?? [];
  const baseInstallation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir: root,
    releaseAsset: null,
    updateChecksEnabled: Effect.succeed(false),
  });
  const testInstallation = AntigravityInstallation.AntigravityInstallation.of({
    ...baseInstallation,
    managedDirectory: root,
    supported: true,
    state: SubscriptionRef.get(installState),
    changes:
      installSteps.length > 0
        ? Stream.fromIterable(installSteps)
        : SubscriptionRef.changes(installState),
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    start: Effect.succeed(installSteps[0] ?? noManagedRuntime),
    checkForUpdate: Deferred.succeed(updateChecked, undefined).pipe(Effect.asVoid),
    fetchChannelVersion: SubscriptionRef.get(manifestVersion),
    invalidateUpdateCheck: Effect.sync(() => void (updateCheckInvalidations += 1)),
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      controls.failResolution
        ? Effect.fail(
            new AntigravityInstallation.AntigravityInstallationError({
              operation: "resolve",
              detail: "Fixture resolution failed.",
            }),
          )
        : Effect.succeed(controls.selected),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() => Effect.sync(() => void releases.push(selected.version)));
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* Effect.die(new Error("Unexpected process pipeline."));
      }
      const handle = yield* spawner.spawn(command);
      const envMap = command.options.env ?? {};
      const readEnv = (name: string) => {
        const value = envMap[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(envMap).map((name) => [name, readEnv(name)])),
        profileDirectory: readEnv("GEMINI_HOME"),
        forceFileStorage: readEnv("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(envMap).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        agent: agentExecutables.has(command.command),
        handle,
      });
      return handle;
    }),
  );
  if (options.signedIn) {
    const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(
      tokenPath,
      JSON.stringify({
        token: { access_token: "fixture-token", refresh_token: "fixture-refresh" },
        auth_method: "oauth-personal",
        id_token_email: "person@example.com",
      }),
    );
  }
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: true,
    ...(options.usageAccess !== undefined ? { usageAccess: options.usageAccess } : {}),
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "Che_ACP_ANTIGRAVITY", value: "1" },
      { name: "Che_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(AntigravityInstallation.AntigravityInstallation, testInstallation),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
        Layer.succeed(
          ModelCatalog.ModelCatalog,
          options.defaultChatModel === undefined
            ? bundledCatalog
            : ModelCatalog.ModelCatalog.of({
                ...bundledCatalog,
                current: () =>
                  Effect.succeed({ models: [], defaultChatModel: options.defaultChatModel }),
              }),
        ),
      ),
    ),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die(new Error("Antigravity does not expose model refresh."));
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    installState,
    updateChecked,
    updateCheckInvalidations: () => updateCheckInvalidations,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const backgroundPolicyLayer = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);
const baseServices = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      FetchHttpClient.layer,
      ServerSettings.layerTest(),
      ModelManifest.layerTest,
      IdAllocator.layer,
      McpProviderSessions.layer,
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(backgroundPolicyLayer),
  Layer.provideMerge(baseServices),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable, scrubs credentials, and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.models.map((m) => m.slug)).toEqual(["gemini-test-low", "gemini-test-high"]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.slashCommands.map((c) => c.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);

        h.controls.selected = h.second;
        yield* h.refresh();
        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches.map((l) => l.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);

        const requests = yield* h.readRequests;
        expect(
          requests.filter((r) => r.method === "auth/login").map((r) => r.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests.filter((r) => r.method === "session/new").map((r) => r.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;

        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "che-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((r) => r.method === "initialize")
            .map((r) => r.params?.clientCapabilities),
        ).toEqual([
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "references linked global skills without widening permissions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped();
        const skillSource = path.join(userHome, "dotfiles", "skills", "review");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        yield* fs.makeDirectory(skillSource, { recursive: true });
        yield* fs.writeFileString(path.join(skillSource, "SKILL.md"), "---\nname: review\n---\n");
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.symlink(skillSource, path.join(configSkills, "review"));
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: userHome }] });
        const workspace = yield* fs.makeTempDirectoryScoped();
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });

        for (const runtimeMode of ["full-access", "approval-required"] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const threadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const session = yield* h.instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy,
          });
          yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          expect(
            yield* decodeJson(
              yield* fs.readFileString(path.join(h.profileDirectory, "config", "skills.json")),
            ),
          ).toEqual({ entries: [{ path: configSkills }] });
          expect(
            yield* decodeJson(
              yield* fs.readFileString(
                path.join(h.profileDirectory, "antigravity-acp", "settings.json"),
              ),
            ),
          ).not.toHaveProperty("permissions");
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (r) => r.method === "session/set_config_option" && r.params?.configId === "mode",
              )
              .map((r) => r.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own Che thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "CHECODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "Che_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "Che_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "Che_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "Che_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "che-ag-environment-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          CHECODE_THREAD_ID: threadId,
          Che_ACP_MCP_ENDPOINT: endpoint,
          Che_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          Che_ACP_MCP_NODE: process.execPath,
          Che_ACP_MCP_ENTRYPOINT: h.path.resolve(process.argv[1]!),
        });
        expect(agentLaunches[0]?.environment).toMatchObject({
          CHECODE_THREAD_ID: "thread-antigravity-ambient",
          Che_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refuses to open a session on an incompatible PATH executable",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const old = yield* h.makeExecutable("runtime old", { agentVersion: "1.5.0" });
        h.controls.selected = { ...old, source: "path", version: null };
        const threadId = ThreadId.make("thread-antigravity-old-runtime");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "che-ag-old-runtime-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-antigravity-old-runtime"),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        ).pipe(Effect.flip);
        const message = `Antigravity 1.5.0 does not work with this CheCode release. Update the Antigravity executable at ${old.executablePath} to >=1.5.22 <2, then retry.`;
        expect(knownProviderFailureMessage(error)).toBe(message);
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
        const methods = (yield* h.readRequests).map((r) => r.method);
        expect(methods).toContain("initialize");
        expect(methods).not.toContain("session/new");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "clears account metadata when sign-in is required and keeps prior catalog on resolve failure",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.failResolution = true;
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe("Fixture resolution failed.");
        expect((yield* h.instance.snapshot.getSnapshot).models).toEqual(before.models);

        h.controls.failResolution = false;
        h.controls.selected = h.signedOut;
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "reports outdated managed runtime updates and routes standalone PATH agy through agy update",
    () =>
      Effect.gen(function* () {
        const managed = yield* makeHarness({ installState: outdatedManagedRuntime });
        managed.controls.selected = yield* managed.makeExecutable("1.5.17", {
          agentVersion: "1.5.17",
        });
        yield* managed.refresh();
        expect((yield* managed.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          latestVersion: "1.5.18",
          canUpdate: true,
        });
        yield* SubscriptionRef.set(managed.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.18",
        });
        expect((yield* managed.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe(
          "current",
        );
        yield* managed.instance.invalidateCaches ?? Effect.void;
        expect(managed.updateCheckInvalidations()).toBe(1);
        yield* managed.assertClosed;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-home-" });
        const standalonePath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(standalonePath), { recursive: true });
        yield* fs.writeFileString(standalonePath, "\x7fELF-fake-agy", { mode: 0o755 });
        const realStandalonePath = yield* fs.realPath(standalonePath);
        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...outdatedManagedRuntime,
            installedVersion: "1.5.10",
            version: "1.5.18",
          },
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeUndefined();
        expect(maintenance.update).toMatchObject({
          executable: realStandalonePath,
          args: ["update"],
          command: "agy update",
        });
        expect(Object.hasOwn(maintenance.update?.env ?? {}, "AGY_CLI_DISABLE_AUTO_UPDATE")).toBe(
          true,
        );
        expect(maintenance.update?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps wrapped, Homebrew, read-only, and custom binaryPath installs manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-manual-home-" });
        const wrapperPath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(wrapperPath), { recursive: true });
        yield* fs.writeFileString(wrapperPath, '#!/bin/sh\nexec /opt/agy "$@"\n', { mode: 0o755 });
        const realWrapper = yield* fs.realPath(wrapperPath);
        const brewTarget = path.join(
          fakeHome,
          "opt",
          "homebrew",
          "Cellar",
          "agy",
          "1.5.11",
          "bin",
          "agy",
        );
        yield* fs.makeDirectory(path.dirname(brewTarget), { recursive: true });
        yield* fs.writeFileString(brewTarget, "\x7fELF-brew-agy", { mode: 0o755 });
        const brewLink = path.join(fakeHome, "brew-bin", "agy");
        yield* fs.makeDirectory(path.dirname(brewLink), { recursive: true });
        yield* fs.symlink(brewTarget, brewLink);
        const realBrew = yield* fs.realPath(brewTarget);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: { ...noManagedRuntime, version: "1.5.18" },
        });
        for (const [candidate, expectedPath] of [
          [wrapperPath, realWrapper],
          [brewLink, realBrew],
        ] as const) {
          h.controls.selected = {
            executablePath: candidate,
            source: "path",
            version: "1.5.11",
            managedVersionDirectory: null,
          };
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.versionAdvisory).toMatchObject({
            status: "behind_latest",
            canUpdate: false,
            updateCommand: null,
          });
          expect(snapshot.versionAdvisory?.message).toContain(expectedPath);
          expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        }
        yield* fs.writeFileString(wrapperPath, "\x7fELF-readonly-agy", { mode: 0o555 });
        yield* fs.chmod(wrapperPath, 0o555);
        h.controls.selected = {
          executablePath: wrapperPath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        yield* fs.chmod(wrapperPath, 0o755);

        const custom = yield* makeHarness({
          config: { binaryPath: "/custom/agy" },
          installState: outdatedManagedRuntime,
        });
        yield* custom.instance.snapshot.refresh;
        expect((yield* custom.instance.snapshot.getSnapshot).versionAdvisory).toBeUndefined();
        expect(
          (yield* custom.instance.snapshot.resolveMaintenance()).managedUpdate,
        ).toBeUndefined();
      }),
  );

  for (const finished of [
    { phase: "succeeded", message: null },
    { phase: "failed", message: "The download failed its checksum check." },
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `updates the managed runtime and reports phases: ${finished.phase}`,
      () =>
        Effect.gen(function* () {
          const step = (
            phase: ProviderInstallState["phase"],
            message: string | null,
            downloadedBytes = 0,
          ) => ({
            ...outdatedManagedRuntime,
            operationId: "install-1",
            phase,
            message,
            downloadedBytes,
          });
          const h = yield* makeHarness({
            installState: outdatedManagedRuntime,
            installSteps: [
              step("downloading", "Downloading.", 1),
              step("verifying", "Checking."),
              step(finished.phase, finished.message),
            ],
          });
          const update = (yield* h.instance.snapshot.resolveMaintenance()).managedUpdate;
          if (!update) return yield* Effect.die(new Error("Missing managed update action."));
          const progress: Array<string> = [];
          const exit = yield* update
            .run((m) => Effect.sync(() => void progress.push(m)))
            .pipe(Effect.exit);
          expect(progress).toEqual(["Downloading.", "Checking."]);
          expect(Exit.isSuccess(exit)).toBe(finished.phase === "succeeded");
          if (Exit.isFailure(exit))
            expect(Cause.squash(exit.cause)).toMatchObject({ message: finished.message });
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "reports missing Node.js runtime and never leaks unrecognized agent error details",
    () =>
      Effect.gen(function* () {
        const noNode = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          environment: [{ name: "PATH", value: "/nonexistent-che-node-free-bin" }],
        });
        yield* noNode.instance.snapshot.refresh;
        const missingNode = yield* noNode
          .refresh()
          .pipe(Effect.provideService(HostProcess.IsExecutable, true), Effect.flip);
        expect(missingNode.detail).toContain("requires Node.js");

        const h = yield* makeHarness();
        yield* h.refresh();
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: {
            details: `Traceback\nproxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );
        h.controls.selected = yield* h.makeExecutable("runtime secret", {
          newSessionErrorData: { details: `Token refresh failed for ${secret}` },
        });
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(generic);
        expect(JSON.stringify(yield* h.instance.snapshot.getSnapshot)).not.toContain(
          "sk-secret-123",
        );
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)("removes stale runtime temp directories on create", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
      const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
      const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
      for (const root of [directories.runtimeTemp, legacyRoot]) {
        const orphan = path.join(root, "run-orphan", "_MEI123");
        yield* fs.makeDirectory(orphan, { recursive: true });
        yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
      }
      const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
        baseDir: config.stateDir,
        releaseAsset: null,
        updateChecksEnabled: Effect.succeed(false),
      });
      yield* AntigravityDriver.create({
        instanceId,
        displayName: "Sweep",
        enabled: false,
        config: AntigravityDriver.defaultConfig(),
        environment: [],
      }).pipe(Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation));
      expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
      expect(yield* fs.exists(legacyRoot)).toBe(false);
    }),
  );

  it.effect.skipIf(windowsHost)(
    "discovers thinking levels, resolves runtime 1.3 default alias, and keeps catalog defaults",
    () =>
      Effect.gen(function* () {
        const discovered = yield* makeHarness({
          environment: [
            { name: "Che_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "Che_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL", value: "1" },
          ],
        });
        yield* discovered.refresh();
        const { models } = yield* discovered.instance.snapshot.getSnapshot;
        expect(
          models.find((m) => m.slug === "gemini-test-low")?.capabilities?.optionDescriptors,
        ).toEqual([]);
        expect(
          models.find((m) => m.slug === "gemini-test-high")?.capabilities?.optionDescriptors,
        ).toMatchObject([{ id: "thought_level", currentValue: "medium" }]);
        yield* discovered.assertClosed;

        const alias = yield* makeHarness({ defaultChatModel: "gemini-test-high-high" });
        yield* alias.refresh();
        expect(
          (yield* alias.instance.snapshot.getSnapshot).models
            .filter((m) => m.isDefault || m.aliases !== undefined)
            .map((m) => [m.slug, m.aliases]),
        ).toEqual([["gemini-test-high", [ANTIGRAVITY_DEFAULT_MODEL]]]);
        const aliasBefore = (yield* alias.readRequests).length;
        const aliasThreadId = ThreadId.make("thread-antigravity-default-alias");
        const aliasSelection = {
          instanceId: alias.instance.instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
        };
        const aliasPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* alias.fs.makeTempDirectoryScoped({ prefix: "che-ag-default-" }),
        });
        const aliasSession = yield* alias.instance.orchestrationAdapter.openSession({
          threadId: aliasThreadId,
          providerSessionId: ProviderSessionId.make("provider-session-default-alias"),
          modelSelection: aliasSelection,
          runtimePolicy: aliasPolicy,
        });
        yield* aliasSession.ensureThread({
          threadId: aliasThreadId,
          modelSelection: aliasSelection,
          runtimePolicy: aliasPolicy,
        });
        expect(
          (yield* alias.readRequests)
            .slice(aliasBefore)
            .filter(
              (r) => r.method === "session/set_config_option" && r.params?.configId === "model",
            )
            .map((r) => r.params?.value),
        ).toEqual(["gemini-test-high"]);

        const h = yield* makeHarness({
          environment: [
            { name: "Che_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "Che_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const opt = snapshot.models
            .find((m) => m.slug === slug)
            ?.capabilities?.optionDescriptors?.find((d) => d.id === "thought_level");
          return opt?.type === "select" ? opt.currentValue : undefined;
        };
        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const selection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "che-ag-thought-" }),
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: selection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: selection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: selection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: selection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((e) => e.type === "turn.terminal"),
              Stream.runDrain,
            );
            return (
              providerThread.nativeThreadRef?.nativeId ??
              (yield* Effect.die(new Error("Missing native thread id")))
            );
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "che-ag-thought-resume-" }),
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: selection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({ threadId, modelSelection: selection, runtimePolicy });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  const usageLimitsMatching = Effect.fn("usageLimitsMatching")(function* (
    h: {
      readonly instance: {
        readonly snapshot: {
          readonly getSnapshot: Effect.Effect<ServerProvider>;
          readonly streamChanges: Stream.Stream<ServerProvider>;
        };
      };
    },
    matches: (limits: NonNullable<ServerProvider["usageLimits"]>) => boolean = () => true,
  ) {
    const published = (s: ServerProvider) => s.usageLimits !== undefined && matches(s.usageLimits);
    const pull = yield* Stream.toPull(
      h.instance.snapshot.streamChanges.pipe(Stream.filter(published)),
    );
    const current = yield* h.instance.snapshot.getSnapshot;
    if (published(current)) return current;
    const [next] = yield* pull;
    return next ?? (yield* Effect.die(new Error("Antigravity did not publish usage limits.")));
  });

  it.effect.skipIf(windowsHost)(
    "gates agy usage on usage access and clears limits when revoked",
    () =>
      Effect.gen(function* () {
        const denied = yield* makeHarness({
          usageAccess: Effect.succeed(false),
          signedIn: true,
          usageVersion: "1.5.22",
        });
        expect((yield* usageLimitsMatching(denied)).usageLimits?.needsUsageAccess).toBe(true);
        expect(denied.launches.filter((l) => l.args.includes("usage"))).toEqual([]);
        yield* denied.assertClosed;

        const apiKey = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          usageAccess: Effect.succeed(false),
          signedIn: true,
          usageVersion: "1.5.22",
        });
        expect((yield* usageLimitsMatching(apiKey)).usageLimits?.unavailable?.reason).toBe(
          "unsupported",
        );
        expect(apiKey.launches.filter((l) => l.args.includes("usage"))).toEqual([]);
        yield* apiKey.assertClosed;

        let allowed = true;
        const h = yield* makeHarness({
          usageAccess: Effect.sync(() => allowed),
          signedIn: true,
          usageVersion: "1.5.22",
          usageStdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini",
                    buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
                  },
                ],
              },
            },
          }),
        });
        const before = yield* usageLimitsMatching(h);
        expect(before.usageLimits?.windows.map((w) => w.id)).toEqual(["gemini-weekly"]);
        expect(before.auth.email).toBe("person@example.com");
        expect(h.launches.find((l) => l.args.includes("usage"))?.environment).toMatchObject({
          MISE_OFFLINE: "1",
          AQUA_DISABLE_LAZY_INSTALL: "true",
        });
        allowed = false;
        h.controls.failResolution = true;
        yield* h.instance.snapshot.refreshUsage!({ fresh: true });
        const after = yield* usageLimitsMatching(h, (limits) => limits.needsUsageAccess === true);
        expect(after.usageLimits?.windows).toEqual([]);
        expect(after.auth.email).toBeUndefined();
        expect(h.launches.filter((l) => l.args.includes("usage"))).toHaveLength(1);
        yield* h.assertClosed;
      }),
  );
});

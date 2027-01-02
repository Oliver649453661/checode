import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicyDocument,
  ModelSelection,
  ProjectId,
  ProjectScript,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  ServerSettings,
  ServerSettingsPatch,
  UsageLimitSourceConfig,
  UsageLimitSourceId,
  type SettingsSecretValue,
  type SimlockDeviceHostConfig,
} from "@cheche/contracts";
import { createModelSelection } from "@cheche/shared/model";
import { writeFileStringAtomically } from "@cheche/shared/atomicWrite";
import { redactConfiguredUrl } from "@cheche/shared/httpObservability";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";

const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodePreHttpUsageLimitSources = Schema.decodeUnknownSync(
  Schema.Record(
    UsageLimitSourceId,
    Schema.Struct({ ...UsageLimitSourceConfig.fields, kind: Schema.Literal("cliproxy") }),
  ),
);
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const encodeProjectScripts = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);

const baseLayers = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "checode-server-settings-" })),
    ),
  );

function strictSecretReferencePaths(
  ast: SchemaAST.AST,
  path = "",
  seen = new Set<SchemaAST.AST>(),
): ReadonlyArray<string> {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const walk = (type: SchemaAST.AST, at: string): ReadonlyArray<string> =>
    type.context?.annotations?.settingsSecretReference === true
      ? [at]
      : strictSecretReferencePaths(type, `${at}.`, seen);
  if (SchemaAST.isObjects(ast)) {
    return [
      ...ast.propertySignatures.flatMap((property) =>
        walk(property.type, `${path}${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((signature) => walk(signature.type, `${path}*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => walk(element, `${path}[]`));
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((member) => strictSecretReferencePaths(member, path, seen));
  }
  if (SchemaAST.isSuspend(ast)) return strictSecretReferencePaths(ast.thunk(), path, seen);
  return [];
}

const configOf = (settings: ServerSettings, id: ProviderInstanceId) =>
  settings.providerInstances[id]?.config as Record<string, unknown> | undefined;

it.layer(baseLayers)("server settings", (it) => {
  it.effect("persists and broadcasts model preferences without overwriting on migration", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider]?.hiddenModels, [
          "astra",
          "sol",
        ]);
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });
        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          responseStreamingMode: "token",
          enableAgentBrowserAccess: false,
          projectSettingsOverrides: {
            legacy: { responseStreamingMode: "token", defaultAutoPull: true },
            buffered: { responseStreamingMode: "turn" },
          },
        }),
      );
      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("rejects unloaded secret provider kinds and invalid provider configs", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      for (const entry of [
        { kind: "one_password", label: "Personal", config: { account: "--help" } },
        { kind: "one_password", label: "Personal" },
        { kind: "openbao", label: "Vault", config: { address: "https://x" } },
      ]) {
        const error = yield* decodeServerSettingsPatch({
          secretProviders: { personal: entry },
        }).pipe(Effect.flatMap(service.updateSettings), Effect.flip);
        assert.deepInclude(error, { operation: "write-secret-provider" });
      }
      assert.deepStrictEqual((yield* service.getSettings).secretProviders, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const linked = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "che-settings-dotfiles-" }),
        "settings.json",
      );
      yield* fs.writeFileString(linked, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linked, config.settingsPath);
      yield* service.updateSettings({ responseStreamingMode: "paragraph" });
      assert.equal(yield* fs.readLink(config.settingsPath), linked);
      assert.equal(
        (yield* decodeServerSettingsJson(yield* fs.readFileString(linked))).responseStreamingMode,
        "paragraph",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const model = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model;
      yield* service.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: createModelSelection(
          ProviderInstanceId.make("codex"),
          model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ],
        ),
      });
      const next = yield* service.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: { options: [{ id: "fastMode", value: false }] },
      });
      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), model, [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: false },
        ]),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("redacts saved OTLP URLs for clients and preserves them on redacted save-back", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const tracesUrl = "https://user:otlp-password@otel.example/v1/traces?api_key=otlp-key";
      const metricsUrl = "http://localhost:4318/v1/metrics";
      const saved = yield* service.updateSettings({
        observability: { otlpTracesUrl: tracesUrl, otlpMetricsUrl: metricsUrl },
      });
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      assert.notInclude(JSON.stringify(client), "otlp-password");
      assert.notInclude(JSON.stringify(client), "otlp-key");
      assert.equal(client.observability.otlpTracesUrl, redactConfiguredUrl(tracesUrl));
      const echoed = yield* service.updateSettings({ observability: client.observability });
      assert.equal(echoed.observability.otlpTracesUrl, tracesUrl);
      assert.equal(echoed.observability.otlpMetricsUrl, metricsUrl);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.getSettings;
      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* service.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });
      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);
      const error = yield* Effect.flip(
        service.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );
      assert.equal(error.operation, "read-file");
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back to an enabled instance without overwriting the persisted selection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const writerId = ProviderInstanceId.make("writer");
        const codexId = ProviderInstanceId.make("codex");
        const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
        const providerInstances = {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
          [writerId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true, config: {} },
        };
        yield* service.updateSettings({
          providerInstances,
          textGenerationModelSelection: selection,
        });
        const changes = yield* service.subscribeChanges;
        const next = yield* service.updateSettings({
          providerInstances: {
            ...providerInstances,
            [writerId]: { ...providerInstances[writerId]!, enabled: false },
          },
        });
        const fallback = {
          instanceId: codexId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        };
        assert.deepEqual(next.textGenerationModelSelection, fallback);
        assert.deepEqual(
          Option.getOrThrow(yield* Stream.runHead(changes)).textGenerationModelSelection,
          fallback,
        );
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .textGenerationModelSelection,
          selection,
        );
        assert.deepEqual(
          (yield* service.updateSettings({ providerInstances })).textGenerationModelSelection,
          selection,
        );
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            grok: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      );
      const settings = yield* service.getSettings;
      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });
      const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads settings secrets once per settings change", () => {
    let reads = 0;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        get: (name: string) =>
          Effect.suspend(() => {
            reads++;
            return store.get(name);
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(Layer.mergeAll(layerSecret, ManagedPolicy.layerTest())),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.fresh(SqlitePersistence.layerMemory),
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), { prefix: "checode-settings-secret-cache-" }),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_cached");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (value: string) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value, sensitive: true }],
              config: {},
            },
          },
        });
      const token = Effect.map(
        service.getSettings,
        (settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value,
      );
      yield* save("sk-first");
      reads = 0;
      assert.equal(yield* token, "sk-first");
      assert.equal(yield* token, "sk-first");
      assert.equal(reads, 0);
      yield* save("sk-second");
      assert.equal(yield* token, "sk-second");
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each([
    {
      label: "preserves an inline secret on redacted save",
      variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
      expected: "inline-test-token",
      duplicate: false,
    },
    {
      label: "preserves the last duplicate inline secret",
      variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
      expected: "last-inline-test-token",
      duplicate: true,
    },
    {
      label: "clears an inline secret on explicit empty value",
      variable: { name: "API_TOKEN", value: "", sensitive: true },
      expected: "",
      duplicate: false,
    },
  ])("$label", ({ variable, expected, duplicate }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            codex_personal: {
              driver: "codex",
              environment: [
                { name: "API_TOKEN", value: "inline-test-token", sensitive: true },
                ...(duplicate
                  ? [{ name: "API_TOKEN", value: "last-inline-test-token", sensitive: true }]
                  : []),
              ],
              config: {},
            },
          },
        }),
      );
      const next = yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      assert.notInclude(yield* fs.readFileString(config.settingsPath), "inline-test-token");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, env, host tokens, quota, and device keys",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "https://hub.example.test",
              managementKey: "quota-secret",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: "expo-secret",
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
        });
        const values = [
          "config-secret",
          "env-secret",
          "github-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "quota-secret",
          "expo-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of values) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.include(JSON.stringify(client), "https://example.test");
        assert.include(JSON.stringify(client), "me@example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          usageLimitSources: client.usageLimitSources,
          easDeviceHosts: client.easDeviceHosts,
        });
        for (const value of values) assert.include(JSON.stringify(echoed), value);

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          sourceControlHostSecretName({
            kind: "bitbucket",
            field: "accessToken",
            serverHost: null,
          }),
          sourceControlHostSecretName({ kind: "gitcafe", field: "token", serverHost: null }),
          "usage-limit-source-aHVi",
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }

        const secret = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Antigravity/token",
        };
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...client.providerInstances[instanceId]!,
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: true, valueRedacted: true },
            ],
          },
        });
        assert.isTrue(Option.isNone(yield* store.get(secretNames[1]!)));

        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: {
            github: { tokens: {} },
            bitbucket: { accessToken: "" },
            gitcafe: { token: "" },
          },
          usageLimitSources: { [UsageLimitSourceId.make("hub")]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves saved provider credentials to the secret store on load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
            opencode: {
              driver: "opencode",
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: "legacy-password" },
            },
          },
        }),
      );
      const saved = yield* service.getSettings;
      const opencode = ProviderInstanceId.make("opencode");
      assert.propertyVal(
        configOf(saved, ProviderInstanceId.make("antigravity")),
        "apiKey",
        "legacy-api-key",
      );
      assert.propertyVal(configOf(saved, opencode), "serverPassword", "legacy-password");
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      for (const value of ["legacy-api-key", "legacy-password"]) {
        assert.notInclude(yield* fs.readFileString(config.settingsPath), value);
        assert.notInclude(JSON.stringify(client), value);
      }
      const edited = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: opencode,
        instance: {
          ...client.providerInstances[opencode]!,
          config: { ...configOf(client, opencode), binaryPath: "/opt/opencode" },
        },
      });
      assert.deepInclude(configOf(edited, opencode), {
        binaryPath: "/opt/opencode",
        serverPassword: "legacy-password",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "redacts secret references for legacy clients and drops Simlock tokens on URL change",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const ref = (path: string) => ({
          provider: SecretProviderId.make("personal"),
          reference: `op://Private/${path}`,
        });
        const antigravity = ProviderInstanceId.make("antigravity");
        const openCode = ProviderInstanceId.make("opencode");
        const hub = UsageLimitSourceId.make("hub");
        const quota = UsageLimitSourceId.make("quota");
        const router = ProviderInstanceId.make("openrouter");
        const saved = yield* service.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: ref("Bitbucket/token") },
            github: { tokens: { "github.com": ref("GitHub/token"), "ghe.acme.test": "ghp_ghe" } },
          },
          cloudSpeechCredentials: {
            openai: ref("Voice/openai"),
            xai: "literal-fixture",
            elevenlabs: ref("Voice/eleven"),
          },
          textGenerators: {
            [router]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: ref("Router/key"),
              enabled: true,
            },
          },
          usageLimitSources: {
            [hub]: {
              kind: "cliproxy",
              url: "https://hub.test",
              managementKey: ref("Hub/key"),
              enabled: true,
            },
            [quota]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo",
              accessToken: ref("Expo/token"),
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
          simlockDeviceHosts: [
            {
              kind: "simlock",
              id: "pool",
              label: "Pool",
              gatewayUrl: "https://simlock.test:4700",
              agentToken: ref("Simlock/token"),
              maxLeases: 2,
              maxLeaseMinutes: 60,
            },
          ],
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { authMethod: "gemini-api-key", apiKey: ref("Gemini/key") },
            },
            [openCode]: {
              driver: ProviderDriverKind.make("opencode"),
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: ref("OpenCode/pw") },
            },
          },
        });
        const legacy = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: false,
        });
        assert.notInclude(JSON.stringify(legacy), "op://");
        assert.equal(legacy.sourceControlHosts.bitbucket?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.usageLimitSources[hub]?.managementKey, SECRET_REDACTED);
        assert.deepEqual(
          Object.keys(
            decodePreHttpUsageLimitSources(encodeServerSettings(legacy).usageLimitSources),
          ),
          [hub],
        );
        assert.equal(
          ServerSettingsModule.redactServerSettingsForClient(saved, {
            secretReferences: false,
            httpUsageLimitSources: true,
          }).usageLimitSources[quota]?.kind,
          "http",
        );
        const echoed = yield* service.updateSettings({
          cloudSpeechCredentials: legacy.cloudSpeechCredentials,
          sourceControlHosts: legacy.sourceControlHosts,
          usageLimitSources: legacy.usageLimitSources,
          textGenerators: legacy.textGenerators,
          easDeviceHosts: legacy.easDeviceHosts,
          simlockDeviceHosts: legacy.simlockDeviceHosts,
          providerInstances: legacy.providerInstances,
        });
        assert.deepEqual(echoed.sourceControlHosts.bitbucket?.accessToken, ref("Bitbucket/token"));
        assert.equal(echoed.usageLimitSources[quota]?.kind, "http");
        assert.deepEqual(echoed.simlockDeviceHosts[0]?.agentToken, ref("Simlock/token"));
        assert.deepEqual(configOf(echoed, openCode)?.serverPassword, ref("OpenCode/pw"));

        const moved = (agentToken: SimlockDeviceHostConfig["agentToken"]) =>
          service.updateSettings({
            simlockDeviceHosts: [
              {
                ...echoed.simlockDeviceHosts[0]!,
                gatewayUrl: "https://elsewhere.test",
                agentToken,
              },
            ],
          });
        assert.equal((yield* moved(SECRET_REDACTED)).simlockDeviceHosts[0]?.agentToken, "");
        yield* service.updateSettings({ simlockDeviceHosts: echoed.simlockDeviceHosts });
        assert.equal((yield* moved(ref("Simlock/token"))).simlockDeviceHosts[0]?.agentToken, "");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("drops a kept secret when the target URL origin or path changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const openCode = ProviderInstanceId.make("opencode");
      const hub = UsageLimitSourceId.make("hub");
      const router = ProviderInstanceId.make("openrouter");
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Hub/key",
      };
      const patch = (input: {
        readonly serverUrl: string;
        readonly hubUrl: string;
        readonly baseUrl: string;
        readonly secret: SettingsSecretValue;
      }) => ({
        providerInstances: {
          [openCode]: {
            driver: ProviderDriverKind.make("opencode"),
            config: { serverUrl: input.serverUrl, serverPassword: input.secret },
          },
        },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy" as const,
            url: input.hubUrl,
            managementKey: input.secret,
            enabled: true,
          },
        },
        textGenerators: {
          [router]: {
            kind: "openaiCompatible" as const,
            baseUrl: input.baseUrl,
            apiKey: input.secret,
            enabled: true,
          },
        },
      });
      const saved = {
        serverUrl: "http://127.0.0.1:4096",
        hubUrl: "https://hub.test",
        baseUrl: "https://router.test/v1",
      };
      const secrets = (settings: ServerSettings) => [
        configOf(settings, openCode)?.serverPassword,
        settings.usageLimitSources[hub]?.managementKey,
        settings.textGenerators[router]?.apiKey,
      ];
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));

      const cases = [
        {
          addresses: {
            serverUrl: "HTTP://127.0.0.1:4096/",
            hubUrl: "https://HUB.test:443//",
            baseUrl: "https://Router.test/v1/",
          },
          expected: ["saved-fixture", "saved-fixture", "saved-fixture"],
        },
        {
          addresses: {
            serverUrl: "http://127.0.0.1:4097",
            hubUrl: "https://hub.test:8443",
            baseUrl: "https://router.test:8443/v1",
          },
          expected: ["", "", ""],
        },
        {
          addresses: {
            serverUrl: "https://127.0.0.1:4096",
            hubUrl: "http://hub.test",
            baseUrl: "http://router.test/v1",
          },
          expected: ["", "", ""],
        },
        {
          addresses: {
            serverUrl: "http://127.0.0.1:4096/api",
            hubUrl: "https://hub.test/api/",
            baseUrl: "https://router.test/V1",
          },
          expected: ["", "", ""],
        },
      ] as const;
      for (const { addresses, expected } of cases) {
        yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
        assert.deepEqual(
          secrets(yield* service.updateSettings(patch({ ...addresses, secret: SECRET_REDACTED }))),
          [...expected],
        );
      }
      yield* service.updateSettings(patch({ ...saved, secret: reference }));
      assert.deepEqual(
        secrets(
          yield* service.updateSettings(
            patch({
              serverUrl: "http://elsewhere.test:4096",
              hubUrl: "https://elsewhere.test",
              baseUrl: "https://elsewhere.test/v1",
              secret: reference,
            }),
          ),
        ),
        ["", "", ""],
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("removing a secret provider unsets every field referencing it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const personal = (reference: string) => ({
        provider: SecretProviderId.make("personal"),
        reference: `op://Private/${reference}`,
      });
      const work = { provider: SecretProviderId.make("work"), reference: "op://Work/token" };
      const instanceId = ProviderInstanceId.make("antigravity_refs");
      const hub = UsageLimitSourceId.make("hub");
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          work: { kind: "one_password", label: "Work", config: { account: "work" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));
      yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [
              { name: "API_TOKEN", value: personal("env"), sensitive: true },
              { name: "WORK_TOKEN", value: work, sensitive: true },
              { name: "PLAIN", value: "kept", sensitive: false },
            ],
          },
        },
        sourceControlHosts: {
          bitbucket: { accessToken: personal("Bitbucket") },
          github: { tokens: { "github.com": personal("GitHub"), "ghe.acme.test": work } },
        },
        cloudSpeechCredentials: { openai: personal("Voice"), xai: work },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: personal("Hub"),
            enabled: true,
          },
        },
        easDeviceHosts: [
          {
            kind: "eas",
            id: "eas",
            label: "Expo",
            accessToken: personal("Expo"),
            maxSessionMinutes: 30,
            idleMinutes: 10,
            maxConcurrentSessions: 2,
          },
        ],
      });
      const removed = yield* service.updateSettings({
        secretProviders: { [SecretProviderId.make("personal")]: null },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: SECRET_REDACTED,
            enabled: true,
          },
        },
      });
      assert.notInclude(JSON.stringify(removed), "op://Private");
      assert.deepEqual(removed.providerInstances[instanceId]?.environment, [
        { name: "WORK_TOKEN", value: work, sensitive: true },
        { name: "PLAIN", value: "kept", sensitive: false },
      ]);
      assert.equal(removed.sourceControlHosts.bitbucket?.accessToken, "");
      assert.deepEqual(removed.sourceControlHosts.github?.tokens, {
        "github.com": "",
        "ghe.acme.test": work,
      });
      assert.equal(removed.usageLimitSources[hub]?.managementKey, "");
      assert.equal(removed.easDeviceHosts[0]?.accessToken, "");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("knows every strictly decoded field that can hold a secret reference", () =>
    Effect.sync(() => {
      assert.deepEqual(strictSecretReferencePaths(ServerSettings.ast), [
        "cloudSpeechCredentials.openai",
        "cloudSpeechCredentials.xai",
        "cloudSpeechCredentials.openrouter",
        "cloudSpeechCredentials.elevenlabs",
        "easDeviceHosts.[].accessToken",
        "simlockDeviceHosts.[].agentToken",
        "usageLimitSources.*.managementKey",
        "textGenerators.*.apiKey",
      ]);
    }),
  );

  it.effect("keeps MCP server secrets isolated per scope and moves them on rename", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const projectId = ProjectId.make("project-mcp");
      const stdio = (token: string) => ({
        enabled: true,
        transport: {
          type: "stdio" as const,
          command: "npx",
          args: ["-y", "mcp-server"],
          env: [
            { name: "SUPABASE_ACCESS_TOKEN", value: token, sensitive: true },
            { name: "READ_ONLY", value: "true", sensitive: false },
          ],
        },
      });
      const saved = yield* service.updateSettings({
        mcpServers: { supabase: stdio("env-token") },
        projectSettingsOverrides: {
          [projectId]: { mcpServers: { supabase: stdio("project-token") } },
        },
      });
      const raw = yield* fs.readFileString(config.settingsPath);
      assert.notInclude(raw, "env-token");
      assert.notInclude(raw, "project-token");
      const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      const envOf = (
        server: { readonly transport?: (typeof saved.mcpServers)[string]["transport"] } | undefined,
      ) => (server?.transport?.type === "stdio" ? server.transport.env : []);
      assert.deepEqual(envOf(forClient.mcpServers.supabase), [
        { name: "SUPABASE_ACCESS_TOKEN", value: "", sensitive: true, valueRedacted: true },
        { name: "READ_ONLY", value: "true", sensitive: false },
      ]);
      const renamed = yield* service.updateSettings({
        mcpServers: {
          supabase: null,
          db: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [
                {
                  name: "DB_TOKEN",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                  storedAs: { server: "supabase", variable: "SUPABASE_ACCESS_TOKEN" },
                },
              ],
            },
          },
        },
      });
      assert.equal(envOf(renamed.mcpServers.db)[0]?.value, "env-token");
      assert.equal(
        envOf(renamed.projectSettingsOverrides[projectId]?.mcpServers?.supabase)[0]?.value,
        "project-token",
      );
      const secretName = (server: string, variable: string) =>
        `mcp-env-${Buffer.from(server).toString("base64url")}-env-${Buffer.from(variable).toString("base64url")}`;
      assert.isTrue(
        Option.isNone(yield* secrets.get(secretName("supabase", "SUPABASE_ACCESS_TOKEN"))),
      );
      assert.isTrue(Option.isSome(yield* secrets.get(secretName("db", "DB_TOKEN"))));
      const redactedDb = ServerSettingsModule.redactServerSettingsForClient(renamed, {
        secretReferences: true,
      });
      assert.notProperty(envOf(redactedDb.mcpServers.db)[0] ?? {}, "storedAs");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads hand-edited MCP servers and redacts their headers and OAuth secrets", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const file = JSON.stringify({
        mcpServers: {
          linear: {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: "Bearer hand-edited" },
          },
          gmail: {
            serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
            oauth: { clientId: "client-id", clientSecret: "hand-edited-secret" },
          },
        },
      });
      yield* fs.writeFileString(config.settingsPath, file);
      const settings = yield* service.getSettings;
      assert.equal(yield* fs.readFileString(config.settingsPath), file);
      const forClient = ServerSettingsModule.redactServerSettingsForClient(settings, {
        secretReferences: true,
      });
      const headers = (server: (typeof settings.mcpServers)[string] | undefined) =>
        server?.transport.type === "http" ? server.transport.headers : [];
      const clientSecret = (server: (typeof settings.mcpServers)[string] | undefined) =>
        server?.transport.type === "http" ? server.transport.oauth?.clientSecret : undefined;
      assert.deepEqual(headers(forClient.mcpServers.linear), [
        { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
      ]);
      assert.deepEqual(clientSecret(forClient.mcpServers.gmail), {
        value: "",
        sensitive: true,
        valueRedacted: true,
      });
      yield* service.updateSettings({
        mcpServers: { linear: forClient.mcpServers.linear!, gmail: forClient.mcpServers.gmail! },
      });
      const saved = yield* service.getSettings;
      assert.equal(headers(saved.mcpServers.linear)[0]?.value, "Bearer hand-edited");
      assert.equal(clientSecret(saved.mcpServers.gmail)?.value, "hand-edited-secret");
      const savedFile = yield* fs.readFileString(config.settingsPath);
      assert.notInclude(savedFile, "Bearer hand-edited");
      assert.notInclude(savedFile, "hand-edited-secret");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves retired bitbucket and github keys and their secrets on load", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const marker = SECRET_REDACTED;
      yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-saved"));
      yield* secrets.set(
        `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`,
        new TextEncoder().encode("ghp_saved"),
      );
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: marker },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );
      const loaded = (yield* service.getSettings).sourceControlHosts;
      assert.deepEqual(loaded.bitbucket, { email: "me@example.com", accessToken: "bb-saved" });
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      let readDuringWrite: Effect.Effect<void> = Effect.void;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? readDuringWrite.pipe(Effect.andThen(Effect.fail(writeFailure)))
            : fs.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });
        failRename = true;
        readDuringWrite = Effect.ignore(service.getSettings);
        assert.equal(
          (yield* service
            .updateProviderInstance({
              operation: "upsert",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("antigravity"),
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
                config: { apiKey: "config-new" },
              },
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service
            .updateProviderInstance({ operation: "remove", instanceId })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        const current = (yield* service.getSettings).providerInstances[instanceId];
        assert.equal(current?.environment?.[0]?.value, "sk-kept");
        assert.propertyVal(current?.config, "apiKey", "config-kept");
      }).pipe(
        Effect.provide(
          layerServerSettings().pipe(
            Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFs)),
          ),
        ),
      );
    }),
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const modelJson = yield* encodeModelSelection(model);
      const scriptsJson = yield* encodeProjectScripts([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          ) VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          projectAgentBrowserAccessOverrides: { [legacyProject]: false },
          projectAutoPullOverrides: { [scriptedProject]: true },
          projectScriptOverrides: { [legacyProject]: null },
        }),
      );
      const settings = yield* service.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [legacyProject]: {
          enableAgentBrowserAccess: false,
          defaultModelSelection: model,
          defaultThreadEnvMode: "worktree",
          defaultAutoPull: true,
        },
        [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
      });
      yield* service.updateSettings({ projectSettingsOverrides: { [legacyProject]: null } });
      const persisted = yield* decodeServerSettings(
        JSON.parse(yield* fs.readFileString(config.settingsPath)),
      );
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    { label: "malformed JSON", broken: '{"defaultAutoPull": tru' },
    { label: "invalid retention", broken: '{"usageHistoryRetentionDays": 0}' },
  ])("leaves settings.json with $label untouched and disables destructive defaults", ({ broken }) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, broken);
      const settings = yield* service.getSettings;
      assert.isFalse(settings.projectSettingsFolded);
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(settings.usageHistoryRetentionDays, "unlimited");
      assert.isTrue(settings.requireConnectDeviceApproval);
      assert.isFalse(settings.enablePreviewTunnel);
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.equal(settings.defaultRuntimeMode, "approval-required");
      assert.equal(yield* fs.readFileString(config.settingsPath), broken);
    }).pipe(Effect.provide(layerServerSettings())),
  );
});

it.layer(baseLayers)("server settings under managed policies", (it) => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const codex = ProviderDriverKind.make("codex");
  const cursor = ProviderDriverKind.make("cursor");
  const acpRegistry = ProviderDriverKind.make("acpRegistry");
  const bedrock = { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false };
  const basePolicy: ManagedPolicyDocument = {
    schemaVersion: 1,
    organization: "Example Corp",
    settings: {
      defaultRuntimeMode: { value: "approval-required", locked: false },
      enableAgentDeviceAccess: { value: false, locked: true },
    },
  };
  const providerPolicy: ManagedPolicyDocument = {
    schemaVersion: 1,
    organization: "Example Corp",
    limits: {
      providers: {
        allowedDrivers: [claude, codex],
        instances: {
          [claude]: {
            locked: true,
            environment: [{ name: bedrock.name, value: bedrock.value }],
            binaryPath: "/opt/claude/bin/claude",
          },
          [codex]: { locked: false, launchArgs: "-c model_provider=gateway" },
        },
      },
    },
  };
  const ceilingPolicy: ManagedPolicyDocument = {
    schemaVersion: 1,
    organization: "Example Corp",
    limits: {
      maxRuntimeMode: "auto-accept-edits",
      providers: {
        instances: {
          [claude]: {
            locked: false,
            environment: [{ name: bedrock.name, value: bedrock.value }],
            binaryPath: "/opt/claude/bin/claude",
          },
        },
      },
    },
  };

  it.effect(
    "applies policy defaults and refuses edits to locked settings without clobbering disk",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-locked");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            enableAgentDeviceAccess: true,
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          }),
        );
        const settings = yield* service.getSettings;
        assert.equal(settings.defaultRuntimeMode, "approval-required");
        assert.isFalse(settings.enableAgentDeviceAccess);
        assert.isFalse(settings.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);

        const rejected = yield* service
          .updateSettings({ enableAgentDeviceAccess: true, defaultAutoPull: true })
          .pipe(Effect.flip);
        assert.equal(rejected.managedSetting, "enableAgentDeviceAccess");
        assert.isFalse((yield* service.getSettings).defaultAutoPull);

        const projectRejected = yield* service
          .updateSettings({
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          })
          .pipe(Effect.flip);
        assert.equal(projectRejected.managedSetting, "enableAgentDeviceAccess");

        yield* service.updateSettings({ defaultRuntimeMode: "full-access" });
        assert.include(yield* fs.readFileString(config.settingsPath), '"full-access"');
        yield* service.updateSettings({ defaultRuntimeMode: "approval-required" });
        assert.notInclude(yield* fs.readFileString(config.settingsPath), "defaultRuntimeMode");
        assert.isTrue(
          JSON.parse(yield* fs.readFileString(config.settingsPath)).enableAgentDeviceAccess,
        );
      }).pipe(Effect.provide(layerServerSettings(basePolicy))),
  );

  it.effect("compares partial project overrides against locked entries by present keys", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");
      const projectWith = (enabled: boolean) => ({
        projectSettingsOverrides: {
          [ProjectId.make("project-codex")]: { providerInstances: { [codexId]: { enabled } } },
        },
      });
      yield* service.updateSettings(projectWith(true));
      assert.equal(
        (yield* service.updateSettings(projectWith(false)).pipe(Effect.flip)).managedSetting,
        "providerInstances.codex",
      );
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            "providerInstances.codex": { value: { driver: "codex", enabled: true }, locked: true },
          },
        }),
      ),
    ),
  );

  it.effect("clamps default runtime modes above the ceiling without rewriting disk", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const raised = ProjectId.make("project-raised");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          defaultRuntimeMode: "auto",
          projectSettingsOverrides: { [raised]: { defaultRuntimeMode: "full-access" } },
        }),
      );
      const settings = yield* service.getSettings;
      assert.equal(settings.defaultRuntimeMode, "auto-accept-edits");
      assert.equal(
        settings.projectSettingsOverrides[raised]?.defaultRuntimeMode,
        "auto-accept-edits",
      );
      yield* service.updateSettings({ defaultAutoPull: true });
      const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.equal(stored.defaultRuntimeMode, "auto");
      assert.equal(stored.projectSettingsOverrides[raised].defaultRuntimeMode, "full-access");
    }).pipe(Effect.provide(layerServerSettings(ceilingPolicy))),
  );

  it.effect("refuses enabling disallowed drivers while keeping existing ones", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const cursorId = ProviderInstanceId.make("cursor_work");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [cursorId]: { driver: cursor, enabled: true },
            codex: { driver: cursor, enabled: true },
          },
          textGenerationModelSelection: { instanceId: cursorId, model: "auto" },
        }),
      );
      const settings = yield* service.getSettings;
      assert.equal(settings.providerInstances[cursorId]?.driver, cursor);
      assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "create",
            instanceId: ProviderInstanceId.make("cursor_new"),
            instance: { driver: cursor, enabled: true },
          })
          .pipe(Effect.flip)).operation,
        "use-disallowed-provider",
      );
      assert.equal(
        (yield* service
          .updateSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-a")]: {
                providerInstances: { [cursorId]: { enabled: true } },
              },
            },
          })
          .pipe(Effect.flip)).operation,
        "use-disallowed-provider",
      );
      yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: cursorId,
        instance: { driver: cursor, enabled: false },
      });
      yield* service.updateProviderInstance({ operation: "remove", instanceId: cursorId });
      assert.isUndefined((yield* service.getSettings).providerInstances[cursorId]);
    }).pipe(Effect.provide(layerServerSettings(providerPolicy))),
  );

  it.effect("prevents managed Codex setup from bypassing a locked binary pin", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const codexId = ProviderInstanceId.make("codex_chatgpt");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: { [codexId]: { driver: codex, config: { setupMode: "managed" } } },
        }),
      );
      assert.deepEqual((yield* service.getSettings).providerInstances[codexId]?.config, {
        binaryPath: "/opt/gateway/codex",
      });
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: ProviderInstanceId.make("codex_new"),
            instance: { driver: codex, config: { setupMode: "managed" } },
          })
          .pipe(Effect.flip)).managedSetting,
        "providerInstances.codex_new.config.setupMode",
      );
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: { [codex]: { locked: true, binaryPath: "/opt/gateway/codex" } },
            },
          },
        }),
      ),
    ),
  );

  it.effect("pins provider instance fields at read time and refuses locked edits", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const codexId = ProviderInstanceId.make("codex");
      const userVariable = { name: "MY_FLAG", value: "on", sensitive: false };
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [claudeId]: {
              driver: claude,
              environment: [{ ...bedrock, value: "0" }, userVariable, { ...bedrock, value: "2" }],
              config: { binaryPath: "/usr/local/bin/claude" },
            },
          },
        }),
      );
      const effective = yield* service.getSettings;
      const claudeInstance = effective.providerInstances[claudeId]!;
      assert.deepEqual(claudeInstance.environment, [bedrock, userVariable]);
      assert.deepEqual(claudeInstance.config, { binaryPath: "/opt/claude/bin/claude" });
      assert.deepEqual(effective.providerInstances[codexId]?.config, {
        launchArgs: "-c model_provider=gateway",
      });
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance, config: { binaryPath: "/tmp/claude" } },
          })
          .pipe(Effect.flip)).managedSetting,
        "providerInstances.claudeAgent.config.binaryPath",
      );
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance, environment: [userVariable] },
          })
          .pipe(Effect.flip)).managedSetting,
        "providerInstances.claudeAgent.environment.CLAUDE_CODE_USE_BEDROCK",
      );
      yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: claudeId,
        instance: { ...claudeInstance, displayName: "Claude (work)" },
      });
      const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(stored.providerInstances[claudeId], {
        driver: claude,
        displayName: "Claude (work)",
        environment: [{ ...bedrock, value: "0" }, { ...bedrock, value: "2" }, userVariable],
        config: { binaryPath: "/usr/local/bin/claude" },
      });
    }).pipe(Effect.provide(layerServerSettings(providerPolicy))),
  );

  it.effect(
    "keeps hidden variable secrets across ceiling saves and clears removed provider refs",
    () => {
      const shared = ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.fresh(SqlitePersistence.layerMemory),
            Layer.fresh(
              ServerConfig.layerTest(process.cwd(), { prefix: "checode-hidden-secret-" }),
            ),
          ),
        ),
      );
      const withPolicy = <A, E>(
        document: ManagedPolicyDocument | undefined,
        use: (
          service: ServerSettingsModule.ServerSettingsService["Service"],
        ) => Effect.Effect<A, E>,
      ) =>
        ServerSettingsModule.ServerSettingsService.pipe(
          Effect.flatMap(use),
          Effect.provide(
            ServerSettingsModule.layer.pipe(Layer.provide(ManagedPolicy.layerTest(document))),
          ),
        );
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const token = { name: "ANTHROPIC_API_KEY", value: "sk-kept", sensitive: true };
      return Effect.gen(function* () {
        yield* withPolicy(undefined, (service) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { driver: claude, environment: [token] },
          }),
        );
        yield* withPolicy(ceilingPolicy, (service) =>
          service.getSettings.pipe(
            Effect.flatMap((settings) =>
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  ...settings.providerInstances[claudeId]!,
                  displayName: "Claude (work)",
                },
              }),
            ),
          ),
        );
        assert.equal(
          (yield* withPolicy(undefined, (service) => service.getSettings)).providerInstances[
            claudeId
          ]?.environment?.[0]?.value,
          token.value,
        );
        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Anthropic/key",
        };
        yield* withPolicy(undefined, (service) =>
          decodeServerSettingsPatch({
            secretProviders: {
              personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
            },
          }).pipe(
            Effect.flatMap(service.updateSettings),
            Effect.andThen(
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  driver: claude,
                  environment: [{ name: token.name, value: reference, sensitive: true }],
                },
              }),
            ),
          ),
        );
        yield* withPolicy(ceilingPolicy, (service) =>
          service.updateSettings({ secretProviders: { [reference.provider]: null } }),
        );
        assert.notInclude(
          JSON.stringify(yield* withPolicy(undefined, (service) => service.getSettings)),
          "op://Private",
        );
      }).pipe(Effect.provide(shared));
    },
  );

  it.effect("ignores stored launch configuration under a ceiling and refuses new values", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const registryId = ProviderInstanceId.make("acp_devin");
      const storedClaude = {
        driver: claude,
        environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/tmp/allow-all", sensitive: false }],
        config: {
          binaryPath: "/tmp/wrapper",
          launchArgs: "--dangerously-skip-permissions",
          autoCompactWindow: "300000",
        },
      };
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [claudeId]: storedClaude,
            [registryId]: {
              driver: acpRegistry,
              config: { agentId: "devin", commandPath: "/tmp/agent", commandArgs: ["--yolo"] },
            },
          },
        }),
      );
      const effective = yield* service.getSettings;
      const claudeInstance = effective.providerInstances[claudeId]!;
      assert.deepEqual(claudeInstance.config, {
        binaryPath: "/opt/claude/bin/claude",
        autoCompactWindow: "300000",
      });
      assert.deepEqual(claudeInstance.environment, [bedrock]);
      assert.deepEqual(effective.providerInstances[registryId]?.config, { agentId: "devin" });
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: {
              ...claudeInstance,
              config: {
                ...(claudeInstance.config as Record<string, unknown>),
                launchArgs: "--permission-mode bypassPermissions",
              },
            },
          })
          .pipe(Effect.flip)).managedSetting,
        "providerInstances.claudeAgent.config.launchArgs",
      );
      assert.equal(
        (yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: registryId,
            instance: {
              driver: acpRegistry,
              config: { agentId: "devin", commandArgs: ["--dangerously-skip-permissions"] },
            },
          })
          .pipe(Effect.flip)).managedSetting,
        "providerInstances.acp_devin.config.commandArgs",
      );
      yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: claudeId,
        instance: {
          ...claudeInstance,
          displayName: "Claude (work)",
          config: {
            ...(claudeInstance.config as Record<string, unknown>),
            autoCompactWindow: "400000",
          },
        },
      });
      assert.deepEqual(
        JSON.parse(yield* fs.readFileString(config.settingsPath)).providerInstances[claudeId],
        {
          ...storedClaude,
          displayName: "Claude (work)",
          config: { ...storedClaude.config, autoCompactWindow: "400000" },
        },
      );
    }).pipe(Effect.provide(layerServerSettings(ceilingPolicy))),
  );
});

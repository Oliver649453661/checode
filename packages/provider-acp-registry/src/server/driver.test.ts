import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ACP_REGISTRY_MAX_PROBE_MODELS,
  AcpRegistryOperationError,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  acpRegistryFailureBackoffMs,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  isAcpRegistryCacheValid,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import { acpRegistryProbeResult, normalizeAcpRegistryLiveConfiguration } from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noMgmt = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
};
const catalogOf = (
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] => ({
  search: () => Effect.die("unused"),
  prepare: () => Effect.die("unused"),
  refreshIndex: () => Effect.succeed(false),
  invalidateIndex: () => Effect.void,
  inspect: () => Effect.succeed(inspection),
  resolve: () => Effect.die("unused"),
  uninstallManagedBinary: () => Effect.die("unused"),
});
const makeSnap = (
  models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
  }>,
  currentModelId: string | null,
  extra?: Partial<{
    authMethods: ReadonlyArray<{
      id: string;
      name: string;
      description: string | null;
      type: "agent";
    }>;
    sessionManagement: typeof noMgmt;
    distribution: "npx" | "binary" | "uvx";
  }>,
) =>
  buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings: decodeSettings({ agentId: "test-agent" }),
    checkedAt: "2026-08-13T10:00:00.000Z",
    inspection: {
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
      distribution: extra?.distribution ?? "npx",
    },
    probe: {
      probe: {
        instanceId: identity.instanceId,
        ready: true,
        icon: null,
        authMethods: [...(extra?.authMethods ?? [])],
        models,
        currentModelId,
        configOptions: [],
        sessionManagement: extra?.sessionManagement ?? noMgmt,
      },
      slashCommands: [],
      skills: [],
    },
  });

describe("acpRegistry snapshots and cache", () => {
  it("preserves unknown auth, overlays live per-model options, and keeps probe catalogs intact", () => {
    const preAuth = makeSnap([], null, {
      distribution: "binary",
      authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
    });
    expect([preAuth.auth.status, preAuth.setup?.canAuthenticate]).toEqual(["unknown", true]);
    expect(
      applyAcpRegistryLiveConfiguration(
        preAuth,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).auth.status,
    ).toBe("unknown");
    expect(
      makeSnap([], null, { distribution: "uvx" }).models.map((m) => [m.slug, m.isDefault]),
    ).toEqual([["default", true]]);

    const provider = makeSnap(
      [{ id: "probe-model", name: "Probe", description: null }],
      "probe-model",
      {
        sessionManagement: {
          canList: true,
          canLoad: true,
          canResume: true,
          canLogout: true,
          canDelete: true,
          canConfigureProviders: true,
        },
      },
    );
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [{ id: "high", label: "High" }],
      currentValue: "high",
    };
    const mode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });
    const two = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: two,
        currentModelId: "glm",
        configOptions: [effort, mode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: two,
        currentModelId: "opus",
        configOptions: [{ ...effort, id: "thinking" }, mode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(
      afterOpus.find((m) => m.slug === "glm")?.capabilities?.optionDescriptors?.map((o) => o.id),
    ).toEqual(["mode", "effort"]);
    expect(
      afterOpus.find((m) => m.slug === "opus")?.capabilities?.optionDescriptors?.map((o) => o.id),
    ).toEqual(["thinking", "mode"]);

    const metaAdv = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration(
        [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
        ],
        undefined,
        {
          currentModelId: "opus",
          availableModels: [
            { modelId: "opus", name: "Opus" },
            {
              modelId: "haiku",
              name: "Haiku",
              _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
            },
            { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
          ],
        },
      ),
      [],
    ).models.map((m) => m.capabilities?.optionDescriptors?.length ?? 0);
    expect(metaAdv).toEqual([1, 1, 0]);

    const rich = makeSnap(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "q", name: "Q", description: null },
        { id: "k", name: "K", description: null },
      ],
      "auto",
    );
    expect(
      applyAcpRegistryLiveConfiguration(
        rich,
        {
          models: [{ id: "auto", name: "Auto", description: null }],
          currentModelId: "q",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ).models.find((m) => m.slug === "q")?.isDefault,
    ).toBe(true);
  });

  it.each(["registry", "local"] as const)("reports failed auth after %s inspection", (source) => {
    const snap = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        source,
        ...(source === "local" ? { commandPath: "t" } : { agentId: "t" }),
        authMethodId: "login",
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "t",
        version: source === "local" ? null : "1.0.0",
        distribution: source === "local" ? "local" : "binary",
      },
      probeError: new AcpRegistryOperationError({
        reason: "authentication_failed",
        message: "Login required.",
        authMethods: [{ id: "login", name: "Log in", description: null, type: "agent" }],
      }),
    });
    expect(snap).toMatchObject({
      status: "warning",
      setup: { canAuthenticate: true },
      auth: { status: "unauthenticated", label: "Log in" },
    });
  });

  it("validates cache expiry, promotes live catalog discovery, and caps backoff at 15m", () => {
    const entry = { provider: makeSnap([], null), expiresAt: 1_000 };
    expect([
      isAcpRegistryCacheValid(entry, null, true, 999),
      isAcpRegistryCacheValid(entry, null, true, 1_000),
      isAcpRegistryCacheValid(entry, "2.0.0", false, 999),
      isAcpRegistryCacheValid(entry, "1.0.0", false, 999),
    ]).toEqual([true, false, false, true]);
    const updated = updateAcpRegistryEnrichmentCache({
      cache: { generation: 1, entry },
      configuration: {
        models: [
          { id: "a", name: "A", description: null },
          { id: "b", name: "B", description: null },
        ],
        currentModelId: "a",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      customModels: [],
      now: 5_000,
    });
    expect([updated.generation, (updated.entry?.expiresAt ?? 0) - 5_000]).toEqual([2, 15 * 60_000]);
    expect([
      acpRegistryFailureBackoffMs(1),
      acpRegistryFailureBackoffMs(2),
      acpRegistryFailureBackoffMs(8),
    ]).toEqual([60_000, 120_000, 15 * 60_000]);
  });
});

const fakeAgentSrc = (perModel: boolean) => `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
${
  perModel
    ? `
const [logPath, modelsPath] = process.argv.slice(2);
const levels = JSON.parse(readFileSync(modelsPath, "utf8"));
const ids = Object.keys(levels); let cur = ids[0];
const opts = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: cur, options: ids.map((v) => ({ value: v, name: v })) }, ...(levels[cur] ? [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: levels[cur][0], options: levels[cur].map((v) => ({ value: v, name: v })) }] : [])];
`
    : `const modelsPath = process.argv[2];`
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line); if (id === undefined) return;
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  else if (method === "session/new") {
    ${perModel ? `send({ id, result: { sessionId: "p", configOptions: opts() } });` : `const m = JSON.parse(readFileSync(modelsPath, "utf8")); send({ id, result: { sessionId: "p", models: { currentModelId: m[0], availableModels: m.map((modelId) => ({ modelId, name: modelId })) } } });`}
    send({ method: "session/update", params: { sessionId: "p", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
  } ${perModel ? `else if (method === "session/set_config_option" && params.configId === "model") { appendFileSync(logPath, params.value + "\\n"); cur = params.value; send({ id, result: { configOptions: opts() } }); }` : ""}
  else send({ id, result: {} });
});`;

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  const makeAgent = Effect.fn("makeAgent")(function* (perModel: boolean, data: unknown) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-drv-" });
    const script = path.join(dir, "agent.mjs");
    const json = path.join(dir, "models.json");
    const log = path.join(dir, "switches.log");
    yield* fs.writeFileString(script, fakeAgentSrc(perModel));
    yield* fs.writeFileString(json, JSON.stringify(data));
    if (perModel) yield* fs.writeFileString(log, "");
    return {
      spawn: { command: process.execPath, args: perModel ? [script, log, json] : [script, json] },
      setModels: (next: unknown) => fs.writeFileString(json, JSON.stringify(next)),
      switches: fs.readFileString(log).pipe(Effect.map((t) => t.split("\n").filter(Boolean))),
    };
  });
  const createInst = (
    instanceId: ProviderInstanceId,
    spawn: { readonly command: string; readonly args: ReadonlyArray<string> },
  ) =>
    AcpRegistryDriver.create({
      instanceId,
      displayName: identity.displayName,
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "test-agent" }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalogOf({
          status: "ready",
          agentId: "test-agent",
          version: "1.0.0",
          distribution: "npx",
        }),
        resolve: () => Effect.succeed({ distribution: "npx" as const, spawn }),
      }),
    );
  const waitChange = (
    inst: Effect.Success<ReturnType<typeof createInst>>,
    pred: (s: ServerProvider) => boolean,
  ) =>
    inst.snapshot.streamChanges.pipe(
      Stream.filter(pred),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );

  it.effect(
    "creates lazily without inspecting and refreshes caches & learned per-model options",
    () =>
      Effect.gen(function* () {
        const lazy = yield* AcpRegistryDriver.create({
          instanceId: identity.instanceId,
          displayName: identity.displayName,
          enabled: true,
          environment: [],
          config: decodeSettings({ agentId: "test-agent" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogOf({ status: "unconfigured" }),
            inspect: () => Effect.die("inspected on create"),
          }),
        );
        expect((yield* lazy.snapshot.getSnapshot).installed).toBe(false);

        const agent = yield* makeAgent(false, ["old", "other"]);
        const coord = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const inst = yield* createInst(identity.instanceId, agent.spawn);
        const p1 = yield* waitChange(
          inst,
          (s) => s.models.map((m) => m.slug).join() === "old,other",
        );
        yield* inst.snapshot.refresh;
        yield* Fiber.join(p1);
        yield* coord.publishLiveConfiguration(
          identity.instanceId,
          normalizeAcpRegistryLiveConfiguration(
            [
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "high",
                options: [{ value: "high", name: "High" }],
              },
            ],
            undefined,
            {
              currentModelId: "old",
              availableModels: [
                { modelId: "old", name: "old" },
                { modelId: "session", name: "session" },
              ],
            },
          ),
        );
        yield* agent.setModels(["old", "new"]);
        const p2 = yield* waitChange(inst, (s) => s.models.map((m) => m.slug).join() === "old,new");
        yield* inst.invalidateCaches ?? Effect.void;
        yield* inst.snapshot.refresh;
        expect(Option.isSome(yield* Fiber.join(p2))).toBe(true);
      }),
  );

  it.effect(
    "discovers visible model reasoning levels skipping hidden models and caps large catalogs",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acpRegistry_disc");
        yield* (yield* TestProviderHost.TestProviderHostSettings).set({
          ...DEFAULT_SERVER_SETTINGS,
          favorites: [{ provider: instanceId, model: "fav" }],
          providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
        });
        const agent = yield* makeAgent(true, {
          default: ["medium", "high"],
          plain: null,
          other: ["low", "high"],
          hidden: ["low"],
          fav: ["none", "max"],
        });
        const inst = yield* createInst(instanceId, agent.spawn);
        const levels = (s: ServerProvider) =>
          s.models
            .map(
              (m) =>
                `${m.slug}:${(m.capabilities?.optionDescriptors?.find((o) => o.id === "effort")?.type === "select" ? (m.capabilities.optionDescriptors.find((o) => o.id === "effort") as { options: ReadonlyArray<{ id: string }> }).options.map((o) => o.id) : []).join("+")}`,
            )
            .join();
        const done = yield* waitChange(
          inst,
          (s) => levels(s) === "default:medium+high,plain:,other:low+high,hidden:,fav:none+max",
        );
        yield* inst.snapshot.refresh;
        yield* Fiber.join(done);
        expect(yield* agent.switches).toEqual(["fav", "plain", "other", "default"]);

        const total = ACP_REGISTRY_MAX_PROBE_MODELS + 128;
        const currentModelId = `model-${ACP_REGISTRY_MAX_PROBE_MODELS + 42}`;
        const availableModels = Array.from({ length: total }, (_, i) => ({
          modelId: `model-${i}`,
          name: `M ${i}`,
        }));
        const live = normalizeAcpRegistryLiveConfiguration([], undefined, {
          availableModels,
          currentModelId,
        });
        const probe = acpRegistryProbeResult(
          ProviderInstanceId.make("big"),
          {
            sessionId: "p",
            initializeResult: { protocolVersion: 2 },
            sessionSetupResult: { sessionId: "p", models: { availableModels, currentModelId } },
            modelConfigId: undefined,
          },
          null,
          undefined,
          live,
        );
        expect([live.models.length, probe.models.length, probe.currentModelId]).toEqual([
          ACP_REGISTRY_MAX_PROBE_MODELS,
          ACP_REGISTRY_MAX_PROBE_MODELS,
          currentModelId,
        ]);
      }),
  );
});

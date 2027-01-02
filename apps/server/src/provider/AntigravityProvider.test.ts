import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@cheche/contracts";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import type * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  antigravitySessionRetirement,
  buildAntigravityModelsFromSession,
  makeAntigravityProvider,
} from "./AntigravityProvider.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import { mergeProviderSnapshot } from "./ProviderRegistry.ts";
import { storedAntigravityEmail } from "./antigravityUsageLimits.ts";

describe("Antigravity saved logins", () => {
  it("reads only valid stored emails using the CLI's field precedence", () => {
    expect(storedAntigravityEmail('{"TOKEN":{"ID_TOKEN_EMAIL":" a@example.test "}}')).toBe(
      "a@example.test",
    );
    expect(
      storedAntigravityEmail(
        '{"id_token_email":"old@example.test","ID_TOKEN_EMAIL":"current@example.test","token":{"id_token_email":"nested@example.test"}}',
      ),
    ).toBe("current@example.test");
    for (const invalid of ["not-an-email", "two@@example.test", "a b@example.test", "a@b\u0000c"]) {
      expect(storedAntigravityEmail(JSON.stringify({ id_token_email: invalid }))).toBeUndefined();
    }
    expect(storedAntigravityEmail('{"email":"other@example.test"}')).toBeUndefined();
  });

  it("retires only confirmed off-account sessions once all work has settled", () => {
    const idle = {
      sessionEmail: "first@example.test",
      currentEmail: "next@example.test",
      starting: false,
      running: false,
      delivering: false,
      hasPendingBackgroundWork: false,
    };
    expect(antigravitySessionRetirement(idle)).toBe("retire");
    for (const key of ["starting", "running", "delivering", "hasPendingBackgroundWork"]) {
      expect(antigravitySessionRetirement({ ...idle, [key]: true })).toBe("defer");
    }
    expect(antigravitySessionRetirement({ ...idle, currentEmail: " First@example.test " })).toBe(
      "keep",
    );
    expect(antigravitySessionRetirement({ ...idle, currentEmail: undefined })).toBe("keep");
  });
});

const decodeSettings = Schema.decodeSync(AntigravitySettings);
const instanceId = ProviderInstanceId.make("antigravity-test");
const driver = ProviderDriverKind.make("antigravity");

const initializeResult = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    sessionCapabilities: { list: {}, resume: {} },
  },
  authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
  agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.5.12" },
} satisfies EffectAcpSchema.InitializeResponse;

const modelOptions = [
  { value: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { value: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
  { value: "gemini-3.7-flash-high", name: "Gemini 3.7 Flash (High)" },
  { value: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
];

const modelConfig = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "gemini-3.7-flash-high",
  options: modelOptions,
} satisfies EffectAcpSchema.SessionConfigOption;

const sessionSetupResult = {
  sessionId: "session-1",
  models: {
    currentModelId: "gemini-3.7-flash-high",
    availableModels: modelOptions.map((option) => ({ modelId: option.value, name: option.name })),
  },
  configOptions: [
    modelConfig,
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "yolo", name: "YOLO" },
      ],
    },
  ],
} satisfies EffectAcpSchema.NewSessionResponse;

const started = {
  sessionId: "session-1",
  initializeResult,
  sessionSetupResult,
  modelConfigId: "model",
} satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult;

const commands = [
  { name: "plan", description: "Create a plan", input: { type: "text", hint: "What to plan" } },
  { name: "logout", description: "Sign out of Google" },
] satisfies ReadonlyArray<EffectAcpSchema.AvailableCommand>;

const expectedCommands = [
  { name: "plan", description: "Create a plan", input: { hint: "What to plan" } },
  { name: "logout", description: "Sign out of Google" },
];

const hostPowerLayer = Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make());
const makeLayerTest = (runBackgroundWork: boolean) => {
  const infra = ServerConfig.layerTest(process.cwd(), {
    prefix: "che-antigravity-provider-test-",
  }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const baseDeps = Layer.mergeAll(
    infra,
    ServerSettings.layerTest(),
    ServerSecretStore.layer.pipe(Layer.provide(infra)),
  );
  const realHost = ProviderHostLive.layer.pipe(
    Layer.provide(BackgroundPolicy.layer.pipe(Layer.provide(hostPowerLayer))),
    Layer.provide(baseDeps),
  );
  return Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      return { ...host, shouldRunBackgroundWork: () => Effect.succeed(runBackgroundWork) };
    }),
  ).pipe(Layer.provide(realHost));
};
const layerTest = makeLayerTest(false);

type ProbeError = EffectAcpErrors.AcpError | ProviderSetupError;

const makeHarness = Effect.fn("makeAntigravityProviderHarness")(function* (
  options: {
    readonly auth?: { readonly type: string; readonly label: string };
    readonly enabled?: boolean;
    readonly probeUsage?: Effect.Effect<
      ServerProviderUsageLimits & { readonly cliEmail?: string | undefined }
    >;
    readonly readAccountEmail?: Effect.Effect<string | undefined>;
    readonly usageAccess?: Effect.Effect<boolean>;
    readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  } = {},
) {
  const savedRuntimeModes = yield* Ref.make<ReadonlyArray<ReadonlyArray<RuntimeMode>>>([]);
  const initialProbe = yield* Deferred.make<EffectAcpSchema.InitializeResponse, ProbeError>();
  const probeCalls = yield* Ref.make(0);
  const safetyCalls = yield* Ref.make(0);
  const probe = yield* Ref.make<Effect.Effect<EffectAcpSchema.InitializeResponse, ProbeError>>(
    Deferred.await(initialProbe),
  );
  const provider = yield* makeAntigravityProvider(
    decodeSettings({ enabled: options.enabled ?? true, customModels: ["do-not-seed-me"] }),
    {
      stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
      ...(options.auth ? { auth: options.auth } : {}),
      ...(options.probeUsage ? { probeUsage: options.probeUsage } : {}),
      ...(options.readAccountEmail ? { readAccountEmail: options.readAccountEmail } : {}),
      usageAccess: options.usageAccess ?? Effect.succeed(true),
      ...(options.rememberedRuntimeModes
        ? { rememberedRuntimeModes: options.rememberedRuntimeModes }
        : {}),
      rememberRuntimeModes: (modes) => Ref.update(savedRuntimeModes, (saved) => [...saved, modes]),
      probe: Ref.update(probeCalls, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(probe)),
        Effect.flatten,
      ),
      supportsTextGeneration: Ref.update(safetyCalls, (count) => count + 1).pipe(Effect.as(true)),
    },
  );
  const initialUpdate = yield* Stream.toPull(
    provider.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.installed || snapshot.status === "error"),
    ),
  );
  const initialize = Deferred.succeed(initialProbe, initializeResult).pipe(
    Effect.andThen(initialUpdate),
    Effect.asVoid,
  );
  const nextPublish = (predicate: (snapshot: ServerProvider) => boolean) =>
    Stream.toPull(provider.snapshot.streamChanges.pipe(Stream.filter(predicate))).pipe(
      Effect.map((pull) => pull.pipe(Effect.map((snapshots) => snapshots[0]))),
    );
  return { provider, probe, probeCalls, safetyCalls, initialize, nextPublish, savedRuntimeModes };
});

describe("Antigravity model catalog", () => {
  it("flattens option groups and keeps each model's own thinking levels", () => {
    const thinking = (currentValue: string) =>
      ({
        id: "thinking_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      }) satisfies EffectAcpSchema.SessionConfigOption;
    const models = buildAntigravityModelsFromSession(
      {
        configOptions: [
          {
            ...modelConfig,
            currentValue: "gemini-pro-agent",
            options: [
              { groupId: "Flash", name: "Flash", options: [modelOptions[2]!, modelOptions[1]!] },
              { groupId: "Pro", name: "Pro", options: [modelOptions[3]!, modelOptions[2]!] },
            ],
          },
          thinking("high"),
        ],
      },
      new Map([
        ["gemini-3.8-flash-medium", thinking("low")],
        ["gemini-3.7-flash-high", null],
      ]),
    );
    expect(models.map((model) => model.slug)).toEqual([
      "gemini-3.7-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-pro-agent",
    ]);
    expect(models.find((model) => model.isDefault)?.slug).toBe("gemini-pro-agent");
    expect(models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))?.slug).toBe(
      "gemini-pro-agent",
    );
    const thinkingOf = (slug: string) =>
      models.find((model) => model.slug === slug)?.capabilities?.optionDescriptors?.[0];
    expect(thinkingOf("gemini-pro-agent")).toMatchObject({ currentValue: "high" });
    expect(thinkingOf("gemini-3.8-flash-medium")).toMatchObject({ currentValue: "low" });
    expect(thinkingOf("gemini-3.7-flash-high")).toBeUndefined();
  });
});

it.layer(layerTest)("Antigravity provider snapshots", (it) => {
  it.effect("does not probe while disabled", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: false });
      const snapshot = yield* harness.provider.snapshot.refresh;
      expect(snapshot.status).toBe("disabled");
      expect(yield* Ref.get(harness.probeCalls)).toBe(0);
      expect(yield* Ref.get(harness.safetyCalls)).toBe(0);
    }),
  );

  it.effect("treats initialize as installation proof, not account or model discovery", () =>
    Effect.gen(function* () {
      for (const auth of [
        { type: "oauth-personal", label: "Google account" },
        { type: "gemini-api-key", label: "Gemini API key" },
      ]) {
        const harness = yield* makeHarness({ auth });
        yield* harness.initialize;
        expect(yield* harness.provider.snapshot.getSnapshot).toMatchObject({
          installed: true,
          status: "warning",
          version: "1.5.12",
          auth: { status: "unknown", type: auth.type },
          models: [],
        });
        expect(yield* Ref.get(harness.probeCalls)).toBe(1);
      }
    }),
  );

  it.effect("offers Auto only while the session advertises it and remembers across restarts", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const withoutAuto: ReadonlyArray<RuntimeMode> = [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ];
      const withAuto: ReadonlyArray<RuntimeMode> = [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ];
      const supportedModes = harness.provider.snapshot.getSnapshot.pipe(
        Effect.map((snapshot) => snapshot.supportedRuntimeModes),
      );
      expect(yield* supportedModes).toEqual(withoutAuto);
      yield* harness.provider.onSessionStarted({
        ...started,
        sessionSetupResult: {
          ...sessionSetupResult,
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "auto", name: "Auto" },
            ],
          },
        },
      });
      expect(yield* supportedModes).toEqual(withAuto);
      yield* harness.provider.onSignedOut;
      expect(yield* supportedModes).toEqual(withoutAuto);
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([withAuto, withoutAuto]);

      const restarted = yield* makeHarness({ rememberedRuntimeModes: withAuto });
      yield* restarted.initialize;
      expect((yield* restarted.provider.snapshot.getSnapshot).supportedRuntimeModes).toEqual(
        withAuto,
      );
    }),
  );

  it.effect("publishes session metadata, commands, and skills without another health probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const skills = [
        {
          name: "deploy",
          description: "Ship it",
          path: "/workspace/.agent/skills/deploy",
          enabled: true,
        },
      ];
      yield* harness.provider.snapshotForCwd("/workspace", skills);
      const nextReady = yield* harness.nextPublish(
        (snapshot) => snapshot.auth.status === "authenticated" && snapshot.slashCommands.length > 0,
      );
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      const snapshot = yield* nextReady;
      expect(snapshot).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", type: "oauth-personal" },
        supportsTextGeneration: true,
      });
      expect(snapshot?.slashCommands).toEqual(expectedCommands);
      expect((yield* harness.provider.snapshotForCwd("/workspace")).skills).toEqual(skills);
      expect(yield* Ref.get(harness.probeCalls)).toBe(1);
    }),
  );

  it.effect("clears all account metadata on sign-out and authentication failure", () =>
    Effect.gen(function* () {
      const auth = { type: "gemini-api-key", label: "Gemini API key" };
      const harness = yield* makeHarness({ auth });
      yield* harness.initialize;
      for (const clear of [harness.provider.onSignedOut, harness.provider.onAuthRequired]) {
        yield* harness.provider.onSessionStarted(started, "/workspace");
        yield* harness.provider.onAvailableCommands(commands, "/workspace");
        yield* clear;
        expect(yield* harness.provider.snapshot.getSnapshot).toMatchObject({
          installed: true,
          status: "warning",
          auth: { status: "unauthenticated", type: auth.type },
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [],
          supportsTextGeneration: false,
        });
        yield* harness.provider.onAvailableCommands(commands, "/workspace");
        yield* harness.provider.onConfigOptionsUpdated([modelConfig]);
        expect((yield* harness.provider.snapshotForCwd("/workspace")).slashCommands).toEqual([]);
        expect((yield* harness.provider.snapshot.getSnapshot).models).toEqual([]);
      }
    }),
  );

  it.effect(
    "does not let live session thinking-level or model changes overwrite catalog defaults",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.initialize;
        const thinking = (currentValue: string, levels = ["low", "medium", "high", "xhigh"]) =>
          ({
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue,
            options: levels.map((value) => ({ value, name: value })),
          }) satisfies EffectAcpSchema.SessionConfigOption;
        const catalogModels = {
          ...modelConfig,
          currentValue: "neon",
          options: [
            { value: "neon", name: "Neon" },
            { value: "carbon", name: "Carbon" },
          ],
        } satisfies EffectAcpSchema.SessionConfigOption;
        yield* harness.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-fresh",
              configOptions: [catalogModels, thinking("high")],
            },
          },
          "/workspace",
        );

        const switchedToCarbon = { ...catalogModels, currentValue: "carbon" };
        yield* harness.provider.onConfigOptionsUpdated([catalogModels, thinking("xhigh")]);
        yield* harness.provider.onConfigOptionsUpdated([
          switchedToCarbon,
          thinking("low", ["low", "medium", "high"]),
        ]);

        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot.models.find((m) => m.slug === "neon")).toMatchObject({
          isDefault: true,
          capabilities: { optionDescriptors: [{ id: "thought_level", currentValue: "high" }] },
        });
        const carbon = snapshot.models.find((m) => m.slug === "carbon");
        expect(carbon?.isDefault).toBeUndefined();
        expect(carbon?.capabilities?.optionDescriptors).toEqual([]);

        yield* harness.provider.onConfigOptionsUpdated(
          [switchedToCarbon, thinking("medium", ["low", "medium", "high"])],
          { fromCatalogProbe: true },
        );
        const probed = yield* harness.provider.snapshot.getSnapshot;

        const restarted = yield* makeHarness();
        yield* restarted.initialize;
        yield* restarted.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-resumed",
              configOptions: [switchedToCarbon, thinking("xhigh")],
            },
          },
          "/workspace",
          { resumed: true },
        );
        const merged = mergeProviderSnapshot(
          probed,
          yield* restarted.provider.snapshot.getSnapshot,
        );
        expect(merged.models.find((m) => m.slug === "neon")?.isDefault).toBe(true);
        expect(
          merged.models.find((m) => m.slug === "carbon")?.capabilities?.optionDescriptors?.[0],
        ).toMatchObject({ currentValue: "medium" });

        yield* restarted.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-fresh-after-restart",
              configOptions: [switchedToCarbon, thinking("low", ["low", "medium", "high"])],
            },
          },
          "/workspace",
        );
        const replaced = mergeProviderSnapshot(
          merged,
          yield* restarted.provider.snapshot.getSnapshot,
        );
        expect(replaced.models.find((m) => m.slug === "carbon")?.isDefault).toBe(true);
      }),
  );

  it.effect("distinguishes missing or tampered executables from transient probe failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      for (const { error, installed } of [
        {
          error: new EffectAcpErrors.AcpSpawnError({ cause: { code: "ENOENT" } }),
          installed: false,
        },
        {
          error: new EffectAcpErrors.AcpSpawnError({ cause: { code: "EACCES" } }),
          installed: true,
        },
        {
          error: new ProviderSetupError({
            instanceId,
            operation: "resolve",
            detail:
              "The managed Antigravity runtime changed on disk. Reinstall it in Antigravity setup.",
          }),
          installed: false,
        },
      ]) {
        yield* harness.provider.onSessionStarted(started, "/workspace");
        yield* harness.provider.onAvailableCommands(commands, "/workspace");
        yield* Ref.set(harness.probe, Effect.fail(error));
        const snapshot = yield* harness.provider.snapshot.refresh;
        expect(snapshot).toMatchObject({
          installed,
          status: "error",
          auth: { status: "authenticated" },
        });
        expect(snapshot.models).toHaveLength(installed ? modelOptions.length : 0);
        expect(snapshot.supportsTextGeneration).toBe(installed);
      }
    }),
  );

  it.effect(
    "publishes limits, retains on failure, clears on sign-out, and isolates account switches",
    () =>
      Effect.gen(function* () {
        let email: string | undefined;
        const limits: ServerProviderUsageLimits = {
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [{ id: "3p-weekly", kind: "weekly", label: "Weekly", usedPercent: 75 }],
        };
        const usage = yield* Ref.make<ServerProviderUsageLimits & { cliEmail?: string }>(limits);
        const reads = yield* Ref.make(0);
        const harness = yield* makeHarness({
          readAccountEmail: Effect.sync(() => email),
          probeUsage: Ref.update(reads, (count) => count + 1).pipe(Effect.andThen(Ref.get(usage))),
        });
        const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
        yield* harness.initialize;
        expect((yield* published)?.usageLimits).toEqual(limits);

        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* harness.provider.snapshot.refresh;
        expect(yield* Ref.get(reads)).toBe(1);

        yield* TestClock.adjust("5 minutes");
        const failedReadApplied = yield* Deferred.make<void>();
        let checks = 0;
        yield* Ref.set(
          harness.probe,
          Effect.suspend(() => {
            checks += 1;
            return checks === 2
              ? Deferred.succeed(failedReadApplied, undefined).pipe(Effect.as(initializeResult))
              : Effect.succeed(initializeResult);
          }),
        );
        yield* Ref.set(usage, {
          checkedAt: "2026-10-09T12:01:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
        yield* harness.provider.snapshot.refresh;
        yield* Deferred.await(failedReadApplied);
        expect((yield* harness.provider.snapshot.getSnapshot).usageLimits).toEqual({
          ...limits,
          lastProbeFailedAt: "2026-10-09T12:01:00.000Z",
        });

        yield* harness.provider.snapshot.refresh;
        const cleared = yield* harness.nextPublish((snapshot) => !snapshot.usageLimits);
        yield* harness.provider.onSignedOut;
        expect((yield* cleared)?.usageLimits).toBeUndefined();

        email = "external@example.test";
        yield* Ref.set(usage, {
          checkedAt: "2026-10-09T12:02:00.000Z",
          cliEmail: email,
          windows: [{ id: "5h", kind: "session", label: "Session", usedPercent: 20 }],
        });
        const adopted = yield* harness.nextPublish(
          (s) =>
            s.auth.email === email &&
            s.auth.status === "authenticated" &&
            !!s.usageLimits?.windows.length,
        );
        yield* harness.provider.snapshot.refreshUsage!({ fresh: true });
        expect((yield* adopted)?.usageLimits?.windows[0]?.usedPercent).toBe(20);
      }),
  );

  it.effect("never publishes the previous account's limits under a new session email", () =>
    Effect.gen(function* () {
      let email: string | undefined;
      const harness = yield* makeHarness({
        readAccountEmail: Effect.sync(() => email),
        probeUsage: Effect.sync(() => ({
          checkedAt: "2026-10-09T12:00:00.000Z",
          cliEmail: email,
          windows: [{ id: "5h", kind: "session", label: "Session", usedPercent: email ? 20 : 75 }],
        })),
      });
      const initial = yield* harness.nextPublish((s) => !!s.usageLimits);
      yield* harness.initialize;
      expect((yield* initial)?.usageLimits?.windows[0]?.usedPercent).toBe(75);

      email = "new@example.com";
      const check = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
      yield* Ref.set(harness.probe, Deferred.await(check));
      const changed = yield* (yield* harness.nextPublish((s) => s.auth.email === email)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const fresh = yield* harness.nextPublish(
        (s) => s.usageLimits?.windows[0]?.usedPercent === 20,
      );
      yield* harness.provider.onSessionStarted(started);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(check, initializeResult);
      expect((yield* Fiber.join(changed))?.usageLimits).toBeUndefined();
      expect((yield* fresh)?.auth.email).toBe(email);
    }),
  );

  it.effect(
    "retires only on confirmed switches and cancels deferred retirement on switch back",
    () =>
      Effect.gen(function* () {
        let email = "one@example.test";
        const harness = yield* makeHarness({ readAccountEmail: Effect.sync(() => email) });
        yield* harness.initialize;
        const retirement = (yield* harness.provider.sessionRetirement)!;
        const idle = {
          starting: false,
          running: false,
          delivering: false,
          hasPendingBackgroundWork: false,
        };
        yield* harness.provider.onSessionStarted(started);
        email = "two@example.test";
        yield* harness.provider.snapshot.refresh;
        expect(yield* retirement.evaluate(idle)).toBe("keep");
        yield* harness.provider.onSessionStarted(started);
        expect(yield* retirement.evaluate({ ...idle, running: true })).toBe("defer");
        expect(yield* retirement.evaluate(idle)).toBe("retire");
        email = "ONE@example.test";
        yield* harness.provider.onSessionStarted(started);
        expect(yield* retirement.evaluate(idle)).toBe("keep");
      }),
  );

  it.effect("throttles automatic quota refreshes and deduplicates concurrent user refreshes", () =>
    Effect.gen(function* () {
      const limits = (usedPercent: number) =>
        ({
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [{ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent }],
        }) satisfies ServerProviderUsageLimits;
      const reads = yield* Ref.make(0);
      const usage = yield* Ref.make<Effect.Effect<ServerProviderUsageLimits>>(
        Effect.succeed(limits(99)),
      );
      const harness = yield* makeHarness({
        probeUsage: Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(usage)),
          Effect.flatten,
        ),
      });
      const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
      yield* harness.initialize;
      yield* published;
      const refreshUsage = harness.provider.snapshot.refreshUsage!;
      yield* refreshUsage();
      yield* Effect.yieldNow;
      expect(yield* Ref.get(reads)).toBe(1);

      const readStarted = yield* Deferred.make<void>();
      const readResult = yield* Deferred.make<ServerProviderUsageLimits>();
      yield* Ref.set(
        usage,
        Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(readResult))),
      );
      const refreshed = yield* harness.nextPublish(
        (snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === 100,
      );
      yield* Effect.all([refreshUsage({ fresh: true }), refreshUsage({ fresh: true })], {
        concurrency: "unbounded",
      });
      yield* Deferred.await(readStarted);
      yield* refreshUsage({ fresh: true });
      yield* Effect.yieldNow;
      expect(yield* Ref.get(reads)).toBe(2);
      yield* Deferred.succeed(readResult, limits(100));
      expect((yield* refreshed)?.usageLimits).toEqual(limits(100));
    }),
  );

  it.effect(
    "revoked usage access blocks refreshes and clears limits even while a check hangs",
    () =>
      Effect.gen(function* () {
        const limits = (usedPercent: number) =>
          ({
            checkedAt: "2026-10-09T12:00:00.000Z",
            windows: [{ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent }],
          }) satisfies ServerProviderUsageLimits;
        let allowed = true;
        const reads = yield* Ref.make(0);
        const usage = yield* Ref.make<Effect.Effect<ServerProviderUsageLimits>>(
          Effect.succeed(limits(10)),
        );
        const harness = yield* makeHarness({
          usageAccess: Effect.sync(() => allowed),
          probeUsage: Ref.update(reads, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(usage)),
            Effect.flatten,
          ),
        });
        const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
        yield* harness.initialize;
        yield* published;

        yield* TestClock.adjust("5 minutes");
        const readStarted = yield* Deferred.make<void>();
        const readResult = yield* Deferred.make<ServerProviderUsageLimits>();
        yield* Ref.set(
          usage,
          Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(readResult))),
        );
        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* harness.provider.snapshot.refresh;
        yield* Deferred.await(readStarted);

        const hungCheck = yield* Deferred.make<EffectAcpSchema.InitializeResponse, ProbeError>();
        yield* Ref.set(harness.probe, Deferred.await(hungCheck));
        const hungRefresh = yield* harness.provider.snapshot.refresh.pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        allowed = false;
        const denied = yield* harness.nextPublish(
          (snapshot) => snapshot.usageLimits?.needsUsageAccess === true,
        );
        const refreshUsage = harness.provider.snapshot.refreshUsage!;
        yield* refreshUsage({ fresh: true }).pipe(Effect.forkChild);
        expect((yield* denied)?.usageLimits?.windows).toEqual([]);

        yield* Deferred.succeed(readResult, limits(20));
        yield* Deferred.succeed(hungCheck, initializeResult);
        expect((yield* Fiber.join(hungRefresh)).usageLimits).toMatchObject({
          windows: [],
          needsUsageAccess: true,
        });
        yield* refreshUsage({ fresh: true });
        yield* Effect.yieldNow;
        expect(yield* Ref.get(reads)).toBe(2);

        allowed = true;
        yield* Ref.set(usage, Effect.succeed(limits(30)));
        const fresh = yield* harness.nextPublish(
          (snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === 30,
        );
        yield* refreshUsage({ fresh: true });
        expect((yield* fresh)?.usageLimits).toEqual(limits(30));
      }),
  );
});

it.layer(makeLayerTest(true))("Antigravity periodic health checks", (it) => {
  it.effect(
    "rechecks after one failed check and keeps sign-out sticky across in-flight errors",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.initialize;
        yield* harness.provider.onSessionStarted(started, "/workspace");
        const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
        yield* harness.provider.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) => Ref.update(published, (all) => [...all, snapshot])),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Ref.set(
          harness.probe,
          Effect.fail(EffectAcpErrors.AcpRequestError.internalError("probe failed")),
        );
        yield* TestClock.adjust("5 minutes");
        expect((yield* harness.provider.snapshot.getSnapshot).status).toBe("ready");

        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* TestClock.adjust("30 seconds");
        const failProbe = yield* Deferred.make<void>();
        yield* Ref.set(
          harness.probe,
          Deferred.await(failProbe).pipe(
            Effect.andThen(
              Effect.fail(EffectAcpErrors.AcpRequestError.internalError("probe failed")),
            ),
          ),
        );
        yield* TestClock.adjust("5 minutes");
        yield* harness.provider.onSignedOut;
        yield* Deferred.succeed(failProbe, undefined);
        yield* TestClock.adjust("30 seconds");

        const auth = (yield* Ref.get(published)).map((snapshot) => snapshot.auth.status);
        expect(auth.slice(auth.indexOf("unauthenticated"))).not.toContain("authenticated");
        expect(auth.at(-1)).toBe("unauthenticated");
      }),
  );

  it.effect(
    "updates OAuth usage directly on ready intervals without re-probing and republishes on account switch",
    () =>
      Effect.gen(function* () {
        let email = "user@example.test";
        let allowed = true;
        const limits = (usedPercent: number, checkedAt: string) =>
          ({
            checkedAt,
            cliEmail: email,
            windows: [{ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent }],
          }) satisfies ServerProviderUsageLimits & { cliEmail: string };
        const usageReads = yield* Ref.make(0);
        const nextUsage = yield* Ref.make(limits(15, "2026-10-09T12:00:00.000Z"));
        const harness = yield* makeHarness({
          usageAccess: Effect.sync(() => allowed),
          readAccountEmail: Effect.sync(() => email),
          probeUsage: Ref.update(usageReads, (n) => n + 1).pipe(Effect.andThen(Ref.get(nextUsage))),
        });
        const after = <E>(
          pred: (s: ServerProvider) => boolean,
          trigger: Effect.Effect<unknown, E>,
        ) =>
          Effect.gen(function* () {
            const f = yield* (yield* harness.nextPublish(pred)).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* trigger;
            return yield* Fiber.join(f);
          });

        yield* after((s) => !!s.usageLimits?.windows.length, harness.initialize);
        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* after(
          (s) => s.status === "ready",
          harness.provider.onSessionStarted(started, "/workspace"),
        );
        yield* Effect.yieldNow;
        const [probesBefore, readsBefore] = [
          yield* Ref.get(harness.probeCalls),
          yield* Ref.get(usageReads),
        ];

        yield* Ref.set(nextUsage, limits(45, "2026-10-09T12:05:00.000Z"));
        const direct = yield* after(
          (s) => s.usageLimits?.windows[0]?.usedPercent === 45,
          TestClock.adjust("5 minutes"),
        );
        expect(direct?.usageLimits?.windows[0]?.usedPercent).toBe(45);
        expect(yield* Ref.get(usageReads)).toBe(readsBefore + 1);
        expect(yield* Ref.get(harness.probeCalls)).toBe(probesBefore);

        email = "next@example.test";
        yield* Ref.set(nextUsage, limits(70, "2026-10-09T12:10:00.000Z"));
        const switched = yield* after(
          (s) => s.auth.email === email && s.usageLimits?.windows[0]?.usedPercent === 70,
          TestClock.adjust("5 minutes"),
        );
        expect(switched?.auth.email).toBe(email);
        expect(yield* Ref.get(harness.probeCalls)).toBe(probesBefore + 1);

        allowed = false;
        const denied = yield* after(
          (s) => s.usageLimits?.needsUsageAccess === true,
          TestClock.adjust("5 minutes"),
        );
        expect(denied?.usageLimits?.windows).toEqual([]);
        const counts = [yield* Ref.get(usageReads), yield* Ref.get(harness.probeCalls)];
        yield* TestClock.adjust("15 minutes");
        yield* Effect.yieldNow;
        expect([yield* Ref.get(usageReads), yield* Ref.get(harness.probeCalls)]).toEqual(counts);
      }),
  );
});

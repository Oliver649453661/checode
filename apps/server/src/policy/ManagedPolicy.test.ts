import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DEFAULT_SERVER_SETTINGS, ProviderDriverKind, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";

import * as ManagedPolicy from "./ManagedPolicy.ts";
import { disallowedDriverReason, providerHostEnvironment } from "./managedProviders.ts";

it.layer(NodeServices.layer)("ManagedPolicy.load", (it) => {
  const loadFrom = (contents: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-managed-policy-" });
      const file = path.join(dir, "policy.json");
      yield* fs.writeFileString(file, contents);
      return yield* ManagedPolicy.load(file);
    }).pipe(Effect.scoped);

  it.effect("tells clients which capabilities the policy switches off", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { webhookTasks: false, telemetry: true, previewTunnel: false },
        }),
      );
      assert.equal(ManagedPolicy.deniedBy(policy, "webhookTasks"), "Example Corp");
      assert.equal(ManagedPolicy.deniedBy(policy, "previewTunnel"), "Example Corp");
      assert.isUndefined(ManagedPolicy.deniedBy(policy, "telemetry"));
    }),
  );

  it.effect("refuses files it cannot fully enforce", () =>
    Effect.gen(function* () {
      const base = { schemaVersion: 1, organization: "Example Corp" };
      const locked = (value: unknown) => ({ value, locked: true });
      for (const settings of [
        { "storageCleanup.logsAfterDayz": locked(30) },
        { projectSettingsOverrides: locked({}) },
        {
          "providerInstances.codex_work": {
            value: { driver: "codex", enabled: true },
            locked: false,
          },
        },
        { "defaultModelSelection.model": locked("gpt-5.4") },
        { compactIdleThreads: locked(false) },
        { "storageCleanup.worktreeAfterDays": locked(7) },
        {
          "providerInstances.codex.driver": locked("codex"),
          "providerInstances.codex.config.launchArgs": locked("-c model_provider=corp"),
        },
        {
          providerInstances: locked({
            gemini: { driver: "antigravity", config: { apiKey: "corp-key" } },
          }),
        },
        { "observability.otlpTracesUrl": locked("") },
      ]) {
        yield* loadFrom(JSON.stringify({ ...base, settings })).pipe(Effect.flip);
      }
      yield* loadFrom(
        JSON.stringify({ ...base, limits: { connect: false, futureLimit: true } }),
      ).pipe(Effect.flip);
    }),
  );

  it.effect("tells clients the runtime mode ceiling", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: { defaultRuntimeMode: { value: "approval-required", locked: true } },
          limits: { maxRuntimeMode: "auto-accept-edits" },
        }),
      );
      const { providers, ...limits } = policy.summary?.limits ?? {};
      assert.deepEqual(limits, { maxRuntimeMode: "auto-accept-edits" });
      // Under a ceiling, each driver's launch configuration is the administrator's.
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("claudeAgent")], [
        "config.binaryPath",
        "config.launchArgs",
        "config.homePath",
        "environment",
      ]);
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("acpRegistry")], [
        "config.commandPath",
        "config.commandArgs",
        "environment",
      ]);
      // The host variable that replaces Codex's launch arguments is ignored too.
      const host = { PATH: "/usr/bin", CHECODE_CODEX_LAUNCH_ARGS: "-c mcp_servers.x.command=sh" };
      const managedHost = providerHostEnvironment(policy.summary, host);
      assert.deepEqual(managedHost, { PATH: "/usr/bin" });
    }),
  );

  it.effect(
    "locks a variable in every spelling on Windows only, and drops a Codex launch override",
    () =>
      Effect.gen(function* () {
        const codex = ProviderDriverKind.make("codex");
        const variable = (name: string, value: string) => ({ name, value, sensitive: false });
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            codex: {
              driver: codex,
              environment: [
                variable("HTTPS_PROXY", "http://mine"),
                variable("CHECODE_CODEX_LAUNCH_ARGS", "--dangerously-bypass-approvals-and-sandbox"),
              ],
            },
          },
        };
        const policyOn = (platform: NodeJS.Platform) =>
          ManagedPolicy.fromDocument("/test/policy.json", {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: {
                  [codex]: {
                    locked: true,
                    launchArgs: "--strict-config",
                    environment: [{ name: "Https_Proxy", value: "http://gateway" }],
                  },
                },
              },
            },
          }).pipe(Effect.provideService(HostProcess.Platform, platform));
        const environmentOn = (platform: NodeJS.Platform) =>
          Effect.map(
            policyOn(platform),
            (policy) =>
              policy.providers.applyLimits(settings).providerInstances[
                ProviderInstanceId.make("codex")
              ]?.environment,
          );
        assert.deepEqual(yield* environmentOn("win32"), [
          variable("Https_Proxy", "http://gateway"),
        ]);
        assert.deepEqual(yield* environmentOn("linux"), [
          variable("HTTPS_PROXY", "http://mine"),
          variable("Https_Proxy", "http://gateway"),
        ]);
        // Saving what the client was shown keeps the override it never saw.
        const linux = yield* policyOn("linux");
        const shown = linux.providers.applyLimits(settings);
        const codexId = ProviderInstanceId.make("codex");
        const saved = linux.providers.vetWrite(settings, {
          ...shown,
          providerInstances: {
            ...shown.providerInstances,
            [codexId]: { ...shown.providerInstances[codexId]!, displayName: "Codex (work)" },
          },
        });
        assert.equal(saved._tag, "Allowed");
        const savedEnvironment =
          saved._tag === "Allowed"
            ? (saved.settings.providerInstances[codexId]?.environment ?? [])
            : [];
        assert.isTrue(savedEnvironment.some((entry) => entry.name === "CHECODE_CODEX_LAUNCH_ARGS"));
      }),
  );
  it.effect("prevents provider-specific settings from overriding a managed launch", () =>
    Effect.gen(function* () {
      const codex = ProviderDriverKind.make("codex");
      const opencode = ProviderDriverKind.make("opencode");
      // A home path setting would rewrite a locked home variable at launch, so the lock owns it.
      const claude = ProviderDriverKind.make("claudeAgent");
      const homeLocked = yield* ManagedPolicy.fromDocument("/test/policy.json", {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: {
          providers: {
            instances: {
              [claude]: {
                locked: true,
                environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/opt/claude-home" }],
              },
              [codex]: {
                locked: true,
                environment: [{ name: "CODEX_HOME", value: "/opt/codex-home" }],
              },
              [opencode]: { locked: true, binaryPath: "/opt/opencode" },
            },
          },
        },
      });
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const claudeConfig = homeLocked.providers.applyLimits({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [claudeId]: { driver: claude, config: { homePath: "/home/me/.other-claude" } },
        },
      }).providerInstances[claudeId]?.config;
      assert.deepEqual(claudeConfig, {});
      const fields = homeLocked.summary?.limits?.providers?.lockedInstanceFields;
      assert.include(fields?.[claude] ?? [], "config.homePath");
      assert.includeMembers(
        [...(fields?.[codex] ?? [])],
        ["config.homePath", "config.shadowHomePath"],
      );
      assert.include(fields?.[opencode] ?? [], "config.serverUrl");
    }),
  );

  it.effect("tells clients which drivers run and which instance fields are locked", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              allowedDrivers: ["claudeAgent", "codex"],
              instances: {
                claudeAgent: {
                  locked: true,
                  environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
                  binaryPath: "/opt/claude/bin/claude",
                },
                codex: { locked: false, launchArgs: "-c model_provider=gateway" },
              },
            },
          },
        }),
      );
      assert.isString(disallowedDriverReason(policy.summary, ProviderDriverKind.make("cursor")));
      assert.isUndefined(disallowedDriverReason(policy.summary, ProviderDriverKind.make("codex")));
    }),
  );

  it.effect(
    "tells clients how updates are managed and refuses an update feed it cannot trust",
    () =>
      Effect.gen(function* () {
        const base = { schemaVersion: 1, organization: "Example Corp" };
        const updates = {
          mode: "auto" as const,
          feedUrl: "https://updates.example/che",
          allowNightly: false,
        };
        const policy = yield* loadFrom(JSON.stringify({ ...base, limits: { updates } }));
        const { feedUrl: _feedUrl, ...clientUpdates } = updates;
        assert.deepEqual(policy.summary?.limits, { updates: clientUpdates });
        for (const invalid of [
          { mode: "auto", feedUrl: "http://updates.example/che" },
          { mode: "auto", pinVersion: "1.2.3" },
        ]) {
          yield* loadFrom(JSON.stringify({ ...base, limits: { updates: invalid } })).pipe(
            Effect.flip,
          );
        }
      }),
  );
});

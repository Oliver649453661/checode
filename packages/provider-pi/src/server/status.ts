// @effect-diagnostics nodeBuiltinImport:off -- Inspects Pi extension directories without expanding checkPiProviderStatus's Effect service requirements.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { resolveProviderProbeTimeoutMs } from "@cheche/provider-core/server/snapshotProbe";
import { probeCachedCliVersion } from "@cheche/provider-core/server/localBinaryProbe";
import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import * as HostProcess from "@cheche/shared/HostProcess";
import {
  ProviderDriverKind,
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderModel,
} from "@cheche/contracts";
import type { PiSettings } from "../settings.ts";
import { causeErrorTag } from "@cheche/shared/observability";
import { resolveSpawnCommand } from "@cheche/shared/shell";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@cheche/provider-core/server/compatibility";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import {
  makePiRpcConnection,
  PiRpcError,
  PiRpcTimeoutError,
  piRecordField as recordField,
  piRecordString as recordString,
} from "./rpc.ts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@cheche/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@cheche/provider-core/server/maintenanceResolver";
import { EMPTY_PI_MODEL_CAPABILITIES, piModelCapabilities } from "./modelCapabilities.ts";
import {
  parsePiDiscoveredCommands,
  withPiBuiltinSlashCommands,
  type PiDiscoveredCommands,
} from "./commands.ts";

const PI_PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PI_RPC_DISCOVERY_TIMEOUT_MS = 30_000;
const PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS = 5_000;

const decodePiAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const PI_DEFAULT_MODEL: ServerProviderModel = {
  slug: "default",
  name: "Pi default",
  isCustom: false,
  capabilities: EMPTY_PI_MODEL_CAPABILITIES,
};

interface PiDiscovery extends PiDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly authenticated: boolean;
  /** Pi's active model when Pi lists no model of its provider, so it cannot start a turn. */
  readonly unavailableActiveModel: { readonly provider: string; readonly id: string } | undefined;
  /** Pi without extensions can load no model, so text generation fails for every entry. */
  readonly textGenerationUnavailable: boolean;
}

function piModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    [PI_DEFAULT_MODEL, ...discovered],
    customModels ?? [],
    EMPTY_PI_MODEL_CAPABILITIES,
  );
}

function parseDiscoveredModels(
  data: unknown,
  state: unknown,
): Result.Result<ReadonlyArray<ServerProviderModel>, PiRpcError> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new PiRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const seen = new Set<string>();
  const parsed: Array<ServerProviderModel> = [];
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new PiRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    parsed.push({
      slug,
      name: recordString(model, "name") ?? slug,
      subProvider: provider,
      isCustom: false,
      capabilities: piModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId
          ? recordString(state, "thinkingLevel")
          : undefined,
      ),
    });
  }
  return Result.succeed(parsed);
}

const makePiDiscoveryConnection = Effect.fnUntraced(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
  textGenerationLaunch = false,
) {
  const launch = buildPiRpcLaunch({
    launchArgs,
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    ephemeral: true,
    disableExtensions: textGenerationLaunch,
    disableTools: textGenerationLaunch,
    shortLived: true,
  });
  const connection = yield* makePiRpcConnection({
    command: piSettings.binaryPath || "pi",
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  return connection;
});

// A failed response echoes Pi's own `command` field as the operation, so log only names we sent.
const PI_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "get_state",
  "get_available_models",
  "get_commands",
]);

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

const readPiInventory = Effect.fn("PiProviderStatus.readPiInventory")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(piSettings, environment, launchArgs, cwd);
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  const commandsData = yield* connection
    .request({ type: "get_commands" }, timeoutMs)
    .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

// Text generation runs Pi with --no-extensions, so it cannot load models that an
// extension or package registers. Listing models with that launch tells them apart.
const discoverPiTextGenerationModelSlugs = Effect.fn(
  "PiProviderStatus.discoverPiTextGenerationModelSlugs",
)(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    true,
  );
  const modelsData = yield* connection.request({ type: "get_available_models" });
  const models = yield* Effect.fromResult(parseDiscoveredModels(modelsData, undefined));
  return new Set(models.map((model) => model.slug));
}, Effect.scoped);

const MAX_PI_TEXTGEN_CACHE_ENTRIES = 64;

interface PiTextGenCacheEntry {
  readonly discoveredSlugsKey: string;
  readonly textGenerationModelSlugs: ReadonlySet<string>;
}

const piTextGenCacheBySpawner = new WeakMap<
  ChildProcessSpawner.ChildProcessSpawner["Service"],
  Map<string, PiTextGenCacheEntry>
>();

function getPiTextGenCache(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Map<string, PiTextGenCacheEntry> {
  let cache = piTextGenCacheBySpawner.get(spawner);
  if (cache === undefined) {
    cache = new Map();
    piTextGenCacheBySpawner.set(spawner, cache);
  }
  return cache;
}

function hasExplicitPiExtensionArg(launchArgs: ReadonlyArray<string>): boolean {
  return launchArgs.some(
    (arg) =>
      arg === "--extension" ||
      arg === "-e" ||
      arg.startsWith("--extension=") ||
      arg.startsWith("-e="),
  );
}

function hasNoExtensionsArg(launchArgs: ReadonlyArray<string>): boolean {
  return launchArgs.some((arg) => arg === "--no-extensions" || arg === "-ne");
}

function nonEmptySettingList(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function readEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[key];
  const lower = key.toLowerCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toLowerCase() === lower) return value;
  }
  return undefined;
}

const decodePiSettingsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const inspectPiExtensionState = Effect.fn("PiProviderStatus.inspectPiExtensionState")(function* (
  launchArgs: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const explicit = hasExplicitPiExtensionArg(launchArgs);
  if (!explicit && hasNoExtensionsArg(launchArgs)) {
    return { hasExtensions: false, fingerprint: "disabled" } as const;
  }
  const platform = yield* HostProcess.Platform;
  const home =
    readEnvValue(environment, "HOME", platform)?.trim() ||
    (platform === "win32"
      ? readEnvValue(environment, "USERPROFILE", platform)?.trim()
      : undefined) ||
    (yield* HostProcess.HomeDirectory);
  const rawAgentDir = readEnvValue(environment, "PI_CODING_AGENT_DIR", platform)?.trim();
  const agentDir = rawAgentDir
    ? expandHomePath(rawAgentDir, home)
    : NodePath.join(home, ".pi", "agent");
  const candidateRoots = [agentDir, ...(cwd ? [NodePath.join(cwd, ".pi")] : [])];

  return yield* Effect.promise(async () => {
    let hasExtensions = explicit;
    const fingerprintParts: Array<string> = [explicit ? "explicit" : "scan", launchArgs.join("\0")];
    for (const root of candidateRoots) {
      const extDir = NodePath.join(root, "extensions");
      try {
        const stat = await NodeFSP.stat(extDir);
        if (stat.isDirectory()) {
          const entries = (await NodeFSP.readdir(extDir))
            .filter((name) => !name.startsWith("."))
            .toSorted();
          if (entries.length > 0) hasExtensions = true;
          fingerprintParts.push(`ext:${extDir}:${stat.mtimeMs}:${entries.join(",")}`);
        }
      } catch {
        fingerprintParts.push(`ext:${extDir}:0`);
      }

      const settingsFile = NodePath.join(root, "settings.json");
      try {
        const stat = await NodeFSP.stat(settingsFile);
        if (stat.isFile()) {
          fingerprintParts.push(`cfg:${settingsFile}:${stat.size}:${stat.mtimeMs}`);
          if (!hasExtensions && stat.size <= 1024 * 1024) {
            const parsed = decodePiSettingsJson(await NodeFSP.readFile(settingsFile, "utf8"));
            if (
              Option.isSome(parsed) &&
              (nonEmptySettingList(parsed.value.extensions) ||
                nonEmptySettingList(parsed.value.packages))
            ) {
              hasExtensions = true;
            }
          }
        }
      } catch {
        fingerprintParts.push(`cfg:${settingsFile}:0`);
      }
    }
    return {
      hasExtensions,
      fingerprint: fingerprintParts.join("|"),
    } as const;
  });
});

const runTextGenerationModelProbe = (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) =>
  discoverPiTextGenerationModelSlugs(piSettings, environment, launchArgs, cwd).pipe(
    // Pi exits before answering when launch args name a provider only an extension registers.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" && (error.operation === "read" || error.operation === "exit"),
      () => Effect.succeed(new Set<string>()),
    ),
    Effect.orElseSucceed(() => undefined),
    Effect.timeoutOrElse({
      duration: PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS,
      orElse: () => Effect.void,
    }),
  );

const discoverPiViaRpc = Effect.fn("PiProviderStatus.discoverPiViaRpc")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const timeoutMs = resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
  const extensionState = yield* inspectPiExtensionState(launchArgs, environment, cwd);
  const textGenCache = getPiTextGenCache(spawner);
  const textGenCacheKey = `${piSettings.binaryPath || "pi"}\0${extensionState.fingerprint}`;
  const cachedTextGen = extensionState.hasExtensions
    ? textGenCache.get(textGenCacheKey)
    : undefined;

  // Cold miss with extensions forks the optional probe in parallel so latency stays bounded.
  const textGenerationModelSlugsFiber =
    extensionState.hasExtensions && cachedTextGen === undefined
      ? yield* runTextGenerationModelProbe(piSettings, environment, launchArgs, cwd).pipe(
          Effect.forkScoped,
        )
      : undefined;
  const { stateData, modelsData, commandsData } = yield* readPiInventory(
    piSettings,
    environment,
    launchArgs,
    timeoutMs,
    cwd,
  ).pipe(
    // Pi's RPC mode reads stdin only after session_start, so a startup dialog (an MCP adapter asking
    // to approve a project server) can never be answered and Pi exits. Retry declining project trust
    // unless the user chose a trust mode, so trusted projects keep their project-local models.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" &&
        (error.operation === "read" || error.operation === "exit") &&
        !launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg)),
      () =>
        readPiInventory(piSettings, environment, [...launchArgs, "--no-approve"], timeoutMs, cwd),
    ),
  );
  const discoveredModels = yield* Effect.fromResult(parseDiscoveredModels(modelsData, stateData));
  const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
  const discoveredSlugsKey = discoveredModels
    .map((model) => model.slug)
    .toSorted()
    .join("\0");

  let textGenerationModelSlugs: ReadonlySet<string> | undefined;
  if (!extensionState.hasExtensions) {
    textGenerationModelSlugs = new Set(discoveredModels.map((model) => model.slug));
  } else if (textGenerationModelSlugsFiber !== undefined) {
    const joined = yield* Fiber.join(textGenerationModelSlugsFiber);
    textGenerationModelSlugs = joined instanceof Set ? joined : undefined;
  } else if (
    cachedTextGen !== undefined &&
    cachedTextGen.discoveredSlugsKey === discoveredSlugsKey
  ) {
    textGenerationModelSlugs = cachedTextGen.textGenerationModelSlugs;
  } else {
    const probed = yield* runTextGenerationModelProbe(piSettings, environment, launchArgs, cwd);
    textGenerationModelSlugs = probed instanceof Set ? probed : undefined;
  }

  if (extensionState.hasExtensions && textGenerationModelSlugs !== undefined) {
    textGenCache.delete(textGenCacheKey);
    textGenCache.set(textGenCacheKey, {
      discoveredSlugsKey,
      textGenerationModelSlugs,
    });
    if (textGenCache.size > MAX_PI_TEXTGEN_CACHE_ENTRIES) {
      const oldest = textGenCache.keys().next().value;
      if (oldest !== undefined) textGenCache.delete(oldest);
    }
  }
  // Pi lists only models of providers it holds credentials for, including extension, virtual and
  // --api-key ones. Turns need only the provider's credentials, so uncatalogued model ids still run.
  const activeModel = recordField(stateData, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  return {
    models:
      textGenerationModelSlugs === undefined
        ? discoveredModels
        : discoveredModels.map((model) =>
            textGenerationModelSlugs.has(model.slug)
              ? model
              : { ...model, supportsTextGeneration: false },
          ),
    slashCommands: withPiBuiltinSlashCommands(slashCommands),
    skills,
    authenticated: discoveredModels.length > 0,
    unavailableActiveModel:
      activeProvider !== undefined &&
      activeModelId !== undefined &&
      !discoveredModels.some((model) => model.subProvider === activeProvider)
        ? { provider: activeProvider, id: activeModelId }
        : undefined,
    textGenerationUnavailable: textGenerationModelSlugs?.size === 0,
  } satisfies PiDiscovery;
}, Effect.scoped);

export const discoverPiCommandsForCwd = Effect.fn("discoverPiCommandsForCwd")(
  function* (piSettings: PiSettings, environment: NodeJS.ProcessEnv, cwd: string) {
    const launchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
    if (!launchArgs.ok) {
      return yield* new PiRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const connection = yield* makePiDiscoveryConnection(
      piSettings,
      providerProbeEnvironment(environment),
      launchArgs.args,
      cwd,
    );
    // A failed read must not replace a previously usable workspace catalog with an empty one.
    const commandsData = yield* connection.request(
      { type: "get_commands" },
      resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    );
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return { slashCommands: withPiBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  (effect, _settings, environment) => {
    const timeoutMs = resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new PiRpcTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
  },
);

export const runPiVersionCommand = Effect.fn("PiProviderStatus.runPiVersionCommand")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = piSettings.binaryPath || "pi";
  return yield* probeCachedCliVersion({
    command,
    environment,
    cacheNamespace: "pi:version",
    shouldCache: (result) => result.code === 0 && parseCliVersionResult(result) !== null,
    run: Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], {
        env: environment,
      });
      return yield* spawnAndCollect(
        command,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: environment,
          shell: spawnCommand.shell,
          ...(cwd === undefined ? {} : { cwd }),
        }),
      );
    }),
  });
});

/**
 * Explains why Pi's active model cannot start a turn. Asks `pi auth check` whether credentials
 * are missing, without refreshing or printing them. That command cannot see
 * extension providers or a runtime --api-key, so it only refines Pi's own unavailable verdict,
 * and is skipped when launch args supply the key.
 */
const describeUnavailablePiModel = Effect.fn("PiProviderStatus.describeUnavailablePiModel")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    launchArgs: ReadonlyArray<string>,
    model: { readonly provider: string; readonly id: string },
  ) {
    const label = `Pi default (${model.provider}/${model.id})`;
    const unavailable = `${label} uses ${model.provider}, which has no available models in Pi. Choose another model, or check that provider's setup and the Pi launch arguments.`;
    if (launchArgs.includes("--api-key")) {
      return unavailable;
    }
    const command = piSettings.binaryPath || "pi";
    const output = yield* resolveSpawnCommand(
      command,
      ["auth", "check", "--provider", model.provider, "--json", "--no-refresh"],
      { env: environment },
    ).pipe(
      Effect.flatMap((spawnCommand) =>
        spawnAndCollect(
          command,
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env: environment,
            shell: spawnCommand.shell,
          }),
        ),
      ),
      Effect.timeout(resolveProviderProbeTimeoutMs("pi", DEFAULT_TIMEOUT_MS, environment)),
      Effect.option,
    );
    const missingCredentials = Option.exists(
      Option.flatMap(output, (result) => decodePiAuthCheck(result.stdout)),
      (check) => check.reason === "credentials_not_configured",
    );
    return missingCredentials
      ? `${label} has no credentials configured for ${model.provider}. Choose another model, or run \`pi\` in a terminal and use /login or configure its API key.`
      : unavailable;
  },
);

export const buildInitialPiProviderSnapshot = Effect.fn(
  "PiProviderStatus.buildInitialPiProviderSnapshot",
)(function* (piSettings: PiSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = piModelsFromSettings(piSettings.customModels);
  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in CheCode settings.",
      },
    });
  }
  return buildServerProvider({
    presentation: PI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Pi CLI availability...",
    },
  });
});

export const checkPiProviderStatus = Effect.fn("checkPiProviderStatus")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = piModelsFromSettings(piSettings.customModels);

  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in CheCode settings.",
      },
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runPiVersionCommand(piSettings, probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("pi", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Pi CLI health check failed.", { errorTag: error._tag });
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Pi CLI could not be found. Download Pi in provider settings or select an existing executable."
          : "Failed to execute Pi CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but timed out while running `pi --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but failed to run.",
      },
    });
  }

  if (version === null) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "CheCode could not determine the Pi version. Update Pi, then refresh its status.",
      },
    });
  }

  // Stop before discovery: releases the policy rates broken persist background
  // set_thinking_level requests as the user's global default.
  const broken = brokenVersionDetail({
    name: "Pi",
    version,
    advisory: yield* compatibility(ProviderDriverKind.make("pi"), version),
  });
  if (broken !== undefined) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      },
    });
  }

  const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const discoveryExit = yield* discoverPiViaRpc(
    piSettings,
    probeEnvironment,
    resolvedLaunchArgs.args,
    cwd,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    ),
    Effect.exit,
  );
  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("Pi RPC discovery failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && PI_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but CheCode could not refresh its models and commands. The live session will retry startup.",
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but model and command discovery needs interactive input. The live session will handle it.",
      },
    });
  }

  const discovery = discoveryExit.value.value;
  const models = piModelsFromSettings(piSettings.customModels, discovery.models);
  const message = !discovery.authenticated
    ? "Pi has no usable models. Run `pi` in a terminal and use /login, or configure an API key in ~/.pi/agent."
    : discovery.unavailableActiveModel === undefined
      ? undefined
      : yield* describeUnavailablePiModel(
          piSettings,
          probeEnvironment,
          resolvedLaunchArgs.args,
          discovery.unavailableActiveModel,
        );
  return {
    ...buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        // Other Pi models still work when only the default is unavailable, so keep the picker usable.
        status: discovery.authenticated ? "ready" : "warning",
        auth: { status: discovery.authenticated ? "authenticated" : "unauthenticated", type: "pi" },
        ...(message === undefined ? {} : { message }),
      },
    }),
    ...(discovery.textGenerationUnavailable ? { supportsTextGeneration: false } : {}),
  };
});

export const enrichPiSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Pi version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};

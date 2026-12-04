import { resolveProviderProbeTimeoutMs } from "@cheche/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
  type ServerProviderSlashCommand,
} from "@cheche/contracts";
import { createModelCapabilities } from "@cheche/shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@cheche/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@cheche/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@cheche/provider-core/server/managedProvider";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@cheche/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@cheche/provider-core/server/snapshotProbe";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";
import {
  withUsageAccess,
  resolveUsageLimitsAfterProbe,
} from "@cheche/provider-core/server/usageLimits";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const TURN_USAGE_REFRESH_COOLDOWN_MS = 60_000;
const ACTIVE_USAGE_REFRESH_INTERVAL_MS = 3 * 60_000;
const RECENT_ACTIVITY_WINDOW_MS = 15 * 60_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";

function hasExpiredUsageWindow(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): boolean {
  if (!limits || limits.unavailable) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  return limits.windows.some((window) => {
    if (!window.resetsAt) return false;
    const resetMs = Date.parse(window.resetsAt);
    return (
      Number.isFinite(resetMs) &&
      resetMs <= nowMs &&
      (!Number.isFinite(checkedAtMs) || resetMs > checkedAtMs)
    );
  });
}

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type ThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: ThinkingConfig | null,
): ThinkingConfig | null | undefined {
  if (existing === undefined) return undefined;
  if (next === null) return null;
  if (existing === null) return undefined;
  return selectOptionValues(next).includes(existing.currentValue)
    ? { ...next, currentValue: existing.currentValue }
    : next;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model; an unobserved model reports none so the registry keeps its cached ones.
        capabilities: thinkingCapabilities(observed),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(
  error: EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility,
): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

interface AntigravityProviderOptions {
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly probeUsage?: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProviderUsageLimits>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse & { readonly invalidatedVersion?: string },
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in CheCode settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
  });
  // Skills from the registry's last scan of each folder. A folder without them stays pending so it is scanned.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  // Commands of folders whose draft entry a skill scan dropped, so later scans still report them.
  const workspaceCommands = new Map<string, ServerProvider["slashCommands"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>();
  let defaultModelSlug: string | undefined;
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    if (authoritative) {
      thinkingLevels.set(model.currentValue, next);
      return;
    }
    const merged = mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next);
    if (merged !== undefined) {
      thinkingLevels.set(model.currentValue, merged);
    }
  };
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );
  const scope = yield* Effect.scope;
  const usagePermit = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const lastUsageRefreshAtRef = yield* Ref.make<number | null>(null);
  const lastActivityAtRef = yield* Ref.make<number | null>(null);
  const deferredUsageRefreshRef = yield* Ref.make<{
    readonly token: symbol;
    fiber: Fiber.Fiber<void, never> | null;
    cancelled: boolean;
  } | null>(null);
  const usageAccess = options.usageAccess ?? Effect.succeed(false);
  let accountChanged = yield* Deferred.make<void>();
  const cancelDeferredUsageRefresh = Effect.gen(function* () {
    const pending = yield* Ref.getAndSet(deferredUsageRefreshRef, null);
    if (pending !== null) {
      pending.cancelled = true;
      if (pending.fiber !== null) {
        yield* Fiber.interrupt(pending.fiber).pipe(Effect.ignore);
      }
    }
  });
  const cancelAccountReads = Effect.suspend(() => {
    const previous = accountChanged;
    accountChanged = Deferred.makeUnsafe<void>();
    return Deferred.succeed(previous, undefined).pipe(
      Effect.andThen(cancelDeferredUsageRefresh),
      Effect.andThen(Ref.set(lastUsageRefreshAtRef, null)),
      Effect.andThen(Ref.set(lastActivityAtRef, null)),
    );
  });
  const canAutoRefreshUsage = (draft: ServerProviderDraft): boolean =>
    settings.enabled &&
    options.probeUsage !== undefined &&
    draft.installed &&
    draft.auth.status !== "unauthenticated" &&
    draft.usageLimits?.needsUsageAccess !== true &&
    draft.usageLimits?.unavailable?.reason !== "unsupported";
  const refreshUsage = Effect.fn("AntigravityProvider.refreshUsage")(function* (refreshOptions?: {
    readonly onlyIfMissing?: boolean;
  }) {
    const probeUsage = options.probeUsage;
    if (!settings.enabled || !probeUsage) return;
    const account = accountChanged;
    // Coalesce concurrent quota probes so at most one probe waits behind an active `agy usage` run.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                usagePermit.withPermits(1)(
                  release.pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        const { draft } = yield* SubscriptionRef.get(metadata);
                        if (
                          account !== accountChanged ||
                          !draft.installed ||
                          draft.auth.status === "unauthenticated" ||
                          (refreshOptions?.onlyIfMissing === true &&
                            draft.usageLimits !== undefined)
                        )
                          return;
                        yield* cancelDeferredUsageRefresh;
                        const reading = yield* Effect.raceFirst(
                          withUsageAccess(usageAccess, probeUsage(draft)).pipe(Effect.asSome),
                          Deferred.await(account).pipe(Effect.as(Option.none())),
                        );
                        if (Option.isNone(reading)) return;
                        const limits = reading.value;
                        const completedAt = yield* Clock.currentTimeMillis;
                        if (account === accountChanged) {
                          yield* Ref.set(lastUsageRefreshAtRef, completedAt);
                        }
                        yield* SubscriptionRef.updateSome(metadata, (state) =>
                          account === accountChanged &&
                          state.draft.installed &&
                          state.draft.auth.status !== "unauthenticated"
                            ? Option.some({
                                ...state,
                                draft: {
                                  ...state.draft,
                                  usageLimits: resolveUsageLimitsAfterProbe({
                                    published: state.draft.usageLimits,
                                    probed: limits,
                                  }),
                                },
                              })
                            : Option.none(),
                        );
                      }),
                    ),
                  ),
                ),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });
  const scheduleDeferredUsageRefresh = Effect.fn(
    "AntigravityProvider.scheduleDeferredUsageRefresh",
  )(function* (delayMs: number) {
    const account = accountChanged;
    const token = Symbol();
    const clampedDelayMs = Math.max(0, delayMs);
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(deferredUsageRefreshRef)) !== null) return;
        const entry: {
          readonly token: symbol;
          fiber: Fiber.Fiber<void, never> | null;
          cancelled: boolean;
        } = { token, fiber: null, cancelled: false };
        yield* Ref.set(deferredUsageRefreshRef, entry);
        const fiber = yield* restore(
          Effect.sleep(clampedDelayMs).pipe(
            Effect.andThen(
              Ref.modify(deferredUsageRefreshRef, (current) =>
                current?.token === token ? ([true, null] as const) : ([false, current] as const),
              ),
            ),
            Effect.flatMap((stillOwner) =>
              stillOwner && !entry.cancelled && account === accountChanged
                ? refreshUsage()
                : Effect.void,
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Ref.update(deferredUsageRefreshRef, (current) =>
              current?.token === token ? null : current,
            ),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        entry.fiber = fiber;
        if (entry.cancelled) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      }),
    );
  });
  const refreshUsageAfterTurn = Effect.fn("AntigravityProvider.refreshUsageAfterTurn")(
    function* () {
      const { draft } = yield* SubscriptionRef.get(metadata);
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(lastActivityAtRef, now);
      if (!canAutoRefreshUsage(draft)) return;
      const last = yield* Ref.get(lastUsageRefreshAtRef);
      if (last === null || now - last >= TURN_USAGE_REFRESH_COOLDOWN_MS) {
        yield* refreshUsage();
        return;
      }
      yield* scheduleDeferredUsageRefresh(TURN_USAGE_REFRESH_COOLDOWN_MS - (now - last));
    },
  );

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const incompatible = failure?._tag === "AntigravityProbeIncompatibility" ? failure : undefined;
    const version = incompatible?.version ?? initialized?.agentInfo?.version;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const detail = failure?._tag === "ProviderSetupError" ? failure.detail : incompatible?.detail;
    const errorMessage =
      initialized !== undefined
        ? undefined
        : detail !== undefined
          ? detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const previousVersion =
        initialized?.invalidatedVersion === draft.version ? null : draft.version;
      const authenticated = draft.auth.status === "authenticated";
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? previousVersion : version || previousVersion,
          status: errorMessage ? "error" : authenticated ? "ready" : "warning",
          checkedAt: updatedAt,
          ...(missingInstallation
            ? {
                usageLimits: undefined,
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration:
                  supportsTextGeneration && draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const next = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    if (
      initialized !== undefined &&
      next.draft.auth.status === "authenticated" &&
      next.draft.usageLimits !== undefined &&
      canAutoRefreshUsage(next.draft)
    ) {
      const now = yield* Clock.currentTimeMillis;
      const last = yield* Ref.get(lastUsageRefreshAtRef);
      const lastActivity = yield* Ref.get(lastActivityAtRef);
      const cooldownElapsed = last === null || now - last >= TURN_USAGE_REFRESH_COOLDOWN_MS;
      const withinRecentActivityWindow =
        lastActivity !== null && now - lastActivity <= RECENT_ACTIVITY_WINDOW_MS;
      const recentlyActive =
        withinRecentActivityWindow &&
        (last === null || now - last >= ACTIVE_USAGE_REFRESH_INTERVAL_MS);
      const needsRefresh =
        hasExpiredUsageWindow(next.draft.usageLimits, now) ||
        (withinRecentActivityWindow &&
          next.draft.usageLimits.unavailable?.reason === "probeFailed") ||
        recentlyActive;
      if (cooldownElapsed && needsRefresh) {
        yield* refreshUsage().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope, { startImmediately: true }),
        );
      }
    }
    return yield* options.stampIdentity(next.draft);
  });

  const maintenanceCapabilities =
    options.maintenanceCapabilities ??
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: ProviderDriverKind.make("antigravity"),
      packageName: null,
    });
  const managed = yield* makeManagedServerProvider({
    enrichmentOwnsUsageLimits: true,
    resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    enrichSnapshot: ({ publishSnapshot }) =>
      SubscriptionRef.changes(metadata).pipe(
        Stream.runForEach((state) =>
          options.stampIdentity(state.draft).pipe(Effect.flatMap(publishSnapshot)),
        ),
      ),
  });

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
  ) {
    if (!settings.enabled) return;
    const authoritative = session?.resumed !== true;
    if (authoritative) {
      const modelSlug = sessionModelSlug(started.sessionSetupResult);
      if (modelSlug) defaultModelSlug = modelSlug;
    }
    observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return [supportedRuntimeModes, state] as const;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const skills = cwd ? discoveredSkills.get(cwd) : undefined;
      const next = {
        authRevision: state.authRevision + 1,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
            defaultModel: defaultModelSlug,
            authoritative,
          }),
          supportedRuntimeModes,
          supportsTextGeneration,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands:
                      workspace?.slashCommands ?? workspaceCommands.get(cwd) ?? draft.slashCommands,
                    skills: skills ?? workspace?.skills ?? [],
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      return [draft.supportedRuntimeModes, next] as const;
    });
    yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    yield* Ref.set(lastActivityAtRef, yield* Clock.currentTimeMillis);
    if (
      options.probeUsage &&
      (before.draft.auth.status !== "authenticated" || !before.draft.usageLimits)
    ) {
      yield* refreshUsage(
        before.draft.auth.status === "authenticated" ? { onlyIfMissing: true } : undefined,
      ).pipe(Effect.forkIn(scope));
    }
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    observeThinkingLevels(configOptions, authoritative);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
      defaultModel: defaultModelSlug,
      authoritative,
    });
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated" || Equal.equals(state.draft.models, models)) {
        return Option.none();
      }
      return Option.some({ ...state, draft: { ...state.draft, models } });
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const skills = cwd ? discoveredSkills.get(cwd) : undefined;
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          slashCommands,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands,
                    skills:
                      skills ??
                      state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)?.skills ??
                      [],
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      };
    });
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    if (!settings.enabled) return;
    yield* cancelAccountReads;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => [
      state.draft.supportedRuntimeModes,
      {
        authRevision: state.authRevision + 1,
        draft: {
          ...state.draft,
          usageLimits: undefined,
          auth: {
            status: "unauthenticated",
            ...(usesCredentials ? options.auth : {}),
          },
          status: "warning",
          message: signInMessage,
          checkedAt: updatedAt,
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [],
          supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
          supportsTextGeneration: false,
        },
      } satisfies AntigravityProviderState,
    ]);
    yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    discoveredSkills.clear();
    workspaceCommands.clear();
    thinkingLevels.clear();
    defaultModelSlug = undefined;
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (skills) {
      discoveredSkills.set(cwd, skills);
      if (workspace) workspaceCommands.set(cwd, workspace.slashCommands);
      // The registry keeps the folder it scans. Changing the entry mid-scan would discard the scan.
      yield* SubscriptionRef.updateSome(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? Option.some({
              ...state,
              draft: {
                ...state.draft,
                workspaceSnapshots: state.draft.workspaceSnapshots.filter(
                  (entry) => entry.cwd !== cwd,
                ),
              },
            })
          : Option.none(),
      );
    }
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    const slashCommands = workspace?.slashCommands ?? workspaceCommands.get(cwd);
    return slashCommands
      ? { ...snapshot, slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      refreshUsage: refreshUsage(),
      refreshUsageAfterTurn: refreshUsageAfterTurn(),
    },
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    onSignedIn: cancelAccountReads.pipe(
      Effect.andThen(
        SubscriptionRef.updateSome(metadata, (state) =>
          state.draft.usageLimits
            ? Option.some({ ...state, draft: { ...state.draft, usageLimits: undefined } })
            : Option.none(),
        ),
      ),
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
  };
});

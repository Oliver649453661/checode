import {
  AntigravitySettings,
  CodexSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderSetupInput,
} from "@cheche/contracts";
import { resolveCommandPath } from "@cheche/shared/shell";
import { recipeForDriver, supportsManagedRecipe } from "@cheche/provider-setup";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ServerConfig from "../config.ts";
import {
  makeManagedRecipeController,
  type ManagedRecipeInstallationError,
} from "./ManagedRecipeInstallation.ts";
import { buildManagedVersionAdvisory } from "./managedProviderUpdate.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { mergeProviderInstanceEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import * as HostProcess from "@cheche/shared/HostProcess";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

export class ProviderInstallation extends Context.Service<
  ProviderInstallation,
  {
    readonly start: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderInstallCancelInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    readonly remove: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly getManagedState?: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstallState | undefined>;
    readonly checkManagedUpdate?: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstallState | undefined>;
    readonly updateManagedInstance?: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
  }
>()("che/provider/providerInstallation") {}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const managedBaseDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.baseDir : undefined;
  const syncManagedDriverAdvisories = Effect.fn("ProviderInstallation.syncManagedDriverAdvisories")(
    function* (driver: ProviderDriverKind, state: ProviderInstallState) {
      if (!providers.setManagedVersionAdvisory) return;
      const allInstances = yield* instances.listInstances;
      const matching = allInstances.filter((instance) => instance.driverKind === driver);
      if (matching.length === 0) return;
      const entries = yield* settings.getSettings.pipe(
        Effect.map(deriveProviderInstanceConfigMap),
        Effect.orElseSucceed(() => ({}) as ReturnType<typeof deriveProviderInstanceConfigMap>),
      );
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const recipe = recipeForDriver(driver);
      const isCodex = driver === ProviderDriverKind.make("codex");
      const advisory = buildManagedVersionAdvisory({ driver, state, checkedAt });
      for (const instance of matching) {
        const rawConfig = entries[instance.instanceId]?.config;
        let usesManaged = instance.enabled;
        if (usesManaged && isCodex) {
          const decoded = yield* decodeCodexSettings(rawConfig ?? {}).pipe(Effect.option);
          usesManaged =
            Option.isSome(decoded) &&
            decoded.value.setupMode === "managed" &&
            (!decoded.value.binaryPath || decoded.value.binaryPath === "codex");
        } else if (usesManaged && driver === ANTIGRAVITY) {
          const decoded = yield* decodeAntigravitySettings(rawConfig ?? {}).pipe(Effect.option);
          usesManaged = Option.isSome(decoded) && !decoded.value.binaryPath;
        } else if (usesManaged && recipe) {
          const configuredBinary = hasBinaryPath(rawConfig) ? rawConfig.binaryPath.trim() : "";
          usesManaged = configuredBinary.length === 0 || configuredBinary === recipe.commandName;
        }
        yield* Effect.sync(() => providers.setManagedVersionAdvisory).pipe(
          Effect.flatMap((setAdvisory) =>
            setAdvisory
              ? setAdvisory({
                  instanceId: instance.instanceId,
                  advisory: usesManaged ? advisory : null,
                })
              : Effect.void,
          ),
          Effect.ignoreCause,
        );
      }
    },
  );

  const recipeControllers = yield* Cache.makeWith(
    Effect.fn("ProviderInstallation.getRecipeController")(function* (driver: ProviderDriverKind) {
      const recipe = recipeForDriver(driver);
      if (recipe) {
        return yield* makeManagedRecipeController(driver, recipe, managedBaseDir, scope);
      }
      return undefined;
    }),
    {
      capacity: Infinity,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  const watchedOperations = new Set<string>();

  const readEntries = Effect.fn("ProviderInstallation.readEntries")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
          }),
      ),
    );
    return deriveProviderInstanceConfigMap(current);
  });

  const requireInstance = Effect.fn("ProviderInstallation.requireInstance")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    managedOnly = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    if (!instance) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Managed installation is not available for this provider instance.",
      });
    }
    const isCodex = instance.driverKind === ProviderDriverKind.make("codex");
    const recipeCtrl = yield* Cache.get(recipeControllers, instance.driverKind);
    if (instance.driverKind !== ANTIGRAVITY && !isCodex && !recipeCtrl) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Managed installation is not available for this provider instance.",
      });
    }
    if (recipeCtrl) {
      const recipe = recipeForDriver(instance.driverKind);
      if (
        recipe &&
        !supportsManagedRecipe(recipe) &&
        (operation === "install" ||
          (operation === "observe-install" && !(yield* recipeCtrl.state).canRemove))
      ) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: `${recipe.displayName} has no managed CLI release for this operating system and architecture.`,
        });
      }
      if (managedOnly && recipe) {
        const entries = yield* readEntries(instanceId, operation);
        const rawConfig = entries[instanceId]?.config;
        const configuredBinary = hasBinaryPath(rawConfig) ? rawConfig.binaryPath.trim() : "";
        if (configuredBinary.length > 0 && configuredBinary !== recipe.commandName) {
          return yield* new ProviderSetupError({
            instanceId,
            operation,
            detail:
              "This provider runs a custom executable. Clear Command in its settings to manage installation in CheCode.",
          });
        }
      }
      return { installation: recipeCtrl, driver: instance.driverKind };
    }
    const installation = isCodex ? codexInstallation : antigravityInstallation;
    const entries = yield* readEntries(instanceId, operation);
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const config = isCodex
      ? yield* decodeCodexSettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        )
      : yield* decodeAntigravitySettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        );
    if (managedOnly && config.binaryPath && (!isCodex || config.binaryPath !== "codex")) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This provider runs a custom executable. Clear Command in its settings to manage installation in CheCode.",
      });
    }
    if (isCodex && (!("setupMode" in config) || config.setupMode !== "managed")) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Choose managed setup to install Codex in CheCode.",
      });
    }
    return { installation, driver: instance.driverKind };
  });

  const failure =
    (instanceId: ProviderInstanceId) =>
    (
      error:
        | AntigravityInstallation.AntigravityInstallationError
        | CodexInstallation.CodexInstallationError
        | ManagedRecipeInstallationError,
    ) =>
      new ProviderSetupError({ instanceId, operation: error.operation, detail: error.detail });

  const refreshManagedDriverInstances = Effect.fn(
    "ProviderInstallation.refreshManagedDriverInstances",
  )(function* (instanceId: ProviderInstanceId, driver: ProviderDriverKind) {
    const entries = yield* readEntries(instanceId, "install");
    for (const instance of yield* instances.listInstances) {
      if (instance.driverKind !== driver || !instance.enabled) {
        continue;
      }
      if (driver === ANTIGRAVITY) {
        if (!instance.refreshModels) continue;
        const config = yield* decodeAntigravitySettings(
          entries[instance.instanceId]?.config ?? {},
        ).pipe(Effect.option);
        if (Option.isNone(config) || config.value.binaryPath) continue;
        yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
      }
      if (instance.invalidateCaches) {
        yield* instance.invalidateCaches.pipe(Effect.ignore({ log: true }));
      }
      yield* providers.refreshInstance(instance.instanceId).pipe(Effect.ignore({ log: true }));
    }
  });

  // The Antigravity driver can start an update with no Settings client connected. Observe
  // the shared controller once and ignore later version checks for the same installation.
  yield* antigravityInstallation.changes.pipe(
    Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
    Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    Stream.runForEach((state) =>
      syncManagedDriverAdvisories(ANTIGRAVITY, state).pipe(
        Effect.andThen(
          refreshManagedDriverInstances(defaultInstanceIdForDriver(ANTIGRAVITY), ANTIGRAVITY),
        ),
        Effect.ignore({ log: true }),
      ),
    ),
    Effect.forkIn(scope, { startImmediately: true }),
  );

  const startInternal = Effect.fn("ProviderInstallation.startInternal")(function* (
    input: ProviderSetupInput,
    options?: { readonly skipPostRefresh?: boolean },
  ) {
    const { installation, driver } = yield* requireInstance(input.instanceId, "install", true);
    const started = yield* installation.start.pipe(Effect.mapError(failure(input.instanceId)));
    const opId = started.operationId;
    if (
      driver !== ANTIGRAVITY &&
      !options?.skipPostRefresh &&
      opId !== null &&
      !watchedOperations.has(opId)
    ) {
      watchedOperations.add(opId);
      yield* installation.changes.pipe(
        Stream.filter(
          (state) =>
            state.operationId !== opId ||
            state.phase === "succeeded" ||
            state.phase === "failed" ||
            state.phase === "cancelled",
        ),
        Stream.runHead,
        Effect.flatMap((result) =>
          Option.isSome(result) &&
          result.value.operationId === opId &&
          result.value.phase === "succeeded"
            ? syncManagedDriverAdvisories(driver, result.value).pipe(
                Effect.andThen(refreshManagedDriverInstances(input.instanceId, driver)),
              )
            : Effect.void,
        ),
        Effect.ignore({ log: true }),
        Effect.ensuring(Effect.sync(() => watchedOperations.delete(opId))),
        Effect.forkIn(scope),
      );
    }
    return started;
  });

  const start = Effect.fn("ProviderInstallation.start")(function* (input: ProviderSetupInput) {
    return yield* startInternal(input);
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { installation } = yield* requireInstance(input.instanceId, "cancel-install");
    return yield* installation
      .cancel(input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireInstance(input.instanceId, "observe-install").pipe(
        Effect.tap(({ installation }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableProviderUpdateChecks
                ? Effect.forkIn(installation.checkForUpdate, scope)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ installation, driver }) => {
          let lastAdvisoryKey: string | null = null;
          return installation.changes.pipe(
            Stream.tap((state) => {
              const key = `${state.source ?? ""}\0${state.installedVersion ?? ""}\0${state.version ?? ""}`;
              if (key === lastAdvisoryKey) return Effect.void;
              lastAdvisoryKey = key;
              return syncManagedDriverAdvisories(driver, state);
            }),
          );
        }),
      ),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (input: ProviderSetupInput) {
    const { installation, driver } = yield* requireInstance(
      input.instanceId,
      "remove-install",
      true,
    );
    const entries = yield* readEntries(input.instanceId, "remove-install");
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const binaryPath = entry.config.binaryPath.trim();
        const hostEnvironment = yield* HostProcess.Environment;
        const resolved = yield* resolveCommandPath(binaryPath, {
          env: yield* mergeProviderInstanceEnvironment(entry.environment, hostEnvironment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return resolved === null ? [binaryPath] : [binaryPath, resolved];
      }),
    );
    yield* installation
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    const allInstances = yield* instances.listInstances;
    yield* Effect.forEach(
      allInstances.filter((instance) => instance.driverKind === driver),
      (instance) =>
        (instance.invalidateCaches ?? Effect.void).pipe(
          Effect.ignore({ log: true }),
          Effect.andThen(providers.refreshInstance(instance.instanceId)),
        ),
      { discard: true },
    );
    const nextState = yield* installation.state;
    yield* syncManagedDriverAdvisories(driver, nextState);
    return nextState;
  });

  const getManagedState = Effect.fn("ProviderInstallation.getManagedState")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const resolved = yield* requireInstance(instanceId, "observe-install", true).pipe(
      Effect.option,
    );
    if (Option.isNone(resolved)) return undefined;
    return yield* resolved.value.installation.state;
  });

  const checkManagedUpdate = Effect.fn("ProviderInstallation.checkManagedUpdate")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const resolved = yield* requireInstance(instanceId, "observe-install", true).pipe(
      Effect.option,
    );
    if (Option.isNone(resolved)) return undefined;
    yield* resolved.value.installation.checkForUpdate.pipe(Effect.ignore);
    const state = yield* resolved.value.installation.state;
    yield* syncManagedDriverAdvisories(resolved.value.driver, state);
    return state;
  });

  const updateManagedInstance = Effect.fn("ProviderInstallation.updateManagedInstance")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const { installation, driver } = yield* requireInstance(instanceId, "install", true);
    const started = yield* startInternal({ instanceId }, { skipPostRefresh: true });
    const opId = started.operationId;
    if (
      opId === null ||
      started.phase === "succeeded" ||
      started.phase === "failed" ||
      started.phase === "cancelled"
    ) {
      const settled = yield* installation.state;
      yield* syncManagedDriverAdvisories(driver, settled);
      return settled;
    }
    const settled = yield* installation.changes.pipe(
      Stream.filter(
        (state) =>
          state.operationId !== opId ||
          state.phase === "succeeded" ||
          state.phase === "failed" ||
          state.phase === "cancelled",
      ),
      Stream.runHead,
      Effect.flatMap((result) =>
        Option.isSome(result) ? Effect.succeed(result.value) : installation.state,
      ),
    );
    if (settled.operationId !== opId) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "install",
        detail: "Installation changed while waiting for it to finish. Refresh and try again.",
      });
    }
    yield* syncManagedDriverAdvisories(driver, settled);
    return settled;
  });

  return {
    start,
    cancel,
    subscribe,
    remove,
    getManagedState,
    checkManagedUpdate,
    updateManagedInstance,
  };
});

export const layer = Layer.effect(ProviderInstallation, make());

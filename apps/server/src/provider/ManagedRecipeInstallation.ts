// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import { ProviderDriverKind, type ProviderInstallState } from "@cheche/contracts";
import {
  CLAUDE_RECIPE,
  KIRO_RECIPE,
  LifecycleError,
  OPENCODE_RECIPE,
  assertNotProtectedManagedBinary,
  binDir,
  createNodeRuntime,
  installRecipe,
  installedExecutable,
  readInstallRecords,
  removeRecipeInstallation,
  resolveLatest,
  resolveRegistryMirrorOverride,
  sweepStaleProviderStaging,
  versionDir,
  type CliRecipe,
  type SetupDirs,
} from "@cheche/provider-setup";
import {
  applyDataHomeTempEnvironment,
  discoverLocalProviderExecutable,
  managedProvidersRoot,
  resolveConfiguredCheDataHomeEnv,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

export class ManagedRecipeInstallationError extends Schema.TaggedError<ManagedRecipeInstallationError>()(
  "ManagedRecipeInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export function recipeForDriver(driver: ProviderDriverKind): CliRecipe | undefined {
  switch (driver) {
    case "claudeAgent":
      return CLAUDE_RECIPE;
    case "kiro":
      return KIRO_RECIPE;
    case "opencode":
      return OPENCODE_RECIPE;
    default:
      return undefined;
  }
}

function defaultManagedProvidersRoot(baseDir?: string): string {
  const root =
    baseDir?.trim() ||
    resolveConfiguredCheDataHomeEnv(process.env) ||
    resolveDefaultCheBaseDir({
      homeDirectory: NodeOS.homedir(),
      persistMarker: false,
    });
  return managedProvidersRoot(root);
}

export function resolveManagedRecipeExecutable(
  driver: ProviderDriverKind,
  baseDir?: string,
): string | undefined {
  const recipe = recipeForDriver(driver);
  if (!recipe) return undefined;
  const runtime = createNodeRuntime();
  const dirs: SetupDirs = { providersRoot: defaultManagedProvidersRoot(baseDir) };
  return installedExecutable(runtime, dirs, recipe);
}

export const makeManagedRecipeController = Effect.fn("ManagedRecipeInstallation.make")(function* (
  driver: ProviderDriverKind,
  recipe: CliRecipe,
  baseDir?: string,
) {
  const runtime = createNodeRuntime();
  const effectiveBaseDir =
    baseDir?.trim() ||
    resolveConfiguredCheDataHomeEnv(process.env) ||
    resolveDefaultCheBaseDir({
      homeDirectory: NodeOS.homedir(),
      persistMarker: false,
    });
  const dirs: SetupDirs = { providersRoot: managedProvidersRoot(effectiveBaseDir) };
  const installDir = binDir(dirs, recipe.id);
  let latestOfferedVersion: string | null = null;

  yield* Effect.promise(() => sweepStaleProviderStaging(runtime, dirs, recipe.id));

  const readInstalledState = (): ProviderInstallState => {
    const records = readInstallRecords(runtime, dirs);
    const ver = records[recipe.id]?.version ?? null;
    const managedExe = installedExecutable(runtime, dirs, recipe) ?? null;
    if (managedExe !== null && ver !== null) {
      return {
        driver,
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: latestOfferedVersion ?? ver,
        installedVersion: ver,
        source: "managed",
        executablePath: managedExe,
        installDirectory: installDir,
        canRemove: true,
        message: null,
      };
    }
    const localExe =
      recipe.id === "claude" ||
      recipe.id === "codex" ||
      recipe.id === "kiro" ||
      recipe.id === "opencode" ||
      recipe.id === "gemini"
        ? (discoverLocalProviderExecutable(recipe.id) ?? null)
        : null;
    return {
      driver,
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      totalBytes: null,
      version: latestOfferedVersion,
      installedVersion: null,
      source: localExe ? "local" : null,
      executablePath: localExe,
      installDirectory: installDir,
      canRemove: false,
      message: null,
    };
  };

  const stateRef = yield* SubscriptionRef.make<ProviderInstallState>(readInstalledState());
  let active: { readonly id: string; readonly fiber: Fiber.Fiber<void> } | undefined;

  const checkForUpdate: Effect.Effect<void> = Effect.tryPromise({
    try: () =>
      resolveLatest(recipe, runtime, {
        baseUrlOverride: resolveRegistryMirrorOverride(recipe.id, process.env),
      }),
    catch: () => undefined,
  }).pipe(
    Effect.flatMap((asset) => {
      latestOfferedVersion = asset.version;
      return SubscriptionRef.update(stateRef, (current) =>
        current.phase === "downloading" ||
        current.phase === "extracting" ||
        current.phase === "verifying"
          ? current
          : { ...current, version: asset.version },
      );
    }),
    Effect.ignore,
  );

  const start: Effect.Effect<ProviderInstallState, ManagedRecipeInstallationError> = Effect.gen(
    function* () {
      const cur = yield* SubscriptionRef.get(stateRef);
      if (cur.phase === "downloading" || cur.phase === "extracting" || cur.phase === "verifying") {
        return cur;
      }
      const operationId = NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const starting: ProviderInstallState = {
        ...readInstalledState(),
        operationId,
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes: null,
        message: null,
      };
      yield* SubscriptionRef.set(stateRef, starting);

      const services = yield* Effect.context<never>();
      const runSync = Effect.runSyncWith(services);

      const fiber = yield* Effect.tryPromise({
        try: async (signal) => {
          const isolatedTempEnv = applyDataHomeTempEnvironment(effectiveBaseDir, process.env);
          const record = await installRecipe(recipe, runtime, dirs, {
            baseUrlOverride: resolveRegistryMirrorOverride(recipe.id, process.env),
            env: isolatedTempEnv,
            signal,
            onPhaseChange: (phase) => {
              if (signal.aborted) return;
              runSync(
                SubscriptionRef.update(stateRef, (prev): ProviderInstallState =>
                  prev.operationId === operationId ? { ...prev, phase } : prev,
                ),
              );
            },
            onProgress: (receivedBytes, totalBytes) => {
              if (signal.aborted) return;
              runSync(
                SubscriptionRef.update(stateRef, (prev): ProviderInstallState =>
                  prev.operationId === operationId
                    ? { ...prev, phase: "downloading", downloadedBytes: receivedBytes, totalBytes }
                    : prev,
                ),
              );
            },
          });
          if (signal.aborted) return;
          latestOfferedVersion = record.version;
          const exe =
            installedExecutable(runtime, dirs, recipe) ??
            `${versionDir(dirs, recipe.id, record.version)}/${recipe.binaryPath}`;
          runSync(
            SubscriptionRef.update(stateRef, (prev): ProviderInstallState =>
              prev.operationId === operationId
                ? {
                    driver,
                    operationId,
                    phase: "succeeded",
                    downloadedBytes: 0,
                    totalBytes: null,
                    version: record.version,
                    installedVersion: record.version,
                    source: "managed",
                    executablePath: exe,
                    installDirectory: installDir,
                    canRemove: true,
                    message: null,
                  }
                : prev,
            ),
          );
        },
        catch: (cause) =>
          new ManagedRecipeInstallationError({
            operation: "install",
            detail: cause instanceof Error ? cause.message : "Managed CLI installation failed.",
            cause,
          }),
      }).pipe(
        Effect.catch((err) =>
          err.cause instanceof LifecycleError && err.cause.stage === "cancelled"
            ? Effect.void
            : SubscriptionRef.update(stateRef, (prev): ProviderInstallState =>
                prev.operationId === operationId
                  ? {
                      ...readInstalledState(),
                      operationId: null,
                      phase: "failed",
                      message: err.detail,
                    }
                  : prev,
              ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (active?.id === operationId) active = undefined;
          }),
        ),
        Effect.forkDetach,
      );

      active = { id: operationId, fiber };
      return starting;
    },
  );

  const cancel = Effect.fn("ManagedRecipeInstallation.cancel")(function* (
    operationId: string,
  ): Effect.fn.Return<ProviderInstallState, ManagedRecipeInstallationError> {
    if (!active || active.id !== operationId) {
      return yield* SubscriptionRef.get(stateRef);
    }
    const fiberToCancel = active.fiber;
    active = undefined;
    yield* Fiber.interrupt(fiberToCancel);
    const next: ProviderInstallState = {
      ...readInstalledState(),
      operationId: null,
      phase: "cancelled",
      message: null,
    };
    yield* SubscriptionRef.set(stateRef, next);
    return next;
  });

  const remove = Effect.fn("ManagedRecipeInstallation.remove")(function* (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ): Effect.fn.Return<void, ManagedRecipeInstallationError> {
    yield* Effect.try({
      try: () => assertNotProtectedManagedBinary(dirs, recipe, protectedBinaryPaths),
      catch: (cause) =>
        new ManagedRecipeInstallationError({
          operation: "remove",
          detail:
            cause instanceof Error
              ? cause.message
              : "Cannot remove managed CLI while an active session is using it.",
          cause,
        }),
    });
    if (active) {
      const fiberToCancel = active.fiber;
      active = undefined;
      yield* Fiber.interrupt(fiberToCancel);
    }
    yield* Effect.tryPromise({
      try: () => removeRecipeInstallation(runtime, dirs, recipe, { protectedBinaryPaths }),
      catch: (cause) =>
        new ManagedRecipeInstallationError({
          operation: "remove",
          detail:
            cause instanceof Error
              ? cause.message
              : "Could not remove the managed CLI runtime. Check for open processes and retry.",
          cause,
        }),
    });
    yield* SubscriptionRef.set(stateRef, readInstalledState());
  });

  return {
    state: SubscriptionRef.get(stateRef),
    changes: SubscriptionRef.changes(stateRef),
    start,
    cancel,
    checkForUpdate,
    remove,
  };
});

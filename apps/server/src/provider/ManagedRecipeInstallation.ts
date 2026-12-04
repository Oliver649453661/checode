// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import { ProviderDriverKind, type ProviderInstallState } from "@cheche/contracts";
import {
  LifecycleError,
  assertNotProtectedManagedBinary,
  binDir,
  createNodeRuntime,
  installRecipe,
  installedExecutable,
  readInstallRecords,
  recipeForDriver,
  removeRecipeInstallation,
  resolveLatest,
  resolveRegistryMirrorOverride,
  sweepStaleProviderStaging,
  versionDir,
  type CliRecipe,
  type ReleaseAsset,
  type SetupDirs,
} from "@cheche/provider-setup";
import {
  applyDataHomeTempEnvironment,
  discoverLocalProviderExecutable,
  isLocalProviderCli,
  managedProvidersRoot,
  resolveConfiguredCheDataHomeEnv,
  resolveDefaultCheBaseDir,
} from "@cheche/shared/DataHome";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ModelManifest from "./ModelManifest.ts";
import { isNewerManagedVersion } from "./managedProviderUpdate.ts";

const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1_000;
const RESOLVED_ASSET_REUSE_MS = 60 * 1_000;
const DOWNLOAD_PROGRESS_THROTTLE_MS = 200;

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
  scope?: Scope.Scope,
) {
  const runtime = createNodeRuntime();
  const effectiveBaseDir =
    baseDir?.trim() ||
    resolveConfiguredCheDataHomeEnv(process.env) ||
    resolveDefaultCheBaseDir({
      homeDirectory: NodeOS.homedir(),
      persistMarker: false,
    });
  const manifestServiceOpt = yield* Effect.serviceOption(ModelManifest.ModelManifest);
  const dirs: SetupDirs = { providersRoot: managedProvidersRoot(effectiveBaseDir) };
  const installDir = binDir(dirs, recipe.id);
  const lifecycleLock = yield* Semaphore.make(1);
  const updateCheckLock = yield* Semaphore.make(1);
  let latestOfferedVersion: string | null = null;
  let lastUpdateCheckAt: number | null = null;
  let cachedAsset: { readonly asset: ReleaseAsset; readonly fetchedAt: number } | null = null;

  const isWithdrawnVersion = Effect.fn("ManagedRecipeInstallation.isWithdrawnVersion")(function* (
    version: string,
  ) {
    if (Option.isNone(manifestServiceOpt)) return false;
    const manifest = yield* manifestServiceOpt.value.current;
    const advisory = ModelManifest.providerCompatibility(manifest, driver, version);
    return advisory?.status === "broken" || advisory?.status === "unsupported";
  });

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
    const localExe = isLocalProviderCli(recipe.id)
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

  const checkForUpdate: Effect.Effect<void> = updateCheckLock
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (lastUpdateCheckAt !== null && now - lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS) {
          return;
        }
        lastUpdateCheckAt = now;
        const asset = yield* Effect.tryPromise({
          try: () =>
            resolveLatest(recipe, runtime, {
              baseUrlOverride: resolveRegistryMirrorOverride(recipe.id, process.env),
            }),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isNone(asset)) return;
        if (yield* isWithdrawnVersion(asset.value.version)) {
          latestOfferedVersion = null;
          cachedAsset = null;
          yield* SubscriptionRef.update(stateRef, (current) =>
            current.phase === "downloading" ||
            current.phase === "extracting" ||
            current.phase === "verifying"
              ? current
              : { ...current, version: current.installedVersion },
          );
          return;
        }
        cachedAsset = { asset: asset.value, fetchedAt: now };
        yield* SubscriptionRef.update(stateRef, (current) => {
          if (
            current.phase === "downloading" ||
            current.phase === "extracting" ||
            current.phase === "verifying"
          ) {
            return current;
          }
          const keepInstalled =
            current.installedVersion !== null &&
            !isNewerManagedVersion(driver, current.installedVersion, asset.value.version);
          const nextVersion = keepInstalled ? current.installedVersion : asset.value.version;
          latestOfferedVersion = nextVersion;
          return { ...current, version: nextVersion };
        });
      }),
    )
    .pipe(Effect.asVoid, Effect.ignore);

  const start: Effect.Effect<ProviderInstallState, ManagedRecipeInstallationError> =
    lifecycleLock.withPermits(1)(
      Effect.gen(function* () {
        const cur = yield* SubscriptionRef.get(stateRef);
        if (
          cur.phase === "downloading" ||
          cur.phase === "extracting" ||
          cur.phase === "verifying"
        ) {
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
        const now = yield* Clock.currentTimeMillis;
        const reusableAsset =
          cachedAsset !== null && now - cachedAsset.fetchedAt < RESOLVED_ASSET_REUSE_MS
            ? cachedAsset.asset
            : undefined;
        const manifest = Option.isSome(manifestServiceOpt)
          ? yield* manifestServiceOpt.value.current
          : undefined;

        const work = Effect.tryPromise({
          try: async (signal) => {
            const baseUrlOverride = resolveRegistryMirrorOverride(recipe.id, process.env);
            const resolvedAsset =
              reusableAsset ??
              (await resolveLatest(recipe, runtime, {
                baseUrlOverride,
                signal,
              }));
            if (manifest !== undefined) {
              const advisory = ModelManifest.providerCompatibility(
                manifest,
                driver,
                resolvedAsset.version,
              );
              if (advisory?.status === "broken" || advisory?.status === "unsupported") {
                throw new LifecycleError(
                  "verify",
                  `The latest ${recipe.displayName} release (v${resolvedAsset.version}) is incompatible with this CheCode version.`,
                );
              }
            }
            const isolatedTempEnv = applyDataHomeTempEnvironment(effectiveBaseDir, process.env);
            let lastProgressEmitAt = 0;
            const record = await installRecipe(recipe, runtime, dirs, {
              baseUrlOverride,
              env: isolatedTempEnv,
              signal,
              asset: resolvedAsset,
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
                const nowMs = runSync(Clock.currentTimeMillis);
                const isTerminal = totalBytes !== null && receivedBytes >= totalBytes;
                if (
                  lastProgressEmitAt !== 0 &&
                  !isTerminal &&
                  nowMs - lastProgressEmitAt < DOWNLOAD_PROGRESS_THROTTLE_MS
                ) {
                  return;
                }
                lastProgressEmitAt = nowMs;
                runSync(
                  SubscriptionRef.update(stateRef, (prev): ProviderInstallState =>
                    prev.operationId === operationId
                      ? {
                          ...prev,
                          phase: "downloading",
                          downloadedBytes: receivedBytes,
                          totalBytes,
                        }
                      : prev,
                  ),
                );
              },
            });
            if (signal.aborted) return;
            latestOfferedVersion = record.version;
            cachedAsset = { asset: resolvedAsset, fetchedAt: runSync(Clock.currentTimeMillis) };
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
        );

        const fiber = yield* scope ? Effect.forkIn(work, scope) : Effect.forkDetach(work);
        active = { id: operationId, fiber };
        return starting;
      }),
    );

  const cancel = Effect.fn("ManagedRecipeInstallation.cancel")(function* (
    operationId: string,
  ): Effect.fn.Return<ProviderInstallState, ManagedRecipeInstallationError> {
    return yield* lifecycleLock.withPermits(1)(
      Effect.gen(function* () {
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
      }),
    );
  });

  const remove = Effect.fn("ManagedRecipeInstallation.remove")(function* (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ): Effect.fn.Return<void, ManagedRecipeInstallationError> {
    return yield* lifecycleLock.withPermits(1)(
      Effect.gen(function* () {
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
        cachedAsset = null;
        yield* SubscriptionRef.set(stateRef, readInstalledState());
      }),
    );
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

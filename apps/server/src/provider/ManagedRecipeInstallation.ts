// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { ProviderDriverKind, type ProviderInstallState } from "@cheche/contracts";
import {
  CLAUDE_RECIPE,
  KIRO_RECIPE,
  OPENCODE_RECIPE,
  createNodeRuntime,
  installRecipe,
  installedExecutable,
  resolveRegistryMirrorOverride,
  versionDir,
  binDir,
  type CliRecipe,
  type SetupDirs,
} from "@cheche/provider-setup";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

export class ManagedRecipeInstallationError {
  readonly _tag = "ManagedRecipeInstallationError";
  readonly operation: string;
  readonly detail: string;
  constructor(operation: string, detail: string) {
    this.operation = operation;
    this.detail = detail;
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

export function defaultManagedProvidersRoot(baseDir?: string): string {
  const root =
    baseDir ??
    process.env.CHECODE_DATA_DIR?.trim() ??
    process.env.CHECODE_HOME?.trim() ??
    process.env.CHE_HOME?.trim() ??
    NodePath.join(NodeOS.homedir(), ".che");
  return NodePath.join(root, "providers");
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
  const random = yield* SecureRandom.SecureRandom;
  const runtime = createNodeRuntime();
  const dirs: SetupDirs = { providersRoot: defaultManagedProvidersRoot(baseDir) };
  const installDir = binDir(dirs, recipe.id);

  const readInstalledState = (): ProviderInstallState => {
    const recordsFile = NodePath.join(dirs.providersRoot, "setup.json");
    let ver: string | null = null;
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(recordsFile, "utf8")) as Record<
        string,
        { version?: string }
      >;
      ver = parsed[recipe.id]?.version ?? null;
    } catch {}
    const exe = installedExecutable(runtime, dirs, recipe) ?? null;
    return {
      driver,
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      totalBytes: null,
      version: ver,
      installedVersion: exe ? ver : null,
      source: exe ? "managed" : null,
      executablePath: exe,
      installDirectory: installDir,
      canRemove: Boolean(exe),
      message: null,
    };
  };

  const stateRef = yield* SubscriptionRef.make<ProviderInstallState>(readInstalledState());
  let active: { id: string; fiber: Fiber.Fiber<void> } | undefined;

  const start = Effect.gen(function* () {
    const cur = yield* SubscriptionRef.get(stateRef);
    if (cur.phase === "downloading" || cur.phase === "extracting" || cur.phase === "verifying") {
      return cur;
    }
    const opBytes = yield* random.nextBytes(8);
    const operationId = Buffer.from(opBytes).toString("hex");
    const starting: ProviderInstallState = {
      ...readInstalledState(),
      operationId,
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: null,
      message: null,
    };
    yield* SubscriptionRef.set(stateRef, starting);

    const fiber = yield* Effect.promise(async () => {
      try {
        const record = await installRecipe(recipe, runtime, dirs, {
          baseUrlOverride: resolveRegistryMirrorOverride(recipe.id, process.env),
          onProgress: (receivedBytes) => {
            Effect.runSync(
              SubscriptionRef.update(stateRef, (prev) =>
                prev.operationId === operationId
                  ? { ...prev, phase: "downloading", downloadedBytes: receivedBytes }
                  : prev,
              ),
            );
          },
        });
        const exe =
          installedExecutable(runtime, dirs, recipe) ??
          NodePath.join(versionDir(dirs, recipe.id, record.version), recipe.binaryPath);
        Effect.runSync(
          SubscriptionRef.set(stateRef, {
            driver,
            operationId: null,
            phase: "idle",
            downloadedBytes: 0,
            totalBytes: null,
            version: record.version,
            installedVersion: record.version,
            source: "managed",
            executablePath: exe,
            installDirectory: installDir,
            canRemove: true,
            message: null,
          }),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Managed CLI installation failed.";
        Effect.runSync(
          SubscriptionRef.set(stateRef, {
            ...readInstalledState(),
            operationId: null,
            phase: "failed",
            message: msg,
          }),
        );
      } finally {
        if (active?.id === operationId) active = undefined;
      }
    }).pipe(Effect.forkDaemon);

    active = { id: operationId, fiber };
    return starting;
  });

  const cancel = (operationId: string) =>
    Effect.gen(function* () {
      if (active && active.id === operationId) {
        yield* Fiber.interrupt(active.fiber);
        active = undefined;
      }
      const next: ProviderInstallState = {
        ...readInstalledState(),
        operationId: null,
        phase: "cancelled",
        message: null,
      };
      yield* SubscriptionRef.set(stateRef, next);
      return next;
    });

  const remove = Effect.gen(function* () {
    if (active) {
      yield* Fiber.interrupt(active.fiber);
      active = undefined;
    }
    runtime.fs.remove(installDir);
    const recordsFile = NodePath.join(dirs.providersRoot, "setup.json");
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(recordsFile, "utf8")) as Record<string, unknown>;
      delete parsed[recipe.id];
      NodeFS.writeFileSync(recordsFile, `${JSON.stringify(parsed, null, 2)}
`);
    } catch {}
    const cleared = readInstalledState();
    yield* SubscriptionRef.set(stateRef, cleared);
    return cleared;
  });

  return {
    changes: stateRef.changes,
    start,
    cancel,
    remove,
  };
});

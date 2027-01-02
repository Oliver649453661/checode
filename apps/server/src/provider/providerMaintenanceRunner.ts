import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
} from "@cheche/contracts";
import { resolveSpawnCommand } from "@cheche/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import * as ModelManifest from "./ModelManifest.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { isNewerManagedVersion } from "./managedProviderUpdate.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  invalidateLatestProviderVersion,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderUpdateAction,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCommandAction,
} from "@cheche/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import type { ProviderMaintenanceCapabilities } from "@cheche/provider-core/server/maintenanceResolver";
import { collectUint8StreamText } from "@cheche/provider-core/server/collectStreamText";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const UPDATE_OUTPUT_MAX_BYTES = 10_000;
// Sample installer output because every progress update resends the provider list to all clients.
const UPDATE_PROGRESS_INTERVAL = Duration.seconds(1);
const UPDATE_PROGRESS_MAX_LENGTH = 200;
// An installer may write for minutes without a line ending; only its tail matters.
const UPDATE_PARTIAL_LINE_MAX_LENGTH = 4_096;
const UPDATE_DRAIN_TIMEOUT = Duration.seconds(5);
const UPDATE_BUSY_MESSAGE =
  "Active turns or a running server are using this provider. Finish or stop them, then try updating again.";

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly targetVersion?: string | undefined;
          readonly background?: boolean | undefined;
          readonly onlyIfIdle?: boolean | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("che/provider/providerMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Schema.TaggedError<ProviderMaintenanceCommandError>()(
  "ProviderMaintenanceCommandError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
  readonly advisoryEnriched: boolean;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const OPENCODE_SERVER_RESTART_MESSAGE =
  "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.";

const INSTALLATION_CHANGED = "Provider installation changed. Refresh and try again.";

// A single package manager lock can cover several installations and different executables.
function sameUpdateTarget(
  previous: ProviderMaintenanceCapabilities,
  current: ProviderMaintenanceCapabilities,
): boolean {
  if (
    previous.provider !== current.provider ||
    previous.installPath !== current.installPath ||
    previous.packageName !== current.packageName
  )
    return false;
  const before = previous.update;
  const after = current.update;
  if (!before || !after) {
    return (
      !before &&
      !after &&
      previous.managedUpdate !== undefined &&
      previous.managedUpdate.lockKey === current.managedUpdate?.lockKey
    );
  }
  return (
    before.lockKey === after.lockKey &&
    before.executable === after.executable &&
    before.args.length === after.args.length &&
    before.args.every((arg, index) => arg === after.args[index])
  );
}

const needsOpenCodeServerRestart = (providers: ReadonlyArray<ServerProvider>) =>
  providers.some(
    (provider) =>
      provider.driver === ProviderDriverKind.make("opencode") &&
      provider.installedVersion != null &&
      provider.version != null &&
      provider.installedVersion !== provider.version,
  );

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        const env = input.env ? { env: input.env, extendEnv: true } : {};
        // Windows batch shims require shell dispatch through resolveSpawnCommand.
        const resolved = yield* resolveSpawnCommand(input.command, input.args, env);
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              // Nothing answers an update command, so one that reads stdin must see EOF, not wait.
              stdin: "ignore",
              ...env,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `Failed to run update command ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const pendingProgress = yield* Ref.make<string | null>(null);
        const onProgress = input.onProgress;
        if (onProgress) {
          yield* Ref.getAndSet(pendingProgress, null).pipe(
            Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
            Effect.repeat(Schedule.spaced(UPDATE_PROGRESS_INTERVAL)),
            Effect.forkScoped,
          );
        }
        const trackProgress = <E>(stream: Stream.Stream<Uint8Array, E>) => {
          if (!onProgress) {
            return stream;
          }
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        };

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: trackProgress(child.stdout),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: trackProgress(child.stderr),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    // No timeout: killing an installer mid-install leaves the provider half-replaced (npm has moved
    // the old package and its shims aside; `claude update` leaves a truncated binary), and an
    // installer still running must keep the update's locks until it exits.
    return yield* collectCommandResult().pipe(Effect.scoped);
  },
);

function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

function toProgressLine(line: string): string | null {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) {
    return null;
  }
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= UPDATE_PROGRESS_MAX_LENGTH
    ? text
    : `${text.slice(0, UPDATE_PROGRESS_MAX_LENGTH - 1)}…`;
}

function describeCommand(command: ProviderMaintenanceCommandAction): string {
  const executable = command.executable.split(/[\\/]/).pop() || command.executable;
  return [executable, ...command.args].join(" ");
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
function failureReason(result: ProviderMaintenanceCommandResult): string | null {
  const streams = [result.stderr, result.stdout].map((output) =>
    output
      .split(/\r\n|\r|\n/)
      .map(toProgressLine)
      .filter((line) => line !== null),
  );
  return (
    streams.map((lines) => lines.findLast((line) => /error|fail/i.test(line))).find(Boolean) ??
    streams.map((lines) => lines.at(-1)).find(Boolean) ??
    null
  );
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  const summary =
    result.exitCode !== null && result.exitCode !== 0
      ? `Update command exited with code ${result.exitCode}`
      : "Update command failed";
  const reason = failureReason(result);
  return reason ? `${summary}: ${reason}` : `${summary}.`;
}

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

function isStillInstalled(provider: ServerProvider): boolean {
  return provider.installed;
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** @public */
export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const manifestService = yield* ModelManifest.ModelManifest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const serviceScope = yield* Effect.scope;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const providerInstallationOpt = yield* Effect.serviceOption(
    ProviderInstallation.ProviderInstallation,
  );
  const sessionManagerOpt = yield* Effect.serviceOption(ProviderSessionManagerV2);
  const runMaintenanceCommand = (
    update: ProviderMaintenanceCommandAction,
    onProgress: (line: string) => Effect.Effect<void>,
  ) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      command: update.executable,
      args: update.args,
      onProgress,
      ...(update.env ? { env: update.env } : {}),
    });
  // Instances with other homes or accounts can still run the binary this update replaces. The
  // lock key names the package manager location, so other drivers there keep their own package.
  const instancesSharingInstallation = Effect.fn(
    "ProviderMaintenanceRunner.instancesSharingInstallation",
  )(function* (instanceId: ProviderInstanceId, provider: ProviderDriverKind, lockKey: string) {
    const providers = yield* providerRegistry.getProviders;
    const shared = yield* Effect.forEach(
      providers.filter(
        (candidate) => candidate.instanceId !== instanceId && candidate.driver === provider,
      ),
      (candidate) =>
        providerRegistry
          .getProviderMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(
            Effect.map((capabilities) =>
              capabilities.update?.lockKey === lockKey ? [candidate.instanceId] : [],
            ),
          ),
      { concurrency: "unbounded" },
    );
    return [instanceId, ...shared.flat()];
  });
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "An update is already running for this provider.",
      }),
  });

  const verifyFromRefresh = (
    refresh: Effect.Effect<ReadonlyArray<ServerProvider>>,
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
    phase: "pre-update" | "post-update",
  ): Effect.Effect<VerifiedProviderRefresh> =>
    refresh.pipe(
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
            advisoryEnriched: true,
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            ),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
            advisoryEnriched: true,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider version verification failed", {
              provider,
              phase,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
                advisoryEnriched: false,
              }),
            ),
          ),
        );
      }),
    );

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const isBackground = typeof target !== "string" && target.background === true;
    const onlyIfIdle = typeof target !== "string" && target.onlyIfIdle === true;
    const targetKey = `instance:${instanceId}`;
    const managedInstaller = Option.isSome(providerInstallationOpt)
      ? providerInstallationOpt.value
      : undefined;
    const managedState =
      targetVersion === undefined && managedInstaller?.getManagedState
        ? yield* managedInstaller.getManagedState(instanceId)
        : undefined;
    const isManagedUpdate =
      targetVersion === undefined &&
      managedState?.source === "managed" &&
      managedInstaller?.updateManagedInstance !== undefined;

    const capabilities = isManagedUpdate
      ? undefined
      : yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(instanceId, provider);
    const update =
      capabilities?.update ??
      (targetVersion === undefined ? capabilities?.managedUpdate : undefined);
    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceIds: [instanceId],
        action: "update",
        state,
        targetVersion,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const finishUpdateState = (state: ServerProviderUpdateState) =>
      Ref.set(settled, true).pipe(
        Effect.andThen(
          isBackground && (state.status === "failed" || state.status === "unchanged")
            ? setUpdateState(null).pipe(
                Effect.map((providers) => ({
                  providers: providers.map((entry) =>
                    entry.instanceId === instanceId ? { ...entry, updateState: state } : entry,
                  ),
                })),
              )
            : setUpdateState(state).pipe(Effect.map((providers) => ({ providers }))),
        ),
        Effect.uninterruptible,
      );

    if (isManagedUpdate && managedInstaller?.updateManagedInstance) {
      const runManagedUpdate = Effect.fn("ProviderMaintenanceRunner.runManagedUpdate")(
        function* () {
          const finish = finishUpdateState;
          const execute = Effect.gen(function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            const setRunningMessage = (message: string) =>
              setUpdateState(
                makeUpdateState({
                  status: "running",
                  startedAt,
                  finishedAt: null,
                  message,
                }),
              ).pipe(Effect.asVoid);
            yield* setRunningMessage("Checking for the latest managed CLI version");
            const checked = managedInstaller.checkManagedUpdate
              ? yield* managedInstaller.checkManagedUpdate(instanceId)
              : managedState;
            if (!checked || checked.source !== "managed") {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: "Managed CLI installation changed. Refresh and try again.",
                }),
              );
            }
            if (
              checked.installedVersion &&
              checked.version &&
              !isNewerManagedVersion(provider, checked.installedVersion, checked.version)
            ) {
              return yield* finish(
                makeUpdateState({
                  status: "succeeded",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: "Already up to date.",
                }),
              );
            }
            const manifest = yield* manifestService.current;
            const advisory = ModelManifest.providerCompatibility(
              manifest,
              provider,
              checked.version,
            );
            if (advisory?.status === "broken" || advisory?.status === "unsupported") {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    "The latest provider version is incompatible with this CheCode release. Review provider settings.",
                }),
              );
            }
            yield* setRunningMessage("Updating managed CLI runtime");
            const result = yield* managedInstaller.updateManagedInstance!(instanceId);
            const finishedAt = yield* nowIso;
            if (result.phase !== "succeeded") {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: result.message ?? "Managed CLI update failed.",
                }),
              );
            }
            yield* setRunningMessage("Verifying the installed version");
            yield* providerRegistry
              .refreshAfterUpdate(provider, instanceId)
              .pipe(Effect.ignoreCause({ log: true }));
            return yield* finish(
              makeUpdateState({
                status: "succeeded",
                startedAt,
                finishedAt: yield* nowIso,
                message: "Provider updated.",
              }),
            );
          });
          return yield* execute.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const failure = Cause.squash(cause);
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt: yield* Ref.get(startedAtRef),
                    finishedAt: yield* nowIso,
                    message:
                      failure instanceof Error ? failure.message : "Managed CLI update failed.",
                  }),
                );
              }),
            ),
          );
        },
      );

      const updateFiber = yield* commandCoordinator
        .withCommandLock({
          targetKey,
          lockKey: `managed:${provider}`,
          onQueued: setQueuedState,
          run: runManagedUpdate(),
        })
        .pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (yield* Ref.get(settled)) return;
              yield* setUpdateState(
                makeUpdateState({
                  status: "failed",
                  startedAt: yield* Ref.get(startedAtRef),
                  finishedAt: yield* nowIso,
                  message: "Update stopped before it finished.",
                }),
              );
            }).pipe(Effect.ignore),
          ),
          Effect.forkIn(serviceScope),
        );
      return yield* Fiber.join(updateFiber).pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
    }
    if (!capabilities || !update) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "This provider does not support one-click updates.",
      });
    }
    const lockKey = update.lockKey;

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        // Uninterruptible, so a dropped request cannot leave settled set without the state.
        const finish = finishUpdateState;

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            const setRunningMessage = (message: string) =>
              setUpdateState(
                makeUpdateState({
                  status: "running",
                  startedAt,
                  finishedAt: null,
                  message,
                }),
              ).pipe(Effect.asVoid);
            yield* setRunningMessage("Checking for the latest version");

            // Recheck ownership after acquiring the cached lock in case the executable changed.
            const fresh = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            if (!sameUpdateTarget(capabilities, fresh)) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: INSTALLATION_CHANGED,
                }),
              );
            }

            const resolveAction = Effect.fnUntraced(function* (
              current: ProviderMaintenanceCapabilities,
            ) {
              // The release manifest may change while the live version lookup is pending.
              const version =
                targetVersion ??
                (yield* invalidateLatestProviderVersion(current).pipe(
                  Effect.andThen(resolveLatestProviderVersion(current)),
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(
                    ProviderLatestVersions.ProviderLatestVersions,
                    latestVersions,
                  ),
                ));
              if (
                targetVersion === undefined &&
                (fresh.requireVerifiedLatestVersion || current.requireVerifiedLatestVersion) &&
                !version?.trim()
              ) {
                return yield* new ProviderMaintenanceCommandError({
                  message:
                    "Could not verify the latest provider version. Check the network connection and try again.",
                });
              }
              const advisory = ModelManifest.providerCompatibility(
                yield* manifestService.current,
                provider,
                version,
              );
              if (targetVersion !== undefined) {
                const command = makeTargetedProviderUpdateAction(current, targetVersion);
                if (
                  !command ||
                  advisory?.recommendedVersion !== targetVersion ||
                  advisory.status !== "supported"
                ) {
                  return yield* new ProviderMaintenanceCommandError({
                    message:
                      "This version is no longer recommended or this installer cannot install a specific version. Refresh provider settings.",
                  });
                }
                return { kind: "command", command } as const;
              }
              if (advisory?.status === "broken" || advisory?.status === "unsupported") {
                return yield* new ProviderMaintenanceCommandError({
                  message:
                    "The latest provider version is incompatible with this CheCode release. Review provider settings.",
                });
              }
              const command = resolveLatestProviderUpdateAction(current, version);
              if (command) return { kind: "command", command } as const;
              if (current.managedUpdate)
                return { kind: "managed", managed: current.managedUpdate } as const;
              return yield* new ProviderMaintenanceCommandError({ message: INSTALLATION_CHANGED });
            });
            const action = yield* resolveAction(fresh);

            if (targetVersion === undefined) {
              const prior = (yield* providerRegistry.getProviders).find(
                (candidate) => candidate.instanceId === instanceId,
              );
              const precheck = yield* verifyFromRefresh(
                providerRegistry.refreshInstance(instanceId),
                provider,
                fresh,
                instanceId,
                "pre-update",
              );
              const alreadyCurrent =
                precheck.advisoryEnriched &&
                prior !== undefined &&
                precheck.verifiedProviders.length > 0 &&
                precheck.verifiedProviders.every(
                  (verified) =>
                    verified.checkedAt !== prior.checkedAt &&
                    verified.installed &&
                    verified.status !== "error" &&
                    verified.versionAdvisory?.status === "current",
                );
              if (alreadyCurrent) {
                return yield* finish(
                  makeUpdateState({
                    status: "succeeded",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: needsOpenCodeServerRestart(precheck.verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Already up to date.",
                  }),
                );
              }
            }

            let result: ProviderMaintenanceCommandResult | undefined;
            if (action.kind === "managed") {
              // These installers publish beside the active runtime. Existing sessions retain it.
              yield* setRunningMessage("Installing the latest version");
              yield* action.managed.run(setRunningMessage);
            } else {
              const sharingInstances = yield* instancesSharingInstallation(
                instanceId,
                provider,
                lockKey,
              );
              const runGatedCommand = Effect.gen(function* () {
                // An active session may hold the gate for minutes. Revalidate ownership inside it.
                const current =
                  yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
                    instanceId,
                    provider,
                    { fresh: true },
                  );
                if (!sameUpdateTarget(fresh, current)) {
                  return yield* new ProviderMaintenanceCommandError({
                    message: INSTALLATION_CHANGED,
                  });
                }
                let command = action.command;
                if (
                  targetVersion !== undefined ||
                  fresh.requireVerifiedLatestVersion ||
                  current.requireVerifiedLatestVersion
                ) {
                  yield* setRunningMessage("Checking for the latest version");
                  const checked = yield* resolveAction(current);
                  if (checked.kind !== "command") {
                    return yield* new ProviderMaintenanceCommandError({
                      message: INSTALLATION_CHANGED,
                    });
                  }
                  command = checked.command;
                }
                yield* setRunningMessage(`Running ${describeCommand(command)}`);
                return yield* runMaintenanceCommand(command, setRunningMessage);
              });
              if (onlyIfIdle) {
                const hasActiveSessions =
                  Option.isSome(sessionManagerOpt) && sessionManagerOpt.value.hasActiveSessions
                    ? yield* sessionManagerOpt.value.hasActiveSessions(sharingInstances)
                    : false;
                if (hasActiveSessions) {
                  yield* Ref.set(settled, true);
                  const providers = yield* setUpdateState(null);
                  return { providers };
                }
                const attempted = installationGate.tryUpdate
                  ? yield* installationGate.tryUpdate(sharingInstances, runGatedCommand)
                  : Option.none<ProviderMaintenanceCommandResult>();
                if (Option.isNone(attempted)) {
                  yield* Ref.set(settled, true);
                  const providers = yield* setUpdateState(null);
                  return { providers };
                }
                result = attempted.value;
              } else {
                yield* setRunningMessage("Waiting for running provider work to finish.");
                result = yield* installationGate.update(sharingInstances, runGatedCommand, {
                  drainTimeout: UPDATE_DRAIN_TIMEOUT,
                  onTimeout: Effect.fail(
                    new ProviderMaintenanceCommandError({ message: UPDATE_BUSY_MESSAGE }),
                  ),
                });
              }
            }
            const finishedAt = yield* nowIso;
            if (result && result.exitCode !== 0) {
              yield* Effect.logWarning("Provider update command failed", {
                provider,
                command: action.kind === "command" ? describeCommand(action.command) : undefined,
                exitCode: result.exitCode,
                output: commandOutput(result),
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                }),
              );
            }

            yield* setRunningMessage("Verifying the installed version");
            const verified = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            yield* invalidateLatestProviderVersion(verified).pipe(
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            );
            const { verifiedProviders } = yield* verifyFromRefresh(
              providerRegistry.refreshAfterUpdate(provider, instanceId),
              provider,
              verified,
              instanceId,
              "post-update",
            );
            // Cursor about probes can fail transiently; missing versions alone do not imply failure.
            const couldNotVerify =
              verifiedProviders.length === 0 ||
              verifiedProviders.some((verifiedProvider) => {
                const installedVersion =
                  verifiedProvider.installedVersion !== undefined
                    ? verifiedProvider.installedVersion
                    : verifiedProvider.version;
                return (
                  !isStillInstalled(verifiedProvider) ||
                  (verifiedProvider.status === "error" &&
                    (verifiedProvider.auth.status !== "unauthenticated" ||
                      !verifiedProvider.version)) ||
                  (targetVersion !== undefined &&
                    installedVersion?.replace(/^v/, "") !== targetVersion)
                );
              });
            const startupFailure = verifiedProviders.find(
              (verifiedProvider) =>
                verifiedProvider.status === "error" && verifiedProvider.message?.trim(),
            )?.message;
            const stillOutdated =
              targetVersion === undefined &&
              verifiedProviders.some((verifiedProvider) => isOutdatedProvider(verifiedProvider));
            return yield* finish(
              makeUpdateState({
                status: couldNotVerify || stillOutdated ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? startupFailure
                    ? `Update command completed, but the provider cannot start: ${startupFailure.trim()}`
                    : "Update command completed, but CheCode could not verify the provider version."
                  : stillOutdated
                    ? "Update command completed, but CheCode still detects an outdated provider version."
                    : needsOpenCodeServerRestart(verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Provider updated.",
                output: result ? commandOutput(result) : null,
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: failure instanceof Error ? failure.message : "Update command failed.",
                output: null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    // Installers cannot be safely killed mid-install, so the update outlives a disconnecting caller.
    const updateFiber = yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey,
        onQueued: setQueuedState,
        run: runProviderUpdate(),
      })
      .pipe(
        // Server shutdown interrupts the update; a "running" state would spin until restart.
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            // A finished state stays, even if shutdown lands while it is being written.
            if (yield* Ref.get(settled)) return;
            yield* setUpdateState(
              makeUpdateState({
                status: "failed",
                startedAt: yield* Ref.get(startedAtRef),
                finishedAt: yield* nowIso,
                message: "Update stopped before it finished.",
              }),
            );
          }).pipe(Effect.ignore),
        ),
        Effect.forkIn(serviceScope),
      );
    return yield* Fiber.join(updateFiber).pipe(
      Effect.mapError((error) =>
        isServerProviderUpdateError(error)
          ? new ServerProviderUpdateError({
              provider,
              reason: error.reason,
            })
          : error,
      ),
    );
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());

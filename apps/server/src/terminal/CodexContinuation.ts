import {
  CodexSettings,
  ForkTerminalError,
  ProviderDriverKind,
  RunId,
  ThreadId,
  linkOriginIsFenced,
} from "@cheche/contracts";
import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import { mergeProviderInstanceEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcessSpawner } from "effect/process";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  isDefaultCodexBinaryPath,
  resolveLocalCodexExecutable,
  type LocalCodexProbeCacheEntry,
  type WindowsAppxLocationsCacheEntry,
} from "../provider/CodexExecutable.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerConfig from "../config.ts";
import {
  codexHomeLaunchArgs,
  resolveCodexHomeLayout,
  resolveCodexInstanceHomeLayout,
} from "../provider/Drivers/CodexHomeLayout.ts";
import { codexExecLaunchArgs, resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeTerminalForkReceipts } from "./TerminalForkReceipt.ts";
import { TerminalManager } from "./Manager.ts";

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const isForkTerminalError = Schema.is(ForkTerminalError);
const fail = (detail: string) => new ForkTerminalError({ detail });
const encodeBinding = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const makeCodexContinuation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receipts = makeTerminalForkReceipts(sql);
  const threads = yield* ThreadManagementService;
  const sessions = yield* ProviderSessionManagerV2;
  const policies = yield* RuntimePolicy.RuntimePolicyV2;
  const settings = yield* ServerSettingsService;
  const terminals = yield* TerminalManager;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const optionalFs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const optionalSpawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const optionalInstallation = yield* Effect.serviceOption(CodexInstallation.CodexInstallation);
  const optionalServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const localDiscoveryCache = new Map<string, LocalCodexProbeCacheEntry>();
  const localAppxCache = new Map<string, WindowsAppxLocationsCacheEntry>();
  const resolveTerminalShell = Effect.fn("CodexContinuation.resolveTerminalShell")(function* (
    config: CodexSettings,
    instanceEnvironment: Parameters<typeof mergeProviderInstanceEnvironment>[0],
  ) {
    const configuredBinaryPath = expandHomePath(config.binaryPath, home);
    if (
      platform !== "win32" ||
      !isDefaultCodexBinaryPath(configuredBinaryPath) ||
      Option.isNone(optionalFs) ||
      Option.isNone(optionalSpawner)
    ) {
      return configuredBinaryPath;
    }
    const mergedEnv = yield* mergeProviderInstanceEnvironment(instanceEnvironment, hostEnvironment);
    const installation = Option.getOrUndefined(optionalInstallation);
    const discovered = yield* resolveLocalCodexExecutable({
      platform,
      environment: mergedEnv,
      homePath: config.homePath,
      ...(installation ? { managedDirectory: installation.managedDirectory } : {}),
      cache: localDiscoveryCache,
      appxCache: localAppxCache,
      compatibility: (version) =>
        installation && typeof installation.compatibility === "function"
          ? installation.compatibility(version)
          : Effect.succeed(
              ModelManifest.providerCompatibility(
                ModelManifest.BUNDLED_MODEL_MANIFEST,
                ProviderDriverKind.make("codex"),
                version,
              ),
            ),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, optionalFs.value),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, optionalSpawner.value),
    );
    return discovered?.executablePath ?? configuredBinaryPath;
  });
  const prepare = Effect.fn("CodexContinuation.prepare")(
    function* (input: { threadId: string; runId: string }) {
      const threadId = ThreadId.make(input.threadId);
      const runId = RunId.make(input.runId);
      const projection = yield* threads.getThreadRecords(threadId, [
        "runs",
        "providerThreads",
        "providerTurns",
        "providerSessions",
        "attempts",
        "runtimeRequests",
      ]);
      const { thread } = projection;
      if (
        thread.archivedAt ||
        thread.deletedAt ||
        (thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin))
      )
        return yield* fail("This thread cannot launch a native terminal.");
      const run = projection.runs.find((r) => r.id === runId);
      const source = projection.providerThreads.find((t) => t.id === run?.providerThreadId);
      const original = source?.nativeThreadRef?.nativeId;
      const providerSession = projection.providerSessions.find(
        (s) => s.id === source?.providerSessionId,
      );
      if (
        !run ||
        run.status !== "completed" ||
        !source ||
        source.driver !== "codex" ||
        !original ||
        !providerSession?.capabilities.threads.canForkThread ||
        !providerSession.capabilities.threads.canForkFromTurn
      )
        return yield* fail("This Codex run has no forkable completed boundary.");
      const instance = deriveProviderInstanceConfigMap(yield* settings.getSettings)[
        source.providerInstanceId
      ];
      const config = yield* decodeCodexSettings(instance?.config ?? {});
      if (
        !instance ||
        instance.driver !== "codex" ||
        config.setupMode === "managed" ||
        !config.enabled ||
        thread.modelSelection.instanceId !== source.providerInstanceId
      )
        return yield* fail(
          "Select the original existing Codex CLI instance to continue in a terminal.",
        );
      const policy = yield* policies.resolve({ thread, modelSelection: run.modelSelection });
      const cwd = policy.cwd;
      if (!cwd) return yield* fail("The original working directory is unavailable.");
      const mergedEnv = yield* mergeProviderInstanceEnvironment(
        instance.environment,
        yield* HostProcess.Environment,
      );
      const environmentHome = mergedEnv.CODEX_HOME;
      const homeConfig =
        !config.homePath.trim() && environmentHome?.trim()
          ? { ...config, homePath: environmentHome }
          : config;
      const layout = yield* (
        Option.isSome(optionalServerConfig)
          ? resolveCodexInstanceHomeLayout(
              optionalServerConfig.value.stateDir,
              source.providerInstanceId,
              homeConfig,
            )
          : resolveCodexHomeLayout(homeConfig)
      ).pipe(Effect.provideService(Path.Path, path));
      const binding = yield* digest
        .digest(
          Digest.sha256,
          new TextEncoder().encode(
            encodeBinding([
              source.providerInstanceId,
              layout.sharedHomePath,
              layout.effectiveHomePath,
              config.binaryPath,
              instance.environment,
            ]),
          ),
        )
        .pipe(Effect.map(Hex.encode));
      const boundary = {
        threadId,
        runId,
        original,
        instanceId: source.providerInstanceId,
        binding,
        cwd,
      };
      const receipt = yield* receipts.read(boundary);
      const sourceTurns = projection.providerTurns.filter(
        (t) =>
          !projection.attempts.some(
            (a) =>
              a.id === t.runAttemptId &&
              projection.runs.some((r) => r.id === a.runId && r.status === "rolled_back"),
          ),
      );
      const turn = sourceTurns.findLast(
        (t) => t.runAttemptId === run.activeAttemptId && t.nativeTurnRef?.nativeId,
      );
      if (
        !receipt &&
        (projection.runs.some((r) => r.ordinal > run.ordinal && r.status !== "rolled_back") ||
          projection.runtimeRequests.some((r) => r.status === "pending"))
      )
        return yield* fail("Finish the pending turn or approval before continuing in a terminal.");
      if (!turn && !receipt)
        return yield* fail("Codex did not record a native turn boundary for this run.");
      return {
        threadId,
        runId,
        thread,
        run,
        source,
        providerSession,
        original,
        config,
        instanceEnvironment: instance.environment,
        policy,
        cwd,
        layout,
        boundary,
        receipt,
        sourceTurns,
        turn,
      };
    },
    Effect.mapError((cause) =>
      isForkTerminalError(cause)
        ? cause
        : fail(cause instanceof Error ? cause.message : "Could not prepare a Codex terminal."),
    ),
  );
  const inspect = Effect.fn("CodexContinuation.inspect")(function* (input: {
    threadId: string;
    runId: string;
  }) {
    const ready = yield* Effect.result(prepare(input));
    if (ready._tag === "Failure")
      return { available: false, reason: ready.failure.detail, cwd: null, account: null };
    const { receipt, cwd, source } = ready.success;
    return {
      available: !receipt || !!receipt.native_id,
      reason: receipt && !receipt.native_id ? "The previous fork has no confirmed result." : null,
      cwd,
      account: source.providerInstanceId,
    };
  });
  const open = Effect.fn("CodexContinuation.open")(
    function* (input: { threadId: string; runId: string }) {
      const {
        threadId,
        thread,
        run,
        source,
        providerSession,
        original,
        config,
        instanceEnvironment,
        policy,
        cwd,
        layout,
        boundary,
        receipt,
        sourceTurns,
        turn,
      } = yield* prepare(input);
      const session = receipt
        ? null
        : yield* sessions.open({
            threadId,
            providerSessionId: providerSession.id,
            modelSelection: run.modelSelection,
            runtimePolicy: policy,
            resumeFromSession: providerSession,
            initialNativeThreadId: original,
          });
      const { nativeId, terminalId } = yield* receipts.acquire(boundary, (terminalId) =>
        Effect.gen(function* () {
          if (!session) return yield* fail("Recheck the native session before creating a copy.");
          const copy = yield* session.forkThread({
            destination: "native-terminal",
            sourceProviderThread: source,
            sourceProviderTurns: sourceTurns,
            ...(turn ? { providerTurnId: turn.id } : {}),
            targetThreadId: ThreadId.make(terminalId),
            modelSelection: run.modelSelection,
            runtimePolicy: policy,
          });
          return {
            nativeId: copy.nativeThreadRef?.nativeId ?? "",
            ...(session.unloadThread
              ? {
                  release: session
                    .unloadThread({ providerThread: copy, awaitClosed: true })
                    .pipe(Effect.timeout("10 seconds")),
                }
              : {}),
          };
        }),
      );
      const sandbox =
        policy.runtimeMode === "approval-required"
          ? "read-only"
          : policy.runtimeMode === "full-access"
            ? "danger-full-access"
            : "workspace-write";
      const args = codexExecLaunchArgs(
        codexHomeLaunchArgs(path, layout, resolveCodexLaunchArgs(config.launchArgs)),
      );
      const shell = yield* resolveTerminalShell(config, instanceEnvironment ?? []);
      const opened = yield* terminals.openProgram(
        {
          threadId,
          terminalId,
          cwd,
          worktreePath: thread.worktreePath,
          providerInstanceId: source.providerInstanceId,
        },
        {
          shell,
          args: [
            ...args,
            "--sandbox",
            sandbox,
            "--ask-for-approval",
            policy.runtimeMode === "approval-required" ? "untrusted" : "on-request",
            "resume",
            nativeId,
          ],
        },
      );
      if (opened.status !== "running")
        return yield* fail("The copy is saved. Retry to reopen its terminal.");
      return { terminalId, nativeId };
    },
    Effect.mapError((cause) =>
      isForkTerminalError(cause)
        ? cause
        : fail(
            cause instanceof Error
              ? cause.message
              : "Could not continue this Codex run in a terminal.",
          ),
    ),
  );
  return { inspect, open };
}).pipe(Effect.provide(RuntimePolicy.layerFromProjectStore));

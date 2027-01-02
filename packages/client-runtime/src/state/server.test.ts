import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  clientRpcRequiredScopes,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSelfUpdateError,
  UsageDay,
  WS_METHODS,
  type OrchestrationV2ThreadDetailSnapshot,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleStreamEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  type UsageSummary,
  type UsageSummaryInput,
  type VcsListRefsResult,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Ref from "effect/Ref";
import { RpcClientError } from "effect/rpc";
import * as Scheduler from "effect/Scheduler";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { errorDisplayMessage, errorI18nMessage } from "../errors/translatable.ts";
import * as Persistence from "../platform/persistence.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  createServerEnvironmentAtoms,
  diagnosticsHistorySinceTimestamp,
  hydrateUsageSummary,
  isLegacyUpdateHandoffLoss,
  makeEnvironmentServerConfigState,
  matchesServerUpdateReadyEvent,
  nudgeReconnectDuringUpdateRestart,
  providerBackgroundCompactionUpdate,
  recordFetchedWorkspaceSnapshot,
  resolveServerConfigValue,
  resolveServerUpdateProgressResult,
  serverUpdateFailureText,
  serverUpdateStateAtom,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
  withFetchedWorkspaceSnapshots,
  type FetchedMachineCatalog,
} from "./server.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const snapEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});
const readyEvent = (
  at: string,
  serverVersion: string,
  updateOutcome?: ServerSelfUpdateOutcome,
): ServerLifecycleStreamEvent =>
  ({
    version: 1,
    sequence: 1,
    type: "ready",
    payload: { at, environment: { serverVersion }, ...(updateOutcome ? { updateOutcome } : {}) },
  }) as ServerLifecycleStreamEvent;
const wsDisconnect = () =>
  new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) });
const session = (
  client: WsRpcProtocolClient,
  initialConfig: ServerConfig = CONFIG,
): RpcSession => ({
  client,
  initialConfig: Effect.succeed(initialConfig),
  subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
});

function makeCacheStore(opts?: {
  readonly initialServerConfig?: ServerConfig;
  readonly onSaveServerConfig?: Persistence.EnvironmentCacheStore["Service"]["saveServerConfig"];
}): Persistence.EnvironmentCacheStore["Service"] {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threads = new Map<string, OrchestrationV2ThreadDetailSnapshot>();
  const configs = new Map<EnvironmentId, ServerConfig>();
  const vcsRefs = new Map<string, VcsListRefsResult>();
  if (opts?.initialServerConfig !== undefined)
    configs.set(TARGET.environmentId, opts.initialServerConfig);
  const key = (id: EnvironmentId, sub: string) => `${id}\0${sub}`;
  return Persistence.EnvironmentCacheStore.of({
    loadShell: (id) => Effect.sync(() => Option.fromUndefinedOr(shells.get(id))),
    saveShell: (id, s, origin) =>
      Effect.sync(() => {
        shells.set(id, origin === undefined ? s : { ...s, origin });
      }),
    loadThread: (id, tid) => Effect.sync(() => Option.fromUndefinedOr(threads.get(key(id, tid)))),
    saveThread: (id, s) =>
      Effect.sync(() => {
        threads.set(key(id, s.projection.thread.id), s);
      }),
    removeThread: (id, tid) =>
      Effect.sync(() => {
        threads.delete(key(id, tid));
      }),
    loadServerConfig: (id) => Effect.sync(() => Option.fromUndefinedOr(configs.get(id))),
    saveServerConfig: (id, cfg) =>
      Effect.sync(() => {
        configs.set(id, cfg);
      }).pipe(Effect.andThen(opts?.onSaveServerConfig?.(id, cfg) ?? Effect.void)),
    loadVcsRefs: (id, cwd) => Effect.sync(() => Option.fromUndefinedOr(vcsRefs.get(key(id, cwd)))),
    saveVcsRefs: (id, cwd, refs) =>
      Effect.sync(() => {
        vcsRefs.set(key(id, cwd), refs);
      }),
    removeVcsRefs: (id, cwd) =>
      Effect.sync(() => {
        vcsRefs.delete(key(id, cwd));
      }),
    clearVcsRefs: (id) =>
      Effect.sync(() => {
        for (const k of vcsRefs.keys()) if (k.startsWith(`${id}\0`)) vcsRefs.delete(k);
      }),
    clear: (id) =>
      Effect.sync(() => {
        shells.delete(id);
        configs.delete(id);
        for (const k of threads.keys()) if (k.startsWith(`${id}\0`)) threads.delete(k);
        for (const k of vcsRefs.keys()) if (k.startsWith(`${id}\0`)) vcsRefs.delete(k);
      }),
  });
}

const makeSupervisor = Effect.fn("test.makeSupervisor")(function* (
  activeSession: RpcSession,
  state: SupervisorConnectionState = AVAILABLE_CONNECTION_STATE,
) {
  const supervisorSession = yield* SubscriptionRef.make(Option.some(activeSession));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(state),
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return { supervisor, supervisorSession };
});

const makeHarness = Effect.fn("test.makeServerTestHarness")(function* (opts: {
  readonly activeSession: RpcSession;
  readonly supervisorState?: SupervisorConnectionState;
  readonly configAtom?: Atom.Atom<ServerConfig | null>;
  readonly withPermissionGuard?: boolean;
  readonly shareTestClock?: boolean;
  readonly scheduleTask?: (task: () => void) => () => void;
}) {
  const { supervisor, supervisorSession } = yield* makeSupervisor(
    opts.activeSession,
    opts.supervisorState ?? { ...AVAILABLE_CONNECTION_STATE, phase: "connected" },
  );
  type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
  const run: Environments["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runStream: Environments["runStream"] = (_id, stream) =>
    Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    runStream,
    followStream: runStream,
    stateChanges: () => Stream.never,
    retryNow: () => Effect.void,
  } as unknown as Environments);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(Persistence.EnvironmentCacheStore, makeCacheStore()),
      opts.withPermissionGuard
        ? Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void })
        : Layer.empty,
      opts.shareTestClock
        ? Layer.merge(
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
            Layer.succeed(Scheduler.Scheduler, yield* Scheduler.Scheduler),
          )
        : Layer.empty,
    ),
  );
  const initialConfigAtom = opts.configAtom ?? Atom.make<ServerConfig | null>(CONFIG);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigAtom,
  });
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() =>
      opts.scheduleTask
        ? AtomRegistry.make({ scheduleTask: opts.scheduleTask })
        : AtomRegistry.make(),
    ),
    (r) => Effect.sync(() => r.dispose()),
  );
  return { registry, atoms, supervisor, supervisorSession };
});

describe("server updates", () => {
  it.effect("retries lost desktop commit and rejected credentials only during update restart", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      yield* Queue.offerAll(readyEvents, [
        readyEvent("2026-09-01T00:00:00.000Z", "0.0.30") as Parameters<
          typeof matchesServerUpdateReadyEvent
        >[1],
        readyEvent("2026-09-01T00:00:00.000Z", "0.0.31") as Parameters<
          typeof matchesServerUpdateReadyEvent
        >[1],
      ]);
      const retries = yield* Ref.make(0);
      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (c) => c + 1).pipe(Effect.andThen(Effect.fail(wsDisconnect()))),
      );
      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);

      const authRetries = yield* Ref.make(0);
      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(authRetries, (c) => c + 1),
        interval: Duration.zero,
      });
      expect(yield* Ref.get(authRetries)).toBe(1);
    }),
  );

  it.effect.each([
    { loss: "interrupt", resumes: true },
    { loss: "socket", resumes: true },
    { loss: "server_error", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", unary: true, resumes: false },
    { loss: "no_progress", resumes: false },
    { loss: "cancel", resumes: false },
    { loss: "socket", method: "respawn", resumes: true },
    { loss: "socket", method: "desktop-managed", resumes: false },
  ] as const)("handles $loss with $method, unary=$unary and recovery=$resumes", (scenario) =>
    Effect.gen(function* () {
      const { loss, resumes } = scenario;
      const method = "method" in scenario ? scenario.method : "boot-service";
      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });
      const observing = yield* Deferred.make<void>();
      const cancelFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const oldReady = yield* Deferred.make<void>();
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const config = {
        ...CONFIG,
        environment: {
          ...CONFIG.environment,
          serverVersion: "0.0.30",
          capabilities: {
            serverSelfUpdate: method,
            serverSelfUpdateProgress: !("unary" in scenario),
          },
        },
      } as ServerConfig;
      const rdy = (v: string) =>
        readyEvent("2026-09-01T00:00:00.000Z", v) as Parameters<
          typeof matchesServerUpdateReadyEvent
        >[1];
      let requested = false;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        [WS_METHODS.subscribeServerLifecycle]: () =>
          requested
            ? Stream.fromEffect(Deferred.succeed(observing, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.fromQueue(readyEvents)),
                Stream.tap((e) =>
                  e.payload.environment.serverVersion === "0.0.30"
                    ? Deferred.succeed(oldReady, undefined)
                    : Effect.void,
                ),
              )
            : Stream.make(rdy("0.0.30")).pipe(Stream.concat(Stream.never)),
        [WS_METHODS.serverUpdateServer]: () => Effect.fail(trackMismatch),
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              requested = true;
              return loss === "no_progress"
                ? Stream.empty
                : Stream.make({ type: "progress" as const, stage: "downloading" as const });
            }),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(
                loss === "cancel"
                  ? Effect.fiber.pipe(
                      Effect.flatMap((f) => Deferred.succeed(cancelFiber, f)),
                      Effect.andThen(Effect.never),
                    )
                  : loss === "interrupt"
                    ? Effect.interrupt
                    : Effect.fail(
                        loss === "server_error"
                          ? new ServerSelfUpdateError({ reason: "Archive verification failed." })
                          : loss === "track_mismatch"
                            ? trackMismatch
                            : wsDisconnect(),
                      ),
              ),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const { registry, atoms } = yield* makeHarness({
        activeSession: session(client),
        supervisorState: AVAILABLE_CONNECTION_STATE,
        configAtom: Atom.make<ServerConfig | null>(config),
        withPermissionGuard: true,
      });
      const pending = runAtomCommand(
        registry,
        atoms.updateServer,
        { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
        { reportFailure: false, reportDefect: false },
      );
      if (loss === "cancel") {
        yield* Fiber.interrupt(yield* Deferred.await(cancelFiber));
        const cancelled = yield* Effect.promise(() => pending);
        expect(cancelled._tag === "Failure" && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
        expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
          status: "idle",
        });
        expect(yield* Deferred.isDone(observing)).toBe(false);
        return;
      }
      const first = yield* Effect.raceFirst(
        Effect.promise(() => pending).pipe(Effect.as("settled")),
        Deferred.await(observing).pipe(Effect.as("observing")),
      );
      if (!resumes) {
        expect(first).toBe("settled");
        const failure = yield* Effect.promise(() => pending);
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failed = registry.get(serverUpdateStateAtom(TARGET.environmentId));
        expect(failed).toMatchObject({ status: "failed" });
        if (
          loss === "track_mismatch" &&
          AsyncResult.isFailure(failure) &&
          failed.status === "failed"
        ) {
          const cause = Cause.squash(failure.cause);
          expect(failed.i18nMessage).toEqual(errorI18nMessage(cause));
          expect(errorDisplayMessage(cause)).toBe(trackMismatch.message);
          expect(serverUpdateFailureText(failed)).toBe(trackMismatch.message);
        }
        return;
      }
      expect(first).toBe("observing");
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
      });
      yield* Queue.offer(readyEvents, rdy("0.0.30"));
      yield* Deferred.await(oldReady);
      yield* Queue.offer(readyEvents, rdy("0.0.31"));
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => pending))).toBe(true);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({ status: "idle" });
    }),
  );

  it("keeps running update state after unmount and preserves redacted provider settings and scopes", () => {
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        task();
        return () => {};
      },
    });
    const stateAtom = serverUpdateStateAtom(TARGET.environmentId);
    const running = {
      status: "running",
      stage: "downloading",
      fromVersion: "0.0.30",
      targetVersion: "0.0.31",
    } as const;
    const unmount = registry.mount(stateAtom);
    registry.set(stateAtom, running);
    unmount();
    expect(registry.get(stateAtom)).toEqual(running);
    registry.dispose();

    const instanceId = ProviderInstanceId.make("codex_work");
    const instance = {
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      environment: [{ name: "GH_TOKEN", value: "", sensitive: true, valueRedacted: true }],
      config: { binaryPath: "codex", backgroundCompactionEnabled: true },
    };
    const override = providerBackgroundCompactionUpdate(instanceId, instance, false);
    expect(override?.providerInstanceMutation).toEqual({
      operation: "upsert",
      instanceId,
      instance: {
        ...instance,
        config: { binaryPath: "codex", backgroundCompactionEnabled: false },
      },
    });
    expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, override)).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        ...override,
        patch: { keepScreenOn: true },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
    expect(
      providerBackgroundCompactionUpdate(instanceId, { ...instance, config: "invalid" }, true),
    ).toBeNull();
    expect(
      providerBackgroundCompactionUpdate(instanceId, instance, null)?.providerInstanceMutation,
    ).toMatchObject({ instance: { config: { binaryPath: "codex" } } });
  });

  it("classifies legacy handoff loss, validates launcher outcomes, and resumes after disconnect", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(wsDisconnect()))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({ kind: "Unknown", cause: new Error("refused") }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible",
              cause: new Error("bad"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after progress disconnect and rejects foreign or rolled-back outcomes", () =>
    Effect.gen(function* () {
      const respawn = { targetVersion: "0.0.31", method: "respawn" as const };
      expect(
        yield* resolveServerUpdateProgressResult(
          respawn.targetVersion,
          Option.some(respawn),
          Exit.fail(wsDisconnect()),
        ),
      ).toEqual(respawn);

      const boot = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const mk = (status: "committed" | "rolled-back", id = "update-1") =>
        readyEvent("2026-08-01T00:00:00.000Z", status === "committed" ? "0.0.31" : "0.0.30", {
          id,
          fromVersion: "0.0.30",
          targetVersion: "0.0.31",
          status,
          ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      expect(matchesServerUpdateReadyEvent(boot, mk("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(boot, mk("committed"));
      expect(
        (yield* Effect.flip(validateServerUpdateReadyEvent(boot, mk("rolled-back")))).message,
      ).toBe("prepared-timeout");
      expect(
        yield* Effect.flip(validateServerUpdateReadyEvent(boot, mk("rolled-back", "manual-1"))),
      ).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  const UPDATE_CONFIG = {
    ...CONFIG,
    environment: {
      serverVersion: "0.0.30",
      capabilities: { serverSelfUpdate: "boot-service", serverSelfUpdateProgress: true },
    },
  } as unknown as ServerConfig;
  const ACCEPTING = readyEvent("2026-08-01T00:00:00.000Z", "0.0.30");
  const after = (delay: Duration.Input, event: ServerLifecycleStreamEvent) =>
    Stream.fromEffect(Effect.as(Effect.sleep(delay), event));

  it.effect.each([
    {
      label: "fails on uncommitted resume",
      reconnect: false,
      resumed: after("1 second", ACCEPTING).pipe(
        Stream.concat(after("1 minute", readyEvent("2026-08-01T00:05:00.000Z", "0.0.31"))),
      ),
      expectedStatus: "failed",
    },
    {
      label: "waits when reconnect lands before request",
      reconnect: true,
      resumed: after("1 second", readyEvent("2026-08-01T00:01:00.000Z", "0.0.30")).pipe(
        Stream.concat(
          after(
            "1 minute",
            readyEvent("2026-08-01T00:05:00.000Z", "0.0.31", {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status: "committed",
            }),
          ),
        ),
      ),
      expectedStatus: "idle",
    },
  ] as const)("launcher update resume: $label", ({ reconnect, resumed, expectedStatus }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const resumeSubscribed = yield* Deferred.make<void>();
      let acknowledged = false;
      let sessionRef: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.fromEffect(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  acknowledged = true;
                  return {
                    type: "complete" as const,
                    result: {
                      targetVersion: "0.0.31",
                      method: "boot-service" as const,
                      updateId: "update-1",
                    },
                  };
                }),
              ),
            ),
          ),
        [WS_METHODS.subscribeServerLifecycle]: () => {
          const events = acknowledged
            ? Deferred.succeed(resumeSubscribed, undefined).pipe(Effect.as(resumed))
            : Effect.succeed(Stream.make(ACCEPTING));
          const doReconnect =
            !acknowledged && reconnect
              ? SubscriptionRef.set(sessionRef, Option.some(session(client, UPDATE_CONFIG)))
              : Effect.void;
          return Stream.unwrap(
            Deferred.succeed(started, undefined).pipe(Effect.andThen(events)),
          ).pipe(Stream.concat(Stream.never), Stream.ensuring(doReconnect));
        },
      } as unknown as WsRpcProtocolClient;
      const { registry, atoms, supervisorSession } = yield* makeHarness({
        activeSession: session(client, UPDATE_CONFIG),
        supervisorState: AVAILABLE_CONNECTION_STATE,
        configAtom: Atom.make<ServerConfig | null>(UPDATE_CONFIG),
        shareTestClock: true,
      });
      sessionRef = supervisorSession;
      const stateAtom = serverUpdateStateAtom(TARGET.environmentId);
      yield* Effect.promise((signal) =>
        runAtomCommand(
          registry,
          atoms.updateServer,
          { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
          { reportFailure: false, reportDefect: false, signal },
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(resumeSubscribed);
      yield* TestClock.adjust("1 second");
      expect(registry.get(stateAtom)).toMatchObject({ status: "running", stage: "resuming" });
      yield* TestClock.adjust("1 minute");
      expect(registry.get(stateAtom)).toMatchObject({ status: expectedStatus });
    }),
  );
});

describe("server state projection", () => {
  it.effect(
    "caches catalog digests, rejects stale replies, and applies newer replies on digest advance",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
          const catalogs = yield* Queue.unbounded<ReadonlyArray<FetchedMachineCatalog>>();
          const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
          const client = {
            [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
          } as unknown as WsRpcProtocolClient;
          const { supervisor } = yield* makeSupervisor(session(client));
          const cache = makeCacheStore({
            initialServerConfig: { ...CONFIG, keybindingsConfigPath: "/cached/keybindings.json" },
            onSaveServerConfig: (_id, c) => Ref.update(saved, (a) => [...a, c]),
          });
          const state = yield* makeEnvironmentServerConfigState(
            { environmentThemes: true, usageLimitSources: true },
            Stream.fromQueue(catalogs),
          ).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          );
          const [id1, id2, id3] = [
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("codex"),
            ProviderInstanceId.make("cursor"),
          ];
          const send = (event: ServerConfigStreamEvent) =>
            Queue.offer(events, event).pipe(
              Effect.andThen(
                SubscriptionRef.changes(state).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((v) => v.value),
                  Stream.filter((p) => p.latestEvent === event),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                ),
              ),
            );
          const snap = (catalogDigest = "d1", serverTime = CONFIG.serverTime) =>
            snapEvent({
              ...CONFIG,
              serverTime,
              providers: [
                { instanceId: id1, slashCommands: [], skills: [], catalogDigest },
                { instanceId: id2, slashCommands: [], skills: [], catalogDigest: "c1" },
                { instanceId: id3, slashCommands: [], skills: [], catalogDigest: "t1" },
              ],
            } as unknown as ServerConfig);
          const waitProvider = (idx: number, digest: string) =>
            SubscriptionRef.changes(state).pipe(
              Stream.map((v) => Option.getOrThrow(v).config.providers),
              Stream.filter((ps) => ps[idx]?.loadedCatalogDigest === digest),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );

          yield* send(snap());
          yield* Queue.offer(catalogs, [
            { instanceId: id1, digest: "d1", slashCommands: [{ name: "compact" }], skills: [] },
          ]);
          expect((yield* waitProvider(0, "d1"))[0]?.slashCommands).toEqual([{ name: "compact" }]);
          yield* TestClock.adjust("10 seconds");
          expect((yield* Ref.get(saved)).at(-1)?.providers[0]).toMatchObject({
            slashCommands: [{ name: "compact" }],
            loadedCatalogDigest: "d1",
          });
          expect(
            (yield* send(snap("d1", "2026-12-19T12:00:00.000Z"))).config.providers[0],
          ).toMatchObject({ loadedCatalogDigest: "d1" });

          yield* Queue.offer(catalogs, [
            { instanceId: id1, digest: "d0", slashCommands: [{ name: "old" }], skills: [] },
            { instanceId: id2, digest: "c1", slashCommands: [], skills: [] },
          ]);
          expect((yield* waitProvider(1, "c1"))[0]).toMatchObject({
            slashCommands: [{ name: "compact" }],
            loadedCatalogDigest: "d1",
          });
          yield* Queue.offer(catalogs, [
            { instanceId: id1, digest: "d2", slashCommands: [{ name: "new" }], skills: [] },
            { instanceId: id3, digest: "t1", slashCommands: [], skills: [] },
          ]);
          expect((yield* waitProvider(2, "t1"))[0]).toMatchObject({ loadedCatalogDigest: "d1" });
          expect((yield* send(snap("d2"))).config.providers[0]).toMatchObject({
            slashCommands: [{ name: "new" }],
            loadedCatalogDigest: "d2",
          });
        }),
      ),
  );

  it("prefers active session config over cache and merges on-demand workspace snapshots safely", () => {
    const cfg = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = cfg("cache", "0.0.29");
    const initial = cfg("session", "0.0.30");
    const live = cfg("live", "0.0.30");
    expect(
      resolveServerConfigValue(
        { config: cached, latestEvent: snapEvent(cached), source: "cache" },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        { config: live, latestEvent: snapEvent(live), source: "live" },
        initial,
      ),
    ).toBe(live);

    const claude = ProviderInstanceId.make("claudeAgent");
    const snap = (cwd: string, name: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snap>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snap("/a", "claude");
    const fetched = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      provider(claude),
    );
    expect(
      withFetchedWorkspaceSnapshots(configWith(true, [provider(claude)]), fetched).providers[0]
        ?.workspaceSnapshots,
    ).toEqual([claudeA]);
    expect(
      recordFetchedWorkspaceSnapshot(
        fetched,
        { instanceId: claude, cwd: "/a", fresh: false },
        [provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA])],
        provider(claude),
      ),
    ).toBe(fetched);
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          {
            ...provider(claude),
            checkedAt: "2026-10-25T00:09:00.000Z",
          } as unknown as ServerConfig["providers"][number],
        ]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();
    expect(
      withFetchedWorkspaceSnapshots(configWith(false, [provider(claude)]), fetched).providers[0]
        ?.workspaceSnapshots,
    ).toBeUndefined();
    expect(
      recordFetchedWorkspaceSnapshot(
        fetched,
        { instanceId: claude, cwd: "/a", fresh: true },
        [],
        provider(claude),
      ),
    ).toEqual([]);

    const digested = (catalogDigest: string) =>
      ({ ...provider(claude), catalogDigest }) as ReturnType<typeof provider>;
    const byDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    expect(
      withFetchedWorkspaceSnapshots(configWith(true, [digested("d1")]), byDigest).providers[0]
        ?.workspaceSnapshots,
    ).toEqual([claudeA]);
    expect(
      withFetchedWorkspaceSnapshots(configWith(true, [digested("d2")]), byDigest).providers[0]
        ?.workspaceSnapshots,
    ).toBeUndefined();
  });

  it.effect.each([true, false])(
    "persists cached config projection only when live config changes (changed: %s)",
    (changed) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
        const savedConfigs = yield* Queue.unbounded<ServerConfig>();
        const client = {
          [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const { supervisor } = yield* makeSupervisor(session(client));
        const cache = makeCacheStore({
          initialServerConfig: CONFIG,
          onSaveServerConfig: (_id, c) => Queue.offer(savedConfigs, c),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const state = yield* makeEnvironmentServerConfigState({}).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(Persistence.EnvironmentCacheStore, cache),
            );
            const live = changed
              ? { ...CONFIG, keybindingsConfigPath: "/live/keybindings.json" }
              : CONFIG;
            yield* Queue.offer(events, snapEvent(live));
            const projected = yield* SubscriptionRef.changes(state).pipe(
              Stream.filter((v) => Option.isSome(v) && v.value.source === "live"),
              Stream.runHead,
            );
            expect(Option.getOrThrow(Option.getOrThrow(projected)).config).toEqual(live);
          }),
        );
        const saved = yield* Queue.poll(savedConfigs);
        expect(Option.isSome(saved)).toBe(changed);
      }),
  );
});

describe("shared lifecycle, polling, telemetry, usage, and derived triggers", () => {
  it.effect("shares one subscribeServerLifecycle stream and switches cleanly on reconnect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const firstEvents = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
        const secondEvents = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
        const firstSub = yield* Deferred.make<void>();
        const secondSub = yield* Deferred.make<void>();
        const mkClient = (
          sub: Deferred.Deferred<void>,
          events: Queue.Queue<ServerLifecycleStreamEvent>,
        ) =>
          ({
            [WS_METHODS.subscribeServerLifecycle]: () => {
              calls += 1;
              return Stream.fromEffect(Deferred.succeed(sub, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.fromQueue(events)),
              );
            },
          }) as unknown as WsRpcProtocolClient;
        const { registry, atoms, supervisorSession } = yield* makeHarness({
          activeSession: session(mkClient(firstSub, firstEvents)),
        });
        const welcome1 = {
          environment: {} as ServerLifecycleWelcomePayload["environment"],
          cwd: "/first",
          projectName: "first",
        } as ServerLifecycleWelcomePayload;
        const welcome2 = { ...welcome1, cwd: "/second", projectName: "second" };
        const outcome: ServerSelfUpdateOutcome = {
          id: "u1",
          fromVersion: "0.0.30",
          targetVersion: "0.0.31",
          status: "rolled-back",
          reason: "prepared-timeout",
        };
        const migration: ServerLifecycleLegacyThreadMigrationPayload = {
          status: "running",
          totalThreadCount: 4,
        };
        const t = { environmentId: TARGET.environmentId, input: {} };
        const [wAtom, oAtom, mAtom] = [
          atoms.welcome(t),
          atoms.updateOutcome(t),
          atoms.legacyThreadMigration(t),
        ];
        yield* AtomRegistry.mount(registry, wAtom);
        yield* AtomRegistry.mount(registry, oAtom);
        yield* AtomRegistry.mount(registry, mAtom);
        yield* Deferred.await(firstSub);
        expect(calls).toBe(1);
        const awaitAtom = <A, E>(
          atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
          pred: (r: AsyncResult.AsyncResult<A, E>) => boolean,
        ) =>
          AtomRegistry.toStream(registry, atom).pipe(
            Stream.filter(pred),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.forkChild,
          );
        const w1 = yield* awaitAtom(wAtom, (r) => AsyncResult.isSuccess(r) && r.value === welcome1);
        const o1 = yield* awaitAtom(oAtom, (r) => AsyncResult.isSuccess(r) && r.value === outcome);
        const m1 = yield* awaitAtom(
          mAtom,
          (r) => AsyncResult.isSuccess(r) && r.value === migration,
        );
        yield* Queue.offerAll(firstEvents, [
          { version: 1, sequence: 1, type: "welcome", payload: welcome1 },
          {
            version: 1,
            sequence: 2,
            type: "ready",
            payload: {
              at: "2026-08-01T00:00:00.000Z",
              environment: {} as ServerLifecycleWelcomePayload["environment"],
              updateOutcome: outcome,
            },
          },
          { version: 1, sequence: 3, type: "legacyThreadMigration", payload: migration },
        ]);
        expect(AsyncResult.getOrElse(yield* Fiber.join(w1), () => null)).toBe(welcome1);
        expect(AsyncResult.getOrElse(yield* Fiber.join(o1), () => null)).toBe(outcome);
        expect(AsyncResult.getOrElse(yield* Fiber.join(m1), () => null)).toBe(migration);
        expect(calls).toBe(1);
        const cleared = yield* awaitAtom(wAtom, AsyncResult.isInitial);
        yield* SubscriptionRef.set(
          supervisorSession,
          Option.some(session(mkClient(secondSub, secondEvents))),
        );
        yield* Deferred.await(secondSub);
        yield* Fiber.join(cleared);
        expect(calls).toBe(2);
        const w2 = yield* awaitAtom(wAtom, (r) => AsyncResult.isSuccess(r) && r.value === welcome2);
        yield* Queue.offer(firstEvents, {
          version: 1,
          sequence: 4,
          type: "welcome",
          payload: { ...welcome1, cwd: "/stale" },
        });
        yield* Queue.offer(secondEvents, {
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: welcome2,
        });
        expect(AsyncResult.getOrElse(yield* Fiber.join(w2), () => null)).toBe(welcome2);
      }),
    ),
  );

  it.effect("polls liveHostResources every 15s while mounted and stops on unmount", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers();
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let reads = 0;
        const client = {
          [WS_METHODS.serverGetHostResources]: () =>
            Effect.sync(() => ({
              sampledAt: reads++,
              cpuUtilization: 0.25,
              cpuCount: 8,
              availableMemoryBytes: 8_000,
              totalMemoryBytes: 16_000,
            })),
        } as unknown as WsRpcProtocolClient;
        const { registry, atoms } = yield* makeHarness({ activeSession: session(client) });
        const live = atoms.liveHostResources({ environmentId: TARGET.environmentId, input: {} });
        const unmount = registry.mount(live);
        expect(
          (yield* AtomRegistry.getResult(registry, live, { suspendOnWaiting: true })).sampledAt,
        ).toBe(0);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(14_999));
        expect(reads).toBe(1);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        expect(reads).toBe(2);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(reads).toBe(2);
      }),
    ),
  );

  it.effect.each([
    ["resourceTelemetryHistory", WS_METHODS.serverGetResourceTelemetryHistory],
    ["processResourceHistory", WS_METHODS.serverGetProcessResourceHistory],
  ] as const)(
    "%s merges incremental buckets and falls back on missing leading bucket",
    ([atomKey, method]) =>
      Effect.scoped(
        Effect.gen(function* () {
          vi.useFakeTimers();
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
          const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
          const bucket = (s: number, e: number, avg: number) => ({
            startedAt: DateTime.makeUnsafe(baseMs + s),
            endedAt: DateTime.makeUnsafe(baseMs + e),
            avgCpuPercent: avg,
            maxCpuPercent: avg,
            maxRssBytes: 1_024,
            ioReadBytes: 0,
            ioWriteBytes: 0,
            maxProcessCount: 1,
          });
          const requests: Array<{
            readonly windowMs: number;
            readonly bucketMs: number;
            readonly sinceTimestamp?: number;
          }> = [];
          const replies = [
            {
              readAt: DateTime.makeUnsafe(baseMs + 63_000),
              windowMs: 60_000,
              bucketMs: 10_000,
              sampleIntervalMs: 1_000,
              retainedSampleCount: 7,
              buckets: [
                bucket(3_000, 10_000, 99),
                bucket(10_000, 20_000, 10),
                bucket(20_000, 30_000, 20),
                bucket(30_000, 40_000, 30),
                bucket(40_000, 50_000, 40),
                bucket(50_000, 60_000, 50),
                bucket(60_000, 63_000, 60),
              ],
              topProcesses: [],
            },
            {
              readAt: DateTime.makeUnsafe(baseMs + 68_000),
              windowMs: 60_000,
              bucketMs: 10_000,
              sampleIntervalMs: 1_000,
              retainedSampleCount: 8,
              incremental: true,
              buckets: [bucket(8_000, 10_000, 12), bucket(60_000, 68_000, 65)],
              topProcesses: [],
            },
            {
              readAt: DateTime.makeUnsafe(baseMs + 73_000),
              windowMs: 60_000,
              bucketMs: 10_000,
              sampleIntervalMs: 1_000,
              retainedSampleCount: 8,
              incremental: true,
              buckets: [bucket(60_000, 70_000, 66), bucket(70_000, 73_000, 70)],
              topProcesses: [],
            },
            {
              readAt: DateTime.makeUnsafe(baseMs + 73_000),
              windowMs: 60_000,
              bucketMs: 10_000,
              sampleIntervalMs: 1_000,
              retainedSampleCount: 8,
              buckets: [
                bucket(13_000, 20_000, 15),
                bucket(20_000, 30_000, 20),
                bucket(30_000, 40_000, 30),
                bucket(40_000, 50_000, 40),
                bucket(50_000, 60_000, 50),
                bucket(60_000, 70_000, 66),
                bucket(70_000, 73_000, 70),
              ],
              topProcesses: [],
            },
          ];
          const client = {
            [method]: (input: {
              readonly windowMs: number;
              readonly bucketMs: number;
              readonly sinceTimestamp?: number;
            }) =>
              Effect.sync(() => {
                requests.push(input);
                return replies[requests.length - 1]!;
              }),
          } as unknown as WsRpcProtocolClient;
          const { registry, atoms } = yield* makeHarness({ activeSession: session(client) });
          const history: Atom.Atom<
            AsyncResult.AsyncResult<
              {
                readonly buckets: ReadonlyArray<{
                  readonly startedAt: DateTime.Utc;
                  readonly avgCpuPercent: number;
                }>;
                readonly incremental?: boolean | undefined;
              },
              Error
            >
          > = atoms[atomKey]({
            environmentId: TARGET.environmentId,
            input: { windowMs: 60_000, bucketMs: 10_000 },
          });
          const unmount = registry.mount(history);
          expect(
            (yield* AtomRegistry.getResult(registry, history, {
              suspendOnWaiting: true,
            })).buckets.map((b) => b.avgCpuPercent),
          ).toEqual([99, 10, 20, 30, 40, 50, 60]);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
          const merged = yield* AtomRegistry.getResult(registry, history, {
            suspendOnWaiting: true,
          });
          expect(requests[1]).toEqual({
            windowMs: 60_000,
            bucketMs: 10_000,
            sinceTimestamp: baseMs + 60_000,
          });
          expect(merged.incremental).toBe(false);
          expect(merged.buckets.map((b) => b.avgCpuPercent)).toEqual([12, 10, 20, 30, 40, 50, 65]);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
          const fallback = yield* AtomRegistry.getResult(registry, history, {
            suspendOnWaiting: true,
          });
          expect(requests[3]).toEqual({ windowMs: 60_000, bucketMs: 10_000 });
          expect(fallback.buckets.map((b) => b.avgCpuPercent)).toEqual([
            15, 20, 30, 40, 50, 66, 70,
          ]);
          unmount();
          const t = Date.parse("2026-06-17T12:00:50.000Z");
          expect(
            diagnosticsHistorySinceTimestamp(
              Option.some({
                windowMs: 60_000,
                bucketMs: 10_000,
                retainedSampleCount: 0,
                buckets: [{ startedAt: DateTime.makeUnsafe(t) }],
              }),
              {},
            ),
          ).toBeUndefined();
          expect(
            diagnosticsHistorySinceTimestamp(
              Option.some({
                windowMs: 60_000,
                bucketMs: 10_000,
                retainedSampleCount: 3,
                buckets: [{ startedAt: DateTime.makeUnsafe(t) }],
              }),
              {},
            ),
          ).toBe(t);
        }),
      ),
  );

  it.effect(
    "hydrates usageSummary across ifRevision reads and guards against mismatched revisions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const bucket = {
            day: UsageDay.make("2026-08-01"),
            provider: "claude" as const,
            model: "claude-fable-5",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 5,
              reasoningTokens: 0,
            },
            costUsd: 0.01,
            cacheSavingsUsd: 0,
            costSource: "modelPriced" as const,
            records: 1,
            unpricedRecords: 0,
            sessions: 1,
          };
          const base: UsageSummary = {
            contractVersion: 6,
            readAt: "2026-08-01T10:00:00.000Z",
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-08-01"),
            untilDay: UsageDay.make("2026-08-01"),
            buckets: [bucket],
            sources: [],
            pricing: {
              status: "fresh",
              source: "litellm",
              fetchedAt: "2026-08-01T09:00:00.000Z",
              knownModels: 1,
            },
            scanDurationMs: 12,
            revision: "rev-1",
          };
          const baseSource = {
            fingerprint: {
              hostId: "host-1",
              provider: "claude" as const,
              resolvedHomePath: "/home/u/.claude",
              volumeId: "1:1",
            },
            status: "ok" as const,
            scannedFiles: 1,
            skippedFiles: 0,
            malformedRecords: 0,
            distinctSessions: 1,
            message: null,
          };
          const requests: UsageSummaryInput[] = [];
          const client = {
            [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(base.pricing),
            [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
              Effect.sync((): UsageSummary => {
                requests.push(input);
                if (input.provisional)
                  return { ...base, sources: [{ ...baseSource, refreshing: true }] };
                if (input.awaitRefresh)
                  return { ...base, buckets: [], sources: [baseSource], notModified: true };
                if (requests.length === 2)
                  return {
                    ...base,
                    buckets: [],
                    sources: [{ ...baseSource, refreshing: true }],
                    notModified: true,
                  };
                if (requests.length === 4)
                  return {
                    ...base,
                    buckets: [{ ...bucket, records: 2 }],
                    sources: [baseSource],
                    revision: "rev-2",
                  };
                return {
                  ...base,
                  buckets: [],
                  sources: [baseSource],
                  revision: "rev-2",
                  notModified: true,
                };
              }),
          } as unknown as WsRpcProtocolClient;
          const { registry, atoms } = yield* makeHarness({ activeSession: session(client) });
          const input: UsageSummaryInput = {
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-08-01"),
            untilDay: UsageDay.make("2026-08-01"),
          };
          const query = atoms.usageSummary({ environmentId: TARGET.environmentId, input });
          const unmount = registry.mount(query);
          expect(
            (yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true })).buckets,
          ).toEqual([bucket]);
          expect(requests).toEqual([
            { ...input, provisional: true },
            { ...input, maxStaleMs: 60_000, ifRevision: "rev-1" },
            { ...input, awaitRefresh: true, maxStaleMs: 60_000, ifRevision: "rev-1" },
          ]);
          registry.refresh(query);
          expect(
            (yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true })).revision,
          ).toBe("rev-2");
          yield* Effect.promise(() =>
            runAtomCommand(registry, atoms.refreshUsageRates, {
              environmentId: TARGET.environmentId,
              input: {},
            }),
          );
          registry.refresh(query);
          expect(
            (yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true })).buckets,
          ).toEqual([{ ...bucket, records: 2 }]);
          expect(requests[4]).toEqual({ ...input, ifRevision: "rev-2" });
          unmount();

          const mismatched: UsageSummary = {
            ...base,
            buckets: [],
            revision: "other",
            notModified: true,
          };
          const matched = hydrateUsageSummary({ ...base, buckets: [], notModified: true }, base);
          expect(matched.buckets).toEqual([bucket]);
          expect(matched.notModified).toBeUndefined();
          expect(hydrateUsageSummary(mismatched, base)).toBe(mismatched);
          expect(hydrateUsageSummary(mismatched, null)).toBe(mismatched);
          const { revision: _ignored, ...noRev } = base;
          expect(
            hydrateUsageSummary({ ...noRev, buckets: [], notModified: true }, noRev),
          ).toMatchObject({ notModified: true });
        }),
      ),
  );

  it.effect(
    "refetches toolsList, mcpGatewayServers, and mcpServerIcons only on relevant config or revision changes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let [toolsCalls, gwCalls, iconCalls] = [0, 0, 0];
          const client = {
            [WS_METHODS.toolsList]: () =>
              Effect.sync(() => {
                toolsCalls += 1;
                return { tools: [], mcpServers: [] };
              }),
            [WS_METHODS.mcpGatewayServers]: () =>
              Effect.sync(() => {
                gwCalls += 1;
                return { enabled: true, servers: [] };
              }),
            [WS_METHODS.mcpServerIcons]: () =>
              Effect.sync(() => {
                iconCalls += 1;
                return { icons: {} };
              }),
          } as unknown as WsRpcProtocolClient;
          const baseConfig = {
            ...CONFIG,
            providers: [
              {
                instanceId: ProviderInstanceId.make("codex"),
                enabled: true,
                checkedAt: "2026-01-01T00:00:00.000Z",
                skills: [],
                workspaceSnapshots: [],
              },
            ],
            settings: {
              defaultAutoPull: false,
              disabledSkills: [],
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v1" },
                },
              },
              projectSettingsOverrides: {},
              mcpGatewayEnabled: true,
              secretProviders: [],
            },
          } as unknown as ServerConfig;
          const configAtom = Atom.make<ServerConfig | null>(baseConfig).pipe(Atom.keepAlive);
          const { registry, atoms } = yield* makeHarness({
            activeSession: session(client),
            configAtom,
            scheduleTask: (task) => {
              let off = false;
              queueMicrotask(() => {
                if (!off) task();
              });
              return () => {
                off = true;
              };
            },
          });
          const t = { environmentId: TARGET.environmentId, input: {} };
          const [toolsAtom, gwAtom, iconAtom] = [
            atoms.toolsList(t),
            atoms.mcpGatewayServers(t),
            atoms.mcpServerIcons(t),
          ];
          const unmounts = [
            registry.mount(toolsAtom),
            registry.mount(gwAtom),
            registry.mount(iconAtom),
          ];
          yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((u) => u())));
          yield* Effect.all([
            AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true }),
            AtomRegistry.getResult(registry, gwAtom, { suspendOnWaiting: true }),
            AtomRegistry.getResult(registry, iconAtom, { suspendOnWaiting: true }),
          ]);
          expect([toolsCalls, gwCalls, iconCalls]).toEqual([1, 1, 1]);

          registry.set(configAtom, {
            ...baseConfig,
            settings: { ...baseConfig.settings, defaultAutoPull: true },
          } as unknown as ServerConfig);
          yield* Effect.yieldNow;
          expect([toolsCalls, gwCalls, iconCalls]).toEqual([1, 1, 1]);

          registry.set(configAtom, {
            ...baseConfig,
            settings: { ...baseConfig.settings, disabledSkills: ["skill-a"] },
          } as unknown as ServerConfig);
          yield* AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true });
          expect([toolsCalls, gwCalls, iconCalls]).toEqual([2, 1, 1]);

          registry.set(configAtom, {
            ...baseConfig,
            settings: {
              ...baseConfig.settings,
              disabledSkills: ["skill-a"],
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v2" },
                },
              },
            },
          } as unknown as ServerConfig);
          yield* AtomRegistry.getResult(registry, gwAtom, { suspendOnWaiting: true });
          yield* AtomRegistry.getResult(registry, iconAtom, { suspendOnWaiting: true });
          expect([gwCalls, iconCalls]).toEqual([2, 2]);

          bumpMcpGatewayRevision(registry, TARGET.environmentId);
          yield* AtomRegistry.getResult(registry, gwAtom, { suspendOnWaiting: true });
          yield* AtomRegistry.getResult(registry, iconAtom, { suspendOnWaiting: true });
          expect([gwCalls, iconCalls]).toEqual([3, 3]);
        }),
      ),
  );
});

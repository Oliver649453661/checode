import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  WS_METHODS,
  type AuthSessionState,
  type OrchestrationV2ThreadDetailSnapshot,
  type ServerConfig,
  type ThreadId,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
  type VcsStatusSubscriptionInput,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createGitEnvironmentAtoms } from "./git.ts";
import { createVcsEnvironmentAtoms, makeCachedVcsRefsChanges, resolveQuickAction } from "./vcs.ts";
import { invalidateVcsRefs, vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const GRANTED_SESSION: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthSourceControlWriteScope],
};

const CACHED_REFS: VcsListRefsResult = {
  refs: [{ name: "main", current: true, isDefault: true, worktreePath: "/repo" }],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

const LIVE_REFS: VcsListRefsResult = {
  ...CACHED_REFS,
  refs: [{ name: "release", current: true, isDefault: true, worktreePath: "/repo" }],
};

const flushMicrotasks = Effect.promise(() =>
  Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve()),
);

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function makeInMemoryCacheStore(options?: {
  readonly initialRefs?: VcsListRefsResult;
  readonly onClearVcsRefs?: (environmentId: EnvironmentId) => Effect.Effect<void>;
}) {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threads = new Map<string, OrchestrationV2ThreadDetailSnapshot>();
  const configs = new Map<EnvironmentId, ServerConfig>();
  const vcsRefs = new Map<string, VcsListRefsResult>();
  if (options?.initialRefs !== undefined) {
    vcsRefs.set(`${TARGET.environmentId}\0/repo`, options.initialRefs);
  }
  const threadKey = (envId: EnvironmentId, threadId: ThreadId) => `${envId}\0${threadId}`;
  const refsKey = (envId: EnvironmentId, cwd: string) => `${envId}\0${cwd}`;
  const deleteByEnv = <V>(map: Map<string, V>, envId: EnvironmentId) => {
    const prefix = `${envId}\0`;
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  };
  return Persistence.EnvironmentCacheStore.of({
    loadShell: (envId) => Effect.sync(() => Option.fromUndefinedOr(shells.get(envId))),
    saveShell: (envId, snapshot, origin) =>
      Effect.sync(() => {
        shells.set(envId, { ...snapshot, ...(origin === undefined ? {} : { origin }) });
      }),
    loadThread: (envId, threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(threads.get(threadKey(envId, threadId)))),
    saveThread: (envId, snapshot) =>
      Effect.sync(() => {
        threads.set(threadKey(envId, snapshot.projection.thread.id), snapshot);
      }),
    removeThread: (envId, threadId) =>
      Effect.sync(() => {
        threads.delete(threadKey(envId, threadId));
      }),
    loadServerConfig: (envId) => Effect.sync(() => Option.fromUndefinedOr(configs.get(envId))),
    saveServerConfig: (envId, config) =>
      Effect.sync(() => {
        configs.set(envId, config);
      }),
    loadVcsRefs: (envId, cwd) =>
      Effect.sync(() => Option.fromUndefinedOr(vcsRefs.get(refsKey(envId, cwd)))),
    saveVcsRefs: (envId, cwd, refs) =>
      Effect.sync(() => {
        vcsRefs.set(refsKey(envId, cwd), refs);
      }),
    removeVcsRefs: (envId, cwd) =>
      Effect.sync(() => {
        vcsRefs.delete(refsKey(envId, cwd));
      }),
    clearVcsRefs: (envId) =>
      Effect.sync(() => {
        deleteByEnv(vcsRefs, envId);
      }).pipe(Effect.andThen(options?.onClearVcsRefs?.(envId) ?? Effect.void)),
    clear: (envId) =>
      Effect.sync(() => {
        shells.delete(envId);
        configs.delete(envId);
        deleteByEnv(threads, envId);
        deleteByEnv(vcsRefs, envId);
      }),
  });
}

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const makeVcsHarness = Effect.fnUntraced(function* (options: {
  readonly initialSession: RpcSession;
  readonly onClearVcsRefs?: (environmentId: EnvironmentId) => Effect.Effect<void>;
  readonly registryOptions?: Parameters<typeof AtomRegistry.make>[0];
}) {
  const activeSession = yield* SubscriptionRef.make(Option.some(options.initialSession));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        makeInMemoryCacheStore(
          options.onClearVcsRefs === undefined
            ? undefined
            : { onClearVcsRefs: options.onClearVcsRefs },
        ),
      ),
      RpcHttp.layerRemoteHttpClient(async () => Response.json(GRANTED_SESSION)),
    ),
  );
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options.registryOptions)),
    (value) => Effect.sync(() => value.dispose()),
  );
  const waitForStatus = (
    atom: Atom.Atom<AsyncResult.AsyncResult<VcsStatusResult, unknown>>,
    predicate: (value: VcsStatusResult) => boolean,
  ) =>
    Effect.callback<VcsStatusResult>((resume) => {
      const current = registry.get(atom);
      if (AsyncResult.isSuccess(current) && predicate(current.value)) {
        return resume(Effect.succeed(current.value));
      }
      const cancel = registry.subscribe(atom, (result) => {
        if (AsyncResult.isSuccess(result) && predicate(result.value)) {
          cancel();
          resume(Effect.succeed(result.value));
        }
      });
      return Effect.sync(cancel);
    });
  return {
    activeSession,
    runtime,
    registry,
    atoms: createVcsEnvironmentAtoms(runtime),
    waitForStatus,
  };
});

describe("branch subscriptions", () => {
  it.effect.each([true, false])(
    "shares and releases branch streams across session replacement (capability %s)",
    (supported) =>
      Effect.gen(function* () {
        const released = yield* Queue.unbounded<string>();
        let subscriptions = 0;
        const branchSession = (refName: string, branchSupported: boolean): RpcSession => ({
          ...session({
            [branchSupported ? WS_METHODS.subscribeVcsBranch : WS_METHODS.subscribeVcsStatus]:
              () => {
                subscriptions += 1;
                return Stream.concat(
                  Stream.make(
                    branchSupported
                      ? { refName, isRepo: true }
                      : { _tag: "snapshot", local: status({ refName }), remote: null },
                  ),
                  Stream.never,
                ).pipe(Stream.ensuring(Queue.offer(released, refName)));
              },
          } as unknown as WsRpcProtocolClient),
          initialConfig: Effect.succeed({
            environment: { capabilities: branchSupported ? { vcsBranchStatus: true } : {} },
          } as ServerConfig),
        });
        const h = yield* makeVcsHarness({ initialSession: branchSession("main", supported) });
        const target = { environmentId: TARGET.environmentId, input: { cwd: "/repo" } };
        const first = yield* Stream.toPull(
          AtomRegistry.toStreamResult(h.registry, h.atoms.branch(target)),
        );
        expect(yield* first).toEqual([{ refName: "main", isRepo: true }]);
        const second = yield* Stream.toPull(
          AtomRegistry.toStreamResult(h.registry, h.atoms.branch(target)),
        );
        expect(yield* second).toEqual([{ refName: "main", isRepo: true }]);
        expect(subscriptions).toBe(1);

        yield* SubscriptionRef.set(
          h.activeSession,
          Option.some(branchSession("external", !supported)),
        );
        expect(yield* Queue.take(released)).toBe("main");
        expect(yield* first).toEqual([{ refName: "external", isRepo: true }]);
        expect(yield* second).toEqual([{ refName: "external", isRepo: true }]);
        h.registry.dispose();
        expect(yield* Queue.take(released)).toBe("external");
      }),
  );
});

describe("status subscriptions", () => {
  it.effect("reload ref lists when the server's ref revision moves", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<unknown>();
      const h = yield* makeVcsHarness({
        initialSession: session({
          [WS_METHODS.subscribeVcsStatus]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient),
      });
      const statuses = yield* Stream.toPull(
        AtomRegistry.toStreamResult(
          h.registry,
          h.atoms.status({ environmentId: TARGET.environmentId, input: { cwd: "/repo" } }),
        ),
      );
      const { refsRevision: _, ...local } = status();
      const remote = (refsRevision: number | undefined, behindCount = 0) => ({
        _tag: "remoteUpdated",
        remote: {
          hasUpstream: true,
          aheadCount: 0,
          behindCount,
          pr: null,
          ...(refsRevision === undefined ? {} : { refsRevision }),
        },
      });
      const revisionAfter = Effect.fn(function* (event: unknown) {
        yield* Queue.offer(events, event);
        yield* statuses;
        return h.registry.get(vcsRefsCacheStateAtom(TARGET)).revision;
      });

      expect(
        yield* revisionAfter({ _tag: "snapshot", local, remote: remote(undefined).remote }),
      ).toBe(0);
      expect(yield* revisionAfter(remote(1, 1))).toBe(1);
      expect(yield* revisionAfter(remote(1, 2))).toBe(1);
      expect(yield* revisionAfter(remote(2, 2))).toBe(2);
    }),
  );

  it.effect("defaults omitWorkingTreeFiles to true and allows opting out", () =>
    Effect.gen(function* () {
      const inputs: VcsStatusSubscriptionInput[] = [];
      const h = yield* makeVcsHarness({
        initialSession: session({
          [WS_METHODS.subscribeVcsStatus]: (input: VcsStatusSubscriptionInput) => {
            inputs.push(input);
            const local = status({
              workingTree: input.omitWorkingTreeFiles
                ? { files: [], filesOmitted: true, fileCount: 1, insertions: 1, deletions: 0 }
                : {
                    files: [{ path: "a.ts", insertions: 1, deletions: 0 }],
                    insertions: 1,
                    deletions: 0,
                  },
            });
            return Stream.concat(
              Stream.make({ _tag: "snapshot" as const, local, remote: null }),
              Stream.never,
            );
          },
        } as unknown as WsRpcProtocolClient),
      });

      const summaryAtom = h.atoms.status({
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      const fullAtom = h.atoms.status({
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitWorkingTreeFiles: false },
      });
      const unmountSummary = h.registry.mount(summaryAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmountSummary));
      expect(
        (yield* h.waitForStatus(summaryAtom, (value) => value.workingTree.filesOmitted === true))
          .workingTree.filesOmitted,
      ).toBe(true);

      const unmountFull = h.registry.mount(fullAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmountFull));
      expect(
        (yield* h.waitForStatus(fullAtom, (value) => value.workingTree.filesOmitted !== true))
          .workingTree.files,
      ).toEqual([{ path: "a.ts", insertions: 1, deletions: 0 }]);

      expect(inputs).toEqual([
        { cwd: "/repo", omitWorkingTreeFiles: true },
        { cwd: "/repo", omitWorkingTreeFiles: false },
      ]);
    }),
  );
});

describe("cached VCS refs", () => {
  it.effect("bypasses the server ref snapshot when a mounted list is invalidated", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<VcsListRefsInput>();
      const h = yield* makeVcsHarness({
        initialSession: session({
          [WS_METHODS.vcsListRefs]: (input: VcsListRefsInput) =>
            Effect.sync(() => {
              Queue.offerUnsafe(requests, input);
              return LIVE_REFS;
            }),
        } as unknown as WsRpcProtocolClient),
      });
      const mountRefs = (input: VcsListRefsInput) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            h.registry.mount(h.atoms.listRefs({ environmentId: TARGET.environmentId, input })),
          ),
          (unmount) => Effect.sync(unmount),
        );

      yield* mountRefs({ cwd: "/repo", limit: 100 });
      expect(yield* Queue.take(requests)).toEqual({ cwd: "/repo", limit: 100 });

      invalidateVcsRefs(h.registry, TARGET);
      expect(yield* Queue.take(requests)).toEqual({ cwd: "/repo", limit: 100, refresh: true });

      yield* mountRefs({ cwd: "/other-repo", limit: 100 });
      expect(yield* Queue.take(requests)).toEqual({
        cwd: "/other-repo",
        limit: 100,
        refresh: true,
      });

      yield* mountRefs({ cwd: "/other-repo", query: "release", limit: 100 });
      expect(yield* Queue.take(requests)).toEqual({
        cwd: "/other-repo",
        query: "release",
        limit: 100,
      });
    }),
  );

  it.effect("invalidates persisted refs when ref-affecting commands settle", () =>
    Effect.gen(function* () {
      const refsDigest = yield* Ref.make("refs-a");
      const clears = yield* Ref.make(0);
      const expectedError = new EnvironmentRpcUnavailableError({
        environmentId: TARGET.environmentId,
        message: "pull failed after fetching refs",
      });
      let pickerRefreshFails = false;
      const h = yield* makeVcsHarness({
        initialSession: session({
          [WS_METHODS.vcsPull]: () => Effect.fail(expectedError),
          [WS_METHODS.vcsRefreshStatus]: (input: { localOnly?: boolean }) =>
            input.localOnly && pickerRefreshFails
              ? Effect.fail(expectedError)
              : Ref.get(refsDigest).pipe(Effect.map((digest) => ({ refsDigest: digest }))),
          [WS_METHODS.gitPreparePullRequestThread]: () =>
            Effect.succeed({ branch: "feature/pr", worktreePath: null }),
        } as unknown as WsRpcProtocolClient),
        onClearVcsRefs: () => Ref.update(clears, (count) => count + 1),
      });
      const checkClearsAndRevision = Effect.fnUntraced(function* (expected: number) {
        expect(yield* Ref.get(clears)).toBe(expected);
        expect(h.registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(expected);
      });
      const refreshStatus = h.atoms.refreshStatus.run(h.registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });

      expect(
        Exit.isFailure(
          yield* Effect.exit(
            h.atoms.pull.run(h.registry, {
              environmentId: TARGET.environmentId,
              input: { cwd: "/repo" },
            }),
          ),
        ),
      ).toBe(true);
      yield* checkClearsAndRevision(1);

      expect(Exit.isSuccess(yield* Effect.exit(refreshStatus))).toBe(true);
      yield* checkClearsAndRevision(2);
      yield* refreshStatus;
      yield* checkClearsAndRevision(2);

      yield* Ref.set(refsDigest, "refs-b");
      yield* refreshStatus;
      yield* checkClearsAndRevision(3);

      yield* h.atoms.refreshLocalStatusForPicker.run(h.registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      yield* checkClearsAndRevision(3);

      pickerRefreshFails = true;
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            h.atoms.refreshLocalStatusForPicker.run(h.registry, {
              environmentId: TARGET.environmentId,
              input: { cwd: "/repo" },
            }),
          ),
        ),
      ).toBe(true);
      pickerRefreshFails = false;
      yield* checkClearsAndRevision(3);

      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            createGitEnvironmentAtoms(h.runtime).preparePullRequestThread.run(h.registry, {
              environmentId: TARGET.environmentId,
              input: { cwd: "/repo", reference: "42", mode: "local" },
            }),
          ),
        ),
      ).toBe(true);
      yield* checkClearsAndRevision(4);

      yield* refreshStatus;
      yield* checkClearsAndRevision(5);
      yield* refreshStatus;
      yield* checkClearsAndRevision(5);

      yield* Effect.exit(
        h.atoms.pull.run(h.registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo-worktree" },
        }),
      );
      yield* refreshStatus;
      yield* checkClearsAndRevision(7);
    }),
  );

  it.effect("cancels an in-flight refresh and restarts when the RPC session changes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const interruptions = yield* Ref.make(0);
      const client = {
        [WS_METHODS.vcsListRefs]: () =>
          Ref.updateAndGet(calls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() =>
                      Ref.update(interruptions, (value) => value + 1).pipe(
                        Effect.andThen(Deferred.succeed(interrupted, undefined)),
                      ),
                    ),
                  )
                : Effect.succeed(LIVE_REFS),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const liveSession = yield* SubscriptionRef.make(Option.some(session(client)));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: liveSession,
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });

      const fiber = yield* Stream.unwrap(
        makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, makeInMemoryCacheStore()),
        ),
      ).pipe(Stream.runHead, Effect.forkChild);

      yield* Deferred.await(started);
      yield* SubscriptionRef.set(liveSession, Option.none());
      yield* Deferred.await(interrupted);
      expect(yield* Ref.get(interruptions)).toBe(1);

      yield* SubscriptionRef.set(liveSession, Option.some(session(client)));
      expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(LIVE_REFS);
      expect(yield* Ref.get(calls)).toBe(2);
    }),
  );

  it.effect("emits persisted refs before a live refresh", () =>
    Effect.gen(function* () {
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(
          Option.some(
            session({
              [WS_METHODS.vcsListRefs]: () => Effect.succeed(LIVE_REFS),
            } as unknown as WsRpcProtocolClient),
          ),
        ),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });

      const refs = yield* Stream.unwrap(
        makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            makeInMemoryCacheStore({ initialRefs: CACHED_REFS }),
          ),
        ),
      ).pipe(Stream.take(2), Stream.runCollect);

      expect(refs).toEqual([CACHED_REFS, LIVE_REFS]);
    }),
  );

  it.effect("invalidates cached refs when refreshStatus omits the status body", () =>
    Effect.gen(function* () {
      const refsDigest = yield* Ref.make("digest-a");
      const clears = yield* Ref.make(0);
      const receivedInputs: Array<{
        readonly cwd: string;
        readonly localOnly?: boolean;
        readonly omitResult?: boolean;
      }> = [];
      const h = yield* makeVcsHarness({
        initialSession: session({
          [WS_METHODS.vcsRefreshStatus]: (input: {
            readonly cwd: string;
            readonly localOnly?: boolean;
            readonly omitResult?: boolean;
          }) => {
            receivedInputs.push(input);
            return Ref.get(refsDigest).pipe(
              Effect.map((digest) =>
                input.omitResult
                  ? { omitted: true as const, refsDigest: digest }
                  : { ...status(), refsDigest: digest },
              ),
            );
          },
        } as unknown as WsRpcProtocolClient),
        onClearVcsRefs: () => Ref.update(clears, (count) => count + 1),
      });

      yield* h.atoms.refreshStatus.run(h.registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitResult: true },
      });
      expect(yield* Ref.get(clears)).toBe(1);
      expect(h.registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(1);

      yield* h.atoms.refreshStatus.run(h.registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitResult: true },
      });
      expect(yield* Ref.get(clears)).toBe(1);

      yield* Ref.set(refsDigest, "digest-b");
      yield* h.atoms.refreshLocalStatusForPicker.run(h.registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      expect(yield* Ref.get(clears)).toBe(2);
      expect(h.registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(2);
      expect(receivedInputs).toEqual([
        { cwd: "/repo", omitResult: true },
        { cwd: "/repo", omitResult: true },
        { cwd: "/repo", localOnly: true, omitResult: true },
      ]);
    }),
  );
});

describe("shared VCS status streams", () => {
  it.effect(
    "hands off between local-only, full, and full-files status streams with at most one live subscription",
    () =>
      Effect.gen(function* () {
        const subscriptions: VcsStatusSubscriptionInput[] = [];
        let liveStreams = 0;
        let maxLiveStreams = 0;
        const fullEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const fullFilesEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const localEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const h = yield* makeVcsHarness({
          initialSession: session({
            [WS_METHODS.subscribeVcsStatus]: (input: VcsStatusSubscriptionInput) =>
              Stream.unwrap(
                Effect.sync(() => {
                  subscriptions.push(input);
                  liveStreams += 1;
                  maxLiveStreams = Math.max(maxLiveStreams, liveStreams);
                  const queue =
                    input.includeRemote === false
                      ? localEvents
                      : input.omitWorkingTreeFiles === false
                        ? fullFilesEvents
                        : fullEvents;
                  return Stream.fromQueue(queue).pipe(
                    Stream.ensuring(
                      Effect.sync(() => {
                        liveStreams -= 1;
                      }),
                    ),
                  );
                }),
              ),
          } as unknown as WsRpcProtocolClient),
          registryOptions: {
            scheduleTask: (task) => {
              let cancelled = false;
              queueMicrotask(() => {
                if (!cancelled) task();
              });
              return () => {
                cancelled = true;
              };
            },
          },
        });
        const fullAtom = h.atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo" },
        });
        const fullFilesAtom = h.atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", omitWorkingTreeFiles: false },
        });
        const localAtom = h.atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", includeRemote: false },
        });
        expect(
          h.atoms.status({
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo", includeRemote: true, omitWorkingTreeFiles: true },
          }),
        ).toBe(fullAtom);

        const localSnapshot = (refName: string, omitFiles = true) => ({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName,
          hasWorkingTreeChanges: !omitFiles,
          workingTree: omitFiles
            ? { files: [], filesOmitted: true, fileCount: 0, insertions: 0, deletions: 0 }
            : {
                files: [{ path: "a.ts", insertions: 2, deletions: 1 }],
                insertions: 2,
                deletions: 1,
              },
          revision: 0,
        });
        const expectedSubs: VcsStatusSubscriptionInput[] = [];
        const localSub = { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true };
        const fullSub = { cwd: "/repo", omitWorkingTreeFiles: true };
        const fullFilesSub = { cwd: "/repo", omitWorkingTreeFiles: false };

        const unmountLocal = h.registry.mount(localAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountLocal));
        yield* Queue.offer(localEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/row"),
          remote: null,
        });
        expect(
          yield* h.waitForStatus(localAtom, (value) => value.refName === "feature/row"),
        ).toMatchObject({ refName: "feature/row", aheadCount: 0 });
        expectedSubs.push(localSub);
        expect(subscriptions).toEqual(expectedSubs);
        expect(liveStreams).toBe(1);

        const unmountFull = h.registry.mount(fullAtom);
        expect(AsyncResult.isSuccess(h.registry.get(fullAtom))).toBe(true);
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full"),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* h.waitForStatus(fullAtom, (value) => value.refName === "feature/full"),
        ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
        expect(
          yield* h.waitForStatus(localAtom, (value) => value.refName === "feature/full"),
        ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
        expectedSubs.push(fullSub);
        expect(subscriptions).toEqual(expectedSubs);
        expect(maxLiveStreams).toBe(1);

        const unmountFullFiles = h.registry.mount(fullFilesAtom);
        yield* Queue.offer(fullFilesEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/files", false),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* h.waitForStatus(
            fullFilesAtom,
            (value) => value.refName === "feature/files" && value.workingTree.filesOmitted !== true,
          ),
        ).toMatchObject({
          refName: "feature/files",
          workingTree: { files: [{ path: "a.ts", insertions: 2, deletions: 1 }] },
        });
        expectedSubs.push(fullFilesSub);
        expect(subscriptions).toEqual(expectedSubs);
        expect(maxLiveStreams).toBe(1);

        unmountFullFiles();
        yield* flushMicrotasks;
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full-after-commit"),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* h.waitForStatus(
            fullAtom,
            (value) => value.refName === "feature/full-after-commit",
          ),
        ).toMatchObject({ refName: "feature/full-after-commit", aheadCount: 3 });
        expectedSubs.push(fullSub);
        expect(subscriptions).toEqual(expectedSubs);
        expect(maxLiveStreams).toBe(1);

        unmountFull();
        yield* flushMicrotasks;
        expect(AsyncResult.isSuccess(h.registry.get(localAtom))).toBe(true);
        yield* Queue.offer(localEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/local-only"),
          remote: null,
        });
        expect(
          yield* h.waitForStatus(localAtom, (value) => value.refName === "feature/local-only"),
        ).toMatchObject({ refName: "feature/local-only", aheadCount: 0 });
        expectedSubs.push(localSub);
        expect(subscriptions).toEqual(expectedSubs);
        expect(maxLiveStreams).toBe(1);

        const unmountFullAgain = h.registry.mount(fullAtom);
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full-again"),
          remote: { hasUpstream: true, aheadCount: 1, behindCount: 0, pr: null },
        });
        expect(
          yield* h.waitForStatus(fullAtom, (value) => value.refName === "feature/full-again"),
        ).toMatchObject({ refName: "feature/full-again", aheadCount: 1 });
        expectedSubs.push(fullSub);
        expect(subscriptions).toEqual(expectedSubs);

        unmountFullAgain();
        unmountLocal();
        yield* flushMicrotasks;
        expect(subscriptions).toEqual(expectedSubs);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);
      }),
  );
});

describe("resolveQuickAction", () => {
  it("commits local changes without pushing when the branch is behind upstream", () => {
    const behind = status({ hasWorkingTreeChanges: true, behindCount: 2 });
    const commit = { label: "Commit", disabled: false, kind: "run_action", action: "commit" };
    expect(resolveQuickAction(behind, false)).toEqual(commit);
    expect(
      resolveQuickAction(
        {
          ...behind,
          pr: {
            number: 13,
            title: "Open PR",
            url: "https://example.com/pr/13",
            baseRef: "main",
            headRef: "feature/test",
            state: "open",
          },
        },
        false,
      ),
    ).toEqual(commit);
  });
});

import { SourceControlProviderKind } from "@cheche/contracts";
import { assert, it, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  BackgroundScope,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@cheche/contracts";
import { GitCommandError, GitManagerError } from "@cheche/contracts";
import { applyGitStatusStreamEvent } from "@cheche/shared/git";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";

import * as VcsAutomaticFetchInterval from "./VcsAutomaticFetchInterval.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const remoteStatusWithPr: VcsStatusRemoteResult = {
  ...baseRemoteStatus,
  pr: {
    number: 2978,
    title: "[codex] Rewrite client connection architecture",
    url: "https://github.com/Oliver649453661/checode/pull/2978",
    baseRef: "main",
    headRef: "upstream-topic",
    state: "open",
  },
};

interface TestState {
  currentLocalStatus: VcsStatusLocalResult;
  currentRemoteStatus: VcsStatusRemoteResult | null;
  localStatusCalls: number;
  remoteStatusCalls: number;
  localInvalidationCalls: number;
  remoteInvalidationCalls: number;
  remoteStatusRefreshUpstreamValues?: Array<boolean | undefined>;
  localStatusBranchChanges?: Array<boolean>;
  refSnapshot?: string | null;
  worktreeStamp?: string | null;
  recheckPollStamp?: Effect.Effect<string | null>;
  digestReads?: Array<string | undefined>;
  remoteStatusError?: GitManagerError;
  remoteStatusEffect?: Effect.Effect<VcsStatusRemoteResult | null, GitManagerError>;
  backgroundWorkEnabled?: boolean;
  automaticFetchInterval?: Effect.Effect<Duration.Duration>;
  autoPullPolicy?: { readonly isEnabled: (cwd: string) => Effect.Effect<boolean> };
  beforeRemoteStatus?: Effect.Effect<void, GitManagerError>;
  beforeLocalStatus?: Effect.Effect<void>;
  branchRead?: () => Effect.Effect<string | null, GitCommandError>;
  fileSystem?: FileSystem.FileSystem;
  pullCurrentBranch?: GitWorkflowService.GitWorkflowService["Service"]["pullCurrentBranch"];
  headPath?: string;
  headPathCalls?: number;
  beforeHeadPath?: Effect.Effect<void>;
  failLocalStatus?: boolean;
  onLocalStatusFailure?: Effect.Effect<void>;
}

const makeState = (overrides: Partial<TestState> = {}): TestState => ({
  currentLocalStatus: baseLocalStatus,
  currentRemoteStatus: baseRemoteStatus,
  localStatusCalls: 0,
  remoteStatusCalls: 0,
  localInvalidationCalls: 0,
  remoteInvalidationCalls: 0,
  ...overrides,
});

const noopFs = () => FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) });

function layerBackgroundPolicy(shouldRunScopeWork: (scope: BackgroundScope) => boolean) {
  return Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: false,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: (scope) => Effect.sync(() => shouldRunScopeWork(scope)),
    shouldRunOpportunisticWork: Effect.succeed(true),
  });
}

function layerTestFor(state: TestState) {
  const deps = Layer.mergeAll(
    layerBackgroundPolicy(() => state.backgroundWorkEnabled !== false),
    Layer.succeed(
      VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
      state.automaticFetchInterval ?? Effect.succeed(Duration.seconds(30)),
    ),
    state.autoPullPolicy
      ? Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, state.autoPullPolicy)
      : Layer.empty,
    Layer.mock(GitWorkflowService.GitWorkflowService)({
      localStatus: (_input, options) =>
        Effect.suspend(() => {
          state.localStatusCalls += 1;
          const includeBranchChanges = options?.includeBranchChanges !== false;
          state.localStatusBranchChanges?.push(includeBranchChanges);
          const { branchChanges: _branchChanges, ...withoutBranchChanges } =
            state.currentLocalStatus;
          if (state.failLocalStatus) {
            return (state.onLocalStatusFailure ?? Effect.void).pipe(
              Effect.andThen(
                Effect.fail(
                  new GitManagerError({
                    operation: "VcsStatusBroadcaster.test",
                    cwd: "/repo",
                    detail: "index.lock is held",
                  }),
                ),
              ),
            );
          }
          return (state.beforeLocalStatus ?? Effect.void).pipe(
            Effect.as(includeBranchChanges ? state.currentLocalStatus : withoutBranchChanges),
          );
        }),
      repositoryRoot: () => Effect.sync(() => (state.currentLocalStatus.isRepo ? "/repo" : null)),
      currentBranch: () =>
        state.branchRead ? state.branchRead() : Effect.sync(() => state.currentLocalStatus.refName),
      readStatusRefreshRefs: () =>
        Effect.sync(() => (state.refSnapshot === undefined ? "refs" : state.refSnapshot)),
      readStatusPoll: (_cwd, branch) =>
        Effect.sync(() =>
          state.refSnapshot === null
            ? null
            : {
                inputStamp: state.refSnapshot ?? "refs",
                inputStampAfterLookup:
                  state.recheckPollStamp ?? Effect.succeed(state.refSnapshot ?? "refs"),
                refsGeneration: 1,
                details: {
                  isRepo: state.currentLocalStatus.isRepo,
                  branch,
                  hasPrimaryRemote: state.currentLocalStatus.hasPrimaryRemote,
                  defaultBranch: null,
                  isDefaultBranch: state.currentLocalStatus.isDefaultRef,
                  upstreamRef: null,
                  hasUpstream: false,
                  aheadCount: 0,
                  behindCount: 0,
                  aheadOfDefaultCount: 0,
                },
              },
        ),
      readRefSnapshot: (_cwd, refs) =>
        Effect.sync(() => {
          state.digestReads?.push(refs);
          const localRefs = refs ?? (state.refSnapshot === undefined ? "refs" : state.refSnapshot);
          return localRefs === null || state.worktreeStamp === null
            ? null
            : `${localRefs}\0${state.worktreeStamp ?? ""}`;
        }),
      upstreamDivergence: () =>
        Effect.sync(() => {
          const refName = state.currentLocalStatus.refName;
          if (!state.currentRemoteStatus?.hasUpstream || refName === null) return null;
          const { aheadCount, behindCount } = state.currentRemoteStatus;
          return {
            refName,
            aheadCount,
            behindCount,
            details: {
              isRepo: true,
              hasPrimaryRemote: true,
              defaultBranch: "main",
              isDefaultBranch: false,
              branch: refName,
              upstreamRef: `origin/${refName}`,
              hasUpstream: true,
              aheadCount,
              behindCount,
              aheadOfDefaultCount: aheadCount,
            },
          };
        }),
      remoteStatus: (_input, options) =>
        state.remoteStatusEffect
          ? Effect.suspend(() => {
              state.remoteStatusCalls += 1;
              return state.remoteStatusEffect!;
            })
          : Effect.suspend(() =>
              (state.beforeRemoteStatus ?? Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    state.remoteStatusCalls += 1;
                    state.remoteStatusRefreshUpstreamValues?.push(options?.refreshUpstream);
                    return state.currentRemoteStatus;
                  }),
                ),
                Effect.tap(() =>
                  state.remoteStatusError ? Effect.fail(state.remoteStatusError) : Effect.void,
                ),
              ),
            ),
      invalidateLocalStatus: () =>
        Effect.sync(() => {
          state.localInvalidationCalls += 1;
        }),
      invalidateRemoteStatus: () =>
        Effect.sync(() => {
          state.remoteInvalidationCalls += 1;
        }),
      invalidateStatus: () =>
        Effect.sync(() => {
          state.localInvalidationCalls += 1;
          state.remoteInvalidationCalls += 1;
        }),
      ...(state.pullCurrentBranch ? { pullCurrentBranch: state.pullCurrentBranch } : {}),
      headPath: () =>
        (state.beforeHeadPath ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              state.headPathCalls = (state.headPathCalls ?? 0) + 1;
              return state.headPath ?? null;
            }),
          ),
        ),
    }),
  );

  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(
      state.fileSystem
        ? Layer.merge(Layer.succeed(FileSystem.FileSystem, state.fileSystem), Path.layer)
        : NodeServices.layer,
    ),
    Layer.provide(deps),
  );
}

describe("VcsStatusBroadcaster", () => {
  it.effect("does not replay an older status over the initial snapshot while connecting", () => {
    const state = makeState({ currentRemoteStatus: null, fileSystem: noopFs() });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const startingWatch = yield* Deferred.make<void>();
      const resumeWatch = yield* Deferred.make<void>();
      state.beforeHeadPath = Deferred.succeed(startingWatch, undefined).pipe(
        Effect.andThen(Deferred.await(resumeWatch)),
      );
      const messages = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => Queue.offer(messages, event)),
        Effect.forkScoped,
      );
      yield* Deferred.await(startingWatch);
      yield* broadcaster.refreshLocalStatus("/repo");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/new-branch" };
      yield* Deferred.succeed(resumeWatch, undefined);

      const snapshot = yield* Queue.take(messages);
      assert.equal(snapshot._tag, "snapshot");
      let displayed = applyGitStatusStreamEvent(null, snapshot);
      assert.equal(displayed?.refName, "feature/new-branch");
      state.currentLocalStatus = { ...state.currentLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      let update = yield* Queue.take(messages);
      while (true) {
        displayed = applyGitStatusStreamEvent(displayed, update);
        assert.equal(displayed?.refName, "feature/new-branch");
        if (update._tag === "localUpdated" && update.local.hasWorkingTreeChanges) break;
        update = yield* Queue.take(messages);
      }
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a subscriber that stops reading does not keep every change it missed", () => {
    const state = makeState({ currentRemoteStatus: null, fileSystem: noopFs() });
    const statusWithInsertions = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      hasWorkingTreeChanges: true,
      workingTree: { files: [], insertions, deletions: 0 },
    });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotSeen = yield* Deferred.make<void>();
      const resumeReading = yield* Deferred.make<void>();
      const updates = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshotSeen, undefined).pipe(
                Effect.andThen(Deferred.await(resumeReading)),
              )
            : Queue.offer(updates, event),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(snapshotSeen);

      const missed = 200;
      for (let insertions = 1; insertions <= missed; insertions++) {
        state.currentLocalStatus = statusWithInsertions(insertions);
        yield* broadcaster.refreshLocalStatus("/repo");
      }
      const latest = missed + 1;
      state.currentLocalStatus = statusWithInsertions(latest);
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* Deferred.succeed(resumeReading, undefined);

      let delivered = 0;
      while (true) {
        const update = yield* Queue.take(updates);
        delivered += 1;
        if (update._tag === "localUpdated" && update.local.workingTree.insertions === latest) {
          break;
        }
      }
      assert.isAtMost(delivered, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("keeps a watched cwd's snapshot until its last subscriber leaves", () => {
    const state = makeState({
      currentRemoteStatus: remoteStatusWithPr,
      backgroundWorkEnabled: false,
      automaticFetchInterval: Effect.succeed(Duration.zero),
    });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscription = yield* Scope.make();
      const remoteLoaded = yield* Deferred.make<void>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/active-repo" }), (event) =>
        event._tag === "remoteUpdated" ? Deferred.succeed(remoteLoaded, undefined) : Effect.void,
      ).pipe(Effect.forkIn(subscription));
      yield* Deferred.await(remoteLoaded);
      // Exceed VCS_STATUS_CACHE_CAPACITY (256) to verify the watched entry stays pinned.
      for (let index = 0; index < 300; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }

      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;
      const snapshot = yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/active-repo" }));
      assert.deepStrictEqual(Option.getOrThrow(snapshot), {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: { ...remoteStatusWithPr, refsRevision: 1 },
      });
      assert.equal(state.localStatusCalls, localCalls);
      assert.equal(state.remoteStatusCalls, remoteCalls);

      const turnEndRemote = { ...remoteStatusWithPr, aheadCount: 1 };
      state.currentRemoteStatus = turnEndRemote;
      assert.deepStrictEqual(yield* broadcaster.refreshPullRequestStatus("/active-repo"), {
        ...turnEndRemote,
        refsRevision: 1,
      });

      yield* Scope.close(subscription, Exit.void);
      for (let index = 300; index < 600; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }
      const releasedCalls = state.localStatusCalls;
      yield* broadcaster.getStatus({ cwd: "/active-repo" });
      assert.equal(state.localStatusCalls, releasedCalls + 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("refreshes queued behind a running one share the next git status read", () => {
    const state = makeState({ fileSystem: noopFs() });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const running = yield* broadcaster
        .refreshLocalStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const queued = yield* Effect.all(
        [broadcaster.refreshLocalStatus("/repo"), broadcaster.refreshLocalStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);

      assert.isFalse((yield* Fiber.join(running)).hasWorkingTreeChanges);
      const [second, third] = yield* Fiber.join(queued);
      assert.isTrue(second.hasWorkingTreeChanges);
      assert.isTrue(third.hasWorkingTreeChanges);
      assert.strictEqual(state.localStatusCalls, 2);

      yield* broadcaster.refreshLocalStatus("/repo");
      assert.strictEqual(state.localStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("isolates branch-only demand from detailed status reads", () => {
    const state = makeState({
      currentRemoteStatus: null,
      fileSystem: FileSystem.makeNoop({
        realPath: (cwd) => Effect.succeed(cwd === "/alias" ? "/repo" : cwd),
      }),
    });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
      assert.deepEqual(yield* branches, [{ refName: baseLocalStatus.refName, isRepo: true }]);
      state.currentLocalStatus = { ...baseLocalStatus, refName: null };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* branches, [{ refName: null, isRepo: true }]);
      state.currentLocalStatus = { ...baseLocalStatus, isRepo: false, refName: null };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);
      assert.equal(state.localStatusCalls, 0);

      const detailScope = yield* Scope.make();
      const details = yield* Stream.toPull(
        broadcaster.streamStatus({ cwd: "/alias", includeRemote: false }),
      ).pipe(Scope.provide(detailScope));
      assert.deepEqual(yield* details, [
        { _tag: "snapshot", local: state.currentLocalStatus, remote: null },
      ]);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "changed",
        workingTree: { files: [], insertions: 12, deletions: 3 },
      };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* details, [{ _tag: "localUpdated", local: state.currentLocalStatus }]);
      assert.deepEqual(yield* branches, [{ refName: "changed", isRepo: true }]);

      yield* Scope.close(detailScope, Exit.void);
      const callsAfterRelease = state.localStatusCalls;
      state.currentLocalStatus = { ...state.currentLocalStatus, refName: "after-release" };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.equal(state.localStatusCalls, callsAfterRelease);
      assert.equal(state.remoteStatusCalls, 0);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes the new branch before pending detailed status completes", () => {
    const state = makeState({ currentRemoteStatus: null, fileSystem: noopFs() });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
      yield* branches;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const details = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const update = yield* branches.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* Fiber.join(update), [{ refName: "feature/next", isRepo: true }]);
      state.beforeLocalStatus = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(details);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes terminal branch switches and invalidates stale PR state", () => {
    const state = makeState({ currentRemoteStatus: remoteStatusWithPr });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const branchEvents = yield* broadcaster.streamBranchChanges.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const subscribed = yield* Deferred.make<void>();
      const events = yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.tap((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = baseRemoteStatus;
      const invalidations = state.localInvalidationCalls;
      const refreshed = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(refreshed.refName, "main");
      assert.isNull(refreshed.pr);
      assert.equal(state.localInvalidationCalls, invalidations + 1);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 1);
      assert.deepStrictEqual((yield* Fiber.join(events)).slice(1), [
        { _tag: "remoteUpdated", remote: null },
        { _tag: "localUpdated", local: state.currentLocalStatus },
      ]);
      assert.isNull((yield* broadcaster.getStatus({ cwd: "/repo" })).pr);
      assert.equal(state.remoteStatusCalls, 2);
      assert.deepStrictEqual(yield* Fiber.join(branchEvents), [{ cwd: "/repo", refName: "main" }]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "preserves cached remote status when a local-only refresh stays on the same branch",
    () => {
      const state = makeState({
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2, behindCount: 3 },
      });

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const initial = yield* broadcaster.getStatus({ cwd: "/repo" });
        const { refsDigest, ...refreshed } = yield* broadcaster.refreshStatus("/repo", {
          localOnly: true,
        });
        assert.isString(refsDigest);
        assert.deepStrictEqual(refreshed, initial);
        assert.deepStrictEqual(yield* broadcaster.getStatus({ cwd: "/repo" }), refreshed);
        assert.equal(state.localInvalidationCalls, 1);
        assert.equal(state.remoteInvalidationCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect.skipIf(!symlinksSupported)(
    "automatically pulls an enabled clean default branch when status detects it is behind",
    () => {
      let pullCalls = 0;
      let configuredWorkspaceRoot = "";
      const state = makeState({
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: { ...baseRemoteStatus, behindCount: 2 },
        refSnapshot: null,
        autoPullPolicy: {
          isEnabled: (cwd) => Effect.succeed(cwd === configuredWorkspaceRoot),
        },
        pullCurrentBranch: () =>
          Effect.sync(() => {
            pullCalls += 1;
            state.currentRemoteStatus = { ...baseRemoteStatus, behindCount: 0 };
            return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
          }),
      });

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "che-vcs-auto-pull-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "che-vcs-auto-pull-link-",
        });
        configuredWorkspaceRoot = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, configuredWorkspaceRoot);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const status = yield* broadcaster.refreshStatus(configuredWorkspaceRoot);

        assert.equal(pullCalls, 1);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("publishes a checkout's branch before returning, ahead of the remote read", () => {
    const state = makeState();

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const localPublished = yield* Deferred.make<VcsStatusLocalResult>();
      const remotePublished = yield* Deferred.make<VcsStatusRemoteResult | null>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(localPublished, event.local);
          return event.remote === null
            ? Effect.void
            : Deferred.succeed(remotePublished, event.remote);
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      const releaseRemote = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.await(releaseRemote);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* broadcaster.refreshAfterCheckout("/repo");

      assert.equal((yield* Deferred.await(localPublished)).refName, "main");
      assert.isFalse(yield* Deferred.isDone(remotePublished));

      yield* Deferred.succeed(releaseRemote, undefined);
      assert.deepStrictEqual(yield* Deferred.await(remotePublished), remoteStatusWithPr);
      assert.equal((yield* broadcaster.getStatus({ cwd: "/repo" })).pr?.number, 2978);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("a remote poll that moves no ref does not re-read local status", () => {
    const state = makeState();

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const remoteUpdates = yield* Queue.unbounded<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Queue.offer(remoteUpdates, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;

      state.currentRemoteStatus = baseRemoteStatus;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.remoteStatusCalls, remoteCalls + 1);
      assert.equal(state.localStatusCalls, localCalls);

      state.refSnapshot = "fetched";
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.localStatusCalls, localCalls + 1);

      const lookupStarted = yield* Deferred.make<void>();
      const finishLookup = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(lookupStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishLookup)),
      );
      state.recheckPollStamp = Effect.sync(() => state.refSnapshot ?? null);
      state.currentRemoteStatus = baseRemoteStatus;
      const tick = yield* TestClock.adjust("30 seconds").pipe(Effect.forkScoped);
      yield* Deferred.await(lookupStarted);
      state.refSnapshot = "base-moved-during-lookup";
      state.currentLocalStatus = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 1, deletions: 0 },
      };
      yield* Deferred.succeed(finishLookup, undefined);
      yield* Fiber.join(tick);
      yield* Queue.take(remoteUpdates);
      assert.equal(state.localStatusCalls, localCalls + 2);
      assert.deepStrictEqual(
        (yield* broadcaster.getStatus({ cwd: "/repo" })).branchChanges,
        state.currentLocalStatus.branchChanges,
      );
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("backs off idle remote polls and resumes the interval after a change", () => {
    const state = makeState();

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const pollsOverTicks = Effect.fn(function* (ticks: number) {
        const polled: Array<boolean> = [];
        for (let index = 0; index < ticks; index++) {
          const before = state.remoteStatusCalls;
          yield* TestClock.adjust("30 seconds");
          polled.push(state.remoteStatusCalls > before);
        }
        return polled;
      });

      // Unchanged polls double the wait: 1, 2, 4, then 8 intervals.
      const idle = [true, true, false, true, false, false, false, true];
      assert.deepStrictEqual(yield* pollsOverTicks(16), [...idle, ...Array(7).fill(false), true]);

      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(yield* pollsOverTicks(3), [true, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("reads Changes totals only while a subscriber shows them", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state = makeState({
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      localStatusBranchChanges: [],
    });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const paletteEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => Queue.offer(paletteEvents, event)),
        Effect.forkScoped,
      );
      const paletteSnapshot = yield* Queue.take(paletteEvents);
      assert.strictEqual(paletteSnapshot._tag, "snapshot");
      if (paletteSnapshot._tag === "snapshot") {
        assert.isUndefined(paletteSnapshot.local.branchChanges);
      }
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [false, false]);

      const headerScope = yield* Scope.make();
      const headerEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => Queue.offer(headerEvents, event)),
        Effect.forkIn(headerScope),
      );
      const headerSnapshot = yield* Queue.take(headerEvents);
      assert.strictEqual(headerSnapshot._tag, "snapshot");
      if (headerSnapshot._tag === "snapshot") {
        assert.deepStrictEqual(headerSnapshot.local.branchChanges, branchChanges);
      }
      while ((yield* Queue.take(headerEvents))._tag !== "remoteUpdated") {}
      const turnEnd = yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(turnEnd.branchChanges, branchChanges);

      yield* Scope.close(headerScope, Exit.void);
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [
        false,
        false,
        true,
        true,
        true,
        false,
      ]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("an explicit refresh re-reads local totals only after refs moved", () => {
    const totals = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      branchChanges: { baseRef: "origin/main", insertions, deletions: 0 },
    });
    const state = makeState({
      currentLocalStatus: totals(745),
      currentRemoteStatus: remoteStatusWithPr,
      digestReads: [],
    });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscribed = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.localStatusCalls = 0;
      const unmoved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.currentRemoteStatus = baseRemoteStatus;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentLocalStatus = totals(0);
        state.refSnapshot = "moved";
      });
      const moved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.deepStrictEqual(moved.branchChanges, totals(0).branchChanges);
      assert.isString(moved.refsDigest);
      assert.notEqual(moved.refsDigest, unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.refSnapshot = null;
      delete state.beforeRemoteStatus;
      const unreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.isUndefined(unreadable.refsDigest);
      assert.deepStrictEqual(state.digestReads, ["refs", "moved"]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("publishes local changes before a remote error and propagates that error", () => {
    const remoteError = new GitManagerError({
      operation: "VcsStatusBroadcaster.remoteStatus",
      cwd: "/repo",
      detail: "The controlled remote lookup failed.",
    });
    const state = makeState({ currentRemoteStatus: remoteStatusWithPr });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const published = yield* Deferred.make<VcsStatusLocalResult>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(published, event.local);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.await(started);
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      state.remoteStatusError = remoteError;
      const refresh = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(
          Effect.result,
          Effect.ensuring(Deferred.succeed(completed, undefined)),
          Effect.forkScoped,
        );
      yield* Deferred.await(started);
      yield* Deferred.await(published);
      assert.isFalse(yield* Deferred.isDone(completed));
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(refresh);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure, remoteError);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.isTrue(cached.hasWorkingTreeChanges);
      assert.deepStrictEqual(cached.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("recovers a discarded branch lookup on the next turn-end refresh", () => {
    const state = makeState({
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
      remoteStatusRefreshUpstreamValues: [],
    });

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      assert.isNull(yield* broadcaster.refreshPullRequestStatus("/unloaded"));
      assert.equal(state.remoteStatusCalls, 0);

      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const lookup = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
      yield* Deferred.succeed(release, undefined);
      const discarded = yield* Fiber.join(lookup);
      assert.equal(discarded.refName, state.currentLocalStatus.refName);
      assert.isNull(discarded.pr);
      assert.equal(discarded.aheadCount, 0);
      assert.equal(discarded.behindCount, 0);

      state.beforeRemoteStatus = Effect.void;
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
        pr: { ...remoteStatusWithPr.pr!, number: 2979, headRef: "feature/next-status" },
      };
      state.backgroundWorkEnabled = false;
      const recovered = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(recovered, state.currentRemoteStatus);
      assert.equal(state.remoteStatusRefreshUpstreamValues?.at(-1), false);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(cached.pr, state.currentRemoteStatus.pr);
      assert.equal(cached.aheadCount, 2);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a terminal checkout publishes the new branch without waiting for a poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state = makeState({
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: remoteStatusWithPr,
        remoteStatusRefreshUpstreamValues: [],
        headPath,
      });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const clientStates: Array<VcsStatusResult> = [];
        const polled = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          Effect.gen(function* () {
            const next = applyGitStatusStreamEvent(clientStates.at(-1) ?? null, event);
            clientStates.push(next);
            if (next.refsRevision !== undefined) yield* Deferred.succeed(polled, undefined);
            if (event._tag === "remoteUpdated" && event.remote && next.refName === "repro") {
              yield* Deferred.succeed(checkedOut, undefined);
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(polled);

        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        state.currentRemoteStatus = { ...baseRemoteStatus, hasUpstream: false };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);
        yield* Deferred.await(checkedOut);

        assert.deepStrictEqual(
          clientStates.filter((status) => status.refName === "repro").map((status) => status.pr),
          [null, null],
        );
        assert.strictEqual(clientStates.at(-1)?.refsRevision, 1);
        assert.deepStrictEqual(
          [...new Set(state.remoteStatusRefreshUpstreamValues?.slice(1))],
          [false],
        );
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a terminal commit or soft reset refreshes local-only Changes totals", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      yield* fs.makeDirectory(path.join(gitDir, "refs", "heads"), { recursive: true });
      const dirty: VcsStatusLocalResult = {
        ...baseLocalStatus,
        refName: "main",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "lib.txt", insertions: 40, deletions: 0 }],
          insertions: 40,
          deletions: 0,
        },
      };
      const state = makeState({ currentLocalStatus: dirty, currentRemoteStatus: null, headPath });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const clean = yield* Deferred.make<void>();
        const restored = yield* Deferred.make<void>();
        const subscribed = yield* Deferred.make<void>();
        let latest: VcsStatusResult | null = null;
        let cleared = false;
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            Effect.gen(function* () {
              latest = applyGitStatusStreamEvent(latest, event);
              yield* Deferred.succeed(subscribed, undefined);
              if (latest.workingTree.files.length === 0) {
                cleared = true;
                yield* Deferred.succeed(clean, undefined);
              } else if (
                cleared &&
                latest.workingTree.insertions === 40 &&
                latest.workingTree.files.length === 1
              ) {
                yield* Deferred.succeed(restored, undefined);
              }
            }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
        const indexLock = path.join(gitDir, "index.lock");
        yield* fs.writeFileString(indexLock, "index");
        yield* fs.rename(indexLock, path.join(gitDir, "index"));
        const refLock = path.join(gitDir, "refs", "heads", "main.lock");
        yield* fs.writeFileString(refLock, "88a38bfa\n");
        yield* fs.rename(refLock, path.join(gitDir, "refs", "heads", "main"));

        const result = yield* Deferred.await(clean).pipe(Effect.timeoutOption("3 seconds"));
        assert.isTrue(Option.isSome(result), "the row kept the committed change counts");

        state.currentLocalStatus = dirty;
        const origHeadLock = path.join(gitDir, "ORIG_HEAD.lock");
        yield* fs.writeFileString(origHeadLock, "88a38bfa\n");
        yield* fs.rename(origHeadLock, path.join(gitDir, "ORIG_HEAD"));
        const headLock = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(headLock, "");
        yield* fs.writeFileString(refLock, "4b825dc6\n");
        yield* fs.rename(refLock, path.join(gitDir, "refs", "heads", "main"));
        yield* fs.remove(headLock);

        yield* Deferred.await(restored);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a checkout read that fails while index.lock is held retries until it succeeds", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const failed = yield* Deferred.make<void>();
      const state = makeState({
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        failLocalStatus: false,
        onLocalStatusFailure: Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        let clientState: VcsStatusResult | null = null;
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            Effect.gen(function* () {
              clientState = applyGitStatusStreamEvent(clientState, event);
              yield* Deferred.succeed(subscribed, undefined);
              if (clientState.refName === "repro") yield* Deferred.succeed(checkedOut, undefined);
            }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        state.failLocalStatus = true;
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(failed);

        state.failLocalStatus = false;
        const joined = yield* broadcaster
          .streamStatus({ cwd: "/repo", includeRemote: false })
          .pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(joined[0]?._tag === "snapshot" && joined[0].local.refName, "repro");
        const failedCalls = state.localStatusCalls;
        yield* TestClock.adjust(Duration.seconds(30));
        yield* Deferred.await(checkedOut);
        assert.strictEqual(state.localStatusCalls, failedCalls + 1);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a checkout during a commit's pull request lookup ends with the new branch's PR", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const state = makeState({
        currentLocalStatus: { ...baseLocalStatus, hasWorkingTreeChanges: true },
        currentRemoteStatus: remoteStatusWithPr,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
      });
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        const updates = yield* Queue.unbounded<VcsStatusStreamEvent>();
        yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.runForEach((event) => Queue.offer(updates, event)),
          Effect.forkScoped,
        );
        const seen: Array<VcsStatusResult> = [];
        const waitFor = Effect.fnUntraced(function* (ready: (status: VcsStatusResult) => boolean) {
          while (true) {
            const event = yield* Queue.take(updates);
            const status = applyGitStatusStreamEvent(seen.at(-1) ?? null, event);
            seen.push(status);
            if (ready(status)) return status;
          }
        });
        yield* waitFor((status) => status.pr !== null);

        const lookupStarted = yield* Deferred.make<void>();
        const finishLookup = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(lookupStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishLookup)),
        );
        state.currentLocalStatus = baseLocalStatus;
        state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 1 };
        yield* Queue.offer(events, { _tag: "Remove", path: "HEAD.lock" });
        const committed = yield* waitFor((status) => status.aheadCount === 1);
        assert.isFalse(committed.hasWorkingTreeChanges);
        assert.deepStrictEqual(committed.pr, remoteStatusWithPr.pr);
        yield* Deferred.await(lookupStarted);

        const nextPr = { ...remoteStatusWithPr.pr!, number: 2979 };
        state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
        state.currentRemoteStatus = { ...remoteStatusWithPr, pr: nextPr };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* waitFor((status) => status.refName === "feature/next");
        yield* Deferred.succeed(finishLookup, undefined);
        yield* waitFor((status) => status.pr?.number === nextPr.number);

        assert.isFalse(
          seen.some(
            ({ refName, pr }) =>
              pr !== null && (pr.number === nextPr.number) !== (refName === "feature/next"),
          ),
          "a branch was shown with another branch's PR",
        );
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("subscribers share one HEAD watch and branch check until the last leaves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      let branchReads = 0;
      const state = makeState({
        headPath,
        headPathCalls: 0,
        branchRead: () =>
          Effect.sync(() => {
            branchReads += 1;
            return baseLocalStatus.refName;
          }),
      });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribe = Effect.gen(function* () {
          const received = yield* Deferred.make<void>();
          const fiber = yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            () => Deferred.succeed(received, undefined),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(received);
          return fiber;
        });

        const first = yield* subscribe;
        const second = yield* subscribe;
        assert.strictEqual(state.headPathCalls, 1);
        assert.strictEqual(branchReads, 0);

        yield* Fiber.interrupt(first);
        yield* Fiber.interrupt(second);
        const localCalls = state.localStatusCalls;
        yield* subscribe;
        yield* subscribe;
        assert.strictEqual(state.headPathCalls, 2);
        assert.strictEqual(state.localStatusCalls, localCalls + 1);
        assert.strictEqual(branchReads, 0);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a HEAD watch closes when its git directory is removed during a branch refresh", () =>
    Effect.gen(function* () {
      const gitDir = "/repo/.git/worktrees/feature";
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const closed = yield* Deferred.make<void>();
      const refreshEntered = yield* Deferred.make<void>();
      const refreshGate = yield* Deferred.make<void>();
      const sawRemoved = yield* Deferred.make<void>();
      let gitDirExists = true;
      let blockBranchReads = false;
      const state = makeState({
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        headPath: `${gitDir}/HEAD`,
        branchRead: () =>
          blockBranchReads
            ? Deferred.succeed(refreshEntered, undefined).pipe(
                Effect.andThen(Deferred.await(refreshGate)),
                Effect.as(null),
              )
            : Effect.succeed(state.currentLocalStatus.refName),
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: (target) =>
            target === gitDir && !gitDirExists
              ? Deferred.succeed(sawRemoved, undefined).pipe(Effect.as(false))
              : Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
        }),
      });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        // Removing HEAD.lock during normal checkouts must leave the watch running.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "other" };
        yield* Queue.offer(events, { _tag: "Remove", path: "HEAD.lock" });
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        assert.deepEqual(yield* branches, [{ refName: "other", isRepo: true }]);

        blockBranchReads = true;
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(refreshEntered);

        gitDirExists = false;
        yield* Queue.offer(events, { _tag: "Remove", path: gitDir });
        yield* Deferred.await(sawRemoved);
        yield* Deferred.await(closed);
        yield* Deferred.succeed(refreshGate, undefined);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("releases remote demand while passive observers remain", () =>
    Effect.gen(function* () {
      const remoteInterrupted = yield* Deferred.make<void>();
      const remoteStarted = yield* Deferred.make<void>();
      const state = makeState({
        remoteStatusEffect: Deferred.succeed(remoteStarted, undefined).pipe(
          Effect.andThen(Effect.never as Effect.Effect<VcsStatusRemoteResult | null, never>),
          Effect.onInterrupt(() =>
            Deferred.succeed(remoteInterrupted, undefined).pipe(Effect.ignore),
          ),
        ),
      });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const firstSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
        const secondSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
        const passiveSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
        const firstScope = yield* Scope.make();
        const secondScope = yield* Scope.make();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            event._tag === "snapshot"
              ? Deferred.succeed(passiveSnapshot, event).pipe(Effect.ignore)
              : Effect.void,
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(passiveSnapshot);
        assert.equal(state.remoteStatusCalls, 0);

        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(firstSnapshot, event).pipe(Effect.ignore)
            : Effect.void,
        ).pipe(Effect.forkIn(firstScope));
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(secondSnapshot, event).pipe(Effect.ignore)
            : Effect.void,
        ).pipe(Effect.forkIn(secondScope));

        yield* Deferred.await(firstSnapshot);
        yield* Deferred.await(secondSnapshot);
        yield* Deferred.await(remoteStarted);
        assert.equal(state.remoteStatusCalls, 1);

        yield* Scope.close(firstScope, Exit.void);
        assert.isTrue(Option.isNone(yield* Deferred.poll(remoteInterrupted)));

        yield* Scope.close(secondScope, Exit.void).pipe(Effect.forkScoped);
        yield* Deferred.await(remoteInterrupted);
        assert.isTrue(Option.isSome(yield* Deferred.poll(remoteInterrupted)));
      }).pipe(Effect.provide(layerTestFor(state)));
    }),
  );

  it.effect("refreshes requested during a refresh share one follow-up refresh", () => {
    const state = makeState();

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(fetchStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishFetch)),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(fetchStarted);
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentRemoteStatus = remoteStatusWithPr;
      });
      const later = yield* Effect.all(
        [broadcaster.refreshStatus("/repo"), broadcaster.refreshStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(finishFetch, undefined);

      assert.isNull((yield* Fiber.join(first)).pr);
      const [second, third] = yield* Fiber.join(later);
      assert.deepStrictEqual(second.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(third.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 2);

      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes overlapping branch reads in checkout order", () => {
    const state = makeState({ currentRemoteStatus: null, fileSystem: noopFs() });
    return Effect.gen(function* () {
      const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branches = yield* Stream.toPull(b.streamBranchStatus({ cwd: "/repo" }));
      yield* branches;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let reads = 0;
      state.branchRead = () =>
        ++reads === 1
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as("old"),
            )
          : Effect.succeed("new");
      const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const newer = yield* b
        .refreshBranchStatus({ cwd: "/repo" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(older);
      yield* Fiber.join(newer);
      assert.deepEqual(yield* branches, [
        { refName: "old", isRepo: true },
        { refName: "new", isRepo: true },
      ]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "omits workingTree.files for opt-in subscribers while serving cached files to full subscribers",
    () => {
      const state = makeState({
        currentRemoteStatus: null,
        fileSystem: noopFs(),
        currentLocalStatus: {
          ...baseLocalStatus,
          hasWorkingTreeChanges: true,
          workingTree: {
            files: [
              { path: "a.ts", insertions: 3, deletions: 1 },
              { path: "b.ts", insertions: 2, deletions: 0 },
            ],
            insertions: 5,
            deletions: 1,
          },
        },
      });
      return Effect.gen(function* () {
        const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const summaryPull = yield* Stream.toPull(
          b.streamStatus({ cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true }),
        );
        const [summarySnapshot] = yield* summaryPull;
        assert.equal(summarySnapshot?._tag, "snapshot");
        if (summarySnapshot?._tag !== "snapshot") return;
        assert.deepEqual(summarySnapshot.local.workingTree.files, []);
        assert.equal(summarySnapshot.local.workingTree.filesOmitted, true);
        assert.equal(summarySnapshot.local.workingTree.fileCount, 2);
        const initialDigest = summarySnapshot.local.workingTree.filesDigest;
        assert.isDefined(initialDigest);

        const fullPull = yield* Stream.toPull(
          b.streamStatus({ cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: false }),
        );
        const [fullSnapshot] = yield* fullPull;
        assert.equal(fullSnapshot?._tag, "snapshot");
        if (fullSnapshot?._tag !== "snapshot") return;
        assert.deepEqual(
          fullSnapshot.local.workingTree.files,
          state.currentLocalStatus.workingTree.files,
        );
        assert.isUndefined(fullSnapshot.local.workingTree.filesOmitted);
        assert.equal(state.localStatusCalls, 1);

        // Changing a file at identical totals must move filesDigest on localUpdated.
        state.currentLocalStatus = {
          ...baseLocalStatus,
          hasWorkingTreeChanges: true,
          workingTree: {
            files: [
              { path: "a.ts", insertions: 3, deletions: 1 },
              { path: "c.ts", insertions: 2, deletions: 0 },
            ],
            insertions: 5,
            deletions: 1,
          },
        };
        yield* b.refreshLocalStatus("/repo");

        const [summaryUpdate] = yield* summaryPull;
        assert.equal(summaryUpdate?._tag, "localUpdated");
        if (summaryUpdate?._tag === "localUpdated") {
          assert.deepEqual(summaryUpdate.local.workingTree.files, []);
          assert.equal(summaryUpdate.local.workingTree.filesOmitted, true);
          assert.isDefined(summaryUpdate.local.workingTree.filesDigest);
          assert.notEqual(summaryUpdate.local.workingTree.filesDigest, initialDigest);
        }

        const [fullUpdate] = yield* fullPull;
        assert.equal(fullUpdate?._tag, "localUpdated");
        if (fullUpdate?._tag === "localUpdated") {
          assert.deepEqual(
            fullUpdate.local.workingTree.files,
            state.currentLocalStatus.workingTree.files,
          );
        }
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );
});

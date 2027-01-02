import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type PreviewEvent,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  WS_METHODS,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import type { QueryPersistence } from "./queryPersistence.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  selectEnvironmentQueryData,
  type QueryAnswerHandler,
} from "./runtime.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";

const ENV = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});
const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;
const OFFLINE_FAILURE = new ConnectionTransientError({
  reason: "transport",
  detail: "Relay is unavailable.",
});
const WORKING_TREE_INPUT = {
  cwd: "/project",
  sourceKind: "working-tree",
  metadataOnly: true,
} as const;

class TestQueryError extends Schema.TaggedError<TestQueryError>()("TestQueryError", {
  message: Schema.String,
}) {}

const connState = (
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
  ...overrides,
});

const makeHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  opts: {
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly refreshIntervalMs?: number;
    readonly onAnswer?: QueryAnswerHandler<undefined, A>;
    readonly isFinal?: (value: A) => boolean;
    readonly idleTtlMs?: number;
    readonly persistence?: QueryPersistence<A>;
    readonly initialState?: SupervisorConnectionState;
    readonly rpcSession?: RpcSession.RpcSession;
  } = {},
) {
  const supervisorState = yield* SubscriptionRef.make(opts.initialState ?? connState());
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some(opts.rpcSession ?? QUERY_RPC_SESSION),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: ENV,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
  const run: Environments["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: Environments["followStream"] = (_id, stream) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as Environments);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.environment-query",
    staleTimeMs: 60_000,
    execute: () => execute,
    ...(opts.persistence === undefined ? {} : { persistence: opts.persistence }),
    ...(opts.refreshTrigger === undefined ? {} : { refreshTrigger: () => opts.refreshTrigger! }),
    ...(opts.refreshIntervalMs === undefined ? {} : { refreshIntervalMs: opts.refreshIntervalMs }),
    ...(opts.idleTtlMs === undefined ? {} : { idleTtlMs: opts.idleTtlMs }),
    ...(opts.isFinal === undefined ? {} : { isFinal: opts.isFinal }),
    ...(opts.onAnswer === undefined ? {} : { onAnswer: opts.onAnswer }),
  });
  return {
    runtime,
    environmentRegistry,
    family,
    atom: family({ environmentId: ENV.environmentId, input: undefined }),
    supervisorSession,
    supervisorState,
    streamGeneration,
  };
});

const readQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const makeRegistry = (opts?: { readonly scheduleTask?: (task: () => void) => () => void }) =>
  Effect.acquireRelease(
    Effect.sync(() => (opts ? AtomRegistry.make(opts) : AtomRegistry.make())),
    (registry) => Effect.sync(() => registry.dispose()),
  );

const mountQuery = Effect.fn("TestEnvironmentQuery.mount")(function* <A>(atom: Atom.Atom<A>) {
  const registry = yield* makeRegistry();
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() => Effect.sync(unmount));
  return registry;
});

type DiffFile = NonNullable<ReviewDiffPreviewResult["sources"][number]["files"]>[number];
const diffFile = (path: string, fingerprint?: string, additions = 1, deletions = 0): DiffFile => ({
  path,
  previousPath: null,
  additions,
  deletions,
  ...(fingerprint === undefined ? {} : { fingerprint }),
});

const diffResult = (
  cwd: string,
  generatedAt: number,
  diffHash: string,
  files: ReadonlyArray<DiffFile>,
  extra: Partial<
    Pick<ReviewDiffPreviewResult, "incomplete" | "completionToken" | "completionMode">
  > & {
    readonly diff?: string;
    readonly patchesDeferred?: boolean;
  } = {},
): ReviewDiffPreviewResult => ({
  cwd,
  generatedAt: DateTime.makeUnsafe(generatedAt),
  ...(extra.incomplete === undefined ? {} : { incomplete: extra.incomplete }),
  ...(extra.completionToken === undefined ? {} : { completionToken: extra.completionToken }),
  ...(extra.completionMode === undefined ? {} : { completionMode: extra.completionMode }),
  sources:
    extra.completionMode === "unchanged"
      ? []
      : [
          {
            id: "working-tree",
            kind: "working-tree",
            title: "Uncommitted",
            baseRef: "HEAD",
            headRef: null,
            diff: extra.diff ?? "",
            diffHash,
            truncated: false,
            patchesDeferred: extra.patchesDeferred ?? true,
            files,
          },
        ],
});

const makeReviewHarness = Effect.fn("TestReview.makeHarness")(function* <E>(
  handle: (input: ReviewDiffPreviewInput) => Effect.Effect<ReviewDiffPreviewResult, E>,
) {
  const rpcSession = {
    client: { [WS_METHODS.reviewGetDiffPreview]: handle },
  } as unknown as RpcSession.RpcSession;
  const harness = yield* makeHarness(Effect.void, { rpcSession });
  const review = createReviewEnvironmentAtoms(harness.runtime);
  const previewTarget = { environmentId: ENV.environmentId, input: WORKING_TREE_INPUT } as const;
  const preview = review.diffPreview(previewTarget);
  const patch = (path: string) =>
    review.diffFilePatch({
      environmentId: ENV.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path, previousPath: null },
        },
        cacheKey: path,
        preview: WORKING_TREE_INPUT,
      },
    });
  return { review, previewTarget, preview, patch };
});

it.effect("batches thread links and row titles into one lookup per session", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: 20 }, (_, i) => ThreadId.make(`link-${i}`));
    const deleted = ThreadId.make("deleted");
    const requests: Array<ReadonlyArray<ThreadId>> = [];
    const rpcSession = {
      initialConfig: Effect.succeed({ threadLinkMetadata: true }),
      client: {
        [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: ({
          threadIds,
        }: {
          threadIds: ReadonlyArray<ThreadId>;
        }) =>
          Effect.sync(() => {
            requests.push(threadIds);
            return Object.fromEntries(
              threadIds
                .filter((id) => id !== deleted)
                .map((id) => [id, { title: id, projectId: null }]),
            );
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const { environmentRegistry } = yield* makeHarness(Effect.void, { rpcSession });
    const runtime = Atom.runtime(
      Layer.merge(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        FetchHttpClient.layer,
      ),
    );
    const { threadTitles, threadLinkMetadata } = createOrchestrationEnvironmentAtoms(runtime);
    const titles = threadTitles({
      environmentId: ENV.environmentId,
      input: { threadIds: [ids[0]!, deleted] },
    });
    const registry = yield* mountQuery(titles);
    const answers = yield* Effect.forEach(
      ids,
      (id) =>
        readQuery(
          registry,
          threadLinkMetadata({ environmentId: ENV.environmentId, input: { threadIds: [id] } }),
        ),
      { concurrency: "unbounded" },
    );
    expect(yield* readQuery(registry, titles)).toEqual({ [ids[0]!]: ids[0] });
    expect(answers).toEqual(ids.map((id) => ({ [id]: { title: id, projectId: null } })));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveLength(ids.length + 1);
    expect(requests[0]).toContain(deleted);
  }),
);

describe("review diff preview and patch caching", () => {
  it.effect("keeps complete metadata visible while a refresh is held", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let fullReads = 0;
      const { preview } = yield* makeReviewHarness((input) =>
        Effect.gen(function* () {
          if (!input.trackedOnly && ++fullReads > 1) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }
          const files = (input.trackedOnly ? ["tracked"] : ["tracked", "untracked"]).map((p) =>
            diffFile(p),
          );
          return diffResult(
            input.cwd,
            0,
            String(fullReads),
            files,
            input.trackedOnly ? { incomplete: true } : {},
          );
        }),
      );
      const registry = yield* mountQuery(preview);
      expect((yield* readQuery(registry, preview)).sources[0]!.files).toHaveLength(2);
      registry.refresh(preview);
      yield* Deferred.await(started);
      yield* Effect.sync(() => {
        const value = AsyncResult.getOrElse(registry.get(preview), () => null);
        expect(value?.incomplete).not.toBe(true);
        expect(value?.sources[0]!.files).toHaveLength(2);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      expect((yield* readQuery(registry, preview)).sources[0]!.diffHash).toBe("2");
    }),
  );

  it.effect(
    "re-reads stale patches across overlapping previews, A->B->A changes, and explicit user refresh",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const previewStarted = yield* Deferred.make<void>();
        const releasePreview = yield* Deferred.make<void>();
        let previewReads = 0;
        let patchReads = 0;
        let version = "v1";
        let holdNextPreview = true;
        const { review, previewTarget, preview, patch } = yield* makeReviewHarness((input) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads >= 2 && holdNextPreview) {
              holdNextPreview = false;
              yield* Deferred.succeed(previewStarted, undefined);
              yield* Deferred.await(releasePreview);
            }
            return diffResult(input.cwd, previewReads, version, [diffFile("a.ts", version)], {
              diff: input.file ? `diff-${version}` : "",
              patchesDeferred: input.file === undefined,
            });
          }),
        );
        const registry = yield* mountQuery(preview);
        yield* readQuery(registry, preview);

        registry.refresh(preview);
        yield* Deferred.await(previewStarted);
        const patchAtom = patch("a.ts");
        registry.mount(patchAtom);
        expect((yield* readQuery(registry, patchAtom)).diff).toBe("diff-v1");
        expect(patchReads).toBe(1);

        version = "v2";
        yield* Deferred.succeed(releasePreview, undefined);
        yield* readQuery(registry, preview);
        expect((yield* readQuery(registry, patchAtom)).diff).toBe("diff-v2");
        expect(patchReads).toBe(2);

        // Unchanged preview does not re-read; returning to v1 with a user refresh does.
        now = 1;
        registry.refresh(preview);
        yield* readQuery(registry, preview);
        yield* readQuery(registry, patchAtom);
        expect(patchReads).toBe(2);

        now = 2;
        review.markDiffPreviewUserRefresh(registry, previewTarget);
        registry.refresh(preview);
        yield* readQuery(registry, preview);
        yield* readQuery(registry, patchAtom);
        expect(patchReads).toBe(3);

        now = 3;
        version = "v3";
        review.markDiffPreviewUserRefresh(registry, previewTarget);
        registry.refresh(preview);
        yield* readQuery(registry, preview);
        expect((yield* readQuery(registry, patchAtom)).diff).toBe("diff-v3");
        expect(patchReads).toBe(4);
      }),
  );

  it.effect(
    "refreshes waiting and older settled patches after an initial preview failure and skips double-reads on simultaneous load",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const waitingStarted = yield* Deferred.make<void>();
        const releaseWaiting = yield* Deferred.make<void>();
        const previewFailed = yield* Deferred.make<void>();
        let previewReads = 0;
        const patchReads = new Map<string, number>();
        let version = "v1";
        const { preview, patch } = yield* makeReviewHarness((input) =>
          Effect.gen(function* () {
            if (input.file) {
              const p = input.file.path;
              const attempt = (patchReads.get(p) ?? 0) + 1;
              patchReads.set(p, attempt);
              const v = version;
              if (p === "a.ts" && attempt === 1) {
                yield* Deferred.succeed(waitingStarted, undefined);
                yield* Deferred.await(releaseWaiting);
              }
              return diffResult(input.cwd, attempt, v, [diffFile(p, v)], {
                diff: `diff-${p}-${v}`,
                patchesDeferred: false,
              });
            }
            const attempt = ++previewReads;
            if (attempt === 1) return yield* new TestQueryError({ message: "preview unavailable" });
            return diffResult(
              input.cwd,
              attempt,
              version,
              ["a.ts", "b.ts"].map((p) => diffFile(p, version)),
            );
          }),
        );
        const waitingPatch = patch("a.ts");
        const settledPatch = patch("b.ts");
        const registry = yield* makeRegistry();
        const unmounts = [
          registry.subscribe(
            preview,
            (r) => {
              if (!r.waiting && AsyncResult.isFailure(r))
                Deferred.doneUnsafe(previewFailed, Exit.void);
            },
            { immediate: true },
          ),
          registry.mount(waitingPatch),
          registry.mount(settledPatch),
        ];
        yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((u) => u())));

        yield* Deferred.await(waitingStarted);
        expect((yield* readQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v1");
        yield* Deferred.await(previewFailed);

        now = 1;
        version = "v2";
        registry.refresh(preview);
        yield* readQuery(registry, preview);
        yield* Deferred.succeed(releaseWaiting, undefined);
        expect((yield* readQuery(registry, waitingPatch)).diff).toBe("diff-a.ts-v2");
        expect((yield* readQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v2");
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([2, 2]);
      }),
  );

  it.effect(
    "does not double-read patches mounted alongside trackedOnly and completionDelta cold loads",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const trackedStarted = yield* Deferred.make<void>();
        const untrackedStarted = yield* Deferred.make<void>();
        const releasePatches = yield* Deferred.make<void>();
        const releaseTracked = yield* Deferred.make<void>();
        const sawTracked = yield* Deferred.make<void>();
        const releaseDelta = yield* Deferred.make<void>();
        const patchReads = new Map<string, number>();
        const tracked = diffFile("m-tracked.ts", "fp-m", 2, 1);
        const untracked = diffFile("a-untracked.ts", "fp-a", 3);
        let previewReads = 0;
        const { preview, patch } = yield* makeReviewHarness((input) =>
          Effect.gen(function* () {
            if (input.file) {
              const p = input.file.path;
              const attempt = (patchReads.get(p) ?? 0) + 1;
              patchReads.set(p, attempt);
              if (attempt === 1) {
                yield* Deferred.succeed(
                  p === tracked.path ? trackedStarted : untrackedStarted,
                  undefined,
                );
                yield* Deferred.await(releasePatches);
              }
              const stat = p === tracked.path ? tracked : untracked;
              return diffResult(input.cwd, attempt, stat.fingerprint!, [stat], {
                diff: `diff-${p}`,
                patchesDeferred: false,
              });
            }
            const n = ++previewReads;
            if (input.trackedOnly) {
              yield* Deferred.await(releaseTracked);
              return diffResult(input.cwd, n, "tracked-hash", [tracked], {
                incomplete: true,
                completionToken: "tok-1",
              });
            }
            if (input.completionDelta) {
              yield* Deferred.await(releaseDelta);
              return diffResult(input.cwd, n, "merged-hash", [untracked], {
                completionMode: "append-files",
              });
            }
            return diffResult(input.cwd, n, "merged-hash", [untracked, tracked]);
          }),
        );
        const trackedPatch = patch(tracked.path);
        const untrackedPatch = patch(untracked.path);
        const registry = yield* makeRegistry();
        const unmounts = [
          registry.subscribe(
            preview,
            (r) => {
              if (AsyncResult.isSuccess(r) && r.value.incomplete === true)
                Deferred.doneUnsafe(sawTracked, Exit.void);
            },
            { immediate: true },
          ),
          registry.mount(trackedPatch),
          registry.mount(untrackedPatch),
        ];
        yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((u) => u())));

        yield* Deferred.await(trackedStarted);
        yield* Deferred.await(untrackedStarted);
        yield* Deferred.succeed(releaseTracked, undefined);
        yield* Deferred.await(sawTracked);
        yield* Deferred.succeed(releaseDelta, undefined);
        yield* readQuery(registry, preview);
        yield* Deferred.succeed(releasePatches, undefined);
        expect((yield* readQuery(registry, trackedPatch)).diff).toBe("diff-m-tracked.ts");
        expect((yield* readQuery(registry, untrackedPatch)).diff).toBe("diff-a-untracked.ts");
        expect([patchReads.get(tracked.path), patchReads.get(untracked.path)]).toEqual([1, 1]);

        now = 1;
        registry.refresh(preview);
        yield* readQuery(registry, preview);
        yield* readQuery(registry, trackedPatch);
        yield* readQuery(registry, untrackedPatch);
        expect([patchReads.get(tracked.path), patchReads.get(untracked.path)]).toEqual([1, 1]);
      }),
  );

  it.effect(
    "refreshes only changed fingerprints and falls back to re-reading when fingerprints are absent",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        let previewReads = 0;
        const patchReads = new Map<string, number>();
        let aFp: string | undefined = "fp-a1";
        let bFp: string | undefined = "fp-b1";
        let hash = "hash-1";
        const { preview, patch } = yield* makeReviewHarness((input) =>
          Effect.sync(() => {
            if (input.file)
              patchReads.set(input.file.path, (patchReads.get(input.file.path) ?? 0) + 1);
            else previewReads += 1;
            return diffResult(input.cwd, previewReads, hash, [
              diffFile("a.ts", aFp),
              diffFile("b.ts", bFp, 2, 1),
            ]);
          }),
        );
        const patchA = patch("a.ts");
        const patchB = patch("b.ts");
        const registry = yield* mountQuery(preview);
        registry.mount(patchA);
        registry.mount(patchB);
        const cycle = Effect.gen(function* () {
          registry.refresh(preview);
          yield* readQuery(registry, preview);
          yield* readQuery(registry, patchA);
          yield* readQuery(registry, patchB);
        });
        yield* readQuery(registry, preview);
        yield* readQuery(registry, patchA);
        yield* readQuery(registry, patchB);
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([1, 1]);

        now = 1;
        yield* cycle;
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([1, 1]);
        now = 2;
        bFp = "fp-b2";
        hash = "hash-2";
        yield* cycle;
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([1, 2]);
        now = 3;
        aFp = undefined;
        bFp = undefined;
        hash = "legacy";
        yield* cycle;
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([2, 3]);

        // A repeat of the same preview hash is not proof of identical file contents.
        now = 4;
        yield* cycle;
        expect([patchReads.get("a.ts"), patchReads.get("b.ts")]).toEqual([3, 4]);
      }),
  );

  it.effect("merges completionDelta unchanged, append-files, and legacy pass-2 responses", () =>
    Effect.gen(function* () {
      const requests: ReviewDiffPreviewInput[] = [];
      const tracked = diffFile("m-tracked.ts", "fp-m", 2, 1);
      const untracked = diffFile("a-untracked.ts", "fp-a", 3);
      let mode: "unchanged" | "append-files" | "legacy" = "unchanged";
      const { review } = yield* makeReviewHarness((input) =>
        Effect.sync(() => {
          requests.push(input);
          if (input.trackedOnly) {
            return diffResult(input.cwd, 100, "tracked-hash", [tracked], {
              incomplete: true,
              completionToken: `token-${mode}`,
            });
          }
          if (mode === "unchanged")
            return diffResult(input.cwd, 200, "", [], { completionMode: "unchanged" });
          if (mode === "append-files")
            return diffResult(input.cwd, 300, "merged-hash", [untracked], {
              completionMode: "append-files",
            });
          return diffResult(input.cwd, 400, "legacy-hash", [untracked, tracked]);
        }),
      );
      const readCwd = (cwd: string) =>
        mountQuery(
          review.diffPreview({
            environmentId: ENV.environmentId,
            input: { cwd, sourceKind: "working-tree", metadataOnly: true },
          }),
        ).pipe(
          Effect.flatMap((registry) =>
            readQuery(
              registry,
              review.diffPreview({
                environmentId: ENV.environmentId,
                input: { cwd, sourceKind: "working-tree", metadataOnly: true },
              }),
            ),
          ),
        );

      const unchanged = yield* readCwd("/p-unchanged");
      expect(unchanged.incomplete).toBeUndefined();
      expect(unchanged.sources[0]!.files).toEqual([tracked]);
      expect(requests.slice(0, 2)).toEqual([
        {
          cwd: "/p-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          trackedOnly: true,
        },
        {
          cwd: "/p-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          completionToken: "token-unchanged",
          completionDelta: true,
        },
      ]);
      mode = "append-files";
      expect((yield* readCwd("/p-append")).sources[0]!.files).toEqual([untracked, tracked]);
      mode = "legacy";
      expect((yield* readCwd("/p-legacy")).sources[0]!.diffHash).toBe("legacy-hash");
    }),
  );
});

describe("preview and finite subscriptions", () => {
  it.effect("delivers every batched preview open and close event", () =>
    Effect.gen(function* () {
      const opened: PreviewEvent[] = ["thread-a", "thread-b"].map((threadId, i) => ({
        type: "opened",
        threadId,
        tabId: `tab-${i}`,
        serverEpoch: "epoch-1",
        revision: i + 1,
        createdAt: "2026-10-02T00:00:00.000Z",
        snapshot: {
          threadId,
          tabId: `tab-${i}`,
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-10-02T00:00:00.000Z",
        },
      }));
      const closed: PreviewEvent[] = opened.map((e, i) => ({
        type: "closed",
        threadId: e.threadId,
        tabId: e.tabId,
        serverEpoch: e.serverEpoch,
        revision: opened.length + i + 1,
        createdAt: e.createdAt,
      }));
      const release = yield* Deferred.make<void>();
      const stream = Stream.fromEffect(Deferred.await(release)).pipe(
        Stream.flatMap(() =>
          Stream.fromIterable(opened).pipe(
            Stream.concat(Stream.fromIterable(closed)),
            Stream.concat(Stream.never),
          ),
        ),
      );
      const harness = yield* makeHarness(Effect.void, {
        rpcSession: {
          client: { [WS_METHODS.subscribePreviewEvents]: () => stream },
        } as unknown as RpcSession.RpcSession,
      });
      const atom = createPreviewEnvironmentAtoms(harness.runtime).events({
        environmentId: ENV.environmentId,
        input: {},
      });
      const registry = yield* makeRegistry();
      const observed: PreviewEvent[] = [];
      const sawLast = yield* Deferred.make<void>();
      const unsubscribe = registry.subscribe(
        atom,
        (r) => {
          if (!AsyncResult.isSuccess(r)) return;
          observed.push(r.value);
          if (r.value === closed[closed.length - 1]) Deferred.doneUnsafe(sawLast, Exit.void);
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(sawLast);
      expect(observed).toEqual([...opened, ...closed]);
    }),
  );

  it.effect("settles finite environment subscriptions on their terminal value", () =>
    Effect.gen(function* () {
      const releaseFinal = yield* Deferred.make<void>();
      const sawEarly = yield* Deferred.make<void>();
      const sawFinal = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const stream = Stream.concat(
        Stream.succeed({ complete: false, count: 1 }),
        Stream.fromEffect(
          Deferred.await(releaseFinal).pipe(Effect.as({ complete: true, count: 123 })),
        ),
      ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
      const reg = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream: (_id: EnvironmentId, source: typeof stream) =>
          Stream.concat(source, Stream.never),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const family = createEnvironmentSubscriptionAtomFamily(
        Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, reg)),
        {
          label: "test.finite-subscription",
          subscribe: () => stream,
          completeWhen: (v) => v.complete,
          idleTtlMs: 0,
        },
      );
      const atom = family({ environmentId: ENV.environmentId, input: undefined });
      const registry = yield* makeRegistry();
      const observed: Array<
        AsyncResult.AsyncResult<{ complete: boolean; count: number }, unknown>
      > = [];
      const unsubscribe = registry.subscribe(
        atom,
        (r) => {
          observed.push(r);
          if (AsyncResult.isSuccess(r)) {
            if (!r.value.complete) Deferred.doneUnsafe(sawEarly, Exit.void);
            if (r.value.complete && !r.waiting) Deferred.doneUnsafe(sawFinal, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* Deferred.await(sawEarly);
      expect(registry.get(atom).waiting).toBe(true);
      yield* Deferred.succeed(releaseFinal, undefined);
      yield* Deferred.await(sawFinal);
      yield* Deferred.await(closed);
      const final = registry.get(atom);
      expect(AsyncResult.isSuccess(final) && final.value.count).toBe(123);
      expect(final.waiting).toBe(false);
      expect(observed.some(AsyncResult.isFailure)).toBe(false);
    }),
  );
});

describe("environment query lifecycle", () => {
  it.effect("retains terminal metadata until a new snapshot and preserves manager identity", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(Effect.void);
      const started = yield* Queue.unbounded<void>();
      const events = yield* Queue.unbounded<TerminalMetadataStreamEvent>();
      const gotOne = yield* Deferred.make<void>();
      const gotEmpty = yield* Deferred.make<void>();
      const terminal: TerminalSummary = {
        threadId: "thread-1",
        terminalId: "terminal-1",
        cwd: "/repo/root/packages/app",
        worktreePath: null,
        status: "running",
        pid: 123,
        exitCode: null,
        exitSignal: null,
        hasRunningSubprocess: false,
        label: "Terminal 1",
        updatedAt: "2026-04-01T00:00:00.000Z",
      };
      const client = {
        [WS_METHODS.subscribeTerminalMetadata]: () =>
          Stream.fromEffect(Queue.offer(started, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(events)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      const session = { ...QUERY_RPC_SESSION, client };
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session));
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const target = { environmentId: ENV.environmentId, input: null };
      const atom = atoms.metadata(target);
      const feed = atoms.metadataFeed(target);
      const registry = yield* makeRegistry();
      const unsubscribe = registry.subscribe(
        atom,
        (r) => {
          if (!AsyncResult.isSuccess(r)) return;
          Deferred.doneUnsafe(r.value.length > 0 ? gotOne : gotEmpty, Exit.void);
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* Queue.take(started);
      expect(selectEnvironmentQueryData(registry.get(atom))).toBeNull();
      yield* Queue.offer(events, {
        type: "snapshot",
        terminals: [terminal],
        managerId: "manager-1",
      });
      yield* Deferred.await(gotOne);
      expect(selectEnvironmentQueryData(registry.get(feed))?.snapshotId).toBe("manager-1");

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...session }));
      yield* Queue.take(started);
      yield* SubscriptionRef.update(harness.streamGeneration, (g) => g + 1);
      yield* Queue.take(started);
      expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([terminal]);

      yield* Queue.offer(events, { type: "snapshot", terminals: [], managerId: "manager-1" });
      yield* Deferred.await(gotEmpty);
      expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([]);
      expect(selectEnvironmentQueryData(registry.get(feed))?.snapshotId).toBe("manager-1");
    }),
  );

  it.effect("resubscribes terminal attach with resume only after a reply", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(Effect.void);
      const inputs = yield* Queue.unbounded<TerminalAttachInput>();
      const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const received = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) =>
          Stream.fromEffect(Queue.offer(inputs, input)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(events)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      const firstSession = { ...QUERY_RPC_SESSION, client };
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(firstSession));
      const input = {
        threadId: "thread-1",
        terminalId: "terminal-1",
        cwd: "/tmp/project",
        restartIfNotRunning: true,
      };
      const sent = {
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const atom = createTerminalEnvironmentAtoms(harness.runtime).attach({
        environmentId: ENV.environmentId,
        input,
      });
      const registry = yield* makeRegistry();
      const unmount = registry.subscribe(
        atom,
        (r) => {
          if (AsyncResult.isSuccess(r) && r.value.version > 0)
            Deferred.doneUnsafe(received, Exit.void);
        },
        { immediate: true },
      );

      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* Queue.offer(events, {
        type: "closed",
        threadId: input.threadId,
        terminalId: input.terminalId,
      });
      yield* Deferred.await(received);
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });
      yield* SubscriptionRef.update(harness.streamGeneration, (g) => g + 1);
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });

      unmount();
      const remounted = yield* makeRegistry();
      const remount = remounted.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() => Effect.sync(remount));
      expect(yield* Queue.take(inputs)).toEqual(sent);
    }),
  );

  it.effect.each([
    { name: "attach", method: WS_METHODS.terminalAttach },
    { name: "observe", method: WS_METHODS.terminalObserve },
  ] as const)("terminal $name detaches as soon as its last viewer leaves", ({ name, method }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(Effect.void);
      const attached = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      const client = {
        [method]: () =>
          Stream.fromEffect(Deferred.succeed(attached, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(detached, undefined)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      yield* SubscriptionRef.set(
        harness.supervisorSession,
        Option.some({ ...QUERY_RPC_SESSION, client }),
      );
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const registry = yield* makeRegistry();
      const unsubscribe = registry.subscribe(
        name === "attach"
          ? atoms.attach({
              environmentId: ENV.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1", cwd: "/tmp/project" },
            })
          : atoms.observe({
              environmentId: ENV.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1" },
            }),
        () => {},
        { immediate: true },
      );
      yield* Deferred.await(attached);
      unsubscribe();
      yield* Deferred.await(detached);
    }),
  );

  it.effect(
    "hides session replacement, reports backoff, recovers on reconnect, and fails when live",
    () =>
      Effect.gen(function* () {
        const firstStarted = Latch.makeUnsafe();
        const failFirst = Latch.makeUnsafe();
        const firstSettled = Latch.makeUnsafe();
        const unavailable = new EnvironmentRpcUnavailableError({
          environmentId: ENV.environmentId,
          message: "Not connected.",
        });
        let executions = 0;
        const execute = Effect.suspend(() => {
          if (++executions > 1) return Effect.succeed("recovered");
          firstStarted.openUnsafe();
          return failFirst.await.pipe(
            Effect.andThen(Effect.fail(unavailable)),
            Effect.ensuring(Effect.sync(() => firstSettled.openUnsafe())),
          );
        });
        const harness = yield* makeHarness(execute);
        const registry = yield* makeRegistry();
        const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
        const unsubscribe = registry.subscribe(harness.atom, (r) => observed.push(r), {
          immediate: true,
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        yield* firstStarted.await;
        yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
        yield* Effect.yieldNow;
        failFirst.openUnsafe();
        yield* firstSettled.await;
        yield* Effect.yieldNow;
        expect(observed.some(AsyncResult.isFailure)).toBe(false);

        const relayFailure = new ConnectionTransientError({
          reason: "transport",
          detail: "Reconnecting.",
        });
        yield* SubscriptionRef.set(
          harness.supervisorState,
          connState({ phase: "backoff", stage: null, lastFailure: relayFailure, retryAt: 1 }),
        );
        yield* Effect.yieldNow;
        const backingOff = registry.get(harness.atom);
        expect(backingOff.waiting).toBe(false);
        expect(AsyncResult.isFailure(backingOff) && Cause.squash(backingOff.cause)).toBe(
          relayFailure,
        );

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
        yield* SubscriptionRef.set(harness.supervisorState, connState({ generation: 2 }));
        yield* Effect.yieldNow;
        expect(yield* readQuery(registry, harness.atom)).toBe("recovered");

        const liveFail = yield* makeHarness(Effect.fail(unavailable));
        const liveRegistry = yield* mountQuery(liveFail.atom);
        expect(yield* readQuery(liveRegistry, liveFail.atom).pipe(Effect.exit)).toStrictEqual(
          Exit.fail(unavailable),
        );
      }),
  );

  it.effect.each([
    {
      condition: "manual disconnect",
      state: connState({ desired: false, phase: "available", stage: null, attempt: 0 }),
      expected: null,
    },
    {
      condition: "offline",
      state: connState({
        network: "offline",
        phase: "offline",
        stage: null,
        lastFailure: OFFLINE_FAILURE,
      }),
      expected: OFFLINE_FAILURE,
    },
  ] as const)(
    "settles as unavailable on $condition and retains last value while reconnecting",
    ({ state, expected }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(Effect.succeed("connected"));
        const registry = yield* mountQuery(harness.atom);
        expect(yield* readQuery(registry, harness.atom)).toBe("connected");
        yield* SubscriptionRef.set(harness.supervisorState, state);
        yield* Effect.yieldNow;
        const result = registry.get(harness.atom);
        expect(AsyncResult.isFailure(result)).toBe(true);
        expect(result.waiting).toBe(false);
        if (AsyncResult.isFailure(result) && expected !== null)
          expect(Cause.squash(result.cause)).toBe(expected);
      }),
  );

  it.effect("retains last successful value while reconnecting", () =>
    Effect.gen(function* () {
      const refreshStarted = Latch.makeUnsafe();
      const finish = Latch.makeUnsafe();
      let runs = 0;
      const harness = yield* makeHarness(
        Effect.suspend(() =>
          ++runs === 1
            ? Effect.succeed("cached")
            : (refreshStarted.openUnsafe(), finish.await.pipe(Effect.as("updated"))),
        ),
      );
      const registry = yield* mountQuery(harness.atom);
      expect(yield* readQuery(registry, harness.atom)).toBe("cached");
      yield* SubscriptionRef.set(
        harness.supervisorState,
        connState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });
      yield* SubscriptionRef.set(harness.supervisorState, connState({ generation: 2 }));
      yield* refreshStarted.await;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });
      finish.openUnsafe();
      expect(yield* readQuery(registry, harness.atom)).toBe("updated");
    }),
  );

  it.effect(
    "handles refresh triggers, stops interval polling while unmounted, and refetches stale queries on remount",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let runs = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeHarness(
          Effect.sync(() => ++runs),
          { refreshTrigger: trigger, refreshIntervalMs: 1_000, idleTtlMs: 60_000 },
        );
        const registry = yield* makeRegistry({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        const read = readQuery(registry, harness.atom);
        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        registry.set(trigger, 1);
        expect(yield* read).toBe(2);
        vi.advanceTimersByTime(1_000);
        expect(yield* read).toBe(3);

        unmount();
        yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
        vi.advanceTimersByTime(5_000);
        yield* SubscriptionRef.set(
          harness.supervisorSession,
          Option.some({ ...QUERY_RPC_SESSION }),
        );
        yield* SubscriptionRef.set(harness.supervisorState, connState({ generation: 2 }));
        yield* Effect.yieldNow;
        expect(runs).toBe(3);

        const remount = registry.mount(harness.atom);
        expect(yield* read).toBe(4);
        remount();
        yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
        vi.advanceTimersByTime(65_000);
        registry.set(trigger, 2);
        expect(runs).toBe(4);
        const cold = registry.mount(harness.atom);
        yield* Effect.addFinalizer(() => Effect.sync(cold));
        expect(yield* read).toBe(5);
      }),
  );

  it.effect("refetches a stale query on remount while another view keeps the cache live", () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      let contents = "before edit";
      let fetches = 0;
      const harness = yield* makeHarness(
        Effect.sync(() => {
          fetches += 1;
          return contents;
        }),
      );
      const registry = yield* makeRegistry();
      const sidebar = harness.family(
        { environmentId: ENV.environmentId, input: undefined },
        "sidebar",
      );
      registry.mount(sidebar);
      const read = readQuery(registry, harness.atom);
      const remount = Effect.gen(function* () {
        const unmount = registry.mount(harness.atom);
        yield* Effect.yieldNow;
        const value = yield* read;
        unmount();
        yield* Effect.yieldNow;
        return value;
      });
      expect(yield* remount).toBe("before edit");
      contents = "after edit";
      now = 30_000;
      expect(yield* remount).toBe("before edit");
      expect(fetches).toBe(1);
      now = 61_000;
      expect(yield* remount).toBe("after edit");
      expect(yield* readQuery(registry, sidebar)).toBe("after edit");
      expect(fetches).toBe(2);
    }),
  );
});

describe("runtime command runner and persistence", () => {
  const start = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkChild(Effect.exit(effect), { startImmediately: true });

  it.effect("serializes lanes, shares singleFlight runs, and coalesces latest-value commands", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry();
      const events: string[] = [];
      const firstStarted = Latch.makeUnsafe();
      const firstLatch = Latch.makeUnsafe();
      const scheduler = createAtomCommandScheduler();
      const runtime = Atom.runtime(Layer.empty);
      const serialA = createRuntimeCommand(runtime, {
        label: "test.first",
        scheduler,
        concurrency: { mode: "serial", key: () => "shared" },
        execute: () =>
          Effect.sync(() => {
            events.push("first:start");
            firstStarted.openUnsafe();
          }).pipe(
            Effect.andThen(firstLatch.await),
            Effect.tap(() => Effect.sync(() => events.push("first:end"))),
          ),
      });
      const serialB = createRuntimeCommand(runtime, {
        label: "test.queued",
        scheduler,
        concurrency: { mode: "serial", key: () => "shared" },
        execute: (name: string) => Effect.sync(() => events.push(`${name}:start`)),
      });
      const f1 = yield* start(serialA.run(registry, undefined));
      yield* firstStarted.await;
      const abandoned = yield* start(serialB.run(registry, "abandoned"));
      const f3 = yield* start(serialB.run(registry, "third"));
      yield* Fiber.interrupt(abandoned);
      firstLatch.openUnsafe();
      yield* Fiber.join(f1);
      yield* Fiber.join(f3);
      expect(events).toEqual(["first:start", "first:end", "third:start"]);

      let sfRuns = 0;
      let sfStopped = false;
      const sfLatch = Latch.makeUnsafe();
      const sfStarted = Latch.makeUnsafe();
      const sf = createRuntimeCommand(runtime, {
        label: "test.sf",
        concurrency: { mode: "singleFlight", key: (k: string) => k },
        execute: () =>
          Effect.sync(() => {
            sfRuns += 1;
            sfStarted.openUnsafe();
          }).pipe(
            Effect.andThen(sfLatch.await),
            Effect.as("done"),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                sfStopped = true;
              }),
            ),
          ),
      });
      const s1 = yield* start(sf.run(registry, "same"));
      const s2 = yield* start(sf.run(registry, "same"));
      yield* sfStarted.await;
      sfLatch.openUnsafe();
      expect(yield* Fiber.join(s1)).toEqual(Exit.succeed("done"));
      expect(yield* Fiber.join(s2)).toEqual(Exit.succeed("done"));
      expect(sfRuns).toBe(1);
      sfLatch.closeUnsafe();
      const s3 = yield* start(sf.run(registry, "cancel"));
      const s4 = yield* start(sf.run(registry, "cancel"));
      yield* Fiber.interrupt(s3);
      expect(sfStopped).toBe(false);
      yield* Fiber.interrupt(s4);
      expect(sfStopped).toBe(true);

      const executed: number[] = [];
      const lStarted = Latch.makeUnsafe();
      const lLatch = Latch.makeUnsafe();
      const latest = createRuntimeCommand(runtime, {
        label: "test.latest",
        concurrency: { mode: "latest", key: () => "shared" },
        execute: (value: number) =>
          Effect.sync(() => {
            executed.push(value);
            lStarted.openUnsafe();
          }).pipe(Effect.andThen(value === 1 ? lLatch.await : Effect.void), Effect.as(value)),
      });
      const l1 = yield* start(latest.run(registry, 1));
      yield* lStarted.await;
      const l2 = yield* start(latest.run(registry, 2));
      const l3 = yield* start(latest.run(registry, 3));
      lLatch.openUnsafe();
      expect(yield* Fiber.join(l1)).toEqual(Exit.succeed(1));
      expect(yield* Fiber.join(l2)).toEqual(Exit.succeed(3));
      expect(yield* Fiber.join(l3)).toEqual(Exit.succeed(3));
      expect(executed).toEqual([1, 3]);
    }),
  );

  it.effect("restores persisted data offline and refreshes on reconnect", () =>
    Effect.gen(function* () {
      let saved = Option.none<string>();
      const saves = yield* Queue.unbounded<string>();
      const persistence: QueryPersistence<string> = {
        load: () => Effect.sync(() => saved),
        save: (_id, _key, value) =>
          Effect.sync(() => {
            saved = Option.some(value);
          }).pipe(Effect.andThen(Queue.offer(saves, value))),
      };
      const first = yield* makeHarness(Effect.succeed("first"), { persistence });
      expect(yield* readQuery(yield* mountQuery(first.atom), first.atom)).toBe("first");
      expect(yield* Queue.take(saves)).toBe("first");

      const restarted = yield* makeHarness(Effect.succeed("updated"), {
        persistence,
        initialState: connState({ phase: "offline", network: "offline" }),
      });
      const registry = yield* mountQuery(restarted.atom);
      expect(yield* readQuery(registry, restarted.atom)).toBe("first");
      yield* SubscriptionRef.set(restarted.supervisorState, connState());
      yield* Effect.yieldNow;
      expect(yield* readQuery(registry, restarted.atom)).toBe("updated");
      expect(yield* Queue.take(saves)).toBe("updated");
    }),
  );
});

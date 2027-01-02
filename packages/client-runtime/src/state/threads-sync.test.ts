import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { pendingBackgroundTurnItems } from "@cheche/shared/orchestrationV2PendingBackgroundWork";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { recordServerClock, toServerClock } from "../clock.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "../platform/orchestrationCache.ts";
import * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { onThreadRequestsResolved, type ThreadRequestsResolved } from "./threadRequests.ts";
import { MAX_AUTO_CONTINUE_HISTORY_PAGES } from "./threadHistoryMerge.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  makeEnvironmentThreadState,
  type EnvironmentThreadState,
  type ThreadSnapshotLoadResult,
} from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const CACHED_SNAPSHOT_SEQUENCE = 7;
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const BASE_PROJECTION: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};
const TEST_DEFECT = { defect: "Malformed snapshot" } as const;
type TestThreadInput = OrchestrationV2ThreadStreamItem | Error | typeof TEST_DEFECT;

const makeCommandItem = (
  id: string,
  ordinal: number,
  options?: {
    readonly threadId?: ThreadId;
    readonly status?: "running" | "completed";
    readonly exitCode?: number;
    readonly output?: string;
    readonly input?: string;
  },
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => {
  const status = options?.status ?? "completed";
  return {
    id: TurnItemId.make(id),
    threadId: options?.threadId ?? THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt: v2Now,
    completedAt: status === "completed" ? v2Now : null,
    updatedAt: v2Now,
    type: "command_execution",
    input: options?.input ?? `run ${id}`,
    output: options?.output ?? "",
    ...(options?.exitCode === undefined ? {} : { exitCode: options.exitCode }),
  };
};
const makeLocalRow = (item: OrchestrationV2TurnItem, position: number) => ({
  position,
  visibility: "local" as const,
  sourceThreadId: THREAD_ID,
  sourceItemId: item.id,
  item,
});
const testSession = (
  client: WsRpcProtocolClient,
  initialConfig: Effect.Effect<object>,
): RpcSession.RpcSession => ({
  client,
  initialConfig: initialConfig as never,
  subscribeServerConfig: (i = {}) => client.subscribeServerConfig(i),
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
});
const awaitThreadState = (
  observed: Queue.Queue<EnvironmentThreadState>,
  predicate: (s: EnvironmentThreadState) => boolean,
) => Queue.take(observed).pipe(Effect.repeat({ until: predicate }));
const snapshot = (
  projection: OrchestrationV2ThreadProjection,
  snapshotSequence = 1,
): Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> => ({
  kind: "snapshot",
  snapshotSequence,
  projection,
});
const synchronized = (): OrchestrationV2ThreadStreamItem => ({ kind: "synchronized" });

const makeHarness = Effect.fn("TestEnvironmentThreads.makeHarness")(function* (options?: {
  readonly cached?: OrchestrationV2ThreadProjection;
  readonly cachedHistory?: {
    readonly historyCursor: string | null;
    readonly hasMoreHistory: boolean;
    readonly latestLocalTurnOrdinal?: number | null;
  };
  readonly httpSnapshot?: ThreadSnapshotLoadResult;
  readonly httpSnapshots?: readonly ThreadSnapshotLoadResult[];
  readonly completionMarker?: boolean;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
  readonly saveThread?: Persistence.EnvironmentCacheStore["Service"]["saveThread"];
  readonly socketSnapshots?: true;
  readonly historyHttpClient?: HttpClient.HttpClient;
  readonly getTurnItem?: (input: {
    readonly itemId: TurnItemId;
  }) => Effect.Effect<{ readonly item: OrchestrationV2TurnItem | null }>;
  readonly streamFor?: (
    subscription: number,
  ) => Stream.Stream<OrchestrationV2ThreadStreamItem> | undefined;
}) {
  const inputs = yield* Queue.unbounded<TestThreadInput>();
  const observed = yield* Queue.unbounded<EnvironmentThreadState>();
  const retryCount = yield* Ref.make(0);
  const subscriptionCount = yield* SubscriptionRef.make(0);
  const loaderCalls = yield* Ref.make(0);
  const lastSubscribeAfterSequence = yield* Ref.make<number | undefined>(undefined);
  const lastRequestCompletionMarker = yield* Ref.make(false);
  const lastAcceptBoundedSnapshot = yield* Ref.make<true | undefined>(undefined);
  const lastAcceptCompactTurnItems = yield* Ref.make<true | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    AVAILABLE_CONNECTION_STATE,
  );
  const streamFrom = (queue: Queue.Queue<TestThreadInput>) =>
    Stream.fromQueue(queue).pipe(
      Stream.mapEffect((input) =>
        input === TEST_DEFECT
          ? Effect.die(input)
          : input instanceof Error
            ? Effect.fail(input)
            : Effect.succeed(input),
      ),
    );
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly afterSequence?: number;
      readonly requestCompletionMarker?: true;
      readonly acceptBoundedSnapshot?: true;
      readonly acceptCompactTurnItems?: true;
    }) =>
      Stream.unwrap(
        Effect.all([
          Ref.set(lastSubscribeAfterSequence, input.afterSequence),
          Ref.set(lastRequestCompletionMarker, input.requestCompletionMarker === true),
          Ref.set(lastAcceptBoundedSnapshot, input.acceptBoundedSnapshot),
          Ref.set(lastAcceptCompactTurnItems, input.acceptCompactTurnItems),
        ]).pipe(
          Effect.andThen(SubscriptionRef.updateAndGet(subscriptionCount, (c) => c + 1)),
          Effect.map(
            (c) =>
              options?.streamFor?.(c) ??
              (options?.completionMarker
                ? streamFrom(inputs)
                : Stream.concat(Stream.make(synchronized()), streamFrom(inputs))),
          ),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input: { readonly itemId: TurnItemId }) =>
      options?.getTurnItem?.(input) ?? Effect.die("Unexpected getTurnItem"),
  } as unknown as WsRpcProtocolClient;
  const sessionConfig = Effect.succeed(
    options?.socketSnapshots ? { threadSnapshotPagination: true } : {},
  );
  const supervisorSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.some(testSession(client, sessionConfig)),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    Option.some(PREPARED),
  );
  const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
    load: (_p, threadId) =>
      Ref.updateAndGet(loaderCalls, (c) => c + 1).pipe(
        Effect.map((c) =>
          threadId === THREAD_ID
            ? (options?.httpSnapshots?.[Math.min(c, options.httpSnapshots.length) - 1] ??
              options?.httpSnapshot ?? { _tag: "unavailable" as const })
            : { _tag: "unavailable" as const },
        ),
      ),
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (c) => c + 1),
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: (_e, threadId) =>
      options?.loadCached ??
      Effect.succeed(
        threadId === THREAD_ID && options?.cached !== undefined
          ? Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: options.cached,
              ...options.cachedHistory,
            })
          : Option.none(),
      ),
    saveThread: (e, thread) =>
      Ref.update(savedThreads, (cur) => [...cur, thread]).pipe(
        Effect.andThen(options?.saveThread?.(e, thread) ?? Effect.void),
      ),
    removeThread: (_e, threadId) => Ref.update(removedThreads, (cur) => [...cur, threadId]),
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const historyController = yield* ThreadHistoryController.ThreadHistoryController.pipe(
    Effect.provide(ThreadHistoryController.layer),
  );
  const threadState = yield* makeEnvironmentThreadState(THREAD_ID, options?.resumeCache).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
    Effect.provideService(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      options?.historyHttpClient ?? HttpClient.make(() => Effect.die("Unexpected history HTTP")),
    ),
    Effect.provideService(ThreadHistoryController.ThreadHistoryController, historyController),
  );
  yield* SubscriptionRef.changes(threadState).pipe(
    Stream.runForEach((s) => Queue.offer(observed, s)),
    Effect.forkScoped,
  );
  return {
    threadState,
    loadWork: (anchorId: string) =>
      historyController.loadEarlier(TARGET.environmentId, THREAD_ID, undefined, anchorId),
    loadEarlier: (
      throughEntryId?: string,
      range?: { readonly detach?: boolean; readonly gapSeamItemId?: string },
    ) =>
      historyController.loadEarlier(
        TARGET.environmentId,
        THREAD_ID,
        throughEntryId,
        undefined,
        range,
      ),
    reconcilePendingWork: historyController.reconcilePendingWork(TARGET.environmentId, THREAD_ID),
    inputs,
    observed,
    retryCount,
    subscriptionCount,
    loaderCalls,
    lastSubscribeAfterSequence,
    lastRequestCompletionMarker,
    lastAcceptBoundedSnapshot,
    lastAcceptCompactTurnItems,
    savedThreads,
    removedThreads,
    wakeups,
    replaceSession: SubscriptionRef.set(
      supervisorSession,
      Option.some(testSession(client, sessionConfig)),
    ),
  };
});

const PENDING_QUESTION = {
  id: RuntimeRequestId.make("question"),
  nodeId: NodeId.make("question-node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input" as const,
  status: "pending" as const,
  responseCapability: { type: "message" as const },
  createdAt: v2Now,
  resolvedAt: null,
};
const QUESTION_CARD: OrchestrationV2TurnItem = {
  id: TurnItemId.make("question-card"),
  threadId: THREAD_ID,
  runId: null,
  nodeId: PENDING_QUESTION.nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "user_input_request",
  requestId: PENDING_QUESTION.id,
  questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
};
const PROJECTION_WITH_QUESTION = {
  ...BASE_PROJECTION,
  runtimeRequests: [PENDING_QUESTION],
  turnItems: [QUESTION_CARD],
};
const questionResolved = (sequence: number): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make("event-request"),
    type: "runtime-request.updated",
    threadId: THREAD_ID,
    occurredAt: v2Now,
    payload: {
      ...PENDING_QUESTION,
      status: "resolved",
      resolvedAt: v2Now,
      answers: { color: "Red" },
    },
  },
});
const titleUpdated = (title: string, sequence = 2): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-title"),
      type: "thread.metadata-updated",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, title, updatedAt: occurredAt },
    },
  };
};
const deleted = (sequence = 3): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-deleted"),
      type: "thread.deleted",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, updatedAt: occurredAt, deletedAt: occurredAt },
    },
  };
};

describe("EnvironmentThreads", () => {
  it.effect.each([
    ["disk", false],
    ["retained", false],
    ["disk", true],
    ["retained", true],
  ] as const)(
    "recovers a %s cache only when its pending question card is missing: %s",
    ([cacheKind, hasCard]) =>
      Effect.gen(function* () {
        const projection = {
          ...PROJECTION_WITH_QUESTION,
          turnItems: hasCard ? [QUESTION_CARD] : [],
        };
        const schema = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
        const stored = yield* Schema.decodeEffect(schema)(
          yield* Schema.encodeEffect(schema)({
            schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
            environmentId: TARGET.environmentId,
            threadId: THREAD_ID,
            snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection },
          }),
        );
        const h = yield* makeHarness({
          loadCached: Effect.succeedSome(stored.snapshot),
          ...(cacheKind === "retained"
            ? {
                resumeCache: {
                  owner: undefined,
                  snapshot: {
                    state: {
                      ...EMPTY_ENVIRONMENT_THREAD_STATE,
                      data: Option.some(projection),
                      status: "live",
                    },
                    sequence: CACHED_SNAPSHOT_SEQUENCE,
                    persisted: true,
                  },
                },
              }
            : {}),
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: PROJECTION_WITH_QUESTION,
            },
          },
          completionMarker: true,
        });
        yield* Queue.offer(h.inputs, synchronized());
        const state = yield* awaitThreadState(h.observed, (v) => v.status === "live");
        expect(yield* Ref.get(h.loaderCalls)).toBe(hasCard ? 0 : 1);
        expect(Option.getOrThrow(state.data)).toEqual(PROJECTION_WITH_QUESTION);
        expect(state.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
        expect(yield* Ref.get(h.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      }),
  );

  it.effect(
    "does not resume past a canceled event or let an old scope overwrite its successor",
    () =>
      Effect.gen(function* () {
        const announced: ThreadRequestsResolved[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() => onThreadRequestsResolved((e) => announced.push(e))),
          (u) => Effect.sync(u),
        );
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const scope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
        const first = yield* makeHarness({
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              projection: PROJECTION_WITH_QUESTION,
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
            },
          },
          resumeCache,
        }).pipe(Effect.provideService(Scope.Scope, scope));
        yield* awaitThreadState(first.observed, (v) => v.status === "live");
        const applying = yield* Deferred.make<void>();
        const update = titleUpdated("Not applied", 8);
        let reads = 0;
        Object.defineProperty(update, "sequence", {
          get: () => {
            if (++reads === 2) Deferred.doneUnsafe(applying, Exit.void);
            return 8;
          },
        });
        yield* first.threadState.semaphore.take(1);
        yield* Queue.offer(first.inputs, update);
        yield* Deferred.await(applying);
        const successor = yield* makeHarness({ resumeCache });
        yield* Queue.offer(successor.inputs, titleUpdated("Successor", 10));
        yield* awaitThreadState(
          successor.observed,
          (v) => Option.getOrNull(v.data)?.thread.title === "Successor",
        );
        announced.length = 0;
        yield* Queue.offer(first.inputs, questionResolved(9));
        yield* Scope.close(scope, Exit.void);
        yield* first.threadState.semaphore.release(1);
        expect(announced).toEqual([]);
        expect(resumeCache.snapshot?.sequence).toBe(10);
        expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.title).toBe("Successor");
      }),
  );

  it.effect.each([
    {
      label: "socket-only missing",
      socketSnapshots: true,
      httpSnapshot: { _tag: "missing" as const },
      failure: new Error("Thread not found"),
      status: "deleted",
      loads: [0, 1],
    },
    {
      label: "socket-only auth error",
      socketSnapshots: true,
      httpSnapshot: { _tag: "missing" as const },
      failure: new EnvironmentAuthorizationError({
        message: "Not allowed",
        requiredScope: "orchestration:read",
      }),
      status: "empty",
      loads: [0, 0],
    },
    {
      label: "HTTP unavailable",
      socketSnapshots: undefined,
      httpSnapshot: { _tag: "unavailable" as const },
      failure: new Error("Socket closed"),
      status: "empty",
      loads: [1, 2],
    },
  ])(
    "cold open failure: $label",
    ({ socketSnapshots, httpSnapshot, failure, status, loads: [before, after] }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          httpSnapshot,
          ...(socketSnapshots ? { socketSnapshots } : {}),
        });
        yield* SubscriptionRef.changes(h.subscriptionCount).pipe(
          Stream.filter((c) => c === 1),
          Stream.runHead,
        );
        expect(yield* Ref.get(h.loaderCalls)).toBe(before);
        yield* Queue.offer(h.inputs, failure);
        yield* TestClock.adjust("250 millis");
        const settled = yield* awaitThreadState(
          h.observed,
          (v) => v.status === "deleted" || Option.isSome(v.error),
        );
        expect(settled.status).toBe(status);
        expect(yield* Ref.get(h.loaderCalls)).toBe(after);
      }),
  );

  it.effect(
    "retries HTTP misses, warms via afterSequence, and opens live subagents with snapshots (#44183)",
    () =>
      Effect.gen(function* () {
        const missing = yield* makeHarness({
          httpSnapshots: [
            { _tag: "missing" },
            { _tag: "present", snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION } },
          ],
        });
        yield* awaitThreadState(missing.observed, (v) => v.status === "deleted");
        yield* TestClock.adjust("250 millis");
        yield* awaitThreadState(missing.observed, (v) => v.status === "live");
        expect(yield* Ref.get(missing.loaderCalls)).toBe(2);

        const warm = yield* makeHarness({ cached: BASE_PROJECTION });
        yield* Queue.offer(warm.inputs, titleUpdated("Live", CACHED_SNAPSHOT_SEQUENCE + 1));
        const live = yield* awaitThreadState(
          warm.observed,
          (v) => v.status === "live" && Option.getOrNull(v.data)?.thread.title === "Live",
        );
        expect(live.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
        expect(yield* Ref.get(warm.loaderCalls)).toBe(0);

        const waiting: OrchestrationV2Subagent = {
          id: NodeId.make("subagent"),
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("parent-node"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("opencode"),
          providerInstanceId: ProviderInstanceId.make("opencode"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread:child"),
          nativeTaskRef: null,
          prompt: "Reply pong",
          title: "Pong",
          model: null,
          status: "waiting",
          result: null,
          startedAt: v2Now,
          completedAt: null,
          updatedAt: v2Now,
        };
        const sub = yield* makeHarness({
          cached: { ...BASE_PROJECTION, subagents: [waiting] },
          completionMarker: true,
        });
        yield* Queue.offerAll(sub.inputs, [
          snapshot(
            {
              ...BASE_PROJECTION,
              subagents: [{ ...waiting, status: "completed", completedAt: v2Now }],
            },
            7,
          ),
          synchronized(),
        ]);
        const subLive = yield* awaitThreadState(
          sub.observed,
          (v) => v.status === "live" && Option.isSome(v.data),
        );
        expect(yield* Ref.get(sub.lastSubscribeAfterSequence)).toBeUndefined();
        expect(Option.getOrThrow(subLive.data).subagents[0]?.status).toBe("completed");
      }),
  );

  describe("history paging, deferred work, and reconciliation (#18188)", () => {
    const cachedItem = (item: OrchestrationV2TurnItem) => ({
      ...BASE_PROJECTION,
      turnItems: [item],
      visibleTurnItems: [makeLocalRow(item, 0)],
    });
    const historyPage = (
      request: Parameters<typeof HttpClientResponse.fromWeb>[0],
      items: ReadonlyArray<ReturnType<typeof makeLocalRow>>,
      nextCursor: string | null,
    ) =>
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          items,
          nextCursor,
          hasMoreHistory: nextCursor !== null,
        }),
      );

    it.effect(
      "caps auto-continuation, loads deferred work with retry, and stops at boundaries",
      () =>
        Effect.gen(function* () {
          const prompt = {
            ...makeCommandItem("opener", 0, { ordinal: 0 } as never),
            ordinal: 0,
            type: "user_message" as const,
            messageId: MessageId.make("opener"),
            inputIntent: "turn_start" as const,
            createdBy: "user" as const,
            creationSource: "web" as const,
            text: "Go",
            attachments: [],
          };
          const totalPages = MAX_AUTO_CONTINUE_HISTORY_PAGES + 2;
          const requests: string[] = [];
          const h = yield* makeHarness({
            cached: cachedItem(makeCommandItem("tail", totalPages + 1)),
            cachedHistory: { historyCursor: String(totalPages), hasMoreHistory: true },
            historyHttpClient: HttpClient.make((req, url) => {
              const c = url.searchParams.get("cursor")!;
              requests.push(c);
              const ord = Number(c);
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  req,
                  Response.json({
                    snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                    items: [
                      makeLocalRow(
                        ord === 1
                          ? (prompt as OrchestrationV2TurnItem)
                          : makeCommandItem(`s-${ord}`, ord),
                        0,
                      ),
                    ],
                    nextCursor: ord === 1 ? null : String(ord - 1),
                    hasMoreHistory: ord !== 1,
                    ...(ord === 1 ? {} : { hasEarlierUserMessage: true }),
                  }),
                ),
              );
            }),
          });
          expect(yield* h.loadEarlier()).toEqual({ _tag: "loaded" });
          expect(requests).toHaveLength(MAX_AUTO_CONTINUE_HISTORY_PAGES);
          expect((yield* SubscriptionRef.get(h.threadState)).history.hasMoreHistory).toBe(true);
          expect(yield* h.loadEarlier()).toEqual({ _tag: "loaded" });
          expect((yield* SubscriptionRef.get(h.threadState)).history.hasMoreHistory).toBe(false);

          const anchor = {
            ...makeCommandItem("anchor", 1),
            deferredWork: { cursor: "first", itemCount: 3, lastOrdinal: 3 },
          };
          let failed = false;
          const work = yield* makeHarness({
            cached: cachedItem(anchor),
            cachedHistory: { historyCursor: "older", hasMoreHistory: true },
            historyHttpClient: HttpClient.make((req, url) => {
              expect(url.searchParams.get("view")).toBe("work");
              const c = url.searchParams.get("cursor")!;
              if (c === "second" && !failed) {
                failed = true;
                return Effect.succeed(
                  HttpClientResponse.fromWeb(req, new Response("Down", { status: 503 })),
                );
              }
              return Effect.succeed(
                historyPage(
                  req,
                  [makeLocalRow(makeCommandItem(`w-${c}`, c === "first" ? 3 : 2), 0)],
                  c === "first" ? "second" : null,
                ),
              );
            }),
          });
          expect((yield* work.loadWork(anchor.id))._tag).toBe("error");
          expect(yield* work.loadWork(anchor.id)).toEqual({ _tag: "loaded" });
          expect(
            Option.getOrThrow(
              (yield* SubscriptionRef.get(work.threadState)).data,
            ).visibleTurnItems.map((r) => r.item.ordinal),
          ).toEqual([1, 2, 3]);
        }),
    );

    it.effect(
      "reconciles finished pending work without touching inherited rows or blocking history loads",
      () =>
        Effect.gen(function* () {
          const parentThreadId = ThreadId.make("thread:parent");
          const inheritedRow = {
            position: 0,
            visibility: "inherited" as const,
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make("cached-command"),
            item: makeCommandItem("cached-command", 2, {
              threadId: parentThreadId,
              status: "running",
            }),
          };
          const items = [
            makeCommandItem("older", 1),
            makeCommandItem("cached-command", 2, { status: "running" }),
          ];
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const page1Prompt: OrchestrationV2TurnItem = {
            ...makeCommandItem("p1", 0),
            type: "user_message",
            messageId: MessageId.make("p1"),
            inputIntent: "turn_start",
            createdBy: "user",
            creationSource: "web",
            text: "Go",
            attachments: [],
          };
          const h = yield* makeHarness({
            cached: {
              ...BASE_PROJECTION,
              turnItems: items,
              visibleTurnItems: [
                inheritedRow,
                ...items.map((item, i) => makeLocalRow(item, i + 1)),
              ],
            },
            cachedHistory: { historyCursor: "older", hasMoreHistory: true },
            getTurnItem: ({ itemId }) =>
              Effect.succeed({
                item:
                  itemId === TurnItemId.make("cached-command")
                    ? makeCommandItem("cached-command", 2, { status: "completed", exitCode: 0 })
                    : null,
              }),
            historyHttpClient: HttpClient.make((req) =>
              Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.as(historyPage(req, [makeLocalRow(page1Prompt, 0)], "oldest")),
              ),
            ),
          });
          const loading = yield* h.loadEarlier().pipe(Effect.forkChild);
          yield* Deferred.await(firstStarted);
          yield* h.reconcilePendingWork;
          const mid = yield* SubscriptionRef.get(h.threadState);
          expect(pendingBackgroundTurnItems(Option.getOrThrow(mid.data))).toEqual([]);
          expect(Option.getOrThrow(mid.data).visibleTurnItems[0]).toBe(inheritedRow);
          expect(mid.history.loading).toBe(true);
          yield* Deferred.succeed(releaseFirst, undefined);
          expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });
          const after = yield* SubscriptionRef.get(h.threadState);
          expect(after.history.historyCursor).toBe("oldest");
          expect(
            Option.getOrThrow(after.data).turnItems.find(
              (i) => i.id === TurnItemId.make("cached-command"),
            )?.status,
          ).toBe("completed");
        }),
    );

    it.effect("fills detached history gaps and restores compact socket snapshots", () =>
      Effect.gen(function* () {
        const [target, between, late, recent] = [
          makeCommandItem("item:target", 1),
          makeCommandItem("item:between", 2),
          makeCommandItem("item:late", 20),
          makeCommandItem("item:recent", 50),
        ];
        const requests: Array<Record<string, string | null>> = [];
        const h = yield* makeHarness({
          historyHttpClient: HttpClient.make((req, url) => {
            const cursor = url.searchParams.get("cursor");
            const through = url.searchParams.get("throughEntryId");
            requests.push({ cursor, through, detach: url.searchParams.get("detach") });
            const page =
              through === between.id
                ? cursor === "before-late"
                  ? { items: [makeLocalRow(between, 0)], nextCursor: "before-between" }
                  : { items: [makeLocalRow(late, 0)], nextCursor: "before-late" }
                : {
                    items: [makeLocalRow(target, 0)],
                    nextCursor: "before-target",
                    ...(through === null ? {} : { detached: true }),
                  };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                Response.json({
                  ...page,
                  snapshotSequence: 14,
                  hasMoreHistory: page.nextCursor !== null,
                }),
              ),
            );
          }),
        });
        yield* Queue.offer(h.inputs, {
          ...snapshot(
            {
              ...BASE_PROJECTION,
              turnItems: [recent],
              visibleTurnItems: [makeLocalRow(recent, 0)],
            },
            14,
          ),
          historyCursor: "top-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 47,
        });
        yield* awaitThreadState(h.observed, (s) => s.history.historyCursor === "top-cursor");
        expect(yield* h.loadEarlier(target.id, { detach: true })).toEqual({ _tag: "loaded" });
        expect((yield* SubscriptionRef.get(h.threadState)).history.gaps).toEqual([
          { cursor: "top-cursor", seamItemId: recent.id, ordinal: 50, afterOrdinal: 1 },
        ]);
        expect(yield* h.loadEarlier(between.id, { detach: true })).toEqual({ _tag: "loaded" });
        expect(yield* h.loadEarlier(undefined, { gapSeamItemId: between.id })).toEqual({
          _tag: "loaded",
        });
        expect((yield* SubscriptionRef.get(h.threadState)).history.gaps).toBeUndefined();
        expect(requests.map((r) => r.through)).toEqual([target.id, between.id, between.id, null]);

        const compact = yield* makeHarness();
        const local = [makeCommandItem("local-1", 1), makeCommandItem("local-2", 2)];
        yield* Queue.offer(compact.inputs, {
          kind: "snapshot",
          snapshotSequence: 5,
          projection: {
            ...BASE_PROJECTION,
            turnItems: [],
            visibleTurnItems: local.map((item, i) => makeLocalRow(item, i)),
          },
          historyCursor: "compact-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 2,
          turnItemsOmitLocalVisible: true,
        });
        const seeded = yield* awaitThreadState(
          compact.observed,
          (v) => v.history.historyCursor === "compact-cursor",
        );
        expect(Option.getOrThrow(seeded.data).turnItems).toEqual(local);
        expect(yield* Ref.get(compact.lastAcceptCompactTurnItems)).toBe(true);
      }),
    );

    it.effect("advances the cursor for a separate off-window turn-item.updated batch", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          cached: cachedItem(makeCommandItem("tail", 20)),
          cachedHistory: { historyCursor: "old", hasMoreHistory: true, latestLocalTurnOrdinal: 20 },
          completionMarker: true,
        });
        yield* Queue.offerAll(h.inputs, [titleUpdated("After", 11), synchronized()]);
        const before = yield* awaitThreadState(h.observed, (v) => v.status === "live");
        expect(before.sequence).toBe(11);
        yield* Queue.offer(h.inputs, {
          kind: "event",
          sequence: 12,
          event: {
            id: EventId.make("off-window"),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: v2Now,
            payload: makeCommandItem("older", 2),
          },
        });
        const after = yield* Queue.take(h.observed);
        expect(after.sequence).toBe(12);
        expect(after.data).toBe(before.data);
        expect(after.history).toBe(before.history);
        expect(after.history.latestLocalTurnOrdinal).toBe(20);
      }),
    );

    it.effect(
      "preserves deletion finality, batches catch-up markers, and skips unknown events",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const del = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
          yield* Queue.offer(del.inputs, snapshot(BASE_PROJECTION));
          yield* awaitThreadState(del.observed, (v) => v.status === "live");
          yield* TestClock.adjust("500 millis");
          yield* Queue.offer(del.inputs, deleted());
          yield* awaitThreadState(del.observed, (v) => v.status === "deleted");
          expect(yield* Ref.get(del.removedThreads)).toEqual([THREAD_ID]);
          yield* TestClock.adjust("10 seconds");
          yield* Scope.close(scope, Exit.void);
          expect(yield* Ref.get(del.savedThreads)).toHaveLength(1);

          recordServerClock(PREPARED.environmentId, {
            serverTimeMs: 0,
            requestedAtMs: 0,
            receivedAtMs: 0,
          });
          const catchup = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
          yield* SubscriptionRef.changes(catchup.subscriptionCount).pipe(
            Stream.filter((c) => c >= 1),
            Stream.runHead,
          );
          yield* Queue.take(catchup.observed);
          yield* Queue.clear(catchup.observed);
          for (let i = 1; i <= 20; i++) {
            yield* Queue.offer(catchup.inputs, titleUpdated(`T${i}`, CACHED_SNAPSHOT_SEQUENCE + i));
            yield* Effect.yieldNow;
          }
          yield* Queue.offer(catchup.inputs, synchronized());
          const live = yield* Queue.take(catchup.observed);
          expect(Option.getOrThrow(live.data).thread.title).toBe("T20");
          expect(toServerClock(PREPARED.environmentId, 0)).toBe(0);

          const unk = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
          yield* Queue.offerAll(unk.inputs, [
            { kind: "unknown-event", sequence: 8, eventType: "run.future" },
            titleUpdated("After", 9),
            { kind: "unknown-event", sequence: 10, eventType: "run.future" },
            synchronized(),
          ]);
          yield* awaitThreadState(
            unk.observed,
            (v) => v.status === "live" && Option.getOrNull(v.data)?.thread.title === "After",
          );
          const reconnect = (count: number) =>
            Effect.gen(function* () {
              yield* unk.replaceSession;
              yield* SubscriptionRef.changes(unk.subscriptionCount).pipe(
                Stream.filter((c) => c >= count),
                Stream.runHead,
              );
              yield* Queue.offer(unk.inputs, synchronized());
              return yield* awaitThreadState(unk.observed, (v) => v.status === "live");
            });
          const before = yield* reconnect(2);
          expect(yield* Ref.get(unk.lastSubscribeAfterSequence)).toBe(10);
          yield* Queue.offer(unk.inputs, { kind: "unknown-event", sequence: 11, eventType: "x" });
          const advanced = yield* Queue.take(unk.observed);
          expect(advanced.sequence).toBe(11);
          expect(advanced.data).toBe(before.data);
          expect(advanced.history).toBe(before.history);
          expect((yield* reconnect(3)).data).toBe(before.data);
          expect((yield* SubscriptionRef.get(unk.threadState)).sequence).toBe(11);
          expect(yield* Ref.get(unk.lastSubscribeAfterSequence)).toBe(11);
        }),
    );

    it.effect(
      "recovers from decode defects, announces resolutions once synced, and drops stale snapshots",
      () =>
        Effect.gen(function* () {
          const defect = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
          yield* SubscriptionRef.changes(defect.subscriptionCount).pipe(
            Stream.filter((c) => c >= 1),
            Stream.runHead,
          );
          yield* Queue.offer(defect.inputs, TEST_DEFECT);
          expect(
            (yield* awaitThreadState(defect.observed, (v) => Option.isSome(v.error))).status,
          ).toBe("empty");
          yield* TestClock.adjust("60 seconds");
          expect(yield* SubscriptionRef.get(defect.subscriptionCount)).toBe(2);

          const announced = yield* Queue.unbounded<ThreadRequestsResolved>();
          yield* Effect.acquireRelease(
            Effect.sync(() => onThreadRequestsResolved((e) => Queue.offerUnsafe(announced, e))),
            (u) => Effect.sync(u),
          );
          const res = yield* makeHarness({
            cached: PROJECTION_WITH_QUESTION,
            completionMarker: true,
          });
          yield* awaitThreadState(
            res.observed,
            (v) => v.status === "synchronizing" && Option.isSome(v.data),
          );
          yield* Queue.offerAll(res.inputs, [questionResolved(8), synchronized()]);
          expect(yield* Queue.take(announced)).toEqual({
            environmentId: TARGET.environmentId,
            threadId: THREAD_ID,
            pendingRequestIds: [],
            unansweredRequestIds: [],
          });

          const sent = yield* Deferred.make<void>();
          const stale = yield* makeHarness({
            cached: BASE_PROJECTION,
            streamFor: (sub) =>
              sub === 1
                ? Stream.fromArray([
                    synchronized(),
                    snapshot(BASE_PROJECTION, 8),
                    ...Array.from({ length: 1000 }, (_, i) => titleUpdated(`T${i + 9}`, i + 9)),
                    snapshot({
                      ...BASE_PROJECTION,
                      thread: { ...BASE_PROJECTION.thread, title: "Stale" },
                    }),
                  ]).pipe(
                    Stream.rechunk(1),
                    Stream.concat(
                      Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain),
                    ),
                    Stream.concat(Stream.never),
                  )
                : undefined,
          }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 50));
          yield* Deferred.await(sent);
          yield* Queue.offer(stale.wakeups, "application-active");
          yield* SubscriptionRef.changes(stale.subscriptionCount).pipe(
            Stream.filter((c) => c >= 2),
            Stream.runHead,
          );
          yield* Queue.offer(stale.inputs, titleUpdated("Live", 1009));
          const titles: Array<string | undefined> = [];
          yield* awaitThreadState(stale.observed, (v) => {
            titles.push(Option.getOrNull(v.data)?.thread.title);
            return Option.getOrNull(v.data)?.thread.title === "Live";
          });
          expect(titles).not.toContain("Stale");
        }),
    );
  });
});

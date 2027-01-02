import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadHistoryPage,
  RunId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { makeEnvironmentThreadState, type EnvironmentThreadState } from "./threads.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-deferred-turn"),
  label: "Deferred",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const encodePage = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const pageRes = (
  req: HttpClientRequest.HttpClientRequest,
  page: OrchestrationV2ThreadHistoryPage,
) => HttpClientResponse.fromWeb(req, Response.json(encodePage(page)));
const cursorOf = (fields: Record<string, unknown>) =>
  Buffer.from(
    JSON.stringify({ v: 1, seq: 0, st: String(v2ThreadId), inclusive: true, ...fields }),
    "utf8",
  ).toString("base64url");
const cmd = (
  id: string,
  runId: RunId,
  ordinal: number,
  deferredWork?: OrchestrationV2TurnItem["deferredWork"],
): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(id),
  threadId: v2ThreadId,
  runId,
  nodeId: NodeId.make(`node:${runId}`),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed",
  title: id,
  input: `echo ${id}`,
  exitCode: 0,
  startedAt: v2Now,
  completedAt: v2Now,
  updatedAt: v2Now,
  type: "command_execution",
  ...(deferredWork ? { deferredWork } : {}),
});
const asst = (
  id: string,
  messageId: string,
  runId: RunId,
  ordinal: number,
  text: string,
): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(id),
  threadId: v2ThreadId,
  runId,
  nodeId: NodeId.make(`node:${runId}`),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed",
  title: null,
  startedAt: v2Now,
  completedAt: v2Now,
  updatedAt: v2Now,
  type: "assistant_message",
  messageId: MessageId.make(messageId),
  text,
  streaming: false,
});
const msg = (id: string, runId: RunId, text: string): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId: v2ThreadId,
  runId,
  nodeId: NodeId.make(`node:${runId}`),
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdAt: DateTime.makeUnsafe("2026-06-20T00:00:05.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:05.000Z"),
  createdBy: "agent",
  creationSource: "provider",
});
const rows = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<OrchestrationV2ProjectedTurnItem> =>
  items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: v2ThreadId,
    sourceItemId: item.id,
    item,
  }));
const waitFor = (
  ref: SubscriptionRef.SubscriptionRef<EnvironmentThreadState>,
  pred: (s: EnvironmentThreadState) => boolean,
) => Stream.runHead(Stream.filter(SubscriptionRef.changes(ref), pred));
const liveStream = (q?: Queue.Queue<OrchestrationV2ThreadStreamItem>) => () =>
  Stream.concat(
    Stream.make({ kind: "synchronized" as const }),
    q ? Stream.fromQueue(q) : Stream.never,
  );

const makeHarness = Effect.fn("TestDeferredTurn.makeHarness")(function* (opts: {
  readonly httpClient: HttpClient.HttpClient;
  readonly snapshotLoader: ThreadSnapshotLoader.ThreadSnapshotLoader["Service"];
  readonly subscribeThread: (input: {
    readonly afterSequence?: number;
    readonly acceptDeferredTurns?: boolean;
  }) => Stream.Stream<OrchestrationV2ThreadStreamItem>;
  readonly getTurnItem?: (input: {
    readonly itemId: TurnItemId;
  }) => Effect.Effect<{ readonly item: OrchestrationV2TurnItem | null }>;
  readonly onLoadThread?: () => Effect.Effect<void>;
}) {
  const removedThreads: string[] = [];
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => (opts.onLoadThread?.() ?? Effect.void).pipe(Effect.as(Option.none())),
    saveThread: () => Effect.void,
    removeThread: (_e, tid) => Effect.sync(() => void removedThreads.push(tid)),
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const rpcSession = {
    client: {
      [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: opts.subscribeThread,
      ...(opts.getTurnItem ? { [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: opts.getTurnItem } : {}),
    },
    initialConfig: Effect.succeed({}),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(rpcSession)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  return yield* Effect.gen(function* () {
    const stateRef = yield* makeEnvironmentThreadState(v2ThreadId);
    const controller = yield* ThreadHistoryController.ThreadHistoryController;
    return { stateRef, controller, removedThreads };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, opts.snapshotLoader),
        ThreadHistoryController.layer,
        Layer.succeed(HttpClient.HttpClient, opts.httpClient),
      ),
    ),
  );
});

describe("EnvironmentThreadState.loadEarlier deferredTurn resolution", () => {
  it.effect("expands targeted and untargeted deferredTurn anchors and stops once exhausted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const [r1, r2] = [RunId.make("run-1"), RunId.make("run-2")];
        const a1 = cmd("item-r1-a", r1, 1, {
          cursor: "c1",
          itemCount: 160,
          lastOrdinal: 160,
          deferredTurn: true,
        });
        const f1 = asst("item-r1-f", "msg-r1-f", r1, 161, "Done 1");
        const a2 = cmd("item-r2-a", r2, 200, {
          cursor: "c2",
          itemCount: 160,
          lastOrdinal: 360,
          deferredTurn: true,
        });
        const f2 = asst("item-r2-f", "msg-r2-f", r2, 361, "Done 2");
        const initial: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          messages: [msg("msg-r1-f", r1, "Done 1"), msg("msg-r2-f", r2, "Done 2")],
          turnItems: [a1, f1, a2, f2],
          visibleTurnItems: rows([a1, f1, a2, f2]),
        };
        const urls: URL[] = [];
        const { stateRef, controller } = yield* makeHarness({
          httpClient: HttpClient.make((req, url) => {
            urls.push(url);
            const c = url.searchParams.get("cursor");
            if (c === "c1")
              return Effect.succeed(
                pageRes(req, {
                  snapshotSequence: 10,
                  items: rows([
                    cmd("item-r1-a", r1, 1),
                    asst("item-r1-m", "msg-r1-m", r1, 80, "Mid 1"),
                  ]),
                  messages: [msg("msg-r1-m", r1, "Mid 1")],
                  deferredTurn: true,
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              );
            if (c === "c2")
              return Effect.succeed(
                pageRes(req, {
                  snapshotSequence: 10,
                  items: rows([
                    cmd("item-r2-a", r2, 200),
                    asst("item-r2-m", "msg-r2-m", r2, 280, "Mid 2"),
                  ]),
                  messages: [msg("msg-r2-m", r2, "Mid 2")],
                  deferredTurn: true,
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              );
            return Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response("nf", { status: 404 })),
            );
          }),
          snapshotLoader: {
            load: () =>
              Effect.succeed({
                _tag: "present",
                snapshot: { snapshotSequence: 10, projection: initial },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: 361,
                },
              }),
          },
          subscribeThread: liveStream(),
        });
        yield* waitFor(stateRef, (s) => Option.isSome(s.data));
        expect(
          yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "msg-r1-m", undefined, {
            detach: true,
            runId: r1,
          }),
        ).toEqual({ _tag: "loaded" });
        expect(urls.map((u) => [u.searchParams.get("view"), u.searchParams.get("cursor")])).toEqual(
          [["work", "c1"]],
        );
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(stateRef)).data).messages.map((m) =>
            String(m.id),
          ),
        ).toEqual(["msg-r1-m", "msg-r1-f", "msg-r2-f"]);
        expect(
          yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "missing", undefined, {
            detach: true,
          }),
        ).toEqual({ _tag: "noop" });
        expect(urls).toHaveLength(2);
        expect(
          yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "missing", undefined, {
            detach: true,
          }),
        ).toEqual({ _tag: "noop" });
        expect(urls).toHaveLength(2);
      }),
    ),
  );

  it.effect(
    "bounds untargeted jumps, retries 503 cleanly, aborts on replacement snapshot, and survives reconcilePendingWork",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const runs = [1, 2, 3, 4].map((i) => {
            const runId = RunId.make(`run-b-${i}`);
            const base = i * 200;
            return {
              i,
              runId,
              anchor: cmd(`a${i}`, runId, base, {
                cursor: `cb${i}`,
                itemCount: 160,
                lastOrdinal: base + 159,
                deferredTurn: true,
              }),
              mid: asst(`m${i}`, `msg-m${i}`, runId, base + 80, `Mid ${i}`),
              midMsg: msg(`msg-m${i}`, runId, `Mid ${i}`),
              fin: asst(`f${i}`, `msg-f${i}`, runId, base + 160, `Fin ${i}`),
              finMsg: msg(`msg-f${i}`, runId, `Fin ${i}`),
            };
          });
          const initial: OrchestrationV2ThreadProjection = {
            ...v2Projection,
            messages: runs.map((r) => r.finMsg),
            turnItems: runs.flatMap((r) => [r.anchor, r.fin]),
            visibleTurnItems: rows(runs.flatMap((r) => [r.anchor, r.fin])),
          };
          const streamQ = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const cursors: string[] = [];
          let fail2 = true;
          const r1Started = yield* Deferred.make<void>();
          const r1Release = yield* Deferred.make<void>();
          const { stateRef, controller } = yield* makeHarness({
            httpClient: HttpClient.make((req, url) =>
              Effect.gen(function* () {
                const c = url.searchParams.get("cursor") ?? "";
                cursors.push(c);
                const m = runs.find((r) => `cb${r.i}` === c);
                if (!m) return HttpClientResponse.fromWeb(req, new Response("nf", { status: 404 }));
                if (m.i === 2 && fail2) {
                  fail2 = false;
                  return HttpClientResponse.fromWeb(req, new Response("down", { status: 503 }));
                }
                if (m.i === 1) {
                  yield* Deferred.succeed(r1Started, undefined);
                  yield* Deferred.await(r1Release);
                }
                return pageRes(req, {
                  snapshotSequence: 20,
                  items: rows([cmd(m.anchor.id, m.runId, m.anchor.ordinal), m.mid]),
                  messages: [m.midMsg],
                  deferredTurn: true,
                  nextCursor: null,
                  hasMoreHistory: false,
                });
              }),
            ),
            snapshotLoader: {
              load: () =>
                Effect.succeed({
                  _tag: "present",
                  snapshot: { snapshotSequence: 20, projection: initial },
                  history: {
                    historyCursor: null,
                    hasMoreHistory: false,
                    latestLocalTurnOrdinal: 960,
                  },
                }),
            },
            subscribeThread: liveStream(streamQ),
          });
          yield* waitFor(stateRef, (s) => Option.isSome(s.data));
          expect(
            yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "msg-m2", undefined, {
              detach: true,
            }),
          ).toEqual({ _tag: "loaded" });
          expect(cursors).toEqual(["cb4", "cb3"]);
          expect(
            (yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "msg-m2", undefined, {
              detach: true,
            }))._tag,
          ).toBe("error");
          expect(
            yield* controller.loadEarlier(TARGET.environmentId, v2ThreadId, "msg-m2", undefined, {
              detach: true,
            }),
          ).toEqual({ _tag: "loaded" });
          const inflight = yield* controller
            .loadEarlier(TARGET.environmentId, v2ThreadId, "msg-m1", undefined, { detach: true })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(r1Started);
          yield* Queue.offer(streamQ, {
            kind: "snapshot",
            snapshotSequence: 25,
            projection: {
              ...v2Projection,
              messages: [runs[3]!.finMsg],
              turnItems: [runs[3]!.fin],
              visibleTurnItems: rows([runs[3]!.fin]),
            },
          });
          yield* waitFor(
            stateRef,
            (s) => Option.isSome(s.data) && s.data.value.visibleTurnItems.length === 1,
          );
          yield* Deferred.succeed(r1Release, undefined);
          expect(yield* Fiber.join(inflight)).toEqual({ _tag: "noop" });
        }),
      ),
  );

  it.effect(
    "reloads without deferTurns on downgraded servers, ignores stale 404, and rewinds stream safely",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const r1 = RunId.make("run-dg");
          const dtCursor = cursorOf({ si: "w2", p: 3, dt: true });
          const legacyCursor = cursorOf({ si: "w2", p: 3 });
          const dtAnchor = cmd("anc", r1, 1, {
            cursor: dtCursor,
            itemCount: 3,
            lastOrdinal: 3,
            deferredTurn: true,
          });
          const legAnchor = cmd("anc", r1, 1, {
            cursor: legacyCursor,
            itemCount: 2,
            lastOrdinal: 3,
          });
          const mid = asst("mid", "msg-mid", r1, 2, "Mid");
          const w2 = cmd("w2", r1, 3);
          const fin = asst("fin", "msg-fin", r1, 4, "Done");
          const initial: OrchestrationV2ThreadProjection = {
            ...v2Projection,
            messages: [msg("msg-fin", r1, "Done")],
            turnItems: [dtAnchor, fin],
            visibleTurnItems: rows([dtAnchor, fin]),
          };
          const reloaded: OrchestrationV2ThreadProjection = {
            ...v2Projection,
            messages: [msg("msg-mid", r1, "Mid"), msg("msg-fin", r1, "Done")],
            turnItems: [legAnchor, mid, fin],
            visibleTurnItems: rows([legAnchor, mid, fin]),
          };
          const snapCalls: Array<unknown> = [];
          const cursors: Array<string | null> = [];
          const h1 = yield* makeHarness({
            httpClient: HttpClient.make((req, url) => {
              const c = url.searchParams.get("cursor");
              cursors.push(c);
              return Effect.succeed(
                pageRes(req, {
                  snapshotSequence: 40,
                  items: rows(c === dtCursor || c === legacyCursor ? [cmd("anc", r1, 1), w2] : []),
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              );
            }),
            snapshotLoader: {
              load: (_p, _t, opts) => {
                snapCalls.push(opts);
                return Effect.succeed({
                  _tag: "present",
                  snapshot: {
                    snapshotSequence: 40,
                    projection: opts?.deferTurns === false ? reloaded : initial,
                  },
                  history: {
                    historyCursor: "older",
                    hasMoreHistory: true,
                    latestLocalTurnOrdinal: 4,
                  },
                });
              },
            },
            subscribeThread: liveStream(),
          });
          yield* waitFor(h1.stateRef, (s) => Option.isSome(s.data));
          expect(
            yield* h1.controller.loadEarlier(TARGET.environmentId, v2ThreadId, undefined, "anc"),
          ).toEqual({ _tag: "loaded" });
          expect(snapCalls).toEqual([undefined, { deferTurns: false }]);
          expect(cursors).toEqual([dtCursor, legacyCursor]);
          expect(
            Option.getOrThrow((yield* SubscriptionRef.get(h1.stateRef)).data).messages.map((m) =>
              String(m.id),
            ),
          ).toEqual(["msg-mid", "msg-fin"]);

          const liveItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const reloadStarted = yield* Deferred.make<void>();
          const releaseReload = yield* Deferred.make<void>();
          const restored = asst("rest", "msg-rest", r1, 4, "Restored");
          const h2 = yield* makeHarness({
            httpClient: HttpClient.make((req) =>
              Effect.succeed(
                pageRes(req, {
                  snapshotSequence: 50,
                  items: rows([cmd("anc", r1, 1)]),
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
            snapshotLoader: {
              load: (_p, _t, opts) =>
                opts?.deferTurns === false
                  ? Deferred.succeed(reloadStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseReload)),
                      Effect.as({ _tag: "missing" as const }),
                    )
                  : Effect.succeed({
                      _tag: "present" as const,
                      snapshot: { snapshotSequence: 50, projection: initial },
                      history: {
                        historyCursor: null,
                        hasMoreHistory: false,
                        latestLocalTurnOrdinal: 3,
                      },
                    }),
            },
            subscribeThread: liveStream(liveItems),
          });
          yield* waitFor(h2.stateRef, (s) => Option.isSome(s.data));
          const expand = yield* h2.controller
            .loadEarlier(TARGET.environmentId, v2ThreadId, undefined, "anc")
            .pipe(Effect.forkScoped);
          yield* Deferred.await(reloadStarted);
          yield* Queue.offer(liveItems, {
            kind: "snapshot",
            snapshotSequence: 51,
            projection: {
              ...v2Projection,
              messages: [msg("msg-rest", r1, "Restored")],
              turnItems: [restored],
              visibleTurnItems: rows([restored]),
            },
          });
          yield* waitFor(h2.stateRef, (s) =>
            Option.exists(s.data, (t) => t.turnItems.some((i) => i.id === restored.id)),
          );
          yield* Deferred.succeed(releaseReload, undefined);
          expect(yield* Fiber.join(expand)).toEqual({ _tag: "noop" });
          expect(h2.removedThreads).toEqual([]);

          const q1 = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const q2 = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const resub = yield* Deferred.make<void>();
          const ev11: OrchestrationV2ThreadStreamItem = {
            kind: "event",
            sequence: 11,
            event: {
              id: EventId.make("e11"),
              type: "turn-item.updated",
              threadId: v2ThreadId,
              runId: r1,
              nodeId: NodeId.make(`node:${r1}`),
              occurredAt: v2Now,
              payload: cmd("live11", r1, 7),
            },
          };
          const subs: Array<{
            readonly afterSequence?: number;
            readonly acceptDeferredTurns?: boolean;
          }> = [];
          const h3 = yield* makeHarness({
            httpClient: HttpClient.make((req) =>
              Effect.succeed(
                pageRes(req, {
                  snapshotSequence: 10,
                  items: rows([cmd("anc", r1, 1)]),
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              ),
            ),
            snapshotLoader: {
              load: (_p, _t, opts) =>
                Effect.succeed({
                  _tag: "present" as const,
                  snapshot: {
                    snapshotSequence: 10,
                    projection: opts?.deferTurns === false ? reloaded : initial,
                  },
                  history: {
                    historyCursor: null,
                    hasMoreHistory: false,
                    latestLocalTurnOrdinal: 4,
                  },
                }),
            },
            subscribeThread: (inp) => {
              subs.push(inp);
              if (subs.length === 1)
                return Stream.concat(
                  Stream.make({ kind: "synchronized" as const }),
                  Stream.fromQueue(q1),
                );
              return Stream.fromEffect(Deferred.succeed(resub, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.make(ev11, { kind: "synchronized" as const })),
                Stream.concat(Stream.fromQueue(q2)),
              );
            },
          });
          yield* waitFor(h3.stateRef, (s) => s.status === "live" && s.sequence === 10);
          yield* Queue.offer(q1, ev11);
          yield* waitFor(h3.stateRef, (s) => s.sequence === 11);
          expect(
            yield* h3.controller.loadEarlier(TARGET.environmentId, v2ThreadId, undefined, "anc"),
          ).toEqual({ _tag: "loaded" });
          yield* Deferred.await(resub);
          yield* waitFor(h3.stateRef, (s) => s.status === "live" && s.sequence >= 11);
          expect(subs[1]?.afterSequence).toBe(10);
          expect(subs[1]?.acceptDeferredTurns).toBeUndefined();
        }),
      ),
  );
});

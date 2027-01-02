import {
  EnvironmentId,
  EventId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ServerConfig,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { getProjectionArrayReplacementIndex } from "./orchestrationV2Projection.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
} from "./threadStream.ts";
import { makeEnvironmentThreadState } from "./threads.ts";

const LATER = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
const MESSAGE_ID = MessageId.make("msg-stream-delta");
const ITEM_ID = TurnItemId.make("item-stream-delta");
const RUN_ID = RunId.make("run-stream-delta");

function streamingProjection(text: string, streaming = true): OrchestrationV2ThreadProjection {
  const message: OrchestrationV2ConversationMessage = {
    id: MESSAGE_ID,
    threadId: v2ThreadId,
    runId: RUN_ID,
    nodeId: null,
    role: "assistant",
    text,
    attachments: [],
    streaming,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const item: OrchestrationV2TurnItem = {
    id: ITEM_ID,
    type: "assistant_message",
    threadId: v2ThreadId,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: streaming ? "running" : "completed",
    title: null,
    startedAt: v2Now,
    completedAt: streaming ? null : LATER,
    updatedAt: v2Now,
    messageId: MESSAGE_ID,
    text,
    streaming,
  };
  return {
    ...v2Projection,
    messages: [message],
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: ITEM_ID,
        item,
      },
    ],
  };
}

const textDelta = (
  sequence: number,
  offset: number,
  chunk: string,
  extra: { readonly occurredAt?: DateTime.Utc; readonly done?: true } = {},
): OrchestrationV2ThreadStreamItem => ({
  kind: "text-delta",
  sequence,
  target: "message",
  id: MESSAGE_ID,
  mirrorItemId: ITEM_ID,
  offset,
  chunk,
  occurredAt: extra.occurredAt ?? LATER,
  ...(extra.done === undefined ? {} : { done: extra.done }),
});

const badDelta = (sequence: number) => textDelta(sequence, 99, "CORRUPT");

const snapshotItem = (
  snapshotSequence: number,
  text: string,
  streaming = false,
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection: streamingProjection(text, streaming),
});

describe("applyThreadStreamItem text-delta", () => {
  it("applies matching text-deltas and leaves state intact on mismatch", () => {
    const seeded = applyThreadStreamItem(initialThreadStreamState, snapshotItem(10, "Hel", true));
    const updated = applyThreadStreamItem(seeded, textDelta(11, 3, "lo"));
    expect(updated.sequence).toBe(11);
    expect(updated.projection?.messages[0]?.text).toBe("Hello");
    expect(updated.projection?.turnItems[0]).toMatchObject({ text: "Hello" });
    expect(applyThreadStreamItem(updated, badDelta(12))).toBe(updated);
  });

  it("restores pruned messages via applyThreadHistoryPage without overwriting live records", () => {
    const seeded = applyThreadStreamItem(initialThreadStreamState, {
      kind: "snapshot",
      snapshotSequence: 10,
      historyCursor: "cursor-1",
      hasMoreHistory: true,
      projection: streamingProjection("Live final", false),
    });
    const earlierId = MessageId.make("msg-earlier");
    const earlierItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-earlier"),
      type: "assistant_message",
      threadId: v2ThreadId,
      runId: RUN_ID,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      messageId: earlierId,
      text: "Earlier pruned reply",
      streaming: false,
    };
    const duplicateLiveItem: OrchestrationV2TurnItem = {
      ...earlierItem,
      id: ITEM_ID,
      ordinal: 1,
      messageId: MESSAGE_ID,
      text: "Stale page copy",
    };

    const paged = applyThreadHistoryPage(seeded, "cursor-1", {
      snapshotSequence: 10,
      items: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: earlierItem.id,
          item: earlierItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: duplicateLiveItem.id,
          item: duplicateLiveItem,
        },
      ],
      nextCursor: null,
      hasMoreHistory: false,
    });

    expect(paged.projection?.messages.map((message) => [message.id, message.text])).toEqual([
      [earlierId, "Earlier pruned reply"],
      [MESSAGE_ID, "Live final"],
    ]);
  });
});

describe("makeEnvironmentThreadState text-delta resync", () => {
  const TARGET = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("env-text-delta"),
    label: "Delta test",
    httpBaseUrl: "https://delta.example.test",
    wsBaseUrl: "wss://delta.example.test",
  });
  const CONFIG = {
    availableEditors: [],
    issues: [],
    keybindings: [],
    keybindingsConfigPath: "",
    observability: null,
    providers: [],
    settings: {},
  } as unknown as ServerConfig;

  const makeDeltaHarness = (
    streamFor: (
      attempt: number,
      input: OrchestrationV2SubscribeThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem>,
    options?: {
      readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
      readonly initialConfig?: (call: number) => Effect.Effect<ServerConfig>;
      readonly onObserved?: (value: EnvironmentThreadState) => Effect.Effect<void>;
    },
  ) =>
    Effect.gen(function* () {
      const inputs: Array<OrchestrationV2SubscribeThreadInput> = [];
      const observedStatuses: Array<EnvironmentThreadState["status"]> = [];
      const statusesAtSubscribe: Array<EnvironmentThreadState["status"]> = [];
      const observerStarted = yield* Deferred.make<void>();
      const subscriptionCount = yield* SubscriptionRef.make(0);
      let attempt = 0;
      let initialConfigCall = 0;
      let stateRef: SubscriptionRef.SubscriptionRef<EnvironmentThreadState> | undefined;

      const makeSession = (): RpcSession => {
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
            input: OrchestrationV2SubscribeThreadInput,
          ) => {
            inputs.push(input);
            const currentAttempt = ++attempt;
            return Stream.unwrap(
              Deferred.await(observerStarted).pipe(
                Effect.andThen(
                  stateRef === undefined
                    ? Effect.void
                    : SubscriptionRef.get(stateRef).pipe(
                        Effect.tap((current) =>
                          Effect.sync(() => {
                            statusesAtSubscribe.push(current.status);
                          }),
                        ),
                      ),
                ),
                Effect.andThen(SubscriptionRef.set(subscriptionCount, currentAttempt)),
                Effect.as(streamFor(currentAttempt, input)),
              ),
            );
          },
        } as unknown as WsRpcProtocolClient;
        return {
          client,
          initialConfig: Effect.suspend(() => {
            const call = ++initialConfigCall;
            return options?.initialConfig?.(call) ?? Effect.succeed(CONFIG);
          }),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Effect.never,
        };
      };

      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(makeSession())),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () =>
          Effect.succeedSome({ snapshotSequence: 10, projection: streamingProjection("Hel") }),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
        load: () => Effect.succeed({ _tag: "unavailable" }),
      });

      const threadState = yield* makeEnvironmentThreadState(v2ThreadId, options?.resumeCache).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
      );
      stateRef = threadState;

      yield* SubscriptionRef.changes(threadState).pipe(
        Stream.tap(() => Deferred.succeed(observerStarted, undefined)),
        Stream.runForEach((value) =>
          Effect.sync(() => {
            observedStatuses.push(value.status);
          }).pipe(Effect.andThen(options?.onObserved?.(value) ?? Effect.void)),
        ),
        Effect.forkScoped,
      );

      const waitForState = (predicate: (value: EnvironmentThreadState) => boolean) =>
        SubscriptionRef.changes(threadState).pipe(
          Stream.filter(predicate),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      const waitForSubscription = (count: number) =>
        SubscriptionRef.changes(subscriptionCount).pipe(
          Stream.filter((value) => value >= count),
          Stream.runHead,
        );

      return {
        inputs,
        observedStatuses,
        statusesAtSubscribe,
        subscriptionCount,
        threadState,
        waitForState,
        waitForSubscription,
        replaceSession: SubscriptionRef.set(supervisor.session, Option.some(makeSession())),
      };
    });

  it.effect("opts into acceptTextDeltas and forces a snapshot resync on offset mismatch", () =>
    Effect.gen(function* () {
      const firstStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const harness = yield* makeDeltaHarness((attempt) =>
        Stream.fromQueue(attempt === 1 ? firstStream : secondStream),
      );

      yield* Queue.offerAll(firstStream, [{ kind: "synchronized" }, textDelta(11, 3, "lo")]);
      const afterValid = yield* harness.waitForState(
        (value) => value.sequence === 11 && value.status === "live",
      );
      expect(harness.inputs[0]).toMatchObject({
        threadId: v2ThreadId,
        afterSequence: 10,
        acceptTextDeltas: true,
      });
      expect(Option.getOrNull(afterValid.data)?.messages[0]?.text).toBe("Hello");
      expect(Option.getOrNull(afterValid.data)?.turnItems[0]).toMatchObject({ text: "Hello" });

      yield* Queue.offer(firstStream, badDelta(12));
      yield* harness.waitForSubscription(2);
      expect(harness.inputs).toHaveLength(2);
      expect(harness.inputs[1]).toMatchObject({ threadId: v2ThreadId, acceptTextDeltas: true });
      expect("afterSequence" in harness.inputs[1]!).toBe(false);

      const beforeHeal = yield* SubscriptionRef.get(harness.threadState);
      expect(Option.getOrNull(beforeHeal.data)?.messages[0]?.text).toBe("Hello");
      expect(beforeHeal.sequence).toBe(11);

      yield* Queue.offerAll(secondStream, [
        snapshotItem(15, "Hello recovered!"),
        { kind: "synchronized" },
      ]);
      const healed = yield* harness.waitForState(
        (value) => value.sequence === 15 && value.status === "live",
      );
      expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello recovered!");
      expect(Option.getOrNull(healed.data)?.turnItems[0]).toMatchObject({
        text: "Hello recovered!",
        streaming: false,
        status: "completed",
      });

      yield* Queue.offer(secondStream, snapshotItem(20, "Hel", true));
      const before = Option.getOrThrow(
        (yield* harness.waitForState((s) => s.sequence === 20)).data,
      );
      yield* Queue.offerAll(secondStream, [
        textDelta(21, 3, "l"),
        { kind: "unknown-event", sequence: 22, eventType: "x" },
        textDelta(23, 4, "o"),
      ]);
      const after = Option.getOrThrow((yield* harness.waitForState((s) => s.sequence === 23)).data);
      for (const key of ["messages", "turnItems", "visibleTurnItems"] as const) {
        expect(getProjectionArrayReplacementIndex(before[key], after[key])).toBe(0);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a failed catch-up replay batch in synchronizing without flickering live before repair",
    () =>
      Effect.gen(function* () {
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const observedBatch = yield* Deferred.make<void>();
        const harness = yield* makeDeltaHarness(
          (attempt) =>
            attempt === 1
              ? Stream.fromArray<OrchestrationV2ThreadStreamItem>([
                  textDelta(11, 3, "lo"),
                  badDelta(12),
                  { kind: "synchronized" },
                ])
              : Stream.fromQueue(secondStream),
          {
            onObserved: (value) =>
              value.sequence === 11 && value.status === "synchronizing"
                ? Deferred.succeed(observedBatch, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        );

        yield* harness.waitForSubscription(2);
        yield* Deferred.await(observedBatch);
        expect(harness.inputs[0]).toMatchObject({ afterSequence: 10, acceptTextDeltas: true });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect(harness.observedStatuses).not.toContain("live");

        const beforeRepair = yield* SubscriptionRef.get(harness.threadState);
        expect(beforeRepair.status).toBe("synchronizing");
        expect(beforeRepair.sequence).toBe(11);
        expect(Option.getOrNull(beforeRepair.data)?.messages[0]?.text).toBe("Hello");

        yield* Queue.offerAll(secondStream, [
          snapshotItem(15, "Hello repaired!"),
          { kind: "synchronized" },
        ]);
        const repaired = yield* harness.waitForState(
          (value) => value.sequence === 15 && value.status === "live",
        );
        expect(Option.getOrNull(repaired.data)?.messages[0]?.text).toBe("Hello repaired!");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to non-delta subscriptions and backs off on repeated delta mismatches",
    () =>
      Effect.gen(function* () {
        const fourthStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const harness = yield* makeDeltaHarness((attempt) => {
          if (attempt === 1) {
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              badDelta(11),
              { kind: "synchronized" },
            ]);
          }
          if (attempt === 2) {
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              snapshotItem(12, "Hel", true),
              badDelta(13),
              { kind: "synchronized" },
            ]);
          }
          if (attempt === 3) {
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              snapshotItem(14, "Hel", true),
              badDelta(15),
              { kind: "synchronized" },
            ]);
          }
          return Stream.fromQueue(fourthStream);
        });

        yield* harness.waitForSubscription(3);
        expect(harness.inputs[0]).toMatchObject({ afterSequence: 10, acceptTextDeltas: true });
        expect(harness.inputs[1]).toMatchObject({ acceptTextDeltas: true });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect("afterSequence" in harness.inputs[2]!).toBe(false);
        expect("acceptTextDeltas" in harness.inputs[2]!).toBe(false);

        const errored = yield* harness.waitForState((value) => Option.isSome(value.error));
        expect(errored.status).toBe("cached");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);

        yield* TestClock.adjust("249 millis");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);
        yield* TestClock.adjust("1 millis");
        yield* harness.waitForSubscription(4);
        expect("afterSequence" in harness.inputs[3]!).toBe(false);
        expect("acceptTextDeltas" in harness.inputs[3]!).toBe(false);

        yield* Queue.offerAll(fourthStream, [
          snapshotItem(16, "Hello fallback!"),
          { kind: "synchronized" },
        ]);
        const healed = yield* harness.waitForState(
          (value) => value.sequence === 16 && value.status === "live",
        );
        expect(Option.isNone(healed.error)).toBe(true);
        expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello fallback!");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resumes mid-turn after a socket drop with afterSequence and matches legacy projection",
    () =>
      Effect.gen(function* () {
        const firstStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const t2 = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
        const t3 = DateTime.makeUnsafe("2026-06-20T00:00:03.000Z");
        const harness = yield* makeDeltaHarness((attempt) =>
          Stream.fromQueue(attempt === 1 ? firstStream : secondStream),
        );

        yield* Queue.offerAll(firstStream, [{ kind: "synchronized" }, textDelta(11, 3, "lo")]);
        yield* harness.waitForState((value) => value.sequence === 11 && value.status === "live");

        yield* harness.replaceSession;
        yield* harness.waitForSubscription(2);
        expect(harness.inputs[1]).toMatchObject({
          threadId: v2ThreadId,
          afterSequence: 11,
          acceptTextDeltas: true,
        });

        const mid = streamingProjection("Hello, world", true);
        const midMessage = { ...mid.messages[0]!, updatedAt: t2 };
        const midItem = { ...mid.turnItems[0]!, updatedAt: t2 };
        const midEvents: ReadonlyArray<OrchestrationV2ThreadStreamItem> = [
          {
            kind: "event",
            sequence: 12,
            event: {
              id: EventId.make("evt-resume-msg"),
              threadId: v2ThreadId,
              type: "message.updated",
              occurredAt: t2,
              payload: midMessage,
            },
          },
          {
            kind: "event",
            sequence: 13,
            event: {
              id: EventId.make("evt-resume-item"),
              threadId: v2ThreadId,
              type: "turn-item.updated",
              occurredAt: t2,
              payload: midItem,
            },
          },
        ];

        yield* Queue.offerAll(secondStream, [
          ...midEvents,
          { kind: "synchronized" },
          textDelta(14, 12, "!", { occurredAt: t3, done: true }),
        ]);
        const finalState = yield* harness.waitForState(
          (value) => value.sequence === 14 && value.status === "live",
        );

        const done = streamingProjection("Hello, world!", false);
        const legacyItems: ReadonlyArray<OrchestrationV2ThreadStreamItem> = [
          snapshotItem(10, "Hel", true),
          ...midEvents,
          {
            kind: "event",
            sequence: 14,
            event: {
              id: EventId.make("evt-legacy-msg-final"),
              threadId: v2ThreadId,
              type: "message.updated",
              occurredAt: t3,
              payload: { ...done.messages[0]!, updatedAt: t3 },
            },
          },
          {
            kind: "event",
            sequence: 15,
            event: {
              id: EventId.make("evt-legacy-item-final"),
              threadId: v2ThreadId,
              type: "turn-item.updated",
              occurredAt: t3,
              payload: { ...done.turnItems[0]!, completedAt: t3, updatedAt: t3 },
            },
          },
        ];
        expect(Option.getOrNull(finalState.data)).toEqual(
          legacyItems.reduce(applyThreadStreamItem, initialThreadStreamState).projection,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "drops live to synchronizing when a warm resume receives a mismatched delta and synchronized in one chunk",
    () =>
      Effect.gen(function* () {
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const repairRequested = yield* Deferred.make<void>();
        const allowRepairSubscribe = yield* Deferred.make<void>();
        const droppedToSync = yield* Deferred.make<void>();
        let postDropLiveCount = 0;
        let sawSynchronizing = false;

        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          owner: undefined,
          snapshot: {
            state: {
              ...EMPTY_ENVIRONMENT_THREAD_STATE,
              data: Option.some(streamingProjection("Hello")),
              status: "live",
              sequence: 11,
            },
            sequence: 11,
            persisted: true,
          },
        };

        const harness = yield* makeDeltaHarness(
          (attempt) =>
            attempt === 1
              ? Stream.fromArray<OrchestrationV2ThreadStreamItem>([
                  badDelta(12),
                  { kind: "synchronized" },
                ])
              : Stream.fromQueue(secondStream),
          {
            resumeCache,
            initialConfig: (call) =>
              call === 1
                ? Effect.succeed(CONFIG)
                : Deferred.succeed(repairRequested, undefined).pipe(
                    Effect.andThen(Deferred.await(allowRepairSubscribe)),
                    Effect.as(CONFIG),
                  ),
            onObserved: (value) =>
              Effect.gen(function* () {
                if (value.status === "synchronizing") {
                  sawSynchronizing = true;
                  yield* Deferred.succeed(droppedToSync, undefined);
                } else if (sawSynchronizing && value.status === "live" && value.sequence < 15) {
                  postDropLiveCount += 1;
                }
              }),
          },
        );

        yield* Deferred.await(repairRequested);
        expect(harness.statusesAtSubscribe[0]).toBe("live");
        const beforeRepair = yield* SubscriptionRef.get(harness.threadState);
        expect(beforeRepair.status).toBe("synchronizing");
        expect(beforeRepair.sequence).toBe(11);
        expect(Option.getOrNull(beforeRepair.data)?.messages[0]?.text).toBe("Hello");
        expect(resumeCache.snapshot?.state.status).toBe("synchronizing");
        yield* Deferred.await(droppedToSync);

        yield* Deferred.succeed(allowRepairSubscribe, undefined);
        yield* harness.waitForSubscription(2);
        expect(postDropLiveCount).toBe(0);
        expect(harness.inputs[0]).toMatchObject({
          threadId: v2ThreadId,
          afterSequence: 11,
          acceptTextDeltas: true,
        });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect(harness.inputs[1]).toMatchObject({ threadId: v2ThreadId, acceptTextDeltas: true });

        yield* Queue.offerAll(secondStream, [
          snapshotItem(15, "Hello warm-healed!"),
          { kind: "synchronized" },
        ]);
        const healed = yield* harness.waitForState(
          (value) => value.sequence === 15 && value.status === "live",
        );
        expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello warm-healed!");
      }).pipe(Effect.scoped),
  );
});

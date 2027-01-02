import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const now = at("2026-10-19T12:00:00.000Z");
const parentId = ThreadId.make("thread:metrics:sink:parent");
const childId = ThreadId.make("thread:metrics:sink:child");
const provider = ProviderInstanceId.make("p-sink");
const runId = RunId.make("run:metrics:sink:child");

const thread = (id: ThreadId, lineage: OrchestrationV2AppThread["lineage"]) =>
  ({
    type: "thread.created",
    id: EventId.make(`event:${id}:created`),
    threadId: id,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: ProjectId.make("project:metrics"),
      title: id,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "gpt-6.1" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage,
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) satisfies OrchestrationV2DomainEvent;

const runEvent = (type: "run.created" | "run.updated", status: OrchestrationV2Run["status"]) =>
  ({
    type,
    id: EventId.make(`event:${runId}:${status}`),
    threadId: childId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId: childId,
      ordinal: 1,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "gpt-6.1" },
      providerThreadId: null,
      userMessageId: MessageId.make("message:metrics:sink"),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      queuePosition: null,
      requestedAt: now,
      startedAt: at("2026-10-19T12:00:10.000Z"),
      completedAt: status === "running" ? null : at("2026-10-19T12:01:10.000Z"),
      checkpointId: null,
      contextHandoffId: null,
    },
  }) satisfies OrchestrationV2DomainEvent;

it.effect("reads lineage inside the transaction so a concurrent writer cannot deadlock", () =>
  Effect.gen(function* () {
    const lookupEntered = yield* Deferred.make<boolean>();
    const releaseLookup = yield* Deferred.make<void>();
    const writerStarted = yield* Deferred.make<void>();
    const pausedLookup = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        let paused = false;
        return {
          ...store,
          getThread: (id) =>
            Effect.gen(function* () {
              if (id === childId && !paused) {
                paused = true;
                const inTransaction = Option.isSome(
                  yield* Effect.serviceOption(sql.transactionService),
                );
                yield* Deferred.succeed(lookupEntered, inTransaction);
                if (inTransaction) yield* Deferred.await(releaseLookup);
              }
              return yield* store.getThread(id);
            }),
        };
      }),
    );
    const layer = EventSink.layer.pipe(
      Layer.provideMerge(pausedLookup),
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    );
    const otherId = ThreadId.make("thread:metrics:sink:other");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          thread(parentId, {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: parentId,
          }),
          thread(childId, {
            parentThreadId: parentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          }),
          runEvent("run.created", "running"),
        ],
      });
      const terminal = yield* sink
        .write({ events: [runEvent("run.updated", "completed")] })
        .pipe(Effect.forkScoped);
      assert.isTrue(yield* Deferred.await(lookupEntered), "lineage read outside the transaction");
      const unrelated = yield* Deferred.succeed(writerStarted, undefined).pipe(
        Effect.andThen(
          sink.write({
            events: [
              thread(otherId, {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: otherId,
              }),
            ],
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(writerStarted);
      yield* Deferred.succeed(releaseLookup, undefined);

      assert.strictEqual((yield* Fiber.join(terminal)).length, 1);
      assert.strictEqual((yield* Fiber.join(unrelated)).length, 1);
      const counter = (yield* Metric.snapshot).find(
        (snapshot) =>
          snapshot.id === "che_runs_total" && snapshot.attributes?.["provider"] === "p-sink",
      );
      assert.strictEqual(counter?.type === "Counter" ? counter.state.count : undefined, 1);
      assert.strictEqual(counter?.attributes?.["delegated"], "true");
    }).pipe(Effect.provide(layer));
  }),
);

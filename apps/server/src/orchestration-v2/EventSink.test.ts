import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

const ev = (id: string, threadId: ThreadId, occurredAt: DateTime.Utc) => ({
  id: EventId.make(id),
  threadId,
  occurredAt,
});
function makeThread(sourceId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const source: OrchestrationV2AppThread = {
    id: sourceId,
    projectId: ProjectId.make("project"),
    title: "Source",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
  return source;
}

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const source = makeThread(sourceId, now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "routes typed eventTypes in order and wakes zero unrelated subscribers on streaming deltas",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:typed-stream");
      const runId = RunId.make("run:typed-stream");
      const nodeId = NodeId.make("node:typed-stream");
      const msgId = MessageId.make("msg:typed-stream");
      const thread = makeThread(threadId, now);

      const created = yield* sink.write({
        events: [{ ...ev("typed:create", threadId, now), type: "thread.created", payload: thread }],
      });
      const afterSeq = created.at(-1)!.sequence;

      const unrelatedReady = yield* Deferred.make<void>();
      const filteredReady = yield* Deferred.make<void>();
      const unrelatedWakeups = yield* Ref.make(0);
      const seenByMultiType = yield* Ref.make<ReadonlyArray<string>>([]);
      const filteredWakeups = yield* Ref.make(0);

      // Unrelated subscriber: only interested in thread.metadata-updated and thread.deleted.
      const unrelatedFiber = yield* sink
        .stream({
          afterSequence: afterSeq,
          eventTypes: ["thread.metadata-updated", "thread.deleted"],
        })
        .pipe(
          Stream.onStart(Deferred.succeed(unrelatedReady, undefined)),
          Stream.tap((stored) =>
            Ref.update(unrelatedWakeups, (count) => count + 1).pipe(
              Effect.andThen(Ref.update(seenByMultiType, (ids) => [...ids, stored.event.id])),
            ),
          ),
          Stream.take(2),
          Stream.runDrain,
          Effect.forkChild,
        );

      // Filtered message subscriber (e.g. monitor-only): must not wake on streaming assistant deltas.
      const filteredFiber = yield* sink
        .stream({
          afterSequence: afterSeq,
          eventTypes: ["message.updated"],
          filter: (event) =>
            event.type === "message.updated" &&
            event.payload.notification?.source?.kind === "monitor",
        })
        .pipe(
          Stream.onStart(Deferred.succeed(filteredReady, undefined)),
          Stream.tap(() => Ref.update(filteredWakeups, (count) => count + 1)),
          Stream.runDrain,
          Effect.forkChild,
        );

      yield* Deferred.await(unrelatedReady);
      yield* Deferred.await(filteredReady);

      // Emit 5 streaming message.updated deltas: neither typed subscriber should wake.
      for (let index = 0; index < 5; index += 1) {
        yield* sink.write({
          events: [
            {
              ...ev(`typed:delta:${index}`, threadId, now),
              type: "message.updated",
              payload: {
                id: msgId,
                threadId,
                runId,
                nodeId,
                role: "assistant",
                text: `chunk-${index}`,
                attachments: [],
                streaming: true,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: DateTime.add(now, { seconds: index + 1 }),
              },
            },
          ],
        });
      }
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(unrelatedWakeups), 0);
      assert.equal(yield* Ref.get(filteredWakeups), 0);

      // Emit a multi-type batch and verify exact sequence order on unrelatedFiber.
      yield* sink.write({
        events: [
          {
            ...ev("typed:meta", threadId, now),
            type: "thread.metadata-updated",
            payload: { ...thread, title: "Updated" },
          },
          {
            ...ev("typed:del", threadId, now),
            type: "thread.deleted",
            payload: { ...thread, deletedAt: now },
          },
        ],
      });
      yield* Fiber.join(unrelatedFiber);
      yield* Fiber.interrupt(filteredFiber);

      assert.equal(yield* Ref.get(unrelatedWakeups), 2);
      assert.deepEqual(yield* Ref.get(seenByMultiType), ["typed:meta", "typed:del"]);
      assert.equal(yield* Ref.get(filteredWakeups), 0);
    }).pipe(Effect.provide(layer)),
);

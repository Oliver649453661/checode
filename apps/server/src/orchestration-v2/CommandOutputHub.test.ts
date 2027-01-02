import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  type TerminalOutputState,
} from "@cheche/shared/terminalOutput";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provide(layerTestDatabase));
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerTest = Layer.mergeAll(
  layerTestEventSink,
  IdAllocator.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerTestEventSink, layerTestStores))),
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ITEM_ID = TurnItemId.make("turn-item:command");

const applyFrame = (state: TerminalOutputState, frame: OrchestrationV2CommandOutputFrame) =>
  frame.kind === "replace"
    ? appendTerminalOutput({ ...EMPTY_TERMINAL_OUTPUT, truncated: frame.truncated }, frame.text)
    : appendTerminalOutput(state, frame.text);

const seedThread = Effect.gen(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = yield* idAllocator.allocate.project({ fixtureName: "command-output" });
  const threadId = yield* idAllocator.allocate.thread({ fixtureName: "command-output", projectId });
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Command output",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    branchPullRequest: null,
    activeOrderKey: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  return threadId;
});

const writeCommandItem = (
  threadId: ThreadId,
  fields: Pick<
    Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
    "status" | "output" | "exitCode"
  >,
) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "turn-item.updated",
          threadId,
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: ITEM_ID,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: { driver: CODEX_DRIVER, nativeId: "tool-1", strength: "strong" },
            parentItemId: null,
            ordinal: 1,
            title: null,
            startedAt: now,
            completedAt: fields.status === "running" ? null : now,
            updatedAt: now,
            type: "command_execution",
            input: "cmd",
            ...fields,
          },
        },
      ],
    });
  });

const subscribeFrames = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame | "ended">();
    yield* hub.subscribe({ threadId, itemId: ITEM_ID }).pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.andThen(Queue.offer(frames, "ended")),
      Effect.forkScoped,
    );
    return frames;
  });

const takeFrame = (frames: Queue.Queue<OrchestrationV2CommandOutputFrame | "ended">) =>
  Queue.take(frames).pipe(
    Effect.filterOrElse(
      (frame) => frame !== "ended",
      () => Effect.die(new Error("command output stream ended early")),
    ),
  );

it.layer(layerTest)("CommandOutputHub", (it) => {
  it.effect("streams running tail, live appends, and final output to a late subscriber", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\u001b[32mbuilding\u001b[0m\n10%" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r55%\u001b[3" });
      const frames = yield* subscribeFrames(threadId);
      const first = yield* takeFrame(frames);
      assert.equal(first.kind, "replace");
      let client = applyFrame(EMPTY_TERMINAL_OUTPUT, first);
      assert.equal(client.text, "\u001b[0;32mbuilding\u001b[0m\n55%");

      yield* TestClock.adjust("1 second");
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "1m" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r100%\u001b[0m\ndone\n" });
      client = applyFrame(client, yield* takeFrame(frames));
      assert.equal(
        client.text,
        normalizeTerminalOutput(
          "\u001b[32mbuilding\u001b[0m\n10%\r55%\u001b[31m\r100%\u001b[0m\ndone\n",
        ).text,
      );
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, {
        status: "completed",
        exitCode: 0,
        output: "building\n100%\ndone\n",
      });
      assert.deepEqual(yield* takeFrame(frames), {
        kind: "replace",
        text: "building\n100%\ndone\n",
        truncated: false,
        running: false,
      });
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("bounds finished output and folds zero-subscriber bursts through finish", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const finishedThread = yield* seedThread;
      const huge = Array.from({ length: 400_000 }, (_, i) => `line ${i}`).join("\n");
      yield* writeCommandItem(finishedThread, { status: "failed", exitCode: 1, output: huge });
      const finishedFrames = yield* subscribeFrames(finishedThread);
      const final = yield* takeFrame(finishedFrames);
      assert.isTrue(final.truncated);
      assert.isAtMost(final.text.length, TERMINAL_OUTPUT_TAIL_CHARS);
      assert.isTrue(final.text.endsWith("line 399999"));
      assert.equal(yield* Queue.take(finishedFrames), "ended");

      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const line = `${"x".repeat(1_000)}\n`;
      const totalLines = Math.ceil((TERMINAL_OUTPUT_TAIL_CHARS * 2) / line.length) + 10;
      let expectedRaw = "";
      for (let i = 0; i < totalLines; i += 1) {
        const chunk = `L${String(i).padStart(4, "0")}:${line}`;
        expectedRaw += chunk;
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk });
      }
      expectedRaw += "after\n";
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "after\n" });
      yield* hub.finish({ threadId, itemId: ITEM_ID });
      yield* writeCommandItem(threadId, { status: "interrupted" });
      const frames = yield* subscribeFrames(threadId);
      const settled = yield* takeFrame(frames);
      assert.isFalse(settled.running);
      assert.isTrue(settled.truncated);
      assert.equal(settled.text, normalizeTerminalOutput(expectedRaw).text);
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("replaces tails and recovers evicted tails via snapshot on the next append", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const target = { threadId, itemId: ITEM_ID };
      yield* hub.append({ ...target, chunk: "start", replace: true });
      const existing = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(existing)).text, "start");
      let reads = 0;
      const snapshot = () => {
        reads++;
        return "start middle end";
      };
      yield* hub.append({ ...target, chunk: " middle", snapshot });
      assert.equal(reads, 0);
      for (let i = 0; i < 256; i++) {
        yield* hub.append({ threadId, itemId: TurnItemId.make(`other-${i}`), chunk: "busy" });
      }
      yield* hub.append({ ...target, chunk: " end", snapshot });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "start middle end");
      const late = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(late)).text, "start middle end");
      assert.equal(reads, 1);
      yield* hub.append({ ...target, chunk: "", replace: true });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "");
      assert.equal((yield* takeFrame(late)).text, "");
    }),
  );
});

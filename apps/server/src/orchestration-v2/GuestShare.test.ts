import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("unused")),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:guest-share");
const shareId = GuestShareId.make("share:one");
const guestMessageId = GuestMessageId.make("guest-message:one");

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:guest-share"),
    title: "Review",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "thread.guest-share.open",
    commandId: CommandId.make("open"),
    threadId,
    shareId,
    host: "env.che.test",
    expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
  });
  return orchestrator;
});

it.effect("redeems once, blocks replacement/double-send, and wakes settled threads on submit", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const submit = (id: string) =>
      orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make(id),
        threadId,
        shareId,
        guestMessageId,
        text: "Why?",
      });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(submit("early"))));

    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("r1"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          orchestrator.dispatch({
            type: "thread.guest-share.redeem",
            commandId: CommandId.make("r2"),
            threadId,
            shareId,
            guestName: "Sam",
          }),
        ),
      ),
    );
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId,
    });
    yield* submit("submit");
    assert.isNull((yield* projections.getThreadProjection(threadId)).thread.settledOverride);
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          orchestrator.dispatch({
            type: "thread.guest-share.open",
            commandId: CommandId.make("replace"),
            threadId,
            shareId: GuestShareId.make("share:replacement"),
            host: "env.che.test",
            expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
          }),
        ),
      ),
    );

    const send = (id: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        guestMessageId,
        text: "ignored client text",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("send-1");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(send("send-2"))));
    const projection = yield* projections.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 1);
    const sent = projection.messages.find((m) => m.id === MessageId.make("send-1"));
    assert.equal(sent?.text, "Message from guest Sam, sent by the owner:\n\nWhy?");
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    assert.isNull((yield* projections.getThread(threadId)).guestShare ?? null);
  }).pipe(Effect.provide(layerTest)),
);

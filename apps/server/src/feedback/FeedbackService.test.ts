import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as Receipts from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as Replay from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Providers from "../provider/testUtils/providerRegistryMock.ts";
import * as Settings from "../serverSettings.ts";
import * as Analytics from "../telemetry/AnalyticsService.ts";
import { listFeedbackReports } from "./FeedbackList.ts";
import * as Store from "./FeedbackStore.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
const threadId = ThreadId.make("thread:feedback");
const preview = {
  kind: "bug",
  subject: "che_thread_read",
  expected: "private expectation",
  actual: "private result",
  workaround: "private workaround",
  trace: null,
} as const;
const conversationTrace = {
  turns: 1,
  textTurns: 1,
  truncated: false,
  entries: [{ turn: 1, type: "user", text: "private conversation" }],
} as const;

function layer(sent: string[]) {
  const database = Sqlite.layerMemory;
  const adapter = makeCapturingCodexAdapter(Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]), {
    response: "",
    modelSelection,
  });
  const orchestration = Replay.layerWithRegistry(
    { name: "feedback" },
    Registry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  const threads = Threads.layer.pipe(
    Layer.provideMerge(orchestration),
    Layer.provide(Receipts.layer.pipe(Layer.provide(database))),
  );
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== "Uint8Array") throw new Error("Expected a JSON batch");
      sent.push(new TextDecoder().decode(request.body.body));
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
    }),
  );
  const analytics = Analytics.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "che-feedback-" }),
        ManagedPolicy.layerTest(),
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.succeed(HostProcess.Environment, {}),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            CHECODE_TELEMETRY_ENABLED: true,
            CHECODE_TELEMETRY_KEY: "test",
            CHECODE_TELEMETRY_HOST: "http://localhost",
          }),
        ),
      ),
    ),
  );
  return Store.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(threads, database, analytics, Providers.layer())),
    Layer.provideMerge(Settings.layerTest({ agentFeedback: { mode: "auto" } })),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
}

const show = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:feedback"),
    title: "Feedback",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("message"),
    threadId,
    messageId: MessageId.make("message:feedback"),
    text: "Review this",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs } = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
    .projection;
  const run = runs[0]!;
  const store = yield* Store.FeedbackStore;
  yield* store.showCard({
    reportId: "report",
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId!,
    preview,
    conversationTrace,
  });
  const turnItemId = TurnItemId.make("turn-item:feedback-request:report");
  return {
    store,
    turnItemId,
    send: store.answer({ threadId, turnItemId, answer: "send", includeConversation: true }),
  };
});

it.effect.each(["decline", "off"] as const)(
  "drops the conversation without sending after %s",
  (reason) => {
    const sent: string[] = [];
    return Effect.gen(function* () {
      const { store, turnItemId, send } = yield* show;
      const settings = yield* Settings.ServerSettingsService;
      if (reason === "off") {
        yield* settings.updateSettings({ agentFeedback: { mode: "off" } });
        expect((yield* Effect.flip(send)).reason).toBe("feedback_off");
        yield* settings.updateSettings({ agentFeedback: { mode: "auto" } });
      } else {
        yield* store.answer({ threadId, turnItemId, answer: "decline" });
      }
      expect((yield* Effect.flip(send)).reason).toBe("already_answered");
      const item = yield* (yield* Orchestrator.OrchestratorV2).getTurnItem({
        threadId,
        itemId: turnItemId,
      });
      expect(item).toMatchObject({
        type: "feedback_request",
        feedbackStatus: reason === "off" ? "cancelled" : "declined",
      });
      expect(item).not.toHaveProperty("conversationTrace");
      expect(yield* listFeedbackReports).toEqual([]);
      yield* (yield* Analytics.AnalyticsService).flush;
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer(sent)));
  },
);

it.effect.each([true, false])(
  "sends only once with conversation consent %s",
  (includeConversation) => {
    const sent: string[] = [];
    return Effect.gen(function* () {
      const { store, turnItemId } = yield* show;
      const answer = store.answer({ threadId, turnItemId, answer: "send", includeConversation });
      const results = yield* Effect.all([Effect.result(answer), Effect.result(answer)], {
        concurrency: "unbounded",
      });
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(yield* listFeedbackReports).toMatchObject([
        { sent: true, trace: includeConversation ? conversationTrace : null },
      ]);
      yield* (yield* Analytics.AnalyticsService).flush;
      expect(sent.join("").match(/agent\.feedback/g)).toHaveLength(1);
      expect(sent.join("").includes("private conversation")).toBe(includeConversation);
    }).pipe(Effect.provide(layer(sent)));
  },
);

it.effect("keeps automatic reports' freeform text local", () => {
  const sent: string[] = [];
  return Effect.gen(function* () {
    const store = yield* Store.FeedbackStore;
    yield* store.store({
      id: "automatic",
      preview,
      source: "cli",
      threadId: null,
      runId: null,
      errorCode: undefined,
      dimensions: {},
    });
    yield* (yield* Analytics.AnalyticsService).flush;
    expect(sent.join("")).toContain("agent.feedback");
    expect(sent.join("")).not.toContain("private");
  }).pipe(Effect.provide(layer(sent)));
});

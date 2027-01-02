import {
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const providerSessionId = ProviderSessionId.make("provider-session-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const appItem = (output: unknown): OrchestrationV2TurnItem => ({
  id: itemId,
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
  type: "dynamic_tool",
  toolName: "weather.get_weather",
  input: {},
  output,
});

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const mcpApps: ProviderAdapter.ProviderAdapterV2McpApps = {
  listTools: () =>
    Effect.succeed([
      { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      {
        name: "model_only",
        inputSchema: { type: "object" },
        _meta: { ui: { visibility: ["model"] } },
      },
    ]),
  callTool: ({ server, tool }) =>
    Effect.succeed({ content: [{ type: "text", text: server + "/" + tool }] }),
  readResource: () => Effect.succeed({ contents: [] }),
};
const layer = McpAppRequests.layer.pipe(
  Layer.provideMerge(McpAppModelContext.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getTurnItem: () => Effect.succeed(appItem({ cheMcpApp: app })),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (id: ThreadId) =>
          Effect.succeed({
            thread: {
              lineage:
                id === forkId
                  ? {
                      parentThreadId: threadId,
                      relationshipToParent: "fork",
                      rootThreadId: threadId,
                    }
                  : { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            },
            providerThreads: [
              { id: providerThreadId, providerSessionId } as OrchestrationV2ProviderThread,
            ],
          } as never),
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({ mcpApps } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      }),
    ),
  ),
);
const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  it.effect("allows only app-visible tools on the app's own server", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const call = (name: string) => requests.callTool({ threadId, itemId, name, arguments: {} });
      assert.deepEqual((yield* call("refresh")).content, [
        { type: "text", text: "weather/refresh" },
      ]);
      for (const name of ["model_only", "unknown"])
        assert.equal(yield* reason(call(name)), "tool-not-callable");
    }).pipe(Effect.provide(layer)),
  );
  it.effect("stores a fork's model context under the fork, and refuses unrelated threads", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT thread_id, text FROM mcp_app_model_context`, [
        { thread_id: forkId, text: "Seen from the fork" },
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

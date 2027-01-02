import {
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadTranscript,
  OrchestrationV2TurnItem,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type AuthEnvironmentScope,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
} from "@cheche/contracts";
import { expect, it } from "@effect/vitest";
import { boundedSnapshotProjection } from "@cheche/shared/orchestrationV2BoundedSnapshot";
import { restoreHistoryPageBodies } from "@cheche/shared/orchestrationV2DedupedBodies";
import { threadTranscriptHeader } from "@cheche/shared/threadTranscript";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as OrchestrationHttp from "./http.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  encodeThreadHistoryCursor,
  THREAD_HISTORY_DETACH_MIN_ROWS,
} from "./threadHistoryPaging.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

class TranscriptTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}

const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);
const decodeShellHttp = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const decodeThreadSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot),
);
const decodeBoundedSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

const now = DateTime.makeUnsafe("2026-09-29T00:00:00.000Z");
const environmentId = EnvironmentId.make("source-بيئة");
const codexDriver = ProviderDriverKind.make("codex");
const codexId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexId, model: "gpt-5.4" };
const output = "Full tool output. ".repeat(4_000);

const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: "source-thread",
  projectId: "source-project",
  title: "Source 界\nconversation",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "source-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const itemBase = {
  threadId: thread.id,
  runId: null as RunId | null,
  nodeId: null as NodeId | null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null as {
    readonly driver: ProviderDriverKind;
    readonly nativeId: string;
    readonly strength: "strong";
  } | null,
  parentItemId: null,
  status: "completed" as const,
  title: null as string | null,
  startedAt: now,
  completedAt: now as DateTime.Utc | null,
  updatedAt: now,
};

const makeCommandItem = (
  id: string,
  ordinal: number,
  overrides: {
    readonly runId?: RunId | null;
    readonly nodeId?: NodeId | null;
    readonly title?: string | null;
    readonly input?: string;
    readonly output?: string;
    readonly nativeItemRef?: typeof itemBase.nativeItemRef;
    readonly startedAt?: DateTime.Utc;
  } = {},
): OrchestrationV2TurnItem => ({
  ...itemBase,
  id: TurnItemId.make(id),
  ordinal,
  type: "command_execution",
  runId: overrides.runId ?? null,
  nodeId: overrides.nodeId ?? null,
  title: overrides.title ?? "Read notes",
  input: overrides.input ?? "cat notes.md",
  exitCode: 0,
  ...(overrides.nativeItemRef === undefined ? {} : { nativeItemRef: overrides.nativeItemRef }),
  ...(overrides.output === undefined ? {} : { output: overrides.output }),
  ...(overrides.startedAt === undefined
    ? {}
    : {
        startedAt: overrides.startedAt,
        completedAt: overrides.startedAt,
        updatedAt: overrides.startedAt,
      }),
});

const makeRun = (
  id: RunId,
  ordinal: number,
  userMessageId: MessageId,
  status: OrchestrationV2Run["status"],
  at: DateTime.Utc = now,
  rootNodeId: NodeId | null = null,
): OrchestrationV2Run => ({
  id,
  threadId: thread.id,
  ordinal,
  providerInstanceId: codexId,
  modelSelection,
  providerThreadId: null,
  userMessageId,
  rootNodeId,
  activeAttemptId: null,
  status,
  requestedAt: at,
  startedAt: at,
  completedAt: status === "running" ? null : at,
  checkpointId: null,
  contextHandoffId: null,
});

const makeMessage = (
  id: MessageId,
  role: "user" | "assistant",
  text: string,
  runId: RunId | null,
  at: DateTime.Utc = now,
): OrchestrationV2ConversationMessage => ({
  id,
  threadId: thread.id,
  runId,
  nodeId: null,
  role,
  text,
  attachments: [],
  streaming: false,
  createdBy: role === "user" ? "user" : "agent",
  creationSource: role === "user" ? "web" : "provider",
  createdAt: at,
  updatedAt: at,
});

const makeUserItem = (
  id: string,
  ordinal: number,
  runId: RunId,
  nodeId: NodeId,
  messageId: MessageId,
  text: string,
): OrchestrationV2TurnItem => ({
  ...itemBase,
  id: TurnItemId.make(id),
  ordinal,
  type: "user_message",
  runId,
  nodeId,
  createdBy: "user",
  creationSource: "web",
  messageId,
  inputIntent: "turn_start",
  text,
  attachments: [],
});

const makeAssistantItem = (
  id: string,
  ordinal: number,
  runId: RunId,
  nodeId: NodeId | null,
  messageId: MessageId,
  text: string,
  at: DateTime.Utc = now,
  nativeItemRef: typeof itemBase.nativeItemRef = null,
): OrchestrationV2TurnItem => ({
  ...itemBase,
  id: TurnItemId.make(id),
  ordinal,
  type: "assistant_message",
  runId,
  nodeId,
  nativeItemRef,
  messageId,
  text,
  streaming: false,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});

const makeSubagentRecord = (
  id: NodeId,
  prompt: string,
  result: string,
  runId: RunId | null = null,
): OrchestrationV2Subagent => ({
  id,
  threadId: thread.id,
  runId,
  parentNodeId: NodeId.make("node:root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: codexDriver,
  providerInstanceId: codexId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: { driver: codexDriver, nativeId: `native-${id}`, strength: "strong" },
  prompt,
  title: "Audit repo",
  model: null,
  status: "completed",
  result,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const itemEvent = (
  item: OrchestrationV2TurnItem,
  eventId = `item-${item.id}`,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(eventId),
  type: "turn-item.updated",
  threadId: thread.id,
  occurredAt: now,
  payload: item,
});

const items = Array.from({ length: 200 }, (_, position) =>
  makeCommandItem(`item-${position}`, position, { output: position === 0 ? output : "Done" }),
);

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      RepositoryIdentityResolver.layer,
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(Layer.mergeAll(CheProjectFileLoader.layer, WorkspacePaths.layer)),
      ),
    ),
  ),
);

const layerHttpDeps = Layer.mergeAll(HttpPlatform.layer, Etag.layerWeak, layerEnrichment).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const serveOrchestrationHttp = (
  allowed: () => boolean,
  getThreadSnapshot?: ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshot"],
) =>
  Effect.gen(function* () {
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-transcript" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false },
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        runtime,
        ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
          ),
        ),
        OrchestrationEventStore.layer,
        ProjectStore.layer,
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    );
    const eventSink = Context.get(services, EventSinkV2);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-source"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
    const routes = HttpApiBuilder.layer(TranscriptTestApi).pipe(
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            Effect.suspend(() =>
              effect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: AuthSessionId.make("test-session"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: new Set<AuthEnvironmentScope>(allowed() ? ["orchestration:read"] : []),
                }),
              ),
            ),
          ),
          Layer.succeedContext(
            getThreadSnapshot === undefined
              ? services
              : Context.add(services, ThreadManagementService.ThreadManagementService, {
                  ...Context.get(services, ThreadManagementService.ThreadManagementService),
                  getThreadSnapshot,
                }),
          ),
          layerHttpDeps,
        ),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const request = (path: string, headers?: Record<string, string>) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${path}`, {
            headers: {
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
              ...headers,
            },
          }),
        ),
      );
    const getJson = <T = unknown>(path: string) =>
      request(path).pipe(
        Effect.flatMap((response) => {
          expect(response.status).toBe(200);
          return Effect.promise(() => response.json() as Promise<T>);
        }),
      );
    return { services, eventSink, request, getJson };
  });

it.effect(
  "exports full transcript with size, dropped-field, rolled-back, scope, and 404 checks",
  () =>
    Effect.gen(function* () {
      let allowed = true;
      const { services, eventSink, request } = yield* serveOrchestrationHttp(() => allowed);
      const read = (threadId: ThreadId) =>
        request(`/api/orchestration/threads/${threadId}/transcript`);
      const readTranscriptError = Context.get(
        services,
        ThreadManagementService.ThreadManagementService,
      )
        .getThreadTranscript(thread.id)
        .pipe(
          Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
          Effect.flip,
        );

      const emptyResponse = yield* read(thread.id);
      expect(emptyResponse.status).toBe(200);
      expect(
        (yield* decodeTranscript(yield* Effect.promise(() => emptyResponse.json()))).items,
      ).toEqual([]);
      yield* eventSink.write({ events: items.map((item) => itemEvent(item, `create-${item.id}`)) });

      const response = yield* read(thread.id);
      expect(response.status).toBe(200);
      const transcript = yield* decodeTranscript(yield* Effect.promise(() => response.json()));
      expect(transcript.items).toHaveLength(200);
      expect(transcript.items[0]?.item).toMatchObject({ output });
      expect(transcript.items[0]?.visibility).toBe("local");
      expect(transcript.items[199]?.position).toBe(199);

      const emptyOutputRows = transcript.items.map((row, pos) =>
        pos === 0 ? { ...row, item: { ...row.item, output: "" } } : row,
      );
      const baseSize =
        Buffer.byteLength(threadTranscriptHeader(environmentId, transcript), "utf8") +
        emptyOutputRows.reduce(
          (size, row) => size + Buffer.byteLength(`${JSON.stringify(row)}\n`, "utf8"),
          0,
        );
      const boundaryOutput = "界" + "x".repeat(PROVIDER_SEND_TURN_MAX_FILE_BYTES - baseSize - 3);
      for (const [suffix, expectedStatus] of [
        ["", 200],
        ["x", 400],
      ] as const) {
        yield* eventSink.write({
          events: [
            itemEvent(
              { ...items[0]!, output: boundaryOutput + suffix } as OrchestrationV2TurnItem,
              `boundary-${expectedStatus}`,
            ),
          ],
        });
        const res = yield* read(thread.id);
        expect(res.status).toBe(expectedStatus);
        if (expectedStatus === 400) {
          expect(yield* readTranscriptError).toBeInstanceOf(
            ThreadManagementService.ThreadTranscriptTooLargeError,
          );
          expect(yield* Effect.promise(() => res.json())).toMatchObject({
            _tag: "EnvironmentRequestInvalidError",
            reason: "thread_transcript_too_large",
          });
        }
      }

      // Dropped legacy/deep fields never reject export; oversized dynamic_tool content checks octet_length only.
      const sql = Context.get(services, SqlClient.SqlClient);
      const commandItemId = items[0]!.id;
      const setPayload = (payload: Statement.Fragment) =>
        sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload} WHERE turn_item_id = ${commandItemId}`;
      const fill = (bytes: number) => sql`printf('%.*c', ${bytes}, 'x')`;
      yield* setPayload(
        sql`json_set(payload_json, '$.output', 'x', '$.droppedLegacyField', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)})`,
      );
      expect((yield* read(thread.id)).status).toBe(200);
      const deepField = sql`'"droppedDeepField":' || printf('%.*c', 1001, '[') || printf('%.*c', 1001, ']') || ','`;
      yield* setPayload(
        sql`replace(payload_json, '"droppedLegacyField":', ${deepField} || '"droppedLegacyField":')`,
      );
      expect((yield* read(thread.id)).status).toBe(200);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool' WHERE turn_item_id = ${commandItemId}`;
      yield* setPayload(
        sql`json_set(replace(payload_json, ${deepField}, ''), '$.type', 'dynamic_tool', '$.toolName', NULL, '$.output', json_array(json_object('type', 'text', 'text', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)})))`,
      );
      const reads: string[] = [];
      expect(
        yield* readTranscriptError.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            reads.push(statement.compile()[0]);
            return Effect.succeed(statement);
          }),
        ),
      ).toBeInstanceOf(ThreadManagementService.ThreadTranscriptTooLargeError);
      expect(reads).toEqual([expect.stringContaining("octet_length(payload_json)")]);
      expect((yield* read(thread.id)).status).toBe(400);

      // Rolled-back runs are excluded from export and cannot trigger size rejection.
      const rolledBack = makeRun(
        RunId.make("run:rolled-back"),
        1,
        MessageId.make("message:rolled-back"),
        "rolled_back",
      );
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("create-rolled-back-run"),
            type: "run.created",
            threadId: thread.id,
            occurredAt: now,
            payload: rolledBack,
          },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${rolledBack.id} WHERE turn_item_id = ${commandItemId}`;
      yield* setPayload(sql`json_set(payload_json, '$.runId', ${rolledBack.id})`);
      const withoutRolledBack = yield* read(thread.id);
      expect(withoutRolledBack.status).toBe(200);
      expect(
        (yield* decodeTranscript(yield* Effect.promise(() => withoutRolledBack.json()))).items,
      ).toHaveLength(199);

      expect((yield* read(ThreadId.make("missing"))).status).toBe(404);
      allowed = false;
      expect((yield* read(thread.id)).status).toBe(403);
    }),
);

it.effect(
  "streams full thread snapshots with 404, 500, and schema-rejection error boundaries",
  () =>
    Effect.gen(function* () {
      const { services, eventSink, request } = yield* serveOrchestrationHttp(() => true);
      yield* eventSink.write({ events: items.map((item) => itemEvent(item, `create-${item.id}`)) });
      const snapshot = yield* Context.get(
        services,
        ThreadManagementService.ThreadManagementService,
      ).getThreadSnapshot(thread.id);

      const response = yield* request(`/api/orchestration/threads/${thread.id}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      const body = decodeThreadSnapshot(yield* Effect.promise(() => response.json()));
      expect(body.snapshotSequence).toBe(snapshot.snapshotSequence);
      expect(body.projection.turnItems).toHaveLength(snapshot.projection.turnItems.length);

      const missing = yield* request("/api/orchestration/threads/missing");
      expect(missing.status).toBe(404);
      expect(yield* Effect.promise(() => missing.json())).toMatchObject({
        _tag: "EnvironmentResourceNotFoundError",
        reason: "thread_not_found",
      });

      const failing = yield* serveOrchestrationHttp(
        () => true,
        (threadId) =>
          Effect.fail(new OrchestratorProjectionError({ threadId, cause: new Error("disk I/O") })),
      );
      const failed = yield* failing.request(`/api/orchestration/threads/${thread.id}`);
      expect(failed.status).toBe(500);
      expect(yield* Effect.promise(() => failed.json())).toMatchObject({
        _tag: "EnvironmentInternalError",
        reason: "orchestration_thread_snapshot_failed",
      });

      const [first, ...rest] = snapshot.projection.turnItems;
      const unencodable = yield* serveOrchestrationHttp(
        () => true,
        () =>
          Effect.succeed({
            ...snapshot,
            projection: {
              ...snapshot.projection,
              turnItems: [
                { ...first!, status: "unknown" } as unknown as OrchestrationV2TurnItem,
                ...rest,
              ],
            },
          }),
      );
      const rejected = yield* unencodable.request(`/api/orchestration/threads/${thread.id}`);
      expect(rejected.status).toBe(500);
      expect(yield* Effect.promise(() => rejected.text())).toBe("");
    }),
);

it.effect("gates omitted settled rows, resumeFrom, and compact shell wire encoding", () =>
  Effect.gen(function* () {
    const { eventSink, request, getJson } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: Array.from({ length: 26 }, (_, index) => {
        const id = ThreadId.make(`settled-${index}`);
        return {
          id: EventId.make(`create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            id,
            lineage: { ...thread.lineage, rootThreadId: id },
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe(Date.UTC(2026, 8, 1 + index)),
          },
        };
      }),
    });
    type ShellPayload = {
      readonly snapshotSequence: number;
      readonly projectIdentities?: string;
      readonly threads: ReadonlyArray<{ readonly id: string }>;
      readonly olderSettled?: { readonly counts: ReadonlyArray<unknown> };
    };
    const full = yield* getJson<ShellPayload>("/api/orchestration/shell");
    expect(full.threads).toHaveLength(27);
    expect(full.olderSettled).toBeUndefined();
    expect(full.projectIdentities).toBeTypeOf("string");

    const cut = yield* getJson<ShellPayload>("/api/orchestration/shell?omitOlderSettled=1");
    expect(cut.threads.map((r) => r.id).toSorted()).toEqual(
      [thread.id, ...Array.from({ length: 25 }, (_, i) => `settled-${i + 1}`)].toSorted(),
    );
    expect(cut.olderSettled?.counts).toEqual([{ projectId: thread.projectId, count: 1 }]);

    expect(yield* getJson(`/api/orchestration/shell?resumeFrom=${full.snapshotSequence}`)).toEqual({
      resumable: true,
    });
    expect(
      yield* getJson(`/api/orchestration/shell?resumeFrom=${full.snapshotSequence - 1}`),
    ).toEqual({ resumable: true });
    for (const cursor of [full.snapshotSequence + 1, "x"]) {
      expect(
        (yield* getJson<ShellPayload>(
          `/api/orchestration/shell?omitOlderSettled=1&resumeFrom=${cursor}`,
        )).threads,
      ).toHaveLength(26);
    }

    const plainRes = yield* request("/api/orchestration/shell?omitOlderSettled=1");
    const compactRes = yield* request(
      "/api/orchestration/shell?omitOlderSettled=1&compactShell=1&compactIds=1",
    );
    const rawPlain = yield* Effect.promise(() => plainRes.text());
    const rawCompact = yield* Effect.promise(() => compactRes.text());
    const plainJson = JSON.parse(rawPlain) as Record<string, unknown>;
    const compactJson = JSON.parse(rawCompact) as Record<string, unknown>;
    expect(plainJson.compactShell).toBeUndefined();
    expect(plainJson.ids).toBeUndefined();
    expect(compactJson.compactShell).toBe(true);
    expect(Array.isArray(compactJson.ids)).toBe(true);
    expect(rawCompact.length).toBeLessThanOrEqual(rawPlain.length * 0.4);
    expect(yield* decodeShellHttp(compactJson)).toEqual(yield* decodeShellHttp(plainJson));
  }),
);

it.effect("returns weak ETag and 304 for unchanged bounded snapshots and gates auth first", () =>
  Effect.gen(function* () {
    let allowed = true;
    const { eventSink, request } = yield* serveOrchestrationHttp(() => allowed);
    yield* eventSink.write({
      events: items.slice(0, 3).map((item) => itemEvent(item, `bounded-${item.id}`)),
    });
    const query = "?compactTurnItems=1&dedupeBodies=1&compactIds=1";
    const initial = yield* request(`/api/orchestration/threads/${thread.id}/bounded${query}`);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("content-type")).toBe("application/json");
    expect(initial.headers.get("cache-control")).toBe("private, no-cache");
    const etag = initial.headers.get("etag");
    expect(etag).toMatch(/^W\/"tbs-[0-9a-f]{32}"$/);
    const initialRaw = yield* Effect.promise(() => initial.json());
    expect(initialRaw).toHaveProperty("ids");
    const initialBody = decodeBoundedSnapshot(initialRaw);
    expect(initialBody.turnItemsOmitLocalVisible).toBe(true);
    expect(initialBody.projection.visibleTurnItems).toHaveLength(3);

    for (const ifNoneMatch of [etag!, etag!.replace(/^W\//, ""), `"other", ${etag!}`, "*"]) {
      const unchanged = yield* request(`/api/orchestration/threads/${thread.id}/bounded${query}`, {
        "if-none-match": ifNoneMatch,
      });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("etag")).toBe(etag);
      expect(unchanged.headers.get("cache-control")).toBe("private, no-cache");
      expect(unchanged.headers.get("vary")).toBe("Accept-Encoding");
      expect(yield* Effect.promise(() => unchanged.text())).toBe("");
    }
    const diffFlags = yield* request(
      `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1`,
      { "if-none-match": etag! },
    );
    expect(diffFlags.status).toBe(200);
    expect(diffFlags.headers.get("etag")).not.toBe(etag);

    yield* eventSink.write({ events: [itemEvent(items[3]!, "bounded-next")] });
    const updated = yield* request(`/api/orchestration/threads/${thread.id}/bounded${query}`, {
      "if-none-match": etag!,
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    expect(
      decodeBoundedSnapshot(yield* Effect.promise(() => updated.json())).snapshotSequence,
    ).toBeGreaterThan(initialBody.snapshotSequence);
    allowed = false;
    expect(
      (yield* request(`/api/orchestration/threads/${thread.id}/bounded${query}`, {
        "if-none-match": updated.headers.get("etag")!,
      })).status,
    ).toBe(403);
  }),
);

it.effect("compacts item bodies only when opted in and serves full detail on getTurnItem", () =>
  Effect.gen(function* () {
    const { services, eventSink, getJson } = yield* serveOrchestrationHttp(() => true);
    const fullReasoning = "Detailed settled reasoning trace across paragraphs.\n".repeat(12);
    const fullPrompt = "Deeply inspect all subagent findings in the repo. ".repeat(14);
    const fullResult = "Subagent completed inspection with detailed notes. ".repeat(14);
    const files = [
      { path: "src/one.ts", kind: "modified", additions: 14, deletions: 3 },
      { path: "src/two.ts", kind: "added", additions: 21, deletions: 0 },
    ];
    const oldSubId = NodeId.make("node:old-subagent");
    const newSubId = NodeId.make("node:new-subagent");
    const newCpId = CheckpointId.make("checkpoint:new");
    const scopeId = CheckpointScopeId.make("scope:http-compact");
    const subItem = (id: string, ordinal: number, subagentId: NodeId): OrchestrationV2TurnItem => ({
      ...itemBase,
      id: TurnItemId.make(id),
      ordinal,
      type: "subagent",
      subagentId,
      origin: "app_owned",
      driver: codexDriver,
      providerInstanceId: codexId,
      childThreadId: null,
      title: "Audit repo",
      prompt: fullPrompt,
      result: fullResult,
    });
    const cpItem = (
      id: string,
      ordinal: number,
      checkpointId: CheckpointId,
    ): OrchestrationV2TurnItem => ({
      ...itemBase,
      id: TurnItemId.make(id),
      ordinal,
      type: "checkpoint",
      checkpointId,
      scopeId,
      files,
    });
    const reasoning = (id: string, ordinal: number, running = false): OrchestrationV2TurnItem => ({
      ...itemBase,
      id: TurnItemId.make(id),
      ordinal,
      type: "reasoning",
      status: running ? "running" : "completed",
      completedAt: running ? null : now,
      text: fullReasoning,
      streaming: running,
    });
    const recentReasoning = reasoning("recent-reasoning", 100);
    const liveReasoning = reasoning("live-reasoning", 101, true);
    const recentSub = subItem("recent-subagent", 102, newSubId);
    const recentCp = cpItem("recent-checkpoint", 103, newCpId);
    const oldReasoning = reasoning("old-reasoning", 1);
    const oldSub = subItem("old-subagent", 2, oldSubId);
    const oldCp = cpItem("old-checkpoint", 3, CheckpointId.make("checkpoint:old"));

    yield* eventSink.write({
      events: [
        {
          id: EventId.make("sub-old"),
          type: "subagent.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: makeSubagentRecord(oldSubId, fullPrompt, fullResult),
        },
        {
          id: EventId.make("sub-new"),
          type: "subagent.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: makeSubagentRecord(newSubId, fullPrompt, fullResult),
        },
        {
          id: EventId.make("cp-new"),
          type: "checkpoint.captured",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            id: newCpId,
            threadId: thread.id,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node:root"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            ref: CheckpointRef.make("refs/che/checkpoints/new"),
            status: "ready",
            files,
            capturedAt: now,
          },
        },
        ...[
          oldReasoning,
          oldSub,
          oldCp,
          ...Array.from({ length: 80 }, (_, i) =>
            makeCommandItem(`filler-${i}`, 10 + i, {
              title: `Command ${i}`,
              input: `echo ${i}`,
              output: "ok",
            }),
          ),
          recentReasoning,
          liveReasoning,
          recentSub,
          recentCp,
        ].map((item) => itemEvent(item)),
      ],
    });

    const legacy = decodeBoundedSnapshot(
      yield* getJson(`/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1`),
    );
    const compact = decodeBoundedSnapshot(
      yield* getJson(
        `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&compactItemBodies=1`,
      ),
    );
    const findVisible = (snap: typeof legacy, id: TurnItemId) =>
      snap.projection.visibleTurnItems.find((r) => r.item.id === id)?.item;
    expect(findVisible(legacy, recentReasoning.id)).toMatchObject({ text: fullReasoning });
    expect("textOmitted" in (findVisible(legacy, recentReasoning.id) ?? {})).toBe(false);
    expect(findVisible(compact, recentReasoning.id)).toMatchObject({ textOmitted: true });
    expect(findVisible(compact, liveReasoning.id)).toMatchObject({ text: fullReasoning });
    expect(findVisible(compact, recentSub.id)).toMatchObject({
      prompt: "",
      promptOmitted: true,
      resultOmitted: true,
    });
    expect(findVisible(compact, recentCp.id)).toMatchObject({
      files: [],
      filesOmitted: true,
      filesTotal: { count: 2, additions: 35, deletions: 3 },
    });
    expect(compact.projection.checkpoints[0]?.files).toEqual(files);

    const cursor = encodeURIComponent(compact.historyCursor!);
    const legacyPage = decodeHistoryPage(
      yield* getJson(`/api/orchestration/threads/${thread.id}/history?cursor=${cursor}`),
    );
    const compactPage = decodeHistoryPage(
      yield* getJson(
        `/api/orchestration/threads/${thread.id}/history?cursor=${cursor}&compactItemBodies=1`,
      ),
    );
    const findPage = (page: typeof legacyPage, id: TurnItemId) =>
      page.items.find((r) => r.item.id === id)?.item;
    expect(findPage(legacyPage, oldReasoning.id)).toMatchObject({ text: fullReasoning });
    expect(findPage(compactPage, oldReasoning.id)).toMatchObject({ textOmitted: true });
    expect(findPage(compactPage, oldSub.id)).toMatchObject({
      prompt: "",
      promptOmitted: true,
      resultOmitted: true,
    });
    expect(findPage(compactPage, oldCp.id)).toMatchObject({
      files: [],
      filesOmitted: true,
      filesTotal: { count: 2, additions: 35, deletions: 3 },
    });

    const tm = Context.get(services, ThreadManagementService.ThreadManagementService);
    expect(
      (yield* tm.getTurnItem({ threadId: thread.id, itemId: recentReasoning.id })).item,
    ).toMatchObject({ text: fullReasoning });
    expect(
      (yield* tm.getTurnItem({ threadId: thread.id, itemId: recentSub.id })).item,
    ).toMatchObject({ prompt: fullPrompt, result: fullResult });
    expect(
      (yield* tm.getTurnItem({ threadId: thread.id, itemId: recentCp.id })).item,
    ).toMatchObject({ files });
  }),
);

it.effect(
  "prunes off-window running messages only when opted in while preserving pending task refs",
  () =>
    Effect.gen(function* () {
      const { eventSink, request } = yield* serveOrchestrationHttp(() => true);
      const runId = RunId.make("run-compact");
      const settledTaskRunId = RunId.make("run-bg-task");
      const bgUserMsgId = MessageId.make("msg-bg-task-user");
      const bgAsstMsgId = MessageId.make("msg-bg-task-assistant");
      const userMsgId = MessageId.make("msg-compact-user");
      const subId = NodeId.make("sub-compact");
      const earlier = DateTime.makeUnsafe("2026-09-28T23:59:00.000Z");
      const subRecord = makeSubagentRecord(
        subId,
        "Prompt ".repeat(400),
        "Result ".repeat(500),
        runId,
      );
      const bgRef = { driver: codexDriver, nativeId: "bg_task_1", strength: "strong" as const };
      const offWindow = Array.from({ length: 20 }, (_, i) => {
        const msgId = MessageId.make(`msg-early-${i}`);
        const at = DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, i + 1));
        const text = `Early assistant step ${i}: ${"x".repeat(400)}`;
        return {
          message: makeMessage(msgId, "assistant", text, runId, at),
          item: makeAssistantItem(`item-early-${i}`, i + 1, runId, null, msgId, text, at),
        };
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("ev-settled-run"),
            type: "run.created",
            threadId: thread.id,
            occurredAt: earlier,
            payload: makeRun(settledTaskRunId, 1, bgUserMsgId, "completed", earlier),
          },
          {
            id: EventId.make("ev-bg-user"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: earlier,
            payload: makeMessage(
              bgUserMsgId,
              "user",
              "Start background tail",
              settledTaskRunId,
              earlier,
            ),
          },
          {
            id: EventId.make("ev-bg-asst"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: earlier,
            payload: makeMessage(
              bgAsstMsgId,
              "assistant",
              "Started tail.",
              settledTaskRunId,
              DateTime.makeUnsafe("2026-09-28T23:59:10.000Z"),
            ),
          },
          itemEvent(
            makeCommandItem("item-bg-task-1", 0, {
              runId: settledTaskRunId,
              title: "tail -f dev.log",
              input: "tail -f dev.log",
              nativeItemRef: bgRef,
              startedAt: earlier,
            }),
            "ev-bg-cmd",
          ),
          {
            id: EventId.make("ev-run"),
            type: "run.created",
            threadId: thread.id,
            occurredAt: now,
            payload: makeRun(runId, 2, userMsgId, "running"),
          },
          {
            id: EventId.make("ev-pt"),
            type: "provider-thread.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: {
              id: ProviderThreadId.make("pt-active"),
              driver: codexDriver,
              providerInstanceId: codexId,
              providerSessionId: null,
              appThreadId: thread.id,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 2,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [
                {
                  kind: "command",
                  taskId: "bg_task_1",
                  description: "tail -f dev.log",
                  runId: settledTaskRunId,
                },
              ],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt: earlier,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev-user"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: makeMessage(userMsgId, "user", "Run a long turn", runId),
          },
          {
            id: EventId.make("ev-sub"),
            type: "subagent.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: subRecord,
          },
          ...offWindow.flatMap(({ message, item }, i) => [
            {
              id: EventId.make(`ev-m-${i}`),
              type: "message.updated" as const,
              threadId: thread.id,
              occurredAt: now,
              payload: message,
            },
            itemEvent(item, `ev-i-${i}`),
          ]),
          itemEvent(
            {
              ...itemBase,
              id: TurnItemId.make("item-sub-compact"),
              runId,
              ordinal: 21,
              title: "Inspect history",
              type: "subagent",
              subagentId: subId,
              origin: "app_owned",
              driver: codexDriver,
              providerInstanceId: codexId,
              childThreadId: null,
              prompt: subRecord.prompt,
              result: subRecord.result,
            },
            "ev-sub-item",
          ),
          ...Array.from({ length: 85 }, (_, i) =>
            itemEvent(
              makeCommandItem(`item-tail-${i}`, 30 + i, { runId, input: `echo ${i}` }),
              `ev-tail-${i}`,
            ),
          ),
        ],
      });
      const readTextJson = (path: string) =>
        request(path).pipe(
          Effect.flatMap((res) => {
            expect(res.status).toBe(200);
            return Effect.promise(async () => {
              const text = await res.text();
              return { text, json: JSON.parse(text) as Record<string, unknown> };
            });
          }),
        );
      const legacy = yield* readTextJson(
        `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&dedupeBodies=1&compactIds=1`,
      );
      const pruned = yield* readTextJson(
        `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&dedupeBodies=1&compactIds=1&pruneOffWindowMessages=1`,
      );
      expect(pruned.json).not.toHaveProperty("cw");
      expect(Array.isArray(pruned.json.ids)).toBe(true);
      expect(pruned.text.length).toBeLessThan(legacy.text.length);
      const decodedLegacy = decodeBoundedSnapshot(legacy.json);
      const decodedPruned = decodeBoundedSnapshot(pruned.json);
      expect(decodedLegacy.projection.messages.length).toBe(21);
      expect(decodedPruned.projection.messages.map((m) => m.id)).toEqual([
        bgUserMsgId,
        bgAsstMsgId,
        userMsgId,
        MessageId.make("msg-early-19"),
      ]);
      expect(boundedSnapshotProjection(decodedPruned).visibleTurnItems).toHaveLength(
        decodedLegacy.projection.visibleTurnItems.length,
      );
      const history = decodeHistoryPage(
        (yield* readTextJson(
          `/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(decodedPruned.historyCursor!)}&compactIds=1`,
        )).json,
      );
      expect(
        history.items.find((r) => r.sourceItemId === "item-bg-task-1")?.item.nativeItemRef,
      ).toEqual(bgRef);
      const historySub = history.items.find((r) => r.item.type === "subagent")?.item;
      expect(historySub?.type === "subagent" && historySub.prompt).toBe(subRecord.prompt);
    }),
);

it.effect(
  "gates turn deferral behind deferWork=1&deferTurns=1 across inline and detached history",
  () =>
    Effect.gen(function* () {
      const { eventSink, getJson } = yield* serveOrchestrationHttp(() => true);
      const runId = RunId.make("run:compat-turn");
      const nodeId = NodeId.make("node:compat-turn");
      const promptMsgId = MessageId.make("msg:compat-prompt");
      const midMsgId = MessageId.make("msg:compat-mid");
      const finalMsgId = MessageId.make("msg:compat-final");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("compat-run"),
            type: "run.created",
            threadId: thread.id,
            runId,
            nodeId,
            driver: codexDriver,
            providerInstanceId: codexId,
            occurredAt: now,
            payload: makeRun(runId, 1, promptMsgId, "completed", now, nodeId),
          },
          itemEvent(makeUserItem("item:compat:u", 1, runId, nodeId, promptMsgId, "Do work")),
          ...Array.from({ length: 80 }, (_, i) =>
            itemEvent(
              makeCommandItem(`item:compat:wa:${i}`, 2 + i, {
                runId,
                nodeId,
                title: `step ${i}`,
                input: `echo ${i}`,
                output: "ok",
              }),
            ),
          ),
          {
            id: EventId.make("compat-mid-msg"),
            type: "message.updated",
            threadId: thread.id,
            runId,
            nodeId,
            driver: codexDriver,
            providerInstanceId: codexId,
            occurredAt: now,
            payload: makeMessage(midMsgId, "assistant", "Mid-turn progress update", runId),
          },
          itemEvent(
            makeAssistantItem(
              "item:compat:mid",
              82,
              runId,
              nodeId,
              midMsgId,
              "Mid-turn progress update",
            ),
          ),
          ...Array.from({ length: 80 }, (_, i) =>
            itemEvent(
              makeCommandItem(`item:compat:wb:${i}`, 83 + i, {
                runId,
                nodeId,
                title: `step b ${i}`,
                input: `echo b ${i}`,
                output: "ok",
              }),
            ),
          ),
          itemEvent(
            makeAssistantItem("item:compat:final", 163, runId, nodeId, finalMsgId, "All done."),
          ),
        ],
      });

      type DeferredView = {
        readonly detached?: true;
        readonly items?: ReadonlyArray<{
          readonly sourceItemId: string;
          readonly item: {
            readonly runId?: string | null;
            readonly deferredWork?: { readonly cursor: string; readonly deferredTurn?: true };
          };
        }>;
        readonly projection?: {
          readonly visibleTurnItems: ReadonlyArray<{
            readonly sourceItemId: string;
            readonly item: {
              readonly deferredWork?: { readonly cursor: string; readonly deferredTurn?: true };
            };
          }>;
        };
      };
      const bounded = (query: string) =>
        getJson<DeferredView>(`/api/orchestration/threads/${thread.id}/bounded${query}`);
      const workOnly = yield* bounded("?deferWork=1");
      expect(
        workOnly.projection!.visibleTurnItems.some((r) => r.sourceItemId === "item:compat:mid"),
      ).toBe(true);
      expect(
        workOnly.projection!.visibleTurnItems.find((r) => r.item.deferredWork !== undefined)?.item
          .deferredWork?.deferredTurn,
      ).toBeUndefined();

      const turnDefer = yield* bounded("?deferWork=1&deferTurns=1");
      expect(
        turnDefer.projection!.visibleTurnItems.some((r) => r.sourceItemId === "item:compat:mid"),
      ).toBe(false);
      const anchor = turnDefer.projection!.visibleTurnItems.find(
        (r) => r.item.deferredWork !== undefined,
      )!;
      expect(anchor.item.deferredWork?.deferredTurn).toBe(true);

      const dedupedWork = decodeHistoryPage(
        yield* getJson(
          `/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(anchor.item.deferredWork!.cursor)}&view=work&throughEntryId=${encodeURIComponent(anchor.sourceItemId)}&dedupeBodies=1`,
        ),
      );
      expect(dedupedWork.deferredTurn).toBe(true);
      const dedupedMid = dedupedWork.items.find((r) => r.sourceItemId === "item:compat:mid")?.item;
      expect(dedupedMid?.type === "assistant_message" && dedupedMid.textOmitted).toBe(true);
      expect(
        restoreHistoryPageBodies(dedupedWork).items.find(
          (r) => r.sourceItemId === "item:compat:mid",
        )?.item,
      ).toMatchObject({ text: "Mid-turn progress update" });

      const legacyWork = decodeHistoryPage(
        yield* getJson(
          `/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(anchor.item.deferredWork!.cursor)}&view=work&throughEntryId=${encodeURIComponent(anchor.sourceItemId)}`,
        ),
      );
      expect(
        legacyWork.items.find((r) => r.sourceItemId === "item:compat:mid")?.item,
      ).toMatchObject({ text: "Mid-turn progress update" });
      expect(
        (yield* bounded("?deferTurns=1")).projection!.visibleTurnItems.some(
          (r) => r.item.deferredWork !== undefined,
        ),
      ).toBe(false);

      const historyCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: thread.id,
        sourceItemId: "item:compat:final",
        position: 162,
        ordinal: 163,
      });
      const historyPage = (query: string, cursor = historyCursor) =>
        getJson<DeferredView>(
          `/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(cursor)}${query}`,
        );
      for (const extra of ["", "&detach=1"]) {
        const conv = yield* historyPage(`&view=conversation&deferWork=1&deferTurns=1${extra}`);
        expect(conv.items!.some((r) => r.sourceItemId === "item:compat:mid")).toBe(true);
        expect(conv.items!.some((r) => r.item.deferredWork !== undefined)).toBe(false);
        const act = yield* historyPage(`&deferWork=1&deferTurns=1${extra}`);
        expect(act.items!.some((r) => r.sourceItemId === "item:compat:mid")).toBe(false);
        expect(
          act.items!.find((r) => r.item.deferredWork !== undefined)?.item.deferredWork
            ?.deferredTurn,
        ).toBe(true);
      }

      // Detached conversation history past THREAD_HISTORY_DETACH_MIN_ROWS must stay work-only.
      const tailRunId = RunId.make("run:compat-detached-tail");
      const tailNodeId = NodeId.make("node:compat-detached-tail");
      const tailPromptId = MessageId.make("msg:compat-detached-tail-prompt");
      const gap = THREAD_HISTORY_DETACH_MIN_ROWS + 20;
      const baseOrd = 164;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("compat-tail-run"),
            type: "run.created",
            threadId: thread.id,
            runId: tailRunId,
            nodeId: tailNodeId,
            driver: codexDriver,
            providerInstanceId: codexId,
            occurredAt: now,
            payload: makeRun(tailRunId, 2, tailPromptId, "completed", now, tailNodeId),
          },
          itemEvent(
            makeUserItem(
              "item:compat:tail-u",
              baseOrd,
              tailRunId,
              tailNodeId,
              tailPromptId,
              "Later work",
            ),
          ),
          ...Array.from({ length: gap }, (_, i) =>
            itemEvent(
              makeCommandItem(`item:compat:tail-w:${i}`, baseOrd + 1 + i, {
                runId: tailRunId,
                nodeId: tailNodeId,
                input: `echo later ${i}`,
                output: "ok",
              }),
            ),
          ),
          itemEvent(
            makeAssistantItem(
              "item:compat:tail-final",
              baseOrd + 1 + gap,
              tailRunId,
              tailNodeId,
              MessageId.make("msg:compat-detached-tail-final"),
              "Later done.",
            ),
          ),
        ],
      });
      const detachedCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: thread.id,
        sourceItemId: "item:compat:tail-final",
        position: baseOrd + gap,
        ordinal: baseOrd + 1 + gap,
      });
      const detachedQuery = `&deferWork=1&deferTurns=1&detach=1&throughEntryId=${encodeURIComponent(tailPromptId)}`;
      const detachedConv = yield* historyPage(`&view=conversation${detachedQuery}`, detachedCursor);
      expect(detachedConv.detached).toBe(true);
      expect(detachedConv.items!.some((r) => r.sourceItemId === "item:compat:mid")).toBe(true);
      expect(detachedConv.items!.some((r) => r.item.deferredWork !== undefined)).toBe(false);
      const detachedAct = yield* historyPage(detachedQuery, detachedCursor);
      expect(detachedAct.detached).toBe(true);
      expect(detachedAct.items!.some((r) => r.sourceItemId === "item:compat:mid")).toBe(false);
      expect(
        detachedAct.items!.find((r) => r.item.runId === runId && r.item.deferredWork !== undefined)
          ?.item.deferredWork?.deferredTurn,
      ).toBe(true);
    }),
);

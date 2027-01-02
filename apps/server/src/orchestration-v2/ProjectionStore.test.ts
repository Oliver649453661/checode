import * as NodeSqlite from "node:sqlite";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  isLiveSubagentShell,
  isListedThreadLineage,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2TurnItem,
  type ThreadPullRequestLink,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  HANDOFF_COMMAND_OUTPUT_CHARS,
  limitCommandOutput,
} from "@cheche/provider-core/server/handoffBudget";
import { projectThreadAwarenessV2 } from "@cheche/shared/agentAwareness";
import { MCP_APP_OUTPUT_KEY } from "@cheche/shared/mcpApp";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makeMessage,
  makeNode,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../persistence/testkit/PersistenceFixtures.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import {
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
} from "./threadHistoryPaging.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 exposes stat("vmStep"); @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

type Ev<T extends OrchestrationV2DomainEvent["type"]> = Extract<
  OrchestrationV2DomainEvent,
  { readonly type: T }
>["payload"];
type ThreadEvType =
  | "thread.archived"
  | "thread.unarchived"
  | "thread.deleted"
  | "thread.visited"
  | "thread.marked-unread"
  | "thread.active-reordered"
  | "thread.pinned"
  | "thread.unpinned"
  | "thread.settled"
  | "thread.pull-request-synced";
type Compiled = readonly [string, ReadonlyArray<unknown>];
type ItemInput = Parameters<typeof makeTurnItem>[3];
type UserItem = Extract<ItemInput, { readonly type: "user_message" }>;
type AsstItem = Extract<ItemInput, { readonly type: "assistant_message" }>;
type CmdItem = Extract<ItemInput, { readonly type: "command_execution" }>;
type RunEvType = "run.created" | "run.updated";
type ImgAtt = {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
};

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const T = (id: string) => ThreadId.make(id);
const R = (id: string) => RunId.make(id);
const N = (id: string) => NodeId.make(id);
const M = (id: string) => MessageId.make(id);
const I = (id: string) => TurnItemId.make(id);
const P = (id: string) => ProjectId.make(id);
const PT = (id: string) => ProviderThreadId.make(id);
const PV = (id: string) => ProviderTurnId.make(id);
const PS = (id: string) => ProviderSessionId.make(id);
const A = (id: string) => RunAttemptId.make(id);
const E = (id: string) => EventId.make(id);
const RR = (id: string) => RuntimeRequestId.make(id);
const CP = (id: string) => CheckpointId.make(id);
const CS = (id: string) => CheckpointScopeId.make(id);
const CH = (id: string) => ContextHandoffId.make(id);
const CT = (id: string) => ContextTransferId.make(id);
const EV = (id: string) => EnvironmentId.make(id);
const cur = (
  sourceThreadId: ThreadId,
  sourceItemId: string,
  position: number,
  extra: Partial<Parameters<typeof encodeThreadHistoryCursor>[0]> = {},
) =>
  encodeThreadHistoryCursor({
    snapshotSequence: 0,
    sourceThreadId,
    sourceItemId,
    position,
    ...extra,
  });
const uFields = (
  runId: RunId | null,
  ordinal: number,
  messageId: MessageId,
  text: string,
  ov: Partial<UserItem> = {},
): ItemInput => ({
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  inputIntent: "turn_start",
  attachments: [],
  runId,
  ordinal,
  messageId,
  text,
  ...ov,
});
const aFields = (
  runId: RunId | null,
  ordinal: number,
  messageId: MessageId,
  text: string,
  ov: Partial<AsstItem> = {},
): ItemInput => ({
  type: "assistant_message",
  streaming: false,
  runId,
  ordinal,
  messageId,
  text,
  ...ov,
});
const cFields = (
  runId: RunId | null,
  ordinal: number,
  input = "echo",
  ov: Partial<CmdItem> = {},
): ItemInput => ({
  type: "command_execution",
  output: "ok",
  exitCode: 0,
  runId,
  ordinal,
  input,
  ...ov,
});
const ordsFrom = (first: number, len: number) => Array.from({ length: len }, (_, i) => first + i);
const ids = (xs: ReadonlyArray<{ readonly id: string }>) => xs.map((x) => x.id);
const sids = (xs: ReadonlyArray<{ readonly sourceItemId: string }>) =>
  xs.map((x) => x.sourceItemId);
const ordsOf = (xs: ReadonlyArray<{ readonly ordinal: number }>) => xs.map((x) => x.ordinal);
const hasAll = (set: ReadonlySet<string>, xs: ReadonlyArray<string>, exp = true) => {
  for (const x of xs) assert.equal(set.has(x), exp, x);
};
const sFields = (
  runId: RunId | null,
  nodeId: NodeId,
  subagentId: NodeId,
  ordinal: number,
  ov: Partial<Extract<ItemInput, { readonly type: "subagent" }>> = {},
): ItemInput => ({
  type: "subagent",
  origin: "app_owned",
  driver,
  providerInstanceId,
  childThreadId: null,
  prompt: "Do the work",
  result: null,
  runId,
  nodeId,
  subagentId,
  ordinal,
  ...ov,
});
const errFields = (
  runId: RunId,
  nodeId: NodeId | null,
  ordinal: number,
  failure: Extract<ItemInput, { readonly type: "error" }>["failure"],
  title?: string,
): ItemInput => ({
  type: "error",
  runId,
  nodeId,
  ordinal,
  status: "failed",
  failure,
  ...(title === undefined ? {} : { title }),
});
const withCopy = <A1>(name: string, fn: (copy: NodeSqlite.DatabaseSync) => Effect.Effect<A1>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const path = `file:/${name}?vfs=memdb`;
    using copy = new NodeSqlite.DatabaseSync(path);
    yield* sql`VACUUM INTO ${path}`;
    return yield* fn(copy);
  });
const vmSteps = (copy: NodeSqlite.DatabaseSync, stmts: ReadonlyArray<Compiled>) =>
  stmts.reduce((sum, [q, p]) => {
    const stmt = copy.prepare(q);
    stmt.all(...(p as ReadonlyArray<NodeSqlite.SQLInputValue>));
    return sum + stmt.stat("vmStep");
  }, 0);
const assertStepRatio = (
  copy: NodeSqlite.DatabaseSync,
  stmts: ReadonlyArray<Compiled>,
  deleteSql: string,
  ratio = 1.1,
) => {
  const full = vmSteps(copy, stmts);
  assert.isAbove(full, 0);
  copy.exec(deleteSql);
  assert.isAtMost(full, vmSteps(copy, stmts) * ratio);
};
const applyEv = (event: OrchestrationV2DomainEvent) =>
  ProjectionStore.ProjectionStoreV2.pipe(Effect.flatMap((store) => store.apply(event)));
const traceSql = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction")
            parent = Option.getOrUndefined(parent.parent);
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};
const compileRec = () => {
  const compiled: Array<Compiled> = [];
  const provide = <A1, E1, R1>(effect: Effect.Effect<A1, E1, R1>) =>
    effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        compiled.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
  return { compiled, provide };
};
const planOf = Effect.fnUntraced(function* (
  statement: string | undefined,
  params?: ReadonlyArray<unknown>,
) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* params === undefined
    ? sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
    : sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, params);
  return rows.map((row) => row.detail);
});
const assertPlan = Effect.fnUntraced(function* (
  statement: string | undefined,
  needles: ReadonlyArray<string>,
  params?: ReadonlyArray<unknown>,
) {
  const plan = (yield* planOf(statement, params)).join("\n");
  for (const needle of needles) assert.include(plan, needle, plan);
  return plan;
});
const assertMsgOrdIdx = Effect.fnUntraced(function* (
  statement: string | undefined,
  keys: ReadonlyArray<string>,
) {
  const plan = yield* planOf(statement);
  const search = plan.find((d) =>
    d.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
  );
  assert.isDefined(search, plan.join("\n"));
  for (const k of keys) assert.include(search, k);
  assert.isFalse(
    plan.some((d) => d.includes("TEMP B-TREE")),
    plan.join("\n"),
  );
});
const assertPrunedPlan = Effect.fnUntraced(function* (statements: ReadonlyArray<string>) {
  const query = statements.find(
    (s) =>
      s.includes("orchestration_v2_projection_messages_latest_user_idx") &&
      s.includes("orchestration_v2_projection_messages_run_idx"),
  );
  assert.isDefined(query);
  assert.notInclude(query, "$.workflowScript");
  assert.notInclude(query, "orchestration_v2_projection_messages_delegated_task_idx");
  assert.isAtMost((query.match(/\bUNION\b/g) ?? []).length + 1, 7);
  const plan = yield* planOf(query);
  const count = (re: RegExp) => plan.filter((d) => re.test(d)).length;
  for (const [re, n] of [
    [/^SEARCH message USING INDEX sqlite_autoindex_orchestration_v2_projection_messages_1\b/, 3],
    [/^SEARCH run USING INDEX \w+ \(run_id=\?\)/, 1],
    [/^SEARCH message USING INDEX orchestration_v2_projection_messages_latest_user_idx\b/, 1],
    [/^SEARCH (?:message|candidate) USING INDEX orchestration_v2_projection_messages_run_idx\b/, 2],
  ] as const)
    assert.equal(count(re), n);
  assert.isFalse(
    plan.some(
      (d) =>
        d.includes("orchestration_v2_projection_messages_delegated_task_idx") ||
        d.includes("orchestration_v2_projection_messages_thread_created_idx"),
    ),
  );
  for (const d of plan)
    if (/\bSCAN\b/.test(d))
      assert.match(
        d,
        /^SCAN (?:(?:wanted|extra_run|active_run|target_run) VIRTUAL TABLE INDEX\b|\(subquery-\d+\)$|SUBQUERY \d+$)/,
      );
});
const assertShellIdx = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snap = yield* store.getShellSnapshot();
  const index = yield* store.listActiveShellIndex();
  const { tracer, statements, queryTransactions } = traceSql();
  const activity = yield* store.getAgentAwarenessSnapshot().pipe(Effect.withTracer(tracer));
  const aw = (thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"]) =>
    projectThreadAwarenessV2({ environmentId: EV("test"), project: { title: "Test" }, thread });
  const listed = snap.threads.filter((t) => isListedThreadLineage(t.lineage));
  assert.deepEqual(activity.threads.map(aw), listed.map(aw));
  const key = (t: {
    readonly id: string;
    readonly projectId: string;
    readonly latestRunCompletedAt?: unknown;
  }) => [t.id, t.projectId, t.latestRunCompletedAt];
  assert.deepEqual(activity.threads.map(key), listed.map(key));
  assert.isTrue(queryTransactions.every((tx) => tx !== null));
  assert.equal(new Set(queryTransactions).size, 1);
  for (const sh of [...snap.threads, ...snap.archivedThreads]) {
    const tgt = yield* store.getAgentAwarenessSnapshot(sh.id).pipe(Effect.withTracer(tracer));
    assert.deepEqual(tgt.threads.map(aw), [aw(sh)]);
    assert.deepEqual(tgt.threads[0]?.archivedAt, sh.archivedAt);
  }
  assert.isFalse(statements.some((s) => /COUNT\(\*\)|GROUP BY|\borchestration_events\b/i.test(s)));
  const iso = (v: DateTime.Utc | null | undefined) => (v == null ? null : DateTime.formatIso(v));
  const trim = (r: ProjectionStore.ActiveShellIndexEntry | OrchestrationV2ThreadShell) => [
    r.id,
    r.projectId,
    r.lineage,
    r.settledOverride,
    iso(r.settledAt),
    iso(r.pinnedAt),
    r.pinOrderKey ?? null,
    iso(r.snoozedUntil),
  ];
  assert.deepEqual(index.map(trim), snap.threads.map(trim));
  snap.threads.forEach((sh, pos) => {
    if (isLiveSubagentShell(sh)) assert.isTrue(index[pos]?.mayBeLive, sh.id);
  });
});
const shellsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = (yield* store.getShellSnapshot()).threads.find((r) => r.id === threadId)!;
  const mem = ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId));
  return { sql, mem, both: [sql, mem] as const };
});
const threadEv = <K extends ThreadEvType>(
  id: string,
  type: K,
  payload: OrchestrationV2AppThread,
  at: DateTime.Utc,
) =>
  ({ id: E(id), type, threadId: payload.id, occurredAt: at, payload }) as Extract<
    OrchestrationV2DomainEvent,
    { readonly type: K }
  >;
const sessionEv = (
  id: string,
  type: "provider-session.attached" | "provider-session.updated",
  threadId: ThreadId,
  payload: OrchestrationV2ProviderSession,
  at: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: E(id),
  type,
  threadId,
  driver: payload.driver,
  providerInstanceId: payload.providerInstanceId,
  occurredAt: at,
  payload,
});
const mkSub = (
  eventId: string,
  threadId: ThreadId,
  id: NodeId,
  parentNodeId: NodeId,
  now: DateTime.Utc,
  ov: Partial<Ev<"subagent.updated">> = {},
): Extract<OrchestrationV2DomainEvent, { readonly type: "subagent.updated" }> => {
  const status = ov.status ?? "completed";
  const runId = ov.runId ?? null;
  const payload: Ev<"subagent.updated"> = {
    id,
    threadId,
    runId,
    parentNodeId,
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Do the work",
    title: null,
    model: null,
    status,
    result: null,
    startedAt: now,
    completedAt: status === "running" || status === "pending" || status === "waiting" ? null : now,
    updatedAt: now,
    ...ov,
  };
  return {
    id: E(eventId),
    type: "subagent.updated",
    threadId,
    ...(runId === null ? {} : { runId }),
    nodeId: id,
    driver: payload.driver,
    providerInstanceId: payload.providerInstanceId,
    occurredAt: payload.updatedAt,
    payload,
  };
};
const mkHandoff = (
  eventId: string,
  threadId: ThreadId,
  id: ContextHandoffId,
  targetRunId: RunId,
  toProviderThreadId: ProviderThreadId,
  now: DateTime.Utc,
  ov: Partial<Ev<"context-handoff.updated">> = {},
): Extract<OrchestrationV2DomainEvent, { readonly type: "context-handoff.updated" }> => ({
  id: E(eventId),
  type: "context-handoff.updated",
  threadId,
  occurredAt: now,
  payload: {
    id,
    transferId: null,
    threadId,
    targetRunId,
    fromProviderThreadIds: [],
    toProviderThreadId,
    coveredRunOrdinals: { from: 1, to: 1 },
    strategy: "full_thread_summary",
    status: "ready",
    summaryMessageId: null,
    summaryText: `Summary ${id}`,
    createdByProviderInstanceId: providerInstanceId,
    createdAt: now,
    updatedAt: now,
    ...ov,
  },
});
const mkScope = (
  eventId: string,
  threadId: ThreadId,
  id: CheckpointScopeId,
  runId: RunId,
  nodeId: NodeId,
  now: DateTime.Utc,
  ov: Partial<Ev<"checkpoint-scope.created">> = {},
): Extract<OrchestrationV2DomainEvent, { readonly type: "checkpoint-scope.created" }> => ({
  id: E(eventId),
  type: "checkpoint-scope.created",
  threadId,
  runId,
  nodeId,
  driver,
  providerInstanceId,
  occurredAt: now,
  payload: {
    id,
    threadId,
    runId,
    nodeId,
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/workspace",
    createdAt: now,
    ...ov,
  },
});
const mkWriter = (threadId: ThreadId, now: DateTime.Utc, prefix: string = threadId) => {
  let seq = 0;
  const eid = (tag?: string) => `${prefix}:${tag ?? ++seq}`;
  const item = (id: TurnItemId, fields: ItemInput, at = now) =>
    applyEv(turnItemUpdatedEvent(eid(), makeTurnItem(threadId, id, at, fields), at));
  const work = (runId: RunId, nodeId: NodeId, ord: number, toolName?: string) =>
    item(
      I(`item:${threadId}:${toolName === undefined ? "cmd" : "tool"}:${ord}`),
      toolName === undefined
        ? cFields(runId, ord, `check-${ord}`, {
            nodeId,
            title: `Check ${ord}`,
            output: `ok-${ord}`,
          })
        : {
            type: "dynamic_tool",
            runId,
            nodeId,
            ordinal: ord,
            title: toolName,
            toolName,
            input: null,
            output: "ok",
          },
    );
  return {
    item,
    work,
    workBatch: (runId: RunId, nodeId: NodeId, start: number, count: number) =>
      Effect.forEach(ordsFrom(start, count), (o) => work(runId, nodeId, o), { discard: true }),
    thread: (ov: Partial<OrchestrationV2AppThread> = {}, id = threadId, at = now) => {
      const payload = makeThread(id, at, { projectId: P(`project:${prefix}`), title: id, ...ov });
      return applyEv(threadCreatedEvent(eid(), payload, at)).pipe(Effect.as(payload));
    },
    run: (
      id: RunId,
      ov: Partial<OrchestrationV2Run> = {},
      type: RunEvType = "run.created",
      at = now,
    ) => applyEv(runEvent(eid(), type, makeRun(threadId, id, at, ov), at)),
    msg: (id: MessageId, ov: Partial<Parameters<typeof makeMessage>[3]> = {}, at = now) =>
      applyEv(messageUpdatedEvent(eid(), makeMessage(threadId, id, at, ov), at)),
    node: (id: NodeId, ov: Partial<Parameters<typeof makeNode>[3]> = {}, at = now) =>
      applyEv(nodeUpdatedEvent(eid(), makeNode(threadId, id, at, ov), at)),
    pt: (
      id: ProviderThreadId,
      ov: Partial<Parameters<typeof makeProviderThread>[3]> = {},
      appThreadId = threadId,
      at = now,
    ) =>
      applyEv(
        providerThreadUpdatedEvent(
          eid(),
          makeProviderThread(appThreadId, id, at, ov),
          at,
          threadId,
        ),
      ),
    turn: (
      id: ProviderTurnId,
      ptId: ProviderThreadId,
      nodeId: NodeId,
      ordinal: number,
      ov: Partial<Ev<"provider-turn.updated">> = {},
      at = now,
    ) =>
      applyEv({
        id: E(eid()),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: at,
        payload: {
          id,
          providerThreadId: ptId,
          nodeId,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: at,
          completedAt: ov.status === "running" ? null : at,
          ...ov,
        },
      }),
    attempt: (
      id: RunAttemptId,
      runId: RunId,
      rootNodeId: NodeId,
      ptId: ProviderThreadId,
      ov: Partial<Ev<"run-attempt.created">> = {},
      at = now,
    ) =>
      applyEv({
        id: E(eid()),
        type: "run-attempt.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: at,
        payload: {
          id,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId,
          providerThreadId: ptId,
          providerTurnId: null,
          reason: "initial",
          status: "completed",
          startedAt: at,
          completedAt: ov.status === "running" ? null : at,
          ...ov,
        },
      }),
    sub: (id: NodeId, parent: NodeId, ov: Partial<Ev<"subagent.updated">> = {}, at = now) =>
      applyEv(mkSub(eid(), threadId, id, parent, at, ov)),
    req: (
      id: RuntimeRequestId,
      nodeId: NodeId,
      kind: Ev<"runtime-request.updated">["kind"],
      ov: Partial<Ev<"runtime-request.updated">> = {},
      runId?: RunId,
      at = now,
    ) => {
      const status = ov.status ?? "pending";
      return applyEv({
        id: E(eid()),
        type: "runtime-request.updated",
        threadId,
        ...(runId === undefined ? {} : { runId }),
        nodeId,
        driver,
        occurredAt: at,
        payload: {
          id,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status,
          responseCapability: { type: "message" },
          createdAt: at,
          resolvedAt: status === "pending" ? null : at,
          ...ov,
        },
      });
    },
    scope: (
      id: CheckpointScopeId,
      runId: RunId,
      nodeId: NodeId,
      ov: Partial<Ev<"checkpoint-scope.created">> = {},
      at = now,
    ) => applyEv(mkScope(eid(), threadId, id, runId, nodeId, at, ov)),
    cp: (
      id: CheckpointId,
      scopeId: CheckpointScopeId,
      runId: RunId | null,
      nodeId: NodeId,
      ordinalWithinScope: number,
      ov: Partial<Ev<"checkpoint.captured">> = {},
      at = now,
    ) =>
      applyEv({
        id: E(eid()),
        type: "checkpoint.captured",
        threadId,
        ...(runId === null ? {} : { runId }),
        occurredAt: at,
        payload: {
          id,
          threadId,
          scopeId,
          runId,
          nodeId,
          parentCheckpointId: null,
          ordinalWithinScope,
          appRunOrdinal: ordinalWithinScope,
          ref: CheckpointRef.make(`refs/che/${id}`),
          status: "ready",
          files: [],
          capturedAt: at,
          ...ov,
        },
      }),
    handoff: (
      id: ContextHandoffId,
      targetRunId: RunId,
      toPt: ProviderThreadId,
      ov: Partial<Ev<"context-handoff.updated">> = {},
      at = now,
    ) => applyEv(mkHandoff(eid(), threadId, id, targetRunId, toPt, at, ov)),
    transfer: (
      id: ContextTransferId,
      type: Ev<"context-transfer.created">["type"],
      sourceThreadId: ThreadId,
      targetThreadId: ThreadId,
      ov: Partial<Ev<"context-transfer.created">> = {},
      at = now,
    ) => {
      const status = ov.status ?? "pending";
      return applyEv({
        id: E(eid()),
        type: "context-transfer.created",
        threadId,
        occurredAt: at,
        payload: {
          id,
          type,
          sourceThreadId,
          targetThreadId,
          sourcePoint: { threadId: sourceThreadId },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status,
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: at,
          updatedAt: at,
          consumedAt: status === "pending" ? null : at,
          ...ov,
        },
      });
    },
    userPrompt: (
      runId: RunId,
      nodeId: NodeId,
      messageId: MessageId,
      ord: number,
      text: string,
      opts: { readonly intent?: "turn_start" | "steer"; readonly at?: DateTime.Utc } = {},
    ) => {
      const at = opts.at ?? now;
      const itemId = I(`item:${threadId}:u:${ord}`);
      return applyEv(
        messageUpdatedEvent(
          eid(),
          makeMessage(threadId, messageId, at, {
            runId,
            nodeId,
            role: "user",
            text,
            createdBy: "user",
            creationSource: "web",
          }),
          at,
        ),
      ).pipe(
        Effect.andThen(
          item(
            itemId,
            uFields(runId, ord, messageId, text, {
              nodeId,
              inputIntent: opts.intent ?? "turn_start",
            }),
            at,
          ),
        ),
        Effect.as({ itemId, messageId }),
      );
    },
    reply: (
      runId: RunId,
      nodeId: NodeId,
      ord: number,
      text: string,
      opts: {
        readonly id?: MessageId;
        readonly itemId?: TurnItemId;
        readonly att?: ReadonlyArray<ImgAtt>;
        readonly delivery?: "async";
      } = {},
    ) => {
      const messageId = opts.id ?? M(`msg:${threadId}:a:${ord}`);
      const itemId = opts.itemId ?? I(`item:${threadId}:a:${ord}`);
      return applyEv(
        messageUpdatedEvent(
          eid(),
          makeMessage(threadId, messageId, now, {
            runId,
            nodeId,
            text,
            attachments: opts.att ?? [],
            creationSource: "web",
          }),
        ),
      ).pipe(
        Effect.andThen(
          item(
            itemId,
            aFields(runId, ord, messageId, text, {
              nodeId,
              ...(opts.delivery === undefined ? {} : { delivery: opts.delivery }),
            }),
          ),
        ),
        Effect.as({ itemId, messageId }),
      );
    },
    subWithItem: (
      runId: RunId,
      root: NodeId,
      subId: NodeId,
      ord: number,
      status: "completed" | "running" | "idle",
      opts: { readonly workflow?: true; readonly remote?: true; readonly prompt?: string } = {},
    ) => {
      const rc = opts.remote
        ? {
            remoteChild: {
              environmentId: EV("env:defer-v2:remote"),
              threadId: T(`thread:defer-v2:remote:${subId}`),
              label: "Remote host",
            },
          }
        : {};
      const prompt = opts.prompt ?? "Inspect module";
      const title = `Subagent ${subId}`;
      const result = status === "completed" ? "Looks good" : null;
      const itemId = I(`item:${threadId}:sub:${ord}`);
      return applyEv(
        mkSub(eid(), threadId, subId, root, now, {
          runId,
          prompt,
          title,
          model: modelSelection.model,
          status,
          result,
          ...rc,
          ...(opts.workflow ? { workflow: { phases: [], agents: [] } } : {}),
        }),
      ).pipe(
        Effect.andThen(
          item(itemId, sFields(runId, root, subId, ord, { status, title, prompt, result, ...rc })),
        ),
        Effect.as(itemId),
      );
    },
  };
};
const sqlRuns = (runs: ReadonlyArray<OrchestrationV2Run>, nowIso: string) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json) SELECT json_extract(value, '$.id'), json_extract(value, '$.threadId'), json_extract(value, '$.ordinal'), 'codex', json_extract(value, '$.providerThreadId'), json_extract(value, '$.status'), ${nowIso}, CASE WHEN json_extract(value, '$.completedAt') IS NULL THEN NULL ELSE ${nowIso} END, value FROM json_each(${encodeJson(runs)})`,
    ),
  );
const sqlItems = (items: ReadonlyArray<OrchestrationV2TurnItem>, nowIso: string) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) SELECT json_extract(value, '$.id'), json_extract(value, '$.threadId'), json_extract(value, '$.runId'), json_extract(value, '$.nodeId'), json_extract(value, '$.providerThreadId'), json_extract(value, '$.providerTurnId'), json_extract(value, '$.parentItemId'), json_extract(value, '$.ordinal'), json_extract(value, '$.type'), json_extract(value, '$.status'), ${nowIso}, value FROM json_each(${encodeJson(items)})`,
    ),
  );
const sqlAttempt = (
  threadId: ThreadId,
  att: {
    readonly id: string;
    readonly runId: RunId;
    readonly attemptOrdinal: number;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: string;
    readonly status: string;
    readonly reason: string;
    readonly startedAt: string;
    readonly completedAt: string | null;
  },
) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json) VALUES (${att.id}, ${threadId}, ${att.runId}, ${att.attemptOrdinal}, ${att.rootNodeId}, 'codex', ${providerInstanceId}, ${att.providerThreadId}, NULL, ${att.status}, ${encodeJson({ ...att, providerInstanceId, providerTurnId: null })})`,
    ),
  );
const sqlMarker = (id: string, threadId: ThreadId, version: number, nowIso: string) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES (${id}, 'thread', ${threadId}, ${version}, 'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2)`,
    ),
  );
const pageBytes = (page: OrchestrationV2ThreadHistoryPage) =>
  Buffer.byteLength(
    JSON.stringify({
      items: page.items,
      messages: page.messages ?? [],
      subagents: page.subagents ?? [],
    }),
    "utf8",
  );
const collectWork = Effect.fnUntraced(function* (
  threadId: ThreadId,
  anchorItemId: string,
  initialCursor: string,
  opts: { readonly dt?: boolean; readonly maxBytes?: number } = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const itemIds = new Set<string>();
  const messageIds = new Set<string>();
  const subagentIds = new Set<string>();
  const seen = new Set<string>();
  const pages: Array<OrchestrationV2ThreadHistoryPage> = [];
  const addUnique = (set: Set<string>, id: string) => {
    assert.isFalse(set.has(id));
    set.add(id);
  };
  for (let c: string | null = initialCursor; c !== null;) {
    addUnique(seen, c);
    const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
      threadId,
      c,
      anchorItemId,
      false,
      "work",
    );
    pages.push(page);
    if (opts.dt) assert.isTrue(page.deferredTurn);
    if (opts.maxBytes !== undefined) assert.isAtMost(pageBytes(page), opts.maxBytes);
    for (const r of page.items) addUnique(itemIds, r.sourceItemId);
    for (const m of page.messages ?? []) addUnique(messageIds, m.id);
    for (const s of page.subagents ?? []) addUnique(subagentIds, s.id);
    if (page.nextCursor !== null && opts.dt)
      assert.isTrue(decodeThreadHistoryCursor(page.nextCursor).dt);
    c = page.nextCursor;
  }
  return { pages, itemIds, messageIds, subagentIds };
});
const addRolledBack = Effect.fnUntraced(function* (suffix: string) {
  const now = yield* DateTime.now;
  const tid = T(`thread:${suffix}:rolled-back`);
  const rid = R(`run:${suffix}:rolled-back`);
  const nid = N(`node:${suffix}:rolled-back`);
  const w = mkWriter(tid, now, suffix);
  const base = { userMessageId: M(`message:${suffix}:rolled-back`), rootNodeId: nid };
  yield* w.thread({ projectId: P(`project:${suffix}`), title: "Rolled-back recovery candidate" });
  yield* w.run(rid, { ...base, status: "running" });
  yield* w.item(
    I(`item:${suffix}:rolled-back`),
    cFields(rid, 1, "sleep 60", { nodeId: nid, status: "running", title: "abandoned command" }),
  );
  yield* w.run(rid, { ...base, status: "rolled_back", completedAt: now }, "run.updated");
  return tid;
});
const recAt = (sec: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, sec));
const seedRecordsThread = (tid: ThreadId) =>
  mkWriter(tid, recAt(0), tid).thread({ projectId: P("project:records") });
const assertProjShells = Effect.fnUntraced(function* (suffix: string) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const [projectId, otherProj, activeId, archId, forkId, srcId, otherId, srcRunId] = [
    P(`project:${suffix}:a`),
    P(`project:${suffix}:b`),
    T(`thread:${suffix}:a-active`),
    T(`thread:${suffix}:a-archived`),
    T(`thread:${suffix}:a-fork`),
    T(`thread:${suffix}:b-source`),
    T(`thread:${suffix}:b-other`),
    R(`run:${suffix}:b-source`),
  ];
  yield* Effect.all(
    [
      mkWriter(srcId, now, srcId).thread({ projectId: otherProj, archivedAt: now }),
      mkWriter(otherId, now, otherId).thread({ projectId: otherProj }),
      mkWriter(activeId, now, activeId).thread({ projectId }),
      mkWriter(archId, now, archId).thread({ projectId, archivedAt: now }),
      mkWriter(forkId, now, forkId).thread({
        projectId,
        lineage: { parentThreadId: srcId, relationshipToParent: "fork", rootThreadId: srcId },
        forkedFrom: { type: "run", threadId: srcId, runId: srcRunId },
      }),
    ],
    { discard: true },
  );
  const sw = mkWriter(srcId, now, `${suffix}:src`);
  yield* sw.run(srcRunId, {
    userMessageId: M(`message:${suffix}:source-user`),
    rootNodeId: N(`node:${suffix}:b-source`),
  });
  yield* sw.item(
    I(`turn-item:${suffix}:source`),
    aFields(srcRunId, 1, M(`message:${suffix}:source-assistant`), "Source answer"),
  );
  const unscoped = yield* store.getShellSnapshot();
  const inProj = (t: { readonly projectId: ProjectId }) => t.projectId === projectId;
  const active = yield* store.getShellSnapshot({ projectId, location: "active" });
  assert.deepEqual(active.threads, unscoped.threads.filter(inProj));
  assert.deepEqual(active.archivedThreads, []);
  assert.sameMembers(ids(active.threads), [activeId, forkId]);
  assert.isAbove(active.threads.find((t) => t.id === forkId)?.visibleItemCount ?? 0, 0);
  const all = yield* store.getShellSnapshot({ projectId });
  assert.deepEqual(all.threads, active.threads);
  assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProj));
  const missingId = T(`thread:${suffix}:missing`);
  const tgt = yield* store.getShellSnapshot({ threadIds: [forkId, archId, missingId] });
  const tgtAll = [...tgt.threads, ...tgt.archivedThreads];
  for (const id of [forkId, archId, missingId])
    assert.deepEqual(tgtAll.find((s) => s.id === id) ?? null, yield* store.getThreadShell(id));
  return { projectId, activeThreadId: activeId, forkThreadId: forkId, otherThreadId: otherId };
});

it.effect("routes full projection reads to readers and retains uncommitted writer state", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = yield* addRolledBack("reader-routing");
    const parent = yield* store.getThreadProjection(parentId);
    const threadId = T("thread:reader-routing:fork");
    const w = mkWriter(threadId, parent.thread.createdAt, "rr");
    yield* applyEv(
      threadCreatedEvent("event:reader-routing:fork", {
        ...parent.thread,
        id: threadId,
        forkedFrom: { type: "run", threadId: parentId, runId: parent.runs[0]!.id },
      }),
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${threadId}`;
    const messageId = M("message:reader-routing");
    yield* w.msg(messageId, { role: "user", text: "Committed message" });
    const { queries, trace } = traceSqlRouting();
    yield* store.getAgentAwarenessSnapshot().pipe(trace);
    const projection = yield* store.getThreadProjection(threadId).pipe(trace);
    assert.equal(projection.thread.id, threadId);
    assert.deepEqual(
      projection.visibleTurnItems
        .filter((r) => r.visibility === "inherited")
        .map((r) => r.sourceItemId),
      parent.turnItems.map((i) => i.id),
    );
    assert.equal(
      (yield* store.getMessagesById(threadId, [messageId]).pipe(trace)).get(messageId)?.text,
      "Committed message",
    );
    assert.isAbove(queries.length, 1);
    assert.deepEqual([...new Set(queries.map((r) => r.connection))], ["reader"]);
    const commitReq = yield* Deferred.make<void>();
    const writer = yield* Deferred.await(commitReq).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.title', 'Committed title') WHERE thread_id = ${threadId}`;
            yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.title', 'Committed command') WHERE thread_id = ${parentId}`;
          }),
        ),
      ),
      Effect.forkChild,
    );
    let injected = false;
    const during = yield* store.getThreadProjection(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (stmt) => {
        if (
          !injected &&
          stmt.compile()[0].includes("FROM orchestration_v2_projection_turn_items")
        ) {
          injected = true;
          return Deferred.succeed(commitReq, undefined).pipe(
            Effect.andThen(Fiber.join(writer).pipe(Effect.orDie)),
            Effect.as(stmt),
          );
        }
        return Effect.succeed(stmt);
      }),
    );
    assert.isTrue(injected);
    assert.deepEqual(during, projection);
    const after = yield* store.getThreadProjection(threadId);
    assert.equal(after.thread.title, "Committed title");
    assert.equal(
      after.visibleTurnItems.find((r) => r.visibility === "inherited")?.item.title,
      "Committed command",
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.title', 'Uncommitted title') WHERE thread_id = ${threadId}`;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'Uncommitted message') WHERE message_id = ${messageId}`;
        assert.equal(
          (yield* store.getMessagesById(threadId, [messageId])).get(messageId)?.text,
          "Uncommitted message",
        );
        assert.equal(
          (yield* store.getAgentAwarenessSnapshot()).threads.find((t) => t.id === threadId)?.title,
          "Uncommitted title",
        );
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.title,
          "Uncommitted title",
        );
      }),
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(layerReaderDatabase),
      ),
    ),
  ),
);

it.effect("record reads restrict provider histories to delivery identities", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBack("delivery-identities");
    const w = mkWriter(threadId, yield* DateTime.now, "di");
    const selectedPt = PT("provider-thread:selected");
    yield* w.pt(selectedPt, { lastRunOrdinal: null, status: "active" });
    yield* w.pt(PT("provider-thread:history"), { lastRunOrdinal: null, status: "active" });
    for (const [ord, [s, att]] of (
      [
        ["selected", "current"],
        ["history", "old"],
        ["runless", null],
      ] as const
    ).entries()) {
      yield* w.turn(PV(`turn:${s}`), selectedPt, N("node:delivery"), ord + 1, {
        runAttemptId: att === null ? null : A(att),
      });
    }
    const recIds = (
      field: "providerTurns" | "providerThreads",
      filter: ProjectionStore.ProjectionRecordFilter = {},
    ) => store.getThreadRecords(threadId, [field], filter).pipe(Effect.map((r) => ids(r[field])));
    assert.deepEqual(yield* recIds("providerTurns", { providerTurnAttemptIds: [A("current")] }), [
      "turn:selected",
    ]);
    assert.deepEqual(yield* recIds("providerTurns", { providerTurnAttemptIds: [] }), []);
    assert.deepEqual(yield* recIds("providerThreads", { providerThreadIds: [selectedPt] }), [
      "provider-thread:selected",
    ]);
    assert.deepEqual(yield* recIds("providerThreads", { providerThreadIds: [] }), []);
    const ownerNodeId = N("node:delivery-identities:owner");
    const rbNode = N("node:delivery-identities:rolled-back");
    yield* w.node(ownerNodeId, {
      runId: R("run:delivery-identities:rolled-back"),
      rootNodeId: rbNode,
      parentNodeId: rbNode,
      kind: "subagent",
      status: "completed",
    });
    yield* w.pt(
      PT("provider-thread:owned"),
      { ownerNodeId, lastRunOrdinal: null, firstRunOrdinal: 2 },
      T("thread:delivery-identities:child"),
    );
    assert.deepEqual(yield* recIds("providerThreads"), [
      "provider-thread:history",
      "provider-thread:selected",
      "provider-thread:owned",
    ]);
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}' WHERE provider_thread_id = 'provider-thread:history'`;
    assert.lengthOf(yield* recIds("providerThreads", { providerThreadIds: [selectedPt] }), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("idle compaction filters keep the latest run, live work and the newest usage", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBack("idle-compaction");
    const now = yield* DateTime.now;
    const w = mkWriter(threadId, now, "ic");
    const min = (c: number) => DateTime.add(now, { minutes: c });
    const selected = PT("provider-thread:idle-selected");
    const nodeId = N("node:idle-compaction");
    for (const [ord, status] of [
      [2, "completed"],
      [3, "completed"],
      [4, "failed"],
      [5, "cancelled"],
    ] as const) {
      yield* w.run(R(`run:idle-compaction:${ord}`), {
        ordinal: ord,
        providerThreadId: selected,
        userMessageId: M(`message:idle-compaction:${ord}`),
        rootNodeId: nodeId,
        status,
        startedAt: status === "cancelled" ? null : now,
        completedAt: now,
      });
    }
    for (const [id, ptId, ord, uAt] of [
      ["turn:idle-old", selected, 1, min(1)],
      ["turn:idle-newest", selected, 2, min(3)],
      ["turn:idle-later-ordinal", selected, 3, min(2)],
      ["turn:idle-no-usage", selected, 4, null],
      ["turn:idle-other-thread", PT("provider-thread:idle-other"), 1, min(9)],
    ] as const) {
      yield* w.turn(
        PV(id),
        ptId,
        nodeId,
        ord,
        uAt === null
          ? {}
          : { tokenUsage: { usedTokens: 150_000, updatedAt: DateTime.formatIso(uAt) } },
      );
    }
    for (const status of ["pending", "resolved"] as const)
      yield* w.req(RR(`request:idle-compaction:${status}`), nodeId, "user_input", { status });
    for (const status of ["pending", "consumed"] as const)
      yield* w.transfer(
        CT(`transfer:idle-compaction:${status}`),
        "merge_back",
        T("thread:idle-compaction:side"),
        threadId,
        { status },
      );
    const usage = traceSql();
    const rec = <const K extends Parameters<typeof store.getThreadRecords>[1][number]>(
      fields: ReadonlyArray<K>,
      filter: ProjectionStore.ProjectionRecordFilter,
      tr = traceSql(),
    ) => store.getThreadRecords(threadId, fields, filter).pipe(Effect.withTracer(tr.tracer));
    const records = yield* rec(
      ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
      {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        includeLatestRun: true,
        providerTurnThreadIds: [selected],
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
      usage,
    );
    assert.deepEqual(
      [
        ids(records.runs),
        ids(records.providerTurns),
        ids(records.runtimeRequests),
        ids(records.contextTransfers),
      ],
      [
        ["run:idle-compaction:rolled-back", "run:idle-compaction:4"],
        ["turn:idle-newest"],
        ["request:idle-compaction:pending"],
        ["transfer:idle-compaction:pending"],
      ],
    );
    const usageQ = usage.statements.find((s) =>
      s.includes("FROM orchestration_v2_projection_provider_turns"),
    );
    assert.include(usageQ, "GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'");
    assert.deepEqual(yield* planOf(usageQ), [
      "SEARCH orchestration_v2_projection_provider_turns USING INDEX orchestration_v2_projection_provider_turns_usage_idx (provider_thread_id=?)",
    ]);
    const stTrace = traceSql();
    assert.deepEqual(
      ids(
        (yield* rec(
          ["runs"],
          { runStatuses: ["preparing", "starting", "running", "rolled_back"] },
          stTrace,
        )).runs,
      ),
      ["run:idle-compaction:rolled-back"],
    );
    assert.match(
      (yield* planOf(
        stTrace.statements.find((s) => s.includes("FROM orchestration_v2_projection_runs")),
      )).join("\n"),
      /SEARCH orchestration_v2_projection_runs USING INDEX \w*status\w*/,
    );
    for (const [filter, expected] of [
      [{ latestRunLimit: 2 }, [4, 5]],
      [{ latestRunLimit: 2, runStatuses: ["rolled_back"] as const }, [1, 4, 5]],
      [{ includeLatestExecutedRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
    ] as const) {
      const tr = traceSql();
      assert.deepEqual(ordsOf((yield* rec(["runs"], filter, tr)).runs), [...expected]);
      assert.match(
        (yield* planOf(
          tr.statements.find((s) => s.includes("FROM orchestration_v2_projection_runs")),
        )).join("\n"),
        /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
      );
    }
    const byId = traceSql();
    const found = yield* rec(
      ["runs", "nodes", "subagents", "messages", "attempts", "providerTurns", "checkpoints"],
      {
        runIds: [R("run:idle-compaction:4")],
        nodeIds: [nodeId],
        subagentIds: [nodeId],
        messageIds: [M("message:idle-compaction:4")],
        attemptIds: [A("attempt:idle-compaction")],
        providerTurnIds: [PV("turn:idle-old")],
        checkpointIds: [CP("checkpoint:idle-compaction")],
      },
      byId,
    );
    assert.deepEqual(
      [ids(found.runs), ids(found.providerTurns)],
      [["run:idle-compaction:4"], ["turn:idle-old"]],
    );
    yield* rec(
      ["subagents", "turnItems"],
      { subagentChildThreadIds: [threadId], turnItemNodeIds: [nodeId] },
      byId,
    );
    for (const [table, index] of [
      ...[
        "runs",
        "nodes",
        "subagents",
        "messages",
        "run_attempts",
        "provider_turns",
        "checkpoints",
      ].map((n) => [n, `sqlite_autoindex_orchestration_v2_projection_${n}_1`] as const),
      ["subagents", "orchestration_v2_projection_subagents_child_thread_idx"],
      ["turn_items", "orchestration_v2_projection_turn_items_node_ordinal_idx"],
    ] as const) {
      const plans = yield* Effect.forEach(
        byId.statements.filter((s) => s.includes(`FROM orchestration_v2_projection_${table}`)),
        (q) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${q}`),
      );
      assert.isTrue(
        plans.some((p) => p.some((r) => r.detail.includes(`USING INDEX ${index}`))),
        `${table} -> ${index}`,
      );
    }
    const cmd = traceSql();
    yield* rec(
      ["nodes", "subagents", "turnItems", "contextTransfers"],
      {
        turnItemTypes: ["user_message", "error"],
        omitSettledLeafNodes: true,
        omitSettledSubagents: true,
        contextTransferStatuses: ["pending"],
      },
      cmd,
    );
    for (const [table, seeks] of [
      ["turn_items", ["turn_items_thread_type_idx (thread_id=? AND type=?)"]],
      ["nodes", ["nodes_settled_leaf_idx (thread_id=? AND <expr>=?)"]],
      ["subagents", ["USING COVERING INDEX orchestration_v2_projection_subagents_settled_idx"]],
      [
        "context_transfers",
        [
          "source_thread_status_idx (source_thread_id=? AND status=?)",
          "target_thread_idx (target_thread_id=? AND status=?)",
        ],
      ],
    ] as const) {
      yield* assertPlan(
        cmd.statements.find((s) => s.includes(`FROM orchestration_v2_projection_${table}`)),
        seeks,
      );
    }
    const live = traceSql();
    assert.deepEqual(
      ids(
        (yield* rec(["turnItems"], { turnItemStatuses: ["pending", "running", "waiting"] }, live))
          .turnItems,
      ),
      ["item:idle-compaction:rolled-back"],
    );
    yield* assertPlan(
      live.statements.find((s) => s.includes("FROM orchestration_v2_projection_turn_items")),
      ["USING COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx"],
    );
    const rbRun = R("run:idle-compaction:rolled-back");
    const rbItem = I("item:idle-compaction:rolled-back");
    const rlItem = I("item:idle-compaction:runless");
    yield* w.item(rlItem, cFields(null, 2, "true", { title: "run-less note" }));
    for (const [filter, exp] of [
      [{ turnItemRunIds: [rbRun] }, [rbItem]],
      [{ turnItemRunIds: [null] }, [rlItem]],
      [{ turnItemRunIds: [rbRun, null] }, [rbItem, rlItem]],
      [{ turnItemRunId: rbRun }, [rbItem]],
    ] as const) {
      const tr = traceSql();
      assert.deepEqual(ids((yield* rec(["turnItems"], filter, tr)).turnItems), [...exp]);
      yield* assertPlan(
        tr.statements.find((s) => s.includes("FROM orchestration_v2_projection_turn_items")),
        [
          "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_run_idx (thread_id=? AND run_id=?)",
        ],
      );
    }
    const empty = yield* rec(["runs", "providerTurns"], {
      runStatuses: [],
      providerTurnThreadIds: [],
      latestProviderTurnUsageOnly: true,
    });
    assert.deepEqual([empty.runs, empty.providerTurns], [[], []]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("command reads narrow records and prompts without compaction", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBack("compacted");
    const created = yield* DateTime.now;
    const w = mkWriter(threadId, created, "cmp");
    const at = (m: number) => DateTime.add(created, { minutes: m });
    const runId = (o: number) => R(`run:compacted:${o}`);
    const nodeId = (o: number) => N(`node:compacted:${o}`);
    const attId = (o: number) => A(`attempt:compacted:${o}`);
    const msgId = (o: number) => M(`message:compacted:${o}`);
    const ptId = PT("provider-thread:compacted");
    const addRunBundle = (
      ord: number,
      status: "queued" | "completed" | "rolled_back" | "running",
      endedAt?: DateTime.Utc | null,
      fresh?: true,
    ) => {
      const [rid, nid, aid, mid, t] = [runId(ord), nodeId(ord), attId(ord), msgId(ord), at(ord)];
      const ended = endedAt === undefined ? at(ord + 0.5) : endedAt;
      const rs = ended === null ? "running" : "completed";
      return Effect.all([
        w.run(
          rid,
          {
            ordinal: ord,
            userMessageId: mid,
            rootNodeId: nid,
            activeAttemptId: aid,
            status,
            startedAt: status === "queued" ? null : t,
            completedAt: ended,
            ...(fresh ? { freshContext: true } : {}),
          },
          "run.created",
          t,
        ),
        w.attempt(aid, rid, nid, ptId, { status: rs, completedAt: ended }, t),
        w.node(
          nid,
          {
            runId: rid,
            kind: "root_turn",
            status: rs,
            countsForRun: true,
            providerThreadId: ptId,
            completedAt: ended,
          },
          t,
        ),
        w.turn(
          PV(`turn:compacted:${ord}`),
          ptId,
          nid,
          ord,
          { runAttemptId: aid, status: rs, completedAt: ended },
          t,
        ),
        w.msg(mid, { runId: rid, nodeId: nid, role: "user", text: `Prompt ${ord}` }, t),
        w.item(
          I(`item:compacted:prompt-${ord}`),
          uFields(rid, ord * 10, mid, `Prompt ${ord}`, {
            nodeId: nid,
            status: status === "queued" ? "pending" : "completed",
            inputIntent: status === "queued" ? "queued_turn" : "turn_start",
          }),
          t,
        ),
      ]);
    };
    for (const [ord, status, endedAt, fresh] of [
      [2, "queued", null],
      [3, "completed", undefined, true],
      [4, "completed", at(11.5)],
      ...[5, 6, 7, 8, 9, 10, 11, 12].map((o) => [o, "completed"] as const),
      [13, "rolled_back"],
      [14, "completed"],
      [15, "running", null],
    ] as const)
      yield* addRunBundle(ord, status, endedAt, fresh);
    const ords = (xs: ReadonlyArray<string | null>) =>
      [...new Set(xs.map((id) => Number(id?.split(":").at(-1)) || 1))].toSorted((a, b) => a - b);
    const read = (keepRunIds: ReadonlyArray<RunId> = [], keepMessageId?: MessageId) =>
      store
        .getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "providerTurns", "messages", "turnItems"],
          {
            messageRoles: ["user"],
            omitSettledLeafNodes: true,
            recentCommandRuns: { keepRunIds, ...(keepMessageId ? { keepMessageId } : {}) },
          },
        )
        .pipe(
          Effect.map((r) => ({
            runs: r.runs.length,
            attempts: ords(r.attempts.map((a) => a.runId)),
            nodes: ords(r.nodes.map((n) => n.runId)),
            providerTurns: ords(r.providerTurns.map((t) => t.runAttemptId)),
            messages: ords(r.messages.map((m) => m.runId)),
            turnItems: ords(r.turnItems.map((i) => i.runId)),
          })),
        );
    const all = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const exp = (
      recent: ReadonlyArray<number>,
      prompts: ReadonlyArray<number> = [...recent, 3],
    ) => ({
      runs: 15,
      attempts: recent,
      nodes: recent,
      providerTurns: recent,
      messages: recent,
      turnItems: [...new Set([5, ...prompts])].toSorted((a, b) => a - b),
    });
    yield* w.item(
      I("item:compacted:error-5"),
      errFields(runId(5), nodeId(5), 52, {
        class: "usage_limit",
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      }),
      at(5),
    );
    const tr = traceSql();
    assert.deepEqual(yield* read().pipe(Effect.withTracer(tr.tracer)), exp([2, 15]));
    yield* assertPlan(
      tr.statements.find((q) => q.includes("orchestration_v2_projection_runs_recovery_idx")),
      [
        "orchestration_v2_projection_runs_recovery_idx",
        "orchestration_v2_projection_runs_thread_ordinal_idx",
        "orchestration_v2_projection_runs_last_executed_idx",
      ],
    );
    yield* assertPlan(
      tr.statements.find(
        (q) =>
          q.includes("FROM orchestration_v2_projection_provider_turns") &&
          q.includes("run_attempt_id IN"),
      ),
      ["orchestration_v2_projection_provider_turns_attempt_idx"],
    );
    yield* w.item(
      I("item:compacted:compaction-7"),
      {
        type: "compaction",
        runId: runId(7),
        nodeId: nodeId(7),
        ordinal: 71,
        status: "completed",
        driver,
      },
      at(7),
    );
    assert.deepEqual(yield* read(), exp([2, 15]));
    assert.deepEqual(yield* read([runId(3)], msgId(6)), exp([2, 3, 6, 15]));
    const itemRuns = (fields: ReadonlyArray<"runs" | "turnItems">, filter: object) =>
      store
        .getThreadRecords(threadId, fields, {
          recentCommandRuns: { keepRunIds: [], keepMessageId: msgId(0) },
          ...filter,
        })
        .pipe(Effect.map((r) => ords(r.turnItems.map((i) => i.runId))));
    for (const [fields, filter, wanted] of [
      [["runs", "turnItems"], { turnItemRunIds: [runId(5)] }, [5]],
      [["runs", "turnItems"], { turnItemRunIds: [] }, []],
      [["runs", "turnItems"], { runIds: [runId(15)] }, [1, ...all]],
      [["turnItems"], {}, [1, ...all]],
    ] as const)
      assert.deepEqual(yield* itemRuns(fields, filter), [...wanted]);
    yield* w.pt(ptId, { lastRunOrdinal: null, firstRunOrdinal: null });
    for (const [name, ord, delivery] of [
      ["old-delivered", 5, "delivered"],
      ["old-pending", 5, "pending"],
      ["old-own-thread", 5, "delivered"],
      ["recent-delivered", 3, "delivered"],
      ["recent-pending", 3, "pending"],
    ] as const) {
      const id = N(`node:compacted:task:${name}`);
      const tpt = name === "old-own-thread" ? ptId : PT(`provider-thread:compacted:task:${name}`);
      if (tpt !== ptId)
        yield* w.pt(
          tpt,
          { lastRunOrdinal: null, firstRunOrdinal: null },
          T(`thread:compacted:child:${name}`),
        );
      yield* w.sub(
        id,
        nodeId(ord),
        {
          runId: runId(ord),
          providerThreadId: tpt,
          title: name,
          completionDelivery: { state: delivery, observedByRunId: null },
        },
        at(ord),
      );
      yield* w.node(
        id,
        {
          runId: runId(ord),
          rootNodeId: nodeId(ord),
          parentNodeId: nodeId(ord),
          kind: "subagent",
          status: "completed",
        },
        at(ord),
      );
    }
    const names = (xs: ReadonlyArray<string>) => xs.map((id) => id.split(":").at(-1)).toSorted();
    const readTasks = (filter: ProjectionStore.ProjectionRecordFilter) =>
      store
        .getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerThreads",
            "providerTurns",
            "messages",
            "turnItems",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, ...filter },
        )
        .pipe(
          Effect.map((r) => ({
            runs: names(ids(r.runs)),
            turnItems: names(ids(r.turnItems)),
            attempts: names(ids(r.attempts)),
            rootNodes: names(ids(r.nodes.filter((n) => n.kind === "root_turn"))),
            taskNodes: names(ids(r.nodes.filter((n) => n.kind === "subagent"))),
            providerThreads: names(ids(r.providerThreads)),
            providerTurns: names(ids(r.providerTurns)),
            messages: names(ids(r.messages)),
          })),
        );
    const win = { recentCommandRuns: { keepRunIds: [runId(3)], keepMessageId: msgId(6) } };
    const windowed = yield* readTasks(win);
    const unsettled = yield* readTasks({ omitSettledSubagentRecords: true });
    const both = yield* readTasks({ ...win, omitSettledSubagentRecords: true });
    assert.deepEqual(windowed.taskNodes, ["recent-delivered", "recent-pending"]);
    assert.deepEqual(unsettled.taskNodes, ["old-pending", "recent-pending"]);
    assert.deepEqual(unsettled.providerThreads, ["compacted", "old-pending", "recent-pending"]);
    assert.deepEqual(both, {
      ...unsettled,
      turnItems: windowed.turnItems,
      attempts: ["15", "2", "3", "6"],
      rootNodes: ["15", "2", "3", "6"],
      taskNodes: ["recent-pending"],
      providerTurns: ["15", "2", "3", "6"],
      messages: ["15", "2", "3", "6"],
    });
    const storedRuns = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    const readPlanning = () =>
      store.getThreadRecords(threadId, ["runs", "turnItems"], {
        recentCommandRuns: {
          keepRunIds: [],
          keepMessageId: msgId(6),
          omitOlderCompletedRuns: true,
        },
      });
    assert.lengthOf((yield* readPlanning()).runs, 15);
    const movedQ = { ...storedRuns.find((r) => r.id === runId(2))!, ordinal: 16 };
    const endedR = {
      ...storedRuns.find((r) => r.id === runId(15))!,
      status: "interrupted" as const,
      completedAt: at(15.5),
    };
    const changed = [
      movedQ,
      endedR,
      { ...storedRuns.find((r) => r.id === runId(4))!, completedAt: at(17) },
      { ...storedRuns.find((r) => r.id === runId(5))!, status: "failed" as const },
      { ...storedRuns.find((r) => r.id === runId(8))!, startedAt: at(14.1), completedAt: at(14.2) },
    ];
    const applyRuns = (runs: typeof storedRuns) =>
      Effect.forEach(runs, (r) => w.run(r.id, r, "run.updated", created), { discard: true });
    yield* applyRuns([endedR]);
    assert.lengthOf((yield* readPlanning()).runs, 15);
    yield* applyRuns(changed);
    assert.deepEqual(
      (yield* readPlanning()).runs.map((r) => r.ordinal),
      [1, 3, 4, 5, 6, 8, 13, 14, 15, 16],
    );
    yield* applyRuns(storedRuns.filter((r) => changed.some((c) => c.id === r.id)));
    for (const ord of [4, 11, 12, 14, 15]) {
      const aMsg = M(`async-answer:${ord}`);
      yield* w.run(
        runId(ord),
        { ...storedRuns.find((r) => r.id === runId(ord))!, userMessageId: aMsg },
        "run.updated",
        at(ord),
      );
      yield* w.item(
        I(`item:compacted:prompt-${ord}`),
        uFields(runId(ord), ord * 10, aMsg, `Answer ${ord}`, { nodeId: nodeId(ord) }),
        at(ord),
      );
    }
    assert.deepEqual(
      (yield* read()).turnItems,
      exp([2, 15], [2, 3, 4, 9, 10, 11, 12, 14, 15]).turnItems,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("record reads filter notification sources without dropping matching message bodies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBack("notification-filter");
    const w = mkWriter(threadId, yield* DateTime.now, "nf");
    for (const [id, role, kind] of [
      ["ordinary", "user", null],
      ["monitor", "user", "monitor"],
      ["system", "user", "system"],
      ["assistant-monitor", "assistant", "monitor"],
      ["wake", "user", "wake"],
    ] as const) {
      const extra =
        kind === null
          ? {}
          : kind === "wake"
            ? {
                delegatedCompletion: {
                  parentRunId: R("run:wake-parent"),
                  generation: 1,
                  taskIds: [],
                },
              }
            : {
                notification: { source: { kind }, outcome: "updated" as const, summary: "Notice" },
              };
      yield* w.msg(M(id), {
        createdBy: "agent",
        creationSource: "server",
        role,
        text: `Body ${id}`,
        ...extra,
      });
    }
    const msgs = (filter: ProjectionStore.ProjectionRecordFilter, tr = traceSql()) =>
      store.getThreadRecords(threadId, ["messages"], filter).pipe(
        Effect.withTracer(tr.tracer),
        Effect.map((r) => r.messages),
      );
    assert.deepEqual(
      (yield* msgs({ messageRoles: ["user"], monitorNotificationsOnly: true })).map((m) => [
        m.id,
        m.text,
      ]),
      [["monitor", "Body monitor"]],
    );
    assert.deepEqual(
      ids(yield* msgs({ messageRoles: ["user"], delegatedTaskMessagesOnly: true })),
      ["monitor", "wake"],
    );
    const tr = traceSql();
    const userMsgs = yield* msgs({ messageRoles: ["user"] }, tr);
    assert.lengthOf(userMsgs, 4);
    yield* assertMsgOrdIdx(
      tr.statements.find((s) => s.includes("MIN(ordinal)")),
      ["thread_id=?", "<expr>=?"],
    );
    const wi = traceSql();
    assert.deepEqual(
      (yield* store
        .getThreadRecords(threadId, ["messages", "turnItems"], {
          messageRoles: ["user"],
          turnItemTypes: ["user_message"],
        })
        .pipe(Effect.withTracer(wi.tracer))).messages,
      userMsgs,
    );
    assert.isFalse(wi.statements.some((s) => s.includes("MIN(ordinal)")));
    assert.lengthOf(yield* msgs({}), 5);
    assert.lengthOf(yield* msgs({ monitorNotificationsOnly: true }), 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a delegated child's recent, unfinished and task runs without its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBack("delegated-child-runs");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const w = mkWriter(threadId, first.requestedAt, "dcr");
    const at = (m: number) => DateTime.add(first.requestedAt, { minutes: m + 60 });
    const id = (o: number) => R(`run:delegated-child-runs:${o}`);
    for (const [ord, patch] of [
      [3, { status: "running", completedAt: null }],
      [4, { status: "cancelled", startedAt: null, completedAt: at(20) }],
      [5, { status: "cancelled", startedAt: null, completedAt: at(1) }],
      ...[2, 6, 7, 8, 9, 10, 11, 12].map((o) => [o, {}] as const),
    ] as const) {
      yield* w.run(id(ord), {
        ...first,
        id: id(ord),
        ordinal: ord,
        status: "completed",
        startedAt: at(ord),
        completedAt: at(ord),
        delegatedTaskId: N(`node:delegated-child-runs:task:${ord}`),
        ...patch,
      });
    }
    const taskIds = [N("node:delegated-child-runs:task:2")];
    const bounded = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 3 });
    assert.deepEqual(
      [bounded.runsFloor?.id, bounded.runs.map((r) => r.id)],
      [id(11), [2, 3, 4, 11, 12].map(id)],
    );
    const whole = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 100 });
    assert.isUndefined(whole.runsFloor);
    assert.deepEqual(
      whole.runs.map((r) => r.id),
      (yield* store.getThreadRecords(threadId, ["runs"])).runs.map((r) => r.id),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "SQL queue readiness skips held runs and preserves queue marker and restart-cancelled work",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBack("held-queue");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const w = mkWriter(threadId, now, "hq");
      const held: OrchestrationV2Run = {
        ...run,
        status: "queued",
        queueHeld: true,
        explicitQueue: true,
      };
      yield* w.run(run.id, held, "run.updated");
      assert.isFalse(yield* store.canStartQueuedRun(threadId));
      for (const s of (yield* shellsOf(threadId)).both) assert.isTrue(s.handoffBlocked);
      for (const status of ["running", "queued", "completed"] as const) {
        yield* w.run(
          R("held-queue:wake"),
          { ...run, id: R("held-queue:wake"), ordinal: 2, status },
          "run.updated",
        );
        assert.equal(yield* store.canStartQueuedRun(threadId), status === "queued");
      }
      assert.deepEqual((yield* store.getThreadProjection(threadId)).runs[0], held);
      yield* w.run(run.id, { ...run, status: "completed", completedAt: now }, "run.updated");
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* applyEv({
        id: E("ev:rcw:rec"),
        type: "run.background-work-cancelled",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { runId: run.id, restartCancelledBackgroundWork: work },
      });
      for (const c of [
        (yield* store.getThreadProjection(threadId)).runs[0],
        (yield* store.getThreadRecords(threadId, ["runs"], { runIds: [run.id] })).runs[0],
      ])
        assert.deepEqual(
          [c?.status, c?.explicitQueue, c?.restartCancelledBackgroundWork],
          ["completed", true, work],
        );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "SQL and memory shells count active subagents during a running turn without counting owed deliveries",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBack("running-subagent-count");
      const init = yield* store.getThreadProjection(threadId);
      const w = mkWriter(threadId, init.updatedAt, "rsc");
      const owedId = N("node:running-subagent-count:owed");
      const earlier = {
        ...init.runs[0]!,
        status: "completed" as const,
        completedAt: init.updatedAt,
        delegatedCompletion: {
          disposition: "open" as const,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: M("message:running-subagent-count:delivery"),
            taskIds: [owedId],
          },
        },
      };
      yield* w.run(earlier.id, earlier, "run.updated");
      yield* w.sub(owedId, earlier.rootNodeId ?? N("node:rsc:root"), {
        runId: earlier.id,
        childThreadId: T("thread:rsc:owed-child"),
        completionDelivery: { state: "claimed", observedByRunId: null },
        result: "done",
      });
      const add = (
        id: string,
        rId: RunId,
        nId: NodeId,
        ord: number,
        status: "running" | "pending" | "idle" | "completed",
      ) =>
        w.item(
          I(`item:rsc:${id}`),
          sFields(rId, nId, nId, ord, {
            childThreadId: T(`thread:rsc:${id}`),
            prompt: id,
            result: status === "completed" ? "done" : null,
            status,
            completedAt: status === "completed" ? init.updatedAt : null,
          }),
        );
      yield* add("owed", earlier.id, owedId, 1, "completed");
      const settled = yield* store.getThreadShell(threadId);
      assert.isTrue(settled?.pendingBackgroundTasks?.some((t) => t.kind === "subagent") === true);
      assert.equal(settled?.runningSubagentCount, 0);
      const activeRunId = R("run:running-subagent-count:active");
      yield* w.run(activeRunId, {
        ...init.runs[0]!,
        id: activeRunId,
        ordinal: 2,
        status: "running",
        completedAt: null,
      });
      const emit = (id: string, status: "running" | "pending" | "idle" | "completed") =>
        add(id, activeRunId, N(`node:rsc:${id}`), 2, status);
      const assertCount = Effect.fnUntraced(function* (exp: number | undefined) {
        const fromGet = yield* store.getThreadShell(threadId);
        for (const s of [fromGet, ...(yield* shellsOf(threadId)).both])
          assert.deepEqual(
            [s?.status, s?.pendingBackgroundTasks, s?.runningSubagentCount],
            ["running", [], exp],
          );
      });
      yield* emit("a", "running");
      yield* emit("b", "pending");
      yield* emit("idle", "idle");
      yield* assertCount(2);
      yield* emit("a", "completed");
      yield* assertCount(1);
      yield* emit("b", "completed");
      yield* assertCount(undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL projection keeps background and read-state thread updates out of updatedAt", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe("2026-10-06T14:00:00.000Z");
    const threadId = T("thread:background-updates");
    const thread = yield* mkWriter(threadId, at, "bg").thread({ title: "Background updates" });
    const check = Effect.gen(function* () {
      const p = yield* store.getThreadProjection(threadId);
      const t = yield* store.getThread(threadId);
      const sh = yield* store.getThreadShell(threadId);
      const ls = (yield* store.getShellSnapshot()).threads.find((e) => e.id === threadId);
      for (const c of [p.thread, t, sh, ls]) assert.deepEqual(c?.updatedAt, at);
      return p.thread;
    });
    const link: ThreadPullRequestLink = {
      host: "github.com",
      repository: "owner/repository",
      number: 42,
      url: "https://github.com/owner/repository/pull/42",
      source: "manual",
      linkedAt: DateTime.formatIso(at),
      snapshot: null,
      stack: null,
    };
    const bgEv = <K extends ThreadEvType>(
      id: string,
      type: K,
      payload: OrchestrationV2AppThread,
      m: number,
    ) =>
      applyEv(threadEv(`ev:bg:${id}`, type, payload, DateTime.add(at, { minutes: m }))).pipe(
        Effect.andThen(check),
      );
    let curT = yield* bgEv(
      "pr",
      "thread.pull-request-synced",
      { ...thread, pullRequests: [link] },
      45,
    );
    const snapshot = {
      state: "open" as const,
      title: "Ship it",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: DateTime.formatIso(DateTime.add(at, { minutes: 46 })),
      syncedAt: DateTime.formatIso(DateTime.add(at, { minutes: 47 })),
      closedAt: null,
      mergedAt: null,
    };
    yield* applyEv({
      id: E("ev:bg:pr-link"),
      type: "thread.pull-request-link-updated",
      threadId,
      occurredAt: DateTime.add(at, { minutes: 48 }),
      payload: { ...link, snapshot },
    });
    curT = yield* check;
    assert.deepEqual(curT.pullRequests?.[0]?.snapshot, snapshot);
    curT = yield* bgEv("reorder", "thread.active-reordered", { ...curT, activeOrderKey: "a" }, 50);
    curT = yield* bgEv(
      "pin",
      "thread.pinned",
      { ...curT, pinnedAt: DateTime.add(at, { minutes: 52 }), pinOrderKey: "m" },
      52,
    );
    yield* assertShellIdx();
    curT = yield* bgEv(
      "unpin",
      "thread.unpinned",
      { ...curT, pinnedAt: null, pinOrderKey: null },
      55,
    );
    curT = yield* bgEv("visited", "thread.visited", { ...curT, lastVisitedAt: at }, 56);
    curT = yield* bgEv("unread", "thread.marked-unread", { ...curT, lastVisitedAt: null }, 57);
    const wpr = mkWriter(threadId, at, "wpr");
    const relAt = DateTime.add(at, { minutes: 65 });
    const pt = PT("pt:hc");
    const bg = [{ taskId: "watch", kind: "monitor" as const, awaited: true as const }];
    yield* wpr.run(R("run:wpr"), { providerThreadId: pt, userMessageId: M("msg:wpr") });
    const aw = Effect.gen(function* () {
      const sh = yield* store.getThreadShell(threadId);
      assert.deepEqual(
        (yield* store.getShellSnapshot()).threads.find((c) => c.id === threadId)
          ?.pendingBackgroundTasks,
        sh?.pendingBackgroundTasks,
      );
      yield* assertShellIdx();
      return (
        sh &&
        projectThreadAwarenessV2({
          environmentId: EV("env:wpr"),
          project: { title: "Project" },
          thread: sh,
        })
      );
    });
    const atIso = DateTime.formatIso(at);
    yield* applyEv(
      threadEv(
        "ev:wpr:on",
        "thread.pull-request-synced",
        {
          ...curT,
          pullRequests: [
            {
              ...link,
              watch: {
                startedAt: atIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: atIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        },
        at,
      ),
    );
    assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
      {
        taskId: "pull-request-watch:github.com/owner/repository#42",
        description: "Watching pull request #42",
        kind: "monitor",
        awaited: true,
      },
    ]);
    assert.equal((yield* aw)?.phase, "running");
    yield* applyEv(
      threadEv("ev:wpr:off", "thread.pull-request-synced", { ...curT, pullRequests: [link] }, at),
    );
    assert.deepEqual(
      [(yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, (yield* aw)?.phase],
      [[], "completed"],
    );
    yield* wpr.pt(pt, { pendingBackgroundTasks: bg });
    assert.equal((yield* aw)?.phase, "running");
    yield* wpr.pt(pt, { pendingBackgroundTasks: [], updatedAt: relAt }, threadId, relAt);
    const rel = yield* aw;
    assert.deepEqual([rel?.phase, rel?.updatedAt], ["completed", DateTime.formatIso(relAt)]);
    yield* wpr.pt(pt, { pendingBackgroundTasks: bg, updatedAt: relAt }, threadId, relAt);
    yield* wpr.run(
      R("run:wpr:2"),
      { ordinal: 2, providerThreadId: PT("pt:hc:2"), userMessageId: M("msg:wpr") },
      "run.created",
      relAt,
    );
    const recTr = traceSql();
    assert.deepEqual(
      ids(
        (yield* store.getRuntimeRecoveryProjection(threadId).pipe(Effect.withTracer(recTr.tracer)))
          .runs,
      ),
      [R("run:wpr"), R("run:wpr:2")],
    );
    assert.isTrue(
      recTr.statements.length === 1 &&
        recTr.statements[0]!.includes("orchestration_v2_projection_threads"),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads message ordinals through their index", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = T("thread:message-ordinals");
    yield* seedRecordsThread(threadId);
    const w = mkWriter(threadId, recAt(2), "mo");
    const addConv = Effect.fnUntraced(function* (name: string, firstOrd: number) {
      const runId = R(`run:${name}`);
      const nodeId = N(`node:${name}:root`);
      const user = M(`message:${name}:user`);
      const asst = M(`message:${name}:assistant`);
      yield* w.msg(asst, { runId, nodeId, text: `${name} assistant` }, recAt(1));
      yield* w.msg(user, { runId, nodeId, role: "user", text: `${name} user` }, recAt(2));
      yield* w.item(
        I(`item:${name}:0`),
        uFields(runId, firstOrd, user, `${name} user`, { nodeId }),
      );
      for (const idx of [1, 2])
        yield* w.item(
          I(`item:${name}:${idx}`),
          aFields(runId, firstOrd + idx, asst, `${name} assistant ${idx}`, { nodeId }),
        );
      yield* w.item(I(`item:${name}:3`), {
        type: "dynamic_tool",
        runId,
        nodeId,
        ordinal: firstOrd + 3,
        toolName: "tool",
        input: {},
        output: { messageId: user },
      });
      return { user, asst };
    });
    const first = yield* addConv("first", 1);
    const second = yield* addConv("second", 10);
    const tr = traceSql();
    assert.deepEqual(
      ids(
        (yield* store.getThreadRecords(threadId, ["messages"]).pipe(Effect.withTracer(tr.tracer)))
          .messages,
      ),
      [first.user, first.asst, second.user, second.asst],
    );
    yield* assertMsgOrdIdx(
      tr.statements.find((s) => s.includes("MIN(ordinal) AS ordinal")),
      ["thread_id=?"],
    );
    for (const [filter, loaded] of [
      [{ messageIds: [second.asst, first.user] }, [first.user, second.asst]],
      [{ messageRunIds: [R("run:first")] }, [first.user, first.asst]],
      [{ messageRoles: ["user" as const] }, [first.user, second.user]],
    ] as const) {
      const n = traceSql();
      assert.deepEqual(
        ids(
          (yield* store
            .getThreadRecords(threadId, ["messages"], filter)
            .pipe(Effect.withTracer(n.tracer))).messages,
        ),
        [...loaded],
      );
      yield* assertMsgOrdIdx(
        n.statements.find((s) => s.includes("MIN(ordinal) AS ordinal")),
        ["thread_id=?", "<expr>=?"],
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells read a subagent family and a worktree's threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const wt = "/repo/.che/worktrees/family";
    const id = (name: string) => T(`thread:family:${name}`);
    const payloadOf = (x: {
      readonly name: string;
      readonly parent?: string;
      readonly root?: string;
      readonly worktreePath?: string;
      readonly archived?: boolean;
    }) =>
      makeThread(id(x.name), now, {
        creationSource: x.parent === undefined ? "web" : "mcp",
        projectId: P("project:family"),
        title: x.name,
        worktreePath: x.worktreePath ?? null,
        archivedAt: x.archived ? now : null,
        lineage: {
          parentThreadId: x.parent === undefined ? null : id(x.parent),
          relationshipToParent: x.parent === undefined ? null : "subagent",
          rootThreadId: id(x.root ?? x.name),
        },
      });
    for (const x of [
      { name: "root", worktreePath: wt },
      { name: "child", parent: "root", root: "root", worktreePath: wt },
      { name: "grandchild", parent: "child", root: "root" },
      { name: "archived-child", parent: "root", root: "root", worktreePath: wt, archived: true },
      { name: "other", worktreePath: "/repo" },
      { name: "other-child", parent: "other", root: "other", worktreePath: wt },
      { name: "aliased-child", parent: "other", root: "other", worktreePath: `${wt}/` },
      { name: "cased", worktreePath: wt.toUpperCase() },
      { name: "windows", worktreePath: "C:\\Répo\\WT" },
      { name: "nested", worktreePath: `${wt}/nested` },
      { name: "sibling", worktreePath: `${wt}-2` },
    ])
      yield* applyEv(threadCreatedEvent(`event:family:${x.name}`, payloadOf(x), now));
    const family = (tid: ThreadId) =>
      store
        .getShellSnapshot({ location: "active", familyOf: tid })
        .pipe(Effect.map((s) => s.threads.map((t) => t.id)));
    assert.sameMembers(
      [...(yield* family(id("root")))],
      [id("root"), id("child"), id("grandchild")],
    );
    assert.sameMembers(
      [...(yield* family(id("grandchild")))],
      [id("root"), id("child"), id("grandchild")],
    );
    assert.deepEqual([...(yield* family(id("missing")))], []);
    const tr = traceSql();
    assert.sameMembers(
      ids(
        (yield* store
          .getShellSnapshot({ location: "active", worktreePath: wt })
          .pipe(Effect.withTracer(tr.tracer))).threads,
      ),
      [id("root"), id("child"), id("other-child"), id("aliased-child")],
    );
    assert.deepEqual(
      ids(
        (yield* store
          .getShellSnapshot({ location: "active", worktreePath: "c:/Répo/wt/" })
          .pipe(Effect.withTracer(tr.tracer))).threads,
      ),
      [id("windows")],
    );
    const tqs = tr.statements.filter((s) => s.includes("AS latest_run_stop_requested"));
    assert.lengthOf(tqs, 2);
    for (const tq of tqs)
      assert.isFalse((yield* planOf(tq, [])).some((d) => d.startsWith("SCAN t ")));
    yield* applyEv(
      threadEv(
        "event:family:root-deleted",
        "thread.deleted",
        { ...payloadOf({ name: "root", worktreePath: wt }), deletedAt: now },
        now,
      ),
    );
    assert.sameMembers([...(yield* family(id("root")))], [id("child"), id("grandchild")]);
    const wtPaths = yield* store.getThreadWorktreePaths();
    const wtAll = yield* store.getThreadWorktreePaths({ includeArchived: true });
    assert.isTrue(
      wtPaths.some((r) => r.threadId === id("child") && r.worktreePath === wt) &&
        !wtPaths.some(
          (r) =>
            r.threadId === id("root") ||
            r.threadId === id("archived-child") ||
            r.threadId === id("grandchild"),
        ) &&
        wtAll.some((r) => r.threadId === id("archived-child")) &&
        !wtAll.some((r) => r.threadId === id("root")),
    );
    assert.deepEqual(
      yield* store.getThreadLinkMetadata([
        id("root"),
        id("child"),
        id("archived-child"),
        T("unknown"),
      ]),
      {
        [id("child")]: { title: "child", projectId: P("project:family") },
        [id("archived-child")]: { title: "archived-child", projectId: P("project:family") },
      },
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${id("other-child")}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = ${id("aliased-child")}`;
    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [id("child"), id("grandchild")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL list older settled threads below a cursor", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const id = (n: string) => T(`thread:older:${n}`);
    const at = (d: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, d));
    for (const x of [
      { n: "a", s: 5 },
      { n: "b", s: 4 },
      { n: "c", s: 4 },
      { n: "d", s: 3, p: "project:b" },
      { n: "snoozed", s: 2, z: 30 },
      { n: "recent", s: 20 },
      { n: "unsettled", s: null },
      { n: "child", s: 1, sub: true },
      { n: "archived", s: 1, arch: true },
    ]) {
      yield* mkWriter(id(x.n), now, `old:${x.n}`).thread({
        projectId: P(x.p ?? "project:a"),
        title: x.n,
        archivedAt: x.arch ? now : null,
        settledOverride: x.s === null ? null : "settled",
        settledAt: x.s === null ? null : at(x.s),
        snoozedUntil: x.z === undefined ? null : at(x.z),
        lineage: {
          parentThreadId: x.sub ? id("b") : null,
          relationshipToParent: x.sub ? "subagent" : null,
          rootThreadId: x.sub ? id("b") : id(x.n),
        },
      });
    }
    const list = (
      before: { readonly settledAt: string; readonly threadId?: ThreadId },
      limit: number,
      projectIds?: ReadonlyArray<ProjectId>,
    ) => store.listOlderSettledThreads({ before, projectIds, limit });
    const before = { settledAt: DateTime.formatIso(at(10)) };
    assert.deepEqual(yield* list(before, 2), { threadIds: [id("a"), id("b")], counts: [] });
    assert.sameDeepMembers(
      [...(yield* list(before, 0)).counts],
      [
        { projectId: P("project:a"), count: 4 },
        { projectId: P("project:b"), count: 1 },
      ],
    );
    assert.sameDeepMembers(
      [...(yield* list({ settledAt: DateTime.formatIso(at(4)) }, 0)).counts],
      [
        { projectId: P("project:a"), count: 1 },
        { projectId: P("project:b"), count: 1 },
      ],
    );
    assert.deepEqual(
      (yield* list({ settledAt: DateTime.formatIso(at(4)), threadId: id("b") }, 10)).threadIds,
      [id("c"), id("d"), id("snoozed")],
    );
    assert.deepEqual(yield* list(before, 25, []), { threadIds: [], counts: [] });
    yield* assertShellIdx();
    const tr = traceSql();
    assert.deepEqual(yield* list(before, 0, [P("project:b")]).pipe(Effect.withTracer(tr.tracer)), {
      threadIds: [],
      counts: [{ projectId: P("project:b"), count: 1 }],
    });
    yield* assertPlan(
      tr.statements.find((s) => s.includes("WITH older AS")),
      ["orchestration_v2_projection_threads_project_settled_idx"],
    );
    const lk = traceSql();
    assert.deepEqual(
      (yield* store.listActiveThreads(undefined, id("d")).pipe(Effect.withTracer(lk.tracer))).map(
        (r) => r.id,
      ),
      [id("d")],
    );
    assert.deepEqual(yield* store.listActiveThreads(P("project:a"), id("d")), []);
    assert.deepEqual(yield* store.listActiveThreads(undefined, id("archived")), []);
    assert.match(
      (yield* planOf(
        lk.statements.find((s) => s.includes("FROM orchestration_v2_projection_threads t")),
      )).join("\n"),
      /SEARCH t .*\(thread_id=\?\)/,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new settlement of a worktree thread queues its settle script in the same write", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const at = (d: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, d));
    const settle = Effect.fnUntraced(function* (name: string, d: number) {
      const t = yield* store.getThread(T(`thread:settle-script:${name}`));
      yield* applyEv(
        threadEv(
          `ev:ss:${name}:${d}`,
          "thread.settled",
          { ...t, settledOverride: "settled", settledAt: at(d) },
          now,
        ),
      );
    });
    const queued = () =>
      sql<{
        readonly threadId: string;
        readonly settledAt: string;
      }>`SELECT thread_id AS "threadId", settled_at AS "settledAt" FROM pending_settle_scripts ORDER BY thread_id`;
    yield* mkWriter(T("thread:settle-script:worktree"), now, "ss:wt").thread({
      projectId: P("project:a"),
      worktreePath: "/worktrees/a",
      snoozedUntil: null,
    });
    yield* mkWriter(T("thread:settle-script:local"), now, "ss:lc").thread({
      projectId: P("project:a"),
      worktreePath: null,
      snoozedUntil: null,
    });
    yield* settle("worktree", 1);
    yield* settle("local", 1);
    assert.deepEqual(yield* queued(), [
      { threadId: "thread:settle-script:worktree", settledAt: DateTime.formatIso(at(1)) },
    ]);
    yield* sql`DELETE FROM pending_settle_scripts`;
    yield* settle("worktree", 1);
    assert.deepEqual(yield* queued(), []);
    yield* settle("worktree", 2);
    assert.deepEqual(yield* queued(), [
      { threadId: "thread:settle-script:worktree", settledAt: DateTime.formatIso(at(2)) },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25806
it.effect("SQL snapshot windows keep cards for requests still pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = T("thread:pending-request-window");
    const w = mkWriter(threadId, now, "prw");
    yield* w.thread({ title: "Pending request window" });
    let ord = 0;
    const cap = { type: "live" as const, providerSessionId: PS("session:pending-request-window") };
    const q = {
      id: "scope",
      header: "Scope",
      question: "Scope?",
      options: [{ label: "All", description: "All" }],
    };
    for (let turn = 1; turn <= THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 4; turn += 1) {
      const runId = R(`run:prw:${turn}`);
      const nodeId = N(`node:prw:${turn}`);
      const msgId = M(`msg:prw:${turn}`);
      yield* w.run(runId, { ordinal: turn, userMessageId: msgId, rootNodeId: nodeId });
      yield* w.item(
        I(`item:prw:message:${turn}`),
        uFields(runId, ++ord, msgId, `Turn ${turn}`, { nodeId }),
      );
      if (turn === 1) {
        for (const [id, kind, status] of [
          ["q:p", "user_input", "pending"],
          ["a:p", "command", "pending"],
          ["q:r", "user_input", "resolved"],
        ] as const) {
          yield* w.req(RR(`req:prw:${id}`), nodeId, kind, { status, responseCapability: cap });
          const base = { runId, nodeId, ordinal: ++ord, requestId: RR(`req:prw:${id}`) };
          yield* w.item(
            I(`item:prw:${id}`),
            kind === "command"
              ? {
                  ...base,
                  type: "approval_request",
                  status: "running",
                  requestKind: "command",
                  prompt: "rm -rf build",
                }
              : {
                  ...base,
                  type: "user_input_request",
                  ...(status === "pending" ? { status: "running" } : {}),
                  questions: [q],
                },
          );
        }
      }
    }
    const tr = traceSql();
    const snap = yield* store
      .getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })
      .pipe(Effect.withTracer(tr.tracer));
    const plan = yield* planOf(
      tr.statements.find(
        (s) =>
          s.includes("FROM orchestration_v2_projection_runtime_requests AS request") &&
          s.includes("SELECT item.payload_json"),
      ),
    );
    assert.include(plan[0], "orchestration_v2_projection_runtime_requests_thread_status_idx");
    assert.include(plan[1], "orchestration_v2_projection_turn_items_node_ordinal_idx");
    const bounded = buildBoundedThreadProjection({
      projection: snap.projection,
      snapshotSequence: snap.snapshotSequence,
    });
    assert.isTrue(bounded.hasMoreHistory);
    assert.notInclude(ids(bounded.projection.turnItems), I("item:prw:q:r"));
    for (const p of [snap.projection, bounded.projection]) {
      hasAll(
        new Set(sids(p.visibleTurnItems)),
        [I("item:prw:message:1"), I("item:prw:q:p"), I("item:prw:a:p")],
        false,
      );
      hasAll(new Set(ids(p.turnItems)), [I("item:prw:q:p"), I("item:prw:a:p")]);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL snapshot windows leave handoff bodies in SQLite without changing the wire", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = T("thread:handoff-window");
    const w = mkWriter(threadId, now, "hw");
    yield* w.thread({ title: "Handoff window" });
    const ptId = PT("provider-thread:handoff-window");
    const earlierId = I("item:handoff-window:earlier");
    const events = (
      [
        ["ready", "ready"],
        ["shown", "superseded"],
        ["old", "superseded"],
      ] as const
    ).map(([id, status]) =>
      mkHandoff(`ev:hw:${id}`, threadId, CH(`handoff:hw:${id}`), R("run:hw"), ptId, now, {
        fromProviderThreadIds: [ptId],
        status,
        summaryText: `Summary ${id}`,
        history: {
          messages: [
            {
              role: "user",
              text: "Earlier request ".repeat(1_000),
              threadId,
              runId: null,
              itemId: earlierId,
              providerThreadId: ptId,
              status: "completed",
              kind: "user_message",
            },
          ],
          coverage: "full",
          omittedItems: 0,
        },
        delivery: { nativeThreadId: "native", status: "injected", itemIds: [earlierId] },
      }),
    );
    for (const ev of events) yield* applyEv(ev);
    yield* w.item(I("item:hw:handoff"), {
      type: "handoff",
      contextHandoffId: events[1]!.payload.id,
      fromProviderThreadIds: [ptId],
      toProviderThreadId: ptId,
      fromProviderInstanceIds: [providerInstanceId],
      toProviderInstanceId: providerInstanceId,
      strategy: "full_thread_summary",
    });
    const win = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    assert.deepEqual(ids(win.projection.contextHandoffs), [
      events[0]!.payload.id,
      events[1]!.payload.id,
    ]);
    for (const r of win.projection.contextHandoffs) {
      assert.isUndefined(r.history);
      assert.deepEqual(r.delivery, { nativeThreadId: "native", status: "injected", itemIds: [] });
    }
    const payloads = events.map((e) => e.payload);
    assert.deepEqual(
      (yield* store.getThreadSnapshot(threadId)).projection.contextHandoffs,
      payloads,
    );
    assert.deepEqual(
      buildBoundedThreadStreamSnapshot(win),
      buildBoundedThreadStreamSnapshot({
        ...win,
        projection: { ...win.projection, contextHandoffs: payloads.slice(0, 2) },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  it.effect("indexes streamed payload timestamps without parsing the payload JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tid = yield* addRolledBack("streamed-payload-parse");
      const rId = R("run:streamed-payload-parse:rolled-back");
      const createdAt = DateTime.makeUnsafe("2026-01-02T03:04:05.006Z");
      const updatedAt = DateTime.makeUnsafe("2026-01-02T03:04:06.007Z");
      const text = "x".repeat(128 * 1024);
      const [mId, iId] = [M("message:streamed-payload-parse"), I("item:streamed-payload-parse")];
      const w = mkWriter(tid, createdAt, "spp");
      const parsed = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (spy) =>
          Effect.gen(function* () {
            yield* w.msg(
              mId,
              { creationSource: "server", runId: rId, text, streaming: true, createdAt, updatedAt },
              updatedAt,
            );
            yield* w.item(
              iId,
              aFields(rId, 1, mId, text, {
                status: "running",
                title: "Assistant",
                streaming: true,
                startedAt: createdAt,
                completedAt: null,
                updatedAt,
              }),
              updatedAt,
            );
            return spy.mock.calls
              .filter(([j]) => typeof j === "string" && j.includes(text))
              .map(([j]) => (JSON.parse(j) as { readonly id: string }).id);
          }),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      assert.deepStrictEqual(parsed, []);
      assert.deepStrictEqual(
        yield* sql`SELECT created_at, updated_at FROM orchestration_v2_projection_messages WHERE message_id = ${mId}`,
        [{ created_at: DateTime.formatIso(createdAt), updated_at: DateTime.formatIso(updatedAt) }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT updated_at FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${iId}`,
        [{ updated_at: DateTime.formatIso(updatedAt) }],
      );
    }),
  );

  it.effect("command reads skip finished leaf nodes and settled subagents with indexed plans", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const sharedSession = PS("session:settled-subagents:shared");
      const now = yield* DateTime.now;
      const tid = yield* addRolledBack("settled-leaf-nodes");
      const w = mkWriter(tid, now, "sln");
      const settledRun = (yield* store.getThreadProjection(tid)).runs[0]!;
      const activeRun = {
        ...settledRun,
        id: R("run:sln:active"),
        ordinal: 2,
        userMessageId: M("msg:sln:active"),
        rootNodeId: N("node:sln:active-root"),
        status: "running" as const,
        completedAt: null,
      };
      yield* w.run(activeRun.id, activeRun);
      const nodes = [
        ["settled-root", settledRun, "root_turn", "completed"],
        ["settled-tool", settledRun, "tool_call", "completed"],
        ["settled-message", settledRun, "assistant_message", "failed"],
        ["settled-reasoning", settledRun, "reasoning", "cancelled"],
        ["settled-subagent", settledRun, "subagent", "completed"],
        ["settled-run-live-tool", settledRun, "tool_call", "running"],
        ["settled-run-todo", settledRun, "todo_list", "running"],
        ["active-run-done-tool", activeRun, "tool_call", "completed"],
        ["active-run-todo", activeRun, "todo_list", "running"],
      ] as const;
      for (const [name, run, kind, status] of nodes) {
        const id = N(`node:sln:${name}`);
        yield* w.node(id, {
          runId: run.id,
          rootNodeId: kind === "root_turn" ? id : run.rootNodeId!,
          parentNodeId: kind === "root_turn" ? null : run.rootNodeId,
          kind,
          status,
          countsForRun: kind === "root_turn",
          completedAt: status === "running" ? null : now,
        });
        if (kind === "todo_list")
          yield* applyEv({
            id: E(`ev:sln:plan:${name}`),
            type: "plan.updated",
            threadId: tid,
            runId: run.id,
            nodeId: id,
            driver,
            occurredAt: now,
            payload: {
              id: PlanId.make(`plan:sln:${name}`),
              threadId: tid,
              runId: run.id,
              nodeId: id,
              status: "active",
              kind: "todo_list",
              steps: [],
            },
          });
      }
      const cpId = CP("checkpoint:sln:earlier-run");
      yield* w.cp(cpId, CS("scope:sln:root"), R("run:sln:earlier"), N("node:sln:earlier-root"), 1);
      const nodeNames = (rec: { readonly nodes: ReadonlyArray<{ readonly id: string }> }) =>
        rec.nodes
          .map((n) => n.id.replace("node:sln:", ""))
          .filter((n) => nodes.some(([c]) => c === n))
          .toSorted();
      assert.deepEqual(
        nodeNames(yield* store.getThreadRecords(tid, ["nodes"], { omitSettledLeafNodes: true })),
        [
          "active-run-done-tool",
          "active-run-todo",
          "settled-root",
          "settled-run-live-tool",
          "settled-run-todo",
          "settled-subagent",
        ],
      );
      assert.deepEqual(
        nodeNames(yield* store.getThreadRecords(tid, ["nodes"])),
        nodes.map(([n]) => n).toSorted(),
      );
      const liveWin = (yield* store.getThreadSnapshotWindow(tid, { rowLimit: 1 })).projection;
      assert.deepEqual(
        [nodeNames(liveWin), liveWin.plans.map((p) => p.id), liveWin.checkpoints.map((c) => c.id)],
        [
          ["active-run-todo", "settled-run-live-tool"],
          [PlanId.make("plan:sln:active-run-todo")],
          [cpId],
        ],
      );

      const subs = [
        ["delivered", settledRun, "completed", "delivered"],
        ["acknowledged", settledRun, "failed", "acknowledged"],
        ["disposed", settledRun, "cancelled", "disposed"],
        ["pending-delivery", settledRun, "completed", "pending"],
        ["claimed", settledRun, "completed", "claimed"],
        ["no-delivery", settledRun, "interrupted", null],
        ["running", settledRun, "running", null],
        ["active-run-delivered", activeRun, "completed", "delivered"],
      ] as const;
      const children: Partial<Record<(typeof subs)[number][0], ThreadId>> = {
        delivered: T("thread:ss:a"),
        running: T("thread:ss:a"),
        "no-delivery": T("thread:ss:b"),
      };
      for (const [idx, [name, run, status, delivery]] of subs.entries()) {
        const [id, ptId, child] = [
          N(`node:ss:${name}`),
          PT(`pt:ss:${name}`),
          children[name] ?? null,
        ];
        yield* w.item(
          I(`item:ss:${name}`),
          sFields(run.id, id, id, 100 + idx, {
            status: status === "running" ? "running" : "completed",
            title: name,
            completedAt: status === "running" ? null : now,
            childThreadId: child,
          }),
        );
        yield* w.sub(id, run.rootNodeId!, {
          runId: run.id,
          providerThreadId: ptId,
          childThreadId: child,
          title: name,
          startedAt: name === "running" ? null : now,
          status,
          ...(delivery === null
            ? {}
            : { completionDelivery: { state: delivery, observedByRunId: null } }),
        });
        yield* w.node(id, {
          runId: run.id,
          rootNodeId: run.rootNodeId!,
          parentNodeId: run.rootNodeId,
          kind: "subagent",
          status,
          completedAt: status === "running" ? null : now,
        });
        yield* w.pt(
          ptId,
          {
            providerSessionId: name === "acknowledged" ? sharedSession : null,
            lastRunOrdinal: null,
            firstRunOrdinal: null,
          },
          T(`thread:ss:c:${name}`),
        );
      }
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id) VALUES (${sharedSession}, ${tid})`;
      const kept = [
        "active-run-delivered",
        "claimed",
        "no-delivery",
        "pending-delivery",
        "running",
      ];
      const tr = traceSql();
      const rec = yield* store
        .getThreadRecords(tid, ["nodes", "providerThreads"], {
          omitSettledLeafNodes: true,
          omitSettledSubagentRecords: true,
        })
        .pipe(Effect.withTracer(tr.tracer));
      assert.deepEqual(
        rec.nodes
          .flatMap((n) => (n.kind === "subagent" ? [n.id.split(":").at(-1)] : []))
          .toSorted(),
        [...kept, "settled-subagent"],
      );
      assert.deepEqual(rec.providerThreads.map((p) => p.id.split(":").at(-1)).toSorted(), [
        "acknowledged",
        ...kept,
      ]);
      assert.lengthOf(
        (yield* store.getThreadRecords(tid, ["providerThreads"])).providerThreads,
        subs.length,
      );
      yield* sql`ANALYZE orchestration_v2_projection_provider_threads`;
      yield* sql`DELETE FROM sqlite_stat1 WHERE tbl = 'orchestration_v2_projection_provider_threads'`;
      for (const [idx, stat] of [
        ["sqlite_autoindex_orchestration_v2_projection_provider_threads_1", "5531 1"],
        ["orchestration_v2_projection_provider_threads_thread_idx", "5531 1"],
        ["orchestration_v2_projection_provider_threads_owner_idx", "5531 5531"],
        ["orchestration_v2_projection_provider_threads_session_idx", "5531 2766"],
      ] as const)
        yield* sql`INSERT INTO sqlite_stat1 VALUES ('orchestration_v2_projection_provider_threads', ${idx}, ${stat})`;
      yield* sql`ANALYZE sqlite_schema`;
      for (const [table, seeks] of [
        [
          "nodes",
          [
            "SEARCH node USING INTEGER PRIMARY KEY",
            "SEARCH settled USING COVERING INDEX",
            "SEARCH settled_node USING COVERING INDEX",
            "subagents_settled_idx (thread_id=?)",
            "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
          ],
        ],
        [
          "provider_threads",
          [
            "SEARCH orchestration_v2_projection_provider_threads USING INTEGER PRIMARY KEY",
            "provider_threads_session_idx (provider_session_id=?)",
            "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
          ],
        ],
      ] as const)
        assert.notInclude(
          yield* assertPlan(
            tr.statements.find((s) => s.includes(`FROM orchestration_v2_projection_${table}`)),
            seeks,
          ),
          `SCAN orchestration_v2_projection_${table}`,
        );
      const subNames = (x: {
        readonly subagents: ReadonlyArray<{ readonly title: string | null }>;
      }) => x.subagents.map((s) => s.title ?? "").toSorted();
      assert.deepEqual(
        subNames(yield* store.getThreadRecords(tid, ["subagents"], { omitSettledSubagents: true })),
        kept,
      );
      const allTasks = traceSql();
      const full = yield* store
        .getThreadRecords(tid, ["subagents"])
        .pipe(Effect.withTracer(allTasks.tracer));
      assert.deepEqual(
        full.subagents.map((task) => task.title),
        [
          "running",
          ...subs
            .map(([n]) => n)
            .filter((n) => n !== "running")
            .toSorted(),
        ],
      );
      const fullPlan = yield* assertPlan(
        allTasks.statements.find((s) =>
          s.includes("FROM orchestration_v2_projection_subagents AS subagent"),
        ),
        ["subagents_thread_idx (thread_id=?)"],
      );
      assert.notInclude(fullPlan, "TEMP B-TREE", fullPlan);
      const delId = N("node:ss:delivered");
      const forTask = yield* store.getThreadRecords(tid, ["subagents", "nodes", "turnItems"], {
        omitSettledSubagents: { except: [delId] },
        nodeIds: [N("node:sln:settled-tool")],
        turnItemNodeIds: [delId],
      });
      assert.deepEqual(
        [subNames(forTask), nodeNames(forTask), forTask.turnItems.map((i) => i.title)],
        [[...kept, "delivered"].toSorted(), ["settled-tool"], ["delivered"]],
      );
      assert.strictEqual(yield* store.getSubagentCount(tid), subs.length);
      assert.deepEqual(
        [...(yield* store.listAppOwnedChildThreadIds(tid))],
        [children.delivered, children["no-delivery"]],
      );
      const shTr = traceSql();
      yield* store.getThreadShell(tid).pipe(Effect.withTracer(shTr.tracer));
      const searches = (yield* planOf(
        shTr.statements.find((s) => s.includes("FROM orchestration_v2_projection_subagents task")),
      )).filter((d) => d.startsWith("SEARCH "));
      const hold = searches.findIndex((d) => d.startsWith("SEARCH task "));
      assert.isAtLeast(hold, 0);
      assert.include(searches[hold], "orchestration_v2_projection_subagents_settled_idx");
      assert.include(
        searches[hold + 1],
        "SEARCH r USING INDEX sqlite_autoindex_orchestration_v2_projection_runs_1",
      );
      assert.include(
        searches[hold + 2],
        "SEARCH i USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
      );
    }),
  );

  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const tid = T("thread:provider-usage-reload");
      const w = mkWriter(tid, yield* DateTime.now, "pu");
      const [ptId, turnId, nodeId] = [PT("pt:pu"), PV("turn:pu"), N("node:pu")];
      const u = (usedTokens: number, inputTokens: number, outputTokens: number, s: number) => ({
        usedTokens,
        maxTokens: 200_000,
        inputTokens,
        outputTokens,
        updatedAt: `2026-08-29T12:00:0${s}.000Z`,
      });
      const [u1, u2] = [u(12_000, 11_000, 1_000, 0), u(18_000, 16_000, 2_000, 1)];
      yield* w.thread({ title: "Provider usage reload" });
      yield* w.turn(turnId, ptId, nodeId, 1, { status: "running", tokenUsage: u1 });
      yield* w.turn(turnId, ptId, nodeId, 1);
      const t = (yield* store.getThreadProjection(tid)).providerTurns[0];
      assert.deepEqual([t?.status, t?.tokenUsage], ["completed", u1]);
      yield* w.turn(turnId, ptId, nodeId, 1, { tokenUsage: u2 });
      assert.deepEqual((yield* store.getThreadProjection(tid)).providerTurns[0]?.tokenUsage, u2);
    }),
  );

  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const tid = T("thread:bounded-sql-history");
      const w = mkWriter(tid, now, "bsh");
      const itemOf = (o: number) => I(`turn-item:bounded-sql-history:${o}`);
      const runOf = (o: number) => R(`run:bounded-sql-history:${o}`);
      let rev = 0;
      const committed = <A1, E1, R1>(read: Effect.Effect<A1, E1, R1>) =>
        sqlMarker(`ev:bsh:rev:${++rev}`, tid, rev, nowIso).pipe(Effect.andThen(read));
      const historyPage = (...args: Parameters<typeof store.getThreadHistoryPage>) =>
        committed(store.getThreadHistoryPage(...args));
      const win = (
        rowLimit: number,
        opts: Omit<
          NonNullable<Parameters<typeof store.getThreadSnapshotWindow>[1]>,
          "rowLimit"
        > = {},
      ) => store.getThreadSnapshotWindow(tid, { rowLimit, ...opts });
      const setRangeCmd = (from: number, to: number) =>
        sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution', '$.input', 'echo', '$.output', 'ok', '$.exitCode', 0) WHERE thread_id = ${tid} AND ordinal BETWEEN ${from} AND ${to}`;
      const setType = (ord: number, type: "command_execution" | "user_message") =>
        type === "command_execution"
          ? sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution', '$.input', 'echo', '$.output', 'ok', '$.exitCode', 0) WHERE thread_id = ${tid} AND ordinal = ${ord}`
          : sql`UPDATE orchestration_v2_projection_turn_items SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message') WHERE thread_id = ${tid} AND ordinal = ${ord}`;
      const newestCur = cur(tid, itemOf(1_000), 1_000);
      yield* w.thread({ title: "Bounded SQL history" });
      yield* sqlRuns(
        ordsFrom(1, 1_000).map((o) =>
          makeRun(tid, runOf(o), now, {
            ordinal: o,
            userMessageId: M(`message:bounded-sql-history:${o}`),
            rootNodeId: N(`node:bounded-sql-history:${o}`),
          }),
        ),
        nowIso,
      );
      yield* sqlItems(
        ordsFrom(1, 1_000).map((o) =>
          makeTurnItem(
            tid,
            itemOf(o),
            now,
            o === 1 || o === 1_000
              ? uFields(runOf(o), o, M(`message:bounded-sql-history:${o}`), `Turn ${o}`)
              : cFields(runOf(o), o, `echo ${o}`, { title: `command ${o}` }),
          ),
        ),
        nowIso,
      );
      for (const o of [1, 1_000])
        yield* w.msg(M(`message:bounded-sql-history:${o}`), {
          runId: runOf(o),
          nodeId: N(`node:bounded-sql-history:${o}`),
          role: "user",
          text: `Turn ${o}`,
        });
      const [scopeId, baseCp, repoCp] = [
        CS("scope:bsh:root"),
        CP("cp:bsh:base"),
        CP("cp:bsh:repo"),
      ];
      const repoScope = mkScope(
        "ev:bsh:rs",
        tid,
        CS("scope:bsh:repo"),
        runOf(1),
        N("node:bsh:1"),
        now,
        {
          parentScopeId: scopeId,
          kind: "manual",
          ordinalWithinParent: 1,
          advancesAppRunCount: false,
          cwd: "/repo/worktree/api",
          label: "api",
          repositoryPath: "/repo/worktree/api",
        },
      );
      yield* w.scope(scopeId, runOf(1_000), N("node:bsh:1000"), { cwd: "/repo/worktree" });
      yield* w.cp(baseCp, scopeId, null, N("node:bsh:1"), 0, { appRunOrdinal: null });
      yield* applyEv(repoScope);
      yield* w.cp(repoCp, repoScope.payload.id, runOf(1_000), N("node:bsh:1000"), 1_000, {
        appRunOrdinal: null,
        files: [{ path: "src/main.ts", kind: "modified", additions: 1, deletions: 0 }],
      });
      const [firstSnap, ...otherSnaps] = yield* Effect.all(
        Array.from({ length: 4 }, () => win(76)),
        { concurrency: 4 },
      );
      const fp = firstSnap!.projection;
      assert.deepEqual(
        [
          fp.turnItems.length,
          fp.runs.length,
          fp.visibleTurnItems.length,
          fp.turnItems[0]?.ordinal,
          fp.turnItems.at(-1)?.ordinal,
          ids(fp.messages),
          ids(fp.checkpoints),
        ],
        [76, 76, 76, 925, 1_000, [M("message:bounded-sql-history:1000")], [repoCp, baseCp]],
      );
      assert.deepEqual(fp.checkpointScopes, [fp.checkpointScopes[0]!, repoScope.payload]);
      for (const s of otherSnaps) assert.deepEqual(s, firstSnap);
      const humanWin = () => win(77, { userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns });
      assert.lengthOf(
        (yield* humanWin()).projection.turnItems,
        THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      );
      yield* setType(1_000, "command_execution");
      assert.lengthOf((yield* humanWin()).projection.turnItems, 77);
      yield* setType(1_000, "user_message");

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message', payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', ${"x".repeat(40_000)}, '$.messageId', turn_item_id, '$.streaming', json('false')) WHERE thread_id = ${tid} AND ordinal BETWEEN 2 AND 70`;
      let materialized = 0;
      const bytePage = yield* historyPage(tid, cur(tid, itemOf(71), 70)).pipe(
        Effect.provideService(Statement.CurrentTransformer, (stmt) => {
          const [q, p] = stmt.compile();
          if (
            q.includes("SELECT item.thread_id, item.turn_item_id, item.payload_json") &&
            typeof p[0] === "string"
          )
            materialized += (JSON.parse(p[0]) as ReadonlyArray<unknown>).length;
          return Effect.succeed(stmt);
        }),
      );
      assert.isTrue(bytePage.items.length > 0 && bytePage.items.length < 70);
      assert.isAtMost(materialized, bytePage.items.length + 2);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bytePage.items), "utf8"),
        OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
      const byteIds = sids(bytePage.items);
      for (let next = bytePage.nextCursor, n = 0; next !== null; n += 1) {
        assert.isBelow(n, 70);
        const p = yield* historyPage(tid, next);
        byteIds.unshift(...sids(p.items));
        next = p.nextCursor;
      }
      assert.deepEqual(byteIds, ordsFrom(1, 70).map(itemOf));
      yield* setRangeCmd(2, 70);

      const [m1, mLast, mAbs] = [
        M("message:bounded-sql-history:1"),
        M("message:bounded-sql-history:1000"),
        M("message:bsh:absent"),
      ];
      const msgTr = traceSql();
      const sel = yield* store
        .getMessagesById(tid, [m1, mLast, m1, mAbs])
        .pipe(Effect.withTracer(msgTr.tracer));
      assert.isFalse(msgTr.statements.some((q) => q.includes("turn_items")));
      assert.deepEqual([sel.size, sel.has(mAbs)], [2, false]);
      assert.equal((yield* store.getMessagesById(tid, [])).size, 0);
      assert.equal((yield* store.getMessagesById(T("other"), [m1])).size, 0);
      for (const m of (yield* store.getThreadRecords(tid, ["messages"])).messages)
        assert.deepEqual(sel.get(m.id), m);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn', '$.attachments', json('[]')) WHERE thread_id = ${tid} AND ordinal BETWEEN 600 AND 644`;
      assert.strictEqual(
        (yield* historyPage(tid, cur(tid, itemOf(645), 644), itemOf(600))).items[0]?.sourceItemId,
        itemOf(600),
      );
      yield* setRangeCmd(600, 644);
      yield* setType(1, "command_execution");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run:bounded-sql-history:400', type = CASE ordinal WHEN 400 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END, payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:400', '$.message', 'Stop', '$.type', CASE ordinal WHEN 400 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END) WHERE thread_id = ${tid} AND ordinal IN (400, 580)`;
      const intIds = sids((yield* historyPage(tid, cur(tid, itemOf(590), 589))).items);
      assert.isTrue(
        intIds.includes(itemOf(580)) &&
          intIds.includes(itemOf(400)) &&
          !intIds.includes(itemOf(401)),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run:bounded-sql-history:' || ordinal, type = 'command_execution', payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:' || ordinal, '$.type', 'command_execution') WHERE thread_id = ${tid} AND ordinal IN (400, 580)`;
      yield* setType(1, "user_message");

      const subId = N("node:bsh:sub");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'subagent', payload_json = json_set(payload_json, '$.type', 'subagent', '$.subagentId', ${subId}, '$.origin', 'provider_native', '$.driver', ${driver}, '$.providerInstanceId', ${providerInstanceId}, '$.childThreadId', json('null'), '$.prompt', 'Look', '$.result', 'Done') WHERE thread_id = ${tid} AND ordinal = 580`;
      yield* w.sub(subId, N("node:bsh:580"), {
        runId: runOf(580),
        origin: "provider_native",
        prompt: "Look",
        title: "Old child",
        model: "claude-haiku-4-5-20251001",
        result: "Done",
      });
      assert.deepEqual((yield* win(76)).projection.subagents, []);
      assert.deepEqual(
        (yield* historyPage(tid, cur(tid, itemOf(590), 589))).subagents?.map((a) => [
          a.id,
          a.model,
        ]),
        [[subId, "claude-haiku-4-5-20251001"]],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${subId}`;
      yield* setType(580, "command_execution");

      yield* setType(1, "command_execution");
      const pageRec = compileRec();
      const olderCur = cur(tid, itemOf(990), 989);
      for (const workMode of [undefined, "deferred"] as const) {
        const read = (through?: string) =>
          store.getThreadHistoryPage(tid, olderCur, through, false, workMode);
        const page = yield* committed(pageRec.provide(read()));
        assert.deepEqual(
          page.items.map((r) => r.item.ordinal),
          ordsFrom(
            990 - OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems,
            OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems,
          ),
        );
        assert.strictEqual(
          decodeThreadHistoryCursor(page.nextCursor!).p,
          989 - OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems,
        );
        let scans = 0;
        yield* read(itemOf(950)).pipe(
          Effect.provideService(Statement.CurrentTransformer, (s) => {
            if (s.compile()[0].includes("item.inline_work_output = 1")) scans += 1;
            return Effect.succeed(s);
          }),
        );
        assert.strictEqual(scans, 0);
      }
      for (const [view, ords] of [
        ["activity", ordsFrom(902, 20)],
        ["messages", [1_000]],
      ] as const) {
        const page = yield* committed(
          pageRec.provide(store.getTimelinePage(tid, { afterPosition: 900, limit: 20, view })),
        );
        assert.deepEqual(
          page.items.map((r) => [r.item.ordinal, r.position]),
          ords.map((o) => [o, o - 1]),
        );
        assert.strictEqual(page.totalItems, 1_000);
      }
      yield* withCopy("history-page-steps", (copy) =>
        Effect.sync(() => {
          const isCount = ([q]: Compiled) => /COUNT\(\*\)|OFFSET/.test(q);
          for (const [q, p] of pageRec.compiled.filter(isCount)) {
            const details = copy
              .prepare(`EXPLAIN QUERY PLAN ${q}`)
              .all(...(p as ReadonlyArray<NodeSqlite.SQLInputValue>))
              .map((r) => String(r.detail))
              .filter((d) => d.includes("orchestration_v2_projection_turn_items"));
            assert.isTrue(
              details.every((d) => d.includes("COVERING INDEX")),
              details.join("\n"),
            );
          }
          assertStepRatio(
            copy,
            pageRec.compiled.filter((s) => !isCount(s)),
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 400",
          );
        }),
      );
      const setOldStatus = (s: "rolled_back" | "completed") =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${s}, payload_json = json_set(payload_json, '$.status', ${s}) WHERE thread_id = ${tid} AND ordinal BETWEEN 100 AND 109`;
      yield* setOldStatus("rolled_back");
      assert.strictEqual(
        decodeThreadHistoryCursor((yield* historyPage(tid, olderCur)).nextCursor!).p,
        989 - OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems - 10,
      );
      const shifted = yield* committed(
        store.getTimelinePage(tid, { afterPosition: 900, limit: 1, view: "activity" }),
      );
      assert.deepEqual([shifted.totalItems, shifted.items[0]?.item.ordinal], [990, 912]);
      yield* setOldStatus("completed");
      yield* setType(1, "user_message");

      yield* assertPlan(
        `WITH selected AS (SELECT run_id, type FROM orchestration_v2_projection_turn_items WHERE thread_id = '${tid}' ORDER BY ordinal DESC, turn_item_id DESC LIMIT 77) SELECT request.payload_json FROM orchestration_v2_projection_turn_items AS request WHERE request.run_id IN (SELECT run_id FROM selected WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL) AND request.type = 'run_interrupt_request'`,
        ["orchestration_v2_projection_turn_items_run_ordinal_idx"],
      );
      const older = yield* store.getThreadSnapshotWindow(tid, {
        rowLimit: 76,
        anchorItemId: itemOf(925),
      });
      assert.deepEqual(
        [
          older.projection.turnItems.length,
          older.projection.turnItems[0]?.ordinal,
          older.projection.turnItems.at(-1)?.ordinal,
        ],
        [76, 850, 925],
      );
      assert.isNull(yield* store.getTurnItem({ threadId: T("other"), itemId: itemOf(925) }));

      const pageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const bnd = (
        p: Effect.Success<ReturnType<typeof win>>["projection"],
        maxUserTurns?: number,
      ) =>
        buildBoundedThreadProjection({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns },
          projection: p,
          snapshotSequence: 0,
        });
      const sharedRun = runOf(1);
      const updRun = (id: RunId, status: string) =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${id}`;
      yield* setType(1_000, "command_execution");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun}, payload_json = json_set(payload_json, '$.runId', ${sharedRun}) WHERE thread_id = ${tid}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 1000, payload_json = json_set(payload_json, '$.ordinal', 1000) WHERE thread_id = ${tid} AND ordinal = 999`;
      const defTr = traceSql();
      const defWin = () => win(pageLimit, { userTurnLimit: 10, deferWork: true });
      const firstDef = yield* defWin().pipe(Effect.withTracer(defTr.tracer));
      const defPlan = yield* sql.unsafe<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>(
        `EXPLAIN QUERY PLAN ${defTr.statements.find((s) => s.includes("blocked_runs AS MATERIALIZED"))!}`,
      );
      const mat = defPlan.find((r) => r.detail === "MATERIALIZE blocked_runs")!;
      assert.include(
        defPlan.find((r) => r.parent === mat.id && r.detail.startsWith("SEARCH "))?.detail ?? "",
        "run_id=?",
      );
      assert.lengthOf(firstDef.projection.visibleTurnItems, 3);
      assert.equal(firstDef.projection.visibleTurnItems[0]?.sourceItemId, itemOf(1));
      const anchor = firstDef.projection.visibleTurnItems[1]!;
      assert.equal(anchor.item.deferredWork?.itemCount, 999);
      const workRes = yield* committed(
        collectWork(tid, anchor.sourceItemId, anchor.item.deferredWork!.cursor),
      );
      assert.isAtLeast(workRes.pages.length, 3);
      let seenWork = 0;
      for (const pg of workRes.pages) {
        assert.isAtMost(pg.items.length, OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems);
        seenWork += pg.items.length;
        if (pg.nextCursor !== null)
          assert.equal(decodeThreadHistoryCursor(pg.nextCursor).p, 1_000 - seenWork);
      }
      assert.deepEqual(
        workRes.pages.toReversed().flatMap((p) => sids(p.items)),
        [...ordsFrom(2, 997).map(itemOf), itemOf(1_000), itemOf(999)],
      );

      for (const inline of [
        { toolName: "che-code.delegate_task" },
        { toolName: "mcp__docs__search", output: { next: "Delegate-Task" } },
        { toolName: "mcp__docs__chart", output: { [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" } } },
      ]) {
        yield* w.item(itemOf(2), {
          type: "dynamic_tool",
          runId: sharedRun,
          ordinal: 2,
          title: "command 2",
          input: {},
          ...inline,
        });
        assert.strictEqual(
          (yield* defWin()).projection.visibleTurnItems.find((r) => r.item.deferredWork)?.item
            .ordinal,
          3,
        );
        const tr = traceSql();
        const jump = yield* historyPage(tid, newestCur, itemOf(2), false, "deferred").pipe(
          Effect.withTracer(tr.tracer),
        );
        assert.isUndefined(jump.items.find((r) => r.sourceItemId === itemOf(2))?.item.deferredWork);
        assert.isFalse(tr.statements.some((s) => s.includes("item.inline_work_output = 1")));
      }
      const markInline = (o: number) =>
        sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool', payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 'che-code.delegate_task'), inline_work_output = 1 WHERE thread_id = ${tid} AND ordinal = ${o}`;
      yield* markInline(4);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL WHERE thread_id = ${tid} AND ordinal BETWEEN 3 AND 6`;
      assert.deepEqual(
        (yield* historyPage(
          tid,
          cur(tid, itemOf(6), 6, { inclusive: true }),
          itemOf(3),
          false,
          "work",
        )).items.map((r) => r.item.ordinal),
        [3, 5, 6],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun} WHERE thread_id = ${tid} AND ordinal BETWEEN 3 AND 6`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'running', run_id = ${runOf(300)}, payload_json = json_set(payload_json, '$.status', 'running', '$.runId', ${runOf(300)}) WHERE thread_id = ${tid} AND ordinal >= 300`;
      assert.deepEqual(
        (yield* historyPage(tid, cur(tid, itemOf(4), 999), undefined, false, "deferred")).items.map(
          (r) => r.item.ordinal,
        ),
        [1, 2, 3],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END, run_id = CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRun} END, payload_json = json_set(payload_json, '$.status', CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END, '$.runId', CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRun} END) WHERE thread_id = ${tid} AND ordinal >= 100`;
      yield* markInline(720);
      assert.strictEqual(
        (yield* historyPage(tid, cur(tid, "gone", 800), undefined, false, "deferred")).items.at(-1)
          ?.item.ordinal,
        720,
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed', run_id = ${sharedRun}, payload_json = json_set(payload_json, '$.status', 'completed', '$.runId', ${sharedRun}) WHERE thread_id = ${tid} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution'), inline_work_output = 0 WHERE thread_id = ${tid} AND ordinal IN (4, 720)`;
      yield* w.item(itemOf(2), cFields(sharedRun, 2, "echo 2", { title: "command 2" }));

      for (const [o, st] of [
        [0, "completed"],
        [1, "superseded"],
        [2, "running"],
      ] as const)
        yield* sqlAttempt(tid, {
          id: `att:bsh:${o}`,
          runId: sharedRun,
          attemptOrdinal: o + 1,
          rootNodeId: N(`node:bsh:att-${o === 0 ? 1 : o}`),
          providerThreadId: "pt:bsh",
          status: st,
          reason: o === 1 ? "initial" : "steering_restart",
          startedAt: nowIso,
          completedAt: st === "superseded" ? nowIso : null,
        });
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bsh:att-1' ELSE 'node:bsh:att-2' END, payload_json = json_set(payload_json, '$.nodeId', CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bsh:att-1' ELSE 'node:bsh:att-2' END) WHERE thread_id = ${tid}`;
      for (const status of ["completed", "running"]) {
        yield* updRun(sharedRun, status);
        const oldW = (yield* defWin()).projection.visibleTurnItems.find(
          (r) => r.item.deferredWork,
        )!;
        assert.strictEqual(oldW.item.deferredWork?.itemCount, 987);
        assert.strictEqual(
          (yield* historyPage(tid, newestCur, oldW.sourceItemId, false, "deferred")).items.find(
            (r) => r.item.deferredWork,
          )?.item.deferredWork?.itemCount,
          987,
        );
        const restored = yield* collectWork(tid, oldW.sourceItemId, oldW.item.deferredWork!.cursor);
        assert.deepEqual([restored.itemIds.size, restored.itemIds.has(itemOf(10))], [987, false]);
      }
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${tid}`;
      yield* updRun(sharedRun, "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = NULL, payload_json = json_set(payload_json, '$.nodeId', NULL) WHERE thread_id = ${tid}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL, payload_json = json_set(payload_json, '$.runId', NULL) WHERE thread_id = ${tid} AND ordinal > 1 AND ordinal < 851`;
      assert.isFalse(
        (yield* defWin()).projection.visibleTurnItems.some((r) => r.item.deferredWork),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun}, payload_json = json_set(payload_json, '$.runId', ${sharedRun}) WHERE thread_id = ${tid} AND ordinal = 850`;
      assert.isTrue(
        (yield* defWin()).projection.visibleTurnItems.some(
          (r) => r.item.deferredWork?.itemCount === 151,
        ),
      );

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun}, payload_json = json_set(payload_json, '$.runId', ${sharedRun}) WHERE thread_id = ${tid}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 999, payload_json = json_set(payload_json, '$.ordinal', 999) WHERE turn_item_id = ${itemOf(999)}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message', payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false')) WHERE thread_id = ${tid} AND ordinal BETWEEN 300 AND 899`;
      const straddled = [...ordsFrom(900 - pageLimit, pageLimit), 1_000];
      assert.deepEqual(ordsOf((yield* defWin()).projection.turnItems), straddled);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run:bounded-sql-history:2', payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:2') WHERE thread_id = ${tid} AND ordinal = 1`;
      assert.deepEqual(ordsOf((yield* defWin()).projection.turnItems), straddled);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun}, payload_json = json_set(payload_json, '$.runId', ${sharedRun}) WHERE thread_id = ${tid} AND ordinal = 1`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'user_message', status = 'completed' WHERE thread_id = ${tid} AND ordinal = 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'error', status = 'failed' WHERE thread_id = ${tid} AND ordinal = 2`;
      const blocked = yield* defWin();
      assert.isFalse(blocked.projection.visibleTurnItems.some((r) => r.item.deferredWork));
      assert.deepEqual(
        ordsOf(blocked.projection.turnItems),
        ordsFrom(1_001 - pageLimit, pageLimit),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution', status = 'completed' WHERE thread_id = ${tid} AND ordinal IN (2, 100)`;
      yield* setRangeCmd(300, 899);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END, type = CASE WHEN ordinal = 991 THEN 'user_message' ELSE 'assistant_message' END, payload_json = CASE WHEN ordinal = 991 THEN json_set(payload_json, '$.type', 'user_message', '$.runId', 'run:bounded-sql-history:991', '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn 991', '$.attachments', json('[]')) ELSE json_set(payload_json, '$.type', 'assistant_message', '$.runId', CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END, '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false')) END WHERE thread_id = ${tid} AND ordinal > 1`;
      const winRec = compileRec();
      const runlessWin = yield* winRec.provide(defWin());
      yield* withCopy("thread-window-steps", (copy) =>
        Effect.sync(() =>
          assertStepRatio(
            copy,
            winRec.compiled,
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
          ),
        ),
      );
      assert.deepEqual(
        ordsOf(runlessWin.projection.turnItems),
        ordsFrom(499, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT),
      );
      assert.isTrue(
        buildBoundedThreadProjection({
          projection: runlessWin.projection,
          snapshotSequence: runlessWin.snapshotSequence,
        }).hasMoreHistory,
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRun}, type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution', '$.runId', ${sharedRun}) WHERE thread_id = ${tid} AND ordinal > 1`;
      yield* setType(1, "command_execution");
      assert.lengthOf((yield* defWin()).projection.visibleTurnItems, pageLimit);
      yield* setType(1, "user_message");

      yield* updRun(sharedRun, "running");
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) SELECT turn_item_id || ':foreign', 'thread:bsh:foreign', run_id, NULL, NULL, NULL, NULL, ordinal + 5000, type, status, updated_at, payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ${tid} AND ordinal > 400`;
      const liveRec = compileRec();
      assert.deepEqual(
        ordsOf((yield* liveRec.provide(defWin())).projection.turnItems),
        ordsFrom(1_001 - pageLimit, pageLimit),
      );
      yield* withCopy("thread-window-live-steps", (copy) =>
        Effect.sync(() => {
          assertStepRatio(
            copy,
            liveRec.compiled,
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
          );
          const rows = liveRec.compiled.filter(([q]) => q.includes("work_segments"));
          assert.lengthOf(rows, 1);
          assertStepRatio(
            copy,
            rows,
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 499 AND 900",
          );
          const tail = liveRec.compiled.find(([q]) => q.includes("visible_tail"))!;
          assert.isTrue(
            copy
              .prepare(`EXPLAIN QUERY PLAN ${tail[0]}`)
              .all(...(tail[1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
              .some((r) => String(r.detail).includes("turn_items_conversation_idx")),
          );
        }),
      );
      assert.deepEqual(
        ordsOf(
          (yield* win(pageLimit, { userTurnLimit: 10, deferWork: true, anchorItemId: itemOf(600) }))
            .projection.turnItems,
        ),
        ordsFrom(601 - pageLimit, pageLimit),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = 'thread:bsh:foreign'`;
      yield* updRun(sharedRun, "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run:bounded-sql-history:' || ordinal, payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:' || ordinal) WHERE thread_id = ${tid}`;
      yield* setType(1_000, "user_message");

      const tiedIds = [I("turn-item:bsh:tie:b"), I("turn-item:bsh:tie:a")];
      for (const id of tiedIds)
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) SELECT ${id}, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, 2000, type, status, updated_at, json_set(payload_json, '$.id', ${id}, '$.ordinal', 2000) FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemOf(925)}`;
      assert.deepEqual(ids((yield* win(3)).projection.turnItems), [
        itemOf(1_000),
        tiedIds[1]!,
        tiedIds[0]!,
      ]);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id IN ${sql.in(tiedIds)}`;

      const [hiddenRun, cancelledRun] = [R("run:bsh:hidden"), R("run:bsh:cancelled")];
      yield* sqlRuns(
        [
          makeRun(tid, hiddenRun, now, {
            ordinal: 1001,
            userMessageId: M("msg:bsh:hidden"),
            rootNodeId: N("node:bsh:hidden"),
            status: "rolled_back",
          }),
          makeRun(tid, cancelledRun, now, {
            ordinal: 1002,
            userMessageId: M("msg:bsh:cancelled"),
            rootNodeId: N("node:bsh:cancelled"),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          }),
        ],
        nowIso,
      );
      yield* sqlItems(
        ordsFrom(1_001, 100).map((o) =>
          makeTurnItem(
            tid,
            I(`turn-item:bsh:hidden:${o}`),
            now,
            cFields(hiddenRun, o, "echo h", { title: "rolled back", output: "h" }),
          ),
        ),
        nowIso,
      );
      const hiddenPg = bnd((yield* win(pageLimit)).projection);
      assert.deepEqual(
        [hiddenPg.projection.visibleTurnItems.length, hiddenPg.latestLocalTurnOrdinal],
        [75, 1_100],
      );
      assert.isFalse(
        sids(hiddenPg.projection.visibleTurnItems).some((x) => x.includes(":hidden:")),
      );
      const hiddenOld = yield* win(pageLimit, {
        anchorItemId: I(decodeThreadHistoryCursor(hiddenPg.historyCursor!).si),
      });
      assert.lengthOf(
        selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: hiddenOld.projection.visibleTurnItems,
          cursor: hiddenPg.historyCursor!,
          snapshotSequence: hiddenOld.snapshotSequence,
        }).items,
        75,
      );

      const qMsg = (id: TurnItemId, rId: RunId | null, o: number, text: string) =>
        makeTurnItem(
          tid,
          id,
          now,
          uFields(rId, o, M(`msg:${id}`), text, { inputIntent: "queued_turn" }),
        );
      const runlessQ = I("turn-item:bsh:runless-queued");
      yield* sqlItems(
        [
          ...ordsFrom(1_101, 100).map((o) =>
            qMsg(I(`turn-item:bsh:cancelled:${o}`), cancelledRun, o, "cancelled"),
          ),
          qMsg(runlessQ, null, 1_201, "still visible"),
          qMsg(I("turn-item:bsh:cancelled:1202"), cancelledRun, 1_202, "cancelled"),
        ],
        nowIso,
      );
      yield* updRun(cancelledRun, "cancelled");
      const canPg = bnd((yield* win(pageLimit)).projection);
      assert.deepEqual(
        [canPg.latestLocalTurnOrdinal, canPg.projection.visibleTurnItems.length],
        [1_202, 75],
      );
      assert.isFalse(
        sids(canPg.projection.visibleTurnItems).some((x) => x.includes(":cancelled:")),
      );
      assert.include(sids(canPg.projection.visibleTurnItems), runlessQ);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.startedAt', ${nowIso}) WHERE run_id = ${cancelledRun}`;
      assert.isTrue(
        sids((yield* win(pageLimit)).projection.visibleTurnItems).some((x) =>
          x.includes(":cancelled:"),
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.startedAt', NULL) WHERE run_id = ${cancelledRun}`;

      const steered = I("turn-item:bsh:steered");
      yield* sqlItems(
        [makeTurnItem(tid, steered, now, cFields(runOf(1_000), 1_203, "echo s", { output: "s" }))],
        nowIso,
      );
      const steeredSnap = yield* win(pageLimit);
      assert.isFalse(
        steeredSnap.projection.turnItems.some(
          (i) => i.runId === cancelledRun || i.runId === hiddenRun,
        ),
      );
      assert.equal(
        (yield* store.getShellSnapshot()).threads.find((t) => t.id === tid)?.latestRunId,
        hiddenRun,
      );
      assert.include(ids(steeredSnap.projection.runs), hiddenRun);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steered}`;

      const [intRun, intNode] = [R("run:bsh:interrupt"), N("node:bsh:interrupt")];
      yield* sqlRuns(
        [
          makeRun(tid, intRun, now, {
            ordinal: 1003,
            providerThreadId: PT("pt:interrupt"),
            userMessageId: M("msg:interrupt"),
            rootNodeId: intNode,
            activeAttemptId: A("att:bsh:int"),
          }),
        ],
        nowIso,
      );
      yield* sqlAttempt(tid, {
        id: "att:bsh:int",
        runId: intRun,
        attemptOrdinal: 1,
        rootNodeId: intNode,
        providerThreadId: "pt:interrupt",
        status: "superseded",
        reason: "initial",
        startedAt: nowIso,
        completedAt: nowIso,
      });
      const [intReq, intRes] = [I("turn-item:bsh:int-req"), I("turn-item:bsh:int-res")];
      yield* sqlItems(
        [
          makeTurnItem(tid, intReq, now, {
            type: "run_interrupt_request",
            runId: intRun,
            nodeId: intNode,
            ordinal: 1_201,
            message: "Stopping",
          }),
          ...ordsFrom(1_202, 80).map((o) =>
            makeTurnItem(tid, I(`turn-item:bsh:fill:${o}`), now, cFields(null, o, "echo f")),
          ),
          makeTurnItem(tid, intRes, now, {
            type: "run_interrupt_result",
            runId: intRun,
            nodeId: intNode,
            ordinal: 1_282,
            message: "Stopped",
          }),
        ],
        nowIso,
      );
      const intSnap = yield* win(pageLimit);
      assert.include(ids(intSnap.projection.turnItems), intReq);
      assert.include(sids(intSnap.projection.visibleTurnItems), intRes);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.createdBy', 'agent') WHERE thread_id = ${tid} AND type = 'user_message'`;
      const agentPrompt = I("turn-item:bsh:fill:1281");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message', '$.inputIntent', 'turn_start', '$.createdBy', 'agent', '$.creationSource', 'provider', '$.messageId', 'msg:bsh:agent-prompt', '$.text', 'Continue', '$.attachments', json('[]')) WHERE turn_item_id = ${agentPrompt}`;
      const agentWin = yield* win(pageLimit, {
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      assert.lengthOf(
        agentWin.projection.visibleTurnItems.filter((r) => r.item.type !== "run_interrupt_request"),
        pageLimit,
      );
      assert.include(sids(agentWin.projection.visibleTurnItems), agentPrompt);
    }),
  );

  it.effect("pages a whole thread without re-reading its full timeline for every page", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const [tid, runId, itemCount] = [
        T("thread:paged-scrollback"),
        R("run:paged-scrollback"),
        1_200,
      ];
      const w = mkWriter(tid, now, "psb");
      yield* w.thread({ title: "Paged scrollback" });
      yield* sqlRuns(
        [makeRun(tid, runId, now, { userMessageId: M("msg:psb"), rootNodeId: N("node:psb") })],
        nowIso,
      );
      yield* sqlItems(
        Array.from({ length: itemCount }, (_, o) =>
          makeTurnItem(
            tid,
            I(`turn-item:psb:${o}`),
            now,
            o % 9 === 0
              ? uFields(runId, o, M(`msg:psb:${o}`), `Turn ${o}`)
              : cFields(runId, o, "echo", { title: `item ${o}` }),
          ),
        ),
        nowIso,
      );
      const wholeReads = (stmts: ReadonlyArray<string>) =>
        stmts.filter(
          (s) =>
            /FROM orchestration_v2_projection_turn_items(\s+AS item)?\s+WHERE (item\.)?thread_id = \?\s*(ORDER BY|$)/.test(
              s,
            ) && !/\bLIMIT\b/.test(s),
        ).length;
      const snapshot = yield* store.getThreadSnapshot(tid);
      const history = traceSql();
      const hIds: Array<string> = [];
      let hPages = 0;
      for (
        let c: string | null = cur(tid, "absent", itemCount, {
          snapshotSequence: snapshot.snapshotSequence,
        });
        c !== null;
      ) {
        const pg: OrchestrationV2ThreadHistoryPage = yield* store
          .getThreadHistoryPage(tid, c)
          .pipe(Effect.withTracer(history.tracer));
        hIds.push(...sids(pg.items));
        hPages += 1;
        c = pg.hasMoreHistory ? pg.nextCursor : null;
      }
      const timeline = traceSql();
      const tIds: Array<string> = [];
      let tPages = 0;
      for (let after = -1, more = true; more;) {
        const pg = yield* store
          .getTimelinePage(tid, { view: "activity", afterPosition: after, limit: 100 })
          .pipe(Effect.withTracer(timeline.tracer));
        tIds.push(...sids(pg.items));
        after = pg.items.at(-1)?.position ?? after;
        tPages += 1;
        more = pg.hasMore;
      }
      assert.isTrue(
        new Set(hIds).size === itemCount &&
          hPages >= 4 &&
          new Set(tIds).size === itemCount &&
          tPages >= 4,
      );
      assert.isAtMost(wholeReads(history.statements), 1);
      assert.isAtMost(wholeReads(timeline.statements), 1);

      const forkOpts = (title: string) => ({
        title,
        lineage: { parentThreadId: tid, relationshipToParent: "fork" as const, rootThreadId: tid },
        forkedFrom: { type: "run" as const, threadId: tid, runId },
      });
      const forkId = T("thread:psb:fork");
      yield* w.thread(forkOpts("Fork"), forkId);
      const baseTotal = (yield* store.getTimelinePage(forkId, { view: "activity", limit: 1 }))
        .totalItems;
      yield* w.item(I("turn-item:psb:late"), cFields(runId, itemCount));
      assert.strictEqual(
        (yield* store.getTimelinePage(forkId, { view: "activity", limit: 1 })).totalItems,
        baseTotal + 1,
      );
      yield* sqlItems(
        [makeTurnItem(tid, I("turn-item:psb:direct"), now, cFields(runId, itemCount + 1))],
        nowIso,
      );
      yield* sqlMarker("ev:psb:direct", tid, 1, nowIso);
      assert.strictEqual(
        (yield* store.getTimelinePage(forkId, { view: "activity", limit: 1 })).totalItems,
        baseTotal + 2,
      );

      const [fhId, localRun] = [T("thread:psb:fork-earlier-user"), R("run:psb:fork-local")];
      yield* w.thread(forkOpts("Fork earlier user"), fhId);
      yield* sqlRuns(
        [makeRun(fhId, localRun, now, { userMessageId: M("msg:fl"), rootNodeId: N("node:fl") })],
        nowIso,
      );
      const localCount = OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 20;
      yield* sqlItems(
        Array.from({ length: localCount }, (_, o) =>
          makeTurnItem(fhId, I(`turn-item:fl:${o}`), now, {
            type: "notification",
            runId: localRun,
            ordinal: o,
            source: { kind: "monitor" },
            outcome: "completed",
            summary: `Notice ${o}`,
          }),
        ),
        nowIso,
      );
      const fh1 = yield* store.getThreadHistoryPage(
        fhId,
        cur(fhId, `turn-item:fl:${localCount - 1}`, 0),
      );
      const fh2 = yield* store.getThreadHistoryPage(fhId, fh1.nextCursor!);
      assert.deepEqual([fh1.hasEarlierUserMessage, fh2.hasEarlierUserMessage], [true, undefined]);
      assert.isTrue(
        fh2.items.some((r) => r.item.type === "user_message" && r.item.createdBy === "user"),
      );

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = CASE WHEN ordinal = 0 THEN type ELSE 'assistant_message' END, payload_json = CASE WHEN ordinal = 0 THEN json_set(payload_json, '$.createdBy', 'agent') ELSE json_set(payload_json, '$.type', 'assistant_message', '$.messageId', turn_item_id, '$.streaming', json('false')) END WHERE thread_id = ${tid} AND type = 'user_message'`;
      yield* sqlMarker("ev:psb:agent-started", tid, 2, nowIso);
      const bnd = buildBoundedThreadProjection({
        projection: (yield* store.getThreadSnapshotWindow(tid, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: true,
        })).projection,
        snapshotSequence: 0,
      });
      const loaded = [bnd.projection.visibleTurnItems];
      for (let c = bnd.hasMoreHistory ? bnd.historyCursor : null; c !== null;) {
        const pg: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
          tid,
          c,
          undefined,
          false,
          "deferred",
        );
        loaded.unshift(pg.items);
        c = pg.hasMoreHistory ? pg.nextCursor : null;
      }
      const heldOrds = loaded.flat().map((r) => r.item.ordinal);
      const folded = loaded.flat().find((r) => r.item.deferredWork)?.item.deferredWork;
      assert.deepEqual(
        heldOrds,
        [...new Set(heldOrds)].toSorted((a, b) => a - b),
      );
      assert.isAbove(folded?.itemCount ?? 0, 150);
      const act = yield* store.getTimelinePage(tid, { view: "activity", limit: itemCount + 2 });
      const lo = loaded.flat().find((r) => r.item.deferredWork)?.item.ordinal ?? -1;
      assert.isEmpty(
        act.items.filter(
          ({ item }) =>
            !heldOrds.includes(item.ordinal) &&
            !(
              item.type === "command_execution" &&
              folded &&
              item.ordinal > lo &&
              item.ordinal <= folded.lastOrdinal
            ),
        ),
      );
    }),
  );

  it.effect("a page read from a window equals the page read from the full index", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      let seed = 0x5eed;
      const rand = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
      const chance = (p: number) => rand() < p;
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span(o) {
          spans.push(o.name);
          return new Tracer.NativeSpan(o);
        },
      });
      let [windowReads, foldedGroups] = [0, 0];

      for (let round = 0; round < 5; round += 1) {
        const tid = T(`thread:window-eq:${round}`);
        const created = threadCreatedEvent(
          `ev:weq:${round}`,
          makeThread(tid, now, { projectId: P("project:weq"), title: "Window eq" }),
        );
        yield* applyEv(created);
        const [edges, agent] = [round === 4, round === 1];
        const kinds =
          round === 3
            ? ["rolled back", "late wake", ...Array.from({ length: 149 }, () => "one row")]
            : edges
              ? ["short", "cancelled queued turn", "folds work", "long fold", "stopped"]
              : [
                  "rolled back",
                  "cancelled queued turn",
                  "held queued turn",
                  "replaced attempt",
                  "stopped",
                  "stopped",
                  "folds work",
                  "folds work",
                  "short",
                  "short",
                  "short",
                ]
                  .map((k) => ({ k, o: rand() }))
                  .toSorted((a, b) => a.o - b.o)
                  .map((x) => x.k);
        const runs: Array<OrchestrationV2Run> = [];
        const attempts: Array<unknown> = [];
        const items: Array<unknown> = [];
        const tied: Array<TurnItemId> = [];
        const ends: Array<string> = [];
        let ord = 0;
        for (const [idx, kind] of [...kinds, "active"].entries()) {
          const run = idx + 1;
          const [runId, nodeId] = [R(`run:weq:${round}:${run}`), N(`node:weq:${round}:${run}`)];
          const status =
            kind === "active"
              ? "running"
              : kind === "rolled back"
                ? "rolled_back"
                : kind === "cancelled queued turn"
                  ? "cancelled"
                  : kind === "held queued turn"
                    ? "queued"
                    : kind === "short" && chance(0.5)
                      ? "interrupted"
                      : "completed";
          runs.push(
            makeRun(tid, runId, now, {
              ordinal: run,
              userMessageId: M(`m:weq:${round}:${run}`),
              rootNodeId: nodeId,
              status,
              startedAt: now,
              completedAt: now,
            }),
          );
          attempts.push({
            id: `att:weq:${round}:${run}`,
            runId,
            attemptOrdinal: 1,
            rootNodeId: nodeId,
            providerInstanceId,
            providerThreadId: "pt:weq",
            providerTurnId: null,
            reason: "initial",
            status: kind === "replaced attempt" || chance(0.2) ? "superseded" : "completed",
            startedAt: nowIso,
            completedAt: nowIso,
          });
          let tie = kinds[idx - 1] === "rolled back";
          if (tie) tied.push(I(`ti:weq:${round}:${items.length}`));
          const add = (type: string, fields: Record<string, unknown> = {}) => {
            if (ord === 0 || !(tie || chance(0.04))) ord += 1;
            tie = false;
            items.push({
              id: `ti:weq:${round}:${items.length}`,
              threadId: tid,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: ord,
              status: "completed",
              title: null,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type,
              ...fields,
            });
          };
          const user = (inputIntent: string) =>
            add("user_message", {
              createdBy: "user",
              creationSource: "web",
              messageId: `m:weq:${round}:${items.length}`,
              inputIntent,
              text: "Turn",
              attachments: [],
            });
          const wake = () =>
            add("notification", {
              source: { kind: "system" },
              outcome: "completed",
              summary: "Wake",
            });
          const isWake =
            kind === "one row"
              ? run % 10 !== 0
              : edges
                ? ["folds work", "long fold", "stopped"].includes(kind)
                : kind !== "late wake" && (agent ? run > 1 : chance(0.2));
          if (round === 3 && kind === "active") ends.push(`ti:weq:${round}:${items.length}`);
          if (isWake) wake();
          else
            user(
              kind === "cancelled queued turn" || kind === "held queued turn"
                ? "queued_turn"
                : "turn_start",
            );
          const work =
            kind === "late wake"
              ? 420 + Math.floor(rand() * 40)
              : kind === "stopped"
                ? 320 + Math.floor(rand() * 60)
                : kind === "folds work"
                  ? 155 + Math.floor(rand() * 60)
                  : kind === "long fold"
                    ? 300
                    : kind === "one row"
                      ? 0
                      : Math.floor(rand() * 30);
          for (let row = 0; row < work; row += 1) {
            const owner =
              (kind === "long fold" && row < 140) || kind === "late wake"
                ? { runId: `run:weq:${round}:${run - 1}`, nodeId: `node:weq:${round}:${run - 1}` }
                : {};
            if (chance(0.5))
              add("command_execution", { input: "echo", output: "ok", exitCode: 0, ...owner });
            else add("reasoning", { text: "", streaming: false, ...owner });
            const rep = kind === "stopped" && row === 200;
            if (rep) ends.push(`ti:weq:${round}:${items.length}`);
            if (
              rep ||
              ((kind === "long fold" || kind === "late wake") && row % 5 === 0) ||
              chance(0.02)
            )
              add("assistant_message", {
                messageId: `m:weq:${round}:${items.length}`,
                text: "Reply",
                streaming: false,
              });
            if (chance(0.01) && kind !== "late wake") wake();
            if (chance(0.004) && !agent && !edges && kind !== "late wake") user("steer");
          }
          if (kind === "late wake") wake();
          if (kind === "stopped") add("run_interrupt_request", { message: "Stop" });
          if (kind === "replaced attempt" || (kind === "stopped" && chance(0.5)))
            add("run_interrupt_result", { message: "Stopped" });
          if (kind === "short" && chance(0.3))
            add("error", {
              status: "failed",
              failure: { class: "unknown", message: "Failed", code: null, retryable: false },
            });
        }
        yield* sqlRuns(runs, nowIso);
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json) SELECT json_extract(value, '$.id'), ${tid}, json_extract(value, '$.runId'), 1, json_extract(value, '$.rootNodeId'), ${providerInstanceId}, ${providerInstanceId}, json_extract(value, '$.providerThreadId'), NULL, json_extract(value, '$.status'), value FROM json_each(${encodeJson(attempts)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) SELECT json_extract(value, '$.id'), ${tid}, json_extract(value, '$.runId'), json_extract(value, '$.nodeId'), NULL, NULL, NULL, json_extract(value, '$.ordinal'), json_extract(value, '$.type'), json_extract(value, '$.status'), ${nowIso}, value FROM json_each(${encodeJson(items)})`;

        const reqs: Array<{
          readonly read: Effect.Effect<unknown, ProjectionStore.ProjectionStoreV2Error>;
          readonly page: unknown;
        }> = [];
        const win = <A1>(read: Effect.Effect<A1, ProjectionStore.ProjectionStoreV2Error>) =>
          Effect.gen(function* () {
            yield* applyEv(created);
            spans.length = 0;
            const page = yield* read.pipe(Effect.withTracer(tracer));
            if (spans.includes("ProjectionStore.readTimelineWindow")) windowReads += 1;
            reqs.push({ read, page });
            return page;
          });
        const hist = (c: string, th?: string, co?: boolean, mode?: "deferred" | "work") =>
          store.getThreadHistoryPage(tid, c, th, co, mode);
        const tl = (o: ProjectionStore.ProjectionTimelinePageOptions) =>
          store.getTimelinePage(tid, o);
        const { totalItems } = yield* win(tl({ limit: 0 }));
        const newest = (yield* win(
          tl({ view: "activity", afterPosition: totalItems - 2, limit: 1 }),
        )).items[0]!;
        const firstCur = cur(tid, newest.sourceItemId, newest.position);
        const groups = new Map<string, string>();
        for (const [co, mode] of [
          [false, "deferred"],
          [false, undefined],
          [true, undefined],
        ] as const) {
          for (let c: string | null = firstCur; c !== null;) {
            const pg: OrchestrationV2ThreadHistoryPage = yield* win(hist(c, undefined, co, mode));
            for (const { item } of pg.items)
              if (item.deferredWork !== undefined) groups.set(item.id, item.deferredWork.cursor);
            c = pg.nextCursor;
          }
        }
        for (const id of ends) yield* win(hist(cur(tid, id, 0), undefined, false, "deferred"));
        foldedGroups += groups.size;
        for (const [aId, gCur] of groups)
          for (let c: string | null = gCur; c !== null;)
            c = (yield* win(hist(c, aId, false, "work"))).nextCursor;
        for (const view of ["messages", "activity"] as const) {
          for (const afterPosition of [-1, Math.floor(totalItems / 3), totalItems - 5])
            yield* win(tl({ view, afterPosition, limit: 20 }));
          for (const beforePosition of [
            Number.POSITIVE_INFINITY,
            Math.floor(totalItems / 3),
            totalItems - 5,
          ])
            yield* win(tl({ view, beforePosition, limit: 20 }));
          yield* win(tl({ view, afterPosition: 3, beforePosition: 40, limit: 20 }));
        }
        for (const itemId of [newest.sourceItemId, ...tied]) yield* win(tl({ itemId, limit: 1 }));
        yield* tl({ attachmentId: "absent", limit: 1 });
        yield* hist(firstCur, "absent", false, "deferred");
        spans.length = 0;
        for (const { read, page } of reqs)
          assert.deepEqual(yield* read.pipe(Effect.withTracer(tracer)), page);
        assert.notInclude(spans, "ProjectionStore.readTimelineWindow");
      }
      assert.isTrue(foldedGroups >= 2 && windowReads > 60);
    }),
  );

  it.effect("reads the shell snapshot first and decodes it in a separate step", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const [readId, laterId] = [T("thread:sr:before"), T("thread:sr:after")];
      const idsOf = (s: OrchestrationV2ThreadShellSnapshot) =>
        s.threads.map((t) => t.id).filter((id) => id === readId || id === laterId);
      yield* mkWriter(readId, now, "sr:b").thread({
        projectId: P("project:sr"),
        title: "Shell read",
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.linkedPullRequest', json(${JSON.stringify({ projectId: "project:sr", repository: "acme/project", number: 42, url: "https://github.com/acme/project/pull/42" })})) WHERE thread_id = ${readId}`;
      const [latest] = yield* sql<{
        readonly sequence: number;
      }>`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`;
      const tr = traceSql();
      const disc = yield* store.getPullRequestSnapshot({}).pipe(Effect.withTracer(tr.tracer));
      assert.deepEqual(
        ids(disc.threads).filter((id) => id === readId || id === laterId),
        [readId],
      );
      assert.equal(disc.snapshotSequence, latest?.sequence);
      assert.deepEqual([tr.queryTransactions.length, new Set(tr.queryTransactions).size], [2, 1]);
      assert.isNotNull(tr.queryTransactions[0]);
      assert.isFalse(
        tr.statements.some((q) =>
          /orchestration_v2_projection_(runs|messages|turn_items|provider_threads)/.test(q),
        ),
      );
      const fullShell = (yield* store.getShellSnapshot()).threads.find((t) => t.id === readId)!;
      const meta = disc.threads.find((t) => t.id === readId)!;
      for (const k of Object.keys(meta) as Array<keyof typeof meta>)
        assert.deepEqual(meta[k], fullShell[k]);
      const prOne = (opts: Parameters<typeof store.getPullRequestSnapshot>[0] = {}) =>
        store.getPullRequestSnapshot(opts).pipe(Effect.map((r) => r.threads));
      assert.deepEqual(
        yield* prOne({ threadId: readId }),
        disc.threads.filter((t) => t.id === readId),
      );
      const setSt = (s: string | null, a: string | null) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.settledAt', ${s}, '$.archivedAt', ${a}), archived_at = ${a} WHERE thread_id = ${readId}`;
      yield* setSt(DateTime.formatIso(now), null);
      assert.isFalse((yield* prOne({ unsettledOnly: true })).some((t) => t.id === readId));
      assert.lengthOf(yield* prOne({ threadId: readId }), 1);
      yield* setSt(null, DateTime.formatIso(now));
      assert.isFalse((yield* prOne()).some((t) => t.id === readId));
      assert.lengthOf(yield* prOne({ threadId: readId }), 1);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-11-03T00:00:00.000Z' WHERE thread_id = ${readId}`;
      assert.deepEqual(yield* prOne({ threadId: readId }), []);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${readId}`;
      yield* setSt(null, null);
      const decode = yield* sql.withTransaction(store.readShellSnapshot());
      yield* mkWriter(laterId, now, "sr:a").thread({
        projectId: P("project:sr"),
        title: "Shell read",
      });
      assert.deepEqual(idsOf(yield* decode), [readId]);
      assert.sameMembers(idsOf(yield* store.getShellSnapshot()), [readId, laterId]);
      const [stored] = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${laterId}`;
      const setP = (p: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${p} WHERE thread_id = ${laterId}`;
      yield* setP("{}");
      assert.strictEqual(
        (yield* sql
          .withTransaction(store.readShellSnapshot())
          .pipe(
            Effect.flatMap(Effect.flip),
            Effect.ensuring(Effect.orDie(setP(stored!.payload_json))),
          ))._tag,
        "ProjectionStoreReadError",
      );
    }),
  );

  it.effect("scopes shell snapshots to one project and checks run and item-count index plans", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId, forkThreadId, otherThreadId } =
        yield* assertProjShells("sql-project-shell");
      for (const [cursor, exp] of [
        [0, [forkThreadId]],
        [1, [activeThreadId]],
        [2, []],
      ] as const) {
        const pg = yield* store.listActiveThreadPage({ projectId, cursor, limit: 1 });
        assert.deepEqual([pg.total, pg.threads], [2, exp.map((id) => ({ id }))]);
      }
      const tr = traceSql();
      const scopedSnap = yield* store
        .getShellSnapshot({ projectId, location: "active" })
        .pipe(Effect.withTracer(tr.tracer));
      const plan = yield* planOf(
        tr.statements.find((s) => s.includes("AS latest_run_stop_requested")),
      );
      const stops = plan.filter((d) => d.startsWith("SEARCH stop_request "));
      const active = plan.filter((d) => d.startsWith("SEARCH r ") && d.includes("(thread_id=?"));
      assert.isTrue(
        stops.length === 2 &&
          stops.every((d) => d.includes("orchestration_v2_projection_turn_items_stop_request_idx")),
      );
      assert.isTrue(
        active.length === 4 &&
          active.every((d) => d.includes("orchestration_v2_projection_runs_thread_status_idx")),
      );
      const leIdx = plan.findIndex((d) =>
        d.includes("orchestration_v2_projection_runs_last_executed_idx"),
      );
      assert.isTrue(leIdx !== -1 && !(plan[leIdx + 1] ?? "").includes("USE TEMP B-TREE"));
      const counts = tr.statements.filter((s) => s.includes("item_count"));
      assert.isNotEmpty(counts);
      for (const q of counts)
        for (const d of yield* planOf(q)) {
          if (/^SEARCH (r|run) /.test(d)) assert.include(d, "COVERING INDEX", d);
          if (d.startsWith("SEARCH counts ")) assert.include(d, "run_key=?", d);
          if (d.includes("orchestration_v2_projection_turn_items"))
            assert.include(
              d,
              "SEARCH held USING INDEX orchestration_v2_projection_turn_items_queued_input_idx (run_id=?)",
            );
        }
      assert.include(
        (yield* planOf(
          tr.statements.find((s) => s.includes("AS owning_provider_instance_id")),
        )).find((d) => d.startsWith("SEARCH i ")) ?? "",
        "orchestration_v2_projection_turn_items_shell_pending_idx",
      );
      const [stored] = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${otherThreadId}`;
      const setP = (p: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${p} WHERE thread_id = ${otherThreadId}`;
      yield* setP("{}");
      const [unscoped, scoped] = yield* Effect.all([
        store.getShellSnapshot().pipe(Effect.flip),
        store.getShellSnapshot({ projectId, location: "active" }),
      ]).pipe(Effect.ensuring(Effect.orDie(setP(stored!.payload_json))));
      assert.strictEqual(unscoped._tag, "ProjectionStoreReadError");
      assert.sameMembers(ids(scoped.threads), [activeThreadId, forkThreadId]);
      assert.sameMembers(ids(scopedSnap.threads), [activeThreadId, forkThreadId]);
    }),
  );

  it.effect("reads a run's turn-start items by thread and run, not by walking thread history", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const [tid, otherTid, selRun, emptyRun, sibRun] = [
        T("thread:tsi"),
        T("thread:tsi:other"),
        R("run:tsi:sel"),
        R("run:tsi:empty"),
        R("run:tsi:sib"),
      ];
      for (const id of [tid, otherTid])
        yield* mkWriter(id, now, id).thread({ projectId: P("project:tsi") });
      yield* sqlRuns(
        [selRun, emptyRun, sibRun].map((id, i) =>
          makeRun(tid, id, now, { ordinal: i + 1, rootNodeId: N(`n:${id}`) }),
        ),
        nowIso,
      );
      const mk = (id: string, threadId: ThreadId, runId: RunId | null, ordinal: number) =>
        makeTurnItem(threadId, I(id), now, cFields(runId, ordinal, "echo", { title: id }));
      const selIds: Array<string> = [];
      const batch: Array<OrchestrationV2TurnItem> = [];
      for (let slot = 1; slot <= 12; slot += 1) {
        const p = String(slot).padStart(2, "0");
        batch.push(
          mk(`i:tsi:sel:${p}:b`, tid, selRun, slot * 100),
          mk(`i:tsi:sel:${p}:a`, tid, selRun, slot * 100),
        );
        selIds.push(`i:tsi:sel:${p}:a`, `i:tsi:sel:${p}:b`);
      }
      batch.push(
        mk("i:tsi:no-run", tid, null, 100),
        mk("i:tsi:sib:1", tid, sibRun, 100),
        mk("i:tsi:sib:2", tid, sibRun, 101),
        mk("i:tsi:other:b", otherTid, selRun, 100),
        mk("i:tsi:other:a", otherTid, selRun, 100),
      );
      yield* sqlItems(batch, nowIso);
      const read = Effect.fnUntraced(function* (tId: ThreadId, rId: RunId) {
        const tr = traceSql();
        const ctx = yield* store.getTurnStartContext(tId, rId).pipe(Effect.withTracer(tr.tracer));
        const lks = tr.statements.filter((s) =>
          s.includes("FROM orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lks, 1);
        return { ids: ctx.turnItems.map((i) => i.id), plan: yield* planOf(lks[0], [tId, rId]) };
      });
      for (const [from, to] of [
        [1, 1_000],
        [1_001, 10_000],
      ] as const) {
        yield* sql`WITH RECURSIVE h(p) AS (SELECT ${from} UNION ALL SELECT p + 1 FROM h WHERE p < ${to}) INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) SELECT 'i:tsi:h:' || p, ${tid}, 'run:tsi:h:' || (p % 100), NULL, NULL, NULL, NULL, p, 'command_execution', 'completed', ${nowIso}, json_object('id', 'i:tsi:h:' || p, 'threadId', ${tid}, 'runId', 'run:tsi:h:' || (p % 100), 'nodeId', NULL, 'providerThreadId', NULL, 'providerTurnId', NULL, 'nativeItemRef', NULL, 'parentItemId', NULL, 'ordinal', p, 'status', 'completed', 'title', 'h', 'input', 'echo', 'output', 'ok', 'exitCode', 0, 'startedAt', ${nowIso}, 'completedAt', ${nowIso}, 'updatedAt', ${nowIso}, 'type', 'command_execution') FROM h`;
        const { ids: found, plan } = yield* read(tid, selRun);
        assert.deepEqual(found, selIds);
        const lk = plan.filter((d) => d.includes("orchestration_v2_projection_turn_items"));
        assert.lengthOf(lk, 1);
        assert.match(
          lk[0]!,
          /^SEARCH .*\((?:thread_id=\? AND )?run_id=\?(?: AND thread_id=\?)?\)$/,
        );
      }
      assert.deepEqual((yield* read(tid, emptyRun)).ids, []);
      assert.deepEqual((yield* read(tid, R("run:tsi:missing"))).ids, []);
      assert.deepEqual((yield* read(tid, sibRun)).ids, ["i:tsi:sib:1", "i:tsi:sib:2"]);
      assert.deepEqual((yield* read(otherTid, selRun)).ids, ["i:tsi:other:a", "i:tsi:other:b"]);
      assert.deepEqual((yield* read(otherTid, sibRun)).ids, []);
    }),
  );

  it.effect("a turn start reads deferred commands, routable tasks and fork by index", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const tid = yield* addRolledBack("turn-start-commands");
      const runId = R("run:turn-start-commands:rolled-back");
      const created = yield* DateTime.now;
      const nowIso = DateTime.formatIso(created);
      const w = mkWriter(tid, created, "tsc");
      for (const [id, role, text, m] of [
        ["message:turn-start-commands:rolled-back", "user", "Own prompt", 5],
        ["msg:tsc:compact", "user", "\u00a0 /Compact\n", 1],
        ["msg:tsc:goal", "user", "/goal ship it", 2],
        ["msg:tsc:plain", "user", "Plain prompt", 3],
        ["msg:tsc:later", "user", "/compact later", 4],
        ["msg:tsc:assistant", "assistant", "/compact", 6],
      ] as const)
        yield* w.msg(
          M(id),
          { role, text, createdBy: "user", creationSource: "web" },
          DateTime.add(created, { minutes: m }),
        );
      yield* w.transfer(CT("tx:tsc:fork"), "fork", T("other"), tid);
      yield* w.transfer(CT("tx:tsc:ref"), "merge_back", T("other"), tid);
      yield* w.handoff(CH("ho:tsc"), runId, PT("pt:tsc"), { transferId: CT("tx:tsc:ref") });
      yield* w.sub(N("sub:tsc:native"), N("node:turn-start-commands:rolled-back"), {
        runId,
        origin: "provider_native",
        providerThreadId: PT("pt:tsc:native"),
        childThreadId: T("thread:tsc:child"),
        title: "native",
        completionDelivery: { state: "delivered", observedByRunId: null },
      });
      yield* sql`INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json) VALUES ('sub:tsc:del', ${tid}, NULL, 'n', 'codex', 'app_owned', 'completed', ${nowIso}, '{}'), ('sub:tsc:run', ${tid}, NULL, 'n', 'codex', 'provider_native', 'running', ${nowIso}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json) VALUES ('tx:tsc:res', 'other', ${tid}, 'subagent_result', 'consumed', ${nowIso}, '{}'), ('tx:tsc:ofork', ${tid}, 'other', 'fork', 'pending', ${nowIso}, '{}')`;
      const tr = traceSql();
      const ctx = yield* store.getTurnStartContext(tid, runId).pipe(Effect.withTracer(tr.tracer));
      assert.deepEqual(
        ctx.messages.map((m) => m.id),
        [
          "msg:tsc:compact",
          "msg:tsc:goal",
          "msg:tsc:later",
          "message:turn-start-commands:rolled-back",
        ],
      );
      assert.deepEqual(ctx.routableSubagents, [
        { childThreadId: T("thread:tsc:child"), providerThreadId: PT("pt:tsc:native") },
      ]);
      assert.deepEqual(
        ctx.contextTransfers.map((t) => t.id),
        ["tx:tsc:fork", "tx:tsc:ref"],
      );
      for (const [table, index] of [
        ["messages", "orchestration_v2_projection_messages_deferred_command_idx"],
        ["subagents", "orchestration_v2_projection_subagents_routable_idx"],
        ["context_transfers", "orchestration_v2_projection_context_transfers_fork_idx"],
      ] as const) {
        const stmt = tr.statements.find((q) =>
          q.includes(`FROM orchestration_v2_projection_${table}`),
        )!;
        yield* assertPlan(
          stmt,
          [index],
          Array.from({ length: stmt.split("?").length - 1 }, () => tid),
        );
      }
    }),
  );

  it.effect(
    "counts each shell's own runless and live-run items, skipping rolled back and missing runs",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const proj = P("project:sic");
        const [busy, empty, other] = [
          T("thread:sic:busy"),
          T("thread:sic:empty"),
          T("thread:sic:other"),
        ];
        for (const id of [busy, empty, other])
          yield* mkWriter(id, now, id).thread({ projectId: proj });
        const [bw, ow] = [mkWriter(busy, now, "sic:b"), mkWriter(other, now, "sic:o")];
        const putRun = (w: typeof bw, s: string, ord: number, rb: boolean) =>
          w
            .run(R(`r:sic:${s}`), {
              ordinal: ord,
              userMessageId: M(`m:sic:${s}`),
              rootNodeId: N(`n:sic:${s}`),
              status: rb ? "rolled_back" : "completed",
            })
            .pipe(Effect.as(R(`r:sic:${s}`)));
        let ord = 0;
        const putItem = (w: typeof bw, runId: RunId | null, rewrite?: number) => {
          const o = rewrite ?? ++ord;
          return w.item(I(`i:sic:${o}`), aFields(runId, o, M(`m:sic:${o}`), `item ${o}`));
        };
        const [doneR, rbR, otherR] = [
          yield* putRun(bw, "done", 1, false),
          yield* putRun(bw, "rb", 2, true),
          yield* putRun(ow, "other", 1, false),
        ];
        for (const rId of [null, null, doneR, doneR, rbR, R("r:sic:missing")])
          yield* putItem(bw, rId);
        yield* putItem(ow, otherR);
        const snap = yield* store.getShellSnapshot({ projectId: proj });
        for (const [id, count] of [
          [busy, 4],
          [empty, 0],
          [other, 1],
        ] as const) {
          const sh = yield* store.getThreadShell(id);
          assert.deepEqual(
            snap.threads.find((t) => t.id === id),
            sh ?? undefined,
          );
          assert.equal(sh?.itemCount, count);
        }
        const cnt = (id: ThreadId) =>
          store.getThreadShell(id).pipe(Effect.map((s) => s?.itemCount));
        yield* putItem(bw, doneR, 3);
        assert.equal(yield* cnt(busy), 4);
        yield* putItem(bw, rbR, 3);
        assert.equal(yield* cnt(busy), 3);
        yield* putItem(bw, null, 3);
        assert.equal(yield* cnt(busy), 4);
        yield* putRun(bw, "done", 1, true);
        assert.equal(yield* cnt(busy), 3);
        yield* putRun(bw, "done", 1, false);
        assert.equal(yield* cnt(busy), 4);
        yield* putItem(ow, R("r:sic:late"));
        assert.equal(yield* cnt(other), 1);
        yield* putRun(ow, "late", 2, false);
        assert.equal(yield* cnt(other), 2);
      }),
  );

  it.effect("dates thread activity by a run event and leaves the rest of the thread alone", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const runAt = DateTime.add(createdAt, { seconds: 5 });
      const tid = T("thread:projection-activity");
      const w = mkWriter(tid, createdAt, "pa");
      const created = yield* w.thread({
        title: "Projection activity",
        branch: "feature/activity",
        lastVisitedAt: createdAt,
      });
      const tr = traceSql();
      yield* w
        .run(
          R("run:pa"),
          { userMessageId: M("msg:pa"), rootNodeId: N("node:pa"), status: "running" },
          "run.created",
          runAt,
        )
        .pipe(Effect.withTracer(tr.tracer));
      assert.isEmpty(
        tr.statements.filter(
          (s) => /^\s*SELECT/i.test(s) && s.includes("orchestration_v2_projection_threads"),
        ),
      );
      assert.deepEqual((yield* store.getThreadProjection(tid)).thread, {
        ...created,
        updatedAt: runAt,
      });
      assert.deepEqual(
        (yield* store.getShellSnapshot()).threads.find((c) => c.id === tid)?.updatedAt,
        runAt,
      );
    }),
  );

  it.effect("preserves delegated completion ownership across stale run and task updates", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const [tid, runId, root, taskId] = [
        T("thread:projection-delegated-completion"),
        R("run:pdc"),
        N("node:pdc:root"),
        N("node:pdc:task"),
      ];
      const w = mkWriter(tid, now, "pdc");
      const run = makeRun(tid, runId, now, {
        userMessageId: M("msg:pdc"),
        rootNodeId: root,
        status: "running",
        delegatedCompletion: { disposition: "stopped", nextGeneration: 2, delivery: null },
      });
      const taskEvt = mkSub("ev:pdc:task", tid, taskId, root, now, {
        runId,
        prompt: "Inspect stop barrier.",
        completionWake: "always",
        completionDelivery: { state: "disposed", observedByRunId: null },
        status: "running",
      });
      yield* w.thread({ title: "Delegated completion projection" });
      yield* applyEv(runEvent("ev:pdc:run", "run.updated", run));
      yield* applyEv(taskEvt);
      const output = { value: { verdict: "merge" }, submittedAt: "2026-11-11T00:00:00.000Z" };
      yield* applyEv({
        id: E("ev:pdc:out"),
        type: "run.output-submitted",
        threadId: tid,
        runId,
        nodeId: root,
        providerInstanceId,
        occurredAt: now,
        payload: { runId, output },
      });
      const { delegatedCompletion: _dc, ...staleRun } = run;
      const { completionDelivery: _cd, ...staleTask } = taskEvt.payload;
      yield* applyEv(
        runEvent(
          "ev:pdc:stale-run",
          "run.updated",
          {
            ...staleRun,
            output: { value: { verdict: "fix-first" }, submittedAt: "2026-11-10T00:00:00.000Z" },
            status: "interrupted",
            completedAt: later,
          },
          later,
        ),
      );
      yield* applyEv({
        ...taskEvt,
        id: E("ev:pdc:stale-task"),
        occurredAt: later,
        payload: { ...staleTask, status: "interrupted", completedAt: later, updatedAt: later },
      });
      const p = yield* store.getThreadProjection(tid);
      assert.deepEqual(
        [p.runs[0]?.delegatedCompletion, p.runs[0]?.output, p.subagents[0]?.completionDelivery],
        [run.delegatedCompletion, output, taskEvt.payload.completionDelivery],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(tid, ["subagents"], { omitSettledSubagents: true }))
          .subagents,
        [],
      );
    }),
  );

  it.effect.each([
    ["CheCode's idle compaction", "agent", "server", undefined, true, "/compact"],
    ["compacting on return", "user", "web", "onReturn", true, "/compact"],
    ["a typed /compact", "user", "mobile", undefined, false, "/compact"],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = name.replaceAll(/\W+/g, "-");
        const [tid, runId, msgId] = [
          T(`thread:silent:${key}`),
          R(`run:silent:${key}`),
          M(`msg:silent:${key}`),
        ];
        const w = mkWriter(tid, now, `sil:${key}`);
        yield* w.thread({ title: "Idle compaction" });
        yield* w.msg(msgId, {
          createdBy,
          creationSource,
          ...(idleCompaction === undefined ? {} : { idleCompaction }),
          runId,
          role: "user",
          text,
        });
        yield* w.run(runId, {
          userMessageId: msgId,
          rootNodeId: N(`node:silent:${key}`),
          status: "running",
        });
        const presented = shellsOf(tid).pipe(
          Effect.map(({ both }) =>
            both.map((s): readonly [RunId | null, string | null, RunId | null, boolean] => [
              s.latestRunId ?? null,
              s.activityRunStatus ?? null,
              s.activeRunId ?? null,
              s.latestUserMessageAt != null,
            ]),
          ),
        );
        const vis: readonly [RunId | null, string | null, RunId | null, boolean] = [
          runId,
          "running",
          runId,
          true,
        ];
        const hid: readonly [RunId | null, string | null, RunId | null, boolean] = [
          null,
          null,
          null,
          false,
        ];
        assert.deepStrictEqual(yield* presented, silent ? [hid, hid] : [vis, vis]);
        const running = (yield* store.getThreadProjection(tid)).runs[0]!;
        const remId = R(`run:silent:${key}:removed`);
        yield* w.run(
          remId,
          {
            ...running,
            id: remId,
            ordinal: 2,
            userMessageId: M(`msg:silent:${key}:rem`),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
          "run.updated",
        );
        assert.deepStrictEqual(
          (yield* presented).map((s) => s[0]),
          silent ? [remId, remId] : [runId, runId],
        );
        yield* w.run(runId, { ...running, status: "failed", completedAt: now }, "run.updated");
        assert.deepStrictEqual(
          (yield* presented).map((s) => s[0]),
          [runId, runId],
        );
        yield* w.run(runId, { ...running, status: "running", completedAt: null }, "run.updated");
        yield* w.item(I(`item:silent:${key}:cmp`), {
          type: "compaction",
          runId,
          driver,
          status: "failed",
          title: "Context compaction failed",
          summary: "Not enough messages to compact.",
        });
        const end: readonly [RunId | null, string | null, RunId | null, boolean] = [
          runId,
          "running",
          runId,
          !silent,
        ];
        assert.deepStrictEqual(yield* presented, [end, end]);
      }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { hours: 1 });
      const [tid, runId, root] = [T("thread:psi"), R("run:psi"), N("node:psi")];
      const w = mkWriter(tid, now, "psi");
      const run = makeRun(tid, runId, now, {
        userMessageId: M("msg:psi"),
        rootNodeId: root,
        status: "running",
      });
      const ms = (v: DateTime.Utc | null | undefined) =>
        v == null ? null : DateTime.toEpochMillis(v);
      const putRun = (
        id: RunId,
        ord: number,
        status: OrchestrationV2Run["status"],
        ov: Partial<OrchestrationV2Run> = {},
        at = now,
      ) => w.run(id, { ...run, id, ordinal: ord, status, ...ov }, "run.updated", at);
      yield* w.thread({ title: "Interruptible shell run" });
      yield* w.run(runId, run);
      const init = (yield* shellsOf(tid)).sql;
      assert.deepEqual(
        [
          init.status,
          init.activeRunId,
          ms(init.latestRunRequestedAt),
          ms(init.latestRunStartedAt),
          init.latestRunCompletedAt,
        ],
        ["running", runId, ms(now), ms(now), null],
      );
      const reqId = RR("req:psi:q");
      for (const [responseCapability, blocking] of [
        [{ type: "message" }, false],
        [{ type: "live", providerSessionId: PS("session:q") }, true],
      ] as const) {
        yield* w.req(reqId, root, "user_input", { responseCapability });
        yield* assertShellIdx();
        for (const s of (yield* shellsOf(tid)).both)
          assert.deepEqual(
            [s.activeRunId, s.pendingRuntimeRequest],
            [runId, { id: reqId, kind: "user_input", createdAt: now, blocking }],
          );
      }
      yield* putRun(runId, run.ordinal, "waiting");
      assert.deepEqual(
        [(yield* shellsOf(tid)).sql.status, (yield* shellsOf(tid)).sql.activeRunId],
        ["waiting", null],
      );
      const newer = R("run:clock:newer");
      for (const status of ["queued", "cancelled"] as const) {
        yield* putRun(newer, 2, status, {
          requestedAt: later,
          startedAt: null,
          completedAt: status === "cancelled" ? later : null,
        });
        for (const act of ["preparing", "running", "waiting", "completed"] as const) {
          yield* putRun(
            runId,
            run.ordinal,
            act,
            {
              startedAt: act === "preparing" ? null : now,
              completedAt: act === "completed" ? later : null,
            },
            later,
          );
          for (const s of (yield* shellsOf(tid)).both)
            assert.deepEqual(
              [ms(s.activityRunStartedAt), s.latestRunId],
              [act === "completed" ? null : ms(now), status === "cancelled" ? runId : newer],
            );
        }
      }
      yield* putRun(runId, run.ordinal, "completed", { startedAt: now, completedAt: now }, later);
      for (const s of (yield* shellsOf(tid)).both) assert.equal(s.latestRunId, newer);
      yield* putRun(newer, 2, "queued", {
        queueHeld: true,
        requestedAt: later,
        startedAt: null,
        completedAt: null,
      });
      for (const s of (yield* shellsOf(tid)).both)
        assert.deepEqual([s.latestRunId, s.status], [runId, "completed"]);
      yield* putRun(
        runId,
        run.ordinal,
        "queued",
        { queueHeld: true, startedAt: null, completedAt: null },
        later,
      );
      for (const s of (yield* shellsOf(tid)).both)
        assert.deepEqual([s.latestRunId, s.status], [null, "idle"]);
      yield* putRun(runId, run.ordinal, "running", {
        requestedAt: later,
        startedAt: later,
        workStartedAt: now,
      });
      for (const s of (yield* shellsOf(tid)).both)
        assert.equal(ms(s.activityRunStartedAt), ms(now));
    }),
  );

  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const [settled, running, member, child] = ["settled", "running", "member", "child"].map((n) =>
        T(`thread:rc:${n}`),
      ) as [ThreadId, ThreadId, ThreadId, ThreadId];
      const tw = (id: ThreadId) => mkWriter(id, now, id);
      const rolledBack = yield* addRolledBack("recovery-candidates");
      const orphaned = T("thread:recovery-candidates:orphaned");
      yield* tw(orphaned).thread({ projectId: P("project:rc"), title: "Orphaned" });
      yield* tw(orphaned).item(
        I("item:rc:orphaned"),
        cFields(R("run:rc:missing"), 1, "sleep 60", { nodeId: N("n:rc:o"), status: "running" }),
      );
      const nativeOnly = yield* addRolledBack("runless-native-recovery");
      for (const status of ["pending", "running", "waiting", "completed"] as const) {
        yield* tw(nativeOnly).sub(N("n:rnr"), N("n:rnr:p"), {
          origin: "provider_native",
          nativeTaskRef: { driver, nativeId: "runless-native", strength: "strong" },
          title: "Workflow member",
          status,
        });
        assert.equal(
          (yield* store.getRecoveryThreadIds("runtime")).includes(nativeOnly),
          status !== "completed",
        );
      }
      for (const id of [settled, running, member, child])
        yield* tw(id).thread({ projectId: P("project:rc") });
      yield* tw(running).run(R("run:rc:running"), {
        userMessageId: M("msg:rc:r"),
        rootNodeId: N("node:rc:r"),
        status: "running",
      });
      const [memberId, childRoot, coord] = [
        N("node:rc:member"),
        N("node:rc:child-root"),
        N("node:rc:coord"),
      ];
      const ref = { driver, nativeId: "workflow:agent:1", strength: "strong" as const };
      const memberEvt = mkSub("ev:rc:member", member, memberId, coord, now, {
        origin: "provider_native",
        childThreadId: child,
        nativeTaskRef: ref,
        title: "Member",
        status: "running",
      });
      yield* applyEv(memberEvt);
      yield* tw(member).node(memberId, {
        parentNodeId: coord,
        rootNodeId: coord,
        kind: "subagent",
        nativeItemRef: ref,
      });
      yield* tw(child).node(childRoot, { kind: "root_turn", nativeItemRef: ref });
      const recIds = yield* store.getRecoveryThreadIds("runtime");
      for (const inc of [running, orphaned, member, child]) assert.include(recIds, inc);
      for (const exc of [settled, rolledBack]) assert.notInclude(recIds, exc);
      const [mr, cr] = [
        yield* store.getRuntimeRecoveryProjection(member),
        yield* store.getRuntimeRecoveryProjection(child),
      ];
      assert.deepEqual(
        [ids(mr.subagents), ids(mr.nodes), ids(cr.nodes)],
        [[memberId], [memberId], [childRoot]],
      );
      yield* applyEv({
        ...memberEvt,
        id: E("ev:rc:cancel"),
        payload: { ...memberEvt.payload, status: "cancelled", completedAt: now },
      });
      assert.include(yield* store.getRecoveryThreadIds("runtime"), child);
    }),
  );

  it.effect(
    "backs off only refused usage-limit continuations, then honors a new provider reset",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const tid = yield* addRolledBack("refused-limit");
        const origin = (yield* store.getThreadProjection(tid)).runs[0]!;
        const now = recAt(0);
        const w = mkWriter(tid, now, "rl");
        const reset = (m: number) => DateTime.formatIso(DateTime.add(now, { minutes: m }));
        let prev = origin.id;
        for (const [idx, mins] of [2, 5, 15, null, 60, 2].entries()) {
          const runId = R(`refused:${idx}`);
          yield* w.run(runId, {
            ...origin,
            id: runId,
            ordinal: idx + 2,
            status: "failed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            usageLimitContinuationOfRunId: prev,
          });
          yield* w.item(
            I(`refused-error:${idx}`),
            errFields(runId, origin.rootNodeId, idx + 2, {
              class: "usage_limit",
              message: "Limit reached",
              retryable: true,
              code: null,
              resetAt: idx === 4 ? reset(60) : idx === 1 ? reset(0) : null,
            }),
          );
          const c = (yield* store.getLimitRecoveryCandidates({
            now,
            autoResume: true,
            snooze: false,
          })).find((r) => r.id === tid);
          if (mins === null) assert.isUndefined(c);
          else
            assert.deepEqual(
              [c?.usageLimitResetAt, c?.refusedContinuationOfRunId],
              [reset(mins), idx === 4 ? undefined : prev],
            );
          prev = runId;
        }
      }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const [tid, otherTid] = [
        yield* addRolledBack("limit-shell"),
        yield* addRolledBack("other-limit-shell"),
      ];
      const orig = (yield* store.getThreadProjection(tid)).runs[0]!;
      const now = yield* DateTime.now;
      const w = mkWriter(tid, now, "ls");
      const resetAt = "2099-01-01T00:00:00.000Z";
      const limitItem = makeTurnItem(
        tid,
        I("ls:error"),
        now,
        errFields(
          orig.id,
          orig.rootNodeId,
          2,
          {
            class: "usage_limit",
            message: "Plan limit reached.",
            resetAt,
            code: "usageLimitExceeded",
            retryable: null,
          },
          "Usage limit reached",
        ),
      ) as Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
      const setRun = (status: typeof orig.status, rootNodeId = orig.rootNodeId) =>
        w.run(orig.id, { ...orig, rootNodeId, status }, "run.updated");
      const cand = (
        opts: {
          readonly now?: DateTime.Utc;
          readonly autoResume?: boolean;
          readonly snooze?: boolean;
        } = {},
      ) =>
        store
          .getLimitRecoveryCandidates({ now, autoResume: true, snooze: false, ...opts })
          .pipe(Effect.map((rs) => rs.find((r) => r.id === tid)));
      const assertSum = Effect.fnUntraced(function* (err: string | null, cls: string | null) {
        const { sql: sh, both } = yield* shellsOf(tid);
        for (const s of both)
          assert.deepEqual(
            [s.lastError, s.lastErrorClass, s.usageLimitResetAt],
            [err, cls, cls === "usage_limit" ? resetAt : null],
          );
        assert.isNull((yield* shellsOf(otherTid)).sql.lastErrorClass);
        const rows = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        });
        const row = rows.find((r) => r.id === tid);
        if (cls === "usage_limit")
          assert.deepEqual(row, {
            id: sh.id,
            status: sh.status,
            lastErrorClass: sh.lastErrorClass,
            usageLimitResetAt: sh.usageLimitResetAt,
            latestRunId: sh.latestRunId,
            latestRunCompletedAt: sh.latestRunCompletedAt,
            updatedAt: sh.updatedAt,
            archivedAt: sh.archivedAt,
            settledOverride: sh.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sh.limitRecovery,
            snoozedUntil: sh.snoozedUntil,
          });
        else assert.isUndefined(row);
        assert.isUndefined(rows.find((r) => r.id === otherTid));
      });
      yield* applyEv(turnItemUpdatedEvent("ev:ls:err", limitItem));
      yield* setRun("failed");
      yield* assertSum("Plan limit reached.", "usage_limit");
      const [qRun, cRun, aRun] = [R("run:ls:q"), R("run:ls:c"), R("run:ls:a")];
      for (const [id, off, status, startedAt, completedAt] of [
        [qRun, 1, "queued", null, null],
        [cRun, 2, "cancelled", null, now],
        [
          aRun,
          3,
          "completed",
          DateTime.subtract(now, { minutes: 10 }),
          DateTime.subtract(now, { minutes: 5 }),
        ],
      ] as const)
        yield* w.run(id, {
          ...orig,
          id,
          ordinal: orig.ordinal + off,
          rootNodeId: N(`n:${id}`),
          userMessageId: M(`m:${id}`),
          status,
          startedAt,
          completedAt,
        });
      yield* w.item(
        I("ls:c-msg"),
        uFields(cRun, 3, M(`m:${cRun}`), "cancelled", { nodeId: N(`n:${cRun}`) }),
      );
      yield* assertSum("Plan limit reached.", "usage_limit");
      for (const s of (yield* shellsOf(tid)).both)
        assert.deepEqual([s.status, s.latestRunId], ["failed", orig.id]);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id IN (${aRun}, ${qRun})`;
      yield* assertSum("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cRun}`;
      const [origRow] = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}`;
      const limitThread = (yield* store.getThreadProjection(tid)).thread;
      for (const archivedAt of [now, null]) {
        yield* applyEv(
          threadEv(
            `ev:ls:arch:${archivedAt !== null}`,
            archivedAt === null ? "thread.unarchived" : "thread.archived",
            { ...limitThread, archivedAt },
            now,
          ),
        );
        assert.strictEqual(Boolean(yield* cand()), archivedAt === null);
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.settledOverride', 'settled') WHERE thread_id = ${tid}`;
      assert.isUndefined(yield* cand());
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${origRow!.payload_json}, deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${tid}`;
      assert.isUndefined(yield* cand());
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${tid}`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json) VALUES ('ls:bad', ${tid}, ${orig.id}, ${orig.rootNodeId}, 99, 'error', 'failed', '2999-01-01T00:00:00.000Z', '{broken')`;
      assert.isUndefined(yield* cand());
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'ls:bad'`;
      const ro = { autoResume: false };
      const reset = DateTime.makeUnsafe(resetAt);
      const recovery = {
        runId: orig.id,
        resetAt,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      assert.isUndefined(yield* cand(ro));
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.limitRecovery', json(${encodeJson(recovery)})) WHERE thread_id = ${tid}`;
      assert.isUndefined(yield* cand());
      assert.deepEqual(
        [yield* store.getLimitRecoveryWakeAt(now), yield* store.getLimitRecoveryWakeAt(reset)],
        [DateTime.toEpochMillis(reset), null],
      );
      assert.deepEqual((yield* cand({ ...ro, now: reset }))?.limitRecovery, recovery);
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json) VALUES ('ls:req', ${tid}, ${orig.rootNodeId}, 'approval', 'pending', ${DateTime.formatIso(now)}, '{}')`;
      assert.isUndefined(yield* cand({ ...ro, now: reset }));
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'ls:req'`;
      const snoozed = DateTime.add(reset, { minutes: 1 });
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(snoozed)}) WHERE thread_id = ${tid}`;
      assert.isUndefined(yield* cand({ ...ro, now: reset }));
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(reset),
        DateTime.toEpochMillis(snoozed),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.snoozedUntil', NULL, '$.limitRecovery.autoResume', json('false')) WHERE thread_id = ${tid}`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
      assert.isUndefined(yield* cand({ now: reset }));
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${origRow!.payload_json} WHERE thread_id = ${tid}`;
      const sess = makeProviderSession(PS("session:ls:shared"), now, { cwd: "/workspace" });
      for (const id of [tid, otherTid])
        yield* applyEv(sessionEv(`ev:ls:bind:${id}`, "provider-session.attached", id, sess, now));
      yield* assertSum("Plan limit reached.", "usage_limit");
      yield* applyEv(
        sessionEv(
          "ev:ls:fail",
          "provider-session.updated",
          tid,
          { ...sess, status: "error", lastError: "Provider process exited." },
          now,
        ),
      );
      yield* assertSum("Provider process exited.", null);
      yield* applyEv(sessionEv("ev:ls:ok", "provider-session.updated", tid, sess, now));
      yield* assertSum("Plan limit reached.", "usage_limit");
      yield* applyEv(
        turnItemUpdatedEvent("ev:ls:child", {
          ...limitItem,
          id: I("ls:child"),
          nodeId: N("child"),
          ordinal: 3,
          failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
        }),
      );
      yield* assertSum("Plan limit reached.", "usage_limit");
      yield* applyEv(
        turnItemUpdatedEvent("ev:ls:rep", {
          ...limitItem,
          id: I("ls:rep"),
          ordinal: 4,
          failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
        }),
      );
      yield* assertSum("Provider failed.", "provider_error");
      for (const st of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* setRun(st);
        yield* assertSum(null, null);
      }
      yield* setRun("failed", N("new-root"));
      yield* assertSum(null, null);
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const [t1, t2, psId] = [T("thread:sps:1"), T("thread:sps:2"), PS("ps:sps")];
      const sess = makeProviderSession(psId, now, {
        status: "error",
        cwd: "/workspace",
        lastError: "provider process exited",
        capabilities: CodexProviderCapabilitiesV2,
      });
      for (const tid of [t1, t2]) {
        const w = mkWriter(tid, now, tid);
        yield* w.thread({ projectId: P("project:sps") });
        yield* applyEv(sessionEv(`ev:sps:${tid}`, "provider-session.attached", tid, sess, now));
        yield* w.pt(PT(`pt:${tid}`), {
          providerSessionId: psId,
          status: "active",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
        });
      }
      for (const tid of [t1, t2])
        assert.deepEqual(ids((yield* store.getThreadProjection(tid)).providerSessions), [psId]);
      assert.deepEqual(
        (yield* store.getShellSnapshot()).threads
          .filter((t) => t.id === t1 || t.id === t2)
          .map((t) => [t.id, t.lastError]),
        [
          [t1, "provider process exited"],
          [t2, "provider process exited"],
        ],
      );
      yield* applyEv(
        sessionEv(
          "ev:sps:run",
          "provider-session.updated",
          t1,
          { ...sess, status: "running", lastError: null },
          now,
        ),
      );
      const snap = yield* store.getThreadSnapshotWindow(t1, { rowLimit: 10 });
      assert.deepEqual(
        [ids(snap.projection.providerSessions), ids(snap.projection.providerThreads)],
        [[psId], [PT(`pt:${t1}`)]],
      );
      yield* applyEv({
        id: E("ev:sps:det"),
        type: "provider-session.detached",
        threadId: t1,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId: psId, detachedAt: now },
      });
      assert.deepEqual(
        [
          (yield* store.getThreadProjection(t1)).providerSessions.length,
          (yield* store.getThreadProjection(t2)).providerSessions.length,
        ],
        [0, 1],
      );
    }),
  );

  it.effect("selects the latest waiting secret only from active runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tid = yield* addRolledBack("shell-pending-secret");
      const [runId, nodeId] = [
        R("run:shell-pending-secret:rolled-back"),
        N("node:shell-pending-secret:rolled-back"),
      ];
      const now = yield* DateTime.now;
      const w = mkWriter(tid, now, "sec");
      for (const [id, ord, status] of [
        ["secret:a", 2, "waiting"],
        ["secret:b", 3, "waiting"],
        ["secret:c", 4, "completed"],
      ] as const)
        yield* w.item(
          I(id),
          {
            type: "secret_request",
            runId,
            nodeId,
            ordinal: ord,
            status,
            startedAt: now,
            completedAt: null,
            label: "Cred",
            reason: "Pending",
            secretStatus: status === "waiting" ? "pending" : "saved",
          },
          DateTime.add(now, { seconds: ord }),
        );
      const setRunSt = (status: string) =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${runId}`;
      const expectReq = (
        exp: readonly [string | undefined, boolean | undefined, boolean | undefined],
      ) =>
        shellsOf(tid).pipe(
          Effect.map(({ both }) => {
            for (const s of both)
              assert.deepEqual(
                [
                  s.pendingRuntimeRequest?.id,
                  s.pendingRuntimeRequest?.blocking,
                  s.pendingRuntimeRequest?.userOnly,
                ],
                exp,
              );
          }),
        );
      yield* setRunSt("running");
      yield* assertShellIdx();
      yield* expectReq(["secret:b", true, true]);
      const reqId = RR("req:sec:async");
      for (const [cap, fresh] of [
        [{ type: "live", providerSessionId: PS("session:ps") }, true],
        [{ type: "message" }, true],
        [{ type: "message" }, false],
      ] as const) {
        yield* w.req(
          reqId,
          nodeId,
          "user_input",
          {
            responseCapability: cap,
            createdAt: fresh
              ? DateTime.add(now, { seconds: 5 })
              : DateTime.subtract(now, { seconds: 1 }),
          },
          runId,
        );
        for (const s of (yield* shellsOf(tid)).both)
          assert.equal(s.pendingRuntimeRequest?.id, fresh ? reqId : "secret:b");
      }
      for (const st of [
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "rolled_back",
      ]) {
        yield* setRunSt(st);
        const term = st === "completed" || st === "rolled_back";
        yield* expectReq(term ? [reqId, false, undefined] : ["secret:b", true, true]);
      }
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const [tid, runId, attId, root, asst, ptId, turnId, uMsg, aMsg] = [
        T("thread:rb-prune"),
        R("run:rb-prune"),
        A("att:rb-prune"),
        N("n:rb-prune:root"),
        N("n:rb-prune:asst"),
        PT("pt:rb-prune"),
        PV("pv:rb-prune"),
        M("m:rb-prune:u"),
        M("m:rb-prune:a"),
      ];
      const run = makeRun(tid, runId, now, {
        providerThreadId: ptId,
        userMessageId: uMsg,
        rootNodeId: root,
        activeAttemptId: attId,
      });
      const rootNode = makeNode(tid, root, now, {
        runId,
        kind: "root_turn",
        status: "completed",
        countsForRun: true,
        providerThreadId: ptId,
      });
      const w = mkWriter(tid, now, "rbp");
      const ref = { nodeId: root, providerThreadId: ptId };
      yield* w.thread({ activeProviderThreadId: ptId });
      yield* w.pt(ptId, { status: "active" });
      yield* w.run(runId, run);
      yield* w.attempt(attId, runId, root, ptId, { providerTurnId: turnId });
      yield* w.node(root, rootNode);
      yield* w.node(asst, {
        ...ref,
        runId,
        parentNodeId: root,
        rootNodeId: root,
        status: "completed",
        providerTurnId: turnId,
      });
      yield* w.turn(turnId, ptId, root, 1, { runAttemptId: attId });
      yield* w.msg(uMsg, { runId, nodeId: root, role: "user", text: "rb user" });
      yield* w.msg(aMsg, { runId, nodeId: asst, text: "rb asst" });
      yield* w.item(I("i:rbp:u"), uFields(runId, 100, uMsg, "rb user", ref));
      yield* w.item(
        I("i:rbp:a"),
        aFields(runId, 101, aMsg, "rb asst", { ...ref, nodeId: asst, providerTurnId: turnId }),
      );
      yield* w.item(I("i:rbp:bg"), cFields(runId, 300, "sleep 60", { ...ref, status: "running" }));
      yield* w.run(runId, { ...run, status: "rolled_back" }, "run.updated");
      yield* w.node(root, { ...rootNode, status: "rolled_back" });
      const p = yield* store.getThreadProjection(tid);
      const sh = (yield* store.getShellSnapshot()).threads.find((e) => e.id === tid)!;
      assert.deepEqual(
        [
          p.runs.map((r) => r.status),
          p.nodes.map((n) => [n.id, n.status]),
          p.providerTurns.length,
          p.messages.length,
          p.turnItems.length,
          p.visibleTurnItems.length,
          sh.latestVisibleMessage,
          sh.pendingBackgroundTasks ?? [],
        ],
        [
          ["rolled_back"],
          [
            [asst, "completed"],
            [root, "rolled_back"],
          ],
          1,
          2,
          3,
          0,
          null,
          [],
        ],
      );
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const proj = P("project:fsr");
      const [src, tgt, srcPt, tgtPt] = [
        T("thread:fsr:src"),
        T("thread:fsr:tgt"),
        PT("pt:fsr:src"),
        PT("pt:fsr:tgt"),
      ];
      const [r1, r2, r3] = [1, 2, 3].map((i) => R(`run:fsr:${i}`)) as [RunId, RunId, RunId];
      const [n1, n2, n3] = [1, 2, 3].map((i) => N(`node:fsr:${i}`)) as [NodeId, NodeId, NodeId];
      const sw = mkWriter(src, now, "fsr");
      const textOf = (r: { readonly item: OrchestrationV2TurnItem }) =>
        r.item.type === "user_message" || r.item.type === "assistant_message"
          ? r.item.text
          : r.item.type;
      const fork = (
        id: ThreadId,
        parent: ThreadId,
        runId: RunId,
        pt?: ProviderThreadId,
        sideChat = false,
      ) =>
        sw.thread(
          {
            projectId: proj,
            ...(pt === undefined ? {} : { activeProviderThreadId: pt }),
            lineage: {
              parentThreadId: parent,
              relationshipToParent: "fork",
              rootThreadId: src,
              ...(sideChat ? { sideChat: true } : {}),
            },
            forkedFrom: { type: "run", threadId: parent, runId },
          },
          id,
        );
      const srcRun = (id: RunId, ord: number, nId: NodeId, status?: "rolled_back") =>
        sw.run(
          id,
          {
            ordinal: ord,
            providerThreadId: srcPt,
            userMessageId: M(`m:fsr:u:${ord}`),
            rootNodeId: nId,
            ...(status === undefined ? {} : { status }),
          },
          status === undefined ? "run.created" : "run.updated",
        );
      yield* sw.thread({ projectId: proj, activeProviderThreadId: srcPt });
      for (const [ord, rId, nId, u, a] of [
        [1, r1, n1, "source one", "one"],
        [2, r2, n2, "source two", "two"],
      ] as const) {
        yield* srcRun(rId, ord, nId);
        yield* sw.item(
          I(`ti:fsr:u:${ord}`),
          uFields(rId, ord * 100, M(`m:fsr:u:${ord}`), u, { nodeId: nId, providerThreadId: srcPt }),
        );
        yield* sw.item(
          I(`ti:fsr:a:${ord}`),
          aFields(rId, ord * 100 + 1, M(`m:fsr:a:${ord}`), a, {
            nodeId: nId,
            providerThreadId: srcPt,
          }),
        );
      }
      yield* fork(tgt, src, r2, tgtPt);
      assert.deepEqual(
        (yield* store.getThreadProjection(tgt)).visibleTurnItems.map((r) => r.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );
      yield* srcRun(r2, 2, n2, "rolled_back");
      assert.deepEqual(
        (yield* store.getThreadRecords(src, ["messages"])).messages,
        (yield* store.getThreadProjection(src)).messages,
      );
      const tgtAfter = yield* store.getThreadProjection(tgt);
      assert.deepEqual(
        ids(yield* ContextHandoffService.readInheritedHandoffItems(store, tgtAfter.thread)),
        tgtAfter.visibleTurnItems.filter((r) => r.visibility === "inherited").map((r) => r.item.id),
      );
      assert.equal((yield* shellsOf(src)).sql.itemCount, 2);
      const tgtSh = (yield* shellsOf(tgt)).sql;
      assert.deepEqual(
        [tgtSh.itemCount, tgtSh.visibleItemCount],
        [0, tgtAfter.visibleTurnItems.length],
      );
      const side = T("thread:fsr:side");
      yield* fork(side, src, r1, undefined, true);
      assert.deepEqual(
        [
          (yield* shellsOf(side)).sql.visibleItemCount,
          (yield* store.getThreadProjection(side)).visibleTurnItems.length,
          (yield* store.getTimelinePage(side, { limit: 20, view: "activity" })).totalItems,
        ],
        [0, 0, 0],
      );
      const win2 = (id: ThreadId, anchorItemId?: TurnItemId) =>
        store.getThreadSnapshotWindow(id, {
          rowLimit: 2,
          ...(anchorItemId === undefined ? {} : { anchorItemId }),
        });
      const tl = (opts: ProjectionStore.ProjectionTimelinePageOptions) =>
        store.getTimelinePage(tgt, { view: "activity", ...opts });
      const [fwd, nxt, newest] = [
        yield* tl({ limit: 2 }),
        yield* tl({ limit: 10, afterPosition: 1 }),
        yield* tl({ limit: 2, beforePosition: Number.POSITIVE_INFINITY }),
      ];
      const earlier = yield* tl({ limit: 10, beforePosition: newest.items[0]!.position });
      assert.deepEqual(
        [fwd.items, fwd.totalItems, nxt.items, newest.items, earlier.items],
        [
          tgtAfter.visibleTurnItems.slice(0, 2),
          tgtAfter.visibleTurnItems.length,
          tgtAfter.visibleTurnItems.slice(2),
          tgtAfter.visibleTurnItems.slice(-2),
          tgtAfter.visibleTurnItems.slice(0, -2),
        ],
      );
      assert.isTrue(
        fwd.hasMore && !nxt.hasMore && nxt.hasEarlier && earlier.hasMore && !earlier.hasEarlier,
      );
      const cntOf = (limit: number) => {
        const t = traceSql();
        return tl({ limit }).pipe(
          Effect.withTracer(t.tracer),
          Effect.map((p) => ({ p, n: t.statements.length })),
        );
      };
      const [one, full] = [yield* cntOf(1), yield* cntOf(10)];
      assert.deepEqual([full.p.items, full.n], [tgtAfter.visibleTurnItems, one.n]);
      assert.deepEqual(
        tgtAfter.visibleTurnItems.map((r) => [
          r.visibility,
          r.item.type,
          textOf(r) === r.item.type ? r.item.title : textOf(r),
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* sw.run(
        r3,
        { ordinal: 4, providerThreadId: srcPt, userMessageId: M("m:fsr:u:3"), rootNodeId: n3 },
        "run.updated",
      );
      yield* sqlItems(
        ordsFrom(0, 300).map((i) =>
          makeTurnItem(
            src,
            I(`ti:fsr:post:${i}`),
            now,
            cFields(r3, i < 10 ? 190 + i : 300 + i, "echo later", {
              nodeId: n3,
              providerThreadId: srcPt,
              title: "post fork",
              output: "later",
            }),
          ),
        ),
        nowIso,
      );
      const bTr = traceSql();
      const bFork = yield* win2(tgt).pipe(Effect.withTracer(bTr.tracer));
      const ret = bTr.statements.filter((s) => s.includes("WITH RECURSIVE retained"));
      assert.lengthOf(ret, 1);
      assert.match(
        (yield* planOf(ret[0])).find((d) => d.startsWith("SEARCH live ")) ?? "",
        /nodes_live_idx/,
      );
      assert.lengthOf(
        bTr.statements.filter((s) => s.includes("SELECT node.payload_json")),
        1,
      );
      assert.deepEqual(
        [
          bFork.projection.turnItems.length,
          bFork.projection.visibleTurnItems.map((r) => [r.visibility, r.item.type]),
        ],
        [
          0,
          [
            ["inherited", "user_message"],
            ["inherited", "assistant_message"],
            ["synthetic", "fork"],
          ],
        ],
      );
      assert.deepEqual(
        (yield* win2(tgt, I("ti:fsr:a:1"))).projection.visibleTurnItems.map(textOf),
        ["source one", "one", "fork"],
      );

      const emptyRun = R("run:fsr:empty");
      yield* sw.run(
        emptyRun,
        {
          ordinal: 3,
          providerThreadId: srcPt,
          userMessageId: M("m:fsr:empty"),
          rootNodeId: N("n:fsr:empty"),
        },
        "run.updated",
      );
      const setFork = (r: RunId) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${r}) WHERE thread_id = ${tgt}`;
      yield* setFork(emptyRun);
      assert.deepEqual((yield* win2(tgt)).projection.visibleTurnItems.map(textOf), [
        "source two",
        "two",
        "fork",
      ]);
      yield* setFork(r2);

      const [tgtRun, tgtNode, supNode] = [
        R("run:fsr:tgt:1"),
        N("node:fsr:tgt:1"),
        N("node:fsr:sup"),
      ];
      yield* mkWriter(tgt, now, "fsr:t").run(
        tgtRun,
        { providerThreadId: tgtPt, userMessageId: M("m:fsr:t:1"), rootNodeId: tgtNode },
        "run.updated",
      );
      const cmd = (
        th: ThreadId,
        id: string,
        rId: RunId,
        o: number,
        ov: Partial<Extract<ItemInput, { readonly type: "command_execution" }>> = {},
      ) => makeTurnItem(th, I(id), now, cFields(rId, o, "echo", { output: "x", ...ov }));
      yield* sqlItems(
        [
          ...ordsFrom(1, 102).map((o) =>
            cmd(tgt, `ti:fsr:t:${o}`, tgtRun, o, { nodeId: tgtNode, providerThreadId: tgtPt }),
          ),
          ...[...ordsFrom(1, 99), ...ordsFrom(101, 99)].map((o) =>
            cmd(src, `ti:fsr:lin:${o}`, o < 100 ? r1 : r2, o),
          ),
          ...ordsFrom(201, 100).map((o) =>
            makeTurnItem(src, I(`ti:fsr:hi:${o}`), now, {
              type: "run_interrupt_result",
              runId: r2,
              nodeId: supNode,
              providerThreadId: srcPt,
              ordinal: o,
              title: "Stopped",
              message: "Stopped",
            }),
          ),
        ],
        nowIso,
      );
      yield* sqlAttempt(src, {
        id: "att:fsr:sup",
        runId: r2,
        attemptOrdinal: 2,
        rootNodeId: supNode,
        providerThreadId: srcPt,
        status: "superseded",
        reason: "retry",
        startedAt: nowIso,
        completedAt: nowIso,
      });
      const nested = T("thread:fsr:nested");
      yield* fork(nested, tgt, tgtRun);
      assert.deepEqual(
        (yield* win2(nested)).projection.visibleTurnItems.map((r) => r.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );
      const fullNested = yield* store.getThreadProjection(nested);
      const expNested = sids(fullNested.visibleTurnItems);
      const walkNested = Effect.fnUntraced(function* (rowLimit: number, userTurnLimit?: number) {
        const pol =
          userTurnLimit === undefined
            ? { policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined } }
            : {};
        const init = buildBoundedThreadProjection({
          ...pol,
          projection: (yield* store.getThreadSnapshotWindow(nested, {
            rowLimit,
            ...(userTurnLimit === undefined ? {} : { userTurnLimit }),
          })).projection,
          snapshotSequence: 1,
        });
        const walked = sids(init.projection.visibleTurnItems);
        let pages = 1;
        for (let c = init.historyCursor; c !== null; pages += 1) {
          const d = decodeThreadHistoryCursor(c);
          const s = yield* store.getThreadSnapshotWindow(nested, {
            rowLimit,
            ...(userTurnLimit === undefined ? {} : { userTurnLimit: 20 }),
            anchorItemId: I(d.si),
            anchorThreadId: T(d.st),
          });
          const p = selectHistoryPageFromCursor({
            ...pol,
            items: s.projection.visibleTurnItems,
            cursor: c,
            snapshotSequence: s.snapshotSequence,
          });
          walked.unshift(...sids(p.items));
          c = p.nextCursor;
        }
        return { ids: walked, pages };
      });
      const byRows = yield* walkNested(THREAD_HISTORY_PAGE_POLICY.maxItems + 2);
      assert.isTrue(byRows.pages >= 3);
      assert.deepEqual(byRows.ids, expNested);
      assert.deepEqual((yield* walkNested(77, 10)).ids, expNested);
      assert.deepEqual(
        (yield* store.getTimelinePage(nested, { view: "activity", limit: expNested.length + 1 }))
          .items,
        fullNested.visibleTurnItems,
      );
      assert.deepEqual(
        (yield* store.getTimelinePage(nested, { view: "messages", limit: 2 })).items,
        fullNested.visibleTurnItems
          .filter((r) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(r.item.type),
          )
          .slice(0, 2),
      );

      const [emId, emRun, elId] = [T("thread:fsr:em"), R("run:fsr:em"), T("thread:fsr:el")];
      yield* fork(emId, src, r2);
      yield* mkWriter(emId, now, "fsr:em").run(
        emRun,
        { userMessageId: M("m:fsr:em"), rootNodeId: N("n:fsr:em") },
        "run.updated",
      );
      yield* fork(elId, emId, emRun);
      assert.deepEqual(
        (yield* win2(elId)).projection.visibleTurnItems.map((r) => [r.sourceThreadId, r.item.type]),
        [
          [src, "user_message"],
          [src, "assistant_message"],
          [src, "fork"],
          [emId, "fork"],
        ],
      );

      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE run_id IN (${r1}, ${r2})`;
      const imp = {
        ...makeTurnItem(
          src,
          I("ti:fsr:imp"),
          now,
          aFields(null, 50, M("m:fsr:imp"), "legacy import before empty fork"),
        ),
        historyOrigin: "v1_import",
      };
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) VALUES (${imp.id}, ${src}, NULL, NULL, NULL, NULL, NULL, 50, 'assistant_message', 'completed', ${nowIso}, ${encodeJson(imp)})`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import') WHERE thread_id = ${src}`;
      yield* setFork(emptyRun);
      assert.deepEqual(
        (yield* win2(tgt)).projection.visibleTurnItems.map((r) => [
          r.visibility,
          r.sourceThreadId,
          textOf(r),
        ]),
        [
          ["inherited", src, "legacy import before empty fork"],
          ["synthetic", src, "fork"],
          ["local", tgt, "command_execution"],
          ["local", tgt, "command_execution"],
        ],
      );

      yield* applyEv(
        threadEv(
          "ev:fsr:del",
          "thread.deleted",
          { ...(yield* store.getThreadProjection(src)).thread, deletedAt: now },
          now,
        ),
      );
      const afterDel = yield* store.getShellSnapshot();
      assert.isUndefined(afterDel.threads.find((t) => t.id === src));
      for (const fId of [tgt, nested]) {
        const exp = (yield* store.getThreadProjection(fId)).visibleTurnItems.length;
        assert.deepEqual(
          [
            (yield* store.getThreadShell(fId))?.visibleItemCount,
            afterDel.threads.find((t) => t.id === fId)?.visibleItemCount,
          ],
          [exp, exp],
        );
      }
    }),
  );

  it.effect("hides source turns rewound before the fork from a fork's visible items", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const rewoundAt = DateTime.add(now, { minutes: 1 });
      const forkedAt = DateTime.add(now, { minutes: 2 });
      const [proj, src, tgt, pt] = [
        P("project:far"),
        T("thread:far:src"),
        T("thread:far:tgt"),
        PT("pt:far"),
      ];
      const [rIds, nIds] = [
        [1, 2, 3].map((o) => R(`run:far:${o}`)),
        [1, 2, 3].map((o) => N(`node:far:${o}`)),
      ];
      const sw = mkWriter(src, now, "far");
      const mk = (o: number, status: "completed" | "rolled_back", completedAt = now) =>
        makeRun(src, rIds[o - 1]!, now, {
          ordinal: o,
          providerThreadId: pt,
          userMessageId: M(`m:far:u:${o}`),
          rootNodeId: nIds[o - 1]!,
          status,
          completedAt,
        });
      yield* sw.thread({
        projectId: proj,
        activeProviderThreadId: pt,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: src },
      });
      for (const [i, txt] of ["one", "two", "three"].entries()) {
        const o = i + 1;
        const [rId, nId, mId] = [rIds[i]!, nIds[i]!, M(`m:far:u:${o}`)];
        const ref = { nodeId: nId, providerThreadId: pt };
        yield* sw.run(rId, mk(o, "completed"));
        yield* sw.item(I(`ti:far:u:${o}`), uFields(rId, o * 100, mId, `prompt ${txt}`, ref));
        yield* sw.item(
          I(`ti:far:a:${o}`),
          aFields(rId, o * 100 + 1, M(`m:far:a:${o}`), `reply ${txt}`, ref),
        );
        if (o === 2) yield* sw.run(rId, mk(o, "rolled_back", rewoundAt), "run.updated", rewoundAt);
      }
      const forkEvt = threadCreatedEvent(
        "ev:far:fork",
        makeThread(tgt, now, {
          projectId: proj,
          activeProviderThreadId: pt,
          lineage: { parentThreadId: src, relationshipToParent: "fork", rootThreadId: src },
          forkedFrom: { type: "run", threadId: src, runId: rIds[2]! },
        }),
        forkedAt,
      );
      yield* applyEv(forkEvt);
      const texts = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
        rows.map((r) =>
          r.item.type === "user_message" || r.item.type === "assistant_message"
            ? r.item.text
            : r.item.type,
        );
      const exp = ["prompt one", "reply one", "prompt three", "reply three", "fork"];
      assert.deepEqual(
        texts((yield* store.getThreadProjection(src)).visibleTurnItems),
        exp.slice(0, -1),
      );
      const check = Effect.fnUntraced(function* () {
        const ho = yield* ContextHandoffService.readInheritedHandoffItems(
          store,
          (yield* store.getThreadRecords(tgt, [])).thread,
        );
        assert.deepEqual(texts(ho.map((item) => ({ item }))), exp.slice(0, -1));
        assert.deepEqual(texts((yield* store.getThreadProjection(tgt)).visibleTurnItems), exp);
        assert.deepEqual(
          texts((yield* store.getTimelinePage(tgt, { view: "activity", limit: 10 })).items),
          exp,
        );
        assert.deepEqual(
          texts(
            (yield* store.getThreadSnapshotWindow(tgt, { rowLimit: 10 })).projection
              .visibleTurnItems,
          ),
          exp,
        );
        assert.equal((yield* store.getThreadShell(tgt))?.visibleItemCount, exp.length);
      });
      yield* check();
      for (const i of [2, 0]) {
        yield* sw.run(rIds[i]!, mk(i + 1, "rolled_back"), "run.updated", forkedAt);
        yield* applyEv(forkEvt);
        yield* check();
      }
    }),
  );

  it.effect(
    "getCheckpointRefresh and getInheritedBackgroundTurnItems use targeted indexed lookups",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const tid = T("thread:cp-refresh");
        const [r1, r2] = [R("run:cpr:1"), R("run:cpr:2")];
        const [rootS, busyS, idleS] = [CS("s:cpr:root"), CS("s:cpr:busy"), CS("s:cpr:idle")];
        const node = N("node:cpr:root");
        const w = mkWriter(tid, DateTime.makeUnsafe("2026-09-29T10:00:00.000Z"), "cpr");
        assert.equal(
          (yield* store.getCheckpointRefresh(T("missing"), r2).pipe(Effect.flip))._tag,
          "ProjectionStoreThreadNotFoundError",
        );
        yield* w.thread({ title: "Checkpoint refresh" });
        for (const [o, r] of [
          [1, r1],
          [2, r2],
        ] as const)
          yield* w.run(r, { ordinal: o, userMessageId: M(`m:cpr:${o}`), rootNodeId: node });
        for (const [i, id, kind, cwd, rp] of [
          [0, rootS, "root_run", "/ws/root", undefined],
          [1, busyS, "manual", "/ws/api", "/ws/api"],
          [2, idleS, "manual", "/ws/docs", "/ws/docs"],
        ] as const)
          yield* w.scope(id, r1, node, {
            kind,
            ordinalWithinParent: i,
            advancesAppRunCount: i === 0,
            cwd,
            ...(rp === undefined ? {} : { repositoryPath: rp }),
          });
        yield* w.cp(CP("cp:cpr:busy"), busyS, r2, node, 2);
        yield* w.cp(CP("cp:cpr:idle"), idleS, r1, node, 1);
        const rec = compileRec();
        assert.deepEqual((yield* rec.provide(store.getCheckpointRefresh(tid, r2))).scopes, [
          { id: rootS, cwd: "/ws/root", hasCheckpointForRun: false },
          { id: busyS, cwd: "/ws/api", hasCheckpointForRun: true },
          { id: idleS, cwd: "/ws/docs", hasCheckpointForRun: false },
        ]);
        assert.isTrue(
          (yield* store.getCheckpointRefresh(tid, R("missing"))).scopes.every(
            (s) => !s.hasCheckpointForRun,
          ),
        );
        const [q, p] = rec.compiled.find(([s]) =>
          s.includes("orchestration_v2_projection_checkpoint_scopes"),
        )!;
        assert.notMatch(
          yield* assertPlan(
            q,
            [
              "USING INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx (scope_id=? AND ordinal_within_scope=?)",
            ],
            p,
          ),
          /orchestration_v2_projection_checkpoints USING INDEX .*thread/,
        );

        const ibgTid = T("thread:ibg");
        const [pt1, pt2] = [PT("pt:ibg:1"), PT("pt:ibg:2")];
        const [ir1, ir2, ir3] = [R("run:ibg:1"), R("run:ibg:2"), R("run:ibg:3")];
        const iw = mkWriter(ibgTid, DateTime.makeUnsafe("2026-09-29T11:00:00.000Z"), "ibg");
        assert.equal(
          (yield* store
            .getInheritedBackgroundTurnItems({
              threadId: T("missing"),
              currentProviderThreadId: pt1,
              currentRunOrdinal: 3,
            })
            .pipe(Effect.flip))._tag,
          "ProjectionStoreThreadNotFoundError",
        );
        yield* iw.thread({ activeProviderThreadId: pt1 });
        for (const [id, o, status] of [
          [ir1, 1, "interrupted"],
          [ir2, 2, "completed"],
          [ir3, 3, "running"],
        ] as const)
          yield* iw.run(id, {
            ordinal: o,
            providerThreadId: pt1,
            userMessageId: M(`m:ibg:${o}`),
            status,
          });
        const matchId = I("i:ibg:match");
        for (const [idx, [id, runId, providerThreadId, status]] of (
          [
            [matchId, ir1, pt1, "running"],
            [I("i:ibg:done"), ir1, pt1, "completed"],
            [I("i:ibg:pt2"), ir1, pt2, "running"],
            [I("i:ibg:r2"), ir2, pt1, "running"],
            [I("i:ibg:r3"), ir3, pt1, "running"],
          ] as const
        ).entries())
          yield* iw.item(
            id,
            cFields(runId, idx + 1, "echo", { providerThreadId, status, output: "x".repeat(4096) }),
          );
        assert.deepEqual(
          yield* store.getInheritedBackgroundTurnItems({
            threadId: ibgTid,
            currentProviderThreadId: pt1,
            currentRunOrdinal: 3,
          }),
          [{ id: matchId, runId: ir1 }],
        );
      }),
  );

  it.effect("bounds handoff payload reads and counts full command output in one snapshot", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const [tid, runId, now] = [T("thread:bounded-handoff"), R("run:bh"), recAt(1)];
      yield* seedRecordsThread(tid);
      const output = "界".repeat(750_000) + "✅ finished";
      const mk = (o: number, f: ItemInput) => makeTurnItem(tid, I(`bounded:${o}`), now, f);
      const cmd = mk(1, cFields(runId, 1, "first", { output })) as Extract<
        OrchestrationV2TurnItem,
        { readonly type: "command_execution" }
      >;
      for (const payload of [
        mk(3, cFields(runId, 3, "second", { output })),
        cmd,
        mk(2, {
          type: "dynamic_tool",
          runId,
          ordinal: 2,
          toolName: "read",
          input: { path: "x" },
          output: "large",
        }),
        mk(4, {
          type: "file_change",
          ordinal: 4,
          fileName: "f",
          diffStr: "d",
          oldStr: "o",
          newStr: "n",
        }),
      ] as const)
        yield* applyEv(turnItemUpdatedEvent(`ev:${payload.id}`, payload, now));
      const tr = traceSql();
      const compact = yield* store
        .getHandoffItems(tid, [runId, null])
        .pipe(Effect.withTracer(tr.tracer));
      const pages = tr.statements.flatMap((q, i) =>
        q.includes("SELECT rowid, payload_json FROM orchestration_v2_projection_turn_items")
          ? [tr.queryTransactions[i]]
          : [],
      );
      assert.isTrue(pages.length === 2 && pages[0] !== null && pages[0] === pages[1]);
      assert.deepEqual(ordsOf(compact), [1, 2, 3, 4]);
      assert.deepEqual(
        compact[1],
        mk(2, { type: "dynamic_tool", runId, ordinal: 2, toolName: "read", input: null }),
      );
      assert.deepEqual(compact[3], mk(4, { type: "file_change", ordinal: 4, fileName: "f" }));
      assert.deepEqual(yield* store.getHandoffItems(tid, [null]), [compact[3]!]);
      assert.deepEqual(compact[0], {
        ...cmd,
        output: output.slice(-(HANDOFF_COMMAND_OUTPUT_CHARS + 1)),
      });
      assert.deepEqual(limitCommandOutput(compact[0]!), limitCommandOutput(cmd));
      assert.deepEqual(yield* store.getTurnStartHistory(tid, [runId]), [compact[0]!, compact[2]!]);
      assert.deepEqual(yield* store.getProviderSwitchHistory(tid, [runId]), [
        compact[0]!,
        { id: I("bounded:2"), skipped: true },
        compact[2]!,
      ]);
      assert.equal(
        yield* store.sumTurnStartHistory(tid, (e) =>
          e.type === "command_execution" ? (e.output?.length ?? 0) : 0,
        ),
        2 * output.length,
      );
      assert.deepEqual(yield* store.getTurnItem({ threadId: tid, itemId: cmd.id }), cmd);
      assert.equal(
        (yield* store.getProviderSwitchHistory(T("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
      yield* applyEv(
        turnItemUpdatedEvent(
          "ev:bounded:reason",
          mk(5, {
            type: "reasoning",
            runId,
            ordinal: 5,
            text: "r".repeat(10_000),
            streaming: false,
          }),
          now,
        ),
      );
      const r1Sw = [...(yield* store.getProviderSwitchHistory(tid, [runId]))];
      assert.deepEqual(r1Sw.at(-1), { id: I("bounded:5"), skipped: true });
      const many = [runId, ...Array.from({ length: 33_000 }, (_, i) => R(`run:bh:p:${i}`))];
      assert.deepEqual(
        [
          yield* store.getProviderSwitchHistory(tid, []),
          yield* store.getProviderSwitchHistory(tid, many),
          yield* store.getTurnStartHistory(tid, []),
          ids(yield* store.getTurnStartHistory(tid, many)),
        ],
        [[], r1Sw, [], [I("bounded:1"), I("bounded:3")]],
      );
    }),
  );

  it.effect(
    "getAgentAwarenessSnapshot filters catch-up candidates by live work and completedAfter cutoff",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const proj = P("project:ac");
        const cutoff = DateTime.makeUnsafe("2026-09-29T14:00:00.000Z");
        const before = DateTime.makeUnsafe("2026-09-29T13:59:59.000Z");
        const after = DateTime.makeUnsafe("2026-09-29T14:00:01.000Z");
        const [idleOld, exact, recent, runP, liveC, idleC, delP] = [
          "idle-old",
          "exact",
          "recent",
          "run-p",
          "live-c",
          "idle-c",
          "del-p",
        ].map((n) => T(`thread:ac:${n}`)) as [
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
        ];
        const seed = (
          id: ThreadId,
          at: DateTime.Utc,
          status: "completed" | "running",
          completedAt: DateTime.Utc | null,
          parent: ThreadId | null = null,
          occ = completedAt ?? after,
        ) => {
          const w = mkWriter(id, at, `ac:${id}`);
          return w
            .thread({
              projectId: proj,
              lineage: {
                parentThreadId: parent,
                relationshipToParent: parent ? "subagent" : null,
                rootThreadId: parent ?? id,
              },
            })
            .pipe(
              Effect.andThen(
                w.run(
                  R(`r:ac:${id}`),
                  { userMessageId: M(`m:ac:${id}`), status, completedAt },
                  "run.created",
                  occ,
                ),
              ),
            );
        };
        yield* seed(idleOld, before, "completed", before);
        yield* seed(exact, cutoff, "completed", cutoff);
        yield* seed(recent, before, "completed", after, null, before);
        yield* seed(runP, after, "running", null);
        yield* seed(liveC, before, "running", null, runP);
        yield* seed(idleC, after, "completed", after, runP);
        const dw = mkWriter(delP, before, "ac:dp");
        const [dRun, dRoot, dTask] = [R("r:ac:dp"), N("n:ac:dp"), N("s:ac:dp")];
        yield* dw.thread({ projectId: proj });
        yield* dw.run(dRun, {
          userMessageId: M("m:ac:dp"),
          rootNodeId: dRoot,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: M("m:ac:del"), taskIds: [dTask] },
          },
        });
        yield* dw.sub(dTask, dRoot, {
          runId: dRun,
          title: "Claimed",
          completionWake: "always",
          completionDelivery: { state: "claimed", observedByRunId: null },
        });
        yield* dw.item(
          I("i:ac:del"),
          sFields(dRun, dTask, dTask, 1, { title: "Claimed", prompt: "Finish" }),
        );
        const rec = compileRec();
        const matched = (yield* rec.provide(
          store.getAgentAwarenessSnapshot(undefined, {
            completedAfter: DateTime.formatIso(cutoff),
          }),
        )).threads.filter((t) => t.projectId === proj);
        assert.deepEqual(ids(matched), [delP, recent, runP, liveC]);
        assert.isNotEmpty(matched.find((t) => t.id === delP)?.pendingBackgroundTasks ?? []);
        assert.equal(
          (yield* sql<{
            readonly updated_at: string;
          }>`SELECT updated_at FROM orchestration_v2_projection_threads WHERE thread_id = ${recent}`)[0]
            ?.updated_at,
          DateTime.formatIso(before),
        );
        const [q, p] = rec.compiled.find(([s]) => s.includes("$.delegatedCompletion.delivery"))!;
        assert.match(
          yield* assertPlan(
            q,
            ["USING INDEX orchestration_v2_projection_runs_delegated_delivery_idx"],
            p,
          ),
          /USING INDEX orchestration_v2_projection_runs_last_executed_idx \(thread_id=\? AND <expr>=\? AND completed_at>\?\)/,
        );
      }),
  );

  it.effect(
    "getThreadRecords filters message run, first item, and pending background provider threads by index",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const tid = T("thread:srf");
        const [r1, r2] = [R("r:srf:1"), R("r:srf:2")];
        const [m1, m2] = [M("m:srf:1"), M("m:srf:2")];
        const firstM2 = I("i:srf:m2:a");
        const w = mkWriter(tid, DateTime.makeUnsafe("2026-09-29T15:00:00.000Z"), "srf");
        yield* w.thread({ title: "Send result filter" });
        for (const [o, r, m] of [
          [1, r1, m1],
          [2, r2, m2],
        ] as const) {
          yield* w.run(r, { ordinal: o, userMessageId: m });
          yield* w.msg(m, { runId: r, role: "user", text: `Msg ${o}` });
        }
        for (const [id, m, o] of [
          [I("i:srf:m1"), m1, 1],
          [firstM2, m2, 2],
          [I("i:srf:m2:b"), m2, 3],
        ] as const)
          yield* w.item(id, uFields(m === m1 ? r1 : r2, o, m, "prompt"));
        const [owner, child] = [N("n:srf:owner"), T("t:srf:child")];
        const pt = (n: string) => PT(`pt:srf:${n}`);
        yield* w.node(owner, { runId: r2, kind: "subagent", status: "completed" });
        for (const [s, p] of [
          ["n:srf:si", pt("si")],
          ["n:srf:sp", pt("sp")],
        ] as const)
          yield* w.sub(N(s), owner, {
            runId: r2,
            origin: "provider_native",
            providerThreadId: p,
            childThreadId: child,
            completionDelivery: { state: "delivered", observedByRunId: r2 },
          });
        for (const [n, aTid, own, taskId] of [
          ["idle", tid, null, null],
          ["pend", tid, null, "bg-1"],
          ["oidle", child, owner, null],
          ["opend", child, owner, "bg-2"],
          ["si", child, null, null],
          ["sp", child, null, "bg-3"],
        ] as const)
          yield* w.pt(
            pt(n),
            {
              ownerNodeId: own,
              lastRunOrdinal: null,
              pendingBackgroundTasks:
                taskId === null ? [] : [{ kind: "command", taskId, runId: r2, awaited: true }],
            },
            aTid,
          );
        yield* sql`ANALYZE`;
        const rec = compileRec();
        const res = yield* rec.provide(
          store.getThreadRecords(tid, ["runs", "messages", "turnItems", "providerThreads"], {
            messageIds: [m2],
            runForMessageId: m2,
            firstUserMessageItemForMessageId: m2,
            providerThreadsWithPendingBackgroundTasksOnly: true,
          }),
        );
        assert.deepEqual(
          [ids(res.runs), ids(res.messages), ids(res.turnItems), ids(res.providerThreads)],
          [[r2], [m2], [firstM2], [pt("opend"), pt("pend"), pt("sp")]],
        );
        const readItems = (f: ProjectionStore.ProjectionRecordFilter) =>
          store.getThreadRecords(tid, ["turnItems"], f).pipe(Effect.map((r) => ids(r.turnItems)));
        for (const f of [
          { firstUserMessageItemForMessageId: m2, turnItemStatuses: ["running" as const] },
          { firstUserMessageItemForMessageId: m2, turnItemRunIds: [r1] },
          { firstUserMessageItemForMessageId: m2, turnItemTypes: ["assistant_message" as const] },
        ])
          assert.deepEqual(yield* readItems(f), []);
        assert.deepEqual(
          yield* readItems({
            firstUserMessageItemForMessageId: m2,
            turnItemStatuses: ["completed"],
            turnItemRunIds: [r2],
          }),
          [firstM2],
        );
        const [iq, ip] = rec.compiled.find(([s]) =>
          s.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
        )!;
        assert.match(
          (yield* planOf(iq, ip)).join("\n"),
          /USING INDEX orchestration_v2_projection_turn_items_message_ordinal_idx \(thread_id=\? AND <expr>=\?\)/,
        );
        const [pq, pp] = rec.compiled.find(([s]) =>
          s.includes("orchestration_v2_projection_provider_threads"),
        )!;
        const pPlan = (yield* planOf(pq, pp)).join("\n");
        assert.match(
          pPlan,
          /USING INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx \(thread_id=\?\)/,
        );
        assert.match(pPlan, /USING INDEX orchestration_v2_projection_provider_threads_owner_idx/);
        assert.match(pPlan, /SEARCH pt USING INTEGER PRIMARY KEY \(rowid=\?\)/);
        assert.notMatch(pPlan, /\bSCAN (?:orchestration_v2_projection_provider_threads|pt)\b/);
      }),
  );

  const claudeSetup = (
    tid: ThreadId,
    ptId: ProviderThreadId,
    lastRunOrdinal: number,
    taskId: string,
    taskRunId: RunId,
    ts0: DateTime.Utc,
  ) => {
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const claudeInst = ProviderInstanceId.make("claudeAgent");
    const claudeModel: ModelSelection = { instanceId: claudeInst, model: "claude-sonnet-4-6" };
    const w = mkWriter(tid, ts0, tid);
    const applyRun = (
      id: RunId,
      o: number,
      s: "completed" | "running" | "queued",
      u: MessageId,
      at: DateTime.Utc,
      extra: Partial<OrchestrationV2Run> = {},
    ) =>
      w.run(
        id,
        {
          ordinal: o,
          providerInstanceId: claudeInst,
          modelSelection: claudeModel,
          providerThreadId: ptId,
          userMessageId: u,
          status: s,
          ...extra,
        },
        "run.created",
        at,
      );
    const applyMsg = (
      id: MessageId,
      role: "user" | "assistant",
      runId: RunId | null,
      at: DateTime.Utc,
      extra: {
        readonly streaming?: boolean;
        readonly delegatedCompletion?: {
          readonly parentRunId: RunId;
          readonly generation: number;
          readonly taskIds: ReadonlyArray<NodeId>;
        };
      } = {},
    ) =>
      w.msg(
        id,
        { runId, role, text: `body:${id}`, streaming: extra.streaming === true, ...extra },
        at,
      );
    const seed = w
      .thread({
        providerInstanceId: claudeInst,
        modelSelection: claudeModel,
        activeProviderThreadId: ptId,
      })
      .pipe(
        Effect.andThen(
          w.pt(
            ptId,
            {
              driver: claudeDriver,
              providerInstanceId: claudeInst,
              status: "active",
              lastRunOrdinal,
              pendingBackgroundTasks: [{ kind: "command", taskId, runId: taskRunId }],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
            },
            tid,
            DateTime.add(ts0, { seconds: 1 }),
          ),
        ),
      );
    return { claudeDriver, claudeInst, w, applyRun, applyMsg, seed };
  };

  it.effect(
    "prunes off-window running messages and opens 520 queued runs without compound-SELECT limits",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const tid = T("thread:prune");
        const ptId = PT("pt:prune");
        const ts = (s: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, s));
        const [bgR, delR, cpR, actR, qR] = ["bg", "del", "cp", "act", "q"].map((n) =>
          R(`r:pr:${n}`),
        ) as [RunId, RunId, RunId, RunId, RunId];
        const m = (n: string) => M(`m:pr:${n}`);
        const c = claudeSetup(tid, ptId, 3, "bg_task_1", bgR, ts(0));
        yield* c.seed;
        for (const [r, o, s, u, t, x] of [
          [bgR, 1, "completed", "bg-u", 1],
          [delR, 2, "completed", "del-w", 2],
          [cpR, 3, "completed", "cp-u", 3],
          [
            actR,
            4,
            "running",
            "act-u",
            4,
            {
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId: m("deliv"), taskIds: [N("t:pr:1")] },
              },
            },
          ],
          [qR, 5, "queued", "q-w", 11],
        ] as const)
          yield* c.applyRun(r, o, s, m(u), ts(t), x);
        const scId = CS("sc:pr:1");
        yield* c.w.scope(scId, cpR, N("n:pr:cp"), {}, ts(2));
        yield* c.w.cp(CP("cp:pr:1"), scId, cpR, N("n:pr:cp"), 1, { appRunOrdinal: 2 }, ts(2));
        yield* c.w.handoff(
          CH("ho:pr:1"),
          actR,
          ptId,
          {
            coveredRunOrdinals: { from: 1, to: 2 },
            summaryMessageId: m("ho"),
            createdByProviderInstanceId: c.claudeInst,
          },
          ts(3),
        );
        const dc = (parentRunId: RunId, generation: number, t: string) => ({
          delegatedCompletion: { parentRunId, generation, taskIds: [N(t)] },
        });
        for (const [id, role, rId, sec, extra] of [
          ["bg-u", "user", bgR, 1, {}],
          ["bg-old", "assistant", bgR, 2, {}],
          ["bg-lat", "assistant", bgR, 3, {}],
          ["del-w", "user", delR, 3, dc(bgR, 1, "t:pr:d")],
          ["cp-u", "user", cpR, 4, {}],
          ["cp-lat", "assistant", cpR, 5, {}],
          ["ho", "assistant", null, 6, {}],
          ["act-u", "user", actR, 7, {}],
          ["deliv", "user", null, 8, {}],
          ["act-w", "user", actR, 9, dc(actR, 1, "t:pr:2")],
          ["steer", "user", actR, 10, {}],
          ["q-w", "user", qR, 11, dc(actR, 2, "t:pr:q")],
        ] as const)
          yield* c.applyMsg(m(id), role, rId, ts(sec), extra);
        const bgCmd = I("i:pr:bg-cmd");
        yield* c.w.item(
          bgCmd,
          cFields(bgR, 1, "tail", {
            providerThreadId: ptId,
            nativeItemRef: { driver: c.claudeDriver, nativeId: "bg_task_1", strength: "strong" },
            title: "tail",
          }),
          ts(2),
        );
        for (let i = 0; i < 100; i += 1) {
          const pad = String(i).padStart(3, "0");
          yield* c.applyMsg(m(`off-${pad}`), "assistant", actR, ts(20 + i));
          yield* c.w.item(
            I(`i:pr:off-${pad}`),
            aFields(actR, 10 + i, m(`off-${pad}`), `Step ${i}`, { providerThreadId: ptId }),
            ts(20 + i),
          );
        }
        yield* c.applyMsg(m("str"), "assistant", actR, ts(130), { streaming: true });
        yield* c.applyMsg(m("vis"), "assistant", actR, ts(131));
        yield* c.w.item(
          I("i:pr:vis"),
          aFields(actR, 200, m("vis"), "Visible", { providerThreadId: ptId }),
          ts(131),
        );
        for (let i = 0; i < 8; i += 1)
          yield* c.w.item(
            I(`i:pr:tail-${i}`),
            cFields(actR, 201 + i, `echo ${i}`, { providerThreadId: ptId }),
            ts(140 + i),
          );
        assert.isAbove(
          (yield* store.getThreadSnapshotWindow(tid, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          })).projection.messages.length,
          100,
        );
        const tr = traceSql();
        const pruned = yield* store
          .getThreadSnapshotWindow(tid, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            pruneOffWindowMessages: true,
          })
          .pipe(Effect.withTracer(tr.tracer));
        const pIds = new Set(ids(pruned.projection.messages));
        hasAll(pIds, ["off-000", "off-020", "bg-old", "del-w"].map(m), false);
        hasAll(
          pIds,
          [
            "bg-u",
            "bg-lat",
            "cp-u",
            "cp-lat",
            "ho",
            "act-u",
            "deliv",
            "act-w",
            "q-w",
            "steer",
            "str",
            "vis",
          ].map(m),
        );
        yield* assertPrunedPlan(tr.statements);
        const bnd = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          pruneOffWindowMessages: true,
        });
        const bIds = new Set(ids(bnd.projection.messages));
        assert.isTrue(
          !bIds.has(m("del-w")) &&
            bIds.has(m("deliv")) &&
            bIds.has(m("act-w")) &&
            bIds.has(m("q-w")),
        );
        const tight = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
          pruneOffWindowMessages: true,
        });
        assert.isTrue(
          !tight.projection.turnItems.some((i) => "messageId" in i && i.messageId === m("vis")) &&
            tight.projection.messages.some((x) => x.id === m("vis")) &&
            tight.projection.messages.some((x) => x.id === m("str")),
        );
        assert.deepEqual(
          (yield* store.getThreadHistoryPage(tid, bnd.historyCursor!, bgCmd)).items.find(
            (r) => r.sourceItemId === bgCmd,
          )?.item.nativeItemRef,
          { driver: c.claudeDriver, nativeId: "bg_task_1", strength: "strong" },
        );

        const [t520, pt520, bg520, act520] = [
          T("thread:prune-520"),
          PT("pt:prune-520"),
          R("r:p520:bg"),
          R("r:p520:act"),
        ];
        const m5 = (n: string) => M(`m:p520:${n}`);
        const c5 = claudeSetup(t520, pt520, 522, "bg_task_tie", bg520, ts(0));
        const qIds: Array<MessageId> = [];
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* c5.seed;
            yield* c5.applyRun(bg520, 1, "completed", m5("bg-u"), ts(1), { completedAt: ts(2) });
            yield* c5.applyMsg(m5("bg-u"), "user", bg520, ts(1));
            yield* c5.applyMsg(m5("bg-a"), "assistant", bg520, ts(2));
            yield* c5.applyMsg(m5("bg-z"), "assistant", bg520, ts(2));
            yield* c5.applyRun(act520, 2, "running", m5("act-u"), ts(3));
            yield* c5.applyMsg(m5("act-u"), "user", act520, ts(3));
            for (let i = 0; i < 15; i += 1) {
              const p = String(i).padStart(2, "0");
              yield* c5.applyMsg(m5(`off-${p}`), "assistant", act520, ts(10 + i));
              yield* c5.w.item(
                I(`i:p520:off-${p}`),
                aFields(act520, 10 + i, m5(`off-${p}`), `Step ${i}`, { providerThreadId: pt520 }),
                ts(10 + i),
              );
            }
            for (let i = 0; i < 12; i += 1)
              yield* c5.w.item(
                I(`i:p520:tail-${i}`),
                cFields(act520, 40 + i, `echo ${i}`, { providerThreadId: pt520 }),
                ts(40 + i),
              );
            yield* c5.applyMsg(m5("str"), "assistant", act520, ts(60), { streaming: true });
            for (let i = 0; i < 520; i += 1) {
              const s = String(i).padStart(3, "0");
              const u = m5(`q-${s}`);
              qIds.push(u);
              yield* c5.applyRun(R(`r:p520:q-${s}`), 3 + i, "queued", u, ts(100 + i));
              yield* c5.applyMsg(u, "user", R(`r:p520:q-${s}`), ts(100 + i));
            }
          }),
        );
        const tr5 = traceSql();
        const pr5 = yield* store
          .getThreadSnapshotWindow(t520, { rowLimit: 10, pruneOffWindowMessages: true })
          .pipe(Effect.withTracer(tr5.tracer));
        const p5 = new Set(ids(pr5.projection.messages));
        hasAll(p5, ["bg-a", "off-00", "off-13"].map(m5), false);
        hasAll(p5, [...["bg-u", "bg-z", "act-u", "off-14", "str"].map(m5), ...qIds]);
        const b5 = new Set(
          ids(
            buildBoundedThreadProjection({
              projection: pr5.projection,
              snapshotSequence: pr5.snapshotSequence,
              pruneOffWindowMessages: true,
            }).projection.messages,
          ),
        );
        hasAll(b5, ["bg-a", "off-00"].map(m5), false);
        hasAll(b5, ["bg-z", "off-14", "str"].map(m5).concat(qIds[0]!, qIds.at(-1)!));
        yield* assertPrunedPlan(tr5.statements);
      }),
  );

  it.effect(
    "defers full folded turns under deferWork=turn and restores items, messages, and subagents on view=work",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const tid = T("thread:defer-v2");
        const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
        const scId = CS("cs:dv2");
        const w = mkWriter(tid, now, "dv2");
        yield* w.thread({ title: "Defer work v2" });
        let ord = 0;
        const writeRun = Effect.fnUntraced(function* (idx: number, live = false) {
          const [rId, root, pId, cpId] = [
            R(`r:dv2:${idx}`),
            N(`n:dv2:${idx}`),
            M(`m:dv2:${idx}:u`),
            CP(`cp:dv2:${idx}`),
          ];
          const [s1, s2, wf] = [N(`s:dv2:${idx}:1`), N(`s:dv2:${idx}:2`), N(`s:dv2:${idx}:wf`)];
          const files = [
            { path: "src/app.ts", kind: "modified" as const, additions: 5, deletions: 2 },
          ];
          yield* w.run(rId, {
            ordinal: idx,
            userMessageId: pId,
            rootNodeId: root,
            checkpointId: cpId,
          });
          yield* w.userPrompt(rId, root, pId, ++ord, `Run ${idx}`);
          yield* w.workBatch(rId, root, ord + 1, 80);
          ord += 80;
          const mid1 = yield* w.reply(rId, root, ++ord, "Inspecting files...");
          const subItem1 = yield* w.subWithItem(rId, root, s1, ++ord, "completed");
          if (idx === 1) yield* w.scope(scId, rId, root, { cwd: "/ws/dv2" });
          yield* w.cp(cpId, scId, rId, root, idx, { files });
          const cpItem = I(`i:dv2:${idx}:cp:${++ord}`);
          yield* w.item(cpItem, {
            type: "checkpoint",
            runId: rId,
            nodeId: root,
            ordinal: ord,
            title: "Checkpoint",
            checkpointId: cpId,
            scopeId: scId,
            files,
          });
          const mid2 = yield* w.reply(rId, root, ++ord, "Updating tests...");
          const subItem2 = yield* w.subWithItem(
            rId,
            root,
            s2,
            ++ord,
            live ? "idle" : "completed",
            live ? {} : { remote: true },
          );
          const wfItem = yield* w.subWithItem(rId, root, wf, ++ord, "completed", {
            workflow: true,
          });
          yield* w.workBatch(rId, root, ord + 1, 80);
          ord += 80;
          const pre = yield* w.reply(
            rId,
            root,
            ++ord,
            "Completed the first pass across server and client-runtime projections, and verified that all existing wire invariants remain intact before handling follow-ups.",
          );
          yield* w.userPrompt(rId, root, M(`m:dv2:${idx}:steer`), ++ord, "Follow-up", {
            intent: "steer",
          });
          const fin = yield* w.reply(
            rId,
            root,
            ++ord,
            "Finished the follow-up pass as well and verified that every snapshot, history page, and expansion restores full fidelity.",
          );
          return {
            rId,
            mid1,
            mid2,
            pre,
            fin,
            s1,
            s2,
            wf,
            subItem1,
            subItem2,
            wfItem,
            cpId,
            cpItem,
          };
        });
        const r1 = yield* writeRun(1);
        const snapOpts = (deferWork: "work" | "turn") => ({
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork,
        });
        const leg = yield* store.getThreadSnapshotWindow(tid, snapOpts("work"));
        hasAll(new Set(sids(leg.projection.visibleTurnItems)), [
          r1.mid1.itemId,
          r1.mid2.itemId,
          r1.subItem1,
          r1.cpItem,
        ]);
        const legAnc = leg.projection.visibleTurnItems.find(
          (r) => r.item.deferredWork !== undefined,
        )!;
        assert.isTrue(
          legAnc.item.deferredWork!.deferredTurn === undefined &&
            decodeThreadHistoryCursor(legAnc.item.deferredWork!.cursor).dt === undefined,
        );
        const v2 = yield* store.getThreadSnapshotWindow(tid, snapOpts("turn"));
        hasAll(
          new Set(sids(v2.projection.visibleTurnItems)),
          [r1.mid1.itemId, r1.mid2.itemId, r1.cpItem],
          false,
        );
        hasAll(new Set(sids(v2.projection.visibleTurnItems)), [
          r1.subItem1,
          r1.subItem2,
          r1.wfItem,
          r1.pre.itemId,
          r1.fin.itemId,
        ]);
        hasAll(new Set(ids(v2.projection.messages)), [r1.mid1.messageId, r1.mid2.messageId], false);
        hasAll(new Set(ids(v2.projection.messages)), [r1.pre.messageId, r1.fin.messageId]);
        assert.deepEqual(new Set(ids(v2.projection.subagents)), new Set([r1.s1, r1.s2, r1.wf]));
        assert.include(ids(v2.projection.checkpoints), r1.cpId);
        const v2Anc = v2.projection.visibleTurnItems.find(
          (r) => r.item.deferredWork !== undefined,
        )!;
        assert.isTrue(
          v2Anc.item.deferredWork!.deferredTurn === true &&
            decodeThreadHistoryCursor(v2Anc.item.deferredWork!.cursor).dt === true,
        );

        const [fRun, fNode, fMsg] = [R("r:dv2:f"), N("n:dv2:f"), M("m:dv2:f")];
        yield* w.run(fRun, { ordinal: 2, userMessageId: fMsg, rootNodeId: fNode });
        yield* w.userPrompt(fRun, fNode, fMsg, ++ord, "Follow-up");
        yield* w.item(
          I(`i:dv2:f:res:${++ord}`),
          sFields(fRun, fNode, r1.s1, ord, { title: "Resumed", prompt: "Cont", result: "Upd" }),
        );
        yield* w.reply(fRun, fNode, ++ord, "Follow-up done.");
        const aft = yield* store.getThreadSnapshotWindow(tid, snapOpts("turn"));
        const aftIds = new Set(sids(aft.projection.visibleTurnItems));
        assert.isTrue(
          !aftIds.has(r1.subItem1) && !aftIds.has(r1.subItem2) && aftIds.has(r1.wfItem),
        );
        assert.isDefined(aft.projection.subagents.find((s) => s.id === r1.s2)?.remoteChild);
        hasAll(new Set(ids(aft.projection.subagents)), [r1.s1, r1.s2, r1.wf]);
        const anc = aft.projection.visibleTurnItems.find(
          (r) => r.item.runId === r1.rId && r.item.deferredWork !== undefined,
        )!;
        assert.isTrue(decodeThreadHistoryCursor(anc.item.deferredWork!.cursor).ds);
        const rest = yield* collectWork(tid, anc.sourceItemId, anc.item.deferredWork!.cursor, {
          dt: true,
        });
        assert.isTrue(
          rest.pages.length > 1 && rest.itemIds.size === anc.item.deferredWork!.itemCount,
        );
        for (const p of rest.pages)
          if (p.nextCursor !== null) assert.isTrue(decodeThreadHistoryCursor(p.nextCursor).ds);
        hasAll(rest.itemIds, [r1.mid1.itemId, r1.mid2.itemId, r1.subItem1, r1.subItem2, r1.cpItem]);
        hasAll(rest.itemIds, [r1.wfItem, r1.pre.itemId, r1.fin.itemId], false);
        hasAll(rest.messageIds, [r1.mid1.messageId, r1.mid2.messageId]);
        hasAll(rest.messageIds, [r1.pre.messageId, r1.fin.messageId], false);
        hasAll(rest.subagentIds, [r1.s1, r1.s2]);
        assert.isFalse(rest.subagentIds.has(r1.wf));
        yield* w.run(
          fRun,
          { ordinal: 2, userMessageId: fMsg, rootNodeId: fNode, status: "rolled_back" },
          "run.updated",
        );
        const undo = yield* collectWork(tid, anc.sourceItemId, anc.item.deferredWork!.cursor, {
          dt: true,
        });
        assert.isTrue(
          undo.itemIds.size === anc.item.deferredWork!.itemCount &&
            undo.itemIds.has(r1.subItem1) &&
            undo.itemIds.has(r1.subItem2),
        );

        const r3 = yield* writeRun(3, true);
        const [r4, n4, m4] = [R("r:dv2:4"), N("n:dv2:4"), M("m:dv2:4")];
        yield* w.run(r4, { ordinal: 4, userMessageId: m4, rootNodeId: n4 });
        yield* w.userPrompt(r4, n4, m4, ++ord, "Latest");
        yield* w.reply(r4, n4, ++ord, "Ack.");
        const wLive = yield* store.getThreadSnapshotWindow(tid, snapOpts("turn"));
        const liveIds = new Set(sids(wLive.projection.visibleTurnItems));
        assert.isTrue(
          liveIds.has(r3.subItem1) && liveIds.has(r3.subItem2) && !liveIds.has(r3.mid1.itemId),
        );
        for (const s of [r3.s1, r3.s2]) assert.include(ids(wLive.projection.subagents), s);
        const r3First = wLive.projection.visibleTurnItems.find((r) => r.item.runId === r3.rId)!;
        const oldPg = yield* store.getThreadHistoryPage(
          tid,
          cur(tid, r3First.sourceItemId, r3First.position, {
            snapshotSequence: wLive.snapshotSequence,
            ordinal: r3First.item.ordinal,
          }),
          undefined,
          false,
          "deferred-turns",
        );
        const oldIds = new Set(sids(oldPg.items));
        for (const h of [r1.mid1.itemId, r1.subItem1, r1.cpItem]) assert.isFalse(oldIds.has(h));
        for (const s of [r1.wfItem, r1.pre.itemId, r1.fin.itemId]) assert.isTrue(oldIds.has(s));
        const oldAnc = oldPg.items.find((r) => r.item.deferredWork !== undefined)!;
        assert.isTrue(
          oldAnc.item.deferredWork!.deferredTurn === true &&
            decodeThreadHistoryCursor(oldAnc.item.deferredWork!.cursor).dt === true,
        );
      }),
  );

  it.effect("expands a fork's inherited turn fold after the source undoes that run", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-09-29T13:00:00.000Z");
      const [src, fork, runId, root, pId] = [
        T("thread:fudt:src"),
        T("thread:fudt:fork"),
        R("run:fudt:1"),
        N("n:fudt:1"),
        M("m:fudt:p"),
      ];
      const sw = mkWriter(src, now, "fudt");
      yield* sw.thread({ projectId: P("project:fudt") });
      yield* sw.run(runId, { userMessageId: pId, rootNodeId: root });
      yield* sw.userPrompt(runId, root, pId, 1, "Inspect");
      yield* sw.workBatch(runId, root, 2, 80);
      const mid = yield* sw.reply(runId, root, 82, "Inspecting files...");
      yield* sw.workBatch(runId, root, 83, 80);
      const fin = yield* sw.reply(
        runId,
        root,
        163,
        "Finished the inspection and every check passed.",
      );
      yield* sw.thread(
        {
          projectId: P("project:fudt"),
          lineage: { parentThreadId: src, relationshipToParent: "fork", rootThreadId: src },
          forkedFrom: { type: "run", threadId: src, runId },
        },
        fork,
      );
      const anc = (yield* store.getThreadSnapshotWindow(fork, {
        rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: "turn",
      })).projection.visibleTurnItems.find((r) => r.item.deferredWork?.deferredTurn === true)!;
      assert.isTrue(
        anc.visibility === "inherited" &&
          decodeThreadHistoryCursor(anc.item.deferredWork!.cursor).dt === true,
      );
      yield* sw.run(
        runId,
        { userMessageId: pId, rootNodeId: root, status: "rolled_back", completedAt: later },
        "run.updated",
        later,
      );
      assert.isTrue(
        (yield* store.getThreadSnapshotWindow(fork, {
          rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "work",
        })).projection.visibleTurnItems.some((r) => r.sourceItemId === fin.itemId),
      );
      const rest = yield* collectWork(fork, anc.sourceItemId, anc.item.deferredWork!.cursor, {
        dt: true,
      });
      assert.isTrue(
        rest.itemIds.size === anc.item.deferredWork!.itemCount &&
          rest.itemIds.has(mid.itemId) &&
          !rest.itemIds.has(fin.itemId),
      );
      const tags = (e: unknown): ReadonlyArray<unknown> =>
        e instanceof Error ? [Reflect.get(e, "_tag"), ...tags(e.cause)] : [];
      assert.include(
        tags(
          yield* Effect.flip(
            store.getThreadHistoryPage(
              fork,
              anc.item.deferredWork!.cursor,
              mid.itemId,
              false,
              "work",
            ),
          ),
        ),
        "InvalidThreadHistoryCursorError",
      );
    }),
  );

  it.effect(
    "preserves turn deferral invariants across >500-reply turns, anchored snapshots, detached reads, and backing budgets",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
        const snapOpts = {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn" as const,
        };
        const setup = (slug: string, prompt: string) => {
          const [tid, rId, nId, pId] = [
            T(`thread:di:${slug}`),
            R(`r:di:${slug}`),
            N(`n:di:${slug}`),
            M(`m:di:${slug}:u`),
          ];
          const w = mkWriter(tid, now, `di:${slug}`);
          return w
            .thread({ projectId: P("project:di"), title: slug })
            .pipe(
              Effect.andThen(w.run(rId, { userMessageId: pId, rootNodeId: nId })),
              Effect.andThen(w.userPrompt(rId, nId, pId, 1, prompt)),
              Effect.as({ tid, w, rId, nId, pId }),
            );
        };

        const long = yield* setup("long", "Do 520");
        let ord = 2;
        const ancOrd = ord;
        yield* long.w.workBatch(long.rId, long.nId, ord, 10);
        ord += 10;
        const att = yield* long.w.reply(long.rId, long.nId, ord++, "Attached.", {
          att: [
            { type: "image", id: "att-1", name: "c.png", mimeType: "image/png", sizeBytes: 128 },
          ],
        });
        const asyn = yield* long.w.reply(long.rId, long.nId, ord++, "Async.", {
          delivery: "async",
        });
        let firstFold: TurnItemId | null = null;
        for (let i = 0; i < 520; i += 1) {
          const r = yield* long.w.reply(long.rId, long.nId, ord++, `Step ${i}`);
          if (firstFold === null) firstFold = r.itemId;
        }
        const finLong = yield* long.w.reply(long.rId, long.nId, ord++, "Done 520.");
        const longSnap = yield* store.getThreadSnapshotWindow(long.tid, snapOpts);
        const longVis = new Set(sids(longSnap.projection.visibleTurnItems));
        hasAll(longVis, [
          `item:${long.tid}:u:1`,
          `item:${long.tid}:cmd:${ancOrd}`,
          att.itemId,
          asyn.itemId,
          finLong.itemId,
        ]);
        assert.isTrue(
          !longVis.has(firstFold!) &&
            longSnap.projection.visibleTurnItems.find((r) => r.item.deferredWork !== undefined)
              ?.item.deferredWork?.deferredTurn === true,
        );

        const anch = yield* setup("anch", "Review PR");
        ord = 2;
        yield* anch.w.workBatch(anch.rId, anch.nId, ord, 160);
        ord += 160;
        const sub = yield* anch.w.reply(
          anch.rId,
          anch.nId,
          ord++,
          "Closed #25391, #24213, and #16016 as fixed, verified all contract schemas and client caches, updated the retry loop, and pushed the rebased branch cleanly after running every targeted test suite.",
        );
        const watchOrd = ord;
        yield* anch.w.work(anch.rId, anch.nId, ord++, "mcp__che-code__watch_pull_request");
        const thin = yield* anch.w.reply(anch.rId, anch.nId, ord++, "Watching PR.");
        const aIds = new Set(
          sids(
            (yield* store.getThreadSnapshotWindow(anch.tid, {
              ...snapOpts,
              anchorItemId: I(`item:${anch.tid}:tool:${watchOrd}`),
            })).projection.visibleTurnItems,
          ),
        );
        assert.isTrue(aIds.has(sub.itemId) && !aIds.has(thin.itemId));

        const det = yield* setup("det", "Stream");
        ord = 2;
        let [targetId, lastId]: [TurnItemId | null, TurnItemId | null] = [null, null];
        for (let i = 0; i < 2_000; i += 1) {
          const r = yield* det.w.reply(det.rId, det.nId, ord++, `Note ${i}`);
          if (i === 700) targetId = r.itemId;
          lastId = r.itemId;
        }
        const detTr = traceSql();
        const detPg = yield* store
          .getThreadHistoryPage(
            det.tid,
            cur(det.tid, lastId!, 2_000, { ordinal: ord - 1 }),
            targetId!,
            false,
            "detached-turns",
          )
          .pipe(Effect.withTracer(detTr.tracer));
        assert.isTrue(
          detPg.detached &&
            detPg.items.some((r) => r.sourceItemId === targetId) &&
            !detPg.items.some((r) => r.sourceItemId === `item:${det.tid}:u:1`),
        );
        assert.isEmpty(
          detTr.statements.filter((s) => /AND item\.ordinal >= \? AND item\.ordinal < \?/.test(s)),
        );

        const bud = yield* setup("bud", "Big");
        ord = 2;
        yield* bud.w.workBatch(bud.rId, bud.nId, ord, 155);
        ord += 155;
        const bigs: Array<MessageId> = [];
        for (let i = 0; i < 4; i += 1)
          bigs.push(
            (yield* bud.w.reply(bud.rId, bud.nId, ord++, `${i}:${"x".repeat(400_000)}`)).messageId,
          );
        yield* bud.w.work(bud.rId, bud.nId, ord++);
        yield* bud.w.reply(bud.rId, bud.nId, ord++, "Finished.");
        const budAnc = (yield* store.getThreadSnapshotWindow(
          bud.tid,
          snapOpts,
        )).projection.visibleTurnItems.find((r) => r.item.deferredWork !== undefined)!;
        const budRes = yield* collectWork(
          bud.tid,
          budAnc.sourceItemId,
          budAnc.item.deferredWork!.cursor,
          { dt: true, maxBytes: OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes },
        );
        const p1Big = (budRes.pages[0]!.messages ?? []).filter((m) => bigs.includes(m.id)).length;
        assert.isTrue(budRes.pages[0]!.nextCursor !== null && p1Big > 0 && p1Big < bigs.length);
        hasAll(budRes.messageIds, bigs);

        const sb = yield* setup("sub", "Subs");
        const [rS2, nS2, pS2] = [R("r:di:s2"), N("n:di:s2"), M("m:di:s2")];
        ord = 2;
        yield* sb.w.workBatch(sb.rId, sb.nId, ord, 155);
        ord += 155;
        const subIds: Array<NodeId> = [];
        const subItems: Array<TurnItemId> = [];
        for (let i = 0; i < 4; i += 1) {
          const sId = N(`s:di:b:${i}`);
          subIds.push(sId);
          for (let r = 0; r < (i === 3 ? 2 : 1); r += 1)
            subItems.push(
              yield* sb.w.subWithItem(sb.rId, sb.nId, sId, ord++, "completed", {
                prompt: `${i}:${"s".repeat(650_000)}`,
              }),
            );
        }
        yield* sb.w.work(sb.rId, sb.nId, ord++);
        yield* sb.w.reply(sb.rId, sb.nId, ord++, "Subs done.");
        yield* sb.w.run(rS2, { ordinal: 2, userMessageId: pS2, rootNodeId: nS2 });
        yield* sb.w.userPrompt(rS2, nS2, pS2, ord++, "Next");
        yield* sb.w.reply(rS2, nS2, ord++, "Ok.");
        const sAnc = (yield* store.getThreadSnapshotWindow(
          sb.tid,
          snapOpts,
        )).projection.visibleTurnItems.find(
          (r) => r.item.runId === sb.rId && r.item.deferredWork !== undefined,
        )!;
        const sRes = yield* collectWork(sb.tid, sAnc.sourceItemId, sAnc.item.deferredWork!.cursor, {
          dt: true,
          maxBytes: OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        });
        assert.isTrue(
          sAnc.item.deferredWork!.deferredTurn === true &&
            sRes.pages[0]!.nextCursor !== null &&
            (sRes.pages[0]!.subagents ?? []).length === 3 &&
            sRes.itemIds.size === sAnc.item.deferredWork!.itemCount,
        );
        hasAll(sRes.itemIds, subItems);
        hasAll(sRes.subagentIds, subIds);

        const ix = yield* setup("idx", "Old");
        ord = 2;
        const addRun = (rId: RunId, nId: NodeId, pId: MessageId, runOrd: number, prompt: string) =>
          ix.w
            .run(rId, { ordinal: runOrd, userMessageId: pId, rootNodeId: nId })
            .pipe(Effect.andThen(ix.w.userPrompt(rId, nId, pId, ord++, prompt)));
        const [rSel, nSel, pSel, rRep, nRep, rTail, nTail] = [
          R("r:di:is"),
          N("n:di:is"),
          M("m:di:is:u"),
          R("r:di:ir"),
          N("n:di:ir"),
          R("r:di:it"),
          N("n:di:it"),
        ];
        yield* ix.w.workBatch(ix.rId, ix.nId, ord, 10);
        ord += 10;
        yield* ix.w.reply(ix.rId, ix.nId, ord++, `Old huge: ${"z".repeat(120_000)}`);
        yield* ix.w.reply(ix.rId, ix.nId, ord++, "Old done.");
        yield* addRun(rSel, nSel, pSel, 2, "Sel");
        const selAncOrd = ord;
        yield* ix.w.workBatch(rSel, nSel, ord, 10);
        ord += 10;
        const selMid = yield* ix.w.reply(rSel, nSel, ord++, "Checking diff...");
        const selSub = yield* ix.w.reply(
          rSel,
          nSel,
          ord++,
          `Completed the full review across every contract, store query, and client merge path, verified all wire bounds, and confirmed no duplicate rows remain across pages. ${"Detailed verification notes. ".repeat(15)}`,
        );
        yield* ix.w.work(rSel, nSel, ord++, "mcp__che-code__watch_pull_request");
        const selSign = yield* ix.w.reply(rSel, nSel, ord++, "Watching PR.");
        yield* addRun(rRep, nRep, M("m:di:ir:u"), 3, "Q");
        const repAns = yield* ix.w.reply(rRep, nRep, ord++, "A.");
        const tailOrd = ord;
        yield* addRun(rTail, nTail, M("m:di:it:u"), 4, "Tail");
        yield* ix.w.reply(rTail, nTail, ord++, "Tail.");
        const tailCur = cur(ix.tid, I(`item:${ix.tid}:u:${tailOrd}`), tailOrd - 1, {
          ordinal: tailOrd,
        });
        const nfTr = traceSql();
        const nfPg = yield* store
          .getThreadHistoryPage(ix.tid, tailCur, repAns.messageId, false, "deferred-turns")
          .pipe(Effect.withTracer(nfTr.tracer));
        assert.isTrue(nfPg.items.some((r) => r.sourceItemId === repAns.itemId));
        assert.isEmpty(nfTr.statements.filter((s) => /json_extract\([^)]*'\$\.text'/.test(s)));
        const fTr = traceSql();
        const fRec = compileRec();
        const fPg = yield* fRec.provide(
          store
            .getThreadHistoryPage(ix.tid, tailCur, pSel, false, "deferred-turns")
            .pipe(Effect.withTracer(fTr.tracer)),
        );
        const fIds = new Set(sids(fPg.items));
        assert.isTrue(
          fIds.has(selSub.itemId) &&
            fIds.has(selSign.itemId) &&
            !fIds.has(selMid.itemId) &&
            !fPg.items.some((r) => r.item.runId === ix.rId),
        );
        const selAnc = fPg.items.find((r) => r.sourceItemId === `item:${ix.tid}:cmd:${selAncOrd}`)!;
        assert.isTrue(selAnc.item.deferredWork?.deferredTurn === true);
        assert.isEmpty(
          fTr.statements.filter(
            (s) =>
              s.includes("FROM orchestration_v2_projection_turn_items AS item") &&
              !s.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
          ),
        );
        const metaQs = fRec.compiled.filter(([q]) =>
          q.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
        );
        assert.lengthOf(metaQs, 1);
        const [mSql, mParams] = metaQs[0]!;
        const wParam =
          mParams[mSql.slice(0, mSql.indexOf("FROM json_each(?) AS wanted")).split("?").length - 1];
        if (typeof wParam !== "string") assert.fail(`Expected JSON string, got ${typeof wParam}`);
        assert.deepEqual(JSON.parse(wParam), [{ threadId: String(ix.tid), id: String(rSel) }]);
        const expIds = new Set(
          sids(
            (yield* store.getThreadHistoryPage(
              ix.tid,
              selAnc.item.deferredWork!.cursor,
              selAnc.sourceItemId,
              false,
              "work",
            )).items,
          ),
        );
        assert.isTrue(
          expIds.has(selMid.itemId) && !expIds.has(selSub.itemId) && !expIds.has(selSign.itemId),
        );
      }),
  );

  it.effect(
    "pages multi-run history in bounded index steps without scanning older items or work payloads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const tid = T("thread:bmrh");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        yield* mkWriter(tid, now, "bmrh").thread({ title: "Bounded multi-run history" });
        const [runCount, perRun] = [200, 6];
        const itemIds: Array<string> = [];
        const items: Array<OrchestrationV2TurnItem> = [];
        const runs: Array<OrchestrationV2Run> = [];
        for (let ro = 1; ro <= runCount; ro += 1) {
          const [rId, root] = [R(`r:bmrh:${ro}`), N(`n:bmrh:${ro}:root`)];
          runs.push(
            makeRun(tid, rId, now, {
              ordinal: ro,
              userMessageId: M(`m:bmrh:u:${ro}`),
              rootNodeId: root,
              status: "completed",
              startedAt: now,
              completedAt: now,
            }),
          );
          yield* sql`INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json) VALUES (${root}, ${tid}, ${rId}, NULL, ${root}, 'run', 'completed', '{}')`;
          yield* sqlAttempt(tid, {
            id: `a:bmrh:${ro}:1`,
            runId: rId,
            attemptOrdinal: 1,
            rootNodeId: root,
            providerThreadId: "pt:bmrh",
            status: "completed",
            reason: "initial",
            startedAt: nowIso,
            completedAt: nowIso,
          });
          for (let off = 1; off <= perRun; off += 1) {
            const ord = ro * 1_000_000 + off;
            const id = I(`ti:bmrh:${ro}:${off}`);
            itemIds.push(id);
            const nId = off === 1 ? root : N(`n:bmrh:${ro}:c:${off}`);
            if (off > 1)
              yield* sql`INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json) VALUES (${nId}, ${tid}, ${rId}, ${root}, ${root}, 'tool_call', 'completed', '{}')`;
            items.push(
              makeTurnItem(
                tid,
                id,
                now,
                off === 1
                  ? uFields(rId, ord, M(`m:bmrh:u:${ro}`), `Prompt ${ro}`, { nodeId: nId })
                  : off === perRun
                    ? aFields(rId, ord, M(`m:bmrh:a:${ro}`), `Reply ${ro}`, { nodeId: nId })
                    : {
                        type: "dynamic_tool",
                        runId: rId,
                        nodeId: nId,
                        ordinal: ord,
                        toolName: "read_file",
                        input: { path: "a.ts" },
                        output: "x".repeat(512),
                      },
              ),
            );
          }
        }
        yield* sqlRuns(runs, nowIso);
        yield* sqlItems(items, nowIso);
        const checkPlans = Effect.fnUntraced(function* (cRun: number, cOff: number, pos: number) {
          const tr = traceSql();
          const pg = yield* store
            .getThreadHistoryPage(
              tid,
              cur(tid, I(`ti:bmrh:${cRun}:${cOff}`), pos, { ordinal: cRun * 1_000_000 + cOff }),
              undefined,
              false,
              "deferred-turns",
            )
            .pipe(Effect.withTracer(tr.tracer));
          assert.isTrue(pg.items.length > 0 && pg.hasMoreHistory);
          const bucketQ = tr.statements.find((s) =>
            s.includes("FROM orchestration_v2_projection_turn_item_ordinal_buckets"),
          );
          yield* assertPlan(bucketQ, [
            "orchestration_v2_projection_turn_item_ordinal_buckets USING PRIMARY KEY",
            "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx (thread_id=? AND ordinal>? AND (ordinal,turn_item_id)<(?,?))",
          ]);
          yield* assertPlan(
            tr.statements.find(
              (s) =>
                s.includes("SELECT item.rowid AS rowid, item.turn_item_id") &&
                s.includes("AND item.inline_work_output >= 0"),
            ),
            ["USING COVERING INDEX orchestration_v2_projection_turn_items_window_ordinal_idx"],
          );
          yield* assertPlan(
            tr.statements.find((s) =>
              s.includes("orchestration_v2_projection_run_attempts_root_latest_idx"),
            ),
            ["USING COVERING INDEX orchestration_v2_projection_run_attempts_root_latest_idx"],
          );
          yield* assertPlan(
            tr.statements.find(
              (s) =>
                s.includes("orchestration_v2_projection_nodes_root_idx") &&
                !s.includes("orchestration_v2_projection_turn_items"),
            ),
            ["USING COVERING INDEX orchestration_v2_projection_nodes_root_idx (node_id=?)"],
          );
          return bucketQ!;
        });
        const bucketQ = yield* checkPlans(198, 3, 197 * perRun + 2);
        yield* checkPlans(110, 3, 109 * perRun + 2);
        const tl = yield* store.getTimelinePage(tid, {
          view: "activity",
          itemId: I(itemIds[500]!),
          limit: 1,
        });
        assert.deepEqual([tl.totalItems, tl.items[0]?.position], [runCount * perRun, 500]);
        yield* withCopy("bounded-multi-run-history-steps", (copy) =>
          Effect.sync(() => {
            const probe = 198 * 1_000_000 + 3;
            const fine = Math.floor(probe / 1024);
            const coarse = Math.floor(fine / 65_536);
            assertStepRatio(
              copy,
              [[bucketQ, [tid, coarse, tid, coarse * 65_536, fine, tid, fine * 1024, probe, ""]]],
              `DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal < ${100 * 1_000_000}`,
              1.25,
            );
          }),
        );
      }),
  );
});

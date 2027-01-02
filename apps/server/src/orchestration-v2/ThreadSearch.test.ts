import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { cjkSearchPairs, rebuildMessageSearch } from "./messageSearchIndex.ts";

const layerStores = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
);
const layerTest = layerStores.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thr = (
  threadId: ThreadId,
  projectId: ProjectId,
  opts: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly workflowStep?: boolean;
    readonly delegated?: boolean;
    readonly departed?: boolean;
    readonly title?: string;
    readonly settledAt?: DateTime.Utc;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: opts.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    ...(opts.delegated
      ? {
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-origin"),
            threadId,
            title: opts.title ?? threadId,
          },
        }
      : {}),
    ...(opts.departed
      ? {
          handoff: {
            handoffId: "handoff-1",
            state: "departed" as const,
            environmentId: EnvironmentId.make("env-target"),
            label: "Target",
            threadId: ThreadId.make(`moved:${threadId}`),
          },
        }
      : {}),
    lineage: opts.subagentOf
      ? {
          parentThreadId: opts.subagentOf,
          relationshipToParent: "subagent",
          rootThreadId: opts.subagentOf,
        }
      : opts.sideChatOf
        ? {
            parentThreadId: opts.sideChatOf,
            relationshipToParent: "fork",
            rootThreadId: opts.sideChatOf,
            sideChat: true,
          }
        : {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
            ...(opts.workflowStep ? { workflowStep: true } : {}),
          },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: opts.archivedAt ?? null,
    settledOverride: opts.settledAt === undefined ? null : "settled",
    settledAt: opts.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: opts.deletedAt ?? null,
  },
});

const msg = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  opts: {
    readonly minute?: number;
    readonly streaming?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly scheduledTaskId?: string;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(opts.minute ?? 1),
  payload: {
    createdBy: opts.createdBy ?? (role === "user" ? "user" : "agent"),
    creationSource: role === "user" ? "web" : "provider",
    ...(opts.scheduledTaskId === undefined
      ? {}
      : { scheduledTaskId: ScheduledTaskId.make(opts.scheduledTaskId) }),
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: opts.streaming ?? false,
    createdAt: at(opts.minute ?? 1),
    updatedAt: at(opts.minute ?? 1),
  },
});

const seed = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    Effect.forEach(events, projections.apply, { discard: true }),
  );

const searchIds = (query: string) =>
  Effect.flatMap(ThreadSearch.ThreadSearch, (search) =>
    search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId))),
  );

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("reads newest hits via indexes without temp B-tree sorting", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [match, cjkMatch] of [
        ['"needle"', null],
        [null, '"部署"'],
        [null, null],
      ] as const) {
        for (const beforeRowid of [undefined, 500]) {
          const plan = yield* sql<{
            readonly detail: string;
          }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, cjkMatch, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]", ...(beforeRowid === undefined ? {} : { beforeRowid }) })}`;
          const text = plan.map((row) => row.detail).join("\n");
          assert.isFalse(
            plan.some((row) => row.detail.includes("TEMP B-TREE")),
            text,
          );
          assert.isFalse(
            plan.some((row) => /SCAN (substring|token) VIRTUAL TABLE/.test(row.detail)),
            text,
          );
          if (match !== null || cjkMatch !== null) {
            assert.isTrue(
              plan.some(
                ({ detail }) =>
                  detail.startsWith("SEARCH threads ") && detail.includes("thread_id=?"),
              ),
            );
            assert.lengthOf(
              plan.filter((row) =>
                row.detail.startsWith("SEARCH messages USING INTEGER PRIMARY KEY"),
              ),
              2,
              text,
            );
          }
          assert.isTrue(
            plan.some(
              (row) =>
                row.detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx") &&
                row.detail.includes("<expr>=?"),
            ),
            text,
          );
        }
      }
    }),
  );

  it.effect("returns one finished user/assistant match per active thread and tracks edits", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );
      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      yield* seed([
        thr(both, project),
        msg(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        msg(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        msg(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thr(assistantOnly, project),
        msg(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        msg(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        msg(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thr(ThreadId.make("thread:archived"), project, { archivedAt: at(1) }),
        msg(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thr(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        msg(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thr(ThreadId.make("thread:orphaned"), deletedProject),
        msg(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ]);
      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches
          .map((m) => [m.threadId, m.source, m.snippet, m.messageId])
          .toSorted(([l], [r]) => String(l).localeCompare(String(r))),
        [
          [assistantOnly, "assistant", "needle in an answer", "assistant-only"],
          [both, "user", "newer needle question", "both-user-new"],
        ],
      );
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);

      // Streaming drafts stay hidden until finished and edits replace old indexed tokens.
      const sync = ThreadId.make("thread:sync");
      yield* seed([
        thr(sync, project),
        msg(sync, "sync", "assistant", "streaming draft", { streaming: true }),
      ]);
      assert.deepEqual(yield* searchIds("draft"), []);
      yield* seed([msg(sync, "sync", "assistant", "finished answer")]);
      assert.deepEqual(yield* searchIds("finished"), [sync]);
      yield* seed([msg(sync, "sync", "assistant", "edited reply")]);
      assert.deepEqual(yield* searchIds("finished"), []);
      assert.deepEqual(yield* searchIds("edited"), [sync]);
    }),
  );

  it.effect(
    "matches identifiers, redacts webhook tokens, skips hidden kinds, and demotes scheduled threads",
    () =>
      Effect.gen(function* () {
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:search-tokens");
        const parent = ThreadId.make("thread:tokens-parent");
        const subagent = ThreadId.make("thread:tokens-subagent");
        const sideChat = ThreadId.make("thread:tokens-side-chat");
        const delegate = ThreadId.make("thread:delegate-pelican");
        const workflow = ThreadId.make("thread:workflow-pelican");
        const departed = ThreadId.make("thread:departed-pelican");
        const listed = ThreadId.make("thread:listed-pelican");
        const regular = ThreadId.make("thread:regular-plover");
        const scheduled = ThreadId.make("thread:scheduled-plover");
        yield* createProject(project);
        yield* seed([
          thr(parent, project),
          msg(parent, "parent", "user", "Rename ThreadSearchService before shipping"),
          msg(
            parent,
            "webhook",
            "assistant",
            "Run it with https://relay.test/v1/hooks/0123456789abcdef/scheduled-task:7f3a9c1e/whk_secretvalue",
          ),
          thr(subagent, project, { subagentOf: parent }),
          msg(subagent, "subagent", "assistant", "ThreadSearchService renamed"),
          thr(sideChat, project, { sideChatOf: parent, title: "ThreadSearchService question" }),
          msg(sideChat, "side-chat", "user", "Why rename ThreadSearchService?"),
          thr(listed, project, { title: "Pelican rollout" }),
          msg(listed, "listed-pelican", "assistant", "pelican payload ready"),
          thr(delegate, project, { title: "Pelican rollout", delegated: true }),
          msg(delegate, "delegate-pelican", "assistant", "pelican payload ready"),
          thr(workflow, project, { title: "Pelican step", workflowStep: true }),
          msg(workflow, "workflow-pelican", "assistant", "pelican payload ready"),
          thr(departed, project, { title: "Pelican rollout", departed: true }),
          msg(departed, "departed-pelican", "assistant", "pelican payload ready"),
          thr(regular, project),
          msg(regular, "regular-plover", "assistant", "We updated plover routing.", { minute: 2 }),
          thr(scheduled, project),
          msg(scheduled, "sched-prompt", "user", "Run nightly check", {
            minute: 5,
            createdBy: "user",
            scheduledTaskId: "task-nightly",
          }),
          msg(scheduled, "sched-plover", "assistant", "Nightly plover check passed.", {
            minute: 6,
          }),
        ]);
        assert.deepEqual(
          (yield* search.search({ query: "search servi" })).matches.map((m) => [
            m.threadId,
            m.snippet,
          ]),
          [[parent, "Rename ThreadSearchService before shipping"]],
        );
        assert.deepEqual(
          (yield* search.search({ query: "7f3a9c1e" })).matches.map((m) => m.snippet),
          ["…89abcdef/scheduled-task:7f3a9c1e/[withheld]"],
        );
        assert.deepEqual(yield* searchIds("whk_secretvalue"), []);
        assert.deepEqual(yield* searchIds("ab"), []);
        assert.lengthOf(yield* searchIds("renam be"), 1);
        assert.lengthOf(yield* searchIds("renam ab"), 0);
        assert.deepEqual(yield* searchIds("pelican"), [listed]);
        assert.deepEqual(
          (yield* search.searchThreads({ query: "pelican" })).matches.map((m) => m.threadId),
          [listed],
        );
        assert.deepEqual(yield* searchIds("plover"), [regular, scheduled]);
      }),
  );

  it.effect(
    "filters hidden/narrower hits before cutoff and matches link text rather than URL",
    () =>
      Effect.gen(function* () {
        const project = ProjectId.make("project:crowded");
        const parent = ThreadId.make("thread:crowded-parent");
        const subagent = ThreadId.make("thread:crowded-subagent");
        const older = ThreadId.make("thread:crowded-older");
        const labeled = ThreadId.make("thread:heron-label");
        const addressOnly = ThreadId.make("thread:heron-address");
        yield* createProject(project);
        yield* seed([
          thr(parent, project),
          thr(subagent, project, { subagentOf: parent }),
          thr(older, project),
          ...Array.from({ length: 450 }, (_, i) =>
            msg(subagent, `subagent-${i}`, "assistant", "needle needle"),
          ),
          ...Array.from({ length: 450 }, (_, i) =>
            msg(older, `older-${i}`, "assistant", "pnpm 11 pnpm"),
          ),
          msg(parent, "parent-needle", "user", "a needle in a long haystack of other words"),
          msg(older, "older-notice", "user", "needle update from a watched pull request", {
            createdBy: "agent",
          }),
          msg(parent, "parent-pnpm", "user", "moved the repo to pnpm 12 today"),
          thr(labeled, project),
          msg(
            labeled,
            "heron-label",
            "assistant",
            String.raw`See [the heron plan](https://x.dev/a) and [\_\_init\_\_.py](pkg/__init__.py)`,
          ),
          thr(addressOnly, project),
          msg(addressOnly, "heron-address", "user", "Read [this](https://heron.dev/b)"),
        ]);
        assert.deepEqual(yield* searchIds("needle"), [parent]);
        assert.deepEqual(yield* searchIds("pnpm 12"), [parent]);
        assert.deepEqual(
          (yield* (yield* ThreadSearch.ThreadSearch).search({ query: "heron" })).matches.map(
            (m) => [m.threadId, m.snippet],
          ),
          [[labeled, "See the heron plan and __init__.py"]],
        );
        assert.deepEqual(yield* searchIds("__init__.py"), [labeled]);
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect(
    "matches CJK scripts, whole short words, word-start priority, and scans without FTS tables",
    () =>
      Effect.gen(function* () {
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:scripts");
        const threadId = ThreadId.make("thread:scripts");
        const drafts = ThreadId.make("thread:drafts");
        const rust = ThreadId.make("thread:rust");
        const trust = ThreadId.make("thread:trust");
        yield* createProject(project);
        yield* seed([
          thr(threadId, project),
          msg(threadId, "korean", "user", "검색 기능을 고쳐 주세요"),
          msg(threadId, "japanese", "user", "がんばって検索します"),
          msg(threadId, "chinese", "user", "明天部署到生产环境"),
          msg(threadId, "fts", "assistant", "the FTS index is ready"),
          msg(threadId, "camel", "assistant", "Configure enableFTS today"),
          msg(threadId, "accented", "user", "Review Résumé indexing"),
          thr(drafts, project),
          msg(drafts, "drafts", "assistant", "saved two drafts and shifts"),
          thr(rust, project),
          msg(rust, "rust", "assistant", "Rust rewrite notes"),
          thr(trust, project),
          msg(trust, "trust", "user", "We trust the build"),
        ]);
        for (const query of ["검색 기능", "がんばって", "部署", "fts", "enable", "res"]) {
          assert.deepEqual(yield* searchIds(query), [threadId], query);
        }
        assert.deepEqual(
          (yield* search.search({ query: "rust" })).matches.map((m) => [
            m.threadId,
            (m.quality ?? 1) <= 0.3,
          ]),
          [
            [rust, false],
            [trust, true],
          ],
        );
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* sql`DROP TABLE orchestration_v2_message_cjk_search`;
        assert.deepEqual(yield* searchIds("検索"), [threadId]);
        assert.deepEqual(yield* searchIds("fts"), [threadId]);
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("scopes older settled rows and combines them with message hits", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:alpha");
      const other = ProjectId.make("project:beta");
      yield* createProject(project);
      yield* createProject(other);
      const id = (name: string) => ThreadId.make(`thread:kestrel-${name}`);
      const old = at(10);
      yield* seed([
        thr(id("old"), project, { title: "Kestrel nest", settledAt: old }),
        thr(id("recent"), project, { title: "Kestrel nest", settledAt: at(50) }),
        msg(id("recent"), "kestrel-recent", "user", "a kestrel note", { minute: 2 }),
        thr(id("open"), project, { title: "Kestrel nest" }),
        thr(id("child"), project, { title: "Kestrel nest", subagentOf: id("old") }),
        thr(id("elsewhere"), other, { title: "Kestrel nest", settledAt: old }),
        thr(id("note"), project, { title: "Unrelated", settledAt: old }),
        thr(id("archived"), project, { title: "Kestrel nest", settledAt: old, archivedAt: old }),
      ]);
      const before = DateTime.formatIso(at(30));
      const messageThreadIds = [id("note"), id("archived"), id("old")];
      assert.sameMembers(
        [...(yield* search.searchOlderSettled({ query: "kestrel", before, messageThreadIds }))],
        [id("old"), id("elsewhere"), id("note")],
      );
      assert.deepEqual(
        yield* search.searchOlderSettled({
          query: "kestrel",
          before,
          projectIds: [project],
          messageThreadIds: [id("elsewhere"), ...messageThreadIds],
        }),
        [id("old"), id("note")],
      );

      const run = (request: {
        readonly olderSettledBefore?: string;
        readonly titlesOnly?: boolean;
        readonly projectIds?: ReadonlyArray<ProjectId>;
      }) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "kestrel", ...request },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      const combined = yield* run({ olderSettledBefore: before });
      assert.equal(combined.snapshotSequence, 7);
      assert.deepEqual(
        combined.matches.map((m) => m.threadId),
        [id("recent")],
      );
      assert.sameMembers(combined.threads?.map((row) => row.id) ?? [], [
        id("old"),
        id("elsewhere"),
      ]);
      assert.deepEqual((yield* run({ olderSettledBefore: before, titlesOnly: true })).matches, []);

      yield* seed(
        Array.from({ length: 50 }, (_, i) => {
          const busy = ThreadId.make(`thread:kestrel-busy-${i}`);
          return [
            thr(busy, other),
            msg(busy, `kestrel-busy-${i}`, "user", "kestrel", { minute: 3 }),
          ];
        }).flat(),
      );
      const unscoped = yield* run({});
      assert.isUndefined(unscoped.threads);
      assert.lengthOf(unscoped.matches, 50);
      assert.deepEqual(
        (yield* run({ projectIds: [project] })).matches.map((m) => m.threadId),
        [id("recent")],
      );
      assert.deepEqual((yield* run({ projectIds: [] })).matches, []);
    }),
  );

  it.effect("ranks title matches ahead of messages within a project and forgives one typo", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titles");
      const otherProject = ProjectId.make("project:titles-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const wordStart = ThreadId.make("thread:word-start");
      const midWord = ThreadId.make("thread:mid-word");
      const messageOnly = ThreadId.make("thread:message-only");
      yield* seed([
        thr(midWord, project, { title: "Fix oauth redirect" }),
        thr(wordStart, project, { title: "Clean up auth tokens" }),
        thr(messageOnly, project, { title: "Unrelated" }),
        msg(messageOnly, "message-only", "user", "the auth flow broke again"),
        thr(ThreadId.make("thread:elsewhere"), otherProject, { title: "Auth everywhere" }),
        ...Array.from({ length: 55 }, (_, i) => {
          const busy = ThreadId.make(`thread:elsewhere-${i}`);
          return [thr(busy, otherProject), msg(busy, `elsewhere-${i}`, "user", "auth auth auth")];
        }).flat(),
      ]);
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 3 })).matches.map(
          (m) => [m.threadId, m.source],
        ),
        [
          [wordStart, "title"],
          [midWord, "title"],
          [messageOnly, "user"],
        ],
      );
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 })).matches.map(
          (m) => m.threadId,
        ),
        [wordStart],
      );
      assert.deepEqual(
        (yield* search.searchThreads({ query: "tokesn", projectId: project })).matches.map(
          (m) => m.title,
        ),
        ["Clean up auth tokens"],
      );
    }),
  );

  it.effect(
    "keeps CJK bigram index accurate past 25k crowded hits, edits, archive, and rebuild",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:cjk-index");
        const zh = ThreadId.make("thread:cjk-zh");
        const ja = ThreadId.make("thread:cjk-ja");
        const ko = ThreadId.make("thread:cjk-ko");
        const crowd = ThreadId.make("thread:cjk-crowd");
        yield* createProject(project);
        yield* seed([
          thr(zh, project),
          msg(zh, "cjk-zh", "user", "把服务部署到生产环境 deploy pipeline"),
          thr(ja, project),
          msg(ja, "cjk-ja", "assistant", "データを検索します"),
          thr(ko, project),
          msg(ko, "cjk-ko", "user", "검색 기능을 빠르게 개선"),
          thr(crowd, project),
        ]);
        yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25000)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        )
        SELECT 'cjk-crowd-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"部署"}', '部署'
        FROM n
      `;
        assert.deepEqual(yield* searchIds("部署"), [crowd]);
        assert.deepEqual(yield* searchIds("deploy 部署"), [zh]);
        assert.deepEqual(yield* searchIds("生产环境 服务"), [zh]);
        assert.deepEqual(yield* searchIds("pipeline 검색"), []);
        yield* seed([msg(ja, "cjk-ja", "assistant", "正在更新", { streaming: true })]);
        assert.deepEqual(yield* searchIds("検索"), []);
        yield* seed([msg(ja, "cjk-ja", "assistant", "更新完了")]);
        assert.deepEqual(yield* searchIds("更新"), [ja]);
        yield* seed([thr(zh, project, { archivedAt: at(3) })]);
        assert.deepEqual(yield* searchIds("deploy 部署"), []);
        yield* seed([thr(zh, project)]);
        assert.deepEqual(yield* searchIds("deploy 部署"), [zh]);
        yield* sql`
        INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
        VALUES ('delete-all')
      `;
        assert.deepEqual(yield* searchIds("검색"), []);
        yield* rebuildMessageSearch(sql);
        assert.deepEqual(yield* searchIds("검색"), [ko]);
      }),
  );
});

it("indexes distinct adjacent normalized CJK pairs only", () => {
  assert.equal(
    cjkSearchPairs("部署部署 検索 검색 がん".normalize("NFD")),
    "部署 署部 検索 검색 がん",
  );
  assert.isNull(cjkSearchPairs("a中・日。글!"));
});

it("bounds snippets without splitting surrogate pairs and strips emphasis marks", () => {
  const snippet = (text: string, word: string) =>
    ThreadSearch.buildSearchSnippet(text, text.indexOf(word));
  const cut = snippet(`${"lead ".repeat(60)}the NEEDLE sits here ${"tail ".repeat(60)}`, "NEEDLE");
  assert.isAtMost(cut.length, 240);
  assert.match(cut, /^…(lead ){2,4}the NEEDLE sits here/);
  assert.isTrue(cut.endsWith("…"));
  assert.notMatch(
    snippet(`x${"🚀".repeat(200)}needle`, "needle"),
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
  );
  assert.equal(
    ThreadSearch.buildSearchSnippet("Use **bold** and `src/**/*.ts` with **/*.tsx", 0),
    "Use bold and src/**/*.ts with **/*.tsx",
  );
});

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-thread-search-" });
    const layerFile = layerStores.pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* seed([
        thr(threadId, project),
        msg(threadId, "reader", "user", "needle on the reader"),
      ]);
      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* searchIds("needle");
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);
      assert.deepEqual(result, [threadId]);
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

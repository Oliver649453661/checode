import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { ProjectId } from "@cheche/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/126_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/127_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/135_WorkflowRunResultPreviews.ts";
import * as ServerSettings from "../serverSettings.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { cancel, runs, signalAll, start, withdraw } from "./stepServices.ts";
import { daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import {
  type InRun,
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  wait,
  within,
  workflow,
  type WorkflowDefinition,
} from "./workflow.ts";
import { agent, ask, settleTurn } from "./workflowAgent.ts";
import { type AgentResult, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import {
  Issue,
  PullRequest,
  pullRequestReferenceOf,
  type SubjectInput,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import type { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";

const once = { retry: { times: 0 } } as const;
const PLACE = "@pool:";
const PROJECT = "/home/me/app";
const entered: Array<string> = [];
const lockFailures = { left: 0 };
const ticks = { refused: false };
const cleanupGate = { open: Effect.void as Effect.Effect<void> };

interface TestLatch {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly cleaned: Deferred.Deferred<void>;
  readonly bad: Deferred.Deferred<void>;
}

const decodeIssue = Schema.decodeSync(Issue);
const decodePullRequest = Schema.decodeSync(PullRequest);
const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);
const atVerdict = (run: WorkflowRun) => run.status === "waiting" && run.detail === "verdict";
const mergeAnswer = (steps: ReadonlyArray<{ readonly name: string; readonly result: unknown }>) =>
  steps.find((s) => s.name === "merge")!.result as {
    readonly choice?: string;
    readonly answeredBy?: string;
    readonly answeredAt: string;
    readonly answeredBySession?: string;
  };
const stampedBetween = (stamp: string, from: DateTime.Utc, to: DateTime.Utc) => {
  const at = Date.parse(stamp);
  return DateTime.toEpochMillis(from) <= at && at <= DateTime.toEpochMillis(to);
};
const claimed = {
  answeredBy: "Laptop",
  answeredBySession: "session-laptop",
  answeredAt: "2020-01-01T00:00:00.000Z",
};
const issueAt = (key: string, createdAt: string) =>
  decodeIssue({
    projectId: "project-1",
    projectTitle: "app",
    tracker: "github",
    host: "github.com",
    scope: "me/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/me/app/issues/${key}`,
    author: null,
    state: { name: "open", category: "open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
const pullRequestAt = (number: number, createdAt: string, updatedAt: string) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "project-1",
    projectTitle: "app",
    repository: "me/app",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/me/app/pull/${number}`,
    author: null,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  });
const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );
const holdUntilDone = (id: string) =>
  Effect.andThen(
    step(
      "entered",
      { returns: Schema.Number, ...once },
      Effect.sync(() => entered.push(id)),
    ),
    Effect.asVoid(wait("done", { returns: Schema.Null })),
  );

const definitions = (
  counts: Ref.Ref<Record<string, number>>,
  failures: Ref.Ref<number>,
  latch: TestLatch,
) => {
  const count = (name: string) =>
    Ref.updateAndGet(counts, (all) => ({ ...all, [name]: (all[name] ?? 0) + 1 })).pipe(
      Effect.map((all) => all[name]!),
    );
  const failThenCount = (name: string) =>
    Effect.flatMap(
      Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
      (left) => (left > 0 ? Effect.fail("the dependency is down") : count(name)),
    );
  return [
    workflow(
      "owned",
      {
        version: 1,
        payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold", "busy"]) }),
        onEnd: (payload, end) =>
          Effect.gen(function* () {
            if (yield* SqlClient.SafeIntegers) return yield* Effect.fail("SafeIntegers leaked");
            if (payload.mode === "busy") {
              yield* count(
                `end:busy:${(yield* Ref.get(counts))["work"] === 1 ? "after" : "before"} work`,
              );
              return yield* Deferred.succeed(latch.cleaned, undefined);
            }
            if ((yield* Ref.getAndUpdate(failures, (rest) => Math.max(0, rest - 1))) > 0)
              return yield* Effect.fail("the machine would not go");
            yield* count(`end:${payload.mode}:${end.outcome}:${end.reason ?? ""}`);
          }),
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.mode === "busy")
            yield* step(
              "work",
              { returns: Schema.Number },
              Effect.andThen(
                Effect.andThen(
                  Deferred.succeed(latch.entered, undefined),
                  Deferred.await(latch.release),
                ),
                count("work"),
              ),
            );
          yield* step("take", { returns: Schema.Number, ...once }, count("take"));
          if (payload.mode === "stop") return yield* stop("no need");
          if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
        }),
    ),
    workflow(
      "flaky",
      {
        version: 1,
        payload: Schema.Struct({ id: Schema.String, settle: Schema.optional(Schema.Boolean) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.settle === true) {
            const tried = yield* step.try(
              "settled",
              { returns: Schema.Number },
              failThenCount("settled"),
            );
            return tried.outcome === "done" ? `settled ${tried.value}` : `gave up: ${tried.reason}`;
          }
          yield* step("before", { returns: Schema.Number, ...once }, count("before"));
          return `done on attempt ${yield* step("flaky", { returns: Schema.Number, ...once }, failThenCount("flaky"))}`;
        }),
    ),
    workflow("sibling", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Effect.andThen(Deferred.await(latch.bad), count("bad tries")),
                failThenCount("bad"),
              ),
            ),
            wait("sib", { returns: Schema.String }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sib]) => `${bad} ${Option.getOrElse(sib, () => "none")}`,
      ),
    ),
    workflow(
      "review",
      {
        version: 1,
        payload: Schema.Struct({ change: Schema.String, timeout: Schema.optional(Schema.String) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          yield* sleep("settle", "1 millis");
          const [a, b] = yield* Effect.all(
            [
              step("check/a", { returns: Schema.Number, ...once }, count("check/a")),
              step("check/b", { returns: Schema.Number, ...once }, count("check/b")),
            ],
            { concurrency: 2 },
          );
          const verdict = yield* wait("verdict", {
            returns: Schema.Struct({ merge: Schema.Boolean }),
            channel: payload.change,
            ...(payload.timeout === undefined ? {} : { timeout: "0 millis" }),
          });
          if (Option.isNone(verdict)) return yield* stop("nobody answered");
          yield* step("after", { returns: Schema.Number, ...once }, count("after"));
          return `${a + b} checks, merge: ${verdict.value.merge}`;
        }),
    ),
    workflow(
      "broken",
      {
        version: 1,
        payload: Schema.Struct({
          how: Schema.Literals(["dies", "unstorable", "undefined", "nested"]),
        }),
      },
      (payload): Effect.Effect<unknown, never, InRun> => {
        if (payload.how === "dies")
          return step(
            "dies",
            { returns: Schema.Void, ...once },
            Effect.die(new Error("null dereference")),
          );
        if (payload.how === "undefined")
          return Effect.map(
            step.try("void", { returns: Schema.Void, ...once }, Effect.void),
            (r) => ({ r, id: undefined, list: [undefined] }),
          );
        if (payload.how === "nested")
          return step(
            "nested",
            { returns: Schema.Json, ...once },
            Effect.succeed({ deep: [{ id: undefined }] } as unknown as Schema.Json),
          );
        return Effect.asVoid(
          step("unstorable", { returns: Schema.Int, ...once }, Effect.succeed(1.5)),
        );
      },
    ),
    workflow("twice", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.andThen(
        step("same", { returns: Schema.Void, ...once }, Effect.void),
        step("same", { returns: Schema.Void, ...once }, Effect.void),
      ),
    ),
    workflow("reserved", { version: 1, payload: Schema.Struct({}) }, () =>
      step("onEnd", { returns: Schema.Void, ...once }, Effect.void),
    ),
    ...[1, 2].map((version) =>
      workflow("versioned", { version, payload: Schema.Struct({}), returns: Schema.Number }, () =>
        Effect.succeed(version),
      ),
    ),
  ];
};

const kid = workflow(
  "kid",
  {
    version: 1,
    payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
    returns: Schema.String,
  },
  (p) =>
    p.mode === "stop"
      ? stop("nothing to do")
      : p.mode === "hold"
        ? Effect.as(wait("go", { returns: Schema.String }), "grown")
        : Effect.succeed("grown"),
);
const family = [
  kid,
  workflow(
    "parent",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
      returns: Schema.String,
    },
    (p) =>
      Effect.map(invoke("kid", kid, p), (ended) =>
        ended.outcome === "completed" ? ended.value : `${ended.outcome}: ${ended.reason}`,
      ),
  ),
  workflow("clash", { version: 1, payload: Schema.Struct({}) }, () =>
    Effect.andThen(
      step("kid", { returns: Schema.Void, ...once }, Effect.void),
      invoke("kid", kid, { mode: "finish" }),
    ),
  ),
  workflow(
    "spawner",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.String) },
    () =>
      step(
        "spawn",
        { returns: Schema.Array(Schema.String), ...once },
        Effect.forEach(["one", "two"], (key) =>
          Effect.map(start(kid, { mode: "finish" }, { key: `spawned/${key}` }), (r) => r.runId),
        ),
      ),
  ),
  workflow("pair", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
    Effect.map(
      Effect.all(
        [
          agent("left", { brief: "Left.", project: "p1" }),
          agent("right", { brief: "Right.", project: "p1", timeout: "1 minute" }),
        ],
        { concurrency: 2 },
      ),
      ([l, r]) => `${l.value} ${r.value}`,
    ),
  ),
];

const fix = workflow(
  "fix",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      environment: Schema.optional(Schema.String),
      issue: Schema.optional(Schema.String),
    }),
    returns: Schema.String,
  },
  (p) =>
    Effect.gen(function* () {
      const written = yield* agent("write", {
        brief: "Write the fix.",
        project: p.project,
        ...(p.environment === undefined ? {} : { environment: p.environment }),
        ...(p.issue === undefined ? {} : { issue: { project: p.project, url: p.issue } }),
        returns: Schema.Struct({ branch: Schema.String }),
      });
      const answer = yield* ask("merge", {
        title: `Merge ${written.value.branch}?`,
        choices: ["Merge", "Leave"],
        data: { branch: written.value.branch },
      });
      if (Option.isNone(answer) || answer.value.choice !== "Merge") return yield* stop("left");
      return `${written.value.branch}: ${(yield* agent("land", { brief: "Land it.", thread: written.thread })).value}`;
    }),
);

const gate = workflow(
  "gate",
  { version: 1, payload: Schema.Struct({ gate: Schema.String }), returns: Schema.String },
  (p) =>
    Effect.map(
      wait("through", { returns: Schema.String, channel: p.gate }),
      Option.getOrElse(() => "never"),
    ),
);
const control = [
  gate,
  workflow(
    "keeper",
    {
      version: 1,
      payload: Schema.Struct({
        act: Schema.Literals(["look", "page", "open", "dismiss", "leave"]),
      }),
      returns: Schema.Json,
    },
    (p, run) =>
      step(
        "act",
        { returns: Schema.Json, ...once },
        Effect.gen(function* () {
          if (p.act === "page") {
            const keys: Array<string> = [];
            let before: string | undefined;
            let pages = 0;
            while (true) {
              const page = yield* runs({ workflow: gate, keyPrefix: "visit/", limit: 2, before });
              pages++;
              keys.push(...page.map((v) => v.key));
              if (page.length < 2) break;
              before = page.at(-1)!.id;
            }
            return { pages, keys: keys.toSorted() };
          }
          const waiting = yield* runs({ workflow: gate, keyPrefix: "visit/" });
          if (p.act === "open") return yield* signalAll({ channel: "north" }, "go on");
          if (p.act === "leave") return yield* Effect.as(cancel(run.id, "done here"), null);
          if (p.act === "dismiss")
            return yield* Effect.as(
              cancel(waiting.find((v) => v.key === "visit/3")?.id ?? "", "the gate is closed"),
              null,
            );
          return waiting.map((v) => `${v.key} ${v.status}`).toSorted();
        }),
      ),
  ),
  workflow(
    "fallback",
    {
      version: 1,
      payload: Schema.Struct({
        project: Schema.String,
        timeout: Schema.optional(Schema.Literal("1 minute")),
      }),
      returns: Schema.String,
    },
    (p) =>
      Effect.gen(function* () {
        const output = Schema.Struct({ head: Schema.String });
        const first = yield* agent.try("first", {
          brief: "Fix it.",
          project: p.project,
          returns: output,
          ...(p.timeout === undefined ? {} : { timeout: p.timeout }),
        });
        if (first.outcome === "done") return first.value.head;
        const second = yield* agent.try("second", {
          brief: "Fix it.",
          project: "p1",
          returns: output,
        });
        return second.outcome === "failed" ? yield* stop(second.reason) : second.value.head;
      }),
  ),
];

const pooled = [
  workflow("pooled", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (p) =>
    within("p", { limit: 2 }, holdUntilDone(p.id)),
  ),
  workflow("locked", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (p) =>
    within(
      "q",
      { limit: 1 },
      Effect.andThen(
        step(
          "try",
          { returns: Schema.Number, ...once },
          Effect.suspend(() =>
            lockFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
          ),
        ),
        holdUntilDone(p.id),
      ),
    ),
  ),
  workflow(
    "solo",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (p) => holdUntilDone(p.id),
  ),
  workflow(
    "soloEnd",
    {
      version: 1,
      payload: Schema.Struct({ id: Schema.String }),
      concurrency: 1,
      onEnd: (p) =>
        Effect.andThen(
          Effect.suspend(() => cleanupGate.open),
          Effect.sync(() => entered.push(`end:${p.id}`)),
        ),
    },
    (p) => holdUntilDone(p.id),
  ),
  workflow("caught", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (p) =>
    Effect.andThen(
      Effect.ignore(within("c", { limit: 1 }, Effect.fail("unavailable"))),
      holdUntilDone(p.id),
    ),
  ),
];

const triggered = [
  workflow(
    "nightly",
    {
      version: 1,
      payload: Tick.check(Schema.makeFilter(() => !ticks.refused || "not now")),
      returns: Schema.String,
      triggers: [every("1 hour")],
    },
    (tick) => Effect.succeed(tick.scheduledAt),
  ),
  workflow(
    "inbound",
    {
      version: 1,
      payload: WebhookRequest,
      triggers: [
        webhook("push", {
          key: (req) =>
            req.headers["x-delivery"] ??
            (JSON.parse(req.body) as { readonly delivery?: string }).delivery,
        }),
      ],
    },
    (req) => (req.body === "ping" ? skip("only a ping") : Effect.succeed(req.body)),
  ),
];

const sorted = [
  workflow(
    "sorter",
    { version: 1, payload: Schema.Struct({ tags: Schema.Array(Schema.String) }) },
    Effect.fn(function* (p) {
      yield* tags(p.tags);
      yield* ask("sort", { title: "Which way?", choices: ["Yes", "No"] });
    }),
  ),
  workflow(
    "described",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Json },
    Effect.fn(function* () {
      return Option.getOrNull(
        yield* ask("wanted", {
          title: "Build this?",
          choices: ["Yes", { value: "No", requireReason: true }],
        }),
      );
    }),
  ),
  workflow(
    "wanting",
    { version: 1, payload: Schema.Struct({}), returns: Schema.String },
    Effect.fn(function* () {
      const wanted = yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"] });
      if (Option.isSome(wanted)) return wanted.value.choice;
      return Option.match(yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] }), {
        onNone: () => "never",
        onSome: (it) => `then ${it.choice}`,
      });
    }),
  ),
  workflow(
    "withdrawer",
    {
      version: 1,
      payload: Schema.Struct({ run: Schema.String, name: Schema.String }),
      returns: Schema.String,
    },
    (p) =>
      step(
        "withdraw",
        { returns: Schema.String, ...once },
        withdraw({ run: p.run, name: p.name, reason: "settled elsewhere" }),
      ),
  ),
];

const about = workflow(
  "about",
  { version: 1, payload: Schema.Struct({ subjects: Schema.Array(Schema.Json) }) },
  Effect.fn(function* (p) {
    for (const value of p.subjects) yield* subject(value as SubjectInput);
    yield* wait("go", { returns: Schema.String });
  }),
);
const triage = workflow(
  "triage",
  {
    version: 1,
    payload: Issue,
    returns: Schema.String,
    triggers: [issues.opened({ project: PROJECT, labels: ["bug"] })],
  },
  Effect.fn(function* (issue) {
    yield* step(
      "thank",
      { returns: Schema.Void },
      issues.comment(issue, `Looking at ${issue.title}.`),
    );
    return issue.displayKey;
  }),
);
const land = workflow(
  "land",
  { version: 1, payload: Schema.Struct({ url: Schema.String }), returns: Schema.String },
  Effect.fn(function* (p) {
    return Option.match(
      yield* pullRequests.wait(
        "checks",
        { project: PROJECT, url: p.url },
        { until: "checks", timeout: "1 hour" },
      ),
      { onNone: () => "gave up", onSome: (at) => at.checks },
    );
  }),
);

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];
const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
  }> = [];
  let threads = 0;
  let refusals = 0;
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers)
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          yield* Deferred.succeed(turn(input.key).started, input);
          if (input.issue !== undefined && "url" in input.issue)
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const take = (keys: Set<string>) =>
          [...keys].some((k) => started.turnId.endsWith(`/${k}`) && keys.delete(k));
        return take(unreadable)
          ? Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }))
          : take(unanswered)
            ? Effect.never
            : Deferred.await(turn(started.turnId).ended);
      },
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers)
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    interrupted,
    unreadableResult: (key: string) => void unreadable.add(key),
    unansweredResult: (key: string) => void unanswered.add(key),
    refuseStops: (count: number) => void (refusals = count),
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

const fakeForge = () => {
  const open: Array<Issue> = [];
  const openPullRequests: Array<PullRequest> = [];
  const comments: Array<string> = [];
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    openPullRequests,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        listPage: (query) =>
          asTheServerReads(() => {
            const entries: Array<PullRequest> = [];
            const cursors: Record<string, string> = {};
            for (const repository of new Set(openPullRequests.map((pr) => pr.repository))) {
              if (query.cursors !== undefined && !(repository in query.cursors)) continue;
              const from = Number(query.cursors?.[repository] ?? 0);
              const to = from + (query.limit ?? 30);
              const ordered = openPullRequests
                .filter((pr) => pr.repository === repository)
                .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
              entries.push(...ordered.slice(from, to));
              if (to < ordered.length) cursors[repository] = String(to);
            }
            return {
              entries: entries.toSorted(
                (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
              ),
              cursors: Object.keys(cursors).length > 0 ? cursors : undefined,
            };
          }),
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: () => asTheServerReads(() => open),
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

const exposedStore = () => {
  const made = Deferred.makeUnsafe<WorkflowStore.WorkflowStore["Service"]>();
  return {
    layer: Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.tap(WorkflowStore.make, (s) => Deferred.succeed(made, s)),
    ),
    store: Deferred.await(made),
  };
};

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  agentService: (agents: ReturnType<typeof fakeAgents>) => WorkflowAgents["Service"] = (a) =>
    a.service,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-workflows-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );
  const counts = yield* Ref.make<Record<string, number>>({});
  const failures = yield* Ref.make(0);
  const latch: TestLatch = {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    cleaned: yield* Deferred.make<void>(),
    bad: yield* Deferred.make<void>(),
  };
  const agents = fakeAgents();
  const forge = fakeForge();
  const all = [
    triage,
    land,
    ...definitions(counts, failures, latch),
    fix,
    ...triggered,
    ...family,
    ...control,
    ...sorted,
    ...pooled,
    about,
  ];
  const engineOf = (registered: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agentService(agents))),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  const clock = yield* Latch.make(true);
  const boot = <A, E>(
    use: Effect.Effect<A, E, Workflows.Workflows>,
    registered: ReadonlyArray<WorkflowDefinition> = all,
  ) =>
    Effect.raceFirst(
      Effect.scoped(Effect.provide(use, engineOf(registered))),
      Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
    );
  return { counts, failures, latch, boot, agents, forge, clock, database };
});

const runTest = <A, E>(
  body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => body.pipe(Effect.provide(NodeServices.layer), Effect.scoped);
const storeWithCutOffStart = (
  match: (run: Parameters<WorkflowStore.WorkflowStore["Service"]["runStarted"]>[0]) => boolean,
  message = "the server stopped",
) =>
  Layer.effect(
    WorkflowStore.WorkflowStore,
    Effect.map(WorkflowStore.make, (real) =>
      WorkflowStore.WorkflowStore.of({
        ...real,
        runStarted: (run) =>
          Effect.tap(real.runStarted(run), () => (match(run) ? Effect.die(message) : Effect.void)),
      }),
    ),
  );
const hookCreds = (hook: { readonly path: string }) =>
  hook.path.split("/").slice(-2).map(decodeURIComponent) as [string, string];

it.effect("retries/pauses/resumes steps idempotently, sweeps journal, and supports step.try", () =>
  runTest(
    Effect.gen(function* () {
      const { counts, failures, boot, database } = yield* harness();
      yield* Ref.set(failures, 2);
      const runId = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId } = yield* wf.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(
            (yield* wf.start("flaky", { id: "a" }, { idempotencyKey: "a" })).runId,
            runId,
          );
          const paused = yield* wf.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "the dependency is down");
          assert.isTrue(paused.resumesAt !== null && paused.resumesAt > paused.updatedAt);
          yield* wf.resume(runId);
          assert.equal((yield* wf.waitFor(runId, (r) => r.pauses === 2)).status, "paused");
          return runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          assert.equal((yield* wf.get(runId)).run.status, "paused");
          yield* wf.resume(runId);
          const done = yield* wf.waitFor(runId, status("completed"));
          assert.deepStrictEqual([done.result, done.pauses], ["done on attempt 1", 0]);
          assert.deepStrictEqual(
            (yield* wf.get(runId)).steps.map((s) => [s.name, s.status, s.attempts]),
            [
              ["before", "completed", 1],
              ["flaky", "completed", 3],
            ],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const journal = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql<{
                readonly n: number | bigint;
              }>`SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}`,
          ).pipe(
            Effect.map((r) => Number(r[0]?.n ?? 0)),
            Effect.provide(database),
          );
          assert.isAbove(yield* journal, 0);
          yield* TestClock.adjust("2 hours");
          yield* wf.sweep;
          assert.equal(yield* journal, 0);
          assert.equal(
            (yield* wf.start("flaky", { id: "a" }, { idempotencyKey: "a" })).runId,
            runId,
          );
        }),
      );
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId: b } = yield* wf.start(
            "flaky",
            { id: "b", settle: true },
            { idempotencyKey: "b" },
          );
          const done = yield* wf.waitFor(b, status("completed"));
          assert.deepStrictEqual(
            [done.result, done.pauses],
            ["gave up: the dependency is down", 0],
          );
        }),
      );
    }),
  ),
);

it.effect("keeps a signal sent to a paused run and persists waits across restarts", () =>
  runTest(
    Effect.gen(function* () {
      const { counts, failures, latch, boot } = yield* harness();
      yield* Ref.set(failures, 2);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId } = yield* wf.start("sibling", {}, { idempotencyKey: "sib" });
          yield* wf.waitFor(runId, (r) => r.status === "waiting" && r.detail === "sib");
          yield* Deferred.succeed(latch.bad, undefined);
          yield* wf.waitFor(runId, status("paused"));
          assert.equal(yield* wf.signal({ runId, wait: "sib" }, "x", { id: "sib-x" }), "delivered");
          yield* wf.resume(runId);
          yield* wf.waitFor(runId, (r) => r.pauses === 2);
          yield* wf.resume(runId);
          const done = yield* wf.waitFor(runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [
              done.status,
              done.result,
              (yield* wf.get(runId)).steps.find((s) => s.name === "bad")?.attempts,
            ],
            ["completed", "1 x", 3],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { "bad tries": 3, bad: 1 });

      const r = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId } = yield* wf.start("review", { change: "c1" }, { idempotencyKey: "c1" });
          yield* wf.waitFor(runId, atVerdict);
          yield* wf
            .signal({ runId, wait: "verdict" }, { merge: "yes" }, { id: "s0" })
            .pipe(Effect.flip);
          return runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          assert.equal(
            yield* wf.signal({ workflow: "review", channel: "c1" }, { merge: true }, { id: "s1" }),
            "delivered",
          );
          assert.equal((yield* wf.waitFor(r, status("completed"))).result, "2 checks, merge: true");
          assert.equal(
            yield* wf.signal({ workflow: "review", channel: "c2" }, { merge: false }, { id: "s2" }),
            "buffered",
          );
          const early = yield* wf.start("review", { change: "c2" }, { idempotencyKey: "c2" });
          assert.equal(
            (yield* wf.waitFor(early.runId, status("completed"))).result,
            "4 checks, merge: false",
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), {
        "bad tries": 3,
        bad: 1,
        "check/a": 2,
        "check/b": 2,
        after: 2,
      });
    }),
  ),
);

it.effect.each(["stays live", "expires", "is delivered concurrently"] as const)(
  "a signal buffered as its wait opens %s",
  (how) =>
    runTest(
      Effect.gen(function* () {
        const [looked, opened, checked, claiming, claim] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        let first = true;
        const store = Layer.effect(
          WorkflowStore.WorkflowStore,
          Effect.map(WorkflowStore.make, (real) =>
            WorkflowStore.WorkflowStore.of({
              ...real,
              waitAt: (address) =>
                Effect.tap(real.waitAt(address), () =>
                  "channel" in address && address.channel === "c9" && first
                    ? ((first = false),
                      Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened)))
                    : Effect.void,
                ),
              mailNext: (addresses, passed) =>
                Effect.tap(real.mailNext(addresses, passed), (mail) =>
                  mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
                ),
              mailDeliver: (id, runId, name, woke) =>
                Effect.andThen(
                  Effect.andThen(Deferred.succeed(claiming, undefined), Deferred.await(claim)),
                  real.mailDeliver(id, runId, name, woke),
                ),
            }),
          ),
        );
        const { boot, clock, database } = yield* harness(store);
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const address = { workflow: "review", channel: "c9" };
            const send = wf.signal(address, { merge: true }, { id: "s9", ttl: "1 millis" });
            const sent = yield* Effect.forkChild(
              send.pipe(Effect.match({ onFailure: (e) => e._tag, onSuccess: (o) => o })),
            );
            yield* Deferred.await(looked);
            const { runId } = yield* wf.start("review", { change: "c9" }, { idempotencyKey: "c9" });
            yield* Deferred.await(checked);
            yield* clock.close;
            yield* TestClock.adjust(0);
            yield* Deferred.succeed(opened, undefined);
            yield* Deferred.await(claiming);
            if (how === "expires") yield* TestClock.adjust("1 millis");
            if (how === "is delivered concurrently") assert.equal(yield* send, "delivered");
            yield* Deferred.succeed(claim, undefined);
            assert.equal(
              yield* Fiber.join(sent),
              how === "expires" ? "WorkflowInputError" : "delivered",
            );
            if (how === "expires") {
              const sql = yield* Effect.provide(SqlClient.SqlClient, database);
              assert.deepEqual(
                [
                  (yield* sql`SELECT 1 FROM workflow_mail WHERE signal_id = 's9'`).length,
                  (yield* sql`SELECT 1 FROM workflow_signals WHERE signal_id = 's9'`).length,
                ],
                [1, 0],
              );
              assert.equal(
                yield* wf.signal(address, { merge: false }, { id: "replacement" }),
                "delivered",
              );
            }
            yield* clock.open;
            assert.equal(
              (yield* wf.waitFor(runId, status("completed"))).result,
              `2 checks, merge: ${how !== "expires"}`,
            );
          }).pipe(Effect.ensuring(clock.open)),
        );
      }),
    ),
);

it.effect(
  "handles wait timeout, cancel, duplicate/reserved names, versions, and cut-off starts",
  () =>
    runTest(
      Effect.gen(function* () {
        const cutOff = new Set(["v3"]);
        const { boot } = yield* harness(
          storeWithCutOffStart((run) => cutOff.delete(run.idempotencyKey)),
        );
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const timed = yield* wf.start(
              "review",
              { change: "c3", timeout: "now" },
              { idempotencyKey: "c3" },
            );
            yield* wf.waitFor(timed.runId, atVerdict);
            yield* wf.sweep;
            assert.equal(
              (yield* wf.waitFor(timed.runId, status("stopped"))).detail,
              "nobody answered",
            );

            const waiting = yield* wf.start("review", { change: "c4" }, { idempotencyKey: "c4" });
            yield* wf.waitFor(waiting.runId, atVerdict);
            yield* wf.cancel(waiting.runId, "not needed");
            assert.deepInclude((yield* wf.get(waiting.runId)).run, {
              status: "cancelled",
              detail: "not needed",
            });
            assert.equal(
              yield* wf.signal(
                { runId: waiting.runId, wait: "verdict" },
                { merge: true },
                { id: "s4" },
              ),
              "buffered",
            );

            for (const name of ["twice", "reserved"]) {
              const bad = yield* wf.start(name, {}, { idempotencyKey: name });
              yield* wf.waitFor(bad.runId, status("paused"));
            }
            yield* wf.start("twice", {}, { idempotencyKey: "t2", version: 2 }).pipe(Effect.flip);
            const older = yield* wf.start("versioned", {}, { idempotencyKey: "v1", version: 1 });
            const latest = yield* wf.start("versioned", {}, { idempotencyKey: "v2" });
            assert.deepEqual(
              [
                (yield* wf.waitFor(older.runId, status("completed"))).result,
                (yield* wf.waitFor(latest.runId, status("completed"))).result,
              ],
              [1, 2],
            );
            assert.deepStrictEqual(
              yield* wf.start("versioned", {}, { idempotencyKey: "v1" }),
              older,
            );
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(wf.start("versioned", {}, { idempotencyKey: "v3", version: 1 })),
              ),
            );
            const again = yield* wf.start("versioned", {}, { idempotencyKey: "v3" });
            assert.equal((yield* wf.waitFor(again.runId, status("completed"))).result, 1);
          }),
        );
      }),
    ),
);

it.effect("validates agent output, continues thread, deduplicates answers, and stamps sender", () =>
  runTest(
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, agents } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId } = yield* wf.start(
            "fix",
            { project: "p1", issue: "https://github.com/me/app/issues/9" },
            { idempotencyKey: "f1" },
          );
          yield* agents.started(runId, "write/0");
          yield* agents.end(runId, "write/0", { reply: "done" });
          assert.equal((yield* agents.started(runId, "write/0/correct/0")).thread, "thread-1");
          yield* agents.end(runId, "write/0/correct/0", { output: { branch: 1 } });
          assert.equal((yield* agents.started(runId, "write/0/correct/1")).thread, "thread-1");
          yield* agents.end(runId, "write/0/correct/1", {
            output: { branch: "fix/1" },
            reply: "Pushed fix/1.",
          });

          yield* wf.waitFor(runId, (r) => r.detail === "merge");
          assert.deepStrictEqual(
            (yield* wf.get(runId)).references.map(({ key, steps, origin }) => ({
              key,
              steps,
              origin,
            })),
            [{ key: "https://github.com/me/app/issues/9", steps: ["write"], origin: "step" }],
          );
          yield* wf
            .signal({ runId, wait: "merge" }, { choice: "Maybe" }, { id: "a0" })
            .pipe(Effect.flip);
          const laptop = { label: "Laptop", sessionId: "session-laptop" };
          yield* Effect.all(
            [
              wf.answer(runId, "merge", { choice: "Merge" }, laptop),
              wf.answer(runId, "merge", { choice: "Merge" }, laptop),
            ],
            { concurrency: "unbounded" },
          );
          yield* wf.answer(runId, "merge", { choice: "Leave" });
          assert.isUndefined(yield* (yield* exposed.store).mailNext([{ runId, wait: "merge" }]));
          assert.equal((yield* agents.started(runId, "land/0")).thread, "thread-1");
          yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
          assert.equal(
            (yield* wf.waitFor(runId, status("completed"))).result,
            "fix/1: merged as abc123",
          );
          assert.deepStrictEqual(yield* wf.questions, []);
          assert.equal(
            mergeAnswer((yield* wf.get(runId)).steps).answeredBySession,
            laptop.sessionId,
          );
        }),
      );
    }),
  ),
);

it.effect(
  "retries failed agent turn once, pauses with resumesAt=null, and restores cut-off unpause",
  () =>
    runTest(
      Effect.gen(function* () {
        const exposed = exposedStore();
        const { boot, agents } = yield* harness(exposed.layer);
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const { runId } = yield* wf.start("fix", { project: "p1" }, { idempotencyKey: "f2" });
            yield* agents.started(runId, "write/0");
            agents.refuseStops(3);
            yield* agents.end(runId, "write/0", { ending: "failed", detail: "failed" });
            const refused = yield* wf.waitFor(runId, status("paused"));
            assert.isNotNull(refused.resumesAt);
            assert.equal(agents.interrupted.length, 0);
            yield* agents.started(runId, "write/1");
            assert.equal(agents.interrupted.length, 1);
            yield* agents.end(runId, "write/1", { ending: "failed", detail: "provider error" });
            const paused = yield* wf.waitFor(runId, status("paused"));
            assert.isNull(paused.resumesAt);
            yield* (yield* exposed.store).runUnpaused(runId);
            assert.deepStrictEqual(
              [
                (yield* wf.waitFor(runId, status("paused"))).status,
                (yield* wf.get(runId)).run.resumesAt,
              ],
              ["paused", null],
            );
            yield* wf.resume(runId);
            yield* agents.started(runId, "write/2");
            yield* agents.end(runId, "write/2", { output: { branch: "fix/2" } });
            yield* wf.waitFor(runId, (r) => r.detail === "merge");
            yield* wf.signal({ runId, wait: "merge" }, { choice: "Leave" }, { id: "a2" });
            assert.equal((yield* wf.waitFor(runId, status("stopped"))).detail, "left");
          }),
        );
      }),
    ),
);

it.effect("pauses on dying or unstorable step results and retries dying steps", () =>
  runTest(
    Effect.gen(function* () {
      let tries = 0;
      const dying = workflow("dying", { version: 1, payload: Schema.Struct({}) }, () =>
        step(
          "flaky",
          { returns: Schema.String, retry: { times: 2 } },
          Effect.suspend(() => {
            if (++tries < 3) throw new Error("not ready");
            return Effect.succeed("done");
          }),
        ),
      );
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const dies = yield* wf.start("broken", { how: "dies" }, { idempotencyKey: "b1" });
          assert.include(
            (yield* wf.waitFor(dies.runId, status("paused"))).detail ?? "",
            "null dereference",
          );
          const unstorable = yield* wf.start(
            "broken",
            { how: "unstorable" },
            { idempotencyKey: "b2" },
          );
          assert.include(
            (yield* wf.waitFor(unstorable.runId, status("paused"))).detail ?? "",
            "unstorable",
          );
          assert.equal((yield* wf.get(unstorable.runId)).steps[0]?.status, "failed");
          yield* wf.waitFor(unstorable.runId, (r) => r.pauses >= 2);
          const loose = yield* wf.start("broken", { how: "undefined" }, { idempotencyKey: "b3" });
          const done = yield* wf.waitFor(loose.runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [done.status, done.result],
            ["completed", { r: { outcome: "done" }, list: [null] }],
          );
          const nested = yield* wf.start("broken", { how: "nested" }, { idempotencyKey: "b4" });
          assert.include(
            (yield* wf.waitFor(nested.runId, status("paused"))).detail ?? "",
            "the result.deep[0].id is undefined",
          );
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const { runId } = yield* wf.start("dying", {}, { idempotencyKey: "dying" });
          assert.deepStrictEqual(
            [(yield* wf.waitFor(runId, status("completed", "paused"))).result, tries],
            ["done", 3],
          );
        }),
        [dying],
      );
    }),
  ),
);

it.effect(
  "delivers one signal per wait, keeps unreadable early mail, and serializes racing signals",
  () =>
    runTest(
      Effect.gen(function* () {
        const exposed = exposedStore();
        const { boot } = yield* harness(exposed.layer);
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const key = { workflow: "review", channel: "k1" };
            yield* wf.signal(key, { merge: "x" }, { id: "bad" });
            yield* wf.signal(key, { merge: true }, { id: "good" });
            const first = yield* wf.start("review", { change: "k1" }, { idempotencyKey: "k1a" });
            assert.equal(
              (yield* wf.waitFor(first.runId, status("completed"))).result,
              "2 checks, merge: true",
            );
            assert.equal((yield* (yield* exposed.store).mailNext([key]))?.signalId, "bad");
            assert.equal(
              yield* wf.signal(key, { merge: true }, { id: "good" }),
              "already_delivered",
            );
            const [second, third] = yield* Effect.all([
              wf.start("review", { change: "k1" }, { idempotencyKey: "k1b" }),
              wf.start("review", { change: "k1" }, { idempotencyKey: "k1c" }),
            ]);
            yield* Effect.forEach([second, third], (r) => wf.waitFor(r.runId, atVerdict));
            assert.deepEqual(
              [
                yield* wf.signal(key, { merge: false }, { id: "s1" }),
                yield* wf.signal(key, { merge: true }, { id: "s2" }),
              ],
              ["delivered", "delivered"],
            );
            assert.sameMembers(
              [
                String((yield* wf.waitFor(second.runId, status("completed"))).result).split(
                  ", ",
                )[1],
                String((yield* wf.waitFor(third.runId, status("completed"))).result).split(", ")[1],
              ],
              ["merge: false", "merge: true"],
            );
          }),
        );

        const barriers = [
          { at: 3, all: Deferred.makeUnsafe<void>() },
          { at: 5, all: Deferred.makeUnsafe<void>() },
        ];
        let looked = 0;
        const raceStore = Layer.effect(
          WorkflowStore.WorkflowStore,
          Effect.map(WorkflowStore.make, (real) =>
            WorkflowStore.WorkflowStore.of({
              ...real,
              waitAt: (address) =>
                Effect.tap(real.waitAt(address), () => {
                  if (!("channel" in address) || address.channel !== "k3") return Effect.void;
                  const at = ++looked;
                  const barrier = barriers.find((c) => at <= c.at);
                  return barrier === undefined
                    ? Effect.void
                    : at === barrier.at
                      ? Deferred.succeed(barrier.all, undefined)
                      : Deferred.await(barrier.all);
                }),
            }),
          ),
        );
        const race = yield* harness(raceStore);
        yield* race.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const list = yield* Effect.forEach(["k3a", "k3b", "k3c"], (k) =>
              wf.start("review", { change: "k3" }, { idempotencyKey: k }),
            );
            yield* Effect.forEach(list, (r) => wf.waitFor(r.runId, atVerdict));
            assert.deepStrictEqual(
              yield* Effect.forEach(
                ["r1", "r2", "r3"],
                (id) => wf.signal({ workflow: "review", channel: "k3" }, { merge: true }, { id }),
                { concurrency: "unbounded" },
              ),
              ["delivered", "delivered", "delivered"],
            );
            for (const r of list) yield* wf.waitFor(r.runId, status("completed"));
          }),
        );
      }),
    ),
);

it.effect(
  "runs onEnd once, retries cancelled cleanup across restarts, and isolates stalled retries",
  () =>
    runTest(
      Effect.gen(function* () {
        const { boot, counts, failures, latch, clock } = yield* harness();
        const ended = (s: { readonly name: string }) => s.name === "onEnd";
        const heldId = yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const finished = yield* wf.start("owned", { mode: "finish" }, { idempotencyKey: "f" });
            const stopped = yield* wf.start("owned", { mode: "stop" }, { idempotencyKey: "s" });
            yield* Effect.all([
              wf.waitFor(finished.runId, status("completed")),
              wf.waitFor(stopped.runId, status("stopped")),
            ]);
            const held = yield* wf.start("owned", { mode: "hold" }, { idempotencyKey: "h" });
            yield* wf.waitFor(held.runId, status("waiting"));
            yield* Ref.set(failures, 1);
            yield* clock.close;
            yield* wf.cancel(held.runId, "not needed");
            assert.deepStrictEqual(
              [
                (yield* wf.get(held.runId)).steps.find(ended)?.status,
                (yield* wf.get(held.runId)).steps.find(ended)?.attempts,
              ],
              ["failed", 1],
            );
            yield* wf.sweep;
            assert.deepInclude(yield* wf.unfinished, { workflow: "owned", version: 1 });
            yield* clock.open;
            return held.runId;
          }),
        );
        yield* TestClock.adjust("2 days");
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const { steps } = Option.getOrThrow(
              yield* wf.watch.pipe(
                Stream.mapEffect(() => wf.get(heldId)),
                Stream.filter((r) => r.steps.some((s) => ended(s) && s.status === "completed")),
                Stream.runHead,
              ),
            );
            assert.deepStrictEqual(
              steps.map((s) => [s.name, s.status, s.attempts]),
              [
                ["take", "completed", 1],
                ["go", "failed", 1],
                ["onEnd", "completed", 2],
              ],
            );
            assert.notDeepInclude(yield* wf.unfinished, { workflow: "owned", version: 1 });
            const busy = yield* wf.start("owned", { mode: "busy" }, { idempotencyKey: "b" });
            yield* Deferred.await(latch.entered);
            yield* wf.cancel(busy.runId, "not needed");
            yield* Deferred.succeed(latch.release, undefined);
            yield* Deferred.await(latch.cleaned);
            assert.equal((yield* Ref.get(counts))["end:busy:after work"], 1);
          }),
        );

        const [retried, release] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        let attempts = 0;
        const cleanup = workflow(
          "cleanup",
          {
            version: 1,
            payload: Schema.Struct({}),
            onEnd: () =>
              Effect.suspend(() =>
                ++attempts === 1
                  ? Effect.fail("unavailable")
                  : Effect.andThen(Deferred.succeed(retried, undefined), Deferred.await(release)),
              ),
          },
          () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
        );
        const timed = workflow("timed", { version: 1, payload: Schema.Struct({}) }, () =>
          Effect.asVoid(wait("reply", { returns: Schema.Null, timeout: "1 minute" })),
        );
        const isolated = yield* harness();
        yield* isolated.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const cancelled = yield* wf.start("cleanup", {}, { idempotencyKey: "cleanup" });
            yield* wf.waitFor(cancelled.runId, status("waiting"));
            yield* wf.cancel(cancelled.runId);
            yield* Deferred.await(retried);
            const other = yield* wf.start("timed", {}, { idempotencyKey: "timed" });
            yield* wf.waitFor(other.runId, status("waiting"));
            yield* isolated.clock.close;
            yield* TestClock.adjust("2 minutes");
            const afterDeadline = yield* wf.get(other.runId);
            yield* Deferred.succeed(release, undefined);
            yield* isolated.clock.open;
            assert.equal(afterDeadline.run.status, "completed");
          }).pipe(
            Effect.ensuring(
              Effect.andThen(Deferred.succeed(release, undefined), isolated.clock.open),
            ),
          ),
          [cleanup, timed],
        );
      }),
    ),
);

it.effect("propagates invoke/child cancellations, detached starts, and clash guards", () =>
  runTest(
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const heldKid = Effect.gen(function* () {
            const child = (yield* wf.list({})).find(
              (r) => r.workflow === "kid" && (r.status === "running" || r.status === "waiting"),
            );
            return yield* wf.waitFor(child!.runId, status("waiting"));
          });
          const finished = yield* wf.start("parent", { mode: "finish" }, { idempotencyKey: "f" });
          const stopped = yield* wf.start("parent", { mode: "stop" }, { idempotencyKey: "s" });
          assert.equal((yield* wf.waitFor(finished.runId, status("completed"))).result, "grown");
          assert.deepStrictEqual(
            (yield* wf.get(finished.runId)).children?.map(({ workflow, status, parentStep }) => ({
              workflow,
              status,
              parentStep,
            })),
            [{ workflow: "kid", status: "completed", parentStep: "kid" }],
          );
          assert.equal(
            (yield* wf.waitFor(stopped.runId, status("completed"))).result,
            "stopped: nothing to do",
          );
          const held = yield* wf.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
          yield* wf.waitFor(held.runId, (r) => r.detail === "kid");
          const child = yield* heldKid;
          yield* wf.cancel(held.runId, "not needed");
          assert.equal((yield* wf.get(child.runId)).run.status, "cancelled");
          const second = yield* wf.start("parent", { mode: "hold" }, { idempotencyKey: "h2" });
          yield* wf.waitFor(second.runId, (r) => r.detail === "kid");
          yield* wf.cancel((yield* heldKid).runId, "changed my mind");
          assert.equal(
            (yield* wf.waitFor(second.runId, status("completed"))).result,
            "cancelled: changed my mind",
          );
          const spawned = (yield* wf.waitFor(
            (yield* wf.start("spawner", {}, { idempotencyKey: "sp" })).runId,
            status("completed"),
          )).result as ReadonlyArray<string>;
          assert.equal(spawned.length, 2);
          for (const id of spawned)
            assert.equal((yield* wf.waitFor(id, status("completed"))).result, "grown");
          const clash = yield* wf.start("clash", {}, { idempotencyKey: "c" });
          yield* wf.waitFor(clash.runId, status("paused"));
          assert.deepStrictEqual(
            (yield* wf.list()).filter((r) => r.parentRunId === clash.runId),
            [],
          );
        }),
      );
    }),
  ),
);

it.effect(
  "honors step deadline, parallel agent timeouts, linked envs, and offline/human cancels",
  () =>
    runTest(
      Effect.gen(function* () {
        const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
        const [continuation, waiting] = yield* Effect.all([
          Deferred.make<AgentResult>(),
          Deferred.make<void>(),
        ]);
        const settling = yield* settleTurn({
          agent: {
            step: "write",
            turn: { threadId: "thread-1", turnId: "original" },
            startedAt,
            timeoutMs: 60_000,
            owesOutput: false,
            onFailure: "return",
          },
        }).pipe(
          Effect.provideService(
            WorkflowAgents,
            WorkflowAgents.of({
              start: () => Effect.die("already started"),
              result: () =>
                Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(continuation)),
              interrupt: () => Effect.succeed("ended"),
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(waiting);
        yield* TestClock.adjust("2 minutes");
        const end = yield* Fiber.join(settling);
        assert.equal("result" in end ? end.result.ending : undefined, "stopped");

        const { boot, agents } = yield* harness();
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const pair = yield* wf.start("pair", {}, { idempotencyKey: "p" });
            yield* Effect.all([
              agents.started(pair.runId, "left/0"),
              agents.started(pair.runId, "right/0"),
            ]);
            yield* agents.end(pair.runId, "left/0", { reply: "done" });
            agents.refuseStops(3);
            const refused = yield* wf.waitFor(pair.runId, status("paused"));
            assert.equal(agents.interrupted.length, 0);
            const paused = yield* wf.waitFor(
              pair.runId,
              (r) => r.status === "paused" && r.detail !== refused.detail,
            );
            assert.include(paused.detail ?? "", "it was not done after 1m");
            assert.deepStrictEqual(
              (yield* wf.get(pair.runId)).steps.map((s) => [s.name, s.status]).toSorted(),
              [
                ["left", "completed"],
                ["right", "failed"],
              ],
            );

            const envRun = yield* wf.start(
              "fix",
              { project: "/work/app", environment: "env-b" },
              { idempotencyKey: "e1" },
            );
            assert.equal((yield* agents.started(envRun.runId, "write/0")).environment, "env-b");
            yield* agents.end(envRun.runId, "write/0", { output: { branch: "fix/1" } });
            yield* wf.waitFor(envRun.runId, status("waiting"));
            yield* wf.signal(
              { runId: envRun.runId, wait: "merge" },
              { choice: "Merge" },
              { id: "m1" },
            );
            assert.deepInclude(yield* agents.started(envRun.runId, "land/0"), {
              environment: "env-b",
              thread: "thread-3",
            });
            yield* wf.waitFor(envRun.runId, (r) => r.detail === "agent land");
            yield* wf.cancel(envRun.runId, "not needed");
            assert.deepStrictEqual(agents.interrupted.at(-1), {
              threadId: "thread-3",
              environment: "env-b",
              turnId: `${envRun.runId}/land/0`,
            });

            const stopped = yield* wf.start("fix", { project: "p1" }, { idempotencyKey: "x2" });
            yield* agents.started(stopped.runId, "write/0");
            yield* agents.end(stopped.runId, "write/0", {
              ending: "stopped",
              detail: "interrupted",
            });
            assert.include(
              (yield* wf.waitFor(stopped.runId, status("paused"))).detail ?? "",
              "stopped",
            );
            yield* wf.resume(stopped.runId);
            yield* agents.started(stopped.runId, "write/1");
          }),
        );

        let online = true;
        let workerStatus = "idle";
        let deliveredStops = 0;
        const offline = yield* harness(undefined, ({ service }) => ({
          ...service,
          start: (i) =>
            Effect.tap(service.start(i), () => Effect.sync(() => (workerStatus = "working"))),
          interrupt: (turn) =>
            Effect.suspend(() => {
              if (!online)
                return Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
              if (turn.environment !== "env-b" || !turn.turnId?.endsWith("/write/0"))
                return Effect.succeed("ended" as const);
              workerStatus = "stopped";
              deliveredStops++;
              return Effect.succeed("stopped" as const);
            }),
        }));
        yield* offline.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const { runId } = yield* wf.start(
              "fix",
              { project: "p1", environment: "env-b" },
              { idempotencyKey: "offline-cancel" },
            );
            yield* offline.agents.started(runId, "write/0");
            yield* wf.waitFor(runId, (r) => r.detail === "agent write");
            online = false;
            yield* wf.cancel(runId);
            yield* TestClock.adjust("20 minutes");
            online = true;
            yield* wf.sweep;
            yield* wf.sweep;
            assert.deepEqual(
              [
                workerStatus,
                deliveredStops,
                (yield* wf.get(runId)).steps.find((s) => s.name === "write")?.status,
              ],
              ["stopped", 1, "failed"],
            );
          }),
        );
      }),
    ),
);

it.effect("backfills previews, runs interval/daily schedules, and keeps spelling migrations", () =>
  runTest(
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, database } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const store = yield* exposed.store;
          const sql = yield* SqlClient.SqlClient;
          const report = { summary: "Shipped\nwith notes", log: "x".repeat(5_000) };
          for (const runId of ["new", "older"])
            yield* store.runStarted({
              runId,
              workflow: "inbound",
              version: 1,
              engineTag: "inbound@1",
              idempotencyKey: runId,
              input: {},
            });
          yield* store.runEnded("new", "completed", null, report);
          yield* sql`UPDATE workflow_runs SET status = 'completed', ended_at = started_at, result_json = ${JSON.stringify(report)} WHERE run_id = 'older'`;
          assert.deepStrictEqual(
            Option.getOrThrow(yield* Stream.runHead(wf.watch)).runs?.map((r) => r.result),
            [{ summary: "Shipped" }, { summary: "Shipped" }],
          );
          assert.deepStrictEqual((yield* wf.get("older")).run.result, report);
        }).pipe(Effect.provide(database)),
      );

      const nightly = (wf: Workflows.Workflows["Service"]) =>
        Effect.map(wf.list(), (list) => list.filter((r) => r.workflow === "nightly"));
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          ticks.refused = true;
          yield* TestClock.adjust("61 minutes");
          yield* wf.sweep;
          assert.lengthOf(yield* nightly(wf), 0);
          ticks.refused = false;
          yield* wf.sweep;
          yield* wf.sweep;
          const [run] = yield* nightly(wf);
          assert.match(
            String((yield* wf.waitFor(run!.runId, status("completed"))).result),
            /^1970-01-01T01:/,
          );
        }),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          assert.lengthOf(yield* nightly(wf), 2);
        }),
      );
      yield* boot(
        Effect.flatMap(Workflows.Workflows, (wf) => wf.sweep),
        triggered.filter((d) => d.name !== "nightly"),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          assert.lengthOf(yield* nightly(wf), 2);
        }),
      );

      const dailyH = yield* harness();
      const db = <A, E>(q: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
        Effect.flatMap(SqlClient.SqlClient, q).pipe(Effect.provide(dailyH.database));
      const standup = (...w: Parameters<typeof daily>) =>
        [
          workflow(
            "standup",
            { version: 1, payload: Tick, triggers: [daily(...w)] },
            () => Effect.void,
          ),
        ] as never;
      const swept = Effect.flatMap(Workflows.Workflows, (w) => w.sweep).pipe(
        Effect.andThen(
          db((s) => s<{ idempotency_key: string }>`SELECT idempotency_key FROM workflow_runs`),
        ),
        Effect.map((r) => r.map((x) => x.idempotency_key)),
      );
      assert.deepStrictEqual(yield* dailyH.boot(swept, standup("09:00")), []);
      const [first] = yield* db(
        (s) => s<{ trigger_id: string; next_at: string }>`SELECT * FROM workflow_triggers`,
      );
      yield* db((s) => s`UPDATE workflow_triggers SET trigger_id = 'standup/daily:9:00:all'`);
      yield* TestClock.setTime(Date.parse(first!.next_at) + 60_000);
      const key = `trigger:standup/daily:9:00:all:${first!.next_at}`;
      assert.deepStrictEqual(yield* dailyH.boot(swept, standup("09:00")), [key]);
      yield* db((s) => s`UPDATE workflow_triggers SET next_at = ${first!.next_at}`);
      assert.deepStrictEqual(yield* dailyH.boot(swept, standup(" 9:00", { weekdays: [] })), [key]);
      const dayAfter = DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe(first!.next_at), { days: 2 }),
      );
      yield* TestClock.setTime(Date.parse(dayAfter) + 5 * 60_000);
      assert.sameMembers(yield* dailyH.boot(swept, standup("09:00")), [
        key,
        `trigger:standup/daily:9:00:all:${dayAfter}`,
      ]);
    }),
  ),
);

it.effect("triggers issues/PRs safely across cut-offs, skipped pruning, and 600 updated PRs", () =>
  runTest(
    Effect.gen(function* () {
      const { boot, forge } = yield* harness();
      forge.open.push(issueAt("1", "1969-12-31T23:00:00.000Z"));
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          yield* TestClock.adjust("2 minutes");
          forge.open.push(
            { ...issueAt("bad", "1970-01-01T00:00:30.000Z"), title: 5 } as never,
            issueAt("2", "1970-01-01T00:01:00.000Z"),
          );
          yield* wf.sweep;
          yield* TestClock.adjust("2 minutes");
          yield* wf.sweep;
          const [run] = (yield* wf.list()).filter((r) => r.workflow === "triage");
          assert.equal((yield* wf.waitFor(run!.runId, status("completed"))).result, "#2");
          assert.deepStrictEqual(forge.comments, ["2: Looking at Issue 2."]);
          assert.deepStrictEqual(
            (yield* wf.get(run!.runId)).references.map(({ kind, steps, origin }) => ({
              kind,
              steps,
              origin,
            })),
            [{ kind: "issue", steps: ["thank"], origin: "trigger" }],
          );

          const landRun = yield* wf.start(
            "land",
            { url: forge.pullRequest.url },
            { idempotencyKey: "pr-7" },
          );
          yield* wf.waitFor(landRun.runId, status("waiting"));
          forge.pullRequest.checks[0]!.status = "success";
          yield* TestClock.adjust("2 minutes");
          yield* wf.sweep;
          assert.equal((yield* wf.waitFor(landRun.runId, status("completed"))).result, "passing");
        }),
      );

      const prReview = workflow(
        "review",
        {
          version: 1,
          payload: PullRequest,
          returns: Schema.Number,
          triggers: [pullRequests.opened({ project: PROJECT })],
        },
        (p) => Effect.succeed(p.number),
      );
      const prH = yield* harness();
      yield* prH.boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          const baseMs = DateTime.toEpochMillis(yield* DateTime.now);
          const isoAt = (offsetMs: number) =>
            DateTime.formatIso(DateTime.makeUnsafe(baseMs + offsetMs));
          yield* TestClock.adjust("2 minutes");
          prH.forge.openPullRequests.push(
            pullRequestAt(1000, isoAt(60_000), isoAt(60_000)),
            pullRequestAt(2000, isoAt(105_000), isoAt(105_000)),
            decodePullRequest({
              ...pullRequestAt(3000, "1969-12-01T00:00:00.000Z", "1969-12-01T00:00:00.000Z"),
              provider: "gitlab",
              host: "gitlab.com",
              repository: "me/docs",
              url: "https://gitlab.com/me/docs/-/merge_requests/3000",
            }),
            ...Array.from({ length: 600 }, (_, i) =>
              pullRequestAt(i + 1, "1969-12-01T00:00:00.000Z", isoAt(90_000)),
            ),
          );
          yield* wf.sweep;
          yield* TestClock.adjust("2 minutes");
          yield* wf.sweep;
          const results = yield* Effect.forEach(yield* wf.list(), (r) =>
            Effect.map(wf.waitFor(r.runId, status("completed")), (d) => d.result),
          );
          assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
        }),
        [prReview],
      );

      const skipDef = workflow(
        "skip-issue",
        { version: 1, payload: Issue, triggers: [issues.opened({ project: PROJECT })] },
        (i) =>
          Effect.andThen(
            step("comment", { returns: Schema.Void }, issues.comment(i, "Checking.")),
            skip("no work"),
          ),
      );
      const skipH = yield* harness();
      yield* Effect.gen(function* () {
        let skipTime = "";
        yield* skipH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            yield* wf.sweep;
            skipTime = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 60 }));
            skipH.forge.open.push(issueAt("1", skipTime));
            yield* TestClock.adjust("2 minutes");
            yield* wf.sweep;
            yield* wf.waitFor((yield* wf.list())[0]!.runId, status("skipped"));
            skipH.forge.open.length = 0;
            yield* TestClock.adjust("2 hours");
            yield* wf.sweep;
            assert.lengthOf(yield* wf.list(), 0);
          }),
          [skipDef],
        );
        skipH.forge.open.push(issueAt("1", skipTime), issueAt("2", skipTime));
        yield* skipH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            yield* wf.sweep;
            assert.lengthOf(yield* wf.list(), 1);
            assert.deepStrictEqual(skipH.forge.comments, ["1: Checking.", "2: Checking."]);
          }),
          [skipDef],
        );
      }).pipe(
        Effect.provide(
          ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
        ),
      );
    }),
  ),
);

it.effect("recovers cut-off issue starts and cleans up runs cancelled during hand-off", () =>
  runTest(
    Effect.gen(function* () {
      let cutOff = true;
      const issueH = yield* harness(
        storeWithCutOffStart((run) =>
          run.workflow === "triage" && cutOff ? ((cutOff = false), true) : false,
        ),
      );
      const trigger = triage.triggers.find((t) => t.kind === "issues");
      if (trigger?.kind !== "issues") throw new Error("triage watches issues");
      yield* issueH.boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* issueH.clock.close;
          yield* wf.sweep;
          const issue = issueAt("1", DateTime.formatIso(yield* DateTime.now));
          issueH.forge.open.push(issue);
          yield* Effect.exit(
            wf.start("triage", issue, {
              idempotencyKey: `trigger:triage/${trigger.id}:${issue.url}`,
            }),
          );
          yield* issueH.clock.open;
        }),
        [triage],
      );
      yield* issueH.boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.sweep;
          yield* wf.waitFor((yield* wf.list())[0]!.runId, status("completed"));
        }),
        [triage],
      );

      const events: Array<string> = [];
      const made = workflow(
        "made",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () => Effect.sync(() => events.push("removed")),
        },
        () =>
          Effect.andThen(
            step(
              "make",
              { returns: Schema.Void },
              Effect.asVoid(Effect.sync(() => events.push("made"))),
            ),
            wait("hold", { returns: Schema.Null }),
          ),
      );
      let cutMade = true;
      let gateMode: "off" | "armed" | "held" = "off";
      const [handing, release] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>()]);
      const handoffH = yield* harness(
        Layer.effect(
          WorkflowStore.WorkflowStore,
          Effect.map(WorkflowStore.make, (real) => ({
            ...real,
            runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
              Effect.tap(real.runStarted(run), () =>
                cutMade ? ((cutMade = false), Effect.die("cut")) : Effect.void,
              ),
            run: (id: string) =>
              gateMode === "armed"
                ? ((gateMode = "held"),
                  Effect.andThen(
                    Effect.andThen(Deferred.succeed(handing, undefined), Deferred.await(release)),
                    real.run(id),
                  ))
                : real.run(id),
          })),
        ),
      );
      const runId = yield* handoffH.boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* Effect.exit(wf.start("made", {}, { idempotencyKey: "made" }));
          return (yield* wf.list())[0]!.runId;
        }),
        [made],
      );
      gateMode = "armed";
      yield* handoffH.boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* Deferred.await(handing);
          const cancelled = yield* Effect.forkChild(wf.cancel(runId), { startImmediately: true });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(cancelled);
          yield* wf.watch.pipe(
            Stream.mapEffect(() => wf.get(runId)),
            Stream.filter((r) =>
              r.steps.some((s) => s.name === "onEnd" && s.status === "completed"),
            ),
            Stream.runHead,
          );
          expect(events.at(-1)).toBe("removed");
        }),
        [made],
      );
    }),
  ),
);

it.effect("authenticates, deduplicates, persists, and rate-limits webhook deliveries", () =>
  runTest(
    Effect.gen(function* () {
      const { boot, clock } = yield* harness();
      const token = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const [hook] = yield* wf.hooks;
          const [hookId, tok] = hookCreds(hook!);
          const deliver = (body: string, headers: Record<string, string>, withToken = tok) =>
            wf.deliver({
              hookId,
              token: withToken,
              request: { method: "POST", headers, query: "", body },
            });
          assert.isTrue(Option.isNone(yield* deliver("hello", { "x-delivery": "d1" }, "bad")));
          const first = Option.getOrThrow(yield* deliver("hello", { "x-delivery": "d1" }));
          assert.deepStrictEqual(
            Option.getOrThrow(yield* deliver("hello", { "x-delivery": "d1" })),
            first,
          );
          assert.equal((yield* wf.waitFor(first.runId, status("completed"))).result, "hello");
          assert.equal(
            (yield* wf.waitFor(
              Option.getOrThrow(yield* deliver("ping", { "x-delivery": "d2" })).runId,
              status("skipped"),
            )).detail,
            "only a ping",
          );
          const gh = Option.getOrThrow(yield* deliver("{}", { "x-github-delivery": "g1" }));
          assert.deepStrictEqual(
            Option.getOrThrow(yield* deliver("{}", { "x-github-delivery": "g1" })),
            gh,
          );
          assert.equal(
            (yield* deliver("not json", {}).pipe(Effect.flip))._tag,
            "WorkflowInputError",
          );
          yield* TestClock.adjust("1 minute");
          yield* clock.close;
          const rateFirst = Option.getOrThrow(yield* deliver("hi", { "x-delivery": "r0" }));
          for (let i = 1; i < 60; i++) yield* deliver("hi", { "x-delivery": `r${i}` });
          assert.equal(
            (yield* deliver("hi", { "x-delivery": "r60" }).pipe(Effect.flip))._tag,
            "WorkflowHookBusyError",
          );
          assert.deepStrictEqual(
            Option.getOrThrow(yield* deliver("hi", { "x-delivery": "r0" })),
            rateFirst,
          );
          yield* TestClock.adjust("1 minute");
          assert.isTrue(Option.isSome(yield* deliver("hi", { "x-delivery": "r60" })));
          yield* clock.open;
          return tok;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          assert.isTrue((yield* (yield* Workflows.Workflows).hooks)[0]?.path.endsWith(`/${token}`));
        }),
      );
    }),
  ),
);

it.effect(
  "supports step run queries, signalAll, withdraw, tag/subject filters past 500, and sender stamping",
  () =>
    runTest(
      Effect.gen(function* () {
        const exposed = exposedStore();
        const { boot, agents, database, clock } = yield* harness(exposed.layer);
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const keeper = Effect.fn(function* (
              act: "look" | "page" | "open" | "dismiss" | "leave",
            ) {
              return yield* wf.waitFor(
                (yield* wf.start("keeper", { act }, { idempotencyKey: act })).runId,
                status("completed", "paused"),
              );
            });
            const [one, two, three] = yield* Effect.all([
              wf.start("gate", { gate: "north" }, { idempotencyKey: "visit/1" }),
              wf.start("gate", { gate: "north" }, { idempotencyKey: "visit/2" }),
              wf.start("gate", { gate: "south" }, { idempotencyKey: "visit/3" }),
            ]);
            for (const r of [one, two, three]) yield* wf.waitFor(r.runId, status("waiting"));
            assert.deepStrictEqual((yield* keeper("page")).result, {
              pages: 2,
              keys: ["visit/1", "visit/2", "visit/3"],
            });
            assert.equal((yield* keeper("open")).result, 2);
            for (const r of [one, two])
              assert.equal((yield* wf.waitFor(r.runId, status("completed"))).result, "go on");
            assert.equal((yield* wf.get(three.runId)).run.status, "waiting");
            yield* keeper("dismiss");
            assert.equal((yield* wf.get(three.runId)).run.status, "cancelled");
            assert.include((yield* keeper("leave")).detail ?? "", "cannot cancel itself");

            const wanting = yield* wf.start("wanting", {}, { idempotencyKey: "w1" });
            yield* wf.waitFor(wanting.runId, (r) => r.detail === "wanted");
            const wd = yield* wf.start(
              "withdrawer",
              { run: wanting.runId, name: "wanted" },
              { idempotencyKey: "wd1" },
            );
            assert.equal((yield* wf.waitFor(wd.runId, status("completed"))).result, "withdrawn");
            yield* wf.waitFor(wanting.runId, (r) => r.detail === "again");
            assert.deepEqual(
              [
                yield* wf.withdraw(wanting.runId, "again", { by: "che CLI" }),
                yield* wf.withdraw(wanting.runId, "again", { by: "che CLI" }),
              ],
              ["withdrawn", "not_open"],
            );
            assert.equal((yield* wf.waitFor(wanting.runId, status("completed"))).result, "never");

            const tagged = yield* wf.start("sorter", { tags: ["pr"] }, { idempotencyKey: "kept" });
            yield* wf.waitFor(tagged.runId, status("waiting"));
            yield* Effect.flatMap(
              SqlClient.SqlClient,
              (sql) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title, status, pauses, started_at, updated_at, ended_at, held, tags_json)
        SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped', 0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', 0, tags_json
        FROM n, workflow_runs WHERE run_id = ${tagged.runId}
      `,
            ).pipe(Effect.provide(database));
            assert.include(
              (yield* wf.list({ tag: "pr" })).map((r) => r.runId),
              tagged.runId,
            );

            const desc = yield* wf.start("described", {}, { idempotencyKey: "d" });
            yield* wf.waitFor(desc.runId, status("waiting"));
            yield* Effect.flip(wf.answer(desc.runId, "wanted", { choice: "No", reason: "  " }));
            const before = yield* DateTime.now;
            yield* wf.signal(
              { runId: desc.runId, wait: "wanted" },
              { choice: "No", reason: "Out of scope", ...claimed },
              { id: "d0", answeredBy: "che workflow signal" },
            );
            const after = yield* DateTime.now;
            const { answeredAt, ...answer } = (yield* wf.waitFor(desc.runId, status("completed")))
              .result as { readonly answeredAt: string };
            assert.deepStrictEqual(answer, {
              choice: "No",
              reason: "Out of scope",
              answeredBy: "che workflow signal",
            });
            assert.isTrue(stampedBetween(answeredAt, before, after));

            const earlyNamed = yield* wf.start(
              "fix",
              { project: "p1" },
              { idempotencyKey: "named" },
            );
            yield* agents.started(earlyNamed.runId, "write/0");
            const eBefore = yield* DateTime.now;
            assert.equal(
              yield* wf.signal(
                { runId: earlyNamed.runId, wait: "merge" },
                { choice: "Merge", ...claimed },
                { id: "early-named", answeredBy: "che workflow signal" },
              ),
              "buffered",
            );
            const eAfter = yield* DateTime.now;
            yield* TestClock.adjust("1 hour");
            yield* agents.end(earlyNamed.runId, "write/0", { output: { branch: "fix/1" } });
            yield* agents.started(earlyNamed.runId, "land/0");
            const { answeredAt: eAt, ...eAns } = mergeAnswer(
              (yield* wf.get(earlyNamed.runId)).steps,
            );
            assert.isTrue(stampedBetween(eAt, eBefore, eAfter));
            assert.deepStrictEqual(eAns, { choice: "Merge", answeredBy: "che workflow signal" });

            const store = yield* exposed.store;
            const url = "https://github.com/acme/app/issues/412";
            const issue = {
              projectId: "p1",
              tracker: "github",
              host: "github.com",
              scope: "acme/app",
              key: "412",
              url,
            };
            yield* clock.close;
            const target = yield* wf.start(
              "about",
              { subjects: [issue, { threadId: "thread-1" }] },
              { idempotencyKey: "target" },
            );
            yield* wf.waitFor(target.runId, status("waiting"));
            for (let n = 0; n < 500; n++) {
              yield* store.runStarted({
                runId: `other-${n}`,
                workflow: "about",
                version: 1,
                engineTag: "about@1",
                idempotencyKey: `other-${n}`,
                input: { subjects: [] },
              });
              yield* store.runEnded(`other-${n}`, "completed", null, null);
            }
            yield* clock.open;
            assert.deepStrictEqual(
              (yield* wf.about({ subject: url })).runs.map((r) => r.runId),
              [target.runId],
            );
            assert.deepStrictEqual(
              (yield* wf.list({ subject: "thread-1" })).map((r) => r.runId),
              [target.runId],
            );
          }),
        );
      }),
    ),
);

it.effect(
  "handles agent.try fallbacks for failed, unreadable, timed-out, racing, and silent turns",
  () =>
    runTest(
      Effect.gen(function* () {
        const { boot, agents } = yield* harness();
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const died = yield* wf.start("fallback", { project: "p1" }, { idempotencyKey: "d" });
            for (const k of ["first/0", "first/1"]) {
              yield* agents.started(died.runId, k);
              yield* agents.end(died.runId, k, { ending: "failed", detail: "failed" });
            }
            yield* agents.started(died.runId, "second/0");
            yield* agents.end(died.runId, "second/0", { output: { head: "abc" } });
            assert.equal(
              (yield* wf.waitFor(died.runId, status("completed", "paused"))).result,
              "abc",
            );

            const stopsBefore = agents.interrupted.length;
            agents.refuseStops(3);
            agents.unreadableResult("first/0");
            const unread = yield* wf.start("fallback", { project: "p1" }, { idempotencyKey: "u" });
            yield* agents.started(unread.runId, "second/0");
            assert.equal(agents.interrupted.length, stopsBefore);
            yield* agents.end(unread.runId, "second/0", { output: { head: "jkl" } });
            assert.equal(
              (yield* wf.waitFor(unread.runId, status("completed", "paused"))).result,
              "jkl",
            );

            agents.refuseStops(1);
            const late = yield* wf.start(
              "fallback",
              { project: "p1", timeout: "1 minute" },
              { idempotencyKey: "l" },
            );
            yield* agents.started(late.runId, "second/0");
            yield* agents.end(late.runId, "second/0", { output: { head: "mno" } });
            assert.equal(
              (yield* wf.waitFor(late.runId, status("completed", "paused"))).result,
              "mno",
            );

            agents.unansweredResult("first/0");
            const race = yield* wf.start(
              "fallback",
              { project: "p1", timeout: "1 minute" },
              { idempotencyKey: "m" },
            );
            yield* agents.started(race.runId, "first/0");
            yield* agents.end(race.runId, "first/0", { output: { head: "pqr" } });
            yield* agents.end(race.runId, "second/0", { output: { head: "unused" } });
            assert.equal(
              (yield* wf.waitFor(race.runId, status("completed", "paused"))).result,
              "pqr",
            );

            const silent = yield* wf.start("fallback", { project: "p1" }, { idempotencyKey: "q" });
            for (const k of ["first/0", "first/0/correct/0", "first/0/correct/1"]) {
              yield* agents.started(silent.runId, k);
              yield* agents.end(silent.runId, k, {});
            }
            yield* agents.end(silent.runId, "first/1", { output: { head: "twice" } });
            yield* agents.end(silent.runId, "second/0", { output: { head: "vwx" } });
            assert.equal(
              (yield* wf.waitFor(silent.runId, status("completed", "paused"))).result,
              "vwx",
            );
          }),
        );
      }),
    ),
);

it.effect(
  "enforces pools, concurrency: 1, onEnd hold, caught release, pause requeue, and restart grant",
  () =>
    runTest(
      Effect.gen(function* () {
        entered.length = 0;
        const { boot, database, clock } = yield* harness();
        const holding = (detail: string) => (run: WorkflowRun) =>
          run.status === "waiting" && run.detail === detail;
        const places = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              readonly state: string;
              readonly n: number | bigint;
            }>`SELECT state, COUNT(*) AS n FROM workflow_pool_places GROUP BY state ORDER BY state`,
        ).pipe(
          Effect.map((r) => r.map((x) => `${x.state} ${Number(x.n)}`)),
          Effect.provide(database),
        );
        const ids = yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const ids: Array<string> = [];
            for (let n = 0; n < 4; n++) {
              const { runId } = yield* wf.start(
                "pooled",
                { id: `k${n}` },
                { idempotencyKey: `k${n}` },
              );
              yield* wf.waitFor(runId, status("waiting"));
              ids.push(runId);
            }
            assert.deepStrictEqual(
              [entered, yield* places],
              [
                ["k0", "k1"],
                ["held 2", "queued 2"],
              ],
            );
            yield* clock.close;
            yield* wf.signal({ runId: ids[0]!, wait: "done" }, null, { id: "done-0" });
            yield* wf.waitFor(ids[2]!, holding("done"));
            yield* wf.cancel(ids[1]!, "not needed");
            yield* wf.waitFor(ids[3]!, holding("done"));
            yield* clock.open;
            return ids;
          }),
        );
        yield* boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            yield* wf.sweep;
            assert.deepStrictEqual(yield* places, ["held 2"]);
            for (const id of ids.slice(2))
              yield* wf.signal({ runId: id, wait: "done" }, null, { id: `end-${id}` });
          }),
        );

        entered.length = 0;
        const gate = yield* Deferred.make<void>();
        cleanupGate.open = Deferred.await(gate);
        const soloH = yield* harness();
        yield* soloH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const first = yield* wf.start("soloEnd", { id: "a" }, { idempotencyKey: "a" });
            yield* wf.waitFor(first.runId, holding("done"));
            yield* wf.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
            yield* wf.waitFor(first.runId, status("running"));
            const second = yield* wf.start("soloEnd", { id: "b" }, { idempotencyKey: "b" });
            yield* wf.waitFor(second.runId, holding("queue soloEnd"));
            assert.equal(
              (yield* wf
                .signal({ runId: second.runId, wait: `${PLACE}soloEnd` }, null, { id: "jump" })
                .pipe(Effect.flip))._tag,
              "WorkflowInputError",
            );
            yield* Deferred.succeed(gate, undefined);
            yield* wf.waitFor(second.runId, holding("done"));
            assert.deepStrictEqual(entered, ["a", "end:a", "b"]);
          }),
        );

        entered.length = 0;
        const caughtH = yield* harness();
        yield* caughtH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const a = yield* wf.start("caught", { id: "a" }, { idempotencyKey: "a" });
            yield* wf.waitFor(a.runId, holding("done"));
            const b = yield* wf.start("caught", { id: "b" }, { idempotencyKey: "b" });
            yield* wf.waitFor(b.runId, holding("done"));
            assert.deepStrictEqual(entered, ["a", "b"]);
          }),
        );

        entered.length = 0;
        lockFailures.left = 1;
        const locked = pooled.find((d) => d.name === "locked")!;
        const registered = [{ ...locked, resumeAfter: [] }];
        const grantH = yield* harness();
        const { first, second } = yield* grantH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            const first = yield* wf.start("locked", { id: "a" }, { idempotencyKey: "a" });
            yield* wf.waitFor(first.runId, status("paused"));
            const second = yield* wf.start("locked", { id: "b" }, { idempotencyKey: "b" });
            yield* wf.waitFor(second.runId, holding("done"));
            yield* wf.resume(first.runId);
            yield* wf.waitFor(first.runId, holding("queue q"));
            return { first, second };
          }),
          registered,
        );
        yield* Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          yield* store.runEnded(second.runId, "completed", null, null);
          assert.deepStrictEqual(
            (yield* store.placesGiven).map((p) => [p.run_id, p.state]),
            [[first.runId, "returning"]],
          );
        }).pipe(
          Effect.provide(WorkflowStore.layer.pipe(Layer.provide(grantH.database))),
          Effect.scoped,
        );
        yield* grantH.boot(
          Effect.gen(function* () {
            const wf = yield* Workflows.Workflows;
            assert.equal(
              (yield* wf.waitFor(first.runId, (r) => r.status === "paused" || r.detail === "done"))
                .detail,
              "done",
            );
          }),
          registered,
        );
      }),
    ),
);

it.effect("a run cancelled while its start is in flight never journals or executes a step", () =>
  runTest(
    Effect.gen(function* () {
      const executed = yield* Ref.make(0);
      const [written, gate] = yield* Effect.all([Deferred.make<string>(), Deferred.make<void>()]);
      let gated = false;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            runStarted: (run) =>
              Effect.tap(real.runStarted(run), () =>
                gated
                  ? Effect.void
                  : ((gated = true),
                    Effect.andThen(Deferred.succeed(written, run.runId), Deferred.await(gate))),
              ),
          }),
        ),
      );
      const effects = workflow("effects", { version: 1, payload: Schema.Struct({}) }, () =>
        step(
          "act",
          { returns: Schema.Void, ...once },
          Ref.update(executed, (n) => n + 1),
        ),
      );
      const { boot, database } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const starting = yield* Effect.forkChild(
            wf.start("effects", {}, { idempotencyKey: "e1" }),
          );
          const runId = yield* Deferred.await(written);
          yield* wf.cancel(runId, "not wanted");
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(starting);
          const journal = yield* Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql<{
                readonly n: number | bigint;
              }>`SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}`,
          ).pipe(Effect.provide(database));
          assert.deepEqual([Number(journal[0]?.n ?? 0), yield* Ref.get(executed)], [0, 0]);
        }),
        [effects],
      );
    }),
  ),
);

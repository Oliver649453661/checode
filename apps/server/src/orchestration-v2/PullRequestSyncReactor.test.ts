import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
  type OrchestrationProjectShell,
  type OrchestrationV2Command as OrchestrationCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2Run,
  type PullRequestRef,
  type PullRequestStack,
  type PullRequestSummary,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import { type PullRequestTestThread } from "./testkit/pullRequestFixtures.ts";

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("sync-project");
type SyncCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.pull-request-link.sync" }
>;
type LinkCommand = Extract<OrchestrationCommand, { readonly type: "thread.pull-request.link" }>;
type ChecksReopenCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.pull-request-watch.checks-reopen" }
>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

const makeProject = (id: ProjectId = PROJECT_ID): OrchestrationProjectShell => ({
  id,
  title: `Project ${id}`,
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: NOW,
});

const makeThread = (
  id: string,
  overrides: Partial<PullRequestTestThread> = {},
): PullRequestTestThread => ({
  id: ThreadId.make(id),
  projectId: PROJECT_ID,
  title: id,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  pullRequests: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  ...overrides,
});

const makeLink = (
  number: number,
  snapshot: Partial<ThreadPullRequestSnapshot> | null = null,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual",
  linkedAt: "2026-08-10T00:00:00.000Z",
  snapshot:
    snapshot === null
      ? null
      : {
          state: "open",
          title: "Pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: "2026-08-27T00:00:00.000Z",
          syncedAt: "2026-08-27T00:00:00.000Z",
          ...snapshot,
        },
  stack: null,
  ...overrides,
});

interface TestShellSnapshot {
  readonly snapshotSequence: number;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: ReadonlyArray<PullRequestTestThread>;
  readonly updatedAt: string;
}

const makeSnapshot = (
  threads: ReadonlyArray<PullRequestTestThread>,
  snapshotSequence = 1,
): TestShellSnapshot => ({
  snapshotSequence,
  projects: [makeProject()],
  threads,
  updatedAt: NOW,
});

const makeSummary = (
  input: PullRequestRef,
  overrides: Partial<PullRequestSummary> = {},
): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("github"),
  projectId: input.projectId,
  repository: input.repository,
  number: input.number,
  title: "Pull request",
  url: `https://github.com/${input.repository}/pull/${input.number}`,
  state: "open",
  headBranch: "feature",
  baseBranch: "main",
  updatedAt: "2026-08-27T00:00:00.000Z",
  ...overrides,
});

interface HarnessOptions {
  readonly invalidate?: PullRequestService.PullRequestService["Service"]["invalidate"];
  readonly snapshot: TestShellSnapshot;
  readonly summary?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestSummary, PullRequestService.PullRequestError>;
  readonly stack?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestStack | null, PullRequestOperationError>;
}

const makeHarness = Effect.fn("makePullRequestSyncHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReads = yield* Queue.unbounded<void>();
  const syncCommands = yield* Ref.make<ReadonlyArray<SyncCommand>>([]);
  const linkCommands = yield* Ref.make<ReadonlyArray<LinkCommand>>([]);
  const reopenCommands = yield* Queue.unbounded<ChecksReopenCommand>();
  const summaryCalls = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const stackCalls = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const stateChanges = yield* Queue.unbounded<ThreadPullRequestKey>();

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type === "thread.pull-request-link.sync") {
      return Ref.update(syncCommands, (recorded) => [...recorded, command]).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    if (command.type === "thread.pull-request.link") {
      return Ref.update(linkCommands, (recorded) => [...recorded, command]).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      return Queue.offer(reopenCommands, command).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    return Effect.die(new Error(`Unexpected command: ${command.type}`));
  };

  const layerDependencies = Layer.mergeAll(
    Layer.mock(PullRequestService.PullRequestService)({
      withSharedProjectReads: (effect) => effect,
      batchesReads: () => Effect.succeed(true),
      summary: (input, readOptions) =>
        Effect.gen(function* () {
          assert.strictEqual(readOptions?.recoverTransientFailure, false);
          yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
          return yield* options.summary?.(input) ?? Effect.succeed(makeSummary(input));
        }),
      stack: (input, readOptions) =>
        Effect.gen(function* () {
          assert.strictEqual(readOptions?.includeDetails, false);
          yield* Ref.update(stackCalls, (calls) => [...calls, input]);
          return yield* options.stack?.(input) ?? Effect.succeed(null);
        }),
      invalidate: options.invalidate ?? (() => Effect.void),
      subscribeStateChanges: Effect.succeed(Stream.fromQueue(stateChanges)),
    }),
    Layer.mock(GitManager.GitManager)({
      subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (threadId) =>
        Queue.offer(snapshotReads, undefined).pipe(
          Effect.andThen(Ref.get(snapshots)),
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) =>
                  (threadId === undefined || thread.id === threadId) &&
                  thread.archivedAt === null &&
                  thread.pullRequests.length > 0,
              )
              .map((thread) => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: thread.id,
                },
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt === null ? null : DateTime.makeUnsafe(thread.settledAt),
                pullRequests: thread.pullRequests,
              })),
          ),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getShellSnapshot: () => Effect.die(new Error("pull request sync must not read the shell")),
      dispatch,
      streamDomainEvents: Stream.fromQueue(domainEvents),
    }),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );

  return {
    activation,
    snapshots,
    snapshotReads,
    syncCommands,
    linkCommands,
    reopenCommands,
    summaryCalls,
    stackCalls,
    domainEvents,
    stateChanges,
    layer: PullRequestSyncReactor.layer.pipe(Layer.provide(layerDependencies)),
  };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const startAndSweep = Effect.fn("startPullRequestSyncHarness")(function* (fixture: Harness) {
  const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
  yield* reactor.start();
  yield* Deferred.succeed(fixture.activation, undefined);
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
  return reactor;
});

const sweepAgain = Effect.fn("sweepPullRequestSyncHarness")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
) {
  yield* TestClock.adjust("1 minute");
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
});

const sweepFor = Effect.fn("sweepPullRequestSyncHarnessFor")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
  minutes: number,
) {
  for (let minute = 0; minute < minutes; minute++) yield* sweepAgain(fixture, reactor);
});

const failingGitLabLink = makeLink(13, null, {
  host: "gitlab.com",
  url: "https://gitlab.com/owner/repository/-/merge_requests/13",
});
const gitLabCliFailure = new PullRequestOperationError({
  operation: "summary",
  detail: "GitLab CLI command failed",
});

const runUpdated = (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
): OrchestrationV2DomainEvent => {
  const runId = RunId.make(`run:${threadId}:1`);
  const at = DateTime.makeUnsafe(NOW);
  return {
    type: "run.updated",
    id: EventId.make(`event:${threadId}:${status}`),
    threadId,
    runId,
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}:1`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
};

const commandRan = (
  threadId: ThreadId,
  input: string,
  output?: string,
  name = "command",
): OrchestrationV2DomainEvent => {
  const runId = RunId.make(`run:${threadId}:1`);
  const at = DateTime.makeUnsafe(NOW);
  return {
    type: "turn-item.updated",
    id: EventId.make(`event:${threadId}:${name}`),
    threadId,
    runId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`item:${threadId}:${name}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "command_execution",
      input,
      ...(output === undefined ? {} : { output }),
    },
  };
};

const applySync = (snapshot: TestShellSnapshot, commands: ReadonlyArray<SyncCommand>) => ({
  ...snapshot,
  snapshotSequence: snapshot.snapshotSequence + 1,
  threads: snapshot.threads.map((thread) => ({
    ...thread,
    pullRequests: thread.pullRequests.map((link) => {
      const command = commands.findLast(
        (candidate) => candidate.threadId === thread.id && candidate.number === link.number,
      );
      return command === undefined
        ? link
        : { ...link, snapshot: command.snapshot, stack: command.stack };
    }),
  })),
});

const MERGING_THREAD = ThreadId.make("merging");
const mergingSnapshot = () =>
  makeSnapshot([makeThread(MERGING_THREAD, { pullRequests: [makeLink(7, { state: "open" })] })]);

const linksFrom = Effect.fn("linksFrom")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  yield* Ref.set(fixture.linkCommands, []);
  yield* Queue.offerAll(fixture.domainEvents, [
    ...events,
    commandRan(MERGING_THREAD, "gh pr merge 7", undefined, "merge"),
  ]);
  yield* Queue.take(fixture.snapshotReads);
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
  return yield* Ref.get(fixture.linkCommands);
});

describe("PullRequestSyncReactor", () => {
  it.effect("deduplicates shared PR reads across threads and skips unchanged snapshots", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", { pullRequests: [makeLink(42)] }),
          makeThread("two", {
            pullRequests: [makeLink(42, null, { repository: "Owner/Repository" })],
          }),
        ]),
        summary: (input) =>
          Effect.succeed(makeSummary(input, { title: "Ship it", isDraft: true, updatedAt: NOW })),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        const firstSweep = yield* Ref.get(fixture.syncCommands);
        assert.sameMembers(
          firstSweep.map((command) => command.threadId),
          [ThreadId.make("one"), ThreadId.make("two")],
        );
        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, firstSweep));
        yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).length, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps known mergeability while the host recomputes it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const answers = yield* Ref.make<ReadonlyArray<"unknown" | "mergeable">>([
        "unknown",
        "mergeable",
      ]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", { pullRequests: [makeLink(42, { mergeability: "conflicting" })] }),
        ]),
        summary: (input) =>
          Ref.modify(answers, ([next = "mergeable", ...rest]) => [
            makeSummary(input, { mergeability: next }),
            rest,
          ]),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.deepStrictEqual(yield* Ref.get(fixture.syncCommands), []);
        yield* TestClock.adjust("5 minutes");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => command.snapshot.mergeability),
          ["mergeable"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops polling merged links until requested and handles live state changes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
      const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged", {
            pullRequests: [makeLink(1, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" })],
          }),
          makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] }),
        ]),
        summary: (input) =>
          Ref.get(state).pipe(
            Effect.map((current) =>
              makeSummary(input, current === "merged" ? { state: current, mergedAt: NOW } : {}),
            ),
          ),
        invalidate: ({ reference }) =>
          Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
          [7],
        );

        yield* Ref.set(state, "merged");
        yield* Queue.offer(fixture.stateChanges, {
          host: "github.com",
          repository: "owner/repository",
          number: 7,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* Ref.get(invalidated), [7]);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).at(-1)?.snapshot.state, "merged");

        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/repository",
          number: 1,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).at(-1)?.number, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("preserves a refresh requested while an older host read is in flight", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        summary: (input) =>
          Effect.gen(function* () {
            calls += 1;
            if (calls === 1) {
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(release);
            }
            return makeSummary(input, { state: calls === 1 ? "closed" : "open" });
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([
            makeThread("closed", { pullRequests: [makeLink(2, { state: "closed" })] }),
          ]),
        );
        const key = { host: "github.com", repository: "owner/repository", number: 2 };
        yield* reactor.requestSync(key);
        yield* Deferred.await(reading);
        yield* reactor.requestSync(key);
        yield* Deferred.succeed(release, undefined);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).at(-1)?.snapshot.state, "open");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads a settled thread's links once when it settles, then until unsettled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("settled", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [
              makeLink(5, { state: "open" }),
              makeLink(6, { state: "closed" }),
              makeLink(7),
            ],
          }),
        ]),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);
        const threadId = ThreadId.make("settled");
        const at = DateTime.makeUnsafe(NOW);
        yield* Queue.offer(fixture.domainEvents, {
          type: "thread.settled",
          id: EventId.make("event:settled"),
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: PROJECT_ID,
            title: "settled",
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: "settled",
            settledAt: at,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.getAndSet(fixture.summaryCalls, [])).map((call) => call.number).toSorted(),
          [5, 6],
        );
        yield* sweepFor(fixture, reactor, 15);
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);
        yield* Ref.update(fixture.snapshots, (snapshot) => ({
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            settledOverride: null,
            settledAt: null,
          })),
        }));
        yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number).toSorted(),
          [5, 6, 7],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("auto-links missing native stack layers on active threads only", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const stack: PullRequestStack = {
        id: "stack-1",
        number: 42,
        url: "https://github.com/owner/repository/stack/1",
        base: "main",
        layers: [
          { number: 41, headBranch: "layer-1", state: "merged" },
          { number: 42, headBranch: "layer-2", state: "open" },
          { number: 43, headBranch: "layer-3", state: "open" },
        ],
      };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", {
            pullRequests: [
              makeLink(42),
              makeLink(41, { state: "merged" }, { source: "stack-dismissed" }),
            ],
          }),
          makeThread("settled", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [makeLink(42)],
          }),
        ]),
        stack: () => Effect.succeed(stack),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.linkCommands)).map(({ commandId: _, ...rest }) => rest),
          [
            {
              type: "thread.pull-request.link",
              threadId: ThreadId.make("one"),
              host: "github.com",
              repository: "owner/repository",
              number: 43,
              url: "https://github.com/owner/repository/pull/43",
              source: "stack",
            },
          ],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("isolates host failures, backs off failing reads, and honors manual refresh", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const failing = yield* Ref.make(true);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("failing", { pullRequests: [failingGitLabLink] }),
          makeThread("fine", { pullRequests: [makeLink(8)] }),
        ]),
        summary: (input) =>
          input.number === 13
            ? Ref.get(failing).pipe(
                Effect.flatMap((fails) =>
                  fails ? Effect.fail(gitLabCliFailure) : Effect.succeed(makeSummary(input)),
                ),
              )
            : Effect.succeed(makeSummary(input)),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => command.number),
          [8],
        );
        const readMinutes = [0];
        const sweepMinutes = Effect.fnUntraced(function* (from: number, to: number) {
          for (let minute = from; minute <= to; minute++) {
            const before = (yield* Ref.get(fixture.summaryCalls)).filter(
              (call) => call.number === 13,
            ).length;
            yield* sweepAgain(fixture, reactor);
            const after = (yield* Ref.get(fixture.summaryCalls)).filter(
              (call) => call.number === 13,
            ).length;
            if (after > before) readMinutes.push(minute);
          }
        });
        yield* sweepMinutes(1, 30);
        assert.deepStrictEqual(readMinutes, [0, 1, 3, 7, 15, 30]);

        const beforeRefresh = (yield* Ref.get(fixture.summaryCalls)).length;
        yield* reactor.requestSync(failingGitLabLink);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, beforeRefresh + 1);

        yield* Ref.set(failing, false);
        yield* sweepFor(fixture, reactor, 15);
        yield* Ref.set(failing, true);
        readMinutes.length = 0;
        yield* sweepMinutes(46, 48);
        assert.deepStrictEqual(readMinutes, [46, 47]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads open links fresh only for a thread that ran a merge command", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
      const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] }),
          makeThread("other", { pullRequests: [makeLink(9, { state: "open" })] }),
        ]),
        summary: (input) =>
          Ref.get(state).pipe(
            Effect.map((current) =>
              makeSummary(input, current === "merged" ? { state: current, mergedAt: NOW } : {}),
            ),
          ),
        invalidate: ({ reference }) =>
          Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Ref.set(state, "merged");
        yield* Ref.set(fixture.summaryCalls, []);
        yield* Queue.offerAll(fixture.domainEvents, [
          commandRan(ThreadId.make("other"), "gh pr view 9"),
          runUpdated(ThreadId.make("other"), "completed"),
          commandRan(ThreadId.make("agent"), "gh pr merge 7 --squash 2>&1 | tail -3"),
          runUpdated(ThreadId.make("agent"), "completed"),
        ]);
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* Ref.get(invalidated), [7]);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
          [7],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reopens a watch's checks when its thread's agent pushes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const watch = {
        startedAt: NOW,
        headSha: "aaaaaaaaaa",
        failedChecks: [],
        passed: true,
        passedChecks: ["test"],
        remarksThrough: NOW,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("agent", {
            pullRequests: [
              makeLink(7, { state: "open" }, { watch: { ...watch, checksPending: false } }),
            ],
          }),
          makeThread("unread", { pullRequests: [makeLink(8, { state: "open" }, { watch })] }),
        ]),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const agent = ThreadId.make("agent");
        yield* Queue.offerAll(fixture.domainEvents, [
          commandRan(agent, "git status && echo 'then git push'", undefined, "status"),
          commandRan(ThreadId.make("unread"), "git push", undefined, "unread-push"),
          commandRan(agent, "cd app && git -C . push --force-with-lease", undefined, "push"),
          commandRan(agent, '/bin/zsh -lc "gh stack submit --auto"', undefined, "stack"),
        ]);
        for (const item of ["push", "stack"]) {
          const command = yield* Queue.take(fixture.reopenCommands);
          assert.deepStrictEqual(
            [command.threadId, command.commandId],
            [agent, `server:pr-push-checks:agent:item:agent:${item}`],
          );
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    {
      name: "wrapped push and create with older URL",
      input: '/bin/zsh -lc "gh pr view 120 --json url --jq .url && gh pr create --fill"',
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "GitLab merge request",
      input: "glab mr create --fill --yes",
      output: "!3 Fix (feature)\n https://gitlab.com/owner/repository/-/merge_requests/3\n",
      linked: [3],
    },
    {
      name: "heredoc body mentioning an older URL",
      input:
        "cat <<'EOF' | gh pr create --body-file -\nSupersedes https://github.com/owner/repository/pull/120\nEOF",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "read with no create",
      input: "gh pr view 124 --json url --jq .url",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "more URLs than create commands",
      input: "gh pr view --json url --jq .url && gh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [],
    },
  ])("links what the command created: $name", ({ input, output, linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({ snapshot: mergingSnapshot() });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const child = ThreadId.make("delegated-child");
        const links = yield* linksFrom(fixture, reactor, [commandRan(child, input, output)]);
        assert.deepStrictEqual(
          links.map((command) => [command.threadId, command.number, command.source]),
          linked.map((number) => [child, number, "created"]),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("links a created pull request once its command settles, with one command id", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({ snapshot: mergingSnapshot() });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const settled = commandRan(
          ThreadId.make("agent"),
          "gh pr create --fill",
          "https://github.com/owner/repository/pull/124",
        );
        if (settled.type !== "turn-item.updated") return;
        const links = yield* linksFrom(fixture, reactor, [
          { ...settled, payload: { ...settled.payload, status: "running" } },
          settled,
          settled,
        ]);
        assert.deepStrictEqual(
          links.map((command) => command.number),
          [124, 124],
        );
        assert.strictEqual(links[0]!.commandId, links[1]!.commandId);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

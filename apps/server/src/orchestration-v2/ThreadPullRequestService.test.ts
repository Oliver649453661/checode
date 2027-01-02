import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));
const repoIdentity = {
  canonicalKey: "github.com/acme/project",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/project.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "acme",
  name: "project",
};

const makeProject = (
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell => ({
  id: ProjectId.make("project-1"),
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
  ...overrides,
});

const threadShell = (id: string): OrchestrationV2ThreadShell => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

const makeDeps = (input: {
  readonly project?: OrchestrationProjectShell;
  readonly orchestrator: Partial<Orchestrator.OrchestratorV2Shape>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly repositoryIdentity?: Partial<
    RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]
  >;
  readonly background?: Partial<BackgroundPolicy.BackgroundPolicy["Service"]>;
  readonly activation?: Effect.Effect<void>;
  readonly existingPaths?: ReadonlyArray<string>;
}) => {
  const projects = input.project === undefined ? [] : [input.project];
  return Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)(input.orchestrator),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Effect.succeed(projects),
      getShell: () =>
        input.project === undefined ? Effect.succeedNone : Effect.succeedSome(input.project),
    }),
    Layer.mock(GitManager.GitManager)(input.git ?? {}),
    Layer.mock(PullRequestService.PullRequestService)({
      notifyLinkedThreadsChanged: Effect.void,
      ...input.pullRequests,
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)(
      input.repositoryIdentity ?? { resolve: () => Effect.succeed(repoIdentity) },
    ),
    Layer.mock(BackgroundPolicy.BackgroundPolicy)(input.background ?? {}),
    Layer.succeed(ServerActivation.ServerActivation, input.activation ?? Effect.void),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) => Effect.succeed(input.existingPaths?.includes(path) ?? false),
    }),
    Path.layer,
  );
};

const runSweep = (deps: Omit<Parameters<typeof makeDeps>[0], "activation">) =>
  Effect.gen(function* () {
    const activation = yield* Deferred.make<void>();
    const service = yield* ThreadPullRequestService.make.pipe(
      Effect.provide(makeDeps({ ...deps, activation: Deferred.await(activation) })),
    );
    yield* service.start();
    yield* Deferred.succeed(activation, undefined);
    return service;
  });

describe("ThreadPullRequestServiceV2 reads", () => {
  it.effect(
    "does not sweep branch PRs without a connected client, yet still checks on turn end",
    () =>
      Effect.gen(function* () {
        const thread = { ...threadShell("idle-branch-thread"), branch: "feature/idle" };
        const activation = yield* Deferred.make<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const turnLookup = yield* Deferred.make<void>();
        const lookups: Array<{ readonly refresh: boolean }> = [];
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.offer(domainEvents, {
            type: "checkpoint.captured",
            threadId: thread.id,
          } as OrchestrationV2DomainEvent);
          yield* Deferred.await(turnLookup);
          yield* service.drain;
          const lookupsBeforeIdle = lookups.length;
          yield* TestClock.adjust("10 minutes");
          yield* service.drain;
          expect(lookups.slice(lookupsBeforeIdle)).toEqual([]);
        }).pipe(
          Effect.provide(
            makeDeps({
              project: makeProject(),
              activation: Deferred.await(activation),
              orchestrator: {
                streamDomainEvents: Stream.fromQueue(domainEvents),
                getPullRequestSnapshot: () =>
                  Effect.succeed({
                    schemaVersion: 2,
                    snapshotSequence: 1,
                    threads: [thread],
                    archivedThreads: [],
                  }),
              },
              git: {
                branchPullRequest: (_input, options) =>
                  Effect.gen(function* () {
                    const refresh = options?.refresh ?? false;
                    lookups.push({ refresh });
                    if (refresh) yield* Deferred.succeed(turnLookup, undefined);
                    return null;
                  }),
              },
              background: {
                shouldRunScopeWork: () => Effect.succeed(false),
                shouldRunOpportunisticWork: Effect.succeed(false),
              },
            }),
          ),
        );
      }),
  );

  it.effect("refreshes linked-thread readers at most every 10s while activity reorders them", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "acme/web",
        number: 7,
        url: "https://github.com/acme/web/pull/7",
        source: "agent",
      };
      const linked = (id: string) =>
        ({
          type: "thread.pull-request-synced",
          threadId: ThreadId.make(id),
          payload: { ...threadShell(id), pullRequests: [link] },
        }) as unknown as OrchestrationV2DomainEvent;
      const activity = (id: string, second: number) =>
        ({
          type: "message.updated",
          threadId: ThreadId.make(id),
          occurredAt: DateTime.makeUnsafe(`2026-09-20T00:00:${String(second).padStart(2, "0")}Z`),
        }) as unknown as OrchestrationV2DomainEvent;
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const notified = yield* Queue.unbounded<void>();
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Queue.offerAll(domainEvents, [linked("a"), linked("b"), activity("a", 1)]);
        yield* Queue.takeN(notified, 3);
        yield* Queue.offerAll(
          domainEvents,
          Array.from({ length: 20 }, (_, index) => activity(index % 2 ? "a" : "b", index + 2)),
        );
        yield* Queue.offer(domainEvents, linked("c"));
        yield* Queue.take(notified);
        expect(yield* Queue.size(notified)).toBe(0);
        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(notified);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(notified)).toBe(0);
      }).pipe(
        Effect.provide(
          makeDeps({
            orchestrator: {
              streamDomainEvents: Stream.fromQueue(domainEvents),
              getPullRequestSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  threads: [],
                  archivedThreads: [],
                }),
            },
            pullRequests: {
              notifyLinkedThreadsChanged: Queue.offer(notified, undefined).pipe(Effect.asVoid),
            },
            background: { shouldRunOpportunisticWork: Effect.succeed(false) },
          }),
        ),
      );
    }),
  );

  it.effect.each([
    {
      worktree: "a linked worktree",
      existingPaths: ["/workspace/worktree", "/workspace/worktree/.git"],
      cwd: "/workspace/worktree",
    },
    { worktree: "a missing folder", existingPaths: [], cwd: "/workspace/project" },
  ] as const)("looks up a branch whose worktree is $worktree in $cwd", ({ existingPaths, cwd }) =>
    Effect.gen(function* () {
      const thread = {
        ...threadShell("worktree-thread"),
        settledOverride: "settled" as const,
        settledAt: NOW,
        branch: "feature/worktree",
        worktreePath: "/workspace/worktree",
      };
      const sweepStarted = yield* Deferred.make<void>();
      const lookupCwds: Array<string> = [];
      const service = yield* runSweep({
        project: makeProject(),
        existingPaths,
        orchestrator: {
          streamDomainEvents: Stream.never,
          getPullRequestSnapshot: () =>
            Deferred.succeed(sweepStarted, undefined).pipe(
              Effect.as({
                schemaVersion: 2,
                snapshotSequence: 1,
                threads: [thread],
                archivedThreads: [],
              }),
            ),
        },
        git: {
          branchPullRequest: (input) =>
            Effect.sync(() => {
              lookupCwds.push(input.cwd);
              return null;
            }),
        },
      });
      yield* Deferred.await(sweepStarted);
      yield* service.drain;
      expect(lookupCwds).toEqual([cwd]);
    }),
  );

  it.effect.each([
    { name: "in the project folder", checkouts: "/workspace/wrapper", branch: null },
    { name: "in a task folder", checkouts: "/worktrees/wrapper/task", branch: "feature/api" },
  ])(
    "links the open pull request of each tracked repository a thread $name changed",
    ({ checkouts, branch }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let thread: OrchestrationV2ThreadShell = {
            ...threadShell("repositories-thread"),
            branch,
            worktreePath: branch === null ? null : checkouts,
          };
          const activation = yield* Deferred.make<void>();
          const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const lookedUp = yield* Queue.unbounded<void>();
          const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            yield* service.drain;
            expect(lookups).toEqual([]);
            const turnEnd = {
              type: "checkpoint.captured",
              threadId: thread.id,
            } as OrchestrationV2DomainEvent;
            yield* Queue.offer(domainEvents, turnEnd);
            yield* Queue.take(lookedUp);
            yield* service.drain;
            expect(lookups).toEqual([{ cwd: `${checkouts}/api`, branch: "feature/api" }]);
            expect(dispatched).toMatchObject([
              {
                type: "thread.pull-request.link",
                threadId: thread.id,
                host: "github.com",
                repository: "acme/api",
                number: 7,
                source: "created",
              },
            ]);
            thread = {
              ...thread,
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/api",
                  number: 7,
                  url: "https://github.com/acme/api/pull/7",
                  source: "created",
                  linkedAt: "2026-09-20T00:00:00.000Z",
                  snapshot: null,
                  stack: null,
                },
              ],
            };
            yield* Queue.offer(domainEvents, turnEnd);
            yield* Queue.take(lookedUp);
            yield* service.drain;
            expect(dispatched).toHaveLength(1);
          }).pipe(
            Effect.provide(
              makeDeps({
                project: makeProject({
                  title: "Wrapper",
                  workspaceRoot: "/workspace/wrapper",
                  trackedFolders: ["api", "web", "docs"].map((name) => ({
                    name,
                    path: `/workspace/wrapper/${name}`,
                  })),
                }),
                activation: Deferred.await(activation),
                orchestrator: {
                  streamDomainEvents: Stream.fromQueue(domainEvents),
                  getPullRequestSnapshot: () =>
                    Effect.sync(() => ({
                      schemaVersion: 2,
                      snapshotSequence: 1,
                      threads: [thread],
                      archivedThreads: [],
                    })),
                  getThreadRecords: () =>
                    Effect.succeed({
                      checkpointScopes: ["api", "web", "removed"].map((name) => ({
                        id: `scope-${name}`,
                        runId: null,
                        kind: "manual",
                        cwd: `${checkouts}/${name}`,
                        repositoryPath: `/workspace/wrapper/${name}`,
                      })),
                    } as never),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      dispatched.push(command as OrchestrationV2ServerCommand);
                      return {} as never;
                    }),
                },
                git: {
                  localStatus: ({ cwd }) =>
                    Effect.succeed({
                      isRepo: true,
                      refName: cwd.endsWith("/api")
                        ? "feature/api"
                        : branch === null
                          ? "main"
                          : "other",
                      isDefaultRef: !cwd.endsWith("/api") && branch === null,
                    } as never),
                  branchPullRequest: (input) =>
                    Queue.offer(lookedUp, undefined).pipe(
                      Effect.map(() => {
                        lookups.push(input);
                        return {
                          number: 7,
                          title: "API change",
                          url: "https://github.com/Acme/API/pull/7",
                          baseRef: "main",
                          headRef: input.branch,
                          state: "open" as const,
                          repositoryKey: "github.com/acme/api",
                          updatedAt: null,
                        };
                      }),
                    ),
                },
                background: {
                  shouldRunScopeWork: () => Effect.succeed(false),
                  shouldRunOpportunisticWork: Effect.succeed(false),
                },
                repositoryIdentity: {},
              }),
            ),
          );
        }),
      ),
  );

  it.effect.each([
    { state: "open", checkedOut: false },
    { state: "merged", checkedOut: false },
    { state: "merged", checkedOut: true },
  ] as const)(
    "associates a $state branch PR (checkedOut=$checkedOut) only with eligible threads",
    ({ state, checkedOut }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const terminalAt = "2026-09-19T00:00:00.000Z";
        const detected = {
          number: 42,
          url: reference.url,
          title: "Previous staging work",
          baseRef: "main",
          headRef: "staging",
          state,
          updatedAt: terminalAt,
          closedAt: null,
          mergedAt: state === "merged" ? terminalAt : null,
          repositoryKey: "github.com/acme/project",
        };
        const threads = [
          { ...threadShell("older"), createdAt: DateTime.makeUnsafe("2026-09-18T00:00:00Z") },
          { ...threadShell("same-time"), createdAt: DateTime.makeUnsafe(terminalAt) },
          threadShell("new"),
          { ...threadShell("saved"), branchPullRequest: reference },
          { ...threadShell("explicit"), linkedPullRequest: reference },
        ].map((thread) => ({ ...thread, branch: "staging" }));
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const service = yield* runSweep({
          project: makeProject(),
          orchestrator: {
            streamDomainEvents: Stream.never,
            getPullRequestSnapshot: () =>
              Deferred.succeed(sweepStarted, undefined).pipe(
                Effect.as({ snapshotSequence: 1, threads }),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          },
          git: {
            branchPullRequest: () => Effect.succeed(detected),
            checkedOutPullRequest: () => Effect.succeed(checkedOut),
          },
          pullRequests: {
            summary: () =>
              Effect.succeed({
                ...detected,
                ...reference,
                provider: SourceControlProviderKind.make("github"),
                baseBranch: detected.baseRef,
                headBranch: detected.headRef,
              }),
          },
        });
        yield* Deferred.await(sweepStarted);
        yield* service.drain;
        expect(
          commands.map((command) => {
            if (command.type !== "thread.pull-request.sync") throw new Error(command.type);
            expect(command).not.toHaveProperty("linkedPullRequest");
            return [command.threadId, command.branchPullRequest];
          }),
        ).toEqual(
          (state === "open" || checkedOut
            ? ["older", "same-time", "new", "explicit"]
            : ["older", "same-time"]
          ).map((id) => [id, reference]),
        );
      }),
  );

  it.effect.each([{ sameBranch: false }, { sameBranch: true }] as const)(
    "restores a merged automatic PR only for its own branch (sameBranch=$sameBranch)",
    ({ sameBranch }) =>
      Effect.gen(function* () {
        const savedReference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const thread = {
          ...threadShell("branch-pr-thread"),
          branch: "main",
          branchPullRequest: savedReference,
          linkedPullRequest: savedReference,
        };
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let snapshotThread: unknown;
        const service = yield* runSweep({
          project: makeProject(),
          orchestrator: {
            streamDomainEvents: Stream.never,
            getPullRequestSnapshot: (options) =>
              Effect.gen(function* () {
                const store = yield* ProjectionStore.ProjectionStoreV2;
                yield* store.apply({
                  id: EventId.make(`event:${thread.id}:created`),
                  type: "thread.created",
                  threadId: thread.id,
                  occurredAt: NOW,
                  payload: { ...thread, lastVisitedAt: null },
                });
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO orchestration_events (
                  sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (7, 'pr-discovery', 'thread', ${thread.id}, 1, 'thread.created',
                  '2026-09-20T00:00:00.000Z', 'system', '{}', '{}', 2)`;
                for (const table of [
                  "orchestration_v2_projection_turn_items",
                  "orchestration_v2_projection_messages",
                  "orchestration_v2_projection_provider_threads",
                  "orchestration_v2_projection_runs",
                ]) {
                  yield* sql.unsafe(`DROP TABLE ${table}`);
                }
                const snapshot = yield* store.getPullRequestSnapshot(options);
                snapshotThread = snapshot.threads[0];
                yield* Deferred.succeed(sweepStarted, undefined);
                return snapshot;
              }).pipe(
                Effect.provide(
                  ProjectionStore.layer.pipe(
                    Layer.provide(NodeCrypto.layerDigest),
                    Layer.provideMerge(SqlitePersistence.layerMemory),
                  ),
                ),
                Effect.orDie,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          },
          git: { branchPullRequest: () => Effect.succeed(null) },
          pullRequests: {
            summary: () =>
              Effect.succeed({
                ...savedReference,
                provider: SourceControlProviderKind.make("github"),
                title: "Previous branch work",
                state: "merged",
                headBranch: sameBranch ? thread.branch : "feature/previous-work",
                baseBranch: "release",
                updatedAt: "2026-09-19T00:00:00.000Z",
              }),
          },
        });
        yield* Deferred.await(sweepStarted);
        yield* service.drain;
        expect(snapshotThread).toHaveProperty("createdAt", NOW);
        if (sameBranch) {
          expect(commands).toEqual([]);
        } else {
          expect(commands).toMatchObject([
            {
              type: "thread.pull-request.sync",
              threadId: thread.id,
              snapshotSequence: 7,
              branchPullRequest: null,
            },
          ]);
          expect(commands[0]).not.toHaveProperty("linkedPullRequest");
        }
      }),
  );

  const mergedPr43 = {
    number: 43,
    title: "Replacement work",
    url: "https://github.com/acme/project/pull/43",
    baseRef: "main",
    headRef: "feature/replaced",
    state: "merged" as const,
    repositoryKey: "github.com/acme/project",
    updatedAt: "2026-09-19T00:00:00.000Z",
    closedAt: null,
    mergedAt: "2026-09-19T00:00:00.000Z",
  };

  it.effect.each([
    { name: "reopened", fresh: { ...mergedPr43, state: "open" as const }, writes: false },
    { name: "the same merged PR", fresh: mergedPr43, writes: true },
  ])("saves a remembered merged PR only when fresh git state finds $name", ({ fresh, writes }) =>
    Effect.gen(function* () {
      const thread = {
        ...threadShell("replaced-branch-thread"),
        createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
        branch: mergedPr43.headRef,
        branchPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        },
      };
      const sweeps = yield* Queue.unbounded<void>();
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const service = yield* runSweep({
        project: makeProject(),
        orchestrator: {
          streamDomainEvents: Stream.never,
          getPullRequestSnapshot: () =>
            Queue.offer(sweeps, undefined).pipe(
              Effect.as({
                schemaVersion: 2,
                snapshotSequence: 1,
                threads: [thread],
                archivedThreads: [],
              }),
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 2, storedEvents: [] };
            }),
        },
        git: {
          branchPullRequest: (_input, options) =>
            Effect.succeed(options?.freshGitState === true ? fresh : mergedPr43),
        },
        background: { shouldRunOpportunisticWork: Effect.succeed(true) },
      });
      yield* Queue.take(sweeps);
      yield* service.drain;
      expect(
        commands.map((command) =>
          command.type === "thread.pull-request.sync" ? command.branchPullRequest : command.type,
        ),
      ).toEqual(
        writes
          ? [
              {
                projectId: ProjectId.make("project-1"),
                repository: "acme/project",
                number: 43,
                url: mergedPr43.url,
              },
            ]
          : [],
      );
    }),
  );
});

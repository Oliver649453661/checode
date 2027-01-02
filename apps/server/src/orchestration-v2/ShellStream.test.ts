import { describe, expect, it } from "@effect/vitest";
import {
  OrchestrationV2ShellStreamItem as ShellStreamItemSchema,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  applyShellStreamWireOptions,
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  diffThreadShell,
  guardShellChains,
  omitIdleSubagentShells,
  omitOlderSettledShells,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellStreamItemsFromResumeSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
} from "./ShellStream.ts";

const DAY = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.parse("2026-10-01T00:00:00.000Z");
const at = (ms: number) => DateTime.makeUnsafe(BASE_TIME + ms);
const PROVIDER_ID = ProviderInstanceId.make("codex");
const PROJECT_A = {
  id: ProjectId.make("project-a"),
  title: "Project A",
  workspaceRoot: "/workspace/a",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};
const emptyShellSnapshot: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
};

const makeShell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  createdBy: "user",
  creationSource: "web",
  id: ThreadId.make(id),
  projectId: PROJECT_A.id,
  title: "Thread",
  providerInstanceId: PROVIDER_ID,
  modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  pullRequests: [],
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestRunStopRequested: false,
  latestRunBackgroundWake: false,
  activeRunId: null,
  activityRunStartedAt: null,
  activityRunStatus: null,
  blockedOnThreadWait: false,
  status: "completed",
  lastError: null,
  lastErrorClass: null,
  lastErrorCode: null,
  usageLimitResetAt: null,
  pendingRuntimeRequest: null,
  pendingGuestMessageCount: 0,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  latestUserAuthoredMessageAt: null,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  providerInstanceHistory: [],
  goal: null,
  itemCount: 1,
  visibleItemCount: 1,
  createdAt: at(0),
  updatedAt: at(0),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  unsettledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  limitRecovery: null,
  pinnedAt: null,
  autoSettleDisabledAt: null,
  pinOrderKey: null,
  lastVisitedAt: null,
  opens: null,
  titleRegeneration: null,
  lastTitleRegeneration: null,
  deletedAt: null,
  ...overrides,
});

const subagentRow = (
  id: string,
  parent: string | null,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  makeShell(id, {
    lineage: {
      parentThreadId: parent === null ? null : ThreadId.make(parent),
      relationshipToParent: parent === null ? null : "subagent",
      rootThreadId: ThreadId.make("root"),
    },
    ...overrides,
  });

const snapshotItem = (
  snapshotSequence: number,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: { ...emptyShellSnapshot, snapshotSequence, threads },
});

const updatedItem = (
  sequence: number,
  thread: OrchestrationV2ThreadShell,
  location: "active" | "archive" = "active",
): Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }> => ({
  kind: "thread.updated",
  sequence,
  location,
  thread,
});

type TimedStep = { readonly advanceMs: number } | OrchestrationV2ShellStreamItem;
const streamSteps = (steps: ReadonlyArray<TimedStep>) =>
  Stream.fromIterable(steps).pipe(
    Stream.mapEffect((step) =>
      "advanceMs" in step
        ? TestClock.adjust(Duration.millis(step.advanceMs)).pipe(Effect.as(null))
        : Effect.succeed(step),
    ),
    Stream.filter((item): item is OrchestrationV2ShellStreamItem => item !== null),
  );

describe("subagent shell events", () => {
  const stored = (threadId: string, type: string, itemType = "command_execution") =>
    ({ event: { threadId, type, payload: { type: itemType } } }) as ApplicationStoredEvent;

  it("omits subagent transcript chatter while keeping regular threads and state transitions", () => {
    const subagents = new Set(["child"]);
    expect(
      shouldPublishShellApplicationEvent(stored("parent", "turn-item.updated"), subagents),
    ).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(stored("child", "turn-item.updated"), subagents),
    ).toBe(false);
    expect(shouldPublishShellApplicationEvent(stored("child", "node.updated"), subagents)).toBe(
      false,
    );
    for (const itemType of ["secret_request", "link_request", "user_message"]) {
      expect(
        shouldPublishShellApplicationEvent(
          stored("child", "turn-item.updated", itemType),
          subagents,
        ),
      ).toBe(true);
    }
    expect(
      shouldPublishShellApplicationEvent(stored("child", "runtime-request.updated"), subagents),
    ).toBe(true);
    expect(shouldPublishShellApplicationEvent(stored("child", "run.updated"), subagents)).toBe(
      true,
    );

    const created = {
      event: {
        threadId: "new-child",
        type: "thread.created",
        payload: { lineage: { relationshipToParent: "subagent" } },
      },
    } as ApplicationStoredEvent;
    expect(shouldPublishShellApplicationEvent(created, subagents)).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(stored("new-child", "message.updated"), subagents),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(stored("new-child", "thread.deleted"), subagents),
    ).toBe(true);
  });

  it("drops mid-stream assistant deltas while keeping initial creation and completion", () => {
    const subagents = new Set<string>();
    const msg = (role: "user" | "assistant", streaming: boolean) =>
      ({
        event: { threadId: "parent", type: "message.updated", payload: { role, streaming } },
      }) as ApplicationStoredEvent;
    const item = (streaming: boolean, status: string, updatedAt: DateTime.Utc) =>
      ({
        event: {
          threadId: "parent",
          type: "turn-item.updated",
          payload: { type: "assistant_message", streaming, status, startedAt: at(0), updatedAt },
        },
      }) as ApplicationStoredEvent;
    expect(shouldPublishShellApplicationEvent(msg("user", false), subagents)).toBe(true);
    expect(shouldPublishShellApplicationEvent(msg("assistant", true), subagents)).toBe(false);
    expect(shouldPublishShellApplicationEvent(msg("assistant", false), subagents)).toBe(true);
    expect(shouldPublishShellApplicationEvent(item(true, "running", at(0)), subagents)).toBe(true);
    expect(shouldPublishShellApplicationEvent(item(true, "running", at(1_000)), subagents)).toBe(
      false,
    );
    expect(shouldPublishShellApplicationEvent(item(false, "completed", at(1_000)), subagents)).toBe(
      true,
    );
  });
});

it.effect("coalesces a slow shell subscriber by identity and location in sequence order", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<
      Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>,
      Cause.Done
    >();
    const drained = yield* Deferred.make<void>();
    const shell = makeShell("same", { title: "Before" });
    const project = { ...PROJECT_A, id: ProjectId.make("same"), title: "Before" };
    const initial = updatedItem(1, shell);
    const updates: ReadonlyArray<
      Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>
    > = [
      { kind: "project.updated", sequence: 2, project },
      updatedItem(3, shell),
      updatedItem(4, shell, "archive"),
      updatedItem(5, { ...shell, id: ThreadId.make("other") }),
      {
        kind: "project.updated",
        sequence: 6,
        project: { ...project, id: ProjectId.make("other") },
      },
      { kind: "project.removed", sequence: 7, projectId: project.id },
      { kind: "thread.removed", sequence: 8, location: "active", threadId: shell.id },
      { kind: "project.updated", sequence: 9, project: { ...project, title: "Recreated" } },
      updatedItem(10, { ...shell, title: "Recreated" }),
      { kind: "thread.removed", sequence: 11, location: "archive", threadId: shell.id },
    ];
    const pull = yield* Stream.toPull(
      bufferShellLiveStream(
        Stream.fromQueue(input).pipe(Stream.ensuring(Deferred.succeed(drained, undefined))),
        { maxItems: 6, maxSerializedBytes: 12_000 },
      ),
    );
    yield* Queue.offer(input, initial);
    expect(yield* pull).toEqual([initial]);
    yield* Queue.offerAll(input, updates);
    yield* Queue.end(input);
    yield* Deferred.await(drained);
    expect(yield* pull).toEqual([updates[3], updates[4], updates[7], updates[8], updates[9]]);
  }),
);

it("omits idle subagents and dormant chains while keeping live ones and ancestors", () => {
  const threads = [
    subagentRow("root", null),
    subagentRow("idle", "root"),
    subagentRow("running", "root", { activityRunStatus: "running" }),
    subagentRow("queued", "root", { status: "queued" }),
    subagentRow("asking", "root", {
      pendingRuntimeRequest: { id: "request" as never, kind: "user_input", createdAt: at(0) },
    }),
    subagentRow("background", "root", { pendingBackgroundTasks: [{ kind: "subagent" } as never] }),
    subagentRow("middle", "root"),
    subagentRow("grandchild", "middle", { activityRunStatus: "running" }),
    subagentRow("dormant", "root"),
    subagentRow("dormant-child", "dormant"),
  ];
  expect(omitIdleSubagentShells(threads).map((t) => t.id)).toEqual([
    "root",
    "running",
    "queued",
    "asking",
    "background",
    "middle",
    "grandchild",
  ]);
});

describe("guardShellChains", () => {
  const root = subagentRow("root", null);
  const upper = subagentRow("upper", "root");
  const middle = subagentRow("middle", "upper");
  const child = subagentRow("child", "middle", { activityRunStatus: "running" });
  const direct = subagentRow("direct", "root", { activityRunStatus: "running" });
  const run = (
    items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
    current: ReadonlyArray<OrchestrationV2ThreadShell> = [root, upper, middle, child, direct],
  ) =>
    Effect.gen(function* () {
      let loads = 0;
      const sent = yield* Stream.fromIterable(items).pipe(
        guardShellChains(
          Effect.sync(() => {
            loads += 1;
            return { ...emptyShellSnapshot, snapshotSequence: 120, threads: current };
          }),
        ),
        Stream.runCollect,
      );
      return {
        loads,
        sent: Array.from(sent, (item) =>
          item.kind === "snapshot"
            ? `snapshot@${item.snapshot.snapshotSequence}`
            : item.kind === "thread.updated"
              ? `${item.thread.id}@${item.sequence}`
              : item.kind,
        ),
      };
    });

  it.effect("sends a live child only after its chain, or reloads a snapshot once", () =>
    Effect.gen(function* () {
      expect(yield* run([{ kind: "synchronized" }, updatedItem(111, child)])).toEqual({
        loads: 1,
        sent: ["synchronized", "snapshot@120"],
      });
      expect(
        yield* run([updatedItem(3, upper), updatedItem(4, middle), updatedItem(5, child)]),
      ).toEqual({
        loads: 0,
        sent: ["upper@3", "middle@4", "child@5"],
      });
      expect(yield* run([updatedItem(5, direct)])).toEqual({ loads: 0, sent: ["direct@5"] });
      expect(
        yield* run([updatedItem(3, upper), updatedItem(5, child), updatedItem(6, middle)]),
      ).toEqual({
        loads: 1,
        sent: ["upper@3", "snapshot@120"],
      });
      expect(
        yield* run([snapshotItem(4, []), updatedItem(5, direct), updatedItem(121, child)]),
      ).toEqual({
        loads: 1,
        sent: ["snapshot@4", "snapshot@120", "child@121"],
      });
      expect(
        yield* run(
          [
            snapshotItem(4, [root, upper, middle]),
            { kind: "thread.removed", sequence: 5, location: "active", threadId: middle.id },
            updatedItem(6, child),
            updatedItem(121, child),
          ],
          [root, upper, child, direct],
        ),
      ).toEqual({ loads: 1, sent: ["snapshot@4", "thread.removed", "snapshot@120", "child@121"] });
    }),
  );

  it.effect("fails before the child batch emits when snapshot reload fails", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const exit = yield* Stream.make(updatedItem(3, direct), updatedItem(4, child)).pipe(
        guardShellChains(Effect.fail("snapshot failed")),
        Stream.runForEach((item) =>
          Effect.sync(() => sent.push(item.kind === "thread.updated" ? item.thread.id : item.kind)),
        ),
        Effect.exit,
      );
      expect(exit._tag).toBe("Failure");
      expect(sent).toEqual([]);
    }),
  );
});

describe("omitOlderSettledShells", () => {
  const now = DateTime.makeUnsafe(100 * DAY);
  const row = (
    id: string,
    settledDaysAgo: number | null,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    makeShell(id, {
      projectId: ProjectId.make(id.startsWith("b-") ? "project-b" : "project-a"),
      settledOverride: settledDaysAgo === null ? null : "settled",
      settledAt:
        settledDaysAgo === null ? null : DateTime.makeUnsafe(100 * DAY - settledDaysAgo * DAY),
      ...overrides,
    });
  const newest = Array.from({ length: 25 }, (_, i) => row(`new-${i}`, i / 10));
  const omit = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    omitOlderSettledShells({ threads, snapshotSequence: 7, now });

  it("keeps the 25 newest settled rows plus live, snoozed, and kept-descendant ancestors while counting all older rows", () => {
    const sideChat = row("side-chat", 0, {
      lineage: {
        parentThreadId: ThreadId.make("new-0"),
        relationshipToParent: "fork",
        rootThreadId: ThreadId.make("new-0"),
        sideChat: true,
      },
    });
    const basic = omit([
      ...newest,
      sideChat,
      row("old", 30),
      row("b-old", 40),
      row("unsettled", null),
    ]);
    expect(basic.threads.map((t) => t.id)).toEqual([
      ...newest.map((t) => t.id),
      "side-chat",
      "unsettled",
    ]);
    expect(basic.olderSettled).toEqual({
      before: DateTime.formatIso(DateTime.makeUnsafe(100 * DAY - 2.4 * DAY)),
      asOfSequence: 7,
      counts: [
        { projectId: "project-a", count: 1 },
        { projectId: "project-b", count: 1 },
      ],
    });

    const retained = omit([
      ...newest,
      row("snoozed", 30, { snoozedUntil: DateTime.makeUnsafe(101 * DAY) }),
      row("woke", 30, { snoozedUntil: DateTime.makeUnsafe(99 * DAY) }),
      row("running", 30, { activityRunStatus: "running" }),
      row("parent", 30),
      makeShell("child", {
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent"),
        },
      }),
      row("side-chat-parent", 30),
      row("kept-side", null, {
        lineage: {
          parentThreadId: ThreadId.make("side-chat-parent"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("side-chat-parent"),
          sideChat: true,
        },
      }),
    ]);
    expect(retained.threads.map((t) => t.id).slice(25)).toEqual([
      "snoozed",
      "running",
      "parent",
      "child",
      "side-chat-parent",
      "kept-side",
    ]);
    expect(retained.olderSettled.counts).toEqual([{ projectId: "project-a", count: 5 }]);
  });
});

it("keeps threads out of enrichment frames and omits already-resolved projects", () => {
  const identity = {
    canonicalKey: "github.com/test/repo",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/test/repo.git",
    },
  };
  const projectA = { ...PROJECT_A, repositoryIdentity: identity };
  const projectB = { ...PROJECT_A, id: ProjectId.make("project-b"), workspaceRoot: "/workspace/b" };
  const snapshot: OrchestrationV2ShellSnapshot = {
    ...emptyShellSnapshot,
    projects: [projectA, projectB],
    threads: [makeShell("thread-a")],
    archivedThreads: [makeShell("thread-archived")],
  };
  expect(
    shellStreamItemsFromInitialSnapshot({
      snapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    }),
  ).toEqual([{ kind: "snapshot", snapshot }]);
  const mixed = shellStreamItemsFromInitialSnapshot({
    snapshot,
    resolvedRepositoryIdentityRoots: ["/workspace/a", "/workspace/b"],
  });
  expect(mixed).toHaveLength(2);
  expect(mixed[1]).toMatchObject({
    kind: "snapshot",
    snapshot: { projects: [projectB], threads: [], archivedThreads: [] },
    resolvedRepositoryIdentityRoots: ["/workspace/b"],
  });
  const resumed = shellStreamItemsFromResumeSnapshot({
    snapshot,
    resolvedRepositoryIdentityRoots: ["/workspace/a"],
  });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]?.resolvedRepositoryIdentityRoots).toEqual(["/workspace/a"]);
});

describe("composeShellStreamWithEnrichment", () => {
  it.effect(
    "keeps merged batches charged until ACK and emits initial items before enrichment",
    () =>
      Effect.gen(function* () {
        const update = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const initial = {
          kind: "thread.removed" as const,
          sequence: 1,
          location: "active" as const,
          threadId: ThreadId.make("thread-a"),
        };
        const pull = yield* Stream.toPull(
          composeShellStreamWithEnrichment({
            initial: Stream.empty,
            tail: bufferShellLiveStream(
              Stream.concat(
                Stream.succeed(initial),
                Stream.fromEffect(Deferred.await(update)).pipe(
                  Stream.map(() => ({ ...initial, sequence: 2 })),
                ),
              ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
              { maxItems: 1 },
            ),
            enrichment: Stream.empty,
          }),
        );
        expect(yield* pull).toEqual([initial]);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(update, undefined);
        yield* Deferred.await(closed);
        const result = yield* Stream.fromPull(Effect.succeed(pull)).pipe(
          Stream.runDrain,
          Effect.result,
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("LiveStreamBufferError");

        const initialItems = shellStreamItemsFromInitialSnapshot({
          snapshot: { ...emptyShellSnapshot, snapshotSequence: 5 },
          resolvedRepositoryIdentityRoots: ["/workspace/a"],
        });
        const ordered = Array.from(
          yield* composeShellStreamWithEnrichment({
            initial: Stream.fromIterable(initialItems),
            tail: Stream.make(
              { kind: "synchronized" as const },
              { kind: "project.removed" as const, sequence: 6, projectId: PROJECT_A.id },
            ),
            enrichment: Stream.make(
              shellStreamItemFromEnrichmentRefresh({
                snapshot: { ...emptyShellSnapshot, snapshotSequence: 10 },
                changes: [{ workspaceRoot: "/workspace/b" }],
              }),
            ),
          }).pipe(Stream.runCollect),
        );
        expect(ordered.slice(0, initialItems.length)).toEqual(initialItems);
        expect(
          ordered.findIndex(
            (item) =>
              item.kind === "snapshot" &&
              "resolvedRepositoryIdentityRoots" in item &&
              item.resolvedRepositoryIdentityRoots?.includes("/workspace/b"),
          ),
        ).toBeGreaterThanOrEqual(initialItems.length);
      }),
  );
});

it.effect(
  "dedupes sequence-only enrichment repeats while keeping real changes and post-delta metadata",
  () =>
    Effect.gen(function* () {
      const initial: OrchestrationV2ShellStreamItem = {
        kind: "snapshot",
        snapshot: { ...emptyShellSnapshot, projects: [PROJECT_A] },
      };
      const marked = { ...initial, resolvedRepositoryIdentityRoots: [PROJECT_A.workspaceRoot] };
      const repeated = {
        ...marked,
        snapshot: { ...marked.snapshot, snapshotSequence: 10, projects: [{ ...PROJECT_A }] },
      };
      const progressed = {
        ...repeated,
        resolvedRepositoryIdentityRoots: [PROJECT_A.workspaceRoot, "/workspace/b"],
      };
      const changed = {
        ...progressed,
        snapshot: { ...progressed.snapshot, projects: [{ ...PROJECT_A, title: "Renamed" }] },
      };
      expect(
        yield* Stream.make(initial, marked, repeated, progressed, changed, changed).pipe(
          dedupeShellEnrichment,
          Stream.runCollect,
        ),
      ).toEqual([initial, marked, progressed, changed]);

      const removed: OrchestrationV2ShellStreamItem = {
        kind: "project.removed",
        projectId: PROJECT_A.id,
        sequence: 2,
      };
      const updated: OrchestrationV2ShellStreamItem = {
        kind: "project.updated",
        project: PROJECT_A,
        sequence: 3,
      };
      const withThreads = {
        ...marked,
        snapshot: { ...marked.snapshot, threads: [makeShell("thread-a")] },
      };
      const kept = [
        initial,
        initial,
        marked,
        removed,
        marked,
        updated,
        marked,
        withThreads,
        withThreads,
      ];
      expect(
        yield* Stream.fromIterable(kept).pipe(dedupeShellEnrichment, Stream.runCollect),
      ).toEqual(kept);
    }),
);

describe("skipUnchangedThreadShells", () => {
  const run = (steps: ReadonlyArray<TimedStep>) =>
    streamSteps(steps).pipe(
      skipUnchangedThreadShells,
      Stream.runCollect,
      Effect.map((items) => Array.from(items, (item) => ("sequence" in item ? item.sequence : -1))),
    );
  const projected = (events: ReadonlyArray<readonly [number, string]>) =>
    coalesceShellApplicationEvents(
      events.map(([sequence, type]) =>
        toShellApplicationEvent({
          sequence,
          event: { threadId: ThreadId.make("a"), type },
        } as ApplicationStoredEvent),
      ),
    ).map((stored) =>
      "event" in stored
        ? shellStreamItemFromThreadShell({
            stored,
            shell: makeShell("a", { status: "running", pinnedAt: null }),
          })
        : updatedItem(stored.sequence, makeShell("a", { status: "running" })),
    );

  it.effect(
    "resends after removals/snapshots, preserves no-op unpin acks, and emits subagent count changes",
    () =>
      Effect.gen(function* () {
        expect(
          yield* run([
            updatedItem(1, makeShell("a", { status: "running" })),
            {
              kind: "thread.removed",
              sequence: 2,
              location: "active",
              threadId: ThreadId.make("a"),
            },
            updatedItem(3, makeShell("a", { status: "running" })),
            snapshotItem(0, []),
            updatedItem(4, makeShell("a", { status: "running" })),
          ]),
        ).toEqual([1, 2, 3, -1, 4]);

        expect(
          yield* run([
            ...projected([[1, "turn-item.updated"]]),
            ...projected([
              [2, "thread.unpinned"],
              [3, "turn-item.updated"],
            ]),
            ...projected([[4, "turn-item.updated"]]),
          ]),
        ).toEqual([1, 3]);

        expect(
          yield* run([
            updatedItem(1, makeShell("a", { status: "running", updatedAt: at(0) })),
            updatedItem(
              2,
              makeShell("a", { status: "running", updatedAt: at(100), runningSubagentCount: 2 }),
            ),
            updatedItem(
              3,
              makeShell("a", { status: "running", updatedAt: at(200), runningSubagentCount: 2 }),
            ),
            updatedItem(
              4,
              makeShell("a", { status: "running", updatedAt: at(300), runningSubagentCount: 1 }),
            ),
            updatedItem(5, makeShell("a", { status: "running", updatedAt: at(400) })),
          ]),
        ).toEqual([1, 2, 4, 5]);
      }),
  );
});

describe("diffThreadShell and applyShellStreamWireOptions", () => {
  const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(ShellStreamItemSchema));
  const decodeStreamItem = Schema.decodeUnknownEffect(Schema.toCodecJson(ShellStreamItemSchema));
  const runWithOptions = (
    steps: ReadonlyArray<TimedStep>,
    options: {
      readonly compactShell?: boolean;
      readonly compactIds?: boolean;
      readonly acceptShellDeltas?: boolean;
    },
  ) =>
    applyShellStreamWireOptions(streamSteps(steps), options).pipe(
      Stream.runCollect,
      Effect.map((items) => Array.from(items)),
    );

  it("computes sparse diffs and returns null when keys clear or exceed the patch cap", () => {
    const base = makeShell("a", { status: "running" });
    expect(diffThreadShell(base, makeShell("a", { status: "running" }))).toEqual({});
    expect(
      diffThreadShell(
        base,
        makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(100),
        }),
      ),
    ).toEqual({ itemCount: 2, visibleItemCount: 2, updatedAt: at(100) });
    expect(
      diffThreadShell(makeShell("a", { status: "running", activeOrderKey: "a0" }), base),
    ).toBeNull();
    expect(diffThreadShell(makeShell("a", { runningSubagentCount: 0 }), makeShell("a"))).toBeNull();
    expect(
      diffThreadShell(
        base,
        makeShell("a", {
          title: "New",
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: "feat/x",
          worktreePath: "/tmp/wt",
          status: "completed",
          latestRunStopRequested: true,
          latestRunBackgroundWake: true,
          blockedOnThreadWait: true,
          hasActionableProposedPlan: true,
          itemCount: 9,
          visibleItemCount: 9,
          updatedAt: at(500),
        }),
      ),
    ).toBeNull();
  });

  it.effect(
    "emits compact thread.patched (>80% smaller), cursor heartbeats, and project.updated",
    () =>
      Effect.gen(function* () {
        const a0 = makeShell("a", { status: "running" });
        const a1 = makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(1_000),
        });
        const aUnchanged = makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(2_000),
        });
        const aFloor = makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_000),
        });
        const aUpdatedAck = makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_500),
        });
        const aVisited = makeShell("a", {
          status: "running",
          itemCount: 2,
          visibleItemCount: 2,
          lastVisitedAt: at(8_000),
          updatedAt: at(8_000),
        });
        const emitted = yield* runWithOptions(
          [
            snapshotItem(1, [a0]),
            updatedItem(2, a1),
            { advanceMs: 1_000 },
            updatedItem(3, aUnchanged),
            { advanceMs: 5_000 },
            updatedItem(4, aFloor),
            {
              ...updatedItem(5, aFloor),
              acknowledgesCommand: true,
            } as unknown as OrchestrationV2ShellStreamItem,
            {
              ...updatedItem(6, aUpdatedAck),
              acknowledgesCommand: true,
            } as unknown as OrchestrationV2ShellStreamItem,
            { advanceMs: 5_000 },
            updatedItem(7, aUpdatedAck),
            updatedItem(8, aVisited),
          ],
          { compactShell: true, compactIds: true, acceptShellDeltas: true },
        );
        expect(emitted).toEqual([
          { ...snapshotItem(1, [a0]), compactShell: true, idTable: true },
          {
            kind: "thread.patched",
            sequence: 2,
            location: "active",
            threadId: a0.id,
            patch: { itemCount: 2, visibleItemCount: 2, updatedAt: at(1_000) },
          },
          {
            kind: "thread.patched",
            sequence: 4,
            location: "active",
            threadId: a0.id,
            patch: { updatedAt: at(7_000) },
          },
          { kind: "cursor", sequence: 5 },
          {
            kind: "thread.patched",
            sequence: 6,
            location: "active",
            threadId: a0.id,
            patch: { updatedAt: at(7_500) },
          },
          { kind: "cursor", sequence: 7 },
          {
            kind: "thread.patched",
            sequence: 8,
            location: "active",
            threadId: a0.id,
            patch: { lastVisitedAt: at(8_000), updatedAt: at(8_000) },
          },
        ]);
        const fullBytes = JSON.stringify(encodeStreamItem(updatedItem(2, a1))).length;
        expect(JSON.stringify(encodeStreamItem(emitted[1]!)).length).toBeLessThan(fullBytes * 0.2);
        expect(JSON.stringify(encodeStreamItem(emitted[2]!)).length).toBeLessThan(fullBytes * 0.15);
        expect(JSON.stringify(encodeStreamItem(emitted[3]!)).length).toBeLessThan(50);

        const project = { ...PROJECT_A, updatedAt: "2026-10-01T00:05:00.000Z" };
        const projectEmitted = yield* runWithOptions(
          [{ kind: "project.updated", sequence: 2, project }],
          {
            compactShell: true,
            acceptShellDeltas: true,
          },
        );
        const wire = JSON.parse(JSON.stringify(encodeStreamItem(projectEmitted[0]!))) as Record<
          string,
          unknown
        >;
        expect(wire.compactShell).toBe(true);
        expect(yield* decodeStreamItem(wire)).toEqual({
          kind: "project.updated",
          sequence: 2,
          project,
        });
      }),
  );

  it.effect(
    "falls back to compact thread.updated on untracked/removed/archived/cleared keys and compacts chain reloads",
    () =>
      Effect.gen(function* () {
        const a0 = makeShell("a", { status: "running" });
        const a1 = makeShell("a", { status: "running", title: "Updated" });
        const a2 = makeShell("a", { status: "running", title: "Recreated" });
        const aCleared = makeShell("a", {
          status: "running",
          title: "Recreated",
          runningSubagentCount: 2,
        });
        const archived = makeShell("a", {
          status: "running",
          title: "Recreated",
          archivedAt: at(1_000),
        });
        const deltaItems = yield* runWithOptions(
          [
            updatedItem(1, a0),
            updatedItem(2, a1),
            updatedItem(3, aCleared),
            updatedItem(4, a2),
            { kind: "thread.removed", sequence: 5, location: "active", threadId: a0.id },
            updatedItem(6, a2),
            updatedItem(7, archived, "archive"),
            updatedItem(8, a2),
          ],
          { compactShell: true, acceptShellDeltas: true },
        );
        expect(deltaItems.map((i) => i.kind)).toEqual([
          "thread.updated",
          "thread.patched",
          "thread.patched",
          "thread.updated",
          "thread.removed",
          "thread.updated",
          "thread.updated",
          "thread.updated",
        ]);
        expect(deltaItems[0]).toMatchObject({ compactShell: true });
        const legacyInput = [snapshotItem(1, [a0]), updatedItem(2, a1)];
        expect(yield* runWithOptions(legacyInput, {})).toEqual(legacyInput);

        const root = subagentRow("root", null);
        const middle = subagentRow("middle", "root");
        const waking = subagentRow("leaf", "middle", {
          status: "running",
          activityRunStatus: "running",
        });
        const nextLeaf = { ...waking, title: "Leaf progress", updatedAt: at(2_000) };
        const guarded = Stream.fromIterable<OrchestrationV2ShellStreamItem>([
          snapshotItem(1, [root]),
          updatedItem(2, waking),
          updatedItem(3, nextLeaf),
        ]).pipe(
          guardShellChains(
            Effect.succeed({
              ...emptyShellSnapshot,
              snapshotSequence: 2,
              threads: [root, middle, waking],
            }),
          ),
        );
        expect(
          yield* applyShellStreamWireOptions(guarded, {
            compactShell: true,
            compactIds: true,
            acceptShellDeltas: true,
          }).pipe(Stream.runCollect),
        ).toEqual([
          { ...snapshotItem(1, [root]), compactShell: true, idTable: true },
          { ...snapshotItem(2, [root, middle, waking]), compactShell: true, idTable: true },
          {
            kind: "thread.patched",
            sequence: 3,
            location: "active",
            threadId: waking.id,
            patch: { title: "Leaf progress", updatedAt: at(2_000) },
          },
        ]);
      }),
  );
});

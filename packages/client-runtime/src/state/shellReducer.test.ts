import { describe, expect, it } from "@effect/vitest";
import {
  OrchestrationV2ShellHttpSnapshot,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { v2Now, v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  decodeShellSnapshotDeferringPullRequests,
  type DeferredShellSnapshot,
} from "./shellPullRequests.ts";
import {
  applyShellStreamEvent,
  applyShellStreamEvents,
  applyShellStreamEventsWithStatus,
  applyShellStreamThreadPatch,
  getThreadShellSingleReplacement,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
} from "./shellReducer.ts";

const prLink = (number: number): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "Oliver649453661/checode",
  number,
  url: `https://github.com/Oliver649453661/checode/pull/${number}`,
  source: "agent",
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot: null,
  stack: null,
});

const repositoryIdentity = {
  canonicalKey: "github.com/example/repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/repo.git",
  },
};

describe("applyShellStreamEvent", () => {
  it("ignores stale project updates without mutating the snapshot", () => {
    const snapshotWithProject = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [v2Project],
    };

    for (const sequence of [3, 4]) {
      const next = applyShellStreamEvent(snapshotWithProject, {
        kind: "project.updated",
        sequence,
        project: { ...v2Project, title: "Stale Title" },
      });

      expect(next).toBe(snapshotWithProject);
      expect(next.snapshotSequence).toBe(4);
      expect(next.projects[0]?.title).toBe(v2Project.title);
    }
  });

  it("keeps prior repositoryIdentity when a delta arrives with null identity", () => {
    const withIdentity = applyShellStreamEvent(v2ShellSnapshot, {
      kind: "project.updated",
      sequence: 1,
      project: { ...v2Project, repositoryIdentity },
    });
    expect(withIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);

    const withoutIdentity = applyShellStreamEvent(withIdentity, {
      kind: "project.updated",
      sequence: 2,
      project: { ...v2Project, title: "Still same root", repositoryIdentity: null },
    });
    expect(withoutIdentity.projects[0]?.title).toBe("Still same root");
    expect(withoutIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });

  it("authoritative lower-sequence reset replaces client-ahead structural state", () => {
    const unchanged = { ...v2Project, id: ProjectId.make("project-unchanged"), repositoryIdentity };
    const previous = {
      ...v2ShellSnapshot,
      snapshotSequence: 9,
      projects: [{ ...v2Project, title: "Client ahead", repositoryIdentity }, unchanged],
      threads: [{ ...v2ThreadShell, title: "Local-only thread" }],
    };
    const next = mergeShellSnapshotProjects(previous, {
      ...v2ShellSnapshot,
      snapshotSequence: 3,
      projects: [
        { ...v2Project, title: "Server reset", repositoryIdentity: null },
        { ...unchanged, scripts: [...unchanged.scripts] },
      ],
      threads: [{ ...v2ThreadShell, title: "Server thread" }],
    });

    expect(next.snapshotSequence).toBe(3);
    expect(next.projects[0]?.title).toBe("Server reset");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
    expect(next.projects[1]).toBe(unchanged);
    expect(
      mergeShellSnapshotProjects(next, { ...v2ShellSnapshot, projects: [...next.projects] })
        .projects,
    ).toBe(next.projects);
    expect(next.threads[0]?.title).toBe("Server thread");
  });

  it("takes identity from a lower-sequence enrichment without reverting live thread state", () => {
    const previous = {
      ...v2ShellSnapshot,
      snapshotSequence: 5,
      projects: [{ ...v2Project, repositoryIdentity: null }],
      threads: [{ ...v2ThreadShell, title: "Newest title" }],
    };
    const next = mergeShellSnapshotProjects(
      previous,
      {
        ...v2ShellSnapshot,
        snapshotSequence: 4,
        projects: [{ ...v2Project, repositoryIdentity }],
        threads: [{ ...v2ThreadShell, title: "Stale title" }],
      },
      { resolvedRepositoryIdentityRoots: [v2Project.workspaceRoot] },
    );

    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]?.title).toBe("Newest title");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });
});

describe("reuseUnchangedThreadShells", () => {
  const link = prLink(3);
  const linked = { ...v2ThreadShell, pullRequests: [link] };
  const other = { ...v2ThreadShell, id: ThreadId.make("thread-other"), title: "Other" };

  it("keeps the previous object for an unchanged row, even without its deferred links", () => {
    const previous = { ...v2ShellSnapshot, threads: [linked, other] };
    const { pullRequests: _links, ...withoutLinks } = linked;
    const next = reuseUnchangedThreadShells(previous, {
      ...v2ShellSnapshot,
      snapshotSequence: 5,
      threads: [withoutLinks, { ...other, title: "Renamed" }],
    });
    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]).toBe(linked);
    expect(next.threads[1]).not.toBe(other);
    expect(next.threads[1]?.title).toBe("Renamed");
  });

  it("retains only identical lists and preserves the new cursor across a reconnect", () => {
    const previous = { ...v2ShellSnapshot, threads: [linked, other] };
    const same = reuseUnchangedThreadShells(previous, {
      ...previous,
      snapshotSequence: 22,
      threads: [{ ...linked }, { ...other }],
    });
    expect(same.threads).toBe(previous.threads);
    expect(same.snapshotSequence).toBe(22);
    const reordered = reuseUnchangedThreadShells(previous, {
      ...previous,
      threads: [{ ...other }, { ...linked }],
    });
    expect(reordered.threads[0]).toBe(other);
    expect(reordered.threads[1]).toBe(linked);
    const shorter = reuseUnchangedThreadShells(previous, { ...previous, threads: [{ ...linked }] });
    expect(shorter.threads).toHaveLength(1);
    expect(shorter.threads[0]).toBe(linked);
    const appended = reuseUnchangedThreadShells(shorter, {
      ...previous,
      threads: [{ ...linked }, other],
    });
    expect(appended.threads[0]).toBe(linked);
    expect(appended.threads[1]).toBe(other);
    expect(reuseUnchangedThreadShells(previous, { ...previous, threads: [] }).threads).toEqual([]);
  });

  it("clears a link omitted from an authoritative snapshot even when every id is in order", () => {
    const previous = { ...v2ShellSnapshot, threads: [linked, other] };
    const { pullRequests: _links, ...unlinked } = linked;
    const current = reuseUnchangedThreadShells(
      previous,
      {
        ...previous,
        threads: [unlinked, { ...other }],
      },
      false,
    );
    expect(current.threads[0]).toBe(unlinked);
    expect(current.threads[0]?.pullRequests).toBeUndefined();
    expect(current.threads[1]).toBe(other);
  });
});

describe("applyShellStreamEvents", () => {
  const row = (id: string) => ({ ...v2ThreadShell, id: ThreadId.make(id) });
  const a = row("a");
  const b = row("b");
  const unchanged = row("unchanged");
  const archived = row("archived");
  const oldArchive = row("old-archive");
  const added = row("new");
  const update = (
    sequence: number,
    thread: typeof v2ThreadShell,
    location: "active" | "archive" = "active",
  ): ShellStreamEvent => ({ kind: "thread.updated", sequence, location, thread });
  const remove = (sequence: number, thread: typeof v2ThreadShell): ShellStreamEvent => ({
    kind: "thread.removed",
    sequence,
    location: "active",
    threadId: thread.id,
  });

  it("matches sequential mixed deltas, including remove/reinsert order and stale events", () => {
    const otherProject = { ...v2Project, id: ProjectId.make("other-project") };
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [{ ...v2Project, repositoryIdentity }, otherProject],
      threads: [a, b, unchanged],
      archivedThreads: [archived, oldArchive],
    };
    const events: Array<ShellStreamEvent> = [
      update(5, { ...b, title: "Renamed" }),
      remove(5, a),
      remove(6, a),
      update(7, a),
      update(8, b, "archive"),
      update(9, archived),
      update(10, oldArchive, "archive"),
      update(11, added),
      remove(12, { ...a, id: ThreadId.make("missing") }),
      remove(11, added),
      remove(13, added),
      update(14, added),
      update(15, { ...archived }),
      { kind: "project.updated", sequence: 16, project: { ...v2Project, title: "Updated" } },
      { kind: "project.updated", sequence: 17, project: { ...v2Project, workspaceRoot: "/moved" } },
      { kind: "project.removed", sequence: 18, projectId: v2Project.id },
      { kind: "project.updated", sequence: 19, project: v2Project },
    ];
    const sequential = events.reduce(applyShellStreamEvent, seed);
    const next = applyShellStreamEvents(seed, events);
    expect(next).toEqual(sequential);
    expect(next.threads.map((row) => row.id)).toEqual([unchanged.id, a.id, archived.id, added.id]);
    expect(next.threads[0]).toBe(unchanged);
    expect(next.threads[2]).toBe(archived);
    expect(next.projects[0]).toBe(otherProject);
    expect(next.archivedThreads).toEqual([]);
    expect(seed.threads).toEqual([a, b, unchanged]);
    expect(seed.archivedThreads).toEqual([archived, oldArchive]);
    // Identity retention must use the latest project in this batch.
    expect(applyShellStreamEvents(seed, events.slice(0, 14)).projects[0]?.repositoryIdentity).toBe(
      repositoryIdentity,
    );
    expect(
      applyShellStreamEvents(seed, events.slice(0, 15)).projects[0]?.repositoryIdentity,
    ).toBeNull();
  });

  it("keeps collection identities for equal rows and rejects stale deltas without indexing", () => {
    const seed = { ...v2ShellSnapshot, threads: [a, b], snapshotSequence: 4 };
    const next = applyShellStreamEvents(seed, [update(5, { ...a }), update(6, { ...b })]);
    expect(next).toEqual(
      [update(5, { ...a }), update(6, { ...b })].reduce(applyShellStreamEvent, seed),
    );
    expect(next.threads).toBe(seed.threads);
    expect(next.projects).toBe(seed.projects);
    expect(next.archivedThreads).toBe(seed.archivedThreads);
    expect(next.snapshotSequence).toBe(6);
    expect(applyShellStreamEvents(seed, [remove(3, a), update(4, b)])).toBe(seed);
    expect(applyShellStreamEvents(seed, [])).toBe(seed);
  });

  it("handles cursor heartbeats and sparse thread.patched deltas preserving untouched fields", () => {
    const later = DateTime.makeUnsafe(DateTime.toEpochMillis(v2Now) + 5_000);
    const tracked = {
      ...a,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [ProviderInstanceId.make("codex")],
    };
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      threads: [tracked, b],
      archivedThreads: [archived],
    };

    const afterCursor = applyShellStreamEvent(seed, { kind: "cursor", sequence: 5 });
    expect(afterCursor.snapshotSequence).toBe(5);
    expect(afterCursor.threads).toBe(seed.threads);
    expect(afterCursor.projects).toBe(seed.projects);
    expect(afterCursor.archivedThreads).toBe(seed.archivedThreads);
    expect(applyShellStreamEvent(afterCursor, { kind: "cursor", sequence: 5 })).toBe(afterCursor);

    const noopPatched = applyShellStreamThreadPatch(tracked, {
      title: tracked.title,
      itemCount: tracked.itemCount,
    });
    expect(noopPatched).toBe(tracked);

    const withSubagents = applyShellStreamThreadPatch(tracked, { runningSubagentCount: 2 });
    expect(withSubagents.runningSubagentCount).toBe(2);
    expect(applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 2 })).toBe(
      withSubagents,
    );
    const zeroSubagents = applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 0 });
    expect(zeroSubagents.runningSubagentCount).toBe(0);

    const mixed: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 6 },
      {
        kind: "thread.patched",
        sequence: 7,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3, visibleItemCount: 3, lastVisitedAt: later, updatedAt: later },
      },
      {
        kind: "thread.patched",
        sequence: 8,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3 },
      },
      {
        kind: "thread.patched",
        sequence: 9,
        location: "archive",
        threadId: b.id,
        patch: { archivedAt: later },
      },
    ];
    const batched = applyShellStreamEvents(seed, mixed);
    const sequential = mixed.reduce(applyShellStreamEvent, seed);
    expect(batched).toEqual(sequential);
    expect(batched.snapshotSequence).toBe(9);
    expect(batched.threads).toHaveLength(1);
    expect(batched.threads[0]?.itemCount).toBe(3);
    expect(batched.threads[0]?.visibleItemCount).toBe(3);
    expect(batched.threads[0]?.lastVisitedAt).toEqual(later);
    expect(batched.threads[0]?.providerInstanceHistory).toEqual([ProviderInstanceId.make("codex")]);
  });

  it("flags missing active thread.patched targets without advancing snapshotSequence past them", () => {
    const seed = { ...v2ShellSnapshot, snapshotSequence: 4, threads: [a] };
    const missingId = ThreadId.make("missing-thread");

    const single = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 5,
        location: "active",
        threadId: missingId,
        patch: { title: "Ghost" },
      },
    ]);
    expect(single.missingPatchTarget).toBe(true);
    expect(single.snapshot).toBe(seed);

    const stale = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 4,
        location: "active",
        threadId: missingId,
        patch: { title: "Stale" },
      },
    ]);
    expect(stale.missingPatchTarget).toBe(false);
    expect(stale.snapshot).toBe(seed);

    const multi = applyShellStreamEventsWithStatus(seed, [
      update(5, { ...a, title: "Applied before gap" }),
      {
        kind: "thread.patched",
        sequence: 6,
        location: "active",
        threadId: missingId,
        patch: { title: "Missing" },
      },
      { kind: "cursor", sequence: 7 },
    ]);
    expect(multi.missingPatchTarget).toBe(true);
    expect(multi.snapshot.snapshotSequence).toBe(5);
    expect(multi.snapshot.threads[0]?.title).toBe("Applied before gap");
  });

  it("preserves unchanged collection references on single-event updates and removals", () => {
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [v2Project],
      threads: [a, b],
      archivedThreads: [],
    };
    const patched = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 5,
        location: "active",
        threadId: a.id,
        patch: { itemCount: 7 },
      },
    ]);
    expect(patched.missingPatchTarget).toBe(false);
    expect(patched.snapshot.threads[0]?.itemCount).toBe(7);
    expect(patched.snapshot.threads[1]).toBe(b);
    expect(patched.snapshot.archivedThreads).toBe(seed.archivedThreads);

    const updated = applyShellStreamEvent(patched.snapshot, {
      kind: "thread.updated",
      sequence: 6,
      location: "active",
      thread: { ...b, title: "Updated B" },
    });
    expect(updated.threads[0]).toBe(patched.snapshot.threads[0]);
    expect(updated.archivedThreads).toBe(seed.archivedThreads);

    const removedAbsent = applyShellStreamEvent(updated, {
      kind: "thread.removed",
      sequence: 7,
      location: "active",
      threadId: ThreadId.make("absent"),
    });
    expect(removedAbsent.threads).toBe(updated.threads);
    expect(removedAbsent.archivedThreads).toBe(seed.archivedThreads);

    // Cursor heartbeats around a single row change stay on the fast path and preserve other refs.
    const withCursors = applyShellStreamEventsWithStatus(seed, [
      { kind: "cursor", sequence: 5 },
      {
        kind: "thread.patched",
        sequence: 6,
        location: "active",
        threadId: a.id,
        patch: { itemCount: 9 },
      },
      { kind: "cursor", sequence: 7 },
    ]);
    expect(withCursors.missingPatchTarget).toBe(false);
    expect(withCursors.snapshot.snapshotSequence).toBe(7);
    expect(withCursors.snapshot.threads[0]?.itemCount).toBe(9);
    expect(withCursors.snapshot.threads[1]).toBe(b);
    expect(withCursors.snapshot.projects).toBe(seed.projects);
    expect(getThreadShellSingleReplacement(seed.threads, withCursors.snapshot.threads)).toEqual({
      index: 0,
      prevRow: a,
      nextRow: withCursors.snapshot.threads[0],
    });
  });

  it("keeps projects reference-stable for no-op project.updated events in multi-event batches", () => {
    const projectWithIdentity = { ...v2Project, repositoryIdentity };
    const seed = {
      ...v2ShellSnapshot,
      snapshotSequence: 4,
      projects: [projectWithIdentity],
      threads: [a, b],
      archivedThreads: [],
    };
    const next = applyShellStreamEvents(seed, [
      {
        kind: "project.updated",
        sequence: 5,
        project: { ...v2Project, repositoryIdentity: null },
      },
      {
        kind: "thread.patched",
        sequence: 6,
        location: "active",
        threadId: a.id,
        patch: { itemCount: 5 },
      },
      {
        kind: "thread.patched",
        sequence: 7,
        location: "active",
        threadId: a.id,
        patch: { itemCount: 6 },
      },
    ]);
    expect(next.projects).toBe(seed.projects);
    expect(next.threads[0]?.itemCount).toBe(6);
    expect(getThreadShellSingleReplacement(seed.threads, next.threads)).toEqual({
      index: 0,
      prevRow: a,
      nextRow: next.threads[0],
    });
  });
});

describe("decodeShellSnapshotDeferringPullRequests with compact wire", () => {
  const encodeHttp = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
  const decodeHttp = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
  const encodeCompactWire = (snapshot: OrchestrationV2ShellHttpSnapshot) =>
    JSON.parse(JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })));
  const link = prLink(99);

  it.live(
    "preserves absent pullRequests separately from [] so reuseUnchangedThreadShells retains prior links",
    () =>
      Effect.gen(function* () {
        const plainId = ThreadId.make("thread-plain");
        const omittedId = ThreadId.make("thread-omitted");
        const { pullRequests: _omittedLinks, ...omittedThread } = {
          ...v2ThreadShell,
          id: omittedId,
          lineage: { ...v2ThreadShell.lineage, rootThreadId: omittedId },
        };
        const wire = encodeCompactWire({
          ...v2ShellSnapshot,
          snapshotSequence: 12,
          threads: [
            { ...v2ThreadShell, pullRequests: [link] },
            {
              ...v2ThreadShell,
              id: plainId,
              lineage: { ...v2ThreadShell.lineage, rootThreadId: plainId },
              pullRequests: [],
            },
            omittedThread,
          ],
        });

        const decoded: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(wire);
        expect(decoded.threads[0]?.id).toBe(v2ThreadShell.id);
        expect(decoded.threads[0]?.pullRequests).toBeUndefined();
        expect(decoded.threads[1]?.id).toBe(plainId);
        expect(decoded.threads[1]?.pullRequests).toBeUndefined();
        expect(decoded.threads[2]?.id).toBe(omittedId);
        expect(decoded.threads[2]?.pullRequests).toBeUndefined();
        expect(decoded.loadPullRequests).toBeDefined();

        const previousSnapshot = decodeHttp(
          encodeCompactWire({
            ...v2ShellSnapshot,
            snapshotSequence: 11,
            threads: [{ ...v2ThreadShell, pullRequests: [link] }],
          }),
        );
        const previousLinked = previousSnapshot.threads[0]!;
        const reusedDeferred = reuseUnchangedThreadShells(previousSnapshot, decoded);
        expect(reusedDeferred.threads[0]).toBe(previousLinked);
        expect(reusedDeferred.threads[0]?.pullRequests).toEqual([link]);

        const filled = yield* decoded.loadPullRequests!;
        expect(filled.get(v2ThreadShell.id)).toEqual([link]);
        expect(filled.get(plainId)).toEqual([]);
        expect(filled.has(omittedId)).toBe(false);

        const { pullRequests: _stripped, ...withoutPullRequests } = v2ThreadShell;
        const decodedOmitted: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(
            encodeCompactWire({
              ...v2ShellSnapshot,
              snapshotSequence: 13,
              threads: [withoutPullRequests],
            }),
          );
        expect(decodedOmitted.loadPullRequests).toBeUndefined();
        expect(decodedOmitted.threads[0]?.pullRequests).toBeUndefined();
        const reusedOmitted = reuseUnchangedThreadShells(previousSnapshot, decodedOmitted);
        expect(reusedOmitted.threads[0]).toBe(previousLinked);

        const decodedExplicitEmpty = decodeHttp(
          encodeCompactWire({
            ...v2ShellSnapshot,
            snapshotSequence: 14,
            threads: [{ ...v2ThreadShell, pullRequests: [] }],
          }),
        );
        expect(decodedExplicitEmpty.threads[0]?.pullRequests).toEqual([]);
        const replacedWithEmpty = reuseUnchangedThreadShells(
          previousSnapshot,
          decodedExplicitEmpty,
        );
        expect(replacedWithEmpty.threads[0]).not.toBe(previousLinked);
        expect(replacedWithEmpty.threads[0]?.pullRequests).toEqual([]);

        // Non-common rows (extra keys, untrimmed ids) fall back to Effect Schema cleanly.
        const unusualWire = encodeCompactWire({
          ...v2ShellSnapshot,
          snapshotSequence: 15,
          threads: [v2ThreadShell],
        });
        unusualWire.threads[0].unexpectedKey = "drop-me";
        const decodedUnusual = yield* decodeShellSnapshotDeferringPullRequests(unusualWire);
        expect(decodedUnusual.threads[0]?.id).toBe(v2ThreadShell.id);
        expect("unexpectedKey" in (decodedUnusual.threads[0] as Record<string, unknown>)).toBe(
          false,
        );
      }),
  );
});

import { isThreadWorking as isSidebarThreadWorking } from "@cheche/client-runtime/state/thread-inbox";
import { describe, expect, it } from "vite-plus/test";
import { AsyncResult } from "effect/reactivity";
import { resolveThreadListStatus } from "@cheche/client-runtime/state/thread-status";
import {
  deleteSelectedThreadEntries,
  pinOrderKeyBetween,
  resolveThreadStatusPill,
  resolveSidebarDropTarget,
  planSidebarGroupMove,
  planSidebarThreadDrop,
  resolveSidebarReorderableThreadKeys,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  resolveSidebarDropVerb,
} from "./Sidebar.logic";
import { scopeThreadRef, scopedThreadKey } from "@cheche/client-runtime/environment";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@cheche/client-runtime/state/thread-sort";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@cheche/contracts";

import { type Thread } from "../types";

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it("keeps cached requests and terminal outcomes when the connection is lost", () => {
    const thread = { ...baseThread, connectionPhase: "reconnecting" as const };
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingApprovals: true } })?.label,
    ).toBe("Pending Approval");
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingUserInput: true } })?.label,
    ).toBe("Awaiting Input");
    for (const status of ["failed", "completed", "cancelled", "interrupted", "idle"] as const) {
      const online = {
        ...baseThread,
        runtime: { ...baseThread.runtime, status, activeRunId: null },
      };
      const disconnected = { ...online, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListStatus(disconnected)).toBe(resolveThreadListStatus(online));
      expect(resolveThreadStatusPill({ thread: disconnected })).toEqual(
        resolveThreadStatusPill({ thread: online }),
      );
    }
  });

  it("shows failed, not completed, when the unseen run failed", () => {
    const failed = {
      ...baseThread,
      interactionMode: "default" as const,
      latestRun: { ...makeLatestRun(), status: "failed" as const },
      lastVisitedAt: "2026-03-09T10:04:00.000Z",
      runtime: {
        ...baseThread.runtime,
        status: "failed" as const,
        activeRunId: null,
        lastError: "Provider turn failed.",
      },
    };
    expect(resolveThreadStatusPill({ thread: failed })).toMatchObject({
      label: "Failed",
    });
    // The failure sends the thread to the inbox, so its pill must not say it is still waiting.
    const watching = {
      ...failed,
      pendingBackgroundTasks: [
        {
          taskId: "pr-watch",
          description: "Watching pull request #7",
          kind: "monitor" as const,
          awaited: true as const,
        },
      ],
    };
    expect(isSidebarThreadWorking(watching)).toBe(false);
    expect(resolveThreadStatusPill({ thread: watching })).toMatchObject({ label: "Failed" });
    // A run blocked on another thread is still waiting, as its sidebar row says.
    const blocked = {
      ...watching,
      runtime: { ...failed.runtime, status: "running" as const },
      blockedOnThreadWait: true,
    };
    expect(resolveThreadListStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({ label: "Waiting" });
  });
});

describe("pinOrderKeyBetween", () => {
  it("stays strictly ordered under repeated top insertion", () => {
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });
});

describe("dragging", () => {
  const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
  const row = (key: string, section: SidebarSection): SidebarListItem => ({
    kind: "thread",
    key,
    section,
  });
  const items: readonly SidebarListItem[] = [
    marker("pinned-header"),
    row("p1", "pinned"),
    marker("pinned-divider"),
    row("a1", "active"),
    row("a2", "active"),
    marker("working-header"),
    row("w1", "working"),
    marker("settled-header"),
    row("s1", "settled"),
  ];

  it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
    expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
    expect(resolveSidebarDropTarget(items, "p1", "a2")).toMatchObject({
      section: "active",
      pinnedOrder: [],
      activeOrder: ["a1", "a2", "p1"],
    });
    expect(resolveSidebarDropVerb("active", "working")).toBeNull();
  });

  describe("thread groups", () => {
    const member = (key: string, group: string, hidden = false): SidebarListItem => ({
      kind: "thread",
      key,
      section: "active",
      group,
      ...(hidden ? { hidden: true } : {}),
    });
    const heading = (group: string): SidebarListItem => ({
      kind: "group",
      key: `heading:${group}`,
      section: "active",
      group,
    });
    // G is open. H is collapsed, so its member draws no row.
    const grouped: readonly SidebarListItem[] = [
      marker("pinned-header"),
      marker("pinned-divider"),
      row("a", "active"),
      heading("G"),
      member("g1", "G"),
      member("g2", "G"),
      row("b", "active"),
      heading("H"),
      member("h1", "H", true),
      row("c", "active"),
      marker("settled-header"),
      row("s1", "settled"),
    ];
    // Groups sit at their first member, so the row order does not follow the keys.
    const keysById = new Map([
      ["a", "b"],
      ["g1", "d"],
      ["g2", "p"],
      ["b", "h"],
      ["h1", "m"],
      ["c", "t"],
    ]);
    const writable = new Set(keysById.keys());

    it.each([
      { name: "under a heading", drag: "a", over: "heading:G", group: "G", order: "a g1 g2" },
      { name: "between members", drag: "a", over: "g1", group: "G", order: "g1 a g2" },
      { name: "below the last member", drag: "a", over: "g2", group: null, order: "g1 g2 a" },
      { name: "out of its group", drag: "g2", over: "b", group: null, order: "g1 b g2" },
      { name: "last in its own group", drag: "g1", over: "g2", group: "G", order: "g2 g1 b" },
      { name: "above its own group", drag: "g1", over: "heading:G", group: null, order: "g1 g2" },
      { name: "on a collapsed heading", drag: "c", over: "heading:H", group: "H", order: "c h1" },
    ])("a thread dropped $name ends in group $group", ({ drag, over, group, order }) => {
      const target = resolveSidebarDropTarget(grouped, drag, over)!;
      expect(target.group).toBe(group);
      expect(target.activeOrder.join(" ")).toContain(order);
      const plan = planSidebarThreadDrop({
        activeKey: drag,
        activeSection: "active",
        target,
        pinnedOrder: [],
        activeOrder: ["a", "g1", "g2", "b", "h1", "c"],
        pinnedKeysById: new Map(),
        activeKeysById: keysById,
        reorderableKeys: writable,
      });
      // The neighbor rows can hold keys out of order. Only the thread is written, plus the
      // member that takes over as first in the group it led.
      const assignments = plan.kind === "move-active" ? plan.assignments : [];
      expect(assignments.map(({ id }) => id)).toEqual(
        drag === "g1" ? ["g1", "g2"] : drag === "a" && over === "heading:G" ? [] : [drag],
      );
      const keys = new Map([...keysById, ...assignments.map((a) => [a.id, a.orderKey] as const)]);
      const groups = new Map([
        ["g1", "G"],
        ["g2", "G"],
        ["h1", "H"],
      ]);
      if (group === null) groups.delete(drag);
      else groups.set(drag, group);
      const sorted = [...keys.keys()].sort((x, y) => (keys.get(x)! < keys.get(y)! ? -1 : 1));
      const listed = sorted.flatMap((key) => {
        const id = groups.get(key);
        if (id === undefined) return [key];
        const members = sorted.filter((other) => groups.get(other) === id);
        return members[0] === key ? members : [];
      });
      expect(listed).toEqual(target.activeOrder);
    });

    it("moves a group as one block, past another group and never into it", () => {
      expect(resolveSidebarDropTarget(grouped, "heading:G", "s1")).toBeNull();
      const target = resolveSidebarDropTarget(grouped, "heading:G", "heading:H")!;
      expect(target.activeOrder).toEqual(["a", "b", "h1", "g1", "g2", "c"]);
      const assignments = planSidebarGroupMove({
        members: ["g1", "g2"],
        target,
        keysById,
        reorderableKeys: writable,
      })!;
      const [first, second] = assignments.map(({ orderKey }) => orderKey);
      expect("m" < first! && first! < second! && second! < "t").toBe(true);
      expect(
        planSidebarGroupMove({
          members: ["g1", "g2"],
          target,
          keysById,
          reorderableKeys: new Set(["g1"]),
        }),
      ).toBeNull();
    });
  });

  describe("reordering with cached offline configuration", () => {
    const onlineEnvironmentId = EnvironmentId.make("online");
    const offlineEnvironmentId = EnvironmentId.make("offline");
    const capabilities = {
      repositoryIdentity: true,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
    };
    const config = (environmentId: EnvironmentId) => ({
      environment: {
        environmentId,
        label: environmentId,
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion: "0.1.1",
        capabilities,
      },
    });
    const serverConfigs = new Map([
      [onlineEnvironmentId, config(onlineEnvironmentId)],
      [offlineEnvironmentId, config(offlineEnvironmentId)],
    ]);
    const thread = (
      id: string,
      environmentId = onlineEnvironmentId,
      key: string | null = null,
    ) => ({
      id: ThreadId.make(id),
      environmentId,
      createdAt: `2026-03-09T${id === "offline" ? "12" : id === "online" ? "11" : "10"}:00:00.000Z`,
      activeOrderKey: key,
      pinOrderKey: key,
    });
    const keyOf = (entry: ReturnType<typeof thread>) =>
      scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id));
    const planDrop = (input: {
      section: "active" | "pinned";
      rows: ReturnType<typeof thread>[];
      moved: ReturnType<typeof thread>;
      order: ReturnType<typeof thread>[];
      from?: "active" | "pinned";
      connectedEnvironmentIds?: EnvironmentId[];
    }) => {
      const writable = resolveSidebarReorderableThreadKeys({
        threads: input.rows,
        serverConfigs,
        connectedEnvironmentIds: input.connectedEnvironmentIds ?? [onlineEnvironmentId],
      });
      const sort = (rows: typeof input.rows) =>
        input.section === "active"
          ? sortActiveThreadsByOrderKey(rows)
          : sortPinnedThreadsByOrderKey(rows);
      const originalOrder = sort(input.rows).map(keyOf);
      const targetOrder = input.order.map(keyOf);
      const keysById = new Map(
        input.rows.map((entry) => [
          keyOf(entry),
          input.section === "active" ? activeThreadSortKey(entry) : entry.pinOrderKey,
        ]),
      );
      const plan = planSidebarThreadDrop({
        activeKey: keyOf(input.moved),
        activeSection: input.from ?? input.section,
        target: { section: input.section, pinnedOrder: targetOrder, activeOrder: targetOrder },
        pinnedOrder: originalOrder,
        activeOrder: originalOrder,
        pinnedKeysById: keysById,
        activeKeysById: keysById,
        reorderableKeys: writable,
      });
      const assignments =
        plan.kind === "move-active" || plan.kind === "reorder-pinned"
          ? plan.assignments
          : plan.kind === "pin"
            ? [
                ...plan.extraAssignments,
                ...(plan.orderKey === undefined
                  ? []
                  : [{ id: keyOf(input.moved), orderKey: plan.orderKey }]),
              ]
            : [];
      const assignedKeys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
      const actualOrder = sort(
        input.rows.map((entry) => ({
          ...entry,
          activeOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.activeOrderKey,
          pinOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.pinOrderKey,
        })),
      ).map(keyOf);

      return { plan, assignments, actualOrder, targetOrder };
    };

    it.each(["active", "pinned"] as const)("preserves a keyed offline bound in %s", (section) => {
      const bound = thread("offline", offlineEnvironmentId, "m");
      const moved = thread("online", onlineEnvironmentId, "t");
      const result = planDrop({ section, rows: [bound, moved], moved, order: [moved, bound] });

      expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
      expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
      expect(result.actualOrder).toEqual(result.targetOrder);
    });

    it("splits matching pin keys without writing to the offline environment", () => {
      const offline = thread("a", offlineEnvironmentId, "m");
      const online = thread("b", onlineEnvironmentId, "m");
      const moved = thread("c", onlineEnvironmentId, "z");
      const result = planDrop({
        section: "pinned",
        rows: [offline, online, moved],
        moved,
        order: [offline, moved, online],
      });
      expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved), keyOf(online)]);
      expect(result.actualOrder).toEqual(result.targetOrder);
    });
  });
});

describe("planSidebarThreadDrop with grouped sections", () => {
  it("falls back to planPinnedReorder for equal-key or keyless rows when groups exist", () => {
    const plan = planSidebarThreadDrop({
      activeKey: "env:moved",
      activeSection: "pinned",
      target: {
        section: "pinned",
        pinnedOrder: ["env:p1", "env:moved", "env:p2", "env:g1"],
        activeOrder: [],
        bounds: { before: "env:p1", after: "env:p2" },
      },
      pinnedOrder: ["env:p1", "env:p2", "env:moved", "env:g1"],
      pinnedKeysById: new Map([
        ["env:p1", "m"],
        ["env:p2", "m"],
        ["env:moved", "q"],
        ["env:g1", "z"],
      ]),
      reorderableKeys: new Set(["env:p1", "env:p2", "env:moved", "env:g1"]),
      activeOrder: [],
      activeKeysById: new Map(),
    });
    expect(plan.kind).toBe("reorder-pinned");
    if (plan.kind === "reorder-pinned") {
      expect(plan.assignments.length).toBeGreaterThan(0);
    }
  });
});

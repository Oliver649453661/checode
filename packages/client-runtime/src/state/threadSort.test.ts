import { RunId } from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeOrderKeyAt,
  activeSortKeys,
  activeThreadSortKey,
  generateSpreadPinOrderKeys,
  pinnedSortKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  resolveSettledThreadTimestamp,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  sortThreads,
  type SettledThreadTimestampInput,
  type ThreadSortInput,
} from "./threadSort.ts";

type TestThread = { readonly id: string } & ThreadSortInput;

function makeThread(overrides: Partial<TestThread> = {}): TestThread {
  return {
    id: "thread-1",
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    messages: [],
    latestUserMessageAt: null,
    ...overrides,
  };
}

describe("resolveSettledThreadTimestamp", () => {
  it("prefers the persisted settlement stamp over later activity", () => {
    expect(
      resolveSettledThreadTimestamp({
        settledAt: "2026-03-09T10:00:00.000Z",
        latestUserMessageAt: "2026-03-09T11:00:00.000Z",
        latestRun: null,
        updatedAt: "2026-03-09T12:00:00.000Z",
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });
});

describe("sortSettledThreads", () => {
  const settled = (input: {
    id: string;
    settledAt?: string | null;
    latestUserMessageAt?: string | null;
    latestRun?: SettledThreadTimestampInput["latestRun"];
    updatedAt?: string;
  }) => ({
    id: input.id,
    settledAt: input.settledAt ?? null,
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: input.latestRun ?? null,
    updatedAt: input.updatedAt ?? "2026-03-09T09:00:00.000Z",
  });

  it("counts a turn completion as activity for auto-settled threads", () => {
    const sorted = sortSettledThreads([
      settled({ id: "message-only", latestUserMessageAt: "2026-03-09T10:04:00.000Z" }),
      settled({
        id: "completed-later",
        latestUserMessageAt: "2026-03-09T10:00:00.000Z",
        latestRun: {
          runId: RunId.make("run-1"),
          status: "completed",
          assistantMessageId: null,
          requestedAt: "2026-03-09T10:00:00.000Z",
          startedAt: "2026-03-09T10:00:00.000Z",
          completedAt: "2026-03-09T10:30:00.000Z",
        },
      }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["completed-later", "message-only"]);
  });
});

describe("sortThreads", () => {
  it.each(["updated_at"] as const)(
    "preserves references, input order and descending id ties for %s",
    (sortOrder) => {
      const threads = Object.freeze([
        makeThread({ id: "a" }),
        makeThread({ id: "z" }),
        makeThread({ id: "invalid-a", createdAt: "invalid", updatedAt: "invalid" }),
        makeThread({ id: "invalid-z", createdAt: "invalid", updatedAt: "invalid" }),
      ]);
      const sorted = sortThreads(threads, sortOrder);
      expect(sorted).toEqual([threads[1], threads[0], threads[3], threads[2]]);
      expect(sorted[0]).toBe(threads[1]);
      expect(threads[0]?.id).toBe("a");
    },
  );

  it("orders last user message by what the user wrote, not agent messages in the user role", () => {
    const sorted = sortThreads(
      [
        makeThread({
          id: "agent-posted",
          latestUserAuthoredMessageAt: "2026-03-09T10:00:00.000Z",
          latestUserMessageAt: "2026-03-09T10:30:00.000Z",
        }),
        makeThread({
          id: "user-wrote",
          latestUserAuthoredMessageAt: "2026-03-09T10:10:00.000Z",
          latestUserMessageAt: "2026-03-09T10:10:00.000Z",
        }),
      ],
      "updated_at",
    );

    expect(sorted.map((thread) => thread.id)).toEqual(["user-wrote", "agent-posted"]);
  });
});

describe("planPinnedReorder with hidden rows", () => {
  it("materializes keyless rows without overwriting hidden slots", () => {
    const reserved = generateSpreadPinOrderKeys(6);
    const keysById = new Map<string, string | null>([
      ["a", null],
      ["b", null],
      ["c", null],
      ...reserved.map((key, i) => [`hidden-${i}`, key] as const),
    ]);
    const assignments = planPinnedReorder({ orderedIds: ["c", "a", "b"], keysById, movedId: "c" });
    expect(assignments.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => !reserved.includes(key))).toBe(true);
  });
});

describe("generateSpreadPinOrderKeys", () => {
  it.each([1, 676])("leaves unique, insertable keys for %i threads", (count) => {
    const keys = generateSpreadPinOrderKeys(count);
    expect(keys).toHaveLength(count);
    expect(new Set(keys).size).toBe(count);
    expect([...keys].sort()).toEqual(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const before = keys[index - 1] ?? null;
      const after = keys[index]!;
      expect(after).toMatch(/^[a-z]*[b-z]$/);
      const between = pinOrderKeyBetween(before, after);
      expect(between).not.toBeNull();
      expect(between! < after).toBe(true);
      if (before !== null) expect(between! > before).toBe(true);
    }
  });
});

describe("sortActiveThreadsByOrderKey", () => {
  it("keeps new and reopened threads ahead of the saved order", () => {
    const sorted = sortActiveThreadsByOrderKey([
      {
        id: "arranged-first",
        createdAt: "2026-03-09T09:00:00.000Z",
        activeOrderKey: "f",
      },
      {
        id: "new",
        createdAt: "2026-03-09T11:00:00.000Z",
        activeOrderKey: null,
      },
      {
        id: "arranged-last",
        createdAt: "2026-03-09T12:00:00.000Z",
        unsettledAt: "2026-03-09T13:00:00.000Z",
        activeOrderKey: "t",
      },
      {
        id: "reopened",
        createdAt: "2026-03-01T09:00:00.000Z",
        unsettledAt: "2026-03-09T12:00:00.000Z",
      },
    ]);
    expect(sorted.map((thread) => thread.id)).toEqual([
      "reopened",
      "new",
      "arranged-first",
      "arranged-last",
    ]);
  });

  it("places an arranged thread between unarranged ones without arranging them", () => {
    const newer = { id: "newer", createdAt: "2026-03-09T12:00:00.000Z" };
    const older = { id: "older", createdAt: "2026-03-09T10:00:00.000Z", unsettledAt: null };
    const arranged = {
      id: "arranged",
      createdAt: "2026-03-01T09:00:00.000Z",
      activeOrderKey: pinOrderKeyBetween(activeThreadSortKey(newer), activeThreadSortKey(older)),
    };
    const brandNew = { id: "brand-new", createdAt: "2026-03-10T09:00:00.000Z" };
    const saved = { id: "saved", createdAt: "2026-03-11T09:00:00.000Z", activeOrderKey: "b" };
    expect(
      sortActiveThreadsByOrderKey([saved, older, arranged, newer, brandNew]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["brand-new", "newer", "arranged", "older", "saved"]);
  });

  it("keeps group keys strictly monotonic when a later member moves ahead of an unkeyed first member", () => {
    const group = { id: "g", name: "Group" };
    const n = { id: "N", createdAt: "2026-03-09T12:00:00.000Z" };
    const m = { id: "M", createdAt: "2026-03-09T11:00:00.000Z" };
    const movedAboveM = pinOrderKeyBetween(activeThreadSortKey(n), activeThreadSortKey(m))!;
    const g1 = { id: "G1", createdAt: "2026-03-09T10:00:00.000Z", group };
    const g2 = {
      id: "G2",
      createdAt: "2026-03-09T10:05:00.000Z",
      activeOrderKey: movedAboveM,
      activeOrderAt: "2026-03-09T13:00:00.000Z",
      group,
    };
    const g3 = { id: "G3", createdAt: "2026-03-09T10:10:00.000Z", group };
    const rows = [n, m, g1, g2, g3];
    const sorted = sortActiveThreadsByOrderKey(rows);
    expect(sorted.map((thread) => thread.id)).toEqual(["N", "G2", "G1", "G3", "M"]);
    const keys = activeSortKeys(sorted);
    const orderedKeys = sorted.map((thread) => keys.get(thread)!);
    for (let index = 1; index < orderedKeys.length; index += 1) {
      expect(orderedKeys[index - 1]! < orderedKeys[index]!).toBe(true);
    }
  });

  it("does not jump a keyless third active member ahead of the second after swapping the top two back", () => {
    const group = { id: "g", name: "Group" };
    const t1 = {
      id: "T1",
      createdAt: "2026-03-09T10:00:00.000Z",
      activeOrderKey: "d",
      activeOrderAt: "2026-03-09T13:05:00.000Z",
      group,
    };
    const t2 = {
      id: "T2",
      createdAt: "2026-03-09T11:00:00.000Z",
      activeOrderKey: "g",
      activeOrderAt: "2026-03-09T13:00:00.000Z",
      group,
    };
    const t3 = {
      id: "T3",
      createdAt: "2026-03-09T12:00:00.000Z",
      group,
    };
    expect(sortActiveThreadsByOrderKey([t1, t2, t3]).map((t) => t.id)).toEqual(["T1", "T2", "T3"]);

    // Contrast: when T1 moved first and T2 moved down later, T3 stays between T1 and T2.
    const t1First = { ...t1, activeOrderAt: "2026-03-09T13:00:00.000Z" };
    const t2MovedDown = { ...t2, activeOrderAt: "2026-03-09T13:05:00.000Z" };
    expect(sortActiveThreadsByOrderKey([t1First, t2MovedDown, t3]).map((t) => t.id)).toEqual([
      "T1",
      "T3",
      "T2",
    ]);
  });

  it("keeps activeOrderKeyAt strictly decreasing with increasing timestamps", () => {
    const earlier = activeOrderKeyAt(Date.parse("2026-03-09T10:00:00.000Z"));
    const later = activeOrderKeyAt(Date.parse("2026-03-09T10:00:01.000Z"));
    expect(later < earlier).toBe(true);
    expect(earlier.endsWith("n")).toBe(true);
    expect(earlier).toHaveLength(12);
  });
});

describe("sortPinnedThreadsByOrderKey and pinnedSortKeys", () => {
  it("anchors keyless group members behind a keyed member without flipping older members below newer ones", () => {
    const group = { id: "g", name: "Group" };
    const t1 = { id: "T1", createdAt: "2026-03-09T10:00:00.000Z", pinOrderKey: null, group };
    const t2 = { id: "T2", createdAt: "2026-03-09T11:00:00.000Z", pinOrderKey: "m", group };
    const t3 = { id: "T3", createdAt: "2026-03-09T12:00:00.000Z", pinOrderKey: null, group };
    const after = { id: "U", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" };
    const sorted = sortPinnedThreadsByOrderKey([t1, t2, t3, after]);
    expect(sorted.map((thread) => thread.id)).toEqual(["T2", "T1", "T3", "U"]);
    const keys = pinnedSortKeys(sorted);
    expect(sorted.map((thread) => keys.get(thread))).toEqual(["m", "mn", "mnn", "t"]);
  });
});

import { EnvironmentId, ThreadId } from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
  type OrderRow,
} from "./threadOrder.ts";

function makeRow(
  id: string,
  environmentId: string,
  options: {
    readonly key?: string | null;
    readonly section: "pinned" | "active";
    readonly createdAt?: string;
    readonly group?: { readonly id: string; readonly name: string } | null;
  },
): OrderRow {
  const key = options.key ?? null;
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make(environmentId),
    pinOrderKey: options.section === "pinned" ? key : null,
    activeOrderKey: options.section === "active" ? key : null,
    createdAt: options.createdAt ?? "2026-01-01T00:00:00.000Z",
    unsettledAt: null,
    pinnedAt: options.section === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
    ...(options.group ? { group: options.group } : {}),
  };
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a",
  "b",
  "ba",
  "bb",
  "c",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  null,
];

describe("threadOrder pinned group keys and move availability", () => {
  const writableEnv = EnvironmentId.make("env-w");
  const writable = new Set<EnvironmentId>([writableEnv]);

  it("uses derived pinnedSortKeys for keyless pinned group members so drops avoid rewriting offline rows", () => {
    const group = { id: "g", name: "Group" };
    const a = makeRow("a", "env-x", {
      section: "pinned",
      key: "m",
      createdAt: "2026-01-01T10:00:00.000Z",
      group,
    });
    const b = makeRow("b", "env-x", {
      section: "pinned",
      key: null,
      createdAt: "2026-01-01T11:00:00.000Z",
      group,
    });
    const c = makeRow("c", "env-w", {
      section: "pinned",
      key: "t",
      createdAt: "2026-01-01T12:00:00.000Z",
    });
    const incoming = makeRow("x", "env-w", {
      section: "pinned",
      key: null,
      createdAt: "2026-01-01T13:00:00.000Z",
    });
    const plan = createThreadMovePlanner({
      ordered: [a, b, c],
      allThreads: [a, b, c, incoming],
      section: "pinned",
      reorderableEnvironmentIds: writable,
    })(`${writableEnv}:x`, {
      section: "pinned",
      targetId: `${writableEnv}:c`,
      placement: "before",
    });
    expect(plan).not.toBeNull();
    expect(plan).toHaveLength(1);
    expect(plan![0]!.id).toBe(`${writableEnv}:x`);
    expect(plan![0]!.orderKey > "mn" && plan![0]!.orderKey < "t").toBe(true);
  });

  it.each(["pinned", "active"] as const)(
    "computeThreadMoveAvailability matches createThreadMovePlanner across randomized grouped %s sections",
    (section) => {
      const groupA = { id: "ga", name: "Group A" };
      const groupB = { id: "gb", name: "Group B" };
      for (let seed = 1; seed <= 1_500; seed += 1) {
        const rng = makeRng(seed + (section === "active" ? 10_000 : 0));
        const rowCount = 1 + Math.floor(rng() * 10);
        const rows: OrderRow[] = [];
        // Keep group members contiguous, as adjacentGroupMembers produces.
        let index = 0;
        let groupCursor = 0;
        while (index < rowCount) {
          const makeGroup = rng() < 0.35 && groupCursor < 2 && rowCount - index >= 2;
          const span = makeGroup ? 2 + Math.floor(rng() * Math.min(3, rowCount - index - 1)) : 1;
          const group = makeGroup ? (groupCursor++ === 0 ? groupA : groupB) : null;
          for (let offset = 0; offset < span && index < rowCount; offset += 1, index += 1) {
            const environment = rng() < 0.7 ? "env-w" : "env-x";
            const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
            rows.push(
              makeRow(`t${index}`, environment, {
                section,
                key,
                createdAt: `2026-01-01T00:0${index}:00.000Z`,
                group,
              }),
            );
          }
        }
        const hiddenCount = Math.floor(rng() * 3);
        const hidden: OrderRow[] = [];
        for (let h = 0; h < hiddenCount; h += 1) {
          hidden.push(
            makeRow(`h${h}`, rng() < 0.7 ? "env-w" : "env-x", {
              section,
              key: KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null,
              createdAt: `2026-01-01T01:0${h}:00.000Z`,
            }),
          );
        }
        const allThreads = [...rows, ...hidden];
        const planner = createThreadMovePlanner({
          ordered: rows,
          allThreads,
          section,
          reorderableEnvironmentIds: writable,
        });
        const availability = computeThreadMoveAvailability({
          ordered: rows,
          allThreads,
          section,
          reorderableEnvironmentIds: writable,
        });
        for (const row of rows) {
          const movedId = `${row.environmentId}:${row.id}`;
          expect(availability.get(movedId), `${section} seed ${seed} row ${movedId}`).toEqual({
            canMoveUp: planner(movedId, "up") !== null,
            canMoveDown: planner(movedId, "down") !== null,
          });
        }
      }
    },
  );
});

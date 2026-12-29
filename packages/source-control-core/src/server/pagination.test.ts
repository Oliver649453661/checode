import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { collectBoundedPages, foldBoundedPages } from "./pagination.ts";

describe("bounded pagination helpers", () => {
  it.effect("collects pages up to maxPages and marks truncation when more pages remain", () =>
    Effect.gen(function* () {
      const seen: Array<number> = [];
      const result = yield* collectBoundedPages({
        initialCursor: 1,
        maxPages: 3,
        cursorKey: (page) => String(page),
        readPage: (page) => {
          seen.push(page);
          return Effect.succeed({ items: [page * 10, page * 10 + 1], nextCursor: page + 1 });
        },
      });
      assert.deepStrictEqual(seen, [1, 2, 3]);
      assert.deepStrictEqual(result.items, [10, 11, 20, 21, 30, 31]);
      assert.isTrue(result.truncated);
      assert.strictEqual(result.pages, 3);
      assert.strictEqual(result.nextCursor, 4);
    }),
  );

  it.effect("stops immediately on self-cycles and multi-page cursor cycles", () =>
    Effect.gen(function* () {
      const selfLoop = yield* collectBoundedPages({
        initialCursor: "p1",
        maxPages: 10,
        cursorKey: (cursor) => cursor,
        readPage: (cursor) => Effect.succeed({ items: [cursor], nextCursor: "p1" }),
      });
      assert.deepStrictEqual(selfLoop.items, ["p1"]);
      assert.isTrue(selfLoop.truncated);
      assert.strictEqual(selfLoop.pages, 1);

      const transitions: Record<string, string> = { p1: "p2", p2: "p3", p3: "p1" };
      const cycle = yield* collectBoundedPages({
        initialCursor: "p1",
        maxPages: 10,
        cursorKey: (cursor) => cursor,
        readPage: (cursor) => Effect.succeed({ items: [cursor], nextCursor: transitions[cursor]! }),
      });
      assert.deepStrictEqual(cycle.items, ["p1", "p2", "p3"]);
      assert.isTrue(cycle.truncated);
      assert.strictEqual(cycle.pages, 3);
    }),
  );

  it.effect("preserves reverse-page order with prepend and enforces item limits accurately", () =>
    Effect.gen(function* () {
      const prepended = yield* collectBoundedPages<string | null, string, never, never>({
        initialCursor: null,
        maxPages: 5,
        cursorKey: (cursor) => cursor,
        prepend: true,
        readPage: (cursor) =>
          Effect.succeed(
            cursor === null
              ? { items: ["c", "d"], nextCursor: "older" }
              : { items: ["a", "b"], nextCursor: null },
          ),
      });
      assert.deepStrictEqual(prepended.items, ["a", "b", "c", "d"]);
      assert.isFalse(prepended.truncated);

      const limitedExact = yield* collectBoundedPages({
        initialCursor: 1,
        maxPages: 5,
        cursorKey: (page) => String(page),
        limit: 4,
        readPage: (page) =>
          Effect.succeed({
            items: page === 1 ? [1, 2] : [3, 4],
            nextCursor: page === 1 ? 2 : null,
          }),
      });
      assert.deepStrictEqual(limitedExact.items, [1, 2, 3, 4]);
      assert.isFalse(limitedExact.truncated);

      const limitedOverflow = yield* collectBoundedPages({
        initialCursor: 1,
        maxPages: 5,
        cursorKey: (page) => String(page),
        limit: 3,
        readPage: (page) =>
          Effect.succeed({
            items: page === 1 ? [1, 2] : [3, 4],
            nextCursor: page === 1 ? 2 : null,
          }),
      });
      assert.deepStrictEqual(limitedOverflow.items, [1, 2, 3]);
      assert.isTrue(limitedOverflow.truncated);
    }),
  );

  it.effect("supports custom fold state and early stop", () =>
    Effect.gen(function* () {
      const folded = yield* foldBoundedPages({
        initialCursor: 0,
        initialState: 0,
        maxPages: 10,
        cursorKey: (cursor) => String(cursor),
        readPage: (cursor) => Effect.succeed({ page: cursor + 1, nextCursor: cursor + 1 }),
        combine: (sum, page) => {
          const next = sum + page;
          return { state: next, stop: next >= 6 };
        },
      });
      assert.strictEqual(folded.state, 6);
      assert.strictEqual(folded.pages, 3);
      assert.isTrue(folded.truncated);
    }),
  );
});

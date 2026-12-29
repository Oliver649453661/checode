import * as Effect from "effect/Effect";

export interface BoundedPageResult<Cursor, Page> {
  readonly page: Page;
  readonly nextCursor: Cursor | null;
}

export interface BoundedFoldResult<State, Cursor> {
  readonly state: State;
  readonly truncated: boolean;
  readonly pages: number;
  readonly nextCursor: Cursor | null;
}

export interface BoundedCollectionResult<Item, Cursor> {
  readonly items: ReadonlyArray<Item>;
  readonly truncated: boolean;
  readonly pages: number;
  readonly nextCursor: Cursor | null;
}

/**
 * Walks cursor-paginated pages up to `maxPages`, stopping on a null or repeated cursor.
 */
export const foldBoundedPages = Effect.fn("sourceControl.foldBoundedPages")(function* <
  Cursor,
  Page,
  State,
  E,
  R,
>(input: {
  readonly initialCursor: Cursor;
  readonly initialState: State;
  readonly maxPages: number;
  readonly cursorKey: (cursor: Cursor) => string | null;
  readonly readPage: (
    cursor: Cursor,
    state: State,
    pageNumber: number,
  ) => Effect.Effect<BoundedPageResult<Cursor, Page>, E, R>;
  readonly combine: (
    state: State,
    page: Page,
    cursor: Cursor,
    pageNumber: number,
  ) => { readonly state: State; readonly stop?: boolean; readonly truncated?: boolean };
}): Effect.fn.Return<BoundedFoldResult<State, Cursor>, E, R> {
  if (input.maxPages <= 0) {
    return {
      state: input.initialState,
      truncated: true,
      pages: 0,
      nextCursor: input.initialCursor,
    };
  }
  const seenCursors = new Set<string>();
  const initialKey = input.cursorKey(input.initialCursor);
  if (initialKey !== null) seenCursors.add(initialKey);

  let cursor: Cursor = input.initialCursor;
  let state = input.initialState;
  let pages = 0;

  while (pages < input.maxPages) {
    pages += 1;
    const currentCursor: Cursor = cursor;
    const result = yield* input.readPage(currentCursor, state, pages);
    const step = input.combine(state, result.page, currentCursor, pages);
    state = step.state;
    const nextCursor = result.nextCursor;
    if (step.stop === true) {
      return {
        state,
        truncated: step.truncated ?? nextCursor !== null,
        pages,
        nextCursor,
      };
    }
    if (nextCursor === null) {
      return {
        state,
        truncated: step.truncated ?? false,
        pages,
        nextCursor: null,
      };
    }
    const nextKey = input.cursorKey(nextCursor);
    if (nextKey !== null) {
      if (seenCursors.has(nextKey)) {
        return {
          state,
          truncated: true,
          pages,
          nextCursor,
        };
      }
      seenCursors.add(nextKey);
    }
    if (pages >= input.maxPages) {
      return {
        state,
        truncated: true,
        pages,
        nextCursor,
      };
    }
    cursor = nextCursor;
  }

  return {
    state,
    truncated: true,
    pages,
    nextCursor: cursor,
  };
});

/**
 * Collects items across bounded cursor pages using a mutable accumulator to avoid quadratic copies.
 */
export const collectBoundedPages = Effect.fn("sourceControl.collectBoundedPages")(function* <
  Cursor,
  Item,
  E,
  R,
>(input: {
  readonly initialCursor: Cursor;
  readonly maxPages: number;
  readonly cursorKey: (cursor: Cursor) => string | null;
  readonly readPage: (
    cursor: Cursor,
    collectedCount: number,
    pageNumber: number,
  ) => Effect.Effect<
    { readonly items: ReadonlyArray<Item>; readonly nextCursor: Cursor | null },
    E,
    R
  >;
  readonly limit?: number;
  readonly prepend?: boolean;
  readonly stopOnEmpty?: boolean;
}): Effect.fn.Return<BoundedCollectionResult<Item, Cursor>, E, R> {
  const chunks: Array<ReadonlyArray<Item>> = [];
  const items: Array<Item> = [];
  const limit = input.limit;
  const prepend = input.prepend === true;
  const stopOnEmpty = input.stopOnEmpty === true;

  const folded = yield* foldBoundedPages<Cursor, ReadonlyArray<Item>, number, E, R>({
    initialCursor: input.initialCursor,
    initialState: 0,
    maxPages: input.maxPages,
    cursorKey: input.cursorKey,
    readPage: (cursor, count, pageNumber) =>
      input.readPage(cursor, count, pageNumber).pipe(
        Effect.map(({ items: batch, nextCursor }) => ({
          page: batch,
          nextCursor: stopOnEmpty && batch.length === 0 ? null : nextCursor,
        })),
      ),
    combine: (count, batch) => {
      if (prepend) {
        chunks.push(batch);
      } else {
        for (const item of batch) items.push(item);
      }
      const nextCount = count + batch.length;
      if (limit !== undefined && nextCount >= limit) {
        return { state: nextCount, stop: true, ...(nextCount > limit ? { truncated: true } : {}) };
      }
      return { state: nextCount };
    },
  });

  if (prepend) {
    for (let index = chunks.length - 1; index >= 0; index--) {
      for (const item of chunks[index]!) items.push(item);
    }
  }
  const truncated = folded.truncated || (limit !== undefined && items.length > limit);
  return {
    items: limit !== undefined && items.length > limit ? items.slice(0, limit) : items,
    truncated,
    pages: folded.pages,
    nextCursor: folded.nextCursor,
  };
});

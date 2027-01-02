import { OrchestrationV2ThreadShellJson } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makeJsonRowReader } from "./jsonRowReader.ts";
import { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const decodeEnvelope = Schema.decodeUnknownEffect(
  StoredOrchestrationShellSnapshot.mapFields((fields) => ({
    ...fields,
    snapshot: fields.snapshot.mapFields((snapshotFields) => ({
      ...snapshotFields,
      threads: Schema.Array(Schema.Unknown),
      archivedThreads: Schema.Array(Schema.Unknown),
    })),
  })),
);
const decodeRow = Schema.decodeUnknownEffect(OrchestrationV2ThreadShellJson);

const { modelSelection, pendingBackgroundTasks } = OrchestrationV2ThreadShellJson.fields;
const decodeModelSelection = Schema.decodeUnknownOption(modelSelection);
const decodePendingBackgroundTasks = Schema.decodeUnknownOption(pendingBackgroundTasks);

const UNSET = Symbol("unset");

/** High-duplication struct fields (such as modelSelection) decode once per cache read. */
function memoize(decode: (value: unknown) => Option.Option<unknown>) {
  let nullDecoded: unknown = UNSET;
  let jsonDecoded: Map<string, unknown> | undefined;
  return (value: unknown) => {
    if (value === null) {
      if (nullDecoded === UNSET) nullDecoded = Option.getOrUndefined(decode(value));
      return nullDecoded;
    }
    jsonDecoded ??= new Map();
    const key = JSON.stringify(value);
    if (!jsonDecoded.has(key)) jsonDecoded.set(key, Option.getOrUndefined(decode(value)));
    return jsonDecoded.get(key);
  };
}

// Most rows carry []; non-empty tasks are unique per thread so JSON.stringify memoization misses.
function readPendingBackgroundTasks(decode: (value: unknown) => Option.Option<unknown>) {
  return (value: unknown) => {
    if (Array.isArray(value) && value.length === 0) return [];
    return Option.getOrUndefined(decode(value));
  };
}

export function makeMemoizedThreadShellRowReader(
  options: {
    readonly decodeModelSelection?: (value: unknown) => Option.Option<unknown>;
    readonly decodePendingBackgroundTasks?: (value: unknown) => Option.Option<unknown>;
  } = {},
) {
  return makeJsonRowReader(OrchestrationV2ThreadShellJson, {
    modelSelection: memoize(options.decodeModelSelection ?? decodeModelSelection),
    pendingBackgroundTasks: readPendingBackgroundTasks(
      options.decodePendingBackgroundTasks ?? decodePendingBackgroundTasks,
    ),
  });
}

/**
 * Decodes a parsed stored shell exactly like `StoredOrchestrationShellSnapshot`, but runs the row
 * codec only for rows that are not in the form this app encodes.
 */
export const decodeStoredShellRows = Effect.fnUntraced(function* (parsed: unknown) {
  const envelope = yield* decodeEnvelope(parsed);
  const readRow = makeMemoizedThreadShellRowReader();
  const decodeRows = Effect.fnUntraced(function* (rows: ReadonlyArray<unknown>) {
    const decoded: Array<OrchestrationV2ThreadShellJson> = [];
    for (const row of rows) decoded.push(readRow(row) ?? (yield* decodeRow(row)));
    return decoded;
  });
  const threads = yield* decodeRows(envelope.snapshot.threads);
  const archivedThreads = yield* decodeRows(envelope.snapshot.archivedThreads);
  return { ...envelope, snapshot: { ...envelope.snapshot, threads, archivedThreads } };
});

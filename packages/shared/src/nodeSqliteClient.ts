import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Borrower, Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Ignored for in-memory databases, which cannot share a second connection. */
  readonly readerWorker?: boolean | undefined;
  /** Number of concurrent read-only SQLite worker threads (defaults to 4). */
  readonly readerPoolSize?: number | undefined;
  /** Runs the writer and WAL checkpoints off the event loop. Ignored for in-memory databases. */
  readonly writerWorker?: boolean | undefined;
}

// SqlClient masks transaction acquisition, so readOnly carries the caller's interruption policy.
const ReadOnly = Context.Reference<typeof Effect.interruptible | undefined>(
  "@cheche/shared/nodeSqliteClient/ReadOnly",
  { defaultValue: () => undefined },
);

/** Wrap the whole transaction; existing write transactions retain the writer, and writes on the reader fail as readonly. */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(Effect.provideService(effect, ReadOnly, restore)),
  );

interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

interface ConnectionOwner {
  readonly fiberId: number;
  readonly name: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

const connectionOwner = (fiber: Fiber.Fiber<unknown, unknown>): ConnectionOwner => {
  const current = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (current?._tag !== "Span") return { fiberId: fiber.id, name: "untraced" };
  let span: Tracer.Span = current;
  while (span.name === "sqlite" || span.name === "sql.transaction") {
    const parent: Tracer.AnySpan | undefined = Option.getOrUndefined(span.parent);
    if (parent?._tag !== "Span") break;
    span = parent;
  }
  return { fiberId: fiber.id, name: span.name, traceId: span.traceId, spanId: span.spanId };
};

const annotateAcquired = (
  fiber: Fiber.Fiber<unknown, unknown>,
  acquired: Acquired | undefined,
  ownerAtWaitStart?: ConnectionOwner,
) => {
  const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
  if (ownerAtWaitStart !== undefined) {
    span.attribute("db.lock_owner_at_start.fiber_id", ownerAtWaitStart.fiberId);
    span.attribute("db.lock_owner_at_start.name", ownerAtWaitStart.name);
    if (ownerAtWaitStart.traceId !== undefined) {
      span.attribute("db.lock_owner_at_start.trace_id", ownerAtWaitStart.traceId);
    }
    if (ownerAtWaitStart.spanId !== undefined) {
      span.attribute("db.lock_owner_at_start.span_id", ownerAtWaitStart.spanId);
    }
  }
};

const TransactionAcquire = Context.Reference<
  | {
      acquired?: Acquired;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@cheche/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

const checkNodeSqliteCompat = Effect.fn("checkNodeSqliteCompat")(function () {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
});

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return classifySqliteError(cause, { message, operation });
};

// SQLite retains text/blob bindings until rebind or finalization; node:sqlite cannot clear them.
const LARGE_BINDING_BYTES = 64 * 1024;
const PREPARE_CACHE_SIZE = 1024;
// Variable-length IN (?, ?, ...) lists compile to distinct SQL per length and evict hot queries.
const isDynamicInList = (sql: string): boolean => /\bIN\s*\(\s*\?(?:\s*,\s*\?){8,}\s*\)/i.test(sql);
const shouldCacheStatement = (sql: string, params: ReadonlyArray<unknown>): boolean =>
  !hasLargeBinding(params) && !isDynamicInList(sql);

const isBlob = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value);

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    let textUnits = 0;
    let blobBytes = 0;
    const visitEstimate = (value: unknown): boolean => {
      if (typeof value === "string") {
        textUnits += value.length;
      } else if (isBlob(value)) {
        blobBytes += value.byteLength;
      }
      return blobBytes + textUnits > LARGE_BINDING_BYTES;
    };
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          if (visitEstimate(property.value)) return true;
        }
      } else if (visitEstimate(param)) {
        return true;
      }
    }
    // Each UTF-16 unit takes at most three UTF-8 bytes; measure only ambiguous bindings.
    if (blobBytes + 3 * textUnits <= LARGE_BINDING_BYTES) {
      return false;
    }
    let exactBytes = blobBytes;
    const visitExact = (value: unknown): boolean => {
      if (typeof value === "string") {
        exactBytes += Buffer.byteLength(value, "utf8");
        return exactBytes > LARGE_BINDING_BYTES;
      }
      return false;
    };
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (visitExact(property.value)) return true;
        }
      } else if (visitExact(param)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});
let db;
const received = workerData.received;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  next.exec(
    workerData.readOnly
      ? "PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA mmap_size = 268435456;"
      : "PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -64000; PRAGMA mmap_size = 268435456;",
  );
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  const sqliteVersion = String(next.prepare("SELECT sqlite_version() AS version").get().version);
  db = next;
  parentPort.postMessage({ type: "ready", sqliteVersion });
} catch (error) {
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
}
const statements = new Map();
const statementHasRows = new WeakMap();
const prepare = (sql, cached) => {
  if (!cached) return db.prepare(sql);
  let statement = statements.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  } else {
    statements.delete(sql);
  }
  statements.set(sql, statement);
  return statement;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  if (request.type === "batch") {
    const { id, statements: batch, safeIntegers, savepoints } = request;
    let operation = "open";
    let activeSql;
    let iterator;
    try {
      if (db === undefined) throw new Error("database connection is unavailable");
      operation = "execute";
      for (const savepoint of savepoints) db.exec(savepoint);
      const results = [];
      for (const entry of batch) {
        activeSql = entry.sql;
        operation = "prepare";
        const statement = prepare(entry.sql, entry.cached);
        operation = "execute";
        statement.setReadBigInts(safeIntegers);
        let hasRows = statementHasRows.get(statement);
        if (hasRows === undefined) {
          hasRows = statement.columns().length > 0;
          statementHasRows.set(statement, hasRows);
        }
        if (hasRows) {
          statement.setReturnArrays(false);
          const rows = [];
          iterator = statement.iterate(...entry.params);
          for (const row of iterator) rows.push(row);
          iterator = undefined;
          results.push(rows);
        } else if (/^\\s*PRAGMA\\s+incremental_vacuum\\b/i.test(entry.sql)) {
          statement.all(...entry.params);
          results.push([]);
        } else {
          statement.setReadBigInts(true);
          statement.run(...entry.params);
          results.push([]);
        }
      }
      parentPort.postMessage({ id, rows: results });
    } catch (error) {
      try {
        iterator?.return();
      } catch {}
      if (activeSql !== undefined) statements.delete(activeSql);
      parentPort.postMessage({ id, error: { operation, ...describe(error) } });
    }
    return;
  }
  const { id, sql, params, cached, values, raw, safeIntegers, savepoints } = request;
  let operation = "open";
  let iterator;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    for (const savepoint of savepoints) db.exec(savepoint);
    operation = "prepare";
    const statement = prepare(sql, cached);
    operation = "execute";
    statement.setReadBigInts(safeIntegers);
    let hasRows = statementHasRows.get(statement);
    if (hasRows === undefined) {
      hasRows = statement.columns().length > 0;
      statementHasRows.set(statement, hasRows);
    }
    if (hasRows) {
      statement.setReturnArrays(values);
      let rows = [];
      let bytes = 0;
      let pendingBatch = false;
      let cancelled = false;
      iterator = statement.iterate(...params);
      for (const row of iterator) {
        let rowBytes = 0;
        for (const key in row) {
          const value = row[key];
          rowBytes += typeof value === "string" ? value.length * 2
            : ArrayBuffer.isView(value) ? value.byteLength : 8;
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) {
            Atomics.wait(received, 0, 0);
            if (Atomics.load(received, 0) === 2) {
              cancelled = true;
              break;
            }
          }
          Atomics.store(received, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        bytes += rowBytes;
      }
      if (cancelled) {
        try {
          iterator?.return();
        } catch {}
        Atomics.store(received, 0, 1);
      } else {
        if (pendingBatch) Atomics.wait(received, 0, 0);
        if (Atomics.load(received, 0) === 2) {
          Atomics.store(received, 0, 1);
        } else {
          parentPort.postMessage({ id, rows });
        }
      }
    } else if (!raw && /^\\s*PRAGMA\\s+incremental_vacuum\\b/i.test(sql)) {
      // PRAGMA incremental_vacuum reports 0 columns, so statement.run() only steps once (1 page).
      // Stepping to completion with statement.all() frees all requested pages in one call.
      statement.all(...params);
      parentPort.postMessage({ id, rows: [] });
    } else {
      // A discarded result is read as BigInt: see the same line in the in-process client.
      if (!raw) statement.setReadBigInts(true);
      const result = statement.run(...params);
      parentPort.postMessage({ id, rows: raw ? result : [] });
    }
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    // A failed iterator can report its previous SQLite error when the statement is reused.
    statements.delete(sql);
    parentPort.postMessage({ id, error: { operation, ...describe(error) } });
  }
});
`;

interface WorkerRequest {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
  readonly values: boolean;
  readonly raw: boolean;
}

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready"; readonly sqliteVersion?: string }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerReply =
  | { readonly id: number; readonly rows: ReadonlyArray<any>; readonly more?: boolean }
  | {
      readonly id: number;
      readonly error: WorkerFailure & { readonly operation: "open" | "prepare" | "execute" };
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);
const MAX_CONSECUTIVE_READER_FAILURES = 3;

interface ReaderSlotHealth {
  degraded: boolean;
}

interface ReaderPoolState {
  unavailable: boolean;
  consecutiveFailures: number;
  hasHealthyReader: boolean;
  readonly slots: Array<ReaderSlotHealth>;
}

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly onReply?: () => void;
  readonly onReadyVersion?: (version: string) => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: Connection;
        readonly started: Promise<WorkerStartup>;
      }
    | undefined;
  let nextRequestId = 0;
  // Materialize nested savepoints with the next statement; empty jobs need no worker round trip.
  const pendingSavepoints: string[] = [];
  // Unsent savepoints already dropped by ROLLBACK TO SAVEPOINT do not exist in SQLite when
  // RELEASE SAVEPOINT follows immediately after.
  const skippedSavepoints = new Set<string>();
  // A replacement writer would lose the pragmas callers set on it, such as foreign_keys.
  let writerStopped: string | undefined;

  const start = () => {
    const received = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        allowExtension: false,
        prepareCacheSize: PREPARE_CACHE_SIZE,
        received,
      },
    });
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly maybeWrite: boolean;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      stoppedMessage = message;
      if (options.role === "writer") writerStopped = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) current = undefined;
      for (const [id, request] of pending) {
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if ("type" in reply) {
        if (reply.type === "ready" && reply.sqliteVersion !== undefined) {
          options.onReadyVersion?.(reply.sqliteVersion);
        }
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) {
        // Wake and cancel the worker if a cancelled read is still streaming more batches.
        if ("rows" in reply && reply.more) {
          Atomics.store(received, 0, 2);
          Atomics.notify(received, 0);
        }
        return;
      }
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(received, 0, 1);
        Atomics.notify(received, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      if (request.maybeWrite) {
        options.onReply?.();
      }
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ id: reply.id, rows: request.rows });
      } else {
        request.resume(reply);
      }
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction = readOnly
          ? endsReadTransaction(input.sql)
          : /^\s*ROLLBACK\b/i.test(input.sql);
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const maybeWrite =
          !readOnly && !/^\s*(?:SELECT|PRAGMA|EXPLAIN|BEGIN|SAVEPOINT|RELEASE)\b/i.test(input.sql);
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          pending.set(id, {
            endsTransaction,
            maybeWrite,
            rows: [],
            resume: (reply) =>
              resume(
                "rows" in reply
                  ? Effect.succeed(reply.rows)
                  : Effect.fail(failedWith(reply.error, reply.error.operation)),
              ),
          });
          if (pending.size === 1) worker.ref();
          const cached = input.cached && shouldCacheStatement(input.sql, input.params);
          const message = {
            id,
            safeIntegers,
            ...input,
            cached,
            savepoints: [...pendingSavepoints],
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
            worker.postMessage(message);
          } catch (cause) {
            if (pending.delete(id) && pending.size === 0) {
              worker.unref();
            }
            throw cause;
          }
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
          if (options.role === "writer") return undefined;
          return Effect.sync(() => {
            if (pending.delete(id) && pending.size === 0) {
              worker.unref();
            }
          });
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const requestBatch = (
      statements: ReadonlyArray<readonly [sql: string, params: ReadonlyArray<unknown>]>,
    ) =>
      Effect.withFiber<ReadonlyArray<ReadonlyArray<any>>, SqlError>((fiber) => {
        if (stoppedMessage !== undefined) {
          return Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const maybeWrite =
          !readOnly &&
          statements.some(
            ([sql]) => !/^\s*(?:SELECT|PRAGMA|EXPLAIN|BEGIN|SAVEPOINT|RELEASE)\b/i.test(sql),
          );
        const reply = Effect.callback<ReadonlyArray<ReadonlyArray<any>>, SqlError>((resume) => {
          const id = nextRequestId++;
          pending.set(id, {
            endsTransaction: false,
            maybeWrite,
            rows: [],
            resume: (reply) =>
              resume(
                "rows" in reply
                  ? Effect.succeed(reply.rows)
                  : Effect.fail(failedWith(reply.error, reply.error.operation)),
              ),
          });
          if (pending.size === 1) worker.ref();
          const message = {
            type: "batch" as const,
            id,
            safeIntegers,
            statements: statements.map(([sql, params]) => ({
              sql,
              params,
              cached: shouldCacheStatement(sql, params),
            })),
            savepoints: [...pendingSavepoints],
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
            worker.postMessage(message);
          } catch (cause) {
            if (pending.delete(id) && pending.size === 0) {
              worker.unref();
            }
            throw cause;
          }
          pendingSavepoints.length = 0;
          if (options.role === "writer") return undefined;
          return Effect.sync(() => {
            if (pending.delete(id) && pending.size === 0) {
              worker.unref();
            }
          });
        });
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeBatch(statements) {
        return statements.length === 0 ? Effect.succeed([]) : requestBatch(statements);
      },
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          if (!readOnly && /^SAVEPOINT effect_sql_\d+$/.test(statement)) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(statement);
          if (rollback !== null) {
            const pendingIndex = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
            if (pendingIndex !== -1) {
              for (let index = pendingIndex; index < pendingSavepoints.length; index++) {
                skippedSavepoints.add(pendingSavepoints[index]!.slice("SAVEPOINT ".length));
              }
              pendingSavepoints.splice(pendingIndex);
              return Effect.succeed([]);
            }
          }
          const release = /^RELEASE SAVEPOINT (effect_sql_\d+)$/.exec(statement);
          if (release !== null) {
            if (skippedSavepoints.delete(release[1]!)) {
              return Effect.succeed([]);
            }
            const pendingIndex = pendingSavepoints.lastIndexOf(`SAVEPOINT ${release[1]}`);
            if (pendingIndex !== -1) {
              pendingSavepoints.splice(pendingIndex);
              return Effect.succeed([]);
            }
          }
          if (statement === "COMMIT" || statement === "ROLLBACK") {
            pendingSavepoints.length = 0;
            skippedSavepoints.clear();
          }
          return request({
            sql: statement,
            params: params ?? [],
            cached: false,
            values: false,
            raw: false,
          });
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = { worker, connection, started };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const open = current;
      if (open === undefined) return;
      if (options.role === "writer") {
        await new Promise<void>((resolve) => {
          open.worker.once("exit", () => resolve());
          open.worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          open.worker.postMessage({ type: "close" });
        });
      }
      await open.worker.terminate();
    }),
  );

  const retire = (worker: NodeWorkerThreads.Worker) => {
    if (current?.worker === worker) current = undefined;
    void worker.terminate();
  };

  return Effect.suspend((): Effect.Effect<Connection, SqlError> => {
    if (current === undefined && writerStopped !== undefined) {
      return Effect.fail(failedWith({ message: writerStopped }, "execute"));
    }
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<Connection, SqlError> => {
        const outcome = Option.getOrUndefined(startup);
        if (outcome?.type === "ready") {
          // A late ready event must not hand out a worker retired by another acquire timeout.
          return current === entry
            ? Effect.succeed(entry.connection)
            : Effect.fail(failedWith({ message: `${label} stopped while starting` }, "open"));
        }
        retire(entry.worker);
        return Effect.fail(
          failedWith(
            outcome ?? {
              message: `${label} did not open the database within ${Duration.toMillis(READER_STARTUP_TIMEOUT)} ms`,
            },
            "open",
          ),
        );
      },
    );
  });
});

const startFailure = (error: SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent: Predicate.hasProperty(cause, "code") && cause.code === NOT_WAL,
  };
};

// Isolate single-slot respawn failures once readers are healthy; disable the pool only on
// initial startup failure, non-WAL databases, or repeated consecutive respawn crashes.
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  pool: ReaderPoolState,
  slot: ReaderSlotHealth,
) {
  const acquire = yield* makeWorkerConnection({ filename, role: "reader", readOnly: true });
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();

  const recover = (delay: Duration.Duration): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(acquire),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            pool.unavailable = false;
            pool.consecutiveFailures = 0;
            pool.hasHealthyReader = true;
            for (const candidate of pool.slots) candidate.degraded = false;
            return Effect.logInfo(
              "SQLite reader worker available again; reads use the reader workers",
            );
          }),
        onFailure: (error) => {
          const { reason, permanent } = startFailure(error);
          return permanent
            ? Effect.logInfo(
                "SQLite reader worker retries stopped permanently; reads use the writer",
                { reason },
              )
            : recover(Duration.min(Duration.times(delay, 2), READER_RETRY_MAX_DELAY));
        },
      }),
    );

  return Effect.suspend((): Effect.Effect<Connection | undefined> =>
    pool.unavailable
      ? Effect.undefined
      : acquire.pipe(
          Effect.map((connection) => {
            if (pool.unavailable) return undefined;
            pool.hasHealthyReader = true;
            pool.consecutiveFailures = 0;
            slot.degraded = false;
            return connection;
          }),
          Effect.catch((error) => {
            if (pool.unavailable) return Effect.undefined;
            const { reason, permanent } = startFailure(error);
            slot.degraded = true;
            pool.consecutiveFailures += 1;
            if (
              !permanent &&
              pool.hasHealthyReader &&
              pool.consecutiveFailures <= MAX_CONSECUTIVE_READER_FAILURES
            ) {
              return Effect.logWarning(
                "SQLite reader worker respawn failed; retrying on next read",
                { reason, consecutiveFailures: pool.consecutiveFailures },
              ).pipe(
                Effect.updateContext((_: Context.Context<never>) => context),
                Effect.as(undefined),
              );
            }
            pool.unavailable = true;
            // Pool state belongs to the client: never log or retry with the failed read's services.
            return Effect.logWarning("SQLite reader worker unavailable; reads use the writer", {
              reason,
            }).pipe(
              Effect.andThen(
                permanent ? Effect.void : Effect.forkIn(recover(READER_RETRY_DELAY), scope),
              ),
              Effect.updateContext((_: Context.Context<never>) => context),
              Effect.as(undefined),
            );
          }),
        ),
  );
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const CHECKPOINT_FRAMES = 4_000;
// Under synchronous=NORMAL a power loss can roll back writes since the last sync.
// A reader can delay a checkpoint indefinitely, so this bounds the next attempt only.
const CHECKPOINT_MAX_AGE_MS = 30_000;
const CHECKPOINT_NOTIFY_MS = 50;
// Leave room for a PASSIVE checkpoint's tail before falling back to the writer itself.
const WRITER_BACKSTOP_FRAMES = 20_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let deadline;
let lastAttempt = 0;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // Per-connection setting: whoever wraps the WAL back to frame 0 enforces disk truncation.
    db.exec("PRAGMA journal_size_limit = 134217728;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  let state = frames.get();
  // While a reader pins the WAL, count new frames instead of retrying on every writer reply.
  if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  const added = state.log - Math.max(state.checkpointed, lastAttempt);
  const attempted = added >= workerData.frames || (force && state.log > state.checkpointed);
  if (attempted) {
    lastAttempt = state.log;
    passive.get();
    state = frames.get();
    if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  }
  const pending = state.busy || state.log > state.checkpointed;
  if (force || attempted || !pending) {
    clearTimeout(deadline);
    deadline = undefined;
  }
  // Retry even if a reader pinned frame zero and writes have stopped.
  if (pending) deadline ??= setTimeout(() => run(true), workerData.maxAgeMs);
  else lastAttempt = 0;
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", () => run(false));
`;

const sqliteVersion = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
  } finally {
    db.close();
  }
};

// Returns the writer's per-statement notification, or undefined when the writer checkpoints alone.
const startCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  knownVersion?: string,
) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const version = knownVersion ?? sqliteVersion();
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(checkpointWorkerSource, {
        eval: true,
        workerData: { filename, frames: CHECKPOINT_FRAMES, maxAgeMs: CHECKPOINT_MAX_AGE_MS },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    void worker.terminate();
    runFork(warn(reason));
  };
  worker.on("message", (message: { readonly type?: unknown; readonly message?: unknown }) => {
    if (message?.type === "failed") stop(String(message.message));
  });
  worker.on("error", (cause) => stop(cause.message));
  worker.on("exit", (code) => stop(`exited with code ${code}`));
  // Registering a message listener re-refs the worker port.
  worker.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      stopped = true;
      return worker.terminate();
    }),
  );
  let notification: ReturnType<typeof setTimeout> | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(notification)));
  return () => {
    if (stopped || notification !== undefined) return;
    // @effect-diagnostics-next-line globalTimers:off -- Writer replies arrive outside a fiber and share one trailing check.
    notification = setTimeout(() => {
      notification = undefined;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      if (!stopped) worker.postMessage(0);
    }, CHECKPOINT_NOTIFY_MS);
  };
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite();
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () => {
        const instance = new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        });
        if (isFileDatabase) {
          instance.exec("PRAGMA busy_timeout = 5000;");
        }
        return instance;
      },
      catch: (cause) =>
        new SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const statementIncrementalVacuumCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0;
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => {
          const statement = db.prepare(sql);
          if (/^\s*PRAGMA\s+incremental_vacuum\b/i.test(sql)) {
            statementIncrementalVacuumCache.set(statement, true);
          }
          return statement;
        },
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: PREPARE_CACHE_SIZE,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      shouldCacheStatement(sql, params) ? Cache.get(prepareCache, sql) : prepare(sql);

    const runStatement = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values" = "rows",
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let arrays = false;
        let result: Exit.Exit<ReadonlyArray<unknown>, SqlError>;
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (hasRows(statement)) {
            arrays = mode === "values";
            if (arrays) statement.setReturnArrays(true);
            result = Exit.succeed(statement.all(...(params as any)));
          } else if (mode !== "raw" && statementIncrementalVacuumCache.get(statement) === true) {
            statement.all(...(params as any));
            result = Exit.succeed([]);
          } else {
            // `run` reports the connection's last insert rowid even for BEGIN. One above 2^53
            // throws on conversion after the statement already took effect, so a discarded
            // result is read as BigInt.
            if (mode !== "raw") statement.setReadBigInts(true);
            const value = statement.run(...(params as any));
            result = Exit.succeed(
              mode === "raw" ? (value as unknown as ReadonlyArray<unknown>) : [],
            );
          }
        } catch (cause) {
          result = Exit.fail(
            new SqlError({
              reason: classifyError(cause, "Failed to execute statement", "execute"),
            }),
          );
        }
        if (arrays) {
          try {
            statement.setReturnArrays(false);
          } catch (cause) {
            return Exit.die(
              new SqlError({
                reason: classifyError(
                  cause,
                  "Failed to reset statement result mode",
                  "resetResultMode",
                ),
              }),
            );
          }
        }
        return result;
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, raw ? "raw" : "rows"),
      );
    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, "values"),
      );

    return identity<Connection>({
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeBatch(statements) {
        return Effect.forEach(statements, ([sql, params]) => run(sql, params));
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params);
      },
      executeValuesUnprepared(sql, params) {
        return Effect.flatMap(prepare(sql), (statement) =>
          runStatement(statement, params ?? [], "values"),
        );
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = prepare(sql).pipe(
          Effect.flatMap((statement) => runStatement(statement, params ?? [])),
        );
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
  });

  const semaphore = yield* Semaphore.make(1);
  const writerWorker = options.writerWorker === true && isFileDatabase;
  let checkpointAfterWrite: (() => void) | undefined;
  let writerSqliteVersion: string | undefined;
  const writerConnection: Effect.Effect<Connection, SqlError> = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        onReply: () => checkpointAfterWrite?.(),
        onReadyVersion: (version) => {
          writerSqliteVersion = version;
        },
      })
    : Effect.succeed(yield* makeConnection);
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  // Started after the writer, so it stops first and the writer's close can checkpoint.
  if (writerWorker && options.readonly !== true) {
    checkpointAfterWrite = yield* startCheckpointWorker(options.filename, writerSqliteVersion);
    if (checkpointAfterWrite !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  const readerPool: ReaderPoolState = {
    unavailable: false,
    consecutiveFailures: 0,
    hasHealthyReader: false,
    slots: [],
  };
  const readerPoolSize = Math.max(1, options.readerPoolSize ?? READER_POOL_SIZE);
  const readers =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: readerPoolSize }), () => {
          const health: ReaderSlotHealth = { degraded: false };
          readerPool.slots.push(health);
          return Effect.map(
            Effect.all([makeReader(options.filename, readerPool, health), Semaphore.make(1)]),
            ([acquire, lock]) => ({
              acquire,
              lock,
              health,
              claimed: false,
            }),
          );
        })
      : [];
  // One permit per slot, so a queued read waits for any reader, not one it picked while all were busy.
  const readerAdmission = yield* Semaphore.make(readers.length);

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore;
    readonly connection: Connection;
  }
  const writer = Effect.map(writerConnection, (connection): Target => ({
    name: "writer",
    lock: semaphore,
    connection,
  }));
  let activeWriter: ConnectionOwner | undefined;
  // Callers must run route uninterruptibly and pass `claimed` a finalizer that runs `release` once.
  // Waits use the caller's `restore`, not readOnly's, which may have been captured outside a mask.
  const route = (
    claimed: (release: Effect.Effect<void>) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError> => {
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return writer;
      }
      const claim = Effect.andThen(
        restore(readerAdmission.take(1)),
        Effect.suspend(() => {
          // Holding a permit leaves a slot idle; prefer healthy slots first so one failed respawn
          // does not stall reads while keeping idle slots lazy.
          const reader =
            readers.find((slot) => !slot.claimed && !slot.health.degraded) ??
            readers.find((slot) => !slot.claimed)!;
          reader.claimed = true;
          const release = Effect.andThen(
            Effect.sync(() => {
              reader.claimed = false;
            }),
            readerAdmission.release(1),
          );
          return Effect.as(claimed(release), reader);
        }),
      );
      return Effect.flatMap(
        // A scheduler yield after taking the permit must not precede its release finalizer.
        Effect.provideService(claim, Scheduler.PreventSchedulerYield, true),
        (reader) =>
          Effect.flatMap(
            Effect.provideService(reader.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? writer
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: reader.lock,
                    connection: readerConnection,
                  }),
          ),
      );
    });

  const acquired = (
    target: { readonly name: Acquired["connection"] },
    clock: Clock.Clock,
    start: bigint,
  ): Acquired => ({
    connection: target.name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const borrower: Borrower = (use) =>
    Effect.uninterruptibleMask((restore) => {
      let release: Effect.Effect<void> = Effect.void;
      const claimed = (next: Effect.Effect<void>) =>
        Effect.sync(() => {
          release = next;
        });
      // Started before routing, so lock wait includes waiting for reader admission.
      return Effect.withFiber((fiber) => {
        const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
        return Effect.flatMap(route(claimed, restore), (target) =>
          restore(borrowTarget(target, use, start)),
        );
      }).pipe(Effect.ensuring(Effect.suspend(() => release)));
    });
  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: Connection) => Effect.Effect<A, E, R>,
    start: bigint,
  ): Effect.Effect<A, E, R> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
      const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
      const useConnection = Effect.suspend(() => {
        if (target.name === "writer") activeWriter = owner;
        if (
          fiber.getRef(References.TracerEnabled) &&
          fiber.getRef(Statement.SpanPropagationEnabled)
        ) {
          annotateAcquired(fiber, acquired(target, clock, start), ownerAtWaitStart);
        }
        return use(target.connection);
      });
      const useOwnedConnection =
        target.name === "writer"
          ? Effect.onExit(useConnection, () =>
              Effect.sync(() => {
                if (activeWriter === owner) activeWriter = undefined;
              }),
            )
          : useConnection;
      return target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: Effect.Effect<void>) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), release),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const acquire = Effect.tap(restore(target.lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              if (target.name === "writer" && activeWriter === owner) activeWriter = undefined;
            }).pipe(Effect.andThen(target.lock.release(1))),
          );
        });
        return Effect.as(
          // A scheduler yield after taking the permit must not precede its release finalizer.
          Effect.provideService(acquire, Scheduler.PreventSchedulerYield, true),
          target.connection,
        );
      });
    }),
  );

  const client = yield* Client.make({
    driver: "node:sqlite",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    // BEGIN IMMEDIATE avoids read-then-write SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot resolve.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
  const withTransaction = client.withTransaction;
  return Object.assign(client, {
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        // SqlClient masks setup; acquisition must preserve the caller's interruptibility.
        const pending: {
          acquired?: Acquired;
          ownerAtWaitStart: ConnectionOwner | undefined;
          restore: typeof Effect.interruptible | undefined;
        } = {
          ownerAtWaitStart: undefined,
          restore,
        };
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(fiber, pending.acquired, pending.ownerAtWaitStart);
          pending.restore = undefined;
          return effect;
        });
        return restore(
          withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending)),
        );
      }),
  });
});

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient, SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));

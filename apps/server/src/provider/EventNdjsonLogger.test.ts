// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@cheche/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeEventNdjsonLogStore } from "./EventNdjsonLogger.ts";

const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[[^\]]+\] ([A-Z]+): (.+)$/.exec(line);
  if (!match?.[1] || match[2] === undefined) throw new Error(`invalid log line: ${line}`);
  return { stream: match[1], payload: match[2] };
}

const withTempLog = <A, E, R>(
  fileName: string,
  use: (tempDir: string, basePath: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-provider-log-"))),
    (tempDir) => use(tempDir, NodePath.join(tempDir, fileName)),
    (tempDir) => Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
  );

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    withTempLog("events.log", (_dir, basePath) =>
      Effect.gen(function* () {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const threadId = ThreadId.make("thread-shared-close");
        const native = store.logger("native");
        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* store
          .logger("canonical")
          .write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);
        assert.deepEqual(lines, [
          { stream: "NTIVE", payload: '{"id":"before-close"}' },
          { stream: "CANON", payload: '{"type":"item.completed","id":"after-close"}' },
        ]);
      }),
    ),
  );

  it.effect("summarizes large histories without reading their items", () =>
    withTempLog("events.log", (_dir, basePath) =>
      Effect.gen(function* () {
        const turns = Array.from({ length: 10_000 });
        Object.defineProperty(turns, 0, {
          get: () => {
            throw new Error("history must not be serialized");
          },
        });
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      }),
    ),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    withTempLog("events.log", (_dir, basePath) =>
      Effect.gen(function* () {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        yield* logger.write(
          {
            method: "error",
            params: {
              threadId: "native-thread",
              turnId: "native-turn",
              error: { message: "The provider is unavailable.", code: "overloaded" },
              output: "x".repeat(128 * 1_024),
            },
          },
          threadId,
        );
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      }),
    ),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    withTempLog("provider-native.ndjson", (tempDir, basePath) =>
      Effect.gen(function* () {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        for (let index = 0; index < 10; index += 1) {
          yield* (index % 2 === 0 ? native : canonical).write(
            { type: "session.started", id: `evt-${index}`, payload: "x".repeat(40) },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const files = NodeFS.readdirSync(tempDir);
        assert.include(files, `${fileStem}.1`);
        assert.notInclude(files, `${fileStem}.3`);
      }),
    ),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    withTempLog("events.log", (_dir, basePath) =>
      Effect.gen(function* () {
        const finishedPath = ownedLogPath(basePath, "finished");
        const activePath = ownedLogPath(basePath, "active");
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.isFalse(NodeFS.existsSync(finishedPath));
        assert.isTrue(NodeFS.existsSync(activePath));

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      }),
    ),
  );
});

import {
  EnvironmentId,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as BoundedThreadSnapshotHttp from "./boundedThreadSnapshotHttp.ts";
import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-bounded"),
  label: "Bounded",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const THREAD_ID = ThreadId.make("thread-bounded");
const command = (id: string, ordinal: number): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(id),
  type: "command_execution",
  threadId: THREAD_ID,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed",
  title: null,
  input: id,
  exitCode: 0,
  startedAt: v2Now,
  completedAt: v2Now,
  updatedAt: v2Now,
});
const LOCAL_ITEMS = [command("local-1", 1), command("local-2", 2)];
const DEPENDENCY = command("older-dependency", 0);
const VISIBLE = LOCAL_ITEMS.map((item, position) => ({
  position,
  visibility: "local" as const,
  sourceThreadId: THREAD_ID,
  sourceItemId: item.id,
  item,
}));
const encodeBounded = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot));
const boundedBody = (compact: boolean, idTable = false) =>
  encodeBounded({
    snapshotSequence: 12,
    projection: {
      ...v2Projection,
      thread: {
        ...v2Projection.thread,
        id: THREAD_ID,
        lineage: { ...v2Projection.thread.lineage, rootThreadId: THREAD_ID },
      },
      turnItems: compact ? [DEPENDENCY] : [...LOCAL_ITEMS, DEPENDENCY],
      visibleTurnItems: VISIBLE,
    },
    historyCursor: "bounded-cursor",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 2,
    ...(compact ? { turnItemsOmitLocalVisible: true } : {}),
    ...(idTable ? { idTable: true } : {}),
  });

const loadWith = (fetchFn: typeof fetch) =>
  ThreadSnapshotLoader.ThreadSnapshotLoader.pipe(
    Effect.flatMap((loader) => loader.load(PREPARED, THREAD_ID)),
    Effect.provide(
      Layer.provide(BoundedThreadSnapshotHttp.layer, RpcHttp.layerRemoteHttpClient(fetchFn)),
    ),
  );

describe("boundedThreadSnapshotLoader", () => {
  it.effect.each([
    ["an older server that ignores the opt-in", false, false],
    ["a server that sends compact turnItems", true, false],
    ["a server that also sends an ID table", true, true],
  ] as const)("requests compact turnItems and loads %s", ([, compact, idTable]) =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const result = yield* loadWith((input) => {
        urls.push(String(input));
        return Promise.resolve(Response.json(boundedBody(compact, idTable)));
      });
      const params = new URL(urls[0]!).searchParams;
      for (const flag of [
        "compactTurnItems",
        "compactIds",
        "compactItemBodies",
        "pruneOffWindowMessages",
        "deferWork",
        "deferTurns",
      ]) {
        expect(params.get(flag)).toBe("1");
      }
      expect(result._tag).toBe("present");
      if (result._tag !== "present") return;
      expect(result.snapshot.projection.turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "older-dependency",
      ]);
      expect("turnItemsOmitLocalVisible" in result.snapshot).toBe(false);
      expect(result.history).toEqual({
        historyCursor: "bounded-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 2,
      });
    }),
  );

  it.effect("treats structured EnvironmentResourceNotFoundError from bounded as missing", () =>
    Effect.gen(function* () {
      const result = yield* loadWith((input) => {
        expect(String(input)).toContain(`/api/orchestration/threads/${THREAD_ID}/bounded`);
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentResourceNotFoundError",
              code: "not_found",
              reason: "thread_not_found",
              traceId: "trace-bounded-missing",
            },
            { status: 404 },
          ),
        );
      });
      expect(result).toEqual({ _tag: "missing" });
    }),
  );

  it.effect("uses socket fallback directly when the bounded endpoint has a transient failure", () =>
    Effect.gen(function* () {
      const result = yield* loadWith((input) => {
        expect(String(input)).toContain("/bounded");
        return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
      });
      expect(result).toEqual({ _tag: "unavailable" });
    }),
  );
});

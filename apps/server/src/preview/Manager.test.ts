import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { type PreviewEvent, ThreadId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";

const DRAIN_LIMIT = 100;

interface EventCollector {
  readonly drain: Effect.Effect<ReadonlyArray<PreviewEvent>>;
}

/** The shared live layer retains state between tests; counts need unique thread ids. */
let nextThreadId = 0;
const freshThreadId = () => ThreadId.make(`thread-${++nextThreadId}`);

/** Subscribe synchronously before publishing so the forked consumer cannot miss events. */
const collectEvents = Effect.gen(function* () {
  const manager = yield* PreviewManager.PreviewManager;
  const subscription = yield* manager.subscribeEvents;
  const collector: EventCollector = {
    drain: PubSub.takeUpTo(subscription, DRAIN_LIMIT),
  };
  return collector;
}).pipe(Effect.withSpan("preview.test.collectEvents"));

const layer = PreviewManager.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-preview-manager-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

it.layer(layer)("PreviewManager", (it) => {
  it.effect(
    "uses the host default only for implicit server profiles and preserves explicit partitions",
    () =>
      Effect.gen(function* () {
        const manager = yield* PreviewManager.PreviewManager;
        const threadId = freshThreadId();
        const hostDefaultProfile = { id: "company", name: "Company", kind: "persistent" } as const;
        const fallback = { threadId, profileId: "client", preferHostDefault: true } as const;
        const implicit = yield* manager.open({
          ...fallback,
          hostDefaultProfile,
          runtime: "server",
        });
        expect(implicit).toMatchObject({ profileId: "company", profileLabel: "Company" });
        const explicit = yield* manager.open({
          threadId,
          runtime: "server",
          hostDefaultProfile,
          profileId: "incognito",
        });
        expect(explicit.profileId).toBe("incognito");
        expect(explicit).not.toHaveProperty("profileLabel");
        expect(
          (yield* manager.open({ ...fallback, runtime: "desktop", hostDefaultProfile })).profileId,
        ).toBe("client");
        expect((yield* manager.open({ ...fallback, runtime: "server" })).profileId).toBe("client");
      }),
  );

  it.effect("reissues presentation requests without replaying them on navigation", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const opened = yield* manager.open({ threadId, runtime: "server", reveal: false });
      yield* manager.requestReveal({ threadId, tabId: opened.tabId, force: true });
      const first = (yield* manager.list({ threadId })).sessions[0];
      expect(first?.reveal).toBe(true);
      expect(first?.revealRequest?.force).toBe(true);
      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        serverControlled: true,
        navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dev" },
        canGoBack: false,
        canGoForward: false,
      });
      expect((yield* manager.list({ threadId })).sessions[0]?.revealRequest).toEqual(
        first?.revealRequest,
      );
      yield* manager.requestReveal({ threadId, tabId: opened.tabId, force: false });
      const second = (yield* manager.list({ threadId })).sessions[0];
      expect(second?.revealRequest?.id).not.toBe(first?.revealRequest?.id);
      expect(second?.revealRequest?.force).toBe(false);
      const events = yield* collector.drain;
      const last = events.at(-1);
      expect(last?.type).toBe("navigated");
      if (last?.type === "navigated")
        expect(last.snapshot.revealRequest).toEqual(second?.revealRequest);
    }),
  );

  it.effect(
    "orders list snapshots and events with one monotonic revision and normalizes URLs",
    () =>
      Effect.gen(function* () {
        const threadId = freshThreadId();
        const manager = yield* PreviewManager.PreviewManager;
        const collector = yield* collectEvents;
        const before = yield* manager.list({ threadId });

        const opened = yield* manager.open({ threadId, url: "localhost:5173" });
        expect(opened.tabId.startsWith("tab_")).toBe(true);
        expect(opened.navStatus).toMatchObject({ _tag: "Loading", url: "http://localhost:5173/" });
        yield* manager.reportStatus({
          threadId,
          tabId: opened.tabId,
          navStatus: { _tag: "Success", url: "http://localhost:5173/ready", title: "Ready" },
          canGoBack: true,
          canGoForward: false,
        });

        const events = yield* collector.drain;
        const listed = yield* manager.list({ threadId });
        expect(events).toHaveLength(2);
        expect(events[0]?.type).toBe("opened");
        expect(events[0]?.tabId).toBe(opened.tabId);
        expect(events[0]!.serverEpoch).toBe(listed.serverEpoch);
        expect(events[1]!.serverEpoch).toBe(listed.serverEpoch);
        expect(events[0]!.revision).toBeGreaterThan(before.revision);
        expect(events[1]!.revision).toBeGreaterThan(events[0]!.revision);
        expect(listed.revision).toBe(events[1]!.revision);
        expect(listed.sessions).toHaveLength(1);
      }),
  );

  it.effect("resizes a tab and preserves its viewport across navigation reports", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });

      const resized = yield* manager.resize({
        threadId,
        tabId: opened.tabId,
        viewport: { _tag: "freeform", width: 1024, height: 768 },
      });
      expect(resized.viewport).toEqual({ _tag: "freeform", width: 1024, height: 768 });

      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url: "http://localhost:5173/resized", title: "Resized" },
        canGoBack: true,
        canGoForward: false,
      });
      const listed = yield* manager.list({ threadId });
      expect(listed.sessions[0]?.viewport).toEqual(resized.viewport);

      const events = yield* collector.drain;
      expect(events.map((event) => event.type)).toEqual(["opened", "resized", "navigated"]);
    }),
  );

  it.effect(
    "rejects client status reports for server tabs without changing state or emitting events",
    () =>
      Effect.gen(function* () {
        const threadId = freshThreadId();
        const manager = yield* PreviewManager.PreviewManager;
        const opened = yield* manager.open({ threadId, runtime: "server", reveal: false });
        const collector = yield* collectEvents;
        const before = yield* manager.list({ threadId });
        const input = {
          threadId,
          tabId: opened.tabId,
          navStatus: {
            _tag: "Success" as const,
            url: "http://localhost:5173/changed",
            title: "Changed",
          },
          canGoBack: true,
          canGoForward: true,
        };
        const rejected = yield* manager.reportStatus(input).pipe(Effect.flip);
        expect(rejected._tag).toBe("PreviewControlRequiredError");
        expect(yield* manager.list({ threadId })).toEqual(before);
        expect(yield* collector.drain).toEqual([]);

        const details = {
          httpStatus: 403,
          authNotice: { kind: "http-auth-error", profileId: "work", profileLabel: "Work" },
        } as const;
        yield* manager.reportStatus({ ...input, serverControlled: true, ...details });
        expect((yield* manager.list({ threadId })).sessions[0]).toMatchObject({
          navStatus: input.navStatus,
          canGoBack: true,
          canGoForward: true,
        });
        const events = yield* collector.drain;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: "navigated",
          snapshot: { navStatus: input.navStatus, ...details },
        });
        yield* manager.reportStatus({
          ...input,
          serverControlled: true,
          navStatus: { _tag: "Loading", url: "https://example.test/new", title: "" },
        });
        const current = (yield* manager.list({ threadId })).sessions[0];
        expect(current).not.toHaveProperty("httpStatus");
        expect(current).not.toHaveProperty("authNotice");
      }),
  );

  it.effect("close with explicit tabId removes only that tab", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const a = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const b = yield* manager.open({ threadId, url: "http://localhost:3000" });

      yield* manager.close({ threadId, tabId: a.tabId });

      const list = yield* manager.list({ threadId });
      expect(list.sessions.map((s) => s.tabId)).toEqual([b.tabId]);
    }),
  );
});

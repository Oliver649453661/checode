import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@cheche/client-runtime/state/threads";
import { ThreadId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadProjectionFixture } from "./test-fixtures";

import {
  isThreadRoutePathname,
  isThreadRouteSnapshotAuthoritative,
  resolveActiveThreadRouteRef,
  resolveThreadRouteRenderState,
  resolveThreadRouteTarget,
} from "./threadRoutes";

const renderState = (
  overrides: Partial<Parameters<typeof resolveThreadRouteRenderState>[0]> = {},
) =>
  resolveThreadRouteRenderState({
    bootstrapComplete: isThreadRouteSnapshotAuthoritative("live"),
    serverThreadExists: false,
    serverThreadDeleted: false,
    unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
    draftThreadExists: false,
    ...overrides,
  });

describe("threadRoutes", () => {
  it("matches only the thread's own route pathname", () => {
    const ref = scopeThreadRef("env-1" as never, ThreadId.make("thread-1"));

    expect(isThreadRoutePathname("/env-1/thread-1", ref)).toBe(true);
    expect(isThreadRoutePathname("/env-1/thread-1/", ref)).toBe(true);
    expect(isThreadRoutePathname("/new", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-1/thread-2", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-2/thread-1", ref)).toBe(false);
    expect(isThreadRoutePathname("/draft/thread-1", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-1/thread-1/extra", ref)).toBe(false);

    const encodedRef = scopeThreadRef("env space" as never, ThreadId.make("mcp:example/part"));
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart", encodedRef)).toBe(true);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart/", encodedRef)).toBe(true);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample/part", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%253Aexample%2Fpart", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%ZZexample", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart/extra", encodedRef)).toBe(
      false,
    );
    expect(
      isThreadRoutePathname(
        "/env-1/mcp%253Aexample",
        scopeThreadRef("env-1" as never, ThreadId.make("mcp%3Aexample")),
      ),
    ).toBe(true);
  });

  it("resolves the backing thread while a draft route is being promoted", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });
    const promotedTo = scopeThreadRef("env-2" as never, ThreadId.make("server-thread"));

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo,
      }),
    ).toEqual(promotedTo);
    expect(resolveActiveThreadRouteRef(target, null, promotedTo)).toEqual(promotedTo);
  });

  it.each(["server thread", "draft"] as const)(
    "keeps available %s visible while the shell is cached",
    (source) => {
      expect(
        renderState({
          bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
          serverThreadExists: source === "server thread",
          draftThreadExists: source === "draft",
        }),
      ).toBe("ready");
    },
  );

  it("distinguishes bootstrap loading from a missing or unreachable thread", () => {
    const deleted = { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" as const };
    expect(renderState({ bootstrapComplete: false, unlistedThreadDetail: deleted })).toBe(
      "loading",
    );
    expect(renderState({ unlistedThreadDetail: deleted })).toBe("missing");
    // A link to an environment this app has no connection to never bootstraps.
    expect(renderState({ bootstrapComplete: false, environmentUnreachable: true })).toBe(
      "unreachable",
    );
  });

  it("opens an unlisted server thread once its detail arrives, without waiting for the shell", () => {
    expect(renderState()).toBe("loading");
    expect(
      renderState({
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "synchronizing" },
      }),
    ).toBe("loading");
    expect(
      renderState({
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          error: Option.some("Connection interrupted"),
        },
      }),
    ).toBe("failed");
    expect(
      renderState({
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live",
          data: Option.some(makeThreadProjectionFixture()),
        },
      }),
    ).toBe("ready");
  });

  it.each(["missing", "deleted", "archived"] as const)(
    "redirects an unlisted thread only after detail confirms it is %s",
    (outcome) => {
      const projection = makeThreadProjectionFixture();
      const removedAt = DateTime.makeUnsafe("2026-01-02T00:00:00Z");
      expect(
        renderState({
          unlistedThreadDetail:
            outcome === "missing"
              ? { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" }
              : {
                  ...EMPTY_ENVIRONMENT_THREAD_STATE,
                  status: "live",
                  data: Option.some({
                    ...projection,
                    thread: {
                      ...projection.thread,
                      deletedAt: outcome === "deleted" ? removedAt : null,
                      archivedAt: outcome === "archived" ? removedAt : null,
                    },
                  }),
                },
        }),
      ).toBe("missing");
    },
  );

  it("waits for the live shell before redirecting a deleted thread", () => {
    expect(
      renderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
        serverThreadExists: true,
        serverThreadDeleted: true,
      }),
    ).toBe("loading");
  });
});

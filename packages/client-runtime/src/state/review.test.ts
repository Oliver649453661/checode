import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  WS_METHODS,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";

const ENV_ID = EnvironmentId.make("environment-review-gc");

const makeReviewFixture = Effect.fn("TestReviewGC.makeFixture")(function* () {
  let previewCalls = 0;
  let patchCalls = 0;
  const patchCallsByCwd = new Map<string, number>();

  const client = {
    [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
      Effect.sync((): ReviewDiffPreviewResult => {
        if (input.file !== undefined) {
          patchCalls += 1;
          patchCallsByCwd.set(input.cwd, (patchCallsByCwd.get(input.cwd) ?? 0) + 1);
        } else {
          previewCalls += 1;
        }
        return {
          cwd: input.cwd,
          generatedAt: DateTime.makeUnsafe(previewCalls + patchCalls),
          sources: [
            {
              id: "working-tree",
              kind: "working-tree",
              title: "Uncommitted",
              baseRef: "HEAD",
              headRef: null,
              diff: input.file ? `+${input.file.path}` : "",
              diffHash: `hash-${input.cwd}`,
              truncated: false,
              patchesDeferred: input.file === undefined,
              files: [
                {
                  path: "src/app.ts",
                  previousPath: null,
                  additions: 1,
                  deletions: 0,
                  fingerprint: `fp-${input.cwd}`,
                },
              ],
            },
          ],
        };
      }),
  } as unknown as WsRpcProtocolClient;

  const session = { client } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: ENV_ID,
      label: "Review env",
      httpBaseUrl: "https://review.example.test",
      wsBaseUrl: "wss://review.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);

  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, envRegistry),
      Layer.succeed(EnvironmentQueryStore, null),
    ),
  );

  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

  return {
    review: createReviewEnvironmentAtoms(runtime),
    registry,
    patchCallsByCwd,
  };
});

describe("createReviewEnvironmentAtoms", () => {
  it.effect(
    "re-reads patches only for the user-refreshed preview and pins zero keepAlive nodes after unmount",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const { review, registry, patchCallsByCwd } = yield* makeReviewFixture();
        const previewA: ReviewDiffPreviewInput = {
          cwd: "/repo-a",
          sourceKind: "working-tree",
          metadataOnly: true,
        };
        const previewB: ReviewDiffPreviewInput = {
          cwd: "/repo-b",
          sourceKind: "working-tree",
          metadataOnly: true,
        };
        const previewAtomA = review.diffPreview({ environmentId: ENV_ID, input: previewA });
        const previewAtomB = review.diffPreview({ environmentId: ENV_ID, input: previewB });
        const patchFor = (preview: ReviewDiffPreviewInput) =>
          review.diffFilePatch({
            environmentId: ENV_ID,
            input: {
              request: {
                cwd: preview.cwd,
                sourceKind: "working-tree",
                file: { sourceKind: "working-tree", path: "src/app.ts", previousPath: null },
              },
              cacheKey: `${preview.cwd}:src/app.ts`,
              preview,
            },
          });
        const patchAtomA = patchFor(previewA);
        const patchAtomB = patchFor(previewB);

        const unmounts = [
          registry.mount(previewAtomA),
          registry.mount(previewAtomB),
          registry.mount(patchAtomA),
          registry.mount(patchAtomB),
        ];
        yield* AtomRegistry.getResult(registry, previewAtomA, { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, previewAtomB, { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, patchAtomA, { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, patchAtomB, { suspendOnWaiting: true });
        expect(patchCallsByCwd.get("/repo-a")).toBe(1);
        expect(patchCallsByCwd.get("/repo-b")).toBe(1);

        // User refresh on previewA forces a re-read of previewA's patch without disturbing previewB.
        now = 1;
        review.markDiffPreviewUserRefresh(registry, { environmentId: ENV_ID, input: previewA });
        registry.refresh(previewAtomA);
        yield* AtomRegistry.getResult(registry, previewAtomA, { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, patchAtomA, { suspendOnWaiting: true });
        expect(patchCallsByCwd.get("/repo-a")).toBe(2);
        expect(patchCallsByCwd.get("/repo-b")).toBe(1);

        const flushIdleRemovals = Effect.promise<void>(
          () => new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve))),
        );

        for (const unmount of unmounts) unmount();
        yield* flushIdleRemovals;

        // Mounting + user-refreshing + unmounting 10 more previews, plus 30 unmounted refreshes,
        // adds zero keepAlive nodes beyond the single shared AtomRuntime node.
        const keepAliveBefore = [...registry.getNodes().values()].filter(
          (node) => node.atom.keepAlive,
        ).length;
        for (let i = 0; i < 10; i += 1) {
          const preview: ReviewDiffPreviewInput = {
            cwd: `/repo-extra-${i}`,
            sourceKind: "working-tree",
            metadataOnly: true,
          };
          const previewAtom = review.diffPreview({ environmentId: ENV_ID, input: preview });
          const patchAtom = patchFor(preview);
          const offPreview = registry.mount(previewAtom);
          const offPatch = registry.mount(patchAtom);
          yield* AtomRegistry.getResult(registry, patchAtom, { suspendOnWaiting: true });
          review.markDiffPreviewUserRefresh(registry, { environmentId: ENV_ID, input: preview });
          offPatch();
          offPreview();
        }
        yield* flushIdleRemovals;

        const nodesBefore = registry.getNodes().size;
        for (let i = 0; i < 30; i += 1) {
          review.markDiffPreviewUserRefresh(registry, {
            environmentId: ENV_ID,
            input: { cwd: `/repo-unmounted-${i}`, sourceKind: "working-tree", metadataOnly: true },
          });
        }
        yield* flushIdleRemovals;
        expect(registry.getNodes().size).toBe(nodesBefore);
        const keepAliveAfter = [...registry.getNodes().values()].filter(
          (node) => node.atom.keepAlive,
        ).length;
        expect(keepAliveAfter).toBe(keepAliveBefore);
        expect(keepAliveAfter).toBeLessThanOrEqual(1);
      }),
  );
});

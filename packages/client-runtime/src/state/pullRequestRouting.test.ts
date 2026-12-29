import {
  EnvironmentId,
  ProjectId,
  WS_METHODS,
  type PullRequestInvalidateInput,
  type PullRequestRef,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { PullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";

const ORIGIN_ID = EnvironmentId.make("env-remote-origin");
const ALT_ID = EnvironmentId.make("env-local-alt");
const PROJECT_ID = ProjectId.make("project-pr-routing");

const ORIGIN_TARGET = new PrimaryConnectionTarget({
  environmentId: ORIGIN_ID,
  label: "Remote origin",
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
});
const ALT_TARGET = new PrimaryConnectionTarget({
  environmentId: ALT_ID,
  label: "Local alternate",
  httpBaseUrl: "http://127.0.0.1:4100",
  wsBaseUrl: "ws://127.0.0.1:4100",
});

const makeRoutingFixture = Effect.fn("TestPRRouting.makeFixture")(function* () {
  const altInvalidations: Array<PullRequestInvalidateInput> = [];
  const originInvalidations: Array<PullRequestInvalidateInput> = [];

  const makeSession = (
    envId: EnvironmentId,
    invalidations: Array<PullRequestInvalidateInput>,
  ): RpcSession => {
    const client = {
      [WS_METHODS.pullRequestsRouting]: (ref: PullRequestRef) =>
        Effect.succeed({
          provider: "github",
          host: ref.host ?? "github.com",
          accountId: "acct-1",
          projectTitle: "Repo",
          workspaceRoot: "/repo",
        }),
      [WS_METHODS.pullRequestsRoutingIdentity]: (input: { host: string }) =>
        Effect.succeed({
          provider: "github",
          host: input.host,
          accountId: "acct-1",
        }),
      [WS_METHODS.pullRequestsSummary]: (ref: PullRequestRef) =>
        Effect.succeed({
          ...ref,
          projectId: PROJECT_ID,
          state: "open" as const,
          isDraft: false,
          servedBy: envId,
        }),
      [WS_METHODS.pullRequestsReportState]: () => Effect.void,
      [WS_METHODS.pullRequestsInvalidate]: (input: PullRequestInvalidateInput) =>
        Effect.sync(() => {
          invalidations.push(input);
        }),
    } as unknown as WsRpcProtocolClient;
    return {
      client,
      initialConfig: Effect.succeed({
        environment: { capabilities: { pullRequestChecks: true } },
      } as never),
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    };
  };

  const makeSupervisor = (target: PrimaryConnectionTarget, rpcSession: RpcSession) =>
    Effect.gen(function* () {
      return EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(rpcSession)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
    });

  const originSupervisor = yield* makeSupervisor(
    ORIGIN_TARGET,
    makeSession(ORIGIN_ID, originInvalidations),
  );
  const altSupervisor = yield* makeSupervisor(ALT_TARGET, makeSession(ALT_ID, altInvalidations));
  const supervisors = new Map([
    [ORIGIN_ID, originSupervisor],
    [ALT_ID, altSupervisor],
  ]);

  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map([
      [ORIGIN_ID, { target: ORIGIN_TARGET, profile: Option.none(), enabled: true }],
      [ALT_ID, { target: ALT_TARGET, profile: Option.none(), enabled: true }],
    ]),
  );

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
    environmentId,
    effect,
  ) => {
    const supervisor = supervisors.get(environmentId);
    if (supervisor === undefined) {
      return Effect.fail(new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId }));
    }
    return Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  };

  const environmentRegistry = {
    entries,
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

  const permissions = {
    get: () => Effect.succeed("read-write" as const),
    changes: Stream.empty,
    set: () => Effect.void,
    forget: () => Effect.void,
  };

  const router = createPullRequestRouter();
  const callAsOrigin = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, originSupervisor),
      Effect.provideService(PullRequestRoutingPermissions, permissions),
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
    );

  const prRef = (number: number): PullRequestRef => ({
    projectId: PROJECT_ID,
    host: "github.com",
    repository: "acme/che",
    number,
  });

  return { router, entries, callAsOrigin, prRef, altInvalidations, originInvalidations };
});

describe("createPullRequestRouter routedReads bounds & pruning", () => {
  it.effect("bounds routedReads with LRU cap 256 so hot PRs stay while cold PRs evict", () =>
    Effect.gen(function* () {
      const { router, callAsOrigin, prRef, altInvalidations } = yield* makeRoutingFixture();

      // Route 256 distinct PRs (1..256) through ALT_ID.
      for (let number = 1; number <= 256; number += 1) {
        yield* callAsOrigin(router(WS_METHODS.pullRequestsSummary, prRef(number)));
      }

      // Re-read PR 1 so it moves to MRU, leaving PR 2 as the oldest LRU entry.
      yield* callAsOrigin(router(WS_METHODS.pullRequestsSummary, prRef(1)));

      // Routing one more PR past cap 256 evicts PR 2 and keeps PR 1.
      yield* callAsOrigin(router(WS_METHODS.pullRequestsSummary, prRef(257)));

      altInvalidations.length = 0;
      yield* callAsOrigin(router(WS_METHODS.pullRequestsInvalidate, { reference: prRef(1) }));
      expect(altInvalidations).toHaveLength(1);

      altInvalidations.length = 0;
      yield* callAsOrigin(router(WS_METHODS.pullRequestsInvalidate, { reference: prRef(2) }));
      expect(altInvalidations).toHaveLength(0);
    }),
  );

  it.effect(
    "prunes removed environments from routedReads on invalidation and subsequent requests",
    () =>
      Effect.gen(function* () {
        const { router, entries, callAsOrigin, prRef, altInvalidations } =
          yield* makeRoutingFixture();

        yield* callAsOrigin(router(WS_METHODS.pullRequestsSummary, prRef(42)));

        // Remove ALT_ID from the environment registry.
        yield* SubscriptionRef.set(
          entries,
          new Map([[ORIGIN_ID, { target: ORIGIN_TARGET, profile: Option.none(), enabled: true }]]),
        );

        altInvalidations.length = 0;
        yield* callAsOrigin(router(WS_METHODS.pullRequestsInvalidate, { reference: prRef(42) }));
        expect(altInvalidations).toHaveLength(0);

        // Re-adding ALT_ID later must not revive the pruned routedReads entry.
        yield* SubscriptionRef.set(
          entries,
          new Map([
            [ORIGIN_ID, { target: ORIGIN_TARGET, profile: Option.none(), enabled: true }],
            [ALT_ID, { target: ALT_TARGET, profile: Option.none(), enabled: true }],
          ]),
        );
        yield* callAsOrigin(router(WS_METHODS.pullRequestsInvalidate, { reference: prRef(42) }));
        expect(altInvalidations).toHaveLength(0);
      }),
  );
});

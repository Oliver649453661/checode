import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderKind,
  WS_METHODS,
  type AuthSessionState,
  type PullRequestListEntry,
  type PullRequestRefreshSignal,
} from "@cheche/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import {
  type ConnectionCatalogEntry,
  type ConnectionProfile,
  SshConnectionProfile,
} from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import { PullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";
import {
  EMPTY_PULL_REQUEST_REFRESH_LOG,
  advanceScopedPullRequestRefreshState,
  appendPullRequestRefreshLog,
  createLinkedPullRequestSummaryAtomFamily,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  heldPullRequestListEntriesAtom,
  pullRequestArtifactPage,
  pullRequestHostAnswer,
  pullRequestPendingEditsFor,
  pullRequestRefreshMatchesList,
  pullRequestRefreshMatchesListStats,
  pullRequestRefreshMatchesRef,
  pullRequestRefreshMatchesStack,
} from "./pullRequests.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { executeAtomQuery, queryPersistenceKey } from "./runtime.ts";

class MutationRefused extends Schema.TaggedError<MutationRefused>()("MutationRefused", {}) {}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const LOCAL_ENV_ID = EnvironmentId.make("local-environment");
const P1 = ProjectId.make("project-1");
const P2 = ProjectId.make("project-2");
const P3 = ProjectId.make("project-3");

const actionReference = {
  projectId: P1,
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
};
const actionReply = {
  ...actionReference,
  provider: "github",
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  headBranch: "feature",
  baseBranch: "main",
  state: "merged" as const,
  isDraft: false,
  updatedAt: "2026-10-27T10:00:00Z",
  observedAt: 200,
};
const actionListEntry: PullRequestListEntry = {
  ...actionReply,
  provider: SourceControlProviderKind.make("github"),
  projectTitle: "Web",
  state: "open",
  author: null,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: actionReply.updatedAt,
  viewerReviewRequested: false,
  labels: [],
};
const listResult = (entries: ReadonlyArray<object> = []) => ({
  entries,
  viewers: {},
  providers: [],
  errors: [],
  truncated: false,
  nextCursors: {},
});
const defaultAuthMeta = {
  policy: "remote-reachable" as const,
  bootstrapMethods: [],
  sessionMethods: [],
  sessionCookieName: "test",
};
const grantedSession: AuthSessionState = {
  authenticated: true,
  auth: defaultAuthMeta,
  scopes: [AuthSourceControlWriteScope],
};
const trustedRouting = {
  get: () => Effect.succeed("read-write" as const),
  changes: Stream.empty,
  set: () => Effect.void,
  forget: () => Effect.void,
};

const session = (client: WsRpcProtocolClient): RpcSession => ({
  client: {
    ...client,
    [WS_METHODS.pullRequestsInvalidate]:
      client[WS_METHODS.pullRequestsInvalidate] ?? (() => Effect.void),
  },
  initialConfig: client[WS_METHODS.serverGetConfig]?.({}).pipe(Effect.orDie) ?? Effect.never,
  subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
});
const actionReplyClient = (overrides: Record<string, unknown> = {}) =>
  ({
    [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.never,
    [WS_METHODS.pullRequestsRunAction]: () => Effect.succeed(actionReply),
    ...overrides,
  }) as unknown as WsRpcProtocolClient;
const preparedFor = (target: PrimaryConnectionTarget): PreparedConnection => ({
  environmentId: target.environmentId,
  label: target.label,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: target.wsBaseUrl,
  httpAuthorization: null,
  target,
});
const provideRouterServices = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fixture: {
    readonly environmentRegistry: EnvironmentRegistry.EnvironmentRegistry["Service"];
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  routingPermissions: typeof PullRequestRoutingPermissions.Service | null = trustedRouting,
  authorize: (typeof RpcPermissionGuard.Service)["authorize"] | null = () => Effect.void,
) => {
  const withCore = effect.pipe(
    Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, fixture.environmentRegistry),
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, fixture.supervisor),
  );
  const withAuth =
    authorize === null
      ? withCore
      : Effect.provideService(withCore, RpcPermissionGuard, { authorize });
  return routingPermissions === null
    ? withAuth
    : Effect.provideService(withAuth, PullRequestRoutingPermissions, routingPermissions);
};

const makeTestRuntime = Effect.fn("makeTestRuntime")(function* (
  client: WsRpcProtocolClient,
  localClient?: WsRpcProtocolClient,
  localOrigin = false,
  onAnswer: Parameters<typeof createPullRequestEnvironmentAtoms>[1] = {},
  queryStore: typeof EnvironmentQueryStore.Service = null,
  routingPermissions?: typeof PullRequestRoutingPermissions.Service,
) {
  const originTarget = localOrigin
    ? new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://localhost:3774",
        wsBaseUrl: "ws://localhost:3774",
      })
    : TARGET;
  const localTarget = new PrimaryConnectionTarget({
    environmentId: LOCAL_ENV_ID,
    label: "Local environment",
    httpBaseUrl: "http://localhost:3773",
    wsBaseUrl: "ws://localhost:3773",
  });
  const sessions = new Map<string, AuthSessionState>([
    [originTarget.httpBaseUrl, grantedSession],
    [localTarget.httpBaseUrl, grantedSession],
  ]);
  const setSession = (id: EnvironmentId, state: AuthSessionState) =>
    sessions.set(
      id === localTarget.environmentId ? localTarget.httpBaseUrl : originTarget.httpBaseUrl,
      state,
    );
  const connectionState: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: originTarget,
    state: yield* SubscriptionRef.make(connectionState),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.some(preparedFor(originTarget))),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const localSupervisor = {
    ...supervisor,
    target: localTarget,
    session: yield* SubscriptionRef.make(Option.some(session(localClient ?? client))),
    prepared: yield* SubscriptionRef.make(Option.some(preparedFor(localTarget))),
  };
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map([
        [
          originTarget.environmentId,
          { target: originTarget, profile: Option.none(), enabled: true },
        ],
        ...(localClient === undefined
          ? []
          : [
              [
                localTarget.environmentId,
                { target: localTarget, profile: Option.none(), enabled: true },
              ] as const,
            ]),
      ]),
    ),
    run: (id, eff) =>
      Effect.provideService(
        eff,
        EnvironmentSupervisor.EnvironmentSupervisor,
        id === localTarget.environmentId ? localSupervisor : supervisor,
      ),
    runStream: (id, s) =>
      Stream.provideService(
        s,
        EnvironmentSupervisor.EnvironmentSupervisor,
        id === localTarget.environmentId ? localSupervisor : supervisor,
      ),
    followStream: (id, s) =>
      Stream.provideService(
        s,
        EnvironmentSupervisor.EnvironmentSupervisor,
        id === localTarget.environmentId ? localSupervisor : supervisor,
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((req, url) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(req, Response.json(sessions.get(url.origin) ?? grantedSession)),
      ),
    ),
  );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.provideMerge(PullRequestDiffLoader.layer, httpClientLayer),
      Layer.succeed(EnvironmentQueryStore, queryStore),
      ...(routingPermissions === undefined
        ? []
        : [Layer.succeed(PullRequestRoutingPermissions, routingPermissions)]),
    ),
  );
  const atoms = createPullRequestEnvironmentAtoms(runtime, onAnswer);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (r) =>
    Effect.sync(() => r.dispose()),
  );
  return { runtime, atoms, registry, environmentRegistry, supervisor, localSupervisor, setSession };
});

const mountAndLoad = (
  registry: AtomRegistry.AtomRegistry,
  atoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
) =>
  Effect.forEach(
    atoms,
    (atom) =>
      Effect.sync(() => registry.mount(atom)).pipe(
        Effect.andThen(Effect.promise(() => executeAtomQuery(registry, atom))),
      ),
    { discard: true },
  );

const setupRefreshTest = Effect.fn("setupRefreshTest")(function* (
  overrides: Record<string, unknown>,
) {
  const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
  const subscribed = yield* Deferred.make<void>();
  const client = actionReplyClient({
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input: unknown) => {
      if (typeof overrides.onSubscribe === "function") overrides.onSubscribe(input);
      return Stream.unwrap(
        PubSub.subscribe(signals).pipe(
          Effect.tap(() => Deferred.succeed(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    },
    ...overrides,
  });
  const fixture = yield* makeTestRuntime(client);
  const refreshesAtom = fixture.atoms.refreshes({ environmentId: TARGET.environmentId, input: {} });
  const publish = (
    signal: PullRequestRefreshSignal,
    expectedRev: number,
    mountedAtoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
  ) =>
    Effect.gen(function* () {
      yield* PubSub.publish(signals, signal);
      yield* Effect.callback<void>((resume) => {
        if (AsyncResult.getOrElse(fixture.registry.get(refreshesAtom), () => 0) >= expectedRev)
          return resume(Effect.void);
        const cancel = fixture.registry.subscribe(refreshesAtom, (res) => {
          if (AsyncResult.getOrElse(res, () => 0) >= expectedRev) {
            cancel();
            resume(Effect.void);
          }
        });
        return Effect.sync(cancel);
      });
      yield* Effect.callback<void>((resume) => {
        fixture.registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      for (const atom of mountedAtoms) {
        yield* Effect.callback<void>((resume) => {
          const cur = fixture.registry.get(atom);
          if (cur._tag !== "Initial" && !cur.waiting) return resume(Effect.void);
          const cancel = fixture.registry.subscribe(atom, (res) => {
            if (res._tag !== "Initial" && !res.waiting) {
              cancel();
              resume(Effect.void);
            }
          });
          return Effect.sync(cancel);
        });
      }
    });
  return { ...fixture, subscribed, publish };
});

it("resets a selected artifact on head change and rejects hosts without artifact support", () => {
  const target = {
    environmentId: EnvironmentId.make("dev"),
    input: {
      projectId: ProjectId.make("project"),
      host: "github.com",
      repository: "acme/web",
      number: 7,
    },
  };
  const detail = {
    provider: SourceControlProviderKind.make("github"),
    url: "https://github.com/acme/web/pull/7",
    headSha: "a",
    capabilities: { artifacts: true },
  } as Parameters<typeof pullRequestArtifactPage>[1];
  const selected = {
    revision: pullRequestArtifactPage(target, detail, null)!.revision,
    page: 3,
    expanded: 7,
  };
  expect(pullRequestArtifactPage(target, { ...detail!, headSha: "b" }, selected)).toMatchObject({
    expanded: null,
    target: { input: { page: 1, headSha: "b" } },
  });
  expect(
    pullRequestArtifactPage(
      target,
      { ...detail!, capabilities: { ...detail!.capabilities, artifacts: false } },
      selected,
    ),
  ).toBeNull();
});

it.effect.each([
  { name: "prefers local with matching github account", expect: "local-invalidated" },
  { name: "falls back when local account differs", mismatch: true, expect: "origin" },
  {
    name: "never retries ambiguous mutation failure",
    ambiguous: true,
    expect: "ambiguous-failure",
  },
  { name: "keeps local origin ahead of alternate", localOrigin: true, expect: "origin" },
  {
    name: "returns fast local read without probing",
    localOrigin: true,
    reading: true,
    expect: "origin-read",
  },
  {
    name: "returns successful mutation if invalidation stalls",
    stalls: true,
    expect: "local-invalidated",
  },
  {
    name: "stops dispatch after permission revoked during probe",
    revokeDuringProbe: true,
    expect: "origin",
  },
  {
    name: "stops dispatch after alternate disabled during probe",
    disableDuringProbe: true,
    expect: "origin",
  },
  {
    name: "preserves switched-account rejection on origin",
    localOrigin: true,
    mismatch: true,
    switchedAccount: true,
    expect: "switched-failure",
  },
] as const)("routing: $name", (scenario) =>
  Effect.gen(function* () {
    const invalidationStalled = yield* Deferred.make<void>();
    const calls: string[] = [];
    let trusted = true;
    let disableAlternate = Effect.void;
    const failure = new PullRequestOperationError({
      operation: "switchedAccount" in scenario ? "routeIdentity" : "runAction",
      detail: "lost",
    });
    const clientFor = (local: boolean) => {
      const name = local ? "local" : "origin";
      return {
        [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
          Effect.gen(function* () {
            calls.push(`${name}:identity`);
            if (local && "disableDuringProbe" in scenario) yield* disableAlternate;
            if (local && "revokeDuringProbe" in scenario) trusted = false;
            return {
              host: "github.com",
              provider: "github",
              viewer: "maria",
              accountId: local && "mismatch" in scenario ? "456" : "123",
            };
          }),
        [WS_METHODS.pullRequestsRunAction]: (input: { expectedAccountId?: string }) =>
          Effect.gen(function* () {
            calls.push(`${name}:mutation`);
            if (!local && "switchedAccount" in scenario && input.expectedAccountId === "123")
              return yield* failure;
            if (local && "ambiguous" in scenario) return yield* failure;
          }),
        [WS_METHODS.pullRequestsSummary]: () =>
          Effect.sync(() => {
            calls.push(`${name}:read`);
            return null;
          }),
        [WS_METHODS.pullRequestsInvalidate]: () =>
          Effect.gen(function* () {
            calls.push(`${name}:invalidate`);
            if (!local && "stalls" in scenario) {
              yield* Deferred.succeed(invalidationStalled, undefined);
              return yield* Effect.never;
            }
          }),
      } as unknown as WsRpcProtocolClient;
    };
    const fixture = yield* makeTestRuntime(
      clientFor(false),
      clientFor(true),
      "localOrigin" in scenario,
    );
    disableAlternate = SubscriptionRef.update(
      fixture.environmentRegistry.entries,
      (e) =>
        new Map(
          [...e].map(([id, v]) => [id, id === TARGET.environmentId ? v : { ...v, enabled: false }]),
        ),
    );
    const input = {
      projectId: P1,
      host: "github.com",
      repository: "acme/web",
      number: 7,
      action: "merge" as const,
    };
    const route = createPullRequestRouter();
    const routed = provideRouterServices(
      "reading" in scenario
        ? route(WS_METHODS.pullRequestsSummary, input)
        : route(WS_METHODS.pullRequestsRunAction, input),
      fixture,
      { ...trustedRouting, get: () => Effect.succeed(trusted ? "read-write" : "off") },
    ).pipe(Effect.result);
    const result =
      "stalls" in scenario
        ? yield* Effect.gen(function* () {
            const f = yield* Effect.forkChild(routed);
            yield* Deferred.await(invalidationStalled);
            yield* TestClock.adjust("1 second");
            return yield* Fiber.join(f);
          })
        : yield* routed;
    const mutations = calls.filter((c) => c.endsWith(":mutation"));
    if (scenario.expect === "switched-failure") {
      expect(result).toMatchObject({ _tag: "Failure", failure });
      expect(mutations).toEqual(["origin:mutation"]);
    } else if (scenario.expect === "ambiguous-failure") {
      expect(result).toMatchObject({ _tag: "Failure", failure });
      expect(mutations).toEqual(["local:mutation"]);
    } else if (scenario.expect === "origin-read") expect(calls).toEqual(["origin:read"]);
    else if (scenario.expect === "origin") expect(mutations).toEqual(["origin:mutation"]);
    else {
      expect(mutations).toEqual(["local:mutation"]);
      expect(calls).toContain("origin:invalidate");
    }
  }),
);

it.effect.each([
  { side: "origin", stored: "matching" },
  { side: "origin", stored: "changed" },
  { side: "origin", stored: "missing" },
  { side: "origin", stored: "failed" },
  { side: "destination", stored: "changed" },
] as const)("checks current $side SSH profile before routing ($stored)", ({ side, stored }) =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const identity = { host: "github.com", provider: "github", viewer: "maria", accountId: "123" };
    const client = {
      [WS_METHODS.pullRequestsRouting]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRunAction]: (input: { expectedAccountId?: string }) =>
        input.expectedAccountId
          ? Effect.fail(
              new PullRequestOperationError({ operation: "routeIdentity", detail: "refused" }),
            )
          : Effect.sync(() => void calls.push("source-write")),
      [WS_METHODS.pullRequestsInvalidate]: () => Effect.void,
    } as unknown as WsRpcProtocolClient;
    const alternate = {
      [WS_METHODS.pullRequestsRoutingIdentity]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRunAction]: () =>
        Effect.sync(() => void calls.push("alternate-write")),
      [WS_METHODS.pullRequestsInvalidate]: () => Effect.void,
    } as unknown as WsRpcProtocolClient;
    const fixture = yield* makeTestRuntime(client, alternate);
    const environmentId = side === "origin" ? TARGET.environmentId : LOCAL_ENV_ID;
    const profile = new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "SSH",
      target: { alias: "work", hostname: "work.example.test", username: "maria", port: 22 },
    });
    yield* SubscriptionRef.update(fixture.environmentRegistry.entries, (e) =>
      new Map(e).set(environmentId, {
        target: new SshConnectionTarget({ environmentId, connectionId: "ssh-1", label: "SSH" }),
        profile: Option.some(profile),
        enabled: true,
      }),
    );
    const profiles = new Map<string, ConnectionProfile>();
    if (stored === "matching") profiles.set("ssh-1", profile);
    else if (stored === "changed")
      profiles.set(
        "ssh-1",
        new SshConnectionProfile({
          ...profile,
          target: { ...profile.target, hostname: "other.test" },
        }),
      );
    yield* provideRouterServices(
      createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
        projectId: P1,
        repository: "private/repo",
        number: 7,
        action: "merge",
      }),
      fixture,
    ).pipe(
      Effect.provideService(ConnectionProfileStore.ConnectionProfileStore, {
        get: (id) =>
          stored === "failed"
            ? Effect.fail(
                new ConnectionTransientError({ reason: "remote-unavailable", detail: "down" }),
              )
            : Effect.succeed(Option.fromUndefinedOr(profiles.get(id))),
        put: (next) => Effect.sync(() => void profiles.set(next.connectionId, next)),
        remove: (id) => Effect.sync(() => void profiles.delete(id)),
      }),
    );
    expect(calls).toEqual(stored === "matching" ? ["alternate-write"] : ["source-write"]);
  }),
);

it.effect("denies routed writes without destination permission and blocks untrusted routing", () =>
  Effect.gen(function* () {
    let writes = 0;
    const identity = { host: "github.com", provider: "github", viewer: "test", accountId: "123" };
    const client = {
      [WS_METHODS.pullRequestsRouting]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRoutingIdentity]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRunAction]: () =>
        Effect.sync(() => {
          writes++;
        }),
    } as unknown as WsRpcProtocolClient;
    const fixture = yield* makeTestRuntime(client, client);
    fixture.setSession(LOCAL_ENV_ID, { authenticated: true, scopes: [], auth: defaultAuthMeta });
    const denied = yield* provideRouterServices(
      createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
        projectId: P1,
        repository: "acme/repo",
        number: 1,
        action: "merge",
      }),
      fixture,
      trustedRouting,
      (id, method, input) =>
        createCommandPermissions(fixture.runtime, method).authorize(fixture.registry, id, input),
    ).pipe(Effect.flip);
    expect(denied._tag).toBe("EnvironmentAuthorizationError");
    expect(writes).toBe(0);

    const calls: string[] = [];
    const safeFixture = yield* makeTestRuntime(
      {
        [WS_METHODS.pullRequestsRunAction]: () =>
          Effect.sync(() => void calls.push("source-write")),
      } as unknown as WsRpcProtocolClient,
      {
        [WS_METHODS.pullRequestsRoutingIdentity]: () => Effect.die("untrusted contacted"),
      } as unknown as WsRpcProtocolClient,
    );
    yield* provideRouterServices(
      createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
        projectId: P1,
        repository: "private/repo",
        number: 7,
        action: "merge",
      }),
      safeFixture,
      { ...trustedRouting, get: () => Effect.succeed("off") },
    );
    expect(calls).toEqual(["source-write"]);
  }),
);

it.effect.each(["closed", "draft", "permission", "stack", "method"] as const)(
  "rejects unsafe quick merge (%s) and pins reviewed head",
  (reason) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const client = {
        [WS_METHODS.pullRequestsDetail]: () =>
          Effect.succeed({
            state: reason === "closed" ? "closed" : "open",
            isDraft: reason === "draft",
            headSha: "checked-head",
            capabilities: { actions: ["merge"], stackActions: true },
            viewerPermissions: { actions: reason === "permission" ? [] : ["merge"] },
          }),
        [WS_METHODS.pullRequestsStack]: () => Effect.succeed(reason === "stack" ? {} : null),
        [WS_METHODS.pullRequestsRunAction]: (input: { action: string }) =>
          Effect.sync(() => void calls.push(input.action)),
      } as unknown as WsRpcProtocolClient;
      const { atoms, registry } = yield* makeTestRuntime(client);
      const target = {
        environmentId: TARGET.environmentId,
        input: { projectId: P1, repository: "acme/web", number: 1 },
      };
      const merge = yield* Effect.forkChild(
        Effect.exit(
          atoms.runAction.run(registry, {
            ...target,
            input: {
              ...target.input,
              action: "merge",
              resolveMergeMethod: () => {
                if (reason === "method") throw new Error("none");
                return "squash";
              },
            },
          }),
        ),
        { startImmediately: true },
      );
      const close = yield* Effect.forkChild(
        Effect.exit(
          atoms.runAction.run(registry, { ...target, input: { ...target.input, action: "close" } }),
        ),
        { startImmediately: true },
      );
      expect((yield* Fiber.joinAll([merge, close])).map((r) => r._tag)).toEqual([
        "Failure",
        "Success",
      ]);
      expect(calls).toEqual(["close"]);
    }),
);

it.effect(
  "applies action replies, keeps them over stale refreshes, and rolls back refused edits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let state: "open" | "merged" = "open";
        let reads = 0;
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const saved = new Map<string, string>();
        const open = { ...actionReference, state: "open", isDraft: true, observedAt: 100 };
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsDetail]: () =>
            Effect.gen(function* () {
              if (++reads === 2) {
                yield* Deferred.succeed(sent, undefined);
                yield* Deferred.await(release);
              }
              return { ...open, state };
            }),
          [WS_METHODS.pullRequestsPreview]: () => Effect.succeed(open),
          [WS_METHODS.pullRequestsSummary]: () => Effect.succeed(open),
          [WS_METHODS.pullRequestsList]: () => Effect.succeed(listResult([open])),
          [WS_METHODS.pullRequestsRunAction]: () =>
            Effect.sync(() => {
              state = "merged";
              return actionReply;
            }),
        });
        const { atoms, registry, runtime } = yield* makeTestRuntime(
          client,
          undefined,
          false,
          {},
          {
            load: (_e, k) => Effect.sync(() => Option.fromUndefinedOr(saved.get(k))),
            save: (_e, k, p) => Effect.sync(() => void saved.set(k, p)),
          },
        );
        const target = { environmentId: TARGET.environmentId, input: actionReference };
        const detail = atoms.detail(target);
        const summary = createLinkedPullRequestSummaryAtomFamily(runtime, atoms.refreshes)(target);
        const openDrafts = atoms.list({
          environmentId: target.environmentId,
          input: { state: "open", filters: { draft: "only" } },
        });
        yield* mountAndLoad(registry, [detail, summary, openDrafts]);
        registry.refresh(detail);
        yield* Deferred.await(sent);
        yield* Effect.exit(
          atoms.runAction.run(registry, {
            ...target,
            input: { ...actionReference, action: "merge" },
          }),
        );
        yield* Deferred.succeed(release, undefined);
        expect(
          (yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true })).state,
        ).toBe("merged");
        expect(Option.getOrThrow(AsyncResult.value(registry.get(openDrafts))).entries).toEqual([]);
        expect(
          JSON.parse(
            saved.get(
              queryPersistenceKey("environment-data:pull-requests:linked-summary", actionReference),
            ) ?? "null",
          ),
        ).toMatchObject({ state: "merged" });

        // Refused close restores optimistic state and persists nothing guessed.
        const rSent = yield* Deferred.make<void>();
        const rRel = yield* Deferred.make<void>();
        const rSaved = new Map<string, string>();
        const refused = yield* makeTestRuntime(
          actionReplyClient({
            [WS_METHODS.pullRequestsDetail]: () => Effect.succeed(open),
            [WS_METHODS.pullRequestsList]: () => Effect.succeed(listResult([open])),
            [WS_METHODS.pullRequestsRunAction]: () =>
              Deferred.succeed(rSent, undefined).pipe(
                Effect.andThen(Deferred.await(rRel)),
                Effect.andThen(
                  Effect.fail(
                    new PullRequestOperationError({ operation: "runAction", detail: "no" }),
                  ),
                ),
              ),
          }),
          undefined,
          false,
          {},
          {
            load: (_e, k) => Effect.sync(() => Option.fromUndefinedOr(rSaved.get(k))),
            save: (_e, k, p) => Effect.sync(() => void rSaved.set(k, p)),
          },
        );
        const rd = refused.atoms.detail(target);
        const rl = refused.atoms.list({
          environmentId: target.environmentId,
          input: { state: "open" },
        });
        yield* mountAndLoad(refused.registry, [rd, rl]);
        const acting = yield* Effect.exit(
          refused.atoms.runAction.run(refused.registry, {
            ...target,
            input: { ...actionReference, action: "close" },
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(rSent);
        expect(Option.getOrThrow(AsyncResult.value(refused.registry.get(rd))).state).toBe("closed");
        yield* Deferred.succeed(rRel, undefined);
        expect((yield* Fiber.join(acting))._tag).toBe("Failure");
        expect(Option.getOrThrow(AsyncResult.value(refused.registry.get(rd))).state).toBe("open");
        expect([...rSaved.values()].some((p) => p.includes('"closed"'))).toBe(false);
      }),
    ),
);

it.effect.each(["accepted", "refused"] as const)(
  "keeps optimistic label changes only when accepted (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const existing = { name: "existing", color: "111111" };
        const added = { name: "new", color: "abcdef" };
        let held: ReadonlyArray<PullRequestListEntry> = [
          { ...actionListEntry, labels: [existing] },
        ];
        const { atoms, registry } = yield* makeTestRuntime(
          actionReplyClient({
            [WS_METHODS.pullRequestsDetail]: () =>
              Effect.succeed({ ...actionReference, state: "open", labels: [existing] }),
            [WS_METHODS.pullRequestsLabelCandidates]: () =>
              Effect.succeed({
                candidates: [
                  { ...existing, description: null, isApplied: true },
                  { ...added, description: null, isApplied: false },
                ],
                truncated: false,
              }),
            [WS_METHODS.pullRequestsSetLabels]: () =>
              Deferred.succeed(sent, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  outcome === "refused" ? Effect.fail(new MutationRefused()) : Effect.void,
                ),
              ),
          }),
          undefined,
          false,
          {
            acceptedEdit: (_t, edit) =>
              Effect.sync(() => {
                held = editHeldPullRequestListEntries({ state: "open" }, held, () => [edit]);
              }),
          },
        );
        const target = { environmentId: TARGET.environmentId, input: actionReference };
        const retained = heldPullRequestListEntriesAtom(
          target.environmentId,
          { state: "open" },
          held,
        );
        registry.mount(retained);
        const detail = atoms.detail(target);
        const candidates = atoms.labelCandidates(target);
        yield* mountAndLoad(registry, [detail, candidates]);
        const labelling = yield* Effect.exit(
          atoms.setLabels.run(registry, {
            ...target,
            input: { ...actionReference, labels: ["new"], applied: true },
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(sent);
        expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).labels).toEqual([
          existing,
          added,
        ]);
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(labelling))._tag).toBe(
          outcome === "refused" ? "Failure" : "Success",
        );
        expect(Option.getOrThrow(AsyncResult.value(registry.get(retained)))[0]?.labels).toEqual(
          outcome === "refused" ? [existing] : [existing, added],
        );
        expect(
          editHeldPullRequestListEntries({ state: "open" }, held, () =>
            registry.get(pullRequestPendingEditsFor(target.environmentId, actionReference)),
          )[0]?.labels,
        ).toEqual(outcome === "refused" ? [existing] : [existing, added]);
      }),
    ),
);

it.effect("paints saved stacks while loading and shares refresh streams across clients", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const saved = new Map<string, string>();
      const store = {
        load: (_e: EnvironmentId, k: string) =>
          Effect.sync(() => Option.fromUndefinedOr(saved.get(k))),
        save: (_e: EnvironmentId, k: string, p: string) => Effect.sync(() => void saved.set(k, p)),
      };
      const earlier = yield* makeTestRuntime(
        {
          [WS_METHODS.pullRequestsStack]: () => Effect.succeed(null),
        } as unknown as WsRpcProtocolClient,
        undefined,
        false,
        {},
        store,
      );
      const target = { environmentId: TARGET.environmentId, input: actionReference };
      yield* mountAndLoad(earlier.registry, [
        createPullRequestStackAtomFamily(earlier.runtime)(target),
      ]);
      const sent = yield* Deferred.make<void>();
      const waiting = yield* makeTestRuntime(
        {
          [WS_METHODS.pullRequestsStack]: () =>
            Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
        } as unknown as WsRpcProtocolClient,
        undefined,
        false,
        {},
        store,
      );
      const stackFamily = createPullRequestStackAtomFamily(waiting.runtime);
      waiting.registry.mount(stackFamily(target));
      yield* Deferred.await(sent);
      expect(waiting.registry.get(stackFamily(target))).toMatchObject({
        _tag: "Success",
        value: null,
      });
      expect(waiting.registry.get(stackFamily.answered(target))).toBe(false);

      const revision = yield* SubscriptionRef.make(0);
      let subscriptions = 0;
      const sharedClient = {
        [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              subscriptions++;
              return SubscriptionRef.changes(revision);
            }),
          ),
        [WS_METHODS.pullRequestsSummary]: () => Effect.succeed({ title: "t", state: "open" }),
        [WS_METHODS.pullRequestsDetail]: () => Effect.succeed({ title: "t", state: "open" }),
      } as unknown as WsRpcProtocolClient;
      const { runtime, atoms, registry } = yield* makeTestRuntime(sharedClient);
      const summary = createLinkedPullRequestSummaryAtomFamily(runtime)(target);
      const detail = atoms.detail(target);
      for (const atom of [summary, detail]) {
        const u = registry.mount(atom);
        yield* Effect.addFinalizer(() => Effect.sync(u));
        yield* AtomRegistry.getResult(registry, atom);
      }
      yield* AtomRegistry.getResult(
        registry,
        atoms.refreshes({ environmentId: target.environmentId, input: {} }),
      );
      expect(subscriptions).toBe(1);
      void pullRequestHostAnswer;
    }),
  ),
);

it("filters scoped refresh signals, handles gaps/restarts/streamIds, and matches Azure DevOps aliases", () => {
  const pr1 = { projectId: P1, host: "github.com", repository: "acme/web", number: 1 };
  const p2Turn = { revision: 1, scope: { projectId: P2 }, reason: "turn" as const };
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1, P1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1)).toBe(true);
  expect(pullRequestRefreshMatchesList(p2Turn, { projectId: P2 })).toBe(false);
  expect(
    pullRequestRefreshMatchesList({ ...p2Turn, reason: "turn-pushed" }, { projectId: P2 }),
  ).toBe(true);
  expect(pullRequestRefreshMatchesListStats(p2Turn, { refs: [pr1] })).toBe(false);
  expect(
    pullRequestRefreshMatchesStack(
      {
        revision: 2,
        scope: {
          projectId: P1,
          projectIds: [P1],
          repositories: [{ host: "github.com", repository: "acme/web" }],
          reference: pr1,
        },
        reason: "mutation",
      },
      { ...pr1, number: 2 },
    ),
  ).toBe(true);

  const refMatches = (e: Parameters<typeof pullRequestRefreshMatchesRef>[0]) =>
    pullRequestRefreshMatchesRef(e, pr1, P1);
  const p1ListMatches = (e: Parameters<typeof pullRequestRefreshMatchesList>[0]) =>
    pullRequestRefreshMatchesList(e, { projectId: P1 });
  let log = EMPTY_PULL_REQUEST_REFRESH_LOG;
  let state = advanceScopedPullRequestRefreshState(undefined, log, refMatches);
  for (let r = 1; r <= 70; r++) {
    log = appendPullRequestRefreshLog(log, {
      revision: r,
      scope: { projectId: P2 },
      reason: "turn",
    });
    state = advanceScopedPullRequestRefreshState(state, log, refMatches);
  }
  expect(state.matchingRevision).toBe(0);
  expect(log.evictedRevision).toBeGreaterThan(0);
  const gap = appendPullRequestRefreshLog(log, {
    revision: 75,
    scope: { projectId: P2 },
    reason: "turn",
  });
  expect(advanceScopedPullRequestRefreshState(state, gap, refMatches).matchingRevision).toBe(75);
  const restarted = appendPullRequestRefreshLog(gap, {
    revision: 1,
    scope: { projectId: P2 },
    reason: "turn",
  });
  expect(restarted.latestRevision).toBe(76);
  let genLog = appendPullRequestRefreshLog(EMPTY_PULL_REQUEST_REFRESH_LOG, {
    revision: 1,
    streamId: "a",
    scope: { projectId: P1 },
    reason: "turn",
  });
  expect(
    appendPullRequestRefreshLog(genLog, {
      revision: 1,
      streamId: "a",
      scope: { projectId: P1 },
      reason: "turn",
    }),
  ).toBe(genLog);
  const genState = advanceScopedPullRequestRefreshState(undefined, genLog, p1ListMatches);
  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 2,
    streamId: "b",
    scope: { projectId: P2 },
    reason: "turn",
  });
  expect(
    advanceScopedPullRequestRefreshState(genState, genLog, p1ListMatches).matchingRevision,
  ).toBe(2);

  const orgB = ProjectId.make("org-b");
  const orgBLegacy = ProjectId.make("org-b-legacy");
  const azureMutation = {
    revision: 2,
    scope: {
      projectId: orgB,
      projectIds: [orgB, orgBLegacy],
      repositories: [
        { host: "dev.azure.com", repository: "org-b/project/_git/web" },
        { host: "dev.azure.com", repository: "web" },
        { host: "org-b.visualstudio.com", repository: "web" },
      ],
      reference: {
        projectId: orgB,
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      },
    },
    reason: "mutation" as const,
  };
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: P1,
      host: "org-b.visualstudio.com",
      repository: "DefaultCollection/project/_git/web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: P1,
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      number: 7,
    }),
  ).toBe(false);
  expect(
    pullRequestRefreshMatchesList(azureMutation, {
      projectId: orgBLegacy,
      host: "org-b.visualstudio.com",
    }),
  ).toBe(true);
});

it.effect(
  "refetches only matching scoped PR queries and shares linked-thread refresh streams",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const counts = { d1: 0, d2: 0, l1: 0, l2: 0 };
        const ref1 = { ...actionReference, number: 1 };
        const ref2 = { ...actionReference, number: 2 };
        const { atoms, registry, subscribed, publish } = yield* setupRefreshTest({
          [WS_METHODS.pullRequestsDetail]: (input: { number: number }) =>
            Effect.sync(() => {
              if (input.number === 1) counts.d1++;
              else counts.d2++;
              return { ...actionReference, number: input.number, state: "open", observedAt: 100 };
            }),
          [WS_METHODS.pullRequestsList]: (input: { projectId?: ProjectId }) =>
            Effect.sync(() => {
              if (input.projectId === P1) counts.l1++;
              else counts.l2++;
              return listResult();
            }),
        });
        const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
          atoms.detail({ environmentId: TARGET.environmentId, input: ref1 }),
          atoms.detail({ environmentId: TARGET.environmentId, input: ref2 }),
          atoms.list({
            environmentId: TARGET.environmentId,
            input: { state: "open", projectId: P1 },
          }),
          atoms.list({
            environmentId: TARGET.environmentId,
            input: { state: "open", projectId: P2 },
          }),
        ];
        yield* mountAndLoad(registry, mounted);
        yield* Deferred.await(subscribed);
        yield* publish(
          {
            revision: 1,
            scope: {
              projectId: P1,
              projectIds: [P1],
              repositories: [{ host: "github.example.com", repository: "acme/web" }],
              reference: ref1,
            },
            reason: "mutation",
          },
          1,
          mounted,
        );
        expect(counts).toEqual({ d1: 2, d2: 1, l1: 2, l2: 1 });
        yield* publish(
          { revision: 2, scope: { projectId: P2 }, reason: "turn-pushed" },
          2,
          mounted,
        );
        expect(counts).toEqual({ d1: 2, d2: 1, l1: 2, l2: 2 });

        let subs = 0;
        const prReads = yield* Queue.unbounded<void>();
        const issueReads = yield* Queue.unbounded<void>();
        const linkSignals = yield* Queue.unbounded<number>();
        const consumed = yield* Queue.unbounded<number>();
        const linkedClient = {
          [WS_METHODS.serverGetConfig]: () =>
            Effect.succeed({ environment: { capabilities: { linkedThreadRefreshes: true } } }),
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.never,
          [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () => {
            subs++;
            return Stream.fromQueue(linkSignals).pipe(
              Stream.rechunk(1),
              Stream.tap((v) => Queue.offer(consumed, v)),
            );
          },
          [WS_METHODS.pullRequestsLinkedThreads]: () =>
            Effect.sync(() => {
              Queue.offerUnsafe(prReads, undefined);
              return { threads: [] };
            }),
          [WS_METHODS.issuesLinkedThreads]: () =>
            Effect.sync(() => {
              Queue.offerUnsafe(issueReads, undefined);
              return { threads: [] };
            }),
        } as unknown as WsRpcProtocolClient;
        const fx = yield* makeTestRuntime(linkedClient);
        const prAtom = createPullRequestEnvironmentAtoms(fx.runtime).linkedThreads({
          environmentId: TARGET.environmentId,
          input: actionReference,
        });
        const issueAtom = createIssueEnvironmentAtoms(fx.runtime).linkedThreads({
          environmentId: TARGET.environmentId,
          input: {
            tracker: IssueTrackerKind.make("github"),
            host: "github.com",
            scope: "acme/web",
            key: "42",
          },
        });
        for (const a of [prAtom, issueAtom]) {
          const u = fx.registry.mount(a);
          yield* Effect.addFinalizer(() => Effect.sync(u));
        }
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(subs).toBe(1);
        yield* Queue.offer(linkSignals, 1);
        yield* Queue.take(consumed);
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        yield* Queue.offer(linkSignals, 1);
        yield* Queue.take(consumed);
        yield* Effect.yieldNow;
        expect(yield* Queue.size(prReads)).toBe(0);
        expect(yield* Queue.size(issueReads)).toBe(0);
        yield* SubscriptionRef.set(fx.supervisor.session, Option.some(session(linkedClient)));
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(subs).toBe(2);
        void P3;
        void Latch;
        void Exit;
      }),
    ),
);

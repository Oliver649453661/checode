import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadShell,
  type ProviderAuthState,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { AcpProviderCapabilitiesV2 } from "@cheche/provider-acp/server/adapter";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const instanceId = ProviderInstanceId.make("antigravity-personal");
const otherInstanceId = ProviderInstanceId.make("antigravity-work");
const unsupportedInstanceId = ProviderInstanceId.make("codex");
const driverKind = ProviderDriverKind.make("antigravity");
const owner = "paired-client-owner";
const otherOwner = "paired-client-other";
const flowId = "test-sign-in-flow";
const callbackUrl = "http://127.0.0.1:48123/?state=test-state&code=test-code";
const nowUtc = DateTime.makeUnsafe("2026-09-02T00:00:00.000Z");
const idleAuthState: ProviderAuthState = {
  instanceId,
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
};
const waitingAuthState: ProviderAuthState = {
  ...idleAuthState,
  phase: "waiting",
  flowId,
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state",
  expiresAt: "2026-09-02T00:05:00.000Z",
};

function makeInstance(input: {
  instanceId: ProviderInstanceId;
  auth?: ProviderAuthService.ProviderAuthController;
}): ProviderInstance {
  return {
    ...input,
    enabled: true,
    driverKind,
    displayName: undefined,
    continuationIdentity: { driverKind, continuationKey: input.instanceId },
    get snapshot(): never {
      throw new Error("Auth routing must not refresh the provider snapshot.");
    },
    get orchestrationAdapter(): never {
      throw new Error("Auth routing must not start an adapter session.");
    },
    get textGeneration(): never {
      throw new Error("Auth routing must not generate text.");
    },
  };
}

function makeThread(
  thread: string,
  input: { readonly providerInstanceId?: ProviderInstanceId; readonly active?: boolean } = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(thread),
    providerInstanceId: input.providerInstanceId ?? instanceId,
    activeProviderThreadId:
      input.active === false ? null : ProviderThreadId.make(`${thread}:native`),
  } as unknown as OrchestrationV2ThreadShell;
}

function makeSession(
  session: string,
  status: OrchestrationV2ProviderSession["status"] = "ready",
  providerInstanceId = instanceId,
): OrchestrationV2ProviderSession {
  return {
    id: ProviderSessionId.make(session),
    driver: driverKind,
    providerInstanceId,
    status,
    cwd: "/workspace",
    model: null,
    capabilities: AcpProviderCapabilitiesV2,
    createdAt: nowUtc,
    updatedAt: nowUtc,
    lastError: null,
  };
}

const makeHarness = Effect.fn("ProviderAuthService.test.makeHarness")(function* (
  input: {
    threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    sessions?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ProviderSession>>;
    stopError?: boolean;
    sharedCredentials?: boolean;
    sharedBusy?: boolean;
  } = {},
) {
  const actions: string[] = [];
  const registryChanges = yield* PubSub.unbounded<void>();
  const threads = input.threads ?? [];
  const sessions = new Map(
    [...(input.sessions?.entries() ?? [])].map(([threadId, list]) => [threadId, [...list]]),
  );
  const released: string[] = [];
  let state = idleAuthState;
  let flowOwner: string | undefined;
  let gateClosed = false;

  const checkOwner = Effect.fn("ProviderAuthService.test.checkOwner")(function* (
    ownerSessionId: string,
    requestedFlowId: string,
    operation: string,
  ) {
    if (ownerSessionId !== flowOwner || requestedFlowId !== state.flowId) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "This sign-in belongs to another client or has expired.",
      });
    }
  });

  const auth: ProviderAuthService.ProviderAuthController = {
    ...(input.sharedCredentials
      ? { credentialBinding: { owner: "provider" as const, key: "shared" } }
      : {}),
    start: Effect.fn(function* (ownerSessionId, stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions ?? Effect.void;
      flowOwner = ownerSessionId;
      state = waitingAuthState;
      actions.push("start-sign-in");
      return state;
    }),
    complete: Effect.fn(function* (ownerSessionId, request) {
      yield* checkOwner(ownerSessionId, request.flowId, "complete");
      if (request.callbackUrl !== callbackUrl) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "complete",
          detail: "The redirect URL does not match this sign-in.",
        });
      }
      state = { ...idleAuthState, flowId, phase: "succeeded" };
      return state;
    }),
    cancel: Effect.fn(function* (ownerSessionId, requestedFlowId) {
      yield* checkOwner(ownerSessionId, requestedFlowId, "cancel");
      state = { ...idleAuthState, flowId, phase: "cancelled" };
      return state;
    }),
    logout: Effect.fn(function* (stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions;
      actions.push("native-logout");
      state = idleAuthState;
      flowOwner = undefined;
      return state;
    }),
    subscribe: (ownerSessionId) =>
      Stream.fromEffect(Effect.sync(() => (ownerSessionId === flowOwner ? state : idleAuthState))),
    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  };
  const instances = [
    makeInstance({ instanceId, auth }),
    makeInstance({ instanceId: unsupportedInstanceId }),
    ...(input.sharedCredentials
      ? [
          makeInstance({
            instanceId: otherInstanceId,
            auth: {
              ...auth,
              isChangingCredentials: Effect.succeed(input.sharedBusy ?? false),
              invalidate: Effect.sync(() => {
                actions.push("invalidate-shared");
              }),
            },
          }),
        ]
      : []),
  ];
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjectionAndSessions = Layer.provideMerge(
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "provider-auth-test" },
      ProviderAdapterRegistry.layerFromAdapters([
        {
          instanceId,
          driver: driverKind,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("No provider process needed for auth service tests"),
        } as ProviderAdapter.ProviderAdapterV2["Service"],
      ]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const service = yield* ProviderAuthService.makeProviderAuthService.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) =>
            Effect.succeed(instances.find((instance) => instance.instanceId === id)),
          listInstances: Effect.succeed(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(registryChanges),
          subscribeChanges: PubSub.subscribe(registryChanges),
        }),
        Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getRecoveryThreadIds: () =>
                Effect.sync(() => {
                  assert.isTrue(gateClosed);
                  actions.push("list-threads");
                  return threads.map((thread) => thread.id);
                }),
              getThreadRecords: (threadId) =>
                Effect.sync(() => {
                  actions.push(`sessions:${threadId}`);
                  return { providerSessions: sessions.get(threadId) ?? [] } as never;
                }),
            }),
          ),
        ),
        Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (manager) =>
            ProviderSessionManager.ProviderSessionManagerV2.of({
              ...manager,
              release: ({ providerSessionId, reason }) =>
                Effect.gen(function* () {
                  assert.isTrue(gateClosed);
                  actions.push(`stop:${providerSessionId}`);
                  if (input.stopError) {
                    return yield* new ProviderSessionManager.ProviderSessionReleaseError({
                      providerSessionId,
                      reason,
                      cause: new Error("private process diagnostics"),
                    });
                  }
                  released.push(providerSessionId);
                  for (const [threadId, list] of sessions) {
                    const remaining = list.filter((session) => session.id !== providerSessionId);
                    if (remaining.length === 0) sessions.delete(threadId);
                    else sessions.set(threadId, remaining);
                  }
                }),
            }),
          ),
        ),
      ).pipe(Layer.provide(layerProjectionAndSessions)),
    ),
  );
  return { service, actions, released, sessions };
});

const makeStreamingController = Effect.fn("ProviderAuthService.test.makeStreamingController")(
  function* (flowOwner: string) {
    const state = yield* SubscriptionRef.make(idleAuthState);
    const closedSubscriptions = yield* Queue.unbounded<string>();
    const unused = () => Effect.die(new Error("Unexpected auth operation in a subscription test."));
    const auth: ProviderAuthService.ProviderAuthController = {
      start: unused,
      complete: unused,
      cancel: unused,
      logout: unused,
      subscribe: (ownerSessionId) =>
        SubscriptionRef.changes(state).pipe(
          Stream.map((current) => (ownerSessionId === flowOwner ? current : idleAuthState)),
          Stream.ensuring(Queue.offer(closedSubscriptions, ownerSessionId)),
        ),
    };
    return { auth, state, closedSubscriptions };
  },
);

describe("ProviderAuthService", () => {
  it.effect(
    "stops sessions sharing credentials and invalidates their processes before logout",
    () =>
      Effect.gen(function* () {
        const list = [
          makeSession("target"),
          makeSession("shared", "ready", otherInstanceId),
          makeSession("unrelated", "ready", unsupportedInstanceId),
        ];
        const { service, actions, sessions } = yield* makeHarness({
          sharedCredentials: true,
          threads: list.map((session) => makeThread(session.id)),
          sessions: new Map(list.map((session) => [ThreadId.make(session.id), [session]])),
        });
        yield* service.logout({ instanceId });
        assert.deepStrictEqual([...sessions.keys()], [ThreadId.make("unrelated")]);
        assert.isBelow(actions.indexOf("stop:shared"), actions.indexOf("invalidate-shared"));
        assert.isBelow(actions.indexOf("invalidate-shared"), actions.indexOf("native-logout"));
      }),
  );

  it.effect("rejects overlapping changes to a shared sign-in", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({
        sharedCredentials: true,
        sharedBusy: true,
      });
      for (const task of [service.start({ instanceId }, owner), service.logout({ instanceId })]) {
        const error = yield* task.pipe(Effect.flip);
        assert.include(error.detail, "shared sign-in");
      }
      assert.deepStrictEqual(actions, []);
    }),
  );

  it.effect("keeps sign-in state private and accepts the owner's redirect URL", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      const waiting = yield* service.start({ instanceId }, owner);
      const ownerStates = yield* service
        .subscribe({ instanceId }, owner)
        .pipe(Stream.take(1), Stream.runCollect);
      const otherStates = yield* service
        .subscribe({ instanceId }, otherOwner)
        .pipe(Stream.take(1), Stream.runCollect);

      assert.deepStrictEqual(ownerStates, [waiting]);
      assert.strictEqual(otherStates[0]?.authorizationUrl, null);
      assert.strictEqual(otherStates[0]?.flowId, null);

      const otherError = yield* Effect.flip(
        service.complete({ instanceId, flowId, callbackUrl }, otherOwner),
      );
      assert.strictEqual(otherError.operation, "complete");
      const complete = yield* service.complete({ instanceId, flowId, callbackUrl }, owner);
      assert.strictEqual(complete.phase, "succeeded");
      assert.strictEqual(complete.authorizationUrl, null);
    }),
  );

  it.effect("keeps private auth subscriptions current after an instance config change", () =>
    Effect.gen(function* () {
      const first = yield* makeStreamingController(owner);
      const replacement = yield* makeStreamingController(otherOwner);
      yield* SubscriptionRef.set(first.state, waitingAuthState);
      const changes = yield* PubSub.unbounded<void>();
      let current: ProviderInstance | undefined = makeInstance({ instanceId, auth: first.auth });
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerReal = Layer.provideMerge(
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "provider-auth-stream-test" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
      const service = yield* ProviderAuthService.makeProviderAuthService.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              subscribeChanges: PubSub.subscribe(changes),
              streamChanges: Stream.fromPubSub(changes),
              getInstance: () => Effect.succeed(current),
              listInstances: Effect.sync(() => (current ? [current] : [])),
              listUnavailable: Effect.succeed([]),
            }),
            layerReal,
          ),
        ),
      );
      const observe = (client: string) =>
        Effect.gen(function* () {
          const states = yield* Queue.unbounded<ProviderAuthState>();
          yield* service.subscribe({ instanceId }, client).pipe(
            Stream.runForEach((state) => Queue.offer(states, state)),
            Effect.forkScoped,
          );
          return states;
        });
      const firstClient = yield* observe(owner);
      const secondClient = yield* observe(otherOwner);
      assert.deepStrictEqual(yield* Queue.take(firstClient), waitingAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient), idleAuthState);

      current = makeInstance({ instanceId, auth: replacement.auth });
      yield* PubSub.publish(changes, undefined);
      assert.deepStrictEqual(yield* Queue.take(firstClient), idleAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient), idleAuthState);
      assert.deepStrictEqual(
        new Set(yield* Queue.takeN(first.closedSubscriptions, 2)),
        new Set([owner, otherOwner]),
      );

      yield* SubscriptionRef.set(first.state, { ...idleAuthState, phase: "cancelled" as const });
      const newWaiting: ProviderAuthState = {
        ...waitingAuthState,
        flowId: "replacement-flow",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=replacement-state",
      };
      yield* SubscriptionRef.set(replacement.state, newWaiting);
      assert.deepStrictEqual(yield* Queue.take(firstClient), idleAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient), newWaiting);
    }),
  );

  it.effect("stops every live session on the instance once before native logout", () =>
    Effect.gen(function* () {
      const shared = makeSession("running-session", "running");
      const { service, actions, released } = yield* makeHarness({
        threads: [
          makeThread("running"),
          makeThread("shared-other", { providerInstanceId: otherInstanceId }),
          makeThread("starting"),
          makeThread("idle", { active: false }),
          makeThread("other-instance", { providerInstanceId: otherInstanceId }),
        ],
        sessions: new Map([
          [
            ThreadId.make("running"),
            [
              shared,
              makeSession("stopped-session", "stopped"),
              makeSession("errored-session", "error"),
              makeSession("foreign-session", "ready", otherInstanceId),
            ],
          ],
          [ThreadId.make("shared-other"), [shared]],
          [ThreadId.make("starting"), [makeSession("starting-session", "starting")]],
          [ThreadId.make("idle"), [makeSession("idle-session")]],
          [
            ThreadId.make("other-instance"),
            [makeSession("other-session", "ready", otherInstanceId)],
          ],
        ]),
      });
      const state = yield* service.logout({ instanceId });

      assert.strictEqual(state.phase, "idle");
      assert.deepStrictEqual(released, ["running-session", "starting-session", "idle-session"]);
      assert.isBelow(actions.indexOf("stop:idle-session"), actions.indexOf("native-logout"));
    }),
  );

  it.effect("refuses a chat sign-out that no person sent", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness();
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );
      assert.strictEqual(error.operation, "logout");
      assert.deepStrictEqual(actions, []);
      assert.isFalse(
        yield* service.tryHandlePromptCommand({
          instanceId,
          text: "hello",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );
    }),
  );

  it.effect("does not log out or leak diagnostics when stopping a session fails", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [makeThread("active")],
        sessions: new Map([[ThreadId.make("active"), [makeSession("active-session")]]]),
        stopError: true,
      });
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: true,
        }),
      );

      assert.instanceOf(error, ProviderSetupError);
      assert.strictEqual(error.operation, "stopSessions");
      assert.notInclude(error.detail, "private process diagnostics");
      assert.deepStrictEqual(released, []);
      assert.notInclude(actions, "native-logout");
    }),
  );
});

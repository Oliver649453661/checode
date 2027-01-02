import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ScheduledTaskId,
  ThreadId,
  WS_METHODS,
  type AuthSessionState,
  type PeerLinkSummary,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { requestGuarded, runStreamGuarded } from "../rpc/client.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const env = EnvironmentId.make("target");
const other = EnvironmentId.make("other");

const authMetadata = {
  policy: "remote-reachable" as const,
  bootstrapMethods: [],
  sessionMethods: [],
  sessionCookieName: "test",
};

const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: authMetadata,
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});

const withScopes = (
  scopes: ReadonlyArray<NonNullable<AuthSessionState["scopes"]>[number]>,
): AuthSessionState => ({
  ...grant(false),
  scopes: [...scopes],
  permissions: [...scopes],
});

const makePrepared = (environmentId: EnvironmentId): PreparedConnection => {
  const target = new BearerConnectionTarget({
    environmentId,
    label: environmentId,
    connectionId: `conn-${environmentId}`,
  });
  return {
    environmentId,
    label: environmentId,
    httpBaseUrl: `https://${environmentId}.example.test`,
    socketUrl: `wss://${environmentId}.example.test/ws`,
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
    target,
  };
};

const makeHarness = Effect.fn("TestCommandPermissions.makeHarness")(function* (
  clients: Partial<Record<EnvironmentId, RpcSession["client"]>> = {},
) {
  const responses = new Map<EnvironmentId, () => Response | Promise<Response>>();
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  for (const id of [env, other]) {
    supervisors.set(
      id,
      EnvironmentSupervisor.of({
        target: new BearerConnectionTarget({
          environmentId: id,
          label: id,
          connectionId: `conn-${id}`,
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(
          Option.some({ client: clients[id] ?? {} } as unknown as RpcSession),
        ),
        prepared: yield* SubscriptionRef.make(Option.some(makePrepared(id))),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      }),
    );
  }
  const run: EnvironmentRegistry["Service"]["run"] = (id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(id)!);
  const followStream: EnvironmentRegistry["Service"]["followStream"] = (id, stream) =>
    Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(id)!);
  const envRegistry = EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry["Service"]);
  const fetchFn: typeof fetch = (input) => {
    const host = new URL(String(input)).hostname;
    const id = EnvironmentId.make(host.split(".")[0]!);
    const respond = responses.get(id);
    if (respond === undefined) return new Promise<Response>(() => {});
    return Promise.resolve(respond());
  };
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry, envRegistry),
      RpcHttp.layerRemoteHttpClient(fetchFn),
    ),
  );
  const sessions = createEnvironmentSessionAtoms(runtime);
  const registry = AtomRegistry.make();
  const unmounts = [env, other].map((id) => registry.mount(sessions.sessionStateAtom(id)));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    }),
  );

  const setSessionResponse = (id: EnvironmentId, respond: () => Response | Promise<Response>) =>
    Effect.gen(function* () {
      responses.set(id, respond);
      registry.refresh(sessions.sessionStateAtom(id));
      yield* AtomRegistry.getResult(registry, sessions.sessionStateAtom(id), {
        suspendOnWaiting: true,
      }).pipe(Effect.exit);
    });
  const setSession = (id: EnvironmentId, state: AuthSessionState) =>
    setSessionResponse(id, () => Response.json(state));

  return {
    runtime,
    registry,
    sessions,
    setSession,
    setSessionResponse,
    deferResponse: (id: EnvironmentId, respond: () => Response | Promise<Response>) => {
      responses.set(id, respond);
    },
  };
});

describe("command permissions", () => {
  it.effect("requires the destination read grant to refresh providers", () =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      const refresh = createCommandPermissions(runtime, WS_METHODS.serverRefreshProviders);
      yield* setSession(env, grant(true));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      yield* setSession(env, withScopes([AuthOrchestrationReadScope]));
      expect(registry.get(refresh.permissionAtom(env))).toBe(true);
      yield* refresh.authorize(registry, env);
      yield* setSession(other, grant(false));
      expect(registry.get(refresh.permissionAtom(other))).toBe(false);
      expect((yield* refresh.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      yield* setSession(env, grant(false));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }),
  );

  it.effect("requires every destination grant for serverCheckSecretSource", () =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      const scopes = [AuthSettingsWriteScope, AuthProvidersManageScope] as const;
      const check = createCommandPermissions(runtime, WS_METHODS.serverCheckSecretSource);
      yield* setSession(env, grant(true));
      expect(registry.get(check.permissionAtom(env))).toBe(false);
      for (const missing of scopes) {
        yield* setSession(env, withScopes(scopes.filter((scope) => scope !== missing)));
        expect(registry.get(check.permissionAtom(env))).toBe(false);
      }
      yield* setSession(env, withScopes(scopes));
      expect(registry.get(check.permissionAtom(env))).toBe(true);
      yield* check.authorize(registry, env);
    }),
  );

  it.effect("uses the target grant for both availability and execution", () =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      const permissions = createCommandPermissions(runtime, WS_METHODS.scheduledTasksDelete);
      yield* setSession(env, grant(true));
      expect(registry.get(permissions.permissionAtom(env))).toBe(true);
      expect(permissions.permissionAtom(env)).toBe(permissions.permissionAtom(env));
      yield* permissions.authorize(registry, env);
      yield* setSession(other, grant(false));
      expect(registry.get(permissions.permissionAtom(other))).toBe(false);
      const denied = yield* permissions.authorize(registry, other).pipe(Effect.flip);
      expect(denied._tag).toBe("EnvironmentAuthorizationError");
    }),
  );

  it.effect("saving workflow definitions takes terminal access, not orchestration operate", () =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      const saving = createCommandPermissions(runtime, WS_METHODS.workflowsSaveDefinition);
      // The server runs that file, so the grant that answers a question does not cover it.
      yield* setSession(env, grant(true));
      expect(registry.get(saving.permissionAtom(env))).toBe(false);
      yield* setSession(env, withScopes([AuthTerminalOperateScope]));
      expect(registry.get(saving.permissionAtom(env))).toBe(true);
    }),
  );

  it.effect("waits for an initial grant", () =>
    Effect.gen(function* () {
      const { runtime, registry, deferResponse } = yield* makeHarness();
      const permissions = createCommandPermissions(runtime, WS_METHODS.scheduledTasksDelete);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      deferResponse(env, () => {
        started.resolve();
        return release.promise.then(() => Response.json(grant(true)));
      });
      registry.refresh(createEnvironmentSessionAtoms(runtime).sessionStateAtom(env));
      const fiber = yield* permissions.authorize(registry, env).pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      expect(fiber.pollUnsafe()).toBeUndefined();
      release.resolve();
      yield* Fiber.join(fiber);
    }),
  );

  it.effect(
    "denies failed and unauthenticated sessions, but accepts a cached refreshing grant",
    () =>
      Effect.gen(function* () {
        const { runtime, registry, sessions, setSession, setSessionResponse, deferResponse } =
          yield* makeHarness();
        const permissions = createCommandPermissions(runtime, WS_METHODS.scheduledTasksDelete);
        yield* setSessionResponse(env, () => new Response("offline", { status: 500 }));
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        yield* setSession(env, { ...grant(true), authenticated: false });
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        yield* setSession(env, grant(true));
        const refreshRelease = Promise.withResolvers<void>();
        deferResponse(env, () => refreshRelease.promise.then(() => Response.json(grant(true))));
        registry.refresh(sessions.sessionStateAtom(env));
        expect(registry.get(sessions.sessionStateAtom(env)).waiting).toBe(true);
        yield* permissions.authorize(registry, env);
        refreshRelease.resolve();
      }),
  );
});

it.effect(
  "requires source control alone for git, and both grants when attaching a worktree to a thread",
  () =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      yield* setSession(env, grant(true));
      const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
      expect((yield* git.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
        AuthSourceControlWriteScope,
      );
      yield* setSession(env, withScopes([AuthSourceControlWriteScope]));
      yield* git.authorize(registry, env);
      const prepare = createCommandPermissions(runtime, WS_METHODS.gitPreparePullRequestThread);
      const input = {
        cwd: "/repo",
        reference: "123",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      };
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(false);
      expect((yield* prepare.authorize(registry, env, input).pipe(Effect.flip)).requiredScope).toBe(
        AuthOrchestrationOperateScope,
      );
      yield* prepare.authorize(registry, env, { ...input, threadId: undefined });
      yield* setSession(
        env,
        withScopes([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
      );
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(true);
      yield* prepare.authorize(registry, env, input);
    }),
);

it.effect.each(["commit", "create_pr"] as const)(
  "%s needs thread read permission only when generating a PR from a thread",
  (action) =>
    Effect.gen(function* () {
      const { runtime, registry, setSession } = yield* makeHarness();
      const command = createCommandPermissions(runtime, WS_METHODS.gitRunStackedAction);
      const input = { actionId: "action", cwd: "/repo", action };
      const withThread = { ...input, threadId: ThreadId.make("thread") };
      yield* setSession(env, withScopes([AuthSourceControlWriteScope]));
      expect(registry.get(command.permissionAtom(env, input))).toBe(true);
      yield* command.authorize(registry, env, input);
      const readsThread = action === "create_pr";
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(!readsThread);
      if (readsThread) {
        expect(yield* command.authorize(registry, env, withThread).pipe(Effect.flip)).toMatchObject(
          { requiredPermission: AuthOrchestrationReadScope },
        );
      } else {
        yield* command.authorize(registry, env, withThread);
      }
      yield* setSession(env, withScopes([AuthSourceControlWriteScope, AuthOrchestrationReadScope]));
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(true);
      yield* command.authorize(registry, env, withThread);
    }),
);

it.effect(
  "refreshes linked environments after permitted writes and blocks a read-only session",
  () =>
    Effect.gen(function* () {
      const peer: PeerLinkSummary = {
        environmentId: EnvironmentId.make("peer"),
        label: "Box",
        urls: ["https://box.example.test"],
        access: "auto",
        linkedAt: DateTime.makeUnsafe("2026-10-01T12:00:00Z"),
        expiresAt: DateTime.makeUnsafe("2026-10-31T12:00:00Z"),
        lastReachedAt: null,
        lastError: null,
        status: "reachable",
      };
      let links: ReadonlyArray<PeerLinkSummary> = [];
      const linkCalls: Array<unknown> = [];
      const unlinkCalls: Array<unknown> = [];
      const client = {
        [WS_METHODS.peerLinksList]: () => Effect.sync(() => ({ links })),
        [WS_METHODS.peerLinksLink]: (input: unknown) =>
          Effect.sync(() => {
            linkCalls.push(input);
            links = [peer];
            return peer;
          }),
        [WS_METHODS.peerLinksUnlink]: (input: unknown) =>
          Effect.sync(() => {
            unlinkCalls.push(input);
            links = [];
            return { removed: true };
          }),
      } as unknown as RpcSession["client"];
      const { runtime, registry, setSession } = yield* makeHarness({ [env]: client });
      const peerLinks = createPeerLinkEnvironmentAtoms(runtime);
      const list = peerLinks.list({ environmentId: env, input: {} });
      registry.mount(list);
      const readLinks = AtomRegistry.getResult(registry, list, { suspendOnWaiting: true });
      const setAccess = (writable: boolean) =>
        setSession(
          env,
          withScopes([AuthAccessReadScope, ...(writable ? [AuthAccessWriteScope] : [])]),
        );
      yield* setSession(other, withScopes([AuthAccessWriteScope]));
      yield* setAccess(false);
      expect(yield* readLinks).toEqual({ links: [] });
      const linkInput = { url: peer.urls[0]!, pairingCode: "test-code", access: peer.access };
      const link = Effect.exit(
        peerLinks.link.run(registry, { environmentId: env, input: linkInput }),
      );
      const unlink = Effect.exit(
        peerLinks.unlink.run(registry, {
          environmentId: env,
          input: { environmentId: peer.environmentId },
        }),
      );
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(false);
      const deniedLink = yield* link;
      expect(deniedLink._tag).toBe("Failure");
      if (deniedLink._tag === "Failure") {
        expect(Cause.squash(deniedLink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(linkCalls).toEqual([]);
      yield* setAccess(true);
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(true);
      expect((yield* link)._tag).toBe("Success");
      expect(linkCalls).toEqual([linkInput]);
      expect(yield* readLinks).toEqual({ links: [peer] });

      yield* setAccess(false);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(false);
      const deniedUnlink = yield* unlink;
      expect(deniedUnlink._tag).toBe("Failure");
      if (deniedUnlink._tag === "Failure") {
        expect(Cause.squash(deniedUnlink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(unlinkCalls).toEqual([]);
      expect(yield* readLinks).toEqual({ links: [peer] });
      yield* setAccess(true);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(true);
      expect((yield* unlink)._tag).toBe("Success");
      expect(unlinkCalls).toEqual([{ environmentId: peer.environmentId }]);
      expect(yield* readLinks).toEqual({ links: [] });
    }),
);

it.effect("requires access management to answer a link request", () =>
  Effect.gen(function* () {
    const { runtime, registry, setSession } = yield* makeHarness();
    yield* setSession(env, grant(true));
    const answer = createCommandPermissions(runtime, WS_METHODS.peerLinksAnswerRequest);
    expect(registry.get(answer.permissionAtom(env))).toBe(false);
    expect((yield* answer.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
      AuthAccessWriteScope,
    );
    yield* setSession(env, withScopes([AuthAccessWriteScope]));
    expect(registry.get(answer.permissionAtom(env))).toBe(true);
    yield* answer.authorize(registry, env);
  }),
);

it.effect("honors exact empty permissions and preserves legacy parent grants", () =>
  Effect.gen(function* () {
    const { runtime, registry, setSession } = yield* makeHarness();
    const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
    yield* setSession(env, { ...grant(true), permissions: [] });
    expect(registry.get(git.permissionAtom(env))).toBe(false);
    const denied = yield* git.authorize(registry, env).pipe(Effect.flip);
    expect(denied).toMatchObject({
      requiredPermission: AuthSourceControlWriteScope,
      requiredScope: AuthOrchestrationOperateScope,
    });
    const { permissions: _exact, ...legacy } = grant(true);
    yield* setSession(env, legacy);
    expect(registry.get(git.permissionAtom(env))).toBe(true);
    yield* git.authorize(registry, env);
  }),
);

it.effect("rejects protected unary and streamed RPCs outside a guarded command", () =>
  Effect.gen(function* () {
    let writes = 0;
    const session = {
      client: {
        [WS_METHODS.scheduledTasksDelete]: () =>
          Effect.sync(() => {
            writes++;
            return { id: ScheduledTaskId.make("task") };
          }),
        [WS_METHODS.gitRunStackedAction]: () =>
          Stream.fromEffect(
            Effect.sync(() => {
              writes++;
            }),
          ),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId: env, label: "target" },
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"];
    const unary = yield* requestGuarded(WS_METHODS.scheduledTasksDelete, {
      id: ScheduledTaskId.make("task"),
    }).pipe(Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(unary._tag).toBe("EnvironmentAuthorizationError");
    const streamed = yield* runStreamGuarded(WS_METHODS.gitRunStackedAction, {
      actionId: "test-action",
      cwd: "/repo",
      action: "commit",
    }).pipe(Stream.runDrain, Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(streamed._tag).toBe("EnvironmentAuthorizationError");
    expect(writes).toBe(0);
  }),
);

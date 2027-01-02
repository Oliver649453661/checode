import { describe, expect, it } from "@effect/vitest";
import {
  type AssetResource,
  AssetWorkspaceAssetNotFoundError,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { resolveMediaSource } from "../mediaSource.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  ASSET_URL_MAX_IN_FLIGHT,
  ASSET_URL_NOT_FOUND_COOLDOWN_MS,
  ASSET_URL_REMINT_COOLDOWN_MS,
  createAssetEnvironmentAtoms,
  makeRevisionedAssetUrlFamily,
} from "./assets.ts";

const createAssetTestEnvironment = Effect.fn("TestAssetUrl.createEnvironment")(function* (
  supervisors: ReadonlyMap<EnvironmentId, EnvironmentSupervisor.EnvironmentSupervisor["Service"]>,
  localFallback?: EnvironmentId,
) {
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atoms = createAssetEnvironmentAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
    localFallback === undefined
      ? undefined
      : Atom.make({ environmentId: localFallback, httpBaseUrl: `https://${localFallback}.test` }),
  );
  return { registry, atoms };
});

const makeSupervisor = (
  environmentId: EnvironmentId,
  session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>,
) =>
  Effect.gen(function* () {
    return EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: environmentId,
        httpBaseUrl: `https://${environmentId}.test`,
        wsBaseUrl: `wss://${environmentId}.test`,
      }),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      }),
      session,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  });

/**
 * Environments whose `assets.createUrl` never answers until the test releases a call.
 * `started` receives the environment of each call as it begins, and `inFlight` counts
 * calls that have begun and not yet been released or interrupted.
 */
const makeAssetUrlHarness = Effect.fn("TestAssetUrl.makeHarness")(function* (
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const started = yield* Queue.unbounded<EnvironmentId>();
  const inFlight = new Map<EnvironmentId, number>();
  const maxInFlight = new Map<EnvironmentId, number>();
  const releases = new Map<EnvironmentId, Queue.Queue<void>>();
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessions = new Map<
    EnvironmentId,
    SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>
  >();
  const makeSession = (environmentId: EnvironmentId) =>
    ({
      client: {
        [WS_METHODS.assetsCreateUrl]: () =>
          Effect.gen(function* () {
            const now = (inFlight.get(environmentId) ?? 0) + 1;
            inFlight.set(environmentId, now);
            maxInFlight.set(environmentId, Math.max(maxInFlight.get(environmentId) ?? 0, now));
            yield* Queue.offer(started, environmentId);
            yield* Queue.take(releases.get(environmentId)!);
            return { relativeUrl: "/api/assets/token/image.png", expiresAt: 4_000_000_000_000 };
          }).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                inFlight.set(environmentId, (inFlight.get(environmentId) ?? 1) - 1),
              ),
            ),
          ),
      },
    }) as unknown as RpcSession.RpcSession;
  for (const environmentId of environmentIds) {
    releases.set(environmentId, yield* Queue.unbounded<void>());
    const session = yield* SubscriptionRef.make(Option.some(makeSession(environmentId)));
    sessions.set(environmentId, session);
    supervisors.set(environmentId, yield* makeSupervisor(environmentId, session));
  }
  const { registry, atoms } = yield* createAssetTestEnvironment(supervisors);
  return {
    started,
    inFlight: (environmentId: EnvironmentId) => inFlight.get(environmentId) ?? 0,
    maxInFlight: (environmentId: EnvironmentId) => maxInFlight.get(environmentId) ?? 0,
    release: (environmentId: EnvironmentId) => Queue.offer(releases.get(environmentId)!, undefined),
    replaceSession: (environmentId: EnvironmentId) =>
      SubscriptionRef.set(sessions.get(environmentId)!, Option.some(makeSession(environmentId))),
    mountImages: (environmentId: EnvironmentId, count: number) => {
      for (let index = 0; index < count; index += 1) {
        registry.mount(
          atoms.createUrl({
            environmentId,
            input: { resource: { _tag: "attachment", attachmentId: `image-${index}` } },
          }),
        );
      }
    },
  };
});

describe("asset URL requests", () => {
  const remote = EnvironmentId.make("asset-remote");

  it.effect("keeps a thread of images from flooding one environment with requests", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      const total = ASSET_URL_MAX_IN_FLIGHT * 3;
      harness.mountImages(remote, total);

      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.inFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);

      // Each answer admits the next waiting request.
      for (let call = 0; call < total; call += 1) {
        yield* harness.release(remote);
        if (call < total - ASSET_URL_MAX_IN_FLIGHT) yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );

  it.effect("frees the limit when the session behind the requests is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      harness.mountImages(remote, ASSET_URL_MAX_IN_FLIGHT * 2);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }

      yield* harness.replaceSession(remote);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );
});

describe("desktop-local media fallback", () => {
  const remote = EnvironmentId.make("media-remote");
  const local = EnvironmentId.make("media-local");
  const threadId = ThreadId.make("remote-thread");

  // The remote is missing every file; the desktop has one at every absolute path.
  const makeFallback = Effect.fn("TestAssetUrl.makeFallback")(function* () {
    const calls: Array<EnvironmentId> = [];
    const makeSession = (environmentId: EnvironmentId) =>
      ({
        client: {
          [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) =>
            Effect.suspend(() => {
              calls.push(environmentId);
              return environmentId === remote
                ? Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource }))
                : Effect.succeed({ relativeUrl: "/api/assets/t/local.png", expiresAt: 4e12 });
            }),
        },
      }) as unknown as RpcSession.RpcSession;
    const supervisors = new Map([
      [
        remote,
        yield* makeSupervisor(
          remote,
          yield* SubscriptionRef.make(Option.some(makeSession(remote))),
        ),
      ],
      [
        local,
        yield* makeSupervisor(local, yield* SubscriptionRef.make(Option.some(makeSession(local)))),
      ],
    ]);
    const { registry, atoms } = yield* createAssetTestEnvironment(supervisors, local);
    const load = (source: string) => {
      const media = resolveMediaSource(source, { threadId, workspaceRoot: "/tmp/repo" });
      if (media?.access !== "environment") throw new Error(`${source} is not host media`);
      calls.length = 0;
      return AtomRegistry.getResult(
        registry,
        atoms.createUrl({ environmentId: remote, input: { resource: media.resource } }),
      ).pipe(
        Effect.result,
        Effect.map((result) => ({ loaded: result._tag === "Success", calls: [...calls] })),
      );
    };
    return { load };
  });

  it.effect("keeps a relative Markdown image on the thread's environment", () =>
    Effect.gen(function* () {
      const { load } = yield* makeFallback();
      expect(yield* load("docs/report.png")).toEqual({ loaded: false, calls: [remote] });
      // The same resolved path written absolute still falls back, and shares no cached result.
      expect(yield* load("/tmp/repo/docs/report.png")).toEqual({
        loaded: true,
        calls: [remote, local],
      });
    }),
  );
});

const revisionedEnvironmentId = EnvironmentId.make("environment-1");
const revisionedResource: AssetResource = {
  _tag: "workspace-file",
  threadId: ThreadId.make("thread-1"),
  path: "docs/diagram.png",
};

type MintResult = AsyncResult.AsyncResult<
  {
    relativeUrl: string;
    expiresAt: number;
    fileRevision?: string;
  },
  unknown
>;

const minted = (n: number, fileRevision?: string, expiresAt = 60 * 60_000): MintResult =>
  AsyncResult.success({
    relativeUrl: `/a/${n}`,
    expiresAt,
    ...(fileRevision === undefined ? {} : { fileRevision }),
  });

// A stand-in for the asset URL query: a refresh starts a mint (counted, shown as
// waiting) and `settle` completes the latest one.
function setup(initial: MintResult) {
  let mints = 0;
  let clock = 0;
  // Node removal runs on the registry's scheduler; `unmount` flushes it so the
  // next mount of the same revision builds a fresh node.
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const server = Atom.make(initial).pipe(Atom.keepAlive);
  const query = Atom.readable(
    (get) => get(server),
    () => {
      mints += 1;
      registry.set(server, AsyncResult.waiting(registry.get(server)));
    },
  ).pipe(Atom.keepAlive);
  const revisioned = makeRevisionedAssetUrlFamily(
    () => query,
    () => clock,
  );
  const atom = (revision: string | null) =>
    revisioned({
      environmentId: revisionedEnvironmentId,
      input: { resource: revisionedResource },
      revision,
    });
  const mount = (revision: string | null) => {
    const release = registry.mount(atom(revision));
    return () => {
      release();
      for (const task of scheduled.splice(0)) task();
    };
  };
  const settle = (fileRevision?: string, expiresAt?: number) =>
    registry.set(server, minted(mints + 1, fileRevision, expiresAt));
  const failNotFound = () =>
    registry.set(
      server,
      AsyncResult.failure(
        Cause.fail(new AssetWorkspaceAssetNotFoundError({ resource: revisionedResource })),
      ),
    );
  const url = (revision: string | null) => {
    const result = registry.get(atom(revision));
    return result._tag === "Success" ? result.value.relativeUrl : null;
  };
  const visit = (rev: string | null, dt = 0, fn?: () => void) => {
    clock += dt;
    const off = mount(rev);
    fn?.();
    off();
  };
  const refreshQuery = () => registry.refresh(query);
  const advance = (ms: number) => (clock += ms);
  return { mount, visit, settle, failNotFound, refreshQuery, advance, url, mints: () => mints };
}

describe("makeRevisionedAssetUrlFamily", () => {
  it("re-mints a settled URL on first read and on each new revision after cooldown, not on remount", () => {
    const { mount, settle, advance, mints } = setup(minted(0));

    mount("mutation-1")();
    expect(mints()).toBe(1);
    settle();

    mount("mutation-1")();
    expect(mints()).toBe(1);

    advance(ASSET_URL_REMINT_COOLDOWN_MS);
    mount("mutation-2")();
    expect(mints()).toBe(2);
  });

  it("keeps the URL while the file is unchanged and swaps it once the file changes", () => {
    const { mount, settle, advance, url } = setup(minted(0, "file-a"));

    const first = mount("mutation-1");
    settle("file-a");
    first();

    advance(ASSET_URL_REMINT_COOLDOWN_MS);
    const unchanged = mount("mutation-2");
    settle("file-a");
    expect(url("mutation-2")).toBe("/a/0");
    unchanged();

    // The query now holds /a/3; a later revision must still keep the URL on screen.
    advance(ASSET_URL_REMINT_COOLDOWN_MS);
    const stillUnchanged = mount("mutation-3");
    expect(url("mutation-3")).toBe("/a/0");
    settle("file-a");
    expect(url("mutation-3")).toBe("/a/0");
    stillUnchanged();

    advance(ASSET_URL_REMINT_COOLDOWN_MS);
    const edited = mount("mutation-4");
    settle("file-b");
    expect(url("mutation-4")).toBe("/a/5");
    edited();
  });

  it("throttles background re-mints for 15s unless refreshed or nearing expiry", () => {
    const { visit, settle, mints } = setup(minted(0, "a"));
    visit("m-1", 0, () => settle("a"));
    visit("m-2", ASSET_URL_REMINT_COOLDOWN_MS - 1);
    expect(mints()).toBe(1);
    visit("m-2:refresh:1", 0, () => settle("a", 100_000));
    expect(mints()).toBe(2);
    visit("m-3:refresh:1", 1_000, () => settle("a"));
    expect(mints()).toBe(3);
    visit("m-4:refresh:1", ASSET_URL_REMINT_COOLDOWN_MS);
    expect(mints()).toBe(4);
  });

  it("negative-caches NotFound for 60s and clears on manual retry", () => {
    const { visit, settle, failNotFound, refreshQuery, mints } = setup(AsyncResult.initial(true));
    visit("m-1", 0, failNotFound);
    visit("m-2", ASSET_URL_NOT_FOUND_COOLDOWN_MS - 1);
    expect(mints()).toBe(0);
    visit("m-3", 1, failNotFound);
    visit("m-4", 0, () => {
      expect(mints()).toBe(1);
      refreshQuery();
      settle("created");
    });
    visit("m-5", ASSET_URL_REMINT_COOLDOWN_MS);
    expect(mints()).toBe(3);
  });
});

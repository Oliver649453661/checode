import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

export type RouteOrder = "responsive" | "mobile" | "saved";

/**
 * "saved" waits for each route's check in saved order instead of giving direct
 * routes a shared head start, trading slower relay fallback for saved priority.
 */
export const ConnectionRouteOrder = Context.Reference<RouteOrder>(
  "@cheche/client-runtime/connection/driver/ConnectionRouteOrder",
  { defaultValue: () => "responsive" },
);

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;
// A phone can leave Wi-Fi while the same host stays reachable over Tailscale.
const LAN_GRACE_MS = 100;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
  }
>()("@cheche/client-runtime/connection/driver/ConnectionDriver") {}

export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
) {
  const routes = usableRoutes(entry);
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
      Scope.provide(routeScope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit))),
      Effect.result,
    );
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    const error = result.failure;
    // An incompatible server is the same server on every route.
    if (error.reason === "unsupported" || routes.length === 1) return yield* error;
    if (error._tag === "ConnectionTransientError") {
      transient ??= error;
      firstTransient ??= error;
    } else if (error.hop === "relay" || error.hop === "tunnel") {
      // A Cheche Connect refusal cannot explain why a direct route failed.
      relayRefused ??= error;
    } else blocked ??= error;
    if (isHostCredentialRefusal(error)) refusedRouteIds.push(connectionRouteId(route.target));
    return undefined;
  });
  if (routes.length === 1) return (yield* attempt(routes[0]!))!;

  const checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
  const headStart =
    routeOrder === "saved"
      ? undefined
      : yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS));
  const kinds = routeOrder === "mobile" ? routes.map(connectionRouteKind) : [];
  const tailnet = checks.filter((_, index) => kinds[index] === "tailnet");
  // Only a matching descriptor starts the shared grace period. Leave all probes running
  // for fallback and never wait longer than the original head start.
  const lan =
    headStart && tailnet.length && kinds.includes("lan")
      ? yield* Effect.raceAll(
          tailnet.map((probe) =>
            Fiber.join(probe).pipe(Effect.filterOrFail((answer) => answer === "answered")),
          ),
        ).pipe(
          Effect.andThen(Effect.sleep(LAN_GRACE_MS)),
          Effect.catch(() => Effect.never),
          Effect.raceFirst(Fiber.join(headStart)),
          Effect.forkChild,
        )
      : headStart;

  const pending = new Set<number>();
  const silent: number[] = [];
  const answer = (index: number) =>
    Fiber.join(checks[index]!).pipe(Effect.map((check) => ({ index, check })));
  // After the shared deadline take late replies as they arrive, then retry truly silent routes in order.
  for (let next = 0; next < routes.length || pending.size;) {
    const limit = kinds[next] === "lan" ? lan : headStart;
    const { index, check } = yield* next === routes.length
      ? Effect.raceAllFirst(Array.from(pending, answer))
      : limit
        ? Effect.raceFirst(
            answer(next),
            Fiber.join(limit).pipe(Effect.as({ index: next, check: "pending" as const })),
          )
        : answer(next);
    if (next < routes.length) next++;
    else pending.delete(index);
    if (check === "pending") pending.add(index);
    else if (check === "silent") silent.push(index);
    else {
      const lease = yield* attempt(routes[index]!);
      if (lease) return lease;
    }
  }
  for (const index of silent.sort((a, b) => a - b)) {
    // A route still silent after its whole check can hold the attempt open far
    // longer than the check did. Once another route failed in a way that
    // retries, the retry reaches it sooner than waiting here would.
    if (transient !== undefined) break;
    const lease = yield* attempt(routes[index]!);
    if (lease) return lease;
    // A route that never answered cannot explain why a host that answered refused.
    if ((blocked ?? relayRefused) !== undefined) transient = undefined;
  }
  return yield* (
    transient ??
    blocked ??
    firstTransient ??
    relayRefused ??
    new ConnectionTransientError({
      reason: "endpoint-unavailable",
      ...translatableDetail(
        msg`${{ host: entry.target.label }} did not answer on any saved route.`,
      ),
    })
  );
});

export const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  Effect.filterOrElse(
    check,
    (status): status is Exclude<RouteCheck, "answered"> => status !== "answered",
    () =>
      Effect.match(prepare, {
        onSuccess: (): RoutePreflight => "ready",
        onFailure: (error): RoutePreflight =>
          isHostCredentialRefusal(error) ? "refused" : "unprepared",
      }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const routeOrder = yield* ConnectionRouteOrder;
  const httpClient = yield* HttpClient.HttpClient;

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (httpBaseUrl: string, environmentId: string, keepsItsHost: boolean) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (route) {
        yield* reportProgress({ stage: "preparing" });
        const prepare = resolver.prepare(routeEntry(entry, route));
        let prepared = yield* prepare.pipe(
          Effect.provideService(RemoteEnvironmentAuthorization.OpeningDirectSocket, true),
        );
        yield* reportProgress({ stage: "opening", prepared });
        let session: RpcSession.RpcSession | undefined;
        if (prepared.socketHeaders?.["x-che-network"]) {
          const scope = yield* Scope.fork(yield* Scope.Scope);
          // A proxy can refuse upgrade headers without a usable error. Close that dial and let
          // the ticket path check the host again. A slow initial config never restarts the dial.
          session = yield* sessions.connect(prepared).pipe(
            Scope.provide(scope),
            Effect.tap((s) => s.socketOpened ?? s.ready),
            Effect.timeout("2 seconds"),
            Effect.catch(() => Effect.as(Scope.close(scope, Exit.void), undefined)),
          );
          if (!session) {
            yield* reportProgress({ stage: "preparing" });
            prepared = yield* prepare;
            yield* reportProgress({ stage: "opening", prepared });
          }
        }
        session ??= yield* sessions.connect(prepared);
        yield* reportProgress({ stage: "synchronizing", prepared, session });
        yield* session.ready;
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (prepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: prepared.environmentId,
              expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
              ...(prepared.httpAuthorization.directConnection
                ? { directConnection: prepared.httpAuthorization.directConnection }
                : {}),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not renew the connection's credential.", { error }),
              ),
              Effect.forkScoped,
            );
        }
        return { prepared, session } satisfies RouteConnection;
      }),
      routeOrder,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);

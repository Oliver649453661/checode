import { EnvironmentId } from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";

const ENVIRONMENT = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };

const bearerTarget = (connectionId: string) =>
  new BearerConnectionTarget({ ...ENVIRONMENT, connectionId });

const reply = (delay: number, answer: ConnectionDriver.RouteCheck = "answered") =>
  Effect.sleep(delay).pipe(Effect.as(answer));
const failure = (detail: string) =>
  Effect.fail(new ConnectionTransientError({ reason: "transport", detail }));

const fakeConnection = (target: BearerConnectionTarget) => ({
  prepared: { target } as PreparedConnection,
  session: {} as RpcSession.RpcSession,
});

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({ ...ENVIRONMENT, connectionId });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target ? Effect.fail(refused) : failure("Timed out.");
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  it.effect("connects over a late-answering route without waiting for still-silent routes", () =>
    Effect.gen(function* () {
      const dead = bearerTarget("dead-tailnet");
      const slow = bearerTarget("slow-lan");
      const connection = fakeConnection(slow);
      let deadCheckInterrupted = false;
      const attempted: Array<string> = [];

      const fiber = yield* ConnectionDriver.connectOverRoutes(
        {
          target: dead,
          profile: Option.none(),
          enabled: true,
          alternateRoutes: [{ target: slow, profile: Option.none() }],
        },
        (route) =>
          route.target === dead
            ? reply(2500, "silent").pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    deadCheckInterrupted = true;
                  }),
                ),
              )
            : reply(600),
        (route) => {
          attempted.push(route.target === dead ? "dead-tailnet" : "slow-lan");
          return Effect.succeed(connection);
        },
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* TestClock.adjust("600 millis");

      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
        connection.prepared,
      );
      expect(attempted).toEqual(["slow-lan"]);
      expect(deadCheckInterrupted).toBe(true);
    }),
  );

  it.effect.each([
    { routeOrder: "responsive", expected: ["relay", "first-late", "second-late"] },
    { routeOrder: "saved", expected: ["first-late", "second-late"] },
  ] as const)(
    "uses $routeOrder order when preferred routes answer after the head start",
    ({ routeOrder, expected }) =>
      Effect.gen(function* () {
        const firstLate = bearerTarget("first-late");
        const secondLate = bearerTarget("second-late");
        const stillSilent = bearerTarget("still-silent");
        const relay = new RelayConnectionTarget(ENVIRONMENT);
        const connection = fakeConnection(secondLate);
        const attempted: Array<string> = [];

        const fiber = yield* ConnectionDriver.connectOverRoutes(
          {
            target: firstLate,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [
              { target: secondLate, profile: Option.none() },
              { target: stillSilent, profile: Option.none() },
              { target: relay, profile: Option.none() },
            ],
          },
          ({ target }) => {
            if (target === relay) return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
            if (target === stillSilent) return reply(2500, "silent");
            return reply(target === firstLate ? 600 : 550);
          },
          ({ target }) => {
            if (target === relay) {
              attempted.push("relay");
              return Effect.delay(failure("Relay unavailable."), 300);
            }
            if (target === firstLate) {
              attempted.push("first-late");
              return failure("First route failed.");
            }
            attempted.push("second-late");
            return Effect.succeed(connection);
          },
          routeOrder,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(expected);
      }),
  );

  it.effect.each([
    { lanMs: 127, expected: "lan", ready: 127 },
    { lanMs: 2500, expected: "tailnet", ready: 140 },
  ])(
    "gives a LAN answering after $lanMs ms one grace period on mobile",
    ({ lanMs, expected, ready }) =>
      Effect.gen(function* () {
        const route = (connectionId: string, host: string) => ({
          target: bearerTarget(connectionId),
          profile: Option.some(
            new BearerConnectionProfile({
              ...ENVIRONMENT,
              connectionId,
              httpBaseUrl: "http://" + host,
              wsBaseUrl: "ws://" + host,
            }),
          ),
        });
        const lan = route("lan", "192.168.0.2");
        const vpn = route("tailnet", "computer.example.ts.net");
        const fiber = yield* ConnectionDriver.connectOverRoutes(
          { ...lan, enabled: true, alternateRoutes: [vpn] },
          ({ target }) => reply(target === lan.target ? lanMs : 40),
          ({ target }) =>
            Effect.succeed(fakeConnection(target === lan.target ? lan.target : vpn.target)),
          "mobile",
        ).pipe(Effect.scoped, Effect.forkChild);
        yield* TestClock.adjust(ready - 1);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) && exit.value.prepared.target).toEqual(
          bearerTarget(expected),
        );
      }),
  );

  describe("publish-only relay", () => {
    const relay = {
      target: new RelayConnectionTarget(ENVIRONMENT),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unreachable = {
      target: bearerTarget("unreachable"),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = bearerTarget("usable");
        const connection = fakeConnection(usable);
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });
});

// @effect-diagnostics nodeBuiltinImport:off -- exercises real listener ownership and HTTP socket handoff.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import { claimLoopback, LoopbackClaimError, needsLoopbackClaim } from "./loopbackClaim.ts";

it.effect("reserves IPv4 loopback only for wildcard Windows listeners", () =>
  Effect.sync(() => {
    for (const host of ["", "0.0.0.0", "::", "[::]"]) {
      assert.isTrue(needsLoopbackClaim("win32", host));
      assert.isFalse(needsLoopbackClaim("linux", host));
    }
    for (const host of ["127.0.0.1", "localhost", "::1", "192.168.1.2"]) {
      assert.isFalse(needsLoopbackClaim("win32", host));
    }
  }),
);

it.live(
  "forwards local requests to the bound HTTP server, rejects conflicts and releases the port",
  () =>
    Effect.gen(function* () {
      const windows = (yield* HostProcess.Platform) === "win32";
      const server = NodeHttp.createServer((_, response) => response.writeHead(204).end());
      assert.instanceOf(yield* claimLoopback(server).pipe(Effect.flip), LoopbackClaimError);
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              // Unix wildcard sockets already own 127.0.0.1, so use a separate IPv6 socket there.
              server.listen(0, windows ? "0.0.0.0" : "::1", resolve);
            }),
        ),
        () => Effect.sync(() => server.close()),
      );
      const address = server.address();
      if (!address || typeof address === "string") return yield* Effect.die("Missing TCP port");
      const claimed = yield* Effect.scoped(
        Effect.gen(function* () {
          const claim = yield* claimLoopback(server);
          const conflict = yield* claimLoopback(server).pipe(Effect.flip);
          assert.instanceOf(conflict, LoopbackClaimError);
          assert.equal(conflict.port, address.port);
          const status = yield* Effect.promise(
            () =>
              new Promise<number | undefined>((resolve, reject) => {
                NodeHttp.get(
                  { host: "127.0.0.1", port: address.port, agent: false },
                  (response) => {
                    response.resume();
                    resolve(response.statusCode);
                  },
                ).once("error", reject);
              }),
          );
          assert.equal(status, 204);
          return claim;
        }),
      );
      assert.isFalse(claimed.listening);
      assert.isTrue(server.listening);
      assert.isTrue((yield* claimLoopback(server)).listening);
    }),
);

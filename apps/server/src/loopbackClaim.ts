// @effect-diagnostics nodeBuiltinImport:off -- forwards raw sockets to the existing HTTP server.
import * as NodeNet from "node:net";
import { isWildcardHost } from "@cheche/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class LoopbackClaimError extends Schema.TaggedError<LoopbackClaimError>()(
  "LoopbackClaimError",
  { port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    if (!this.port) return "Cannot reserve loopback before the HTTP server has a TCP port.";
    return `Could not reserve 127.0.0.1:${this.port} for this server. Check for another listener or use a different port.`;
  }
}

// On Windows a more specific bind, including WSL forwarding, can take traffic from a wildcard.
export const needsLoopbackClaim = (platform: NodeJS.Platform, bindHost: string) =>
  platform === "win32" && (bindHost === "" || isWildcardHost(bindHost));

export const claimLoopback = Effect.fn("loopbackClaim.claimLoopback")(function* (
  server: NodeNet.Server,
) {
  const address = server.address();
  if (address === null || typeof address === "string" || !address.port) {
    return yield* new LoopbackClaimError({ port: 0, cause: "Missing TCP listener" });
  }
  const { port } = address;
  return yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, LoopbackClaimError>((resume) => {
      const claim = NodeNet.createServer({ noDelay: true }, (socket) =>
        server.emit("connection", socket),
      );
      claim.once("error", (cause) => resume(Effect.fail(new LoopbackClaimError({ port, cause }))));
      claim.listen(port, "127.0.0.1", () => resume(Effect.succeed(claim)));
    }),
    // HTTP owns the transferred sockets. Waiting for them here would block its shutdown.
    (claim) => Effect.sync(() => claim.close()),
  );
});

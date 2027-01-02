import { assert, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@cheche/contracts";
import { fakeSourceControlDriverInstance } from "@cheche/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
const kind = SourceControlProviderKind.make;
it.effect("keeps explicit provider tokens out of the checkout credential lookup", () =>
  Effect.gen(function* () {
    const token = Redacted.make("checkout-token");
    const resolver = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment.pipe(
      Effect.provide(
        AgentSourceControlEnvironment.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: (cwd) =>
                  Effect.succeed(
                    cwd === "/git"
                      ? {
                          provider: kind("github"),
                          canonicalKey: "github.com/acme/web",
                          displayName: "acme/web",
                          locator: {
                            source: "git-remote",
                            remoteName: "origin",
                            remoteUrl: "https://github.com/acme/web.git",
                          },
                        }
                      : null,
                  ),
              }),
              Layer.succeed(
                BuiltInDrivers.SourceControlDrivers,
                BuiltInDrivers.fromInstances([
                  {
                    ...fakeSourceControlDriverInstance("github"),
                    agentEnvironment: () => Effect.succeed({ GH_TOKEN: token }),
                  },
                ]),
              ),
            ),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(yield* resolver.forCheckout("/git", [{ name: "GITHUB_TOKEN" }]), {});
    assert.deepStrictEqual(yield* resolver.forCheckout("/git", [{ name: "GH_TOKEN" }]), {});
    assert.deepStrictEqual(yield* resolver.forCheckout("/other"), {});
    assert.deepStrictEqual(yield* resolver.forCheckout("/git"), { GH_TOKEN: token });
  }),
);

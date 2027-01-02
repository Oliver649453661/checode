import { CodexSettings, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { resolveCodexContinuationLaunch } from "./CodexContinuation.ts";

const settings = Schema.decodeSync(CodexSettings);

it.effect.each(["CODEX_HOME", "Codex_Home"])(
  "keeps secondary terminal credentials in the shadow home when inheriting %s",
  (key) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const stateDir = path.resolve("state");
      const shared = path.resolve("primary");
      const instanceId = ProviderInstanceId.make("codex_plus");
      const { layout, args } = yield* resolveCodexContinuationLaunch({
        config: settings({ launchArgs: "--profile default" }),
        instanceId,
        stateDir,
        environment: { [key]: shared, CheCode_Codex_Launch_Args: "--profile work" },
      });
      expect(layout).toMatchObject({
        mode: "authOverlay",
        sharedHomePath: shared,
        effectiveHomePath: path.join(stateDir, "providers", "codex", instanceId, "shadow"),
      });
      expect(args).toContain('cli_auth_credentials_store="file"');
      expect(args.slice(-2)).toEqual(["--profile", "work"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect("respects an explicit Codex home for a secondary terminal", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const homePath = path.resolve("independent");
    const { layout, args } = yield* resolveCodexContinuationLaunch({
      config: settings({ homePath }),
      instanceId: ProviderInstanceId.make("codex_plus"),
      stateDir: path.resolve("state"),
      environment: { CODEX_HOME: path.resolve("primary") },
    });
    expect(layout).toMatchObject({ mode: "direct", effectiveHomePath: homePath });
    expect(args).not.toContain('cli_auth_credentials_store="file"');
  }).pipe(Effect.provide(NodeServices.layer)),
);

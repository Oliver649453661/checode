import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@cheche/shared/HostProcess";

import type { ManagedPolicyDocument } from "@cheche/contracts";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const SentBatch = Schema.fromJsonString(
  Schema.Struct({
    batch: Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        event: Schema.String,
        distinct_id: Schema.String,
        properties: Schema.Struct({
          installId: Schema.optionalKey(Schema.String),
          serverOs: Schema.optionalKey(Schema.String),
        }),
      }),
    ),
  }),
);
const decodeSentBatch = Schema.decodeEffect(SentBatch);
type SentEvent = (typeof SentBatch.Type)["batch"][number];
const record = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  yield* analytics.record("test.consent");
});

const analyticsLayerWith = (
  client: HttpClient.HttpClient,
  policy?: ManagedPolicyDocument,
  telemetryEnv: { readonly CHECODE_TELEMETRY_ENABLED?: boolean } = {
    CHECODE_TELEMETRY_ENABLED: true,
  },
) =>
  AnalyticsService.layer.pipe(
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "che-telemetry-retry-" }),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ...telemetryEnv,
          CHECODE_TELEMETRY_KEY: "phc_test_key",
          CHECODE_TELEMETRY_HOST: "http://localhost",
          WSL_DISTRO_NAME: "Acme-Client-Secret-Ubuntu",
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(HttpClient.HttpClient, client),
        ManagedPolicy.layerTest(policy),
      ),
    ),
  );

const capture = (
  action: Effect.Effect<void, never, AnalyticsService.AnalyticsService>,
  policy?: ManagedPolicyDocument,
  env?: Parameters<typeof analyticsLayerWith>[2],
) =>
  Effect.gen(function* () {
    const events: SentEvent[] = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected a JSON batch");
        const body = new TextDecoder().decode(request.body.body);
        assert.isFalse(body.includes("Acme-Client-Secret-Ubuntu"));
        const { batch } = yield* decodeSentBatch(body).pipe(Effect.orDie);
        events.push(...batch);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }),
    );
    yield* action.pipe(Effect.provide(analyticsLayerWith(client, policy, env)));
    return events;
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("waits for desktop shell consent and honors a late telemetry opt-out", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { CHECODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
      const batches = yield* capture(
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          assert.notEqual(analytics.disabledForProcess, true);
          yield* analytics.record("test.before-discovery");
          yield* analytics.flush;
          env.CHECODE_TELEMETRY_ENABLED = "false";
          delete env.CHECODE_DESKTOP_SHELL_DISCOVERY_PENDING;
          yield* analytics.record("test.opted-out");
          yield* analytics.flush;
          env.CHECODE_TELEMETRY_ENABLED = "true";
          yield* analytics.record("test.allowed");
          yield* analytics.flush;
        }),
      ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.deepEqual(
        batches.map((event) => event.event),
        ["test.allowed"],
      );
    }),
  );

  it.effect("sends nothing while DO_NOT_TRACK is set", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { DO_NOT_TRACK: "1" };
      const batches = yield* capture(
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          assert.notEqual(analytics.disabledForProcess, true);
          yield* analytics.record("test.do-not-track");
          yield* analytics.flush;
          env.DO_NOT_TRACK = "0";
          yield* analytics.record("test.allowed");
          yield* analytics.flush;
        }),
      ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.deepEqual(
        batches.map((event) => event.event),
        ["test.allowed"],
      );
    }),
  );

  it.effect("sends an anonymous event under its own id and without the install id", () =>
    Effect.gen(function* () {
      const batches = yield* capture(
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.linked");
          yield* analytics.record("test.anonymous", {}, { anonymous: true });
          yield* analytics.flush;
        }),
      );
      const linked = batches.find((event) => event.event === "test.linked");
      const anonymous = batches.find((event) => event.event === "test.anonymous");
      assert.ok(linked && anonymous);

      assert.isDefined(linked?.properties.installId);
      assert.isDefined(linked?.properties.serverOs);
      assert.equal(anonymous?.distinct_id, anonymous?.uuid);
      assert.notEqual(anonymous?.distinct_id, linked?.distinct_id);
      assert.isUndefined(anonymous?.properties.installId);
      assert.isUndefined(anonymous?.properties.serverOs);
    }),
  );

  it.effect("respects policy denial and requires an explicit opt-in", () =>
    Effect.gen(function* () {
      const recordWhileDisabled = Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        assert.equal(analytics.disabledForProcess, true);
        yield* record;
      });
      assert.deepEqual(
        yield* capture(recordWhileDisabled, {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { telemetry: false },
        }),
        [],
      );
      assert.deepEqual(yield* capture(recordWhileDisabled, undefined, {}), []);
    }),
  );
  it.effect("shutdown stops waiting for a telemetry endpoint that never answers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        analyticsLayerWith(HttpClient.make(() => Effect.never)),
        scope,
      );
      yield* record.pipe(Effect.provide(context));

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);
    }),
  );
});

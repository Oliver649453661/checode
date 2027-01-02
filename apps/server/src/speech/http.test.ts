import { encodeSpeechPcmRequest } from "@cheche/shared/speech";
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off - real HTTP streaming boundary test.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import {
  AuthSessionId,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  SpeechSynthesisError,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  SPEECH_MAX_OPTIONS_BYTES,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type EnvironmentSpeechModel,
  EnvironmentVoiceHttpApi,
} from "@cheche/contracts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as NetAddress from "effect/net/NetAddress";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as MathSpeech from "./MathSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import { SPEECH_MODELS } from "./model.ts";
import { speechHttpApiLayer } from "./http.ts";

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);

const principalWith = (scopes: ReadonlySet<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes,
      }),
    ),
  );
const principal = (...scopes: AuthEnvironmentScope[]) => principalWith(new Set(scopes));

const routes = HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
  Layer.provide(speechHttpApiLayer),
);

const notFoundHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const makeVoiceBase = (httpClient = notFoundHttpClient) => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    SecureRandom.layerWebCrypto,
    httpClient,
  );
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "che-speech-http-" }).pipe(
    Layer.provide(platform),
  );
  const settings = ServerSettings.layerTest();
  const secrets = SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) });
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(config),
    Layer.provide(platform),
  );
  const vcsRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(config),
    Layer.provide(platform),
  );
  const sourceControl = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([]),
  ).pipe(
    Layer.provide(vcsRegistry),
    Layer.provide(git),
    Layer.provide(config),
    Layer.provide(settings),
    Layer.provide(TestSourceControlHost.layer()),
  );
  const instanceRegistry = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(Layer.provide(secrets));
  const providerRegistry = ProviderRegistry.layer.pipe(
    Layer.provide(instanceRegistry),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(ProviderLatestVersions.layer),
    Layer.provide(config),
    Layer.provide(platform),
  );
  const textGeneration = TextGeneration.layer.pipe(
    Layer.provide(instanceRegistry),
    Layer.provide(sourceControl),
    Layer.provide(settings),
    Layer.provide(ProviderInstallationGate.layer),
    Layer.provide(secrets),
    Layer.provide(platform),
  );
  const modelStore = SpeechModelStore.layer.pipe(Layer.provide(config), Layer.provide(platform));
  const cloud = CloudSpeech.layer.pipe(
    Layer.provide(settings),
    Layer.provide(secrets),
    Layer.provide(platform),
  );
  const local = LocalSpeechSynthesis.layer.pipe(
    Layer.provide(modelStore),
    Layer.provide(config),
    Layer.provide(platform),
  );
  const aligner = SpeechAligner.layer.pipe(Layer.provide(local));
  const streams = SpeechSynthesisStreams.layer.pipe(
    Layer.provide(cloud),
    Layer.provide(local),
    Layer.provide(aligner),
    Layer.provide(platform),
  );
  const speech = SpeechService.layer.pipe(
    Layer.provide(modelStore),
    Layer.provide(settings),
    Layer.provide(platform),
  );
  const openRouter = OpenRouterSignIn.layer.pipe(Layer.provide(cloud), Layer.provide(platform));
  const environment = ServerEnvironment.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(settings),
    Layer.provide(config),
    Layer.provide(platform),
  );
  return {
    cloud,
    local,
    streams,
    speech,
    dependencies: Layer.mergeAll(
      cloud,
      local,
      streams,
      speech,
      providerRegistry,
      settings,
      textGeneration,
      openRouter,
      MathSpeech.layer,
      environment,
    ),
  };
};

const overrideLayer = <I, S extends object, E>(
  tag: Context.Service<I, S>,
  base: Layer.Layer<I, E>,
  overrides: Partial<S>,
) =>
  Layer.effect(
    tag,
    Effect.map(tag, (real) => ({ ...real, ...overrides })),
  ).pipe(Layer.provide(base));

it.effect.each([false, true])(
  "guards speech generation and model discovery with operate scope (%s)",
  (allowed) =>
    Effect.gen(function* () {
      const start = vi.fn<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]["start"]>(() =>
        Effect.succeed("stream-token"),
      );
      const local = {
        download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
        wordTiming: Effect.succeed({ state: "downloadable" as const, size: 205 }),
      };
      const base = makeVoiceBase();
      const { handler, dispose } = HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(
            overrideLayer(LocalSpeechSynthesis.LocalSpeechSynthesis, base.local, local),
          ),
          Layer.provide(
            principal(allowed ? AuthOrchestrationOperateScope : AuthSettingsWriteScope),
          ),
          Layer.provide(
            overrideLayer(CloudSpeech.CloudSpeech, base.cloud, {
              synthesisModels: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
            }),
          ),
          Layer.provide(
            overrideLayer(SpeechSynthesisStreams.SpeechSynthesisStreams, base.streams, { start }),
          ),
          Layer.provide(base.dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const payload = {
        text: "Hello.",
        model: "speech",
        voice: "reader",
        speed: 1,
        language: "auto",
      };
      const call = (provider: string) =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost/api/voice/synthesis/${provider}/stream`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
            context,
          ),
        );
      const response = yield* call("xai");
      const catalog = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/xai/models"), context),
      );
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(catalog.status).toBe(allowed ? 200 : 403);
      // Installing a local model downloads hundreds of megabytes, so it needs settings access.
      const install = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: "supertonic-3" }),
          }),
          context,
        ),
      );
      expect(install.status).toBe(allowed ? 403 : 200);
      expect((yield* call("local")).status).toBe(allowed ? 200 : 403);
      if (allowed) {
        start.mockReturnValueOnce(
          Effect.fail(
            new SpeechSynthesisError({
              provider: "xai",
              reason: "unavailable",
              cause: new Error("private provider diagnostic"),
            }),
          ),
        );
        const failure = yield* call("xai");
        expect(failure.status).toBe(422);
        const body = yield* Effect.promise(() => failure.json());
        expect(body).toMatchObject({ provider: "xai", reason: "unavailable" });
        expect(body).not.toHaveProperty("cause");
        expect(JSON.stringify(body)).not.toContain("private provider diagnostic");
      }
    }).pipe(Effect.scoped),
);

it.live("rejects oversized chunked audio without invoking transcription", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn(() => Effect.succeed("unexpected"));
    const base = makeVoiceBase();
    const protectedRoutes = routes.pipe(
      Layer.provide(principal(AuthOrchestrationOperateScope)),
      Layer.provide(overrideLayer(SpeechService.SpeechService, base.speech, { transcribe })),
    );
    yield* Effect.gen(function* () {
      yield* Layer.build(
        HttpRouter.serve(protectedRoutes, { disableLogger: true, disableListenLog: true }),
      );
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `http://${host}:${address.port}/api/voice/transcribe`;
      const select = yield* Effect.promise(() =>
        fetch(new URL("models/select", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: "test" }),
        }),
      );
      expect(select.status).toBe(403);
      const unload = yield* Effect.promise(() =>
        fetch(new URL("models/unload", url), { method: "POST" }),
      );
      expect(unload.status).toBe(403);
      const changeKey = yield* Effect.promise(() =>
        fetch(new URL("cloud/xai/key", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "fixture" }),
        }),
      );
      expect(changeKey.status).toBe(403);
      yield* Effect.promise(() =>
        expect(
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new Uint8Array(SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 4),
                );
                controller.enqueue(new Uint8Array(4));
                controller.close();
              },
            }),
            duplex: "half",
          }),
        ).resolves.toMatchObject({ status: 413 }),
      );
      expect(transcribe).not.toHaveBeenCalled();
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, base.dependencies)),
    );
  }),
);

it.effect("keeps keys write-only and returns provider failures without an auth challenge", () =>
  Effect.gen(function* () {
    const reference = { provider: "work", reference: "op://Work/Voice/key" };
    const scopes = new Set<AuthEnvironmentScope>([
      AuthOrchestrationOperateScope,
      AuthSettingsWriteScope,
    ]);
    const base = makeVoiceBase(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("private credential diagnostic", { status: 401 }),
            ),
          ),
        ),
      ),
    );
    const local = overrideLayer(LocalSpeechSynthesis.LocalSpeechSynthesis, base.local, {
      wordTiming: Effect.undefined,
      catalog: Effect.succeed({
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        models: [
          {
            id: "fixture-voice",
            name: "Fixture voice",
            voices: [],
            install: {
              state: "installed",
              size: 1,
              linkedFrom: "/home/someone/models/voice.gguf",
            },
          },
        ],
      }),
    });
    const linkedModel: EnvironmentSpeechModel = {
      ...SPEECH_MODELS[0]!,
      active: true,
      state: "installed",
      linkedFrom: "/home/someone/models/fixture.gguf",
    };
    const { handler, dispose } = HttpRouter.toWebHandler(
      routes.pipe(
        Layer.provide(local),
        Layer.provide(principalWith(scopes)),
        Layer.provide(
          overrideLayer(SpeechService.SpeechService, base.speech, {
            models: () => Effect.succeed({ models: [linkedModel] }),
          }),
        ),
        Layer.provide(base.dependencies),
        Layer.provide(HttpServer.layerServices),
        Layer.provide(NodeServices.layer),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const context = yield* Layer.build(NodeServices.layer);
    const call = (path: string, init?: RequestInit) =>
      Effect.promise(() =>
        handler(new Request(`http://localhost/api/voice/cloud/${path}`, init), context),
      );
    const saved = yield* call("openai/key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "fixture" }),
    });
    expect(saved.status).toBe(204);
    expect(yield* Effect.promise(() => saved.text())).toBe("");
    const keys = yield* call("keys");
    expect(yield* Effect.promise(() => keys.json())).toEqual({
      openai: true,
      xai: false,
      openrouter: false,
      elevenlabs: false,
    });
    const setReference = (key: unknown) =>
      call("xai/key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key }),
      });
    // A reference needs the scope that saving it through settings would.
    const refused = yield* setReference(reference);
    expect(refused.status).toBe(403);
    expect(yield* Effect.promise(() => refused.json())).toMatchObject({
      requiredPermission: AuthProvidersManageScope,
    });
    const current = yield* call("keys");
    expect(yield* Effect.promise(() => current.json())).toMatchObject({ xai: false });
    scopes.add(AuthProvidersManageScope);
    expect((yield* setReference(reference)).status).toBe(204);
    const updated = yield* call("keys");
    expect(yield* Effect.promise(() => updated.json())).toMatchObject({ xai: true });
    expect((yield* setReference(reference.reference)).status).toBe(400);
    const failed = yield* call("openai/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    });
    expect(failed.status).toBe(422);
    expect(yield* Effect.promise(() => failed.json())).toEqual({
      _tag: "CloudSpeechError",
      provider: "openai",
      reason: "rejected-key",
    });
    // Naming a path on the environment needs filesystem access, not only settings access.
    const linkSynthesisModel = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/synthesis/local/models/link", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "/models" }),
        }),
        context,
      ),
    );
    expect(linkSynthesisModel.status).toBe(403);
    const synthesisModels = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/voice/synthesis/local/models"), context),
    );
    expect(synthesisModels.status).toBe(200);
    expect(yield* Effect.promise(() => synthesisModels.text())).not.toContain("/home/someone");
    const link = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/models/link", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "/models" }),
        }),
        context,
      ),
    );
    expect(link.status).toBe(403);
    const listed = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/voice/models"), context),
    );
    expect(listed.status).toBe(200);
    expect(yield* Effect.promise(() => listed.text())).not.toContain("/home/someone");
  }),
);

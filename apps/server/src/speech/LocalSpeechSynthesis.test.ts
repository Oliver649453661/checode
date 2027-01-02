import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AUDIO_CPP_VERSION } from "@cheche/audio-cpp";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { expect, vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const unusedHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const withService = <A, E>(
  store: Partial<SpeechModelStore.SpeechModelStore["Service"]>,
  body: (
    service: LocalSpeechSynthesis.LocalSpeechSynthesis["Service"],
  ) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = path.join(
      config.stateDir,
      "speech",
      "runtime",
      `audio-cpp-${AUDIO_CPP_VERSION}-darwin-arm64`,
    );
    yield* fs.makeDirectory(path.join(runtime, "libs"), { recursive: true });
    yield* fs.writeFileString(path.join(runtime, ".che-complete"), AUDIO_CPP_VERSION);
    yield* fs.writeFileString(path.join(runtime, "libs", "libaudiocpp.0.1.0.dylib"), "");
    return yield* body(yield* LocalSpeechSynthesis.LocalSpeechSynthesis);
  }).pipe(
    Effect.provide(
      LocalSpeechSynthesis.layer.pipe(
        Layer.provide(
          Layer.effect(
            SpeechModelStore.SpeechModelStore,
            Effect.map(SpeechModelStore.SpeechModelStore, (realStore) =>
              SpeechModelStore.SpeechModelStore.of({
                ...realStore,
                isReady: () => Effect.succeed(false),
                linkedFrom: () => Effect.undefined,
                ...store,
              }),
            ),
          ).pipe(Layer.provide(SpeechModelStore.layer)),
        ),
        Layer.provide(unusedHttpClient),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "che-local-speech-" })),
        Layer.provide(SecureRandom.layerWebCrypto),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Architecture, "arm64"),
  );

it.effect("joins a second download of the same model instead of starting another install", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const download = vi.fn(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as("/unused"),
      ),
    );
    yield* withService({ download }, (service) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(service.download("supertonic-3"));
        const second = yield* Effect.forkChild(service.download("supertonic-3"));
        yield* Deferred.await(started);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(download).toHaveBeenCalledTimes(1);
      }),
    );
  }),
);

it.effect("refuses a download or link while a removal deletes the shared runtime", () =>
  Effect.gen(function* () {
    const removing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* withService(
      {
        remove: () =>
          Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(release))),
      },
      (service) =>
        Effect.gen(function* () {
          const removal = yield* Effect.forkChild(service.remove("supertonic-3"));
          yield* Deferred.await(removing);
          expect(yield* Effect.flip(service.download("supertonic-3"))).toMatchObject({
            _tag: "LocalSynthesisBusy",
          });
          expect(yield* Effect.flip(service.link("~/models"))).toMatchObject({
            _tag: "LocalSynthesisBusy",
          });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(removal);
        }),
    );
  }),
);

it.effect("keeps eSpeak data and voice clips while another installed model reads them", () =>
  Effect.gen(function* () {
    const removed: Array<string> = [];
    const installed = ["kokoro-82m", "Qwen3-TTS-12Hz-1.7B-Base", "CosyVoice3"];
    yield* withService(
      {
        isReady: (file) =>
          Effect.succeed(
            !file.filename.startsWith("Piper") &&
              !file.filename.startsWith("Qwen3-TTS-12Hz-0.6B") &&
              (installed.some((name) => file.filename.toLowerCase().includes(name.toLowerCase())) ||
                file.id === "pingdotgg/audio.cpp"),
          ),
        remove: (file) => Effect.sync(() => void removed.push(file.filename)),
      },
      (service) =>
        Effect.gen(function* () {
          yield* service.remove("piper-lessac");
          yield* service.remove("qwen3-tts-0.6b");
          expect(removed).toEqual([
            "Piper-TTS-GGUF/piper-en-us-lessac-medium-orig.gguf",
            "Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf",
          ]);
        }),
    );
  }),
);

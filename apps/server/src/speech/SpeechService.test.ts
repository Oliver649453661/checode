import { beforeEach, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@cheche/contracts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import { SILERO_VAD } from "./silero.ts";

import { DEFAULT_SPEECH_MODEL_ID as selectedId } from "./model.ts";
const fallbackId = "handy-computer/whisper-medium-gguf";
const native = vi.hoisted(() => ({
  backend: "Vulkan0",
  supportsStreaming: true,
  supportsLongForm: false,
  supportsTranslation: true,
  supportsVocabulary: false,
  languages: ["en", "fr"] as readonly string[],
  begin: vi.fn(async (_options?: unknown, _filterSilence?: boolean, _vadPath?: string) => {}),
  feed: vi.fn(async (_pcm: Float32Array) => ({
    revision: 1,
    text: { committed: "", tentative: "hello" },
  })),
  finish: vi.fn(async () => "hello"),
  reset: vi.fn(async () => {}),
  dispose: vi.fn(),
  transcribe: vi.fn(async (_pcm: Float32Array, _options?: unknown) => ({ text: "hello" })),
}));
const loadNative = vi.hoisted(() =>
  vi.fn(
    async (
      _path: string,
      _signal: AbortSignal,
      _moduleUrl?: string,
      backend: "auto" | "cpu" = "auto",
    ) => {
      native.backend = backend === "cpu" ? "CPU" : "Vulkan0";
      return native;
    },
  ),
);
const readyModels = new Set<string>();
vi.mock("./native.ts", () => ({
  loadNativeSpeechModel: loadNative,
  listNativeSpeechGpuDevices: vi.fn(async () => [{ id: '["vulkan","gpu-1"]', name: "Test GPU" }]),
}));
const download = vi.fn<SpeechModelStore.SpeechModelStore["Service"]["download"]>(() =>
  Effect.succeed("test.gguf"),
);
const store = Layer.succeed(
  SpeechModelStore.SpeechModelStore,
  SpeechModelStore.SpeechModelStore.of({
    isReady: (model) => Effect.sync(() => readyModels.has(model.id)),
    installedPath: (model) =>
      Effect.sync(() => (readyModels.has(model.id) ? "test.gguf" : undefined)),
    download,
    link: () => Effect.succeed([]),
    linkedFrom: () => Effect.undefined,
    remove: (model) =>
      Effect.sync(() => {
        readyModels.delete(model.id);
      }),
  }),
);
const layer = SpeechService.layer.pipe(
  Layer.provide(store),
  Layer.provideMerge(ServerSettings.layerTest({ speechModelId: selectedId })),
  Layer.provide(NodeServices.layer),
);
const pcm = () => new Uint8Array(new Float32Array([0.25]).buffer);

beforeEach(() => {
  vi.clearAllMocks();
  loadNative.mockReset();
  native.finish.mockReset();
  native.backend = "Vulkan0";
  native.supportsVocabulary = false;
  native.supportsStreaming = true;
  native.languages = ["en", "fr"];
  readyModels.clear();
  readyModels.add(selectedId);
  readyModels.add(fallbackId);
});

it("decodes a pooled Node Buffer without reading adjacent bytes", () => {
  const pool = Buffer.allocUnsafe(64);
  pool.fill(0xff);
  Buffer.from(new Float32Array([0.25]).buffer).copy(pool, 20);
  expect([...SpeechService.decodeSpeechPcm(pool.subarray(20, 24))]).toEqual([0.25]);
});

it.effect.each(["cancellation", "timeout"] as const)(
  "releases a stalled model preparation on %s",
  (reason) =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const started = Promise.withResolvers<AbortSignal>();
      const stalled = Promise.withResolvers<typeof native>();
      const disposed = Promise.withResolvers<void>();
      const abandoned = { ...native, dispose: vi.fn(() => disposed.resolve()) };
      loadNative.mockImplementationOnce((_path, signal) => {
        started.resolve(signal);
        return stalled.promise;
      });
      const request = yield* speech.prepareModel.pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      try {
        if (reason === "cancellation") {
          yield* Fiber.interrupt(request).pipe(Effect.forkChild({ startImmediately: true }));
        }
        yield* TestClock.adjust(reason === "timeout" ? "2 minutes" : 0);
        expect(signal.aborted).toBe(true);
        const exit = yield* Fiber.await(request);
        expect(Exit.isFailure(exit)).toBe(true);
        if (reason === "timeout") {
          expect(Exit.findErrorOption(exit)).toMatchObject({
            value: { _tag: "SpeechOperationError", operation: "model preparation" },
          });
        }
        yield* speech.selectModel(fallbackId);
        const transcribe = speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* transcribe).toBe("hello");
        stalled.resolve(abandoned);
        yield* Effect.promise(() => disposed.promise);
        expect(yield* transcribe).toBe("hello");
      } finally {
        stalled.resolve(abandoned);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a detached download exclusive until the transfer finishes", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    let helperInterrupted = false;
    download
      .mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("test.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.succeed(helperStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              helperInterrupted = true;
            }),
          ),
        ),
      );
    const request = yield* speech.downloadModel(selectedId).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Deferred.await(helperStarted);
    yield* Fiber.interrupt(request);
    yield* Deferred.succeed(finish, undefined);
    yield* TestClock.adjust("16 seconds");
    expect(helperInterrupted).toBe(false);
    expect(yield* Effect.flip(speech.removeModel(selectedId))).toMatchObject({
      _tag: "SpeechBusyError",
    });
    expect(
      yield* Effect.flip(Effect.scoped(speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS))),
    ).toMatchObject({ _tag: "SpeechBusyError" });
    const join = yield* speech
      .downloadModel(selectedId)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 minutes");
    expect(helperInterrupted).toBe(true);
    yield* Fiber.join(join);
    yield* speech.removeModel(selectedId);
    expect(readyModels.has(selectedId)).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("transcribes with an installed model while another model downloads", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    readyModels.delete(fallbackId);
    readyModels.add(SILERO_VAD.id);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    download
      .mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.tap(() => Effect.sync(() => readyModels.add(fallbackId))),
          Effect.as("fallback.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.succeed(helperStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("silero.gguf"),
        ),
      );

    const pendingDownload = yield* speech.downloadModel(fallbackId).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Deferred.await(helperStarted);

    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      yield* stream.feed(pcm());
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);

    expect(yield* Effect.flip(speech.selectModel(fallbackId))).toMatchObject({
      _tag: "SpeechBusyError",
    });
    yield* Deferred.succeed(finish, undefined);
    expect(yield* Fiber.join(pendingDownload)).toMatchObject({
      cancelled: false,
      models: expect.arrayContaining([
        expect.objectContaining({ id: fallbackId, state: "installed", active: false }),
        expect.objectContaining({ id: selectedId, state: "installed", active: true }),
      ]),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the installed speech model usable when optional Silero acquisition fails", () =>
  Effect.gen(function* () {
    download
      .mockImplementationOnce(() => Effect.succeed("test.gguf"))
      .mockImplementationOnce(() =>
        Effect.fail(
          new PlatformError.PlatformError(
            new PlatformError.SystemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "open",
            }),
          ),
        ),
      );
    const speech = yield* SpeechService.SpeechService;
    const installed = yield* speech.downloadModel(selectedId);
    expect(installed).toHaveProperty("cancelled", false);
    expect(installed.models.find((model) => model.id === selectedId)?.state).toBe("installed");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* stream.finish).toBe("hello");
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("honors exact aliases and phrase boundaries in batch and streamed text", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const options = {
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [
        { term: "AI", aliases: ["ay eye"] },
        { term: "Bob", aliases: ["Robert"] },
        { term: "Roberts", aliases: [] },
        { term: "GitHub", aliases: [] },
        { term: "React", aliases: ["瑞安特"] },
      ],
    };
    const spoken = "ay eye. Robert, Roberts. (git hub), git (hub). 我用github和瑞安特。";
    const expected = "AI. Bob, Roberts. (GitHub), git (hub). 我用GitHub和React。";
    native.transcribe.mockResolvedValueOnce({ text: spoken });
    native.finish.mockResolvedValueOnce(spoken);
    expect(yield* speech.transcribe(pcm(), options)).toBe(expected);
    const stream = yield* speech.startStream(options);
    expect(yield* stream.finish).toBe(expected);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("unloads after the chosen idle period and reloads on the next recording", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* speech.updateModelUnloadTimeout("min_2");
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    yield* TestClock.adjust(2 * 60_000 - 1);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* TestClock.adjust(1);
    expect(native.dispose).toHaveBeenCalledOnce();
    expect(yield* speech.status).toMatchObject({ modelLoadState: "unloaded" });
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    expect(yield* speech.status).toMatchObject({ modelLoadState: "loaded" });
  }).pipe(Effect.provide(layer)),
);

it.effect("holds model ownership until the stream scope closes and preserves silence", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      expect(yield* Effect.flip(speech.selectModel(fallbackId))).toMatchObject({
        _tag: "SpeechBusyError",
      });
      expect(yield* Effect.flip(speech.unloadModel())).toMatchObject({ _tag: "SpeechBusyError" });
      yield* stream.feed(new Uint8Array(new Float32Array(160).buffer));
      expect(native.feed.mock.calls[0]?.[0]).toHaveLength(160);
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* speech.selectModel(fallbackId);
    expect(native.dispose).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "corrects batch text after CPU fallback with vocabulary support: %s",
  (cpuSupportsVocabulary) =>
    Effect.gen(function* () {
      native.supportsVocabulary = true;
      loadNative.mockImplementationOnce(async () => native);
      loadNative.mockImplementationOnce(async () => ({
        ...native,
        backend: "CPU",
        supportsVocabulary: cpuSupportsVocabulary,
      }));
      native.transcribe
        .mockRejectedValueOnce(new Error("worker stopped"))
        .mockResolvedValueOnce({ text: "git hub Robert" });
      const options = {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechCustomWords: [
          { term: "GitHub", aliases: [] },
          { term: "Bob", aliases: ["Robert"] },
        ],
      };
      const speech = yield* SpeechService.SpeechService;
      expect(yield* speech.transcribe(pcm(), options)).toBe(
        cpuSupportsVocabulary ? "git hub Bob" : "GitHub Bob",
      );
      expect(yield* speech.status).toMatchObject({ benchmarkTier: "cpu" });
    }).pipe(Effect.provide(layer)),
);

it.effect("replays streamed audio on CPU after an Auto-placed feed crashes, once", () =>
  Effect.gen(function* () {
    native.supportsVocabulary = true;
    const text = { committed: "", tentative: "git hub Robert" };
    const corrected = { committed: "", tentative: "git hub Bob" };
    const options = {
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [
        { term: "GitHub", aliases: [] },
        { term: "Bob", aliases: ["Robert"] },
      ],
    };
    native.feed
      .mockResolvedValueOnce({ revision: 3, text })
      .mockRejectedValueOnce(new Error("worker stopped"))
      .mockResolvedValueOnce({ revision: 1, text })
      .mockResolvedValueOnce({ revision: 2, text })
      .mockResolvedValueOnce({ revision: 3, text });
    loadNative.mockImplementationOnce(async () => native);
    loadNative.mockImplementationOnce(async () => ({
      ...native,
      backend: "CPU",
      supportsVocabulary: false,
    }));
    const speech = yield* SpeechService.SpeechService;
    const stream = yield* speech.startStream(options);
    expect(yield* stream.feed(pcm())).toEqual({ revision: 3, text: corrected });
    const recovered = { committed: "", tentative: "GitHub Bob" };
    expect(yield* stream.feed(pcm())).toEqual({ revision: 5, text: recovered });
    expect(yield* stream.feed(pcm())).toEqual({ revision: 6, text: recovered });
    native.finish.mockRejectedValueOnce(new Error("CPU finish failed"));
    yield* Effect.flip(stream.finish);
    yield* Effect.flip(stream.feed(pcm()));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("recovers stream finalization on a fresh CPU worker with retained audio", () =>
  Effect.gen(function* () {
    const cpu = {
      ...native,
      backend: "CPU",
      feed: vi.fn(async (_pcm: Float32Array) => ({
        revision: 1,
        text: { committed: "", tentative: "" },
      })),
      finish: vi.fn(async () => "Robert"),
      dispose: vi.fn(),
    };
    const gpu = {
      ...native,
      finish: vi.fn(async () => {
        throw new Error("GPU finish failed");
      }),
    };
    loadNative.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu);
    const speech = yield* SpeechService.SpeechService;
    const chunks = [new Float32Array([0.25, 0]), new Float32Array([-0.5])];
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechCustomWords: [{ term: "Bob", aliases: ["Robert"] }],
      });
      for (const chunk of chunks) yield* stream.feed(new Uint8Array(chunk.buffer));
      expect(yield* stream.finish).toBe("Bob");
      expect(cpu.feed.mock.calls.map(([chunk]) => [...chunk])).toEqual(
        chunks.map((chunk) => [...chunk]),
      );
      expect(gpu.dispose).toHaveBeenCalledOnce();
      expect(cpu.dispose).not.toHaveBeenCalled();
    }).pipe(Effect.scoped);
    yield* speech.selectModel(fallbackId);
    expect(cpu.dispose).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { localSynthesisRuntime } from "./LocalSpeechSynthesis.ts";
import {
  encodeMp3,
  pcm16Mono,
  peakLimiter,
  speechSentenceSpans,
  splitAtPunctuation,
  wavAudio,
} from "./synthesisAudio.ts";

it("reads the samples of a 16-bit PCM WAV past any chunk before its data", () => {
  const samples = Int16Array.of(0, 16384, -32768, 32767);
  const bytes = new Uint8Array(44 + 10 + samples.byteLength);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, id: string) => bytes.set(new TextEncoder().encode(id), at);
  tag(0, "RIFF");
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint16(34, 16, true);
  tag(36, "LIST");
  view.setUint32(40, 2, true);
  tag(46, "data");
  view.setUint32(50, samples.byteLength, true);
  bytes.set(new Uint8Array(samples.buffer), 54);
  expect(wavAudio(bytes)).toEqual({
    samples: Float32Array.of(0, 0.5, -1, 32767 / 32768),
    sampleRate: 24_000,
    channels: 1,
  });
});

it("turns down peaks a model overshoots without touching quieter speech", () => {
  const rate = 24_000;
  const tone = (amplitude: number, seconds: number) =>
    Float32Array.from(
      { length: rate * seconds },
      (_, index) => amplitude * Math.sin((2 * Math.PI * 220 * index) / rate),
    );
  const { limit, flush } = peakLimiter(rate, 1);
  // A streaming model's parts can split a word; a peak right after a split is still caught.
  const loud = tone(1.2, 0.5);
  const quiet = tone(0.5, 0.1);
  const out = [
    ...limit(loud.subarray(0, 4_000)),
    ...limit(loud.subarray(4_000)),
    ...limit(new Float32Array(rate)),
    ...limit(quiet),
    ...flush(),
  ];
  expect(out).toHaveLength(rate / 200 + loud.length + rate + quiet.length);
  expect(Math.max(...out.slice(0, rate / 200 + loud.length).map(Math.abs))).toBeLessThanOrEqual(
    0.89,
  );
  // Once the release recovers, quiet speech passes through at its own level.
  const drift = out.slice(-quiet.length).map((sample, index) => Math.abs(sample - quiet[index]!));
  expect(Math.max(...drift)).toBeLessThan(0.001);
});

it("encodes model samples as clipped mono 16-bit PCM", () => {
  const pcm = pcm16Mono(Float32Array.of(0, 1, -1, 2, -2, Number.NaN, 0.5), 1);
  expect([...pcm]).toEqual([0, 32767, -32768, 32767, -32768, 0, 16383]);
  expect([...pcm16Mono(Float32Array.of(1, -1, 0.5, 0.5), 2)]).toEqual([0, 16383]);
});

it("speaks one sentence at a time and halves a refused one at its latest break before the middle", () => {
  const text = "Fixed it.\n\nIt took 2.06 min. Version v1.2.3 ships.\n设定已确认。好的";
  expect(
    speechSentenceSpans(text).map((span) => [span.text, text.slice(span.start, span.end)]),
  ).toEqual(
    ["Fixed it.", "It took 2.06 min.", "Version v1.2.3 ships.", "设定已确认。", "好的"].map(
      (sentence) => [sentence, sentence],
    ),
  );
  // Kokoro's reference waterfall: sentence ends, then clauses, then commas, then any space.
  expect(splitAtPunctuation("It took 2 min. Memory fell 66%. Version 1.2.3 ships today.")).toEqual([
    "It took 2 min. ",
    "Memory fell 66%. Version 1.2.3 ships today.",
  ]);
  expect(splitAtPunctuation("First, second, third, fourth and fifth")).toEqual([
    "First, second, ",
    "third, fourth and fifth",
  ]);
  expect(splitAtPunctuation("由于客户端只知道长度，高亮会偏移。现在服务器会报告时间。")).toEqual([
    "由于客户端只知道长度，高亮会偏移。",
    "现在服务器会报告时间。",
  ]);
  expect(splitAtPunctuation("クライアントは長さしか知らなかった")).toEqual([
    "クライアントは長",
    "さしか知らなかった",
  ]);
});

// An MPEG audio frame header's version bits and sample-rate index give the encoded rate.
function mp3SampleRate(bytes: Uint8Array) {
  expect(bytes[0]).toBe(0xff);
  const rates = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] };
  return rates[((bytes[1]! >> 3) & 3) as 0 | 2 | 3][(bytes[2]! >> 2) & 3];
}

// lamejs's resampler turns speech into near-silence, so the encoded rate must match the input.
it.effect.each([8000, 24000, 44100])("encodes %i Hz speech without resampling it", (rate) =>
  Effect.gen(function* () {
    const pcm = new Uint8Array(rate * 2);
    const [first] = yield* Stream.runCollect(Stream.take(encodeMp3(pcm, rate), 1));
    expect(mp3SampleRate(first!)).toBe(rate);
  }),
);

it("rejects incompatible Linux speech binaries", () => {
  const host = { platform: "linux", architecture: "x64", libc: "gnu" } as const;
  expect(localSynthesisRuntime({ ...host, glibc: "2.28" }).runtime).toBeDefined();
  expect(localSynthesisRuntime({ ...host, glibc: "2.17" }).runtime).toBeUndefined();
  expect(
    localSynthesisRuntime({ ...host, libc: "musl", glibc: undefined }).runtime,
  ).toBeUndefined();
});
const cloudLayer = CloudSpeech.layer.pipe(
  Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
  Layer.provide(NodeServices.layer),
  Layer.provide(NodeCrypto.layer),
);

it.effect("places ElevenLabs word timings of later pieces after the earlier pieces' audio", () =>
  Effect.gen(function* () {
    // Two MPEG-1 Layer III frames at 64 kbps and 44.1 kHz.
    const frame = Uint8Array.from({ length: 208 }, (_, index) =>
      index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
    );
    const pieceSeconds = (2 * 1152) / 44100;
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const { text } = JSON.parse(String(init?.body)) as { text: string };
      const characters = Array.from(text);
      return new Response(
        [
          {
            audio_base64: null,
            alignment: {
              characters,
              character_start_times_seconds: characters.map((_, index) => index / 100),
              character_end_times_seconds: characters.map((_, index) => (index + 1) / 100),
            },
          },
          { audio_base64: Buffer.from([...frame, ...frame]).toString("base64"), alignment: null },
        ]
          .map((chunk) => JSON.stringify(chunk))
          .join("\n"),
      );
    });
    const text = Array.from({ length: 250 }, (_, index) => `w${index}.`).join(" ");
    const words = yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      yield* service.setKey("elevenlabs", Redacted.make("speech-key"));
      return yield* service
        .stream("elevenlabs", { text, model: "", voice: "", speed: 1, language: "en" })
        .pipe(
          Stream.runCollect,
          Effect.map((parts) => parts.flatMap((part) => ("words" in part ? part.words : []))),
        );
    }).pipe(Effect.provide(cloudLayer), Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(words.map((word) => text.slice(word.start, word.end))).toEqual(text.split(" "));
    const second = (JSON.parse(String(upstream.mock.calls[1]?.[1]?.body)) as { text: string }).text;
    const first = words.find((word) => word.start === text.indexOf(second));
    expect(first?.startSeconds).toBeCloseTo(pieceSeconds, 6);
    expect(words.at(-1)?.startSeconds).toBeCloseTo(
      pieceSeconds + (second.length - second.split(" ").at(-1)!.length) / 100,
      6,
    );
  }),
);

it.effect.each(["xai", "openrouter"] as const)(
  "synthesizes with %s without leaking keys to another destination",
  (provider) =>
    Effect.gen(function* () {
      const openRouterModels = [
        { id: "google/gemini-test-tts", name: "Speech", supported_voices: ["reader"] },
      ];
      const upstream = vi.fn<typeof fetch>(
        async () =>
          new Response(new Uint8Array([73, 68, 51, 1]), {
            headers: {
              "content-type":
                provider === "openrouter" ? "audio/pcm;rate=44100;channels=1" : "audio/pcm",
            },
          }),
      );
      const program = Effect.gen(function* () {
        const service = yield* CloudSpeech.CloudSpeech;
        const synthesize = (...args: Parameters<typeof service.stream>) =>
          service.stream(...args).pipe(
            Stream.runCollect,
            Effect.map((parts) =>
              Uint8Array.from(
                parts.flatMap((part) => (part instanceof Uint8Array ? [...part] : [])),
              ),
            ),
          );
        yield* service.setKey("openai", Redacted.make("must-not-be-forwarded"));
        const request = {
          text: "Read this reply.",
          model: "google/gemini-test-tts",
          voice: "reader",
          speed: 1.25,
          language: "en",
        };
        expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
          reason: "missing-key",
        });
        expect(upstream).not.toHaveBeenCalled();
        yield* service.setKey(provider, Redacted.make("speech-key"));
        if (provider === "openrouter") {
          const requested = Promise.withResolvers<void>();
          const catalog = Promise.withResolvers<Response>();
          upstream.mockImplementationOnce(async () => {
            requested.resolve();
            return catalog.promise;
          });
          const pending = yield* Effect.forkChild(
            Effect.flip(synthesize(provider, { ...request, voice: "" })),
          );
          yield* Effect.promise(() => requested.promise);
          yield* service.setKey(provider, null);
          catalog.resolve(Response.json({ data: openRouterModels }));
          expect(yield* Fiber.join(pending)).toMatchObject({ reason: "key-changed" });
          expect(upstream).toHaveBeenCalledTimes(1);
          yield* service.setKey(provider, Redacted.make("speech-key"));
          upstream.mockClear();
        }
        const result = yield* synthesize(provider, request);
        expect(mp3SampleRate(result)).toBe(provider === "openrouter" ? 44100 : 24000);
        const [url, init] = upstream.mock.calls[0]!;
        expect(String(url)).toBe(
          {
            xai: "https://api.x.ai/v1/tts",
            openrouter: "https://openrouter.ai/api/v1/audio/speech",
          }[provider],
        );
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer speech-key");
        expect(init?.redirect).toBe("error");
        if (provider === "openrouter") {
          // A model that sends MP3 anyway plays it unchanged.
          upstream.mockResolvedValueOnce(
            new Response(new Uint8Array([73, 68, 51, 1]), {
              headers: { "content-type": "audio/mpeg" },
            }),
          );
          expect([
            ...(yield* synthesize(provider, { ...request, model: "minimax/speech-test:free" })),
          ]).toEqual([73, 68, 51, 1]);
          for (const contentType of ["audio/pcm;rate=garbage", "audio/pcm;channels="]) {
            upstream.mockResolvedValueOnce(
              new Response(new Uint8Array([0, 1]), { headers: { "content-type": contentType } }),
            );
            expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
              reason: "unavailable",
            });
          }
        }
        if (provider !== "openrouter") return;
        upstream.mockResolvedValueOnce(
          new Response("private upstream diagnostic", { status: 429 }),
        );
        const rejected = yield* Effect.flip(synthesize(provider, request));
        expect(rejected).toMatchObject({ reason: "rate-limit" });
        expect(rejected.message).not.toContain("private upstream diagnostic");
        upstream.mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(new Error("private stream diagnostic"));
              },
            }),
          ),
        );
        const streamFailure = yield* Effect.flip(synthesize(provider, request));
        expect(streamFailure.message).not.toContain("private stream diagnostic");
        const reading = Promise.withResolvers<void>();
        upstream.mockResolvedValueOnce(
          new Response(
            // No buffer, so pull runs only once synthesis reads the body.
            new ReadableStream<Uint8Array>(
              {
                pull: () => {
                  reading.resolve();
                  return new Promise(() => {});
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        );
        const stalled = yield* Effect.forkChild(Effect.flip(synthesize(provider, request)));
        yield* Effect.promise(() => reading.promise);
        yield* TestClock.adjust("2 minutes");
        expect(yield* Fiber.join(stalled)).toMatchObject({ reason: "unavailable" });
        for (const operation of ["catalog", "synthesis"] as const) {
          let pulls = 0;
          const cancel = vi.fn();
          upstream.mockResolvedValueOnce(
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (++pulls <= 40) controller.enqueue(new Uint8Array(1024 * 1024));
                  else controller.close();
                },
                cancel,
              }),
            ),
          );
          if (operation === "catalog") {
            yield* TestClock.adjust("10 minutes");
            const failedCatalog = yield* service.synthesisModels(provider);
            expect(failedCatalog.error).toBeDefined();
          } else
            expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
              reason: "unavailable",
            });
          expect(pulls).toBeLessThan(40);
          expect(cancel).toHaveBeenCalledOnce();
        }
      });
      yield* program.pipe(
        Effect.provide(cloudLayer),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
    }),
);

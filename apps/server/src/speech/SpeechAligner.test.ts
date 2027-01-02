import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const RATE = 24_000;
const ENCODER_DELAY = 1105 / RATE;
const silence = (seconds: number) => new Int16Array(Math.round(seconds * RATE));

const setup = (
  aligned: ReadonlyArray<ReadonlyArray<readonly [string, number, number]> | Error>,
) => {
  const responses = [...aligned];
  const localBase = LocalSpeechSynthesis.layer.pipe(
    Layer.provide(SpeechModelStore.layer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
        ),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-speech-aligner-" })),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(NodeServices.layer),
  );
  return SpeechAligner.layer.pipe(
    Layer.provide(
      Layer.effect(
        LocalSpeechSynthesis.LocalSpeechSynthesis,
        Effect.map(LocalSpeechSynthesis.LocalSpeechSynthesis, (local) =>
          LocalSpeechSynthesis.LocalSpeechSynthesis.of({
            ...local,
            wordTiming: Effect.succeed({ state: "installed", size: 1 }),
            align: () =>
              Effect.suspend(() => {
                const response = responses.shift() ?? [];
                if (response instanceof Error) return Effect.die(response);
                return Effect.succeed(
                  response.map(([word, startSeconds, endSeconds]) => ({
                    word,
                    startSeconds,
                    endSeconds,
                  })),
                );
              }),
          }),
        ),
      ).pipe(Layer.provide(localBase)),
    ),
  );
};

const spoken = (text: string, words: ReadonlyArray<{ start: number; end: number }>) =>
  words.map((word) => text.slice(word.start, word.end));

it("spells words in the aligner's ASCII alphabet", () => {
  expect(SpeechAligner.alignerSpelling("Café,")).toBe("cafe");
  expect(SpeechAligner.alignerSpelling("Straße")).toBe("strasse");
  expect(SpeechAligner.alignerSpelling("25")).toBe("");
  expect(SpeechAligner.alignerSpelling("設定")).toBeUndefined();
});

it.effect("aligns each stretch once its audio is complete and spreads what it cannot spell", () => {
  const layer = setup([
    [
      ["alpha", 0.3, 0.6],
      ["beta", 0.7, 1],
      ["gamma", 1.6, 2],
    ],
    [["delta", 0.9, 1.3]],
  ]);
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha beta 25 gamma.\n設定 delta.";
    const session = (yield* aligner.session(text, "en-US"))!;
    const first = { start: 0, end: 20 };
    const second = { start: 21, end: 30 };
    expect(
      yield* session.push({ pcm: silence(1), rate: RATE, startSeconds: 0, span: first }),
    ).toEqual([]);
    expect(
      yield* session.push({ pcm: silence(1.5), rate: RATE, startSeconds: 1, span: first }),
    ).toEqual([]);
    // The second stretch's audio arriving completes the first.
    const words = yield* session.push({
      pcm: silence(2),
      rate: RATE,
      startSeconds: 3,
      span: second,
    });
    expect(spoken(text, words)).toEqual(["Alpha", "beta", "25", "gamma."]);
    expect(words[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.3, 6);
    expect(words[3]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1.6, 6);
    // "25" carries no letters to align, so it fills the gap between its neighbors.
    expect(words[2]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1, 6);
    expect(words[2]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 1.6, 6);

    const rest = yield* session.finish;
    expect(spoken(text, rest)).toEqual(["設定", "delta."]);
    expect(rest[0]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY, 6);
    expect(rest[1]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY + 0.9, 6);
  }).pipe(Effect.provide(layer));
});

it.effect("estimates a stretch's words when alignment fails", () => {
  const layer = setup([new Error("worker exited"), [["beta", 0.2, 0.5]]]);
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha.\nBeta.";
    const session = (yield* aligner.session(text, "auto"))!;
    yield* session.push({
      pcm: silence(2),
      rate: RATE,
      startSeconds: 0,
      span: { start: 0, end: 6 },
    });
    const estimated = yield* session.push({
      pcm: silence(1),
      rate: RATE,
      startSeconds: 2,
      span: { start: 7, end: 12 },
    });
    expect(spoken(text, estimated)).toEqual(["Alpha."]);
    expect(estimated[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY, 6);
    expect(estimated[0]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 2, 6);
    const timed = yield* session.finish;
    expect(timed[0]!.startSeconds).toBeCloseTo(2 + ENCODER_DELAY + 0.2, 6);
  }).pipe(Effect.provide(layer));
});

import type * as Koffi from "koffi";
import { describe, expect, it } from "vite-plus/test";

import { bindAudioCpp } from "./bindings.ts";

interface FakeNativeState {
  readonly streaming: boolean;
  readonly languages: ReadonlyArray<string>;
  readonly languageCountAsBigInt?: boolean;
  readonly liveHandles: Set<number>;
  readonly doubleFrees: Array<{ readonly kind: string; readonly handle: number }>;
  readonly useAfterFrees: Array<{ readonly op: string; readonly handle: number }>;
  readonly streamResetCalls: number[];
  readonly requestCreateCount: number;
  readonly requestFreeCount: number;
  readonly registryFreeCount: number;
  readonly pendingEvents: Array<Float32Array>;
}

function createFakeKoffi(options?: {
  readonly streaming?: boolean;
  readonly languages?: ReadonlyArray<string>;
  readonly languageCountAsBigInt?: boolean;
}) {
  let nextHandle = 1;
  const allocated = new Map<number, string>();
  const freed = new Set<number>();
  const liveHandles = new Set<number>();
  const doubleFrees: Array<{ readonly kind: string; readonly handle: number }> = [];
  const useAfterFrees: Array<{ readonly op: string; readonly handle: number }> = [];
  const streamResetCalls: number[] = [];
  const pendingEvents: Array<Float32Array> = [];
  const resultBuffers = new Map<number, Float32Array>();
  let activeStreamEvents: Array<Float32Array> = [];
  let requestCreateCount = 0;
  let requestFreeCount = 0;
  let registryFreeCount = 0;

  const alloc = (kind: string) => {
    const handle = nextHandle++;
    allocated.set(handle, kind);
    liveHandles.add(handle);
    return handle;
  };
  const free = (kind: string, handle: unknown) => {
    const id = Number(handle);
    if (freed.has(id) || !liveHandles.has(id)) {
      doubleFrees.push({ kind, handle: id });
      return;
    }
    liveHandles.delete(id);
    freed.add(id);
  };
  const touch = (op: string, handle: unknown) => {
    const id = Number(handle);
    if (!liveHandles.has(id)) {
      useAfterFrees.push({ op, handle: id });
    }
  };

  const streaming = options?.streaming ?? true;
  const languages = options?.languages ?? ["en", "zh"];

  const functions: Record<string, (...args: Array<any>) => any> = {
    audiocpp_abi_version: () => 0,
    audiocpp_build_version: () => "0.1.0-test",
    audiocpp_last_error: () => "",
    audiocpp_status_string: (status: number) => `status(${status})`,
    audiocpp_registry_create: (_dir: unknown, out: [unknown]) => {
      out[0] = alloc("registry");
      return 0;
    },
    audiocpp_registry_free: (registry: unknown) => {
      registryFreeCount += 1;
      free("registry", registry);
    },
    audiocpp_model_load: (
      registry: unknown,
      _path: string,
      _a: unknown,
      _b: unknown,
      out: [unknown],
    ) => {
      touch("model_load", registry);
      out[0] = alloc("model");
      return 0;
    },
    audiocpp_model_free: (model: unknown) => {
      free("model", model);
    },
    audiocpp_model_family: (model: unknown) => {
      touch("model_family", model);
      return "test-tts";
    },
    audiocpp_model_supports: (model: unknown, task: string, mode: string) => {
      touch("model_supports", model);
      if (task === "align") return mode === "offline" ? 1 : 0;
      if (task === "tts") {
        if (streaming) return mode === "streaming" ? 1 : 0;
        return mode === "offline" ? 1 : 0;
      }
      return 0;
    },
    audiocpp_model_language_count: (model: unknown) => {
      touch("language_count", model);
      return options?.languageCountAsBigInt ? BigInt(languages.length) : languages.length;
    },
    audiocpp_model_language: (model: unknown, index: number, out: [string]) => {
      touch("language", model);
      const lang = languages[index];
      if (!lang) return 1;
      out[0] = lang;
      return 0;
    },
    audiocpp_session_create: (
      model: unknown,
      _task: string,
      _mode: string,
      _cfg: unknown,
      _opts: unknown,
      out: [unknown],
    ) => {
      touch("session_create", model);
      out[0] = alloc("session");
      return 0;
    },
    audiocpp_session_free: (session: unknown) => {
      free("session", session);
    },
    audiocpp_session_run: (session: unknown, request: unknown, out: [unknown]) => {
      touch("session_run:session", session);
      touch("session_run:request", request);
      const result = alloc("result");
      resultBuffers.set(result, new Float32Array([0.25, -0.25]));
      out[0] = result;
      return 0;
    },
    audiocpp_result_free: (result: unknown) => {
      resultBuffers.delete(Number(result));
      free("result", result);
    },
    audiocpp_stream_start: (session: unknown, request: unknown) => {
      touch("stream_start:session", session);
      touch("stream_start:request", request);
      activeStreamEvents = pendingEvents.splice(0);
      return 0;
    },
    audiocpp_stream_next_event: (session: unknown, out: [unknown]) => {
      touch("stream_next_event", session);
      const next = activeStreamEvents.shift();
      if (!next) {
        out[0] = null;
        return 0;
      }
      const event = alloc("event");
      resultBuffers.set(event, next);
      out[0] = event;
      return 0;
    },
    audiocpp_stream_reset: (session: unknown) => {
      touch("stream_reset", session);
      streamResetCalls.push(Number(session));
      activeStreamEvents = [];
      return 0;
    },
    audiocpp_event_free: (event: unknown) => {
      resultBuffers.delete(Number(event));
      free("event", event);
    },
    audiocpp_event_as_result: (event: unknown) => {
      touch("event_as_result", event);
      return event;
    },
    audiocpp_result_named_audio_count: (result: unknown) => {
      touch("named_audio_count", result);
      return 0n;
    },
    audiocpp_result_audio: (
      result: unknown,
      samplesOut: [unknown],
      framesOut: [number | bigint],
      sampleRateOut: [number],
      channelsOut: [number],
    ) => {
      touch("result_audio", result);
      const buf = resultBuffers.get(Number(result)) ?? new Float32Array(0);
      samplesOut[0] = buf;
      framesOut[0] = BigInt(buf.length);
      sampleRateOut[0] = 24_000;
      channelsOut[0] = 1;
      return 0;
    },
    audiocpp_result_named_audio: () => 1,
    audiocpp_request_create: () => {
      requestCreateCount += 1;
      return alloc("request");
    },
    audiocpp_request_free: (request: unknown) => {
      requestFreeCount += 1;
      free("request", request);
    },
    audiocpp_request_set_text: (request: unknown) => {
      touch("request_set_text", request);
      return 0;
    },
    audiocpp_request_set_option: (request: unknown) => {
      touch("request_set_option", request);
      return 0;
    },
    audiocpp_request_set_audio: (request: unknown) => {
      touch("request_set_audio", request);
      return 0;
    },
    audiocpp_request_set_voice_audio: (request: unknown) => {
      touch("request_set_voice_audio", request);
      return 0;
    },
    audiocpp_result_word_count: (result: unknown) => {
      touch("word_count", result);
      return 1n;
    },
    audiocpp_result_word: (
      result: unknown,
      _index: number,
      wordOut: [string],
      startOut: [number | bigint],
      endOut: [number | bigint],
    ) => {
      touch("word", result);
      wordOut[0] = "hello";
      startOut[0] = 0n;
      endOut[0] = 16_000n;
      return 0;
    },
  };

  const fakeKoffi = {
    load: () => ({
      func: (name: string) => {
        const fn = functions[name];
        if (!fn) throw new Error(`Missing fake function ${name}`);
        return fn;
      },
    }),
    opaque: () => ({}),
    pointer: (inner: unknown) => ({ pointer: inner }),
    struct: (fields: unknown) => ({ struct: fields }),
    out: (inner: unknown) => ({ out: inner }),
    array: (_type: string, length: number) => ({ length }),
    decode: (ptr: Float32Array, type: { readonly length: number }) =>
      new Float32Array(ptr.subarray(0, type.length)),
  } as unknown as typeof Koffi;

  const state: FakeNativeState = {
    streaming,
    languages,
    liveHandles,
    doubleFrees,
    useAfterFrees,
    streamResetCalls,
    get requestCreateCount() {
      return requestCreateCount;
    },
    get requestFreeCount() {
      return requestFreeCount;
    },
    get registryFreeCount() {
      return registryFreeCount;
    },
    pendingEvents,
  };

  return { fakeKoffi, state };
}

describe("bindAudioCpp", () => {
  it("guards aligner and speech model against double-free and use-after-free", () => {
    const { fakeKoffi, state } = createFakeKoffi({ streaming: true, languageCountAsBigInt: true });
    const library = bindAudioCpp(fakeKoffi, "/fake/libaudiocpp.so");

    const aligner = library.loadAligner("/fake/align.gguf", { backend: "cpu", threads: 2 });
    const words = aligner.align({
      audio: { samples: new Float32Array([0, 0, 0, 0]), sampleRate: 16_000, channels: 2 },
      text: "hello",
      language: "en",
    });
    expect(words).toEqual([{ word: "hello", startSeconds: 0, endSeconds: 1 }]);
    aligner.dispose();
    aligner.dispose();
    expect(() =>
      aligner.align({
        audio: { samples: new Float32Array([0, 0]), sampleRate: 16_000, channels: 1 },
        text: "hello",
        language: "en",
      }),
    ).toThrow(/disposed/);

    state.pendingEvents.push(new Float32Array([0.5]));
    const model = library.loadSpeechModel("/fake/tts.gguf", { backend: "cpu", threads: 2 });
    expect(model.languages).toEqual(["en", "zh"]);
    const activeStream = model.stream({ text: "hi" });
    model.dispose();
    model.dispose();
    expect(state.streamResetCalls).toHaveLength(1);
    expect(activeStream.next()).toBeUndefined();
    expect(() => activeStream.close()).not.toThrow();
    expect(() => model.stream({ text: "after dispose" })).toThrow(/disposed/);

    library.dispose();
    library.dispose();
    expect(state.registryFreeCount).toBe(1);
    expect(() => library.loadAligner("/fake/align.gguf", { backend: "cpu", threads: 1 })).toThrow(
      /disposed/,
    );
    expect(() => library.loadSpeechModel("/fake/tts.gguf", { backend: "cpu", threads: 1 })).toThrow(
      /disposed/,
    );

    expect(state.doubleFrees).toEqual([]);
    expect(state.useAfterFrees).toEqual([]);
    expect(state.liveHandles.size).toBe(0);
  });

  it("isolates stream generations so closing an older stream never resets a newer stream", () => {
    const { fakeKoffi, state } = createFakeKoffi({ streaming: true });
    const library = bindAudioCpp(fakeKoffi, "/fake/libaudiocpp.so");
    const model = library.loadSpeechModel("/fake/tts.gguf", { backend: "cpu", threads: 2 });

    state.pendingEvents.push(new Float32Array([0.1]), new Float32Array([0.2]));
    const stream1 = model.stream({ text: "first" });
    expect(stream1.next()?.samples[0]).toBeCloseTo(0.1);

    state.pendingEvents.push(new Float32Array([0.9]));
    const stream2 = model.stream({ text: "second" });
    const resetsAfterStart2 = state.streamResetCalls.length;
    expect(resetsAfterStart2).toBe(1);

    // Calling close/next on the superseded stream1 must not disturb stream2.
    stream1.close();
    expect(stream1.next()).toBeUndefined();
    expect(state.streamResetCalls.length).toBe(resetsAfterStart2);

    expect(stream2.next()?.samples[0]).toBeCloseTo(0.9);
    expect(stream2.next()).toBeUndefined();

    model.dispose();
    library.dispose();
    expect(state.doubleFrees).toEqual([]);
    expect(state.useAfterFrees).toEqual([]);
    expect(state.liveHandles.size).toBe(0);
  });

  it("defers native request allocation on offline streams so abandoned streams do not leak", () => {
    const { fakeKoffi, state } = createFakeKoffi({ streaming: false });
    const library = bindAudioCpp(fakeKoffi, "/fake/libaudiocpp.so");
    const model = library.loadSpeechModel("/fake/offline.gguf", { backend: "cpu", threads: 2 });

    const abandoned = model.stream({ text: "never consumed" });
    expect(state.requestCreateCount).toBe(0);
    abandoned.close();
    expect(abandoned.next()).toBeUndefined();
    expect(state.requestCreateCount).toBe(0);

    const consumed = model.stream({ text: "spoken once" });
    expect(state.requestCreateCount).toBe(0);
    const audio = consumed.next();
    expect(audio?.samples).toEqual(new Float32Array([0.25, -0.25]));
    expect(consumed.next()).toBeUndefined();
    expect(state.requestCreateCount).toBe(1);
    expect(state.requestFreeCount).toBe(1);

    model.dispose();
    library.dispose();
    expect(state.doubleFrees).toEqual([]);
    expect(state.useAfterFrees).toEqual([]);
    expect(state.liveHandles.size).toBe(0);
  });

  it("rejects invalid channel counts and sample lengths before invoking native ABI", () => {
    const { fakeKoffi, state } = createFakeKoffi({ streaming: false });
    const library = bindAudioCpp(fakeKoffi, "/fake/libaudiocpp.so");
    const aligner = library.loadAligner("/fake/align.gguf", { backend: "cpu", threads: 2 });
    const model = library.loadSpeechModel("/fake/offline.gguf", { backend: "cpu", threads: 2 });

    const invalidAudios = [
      { samples: new Float32Array([0, 0]), sampleRate: 16_000, channels: 0 },
      { samples: new Float32Array([0, 0]), sampleRate: 16_000, channels: -1 },
      { samples: new Float32Array([0, 0]), sampleRate: 16_000, channels: 1.5 },
      { samples: new Float32Array([0, 0, 0]), sampleRate: 16_000, channels: 2 },
      { samples: new Float32Array([0, 0]), sampleRate: 0, channels: 1 },
    ];

    for (const audio of invalidAudios) {
      expect(() => aligner.align({ audio, text: "hi", language: "en" })).toThrow();
      expect(() => model.stream({ text: "hi", voiceAudio: audio })).toThrow();
    }
    expect(state.requestCreateCount).toBe(0);

    aligner.dispose();
    model.dispose();
    library.dispose();
    expect(state.liveHandles.size).toBe(0);
  });

  it("remains self-contained when inlined into a worker via Function.prototype.toString()", () => {
    const { fakeKoffi, state } = createFakeKoffi({ streaming: true, languageCountAsBigInt: true });
    // Evaluates `bindAudioCpp` in an isolated scope with zero module imports.
    const inlined = new Function(`return (${bindAudioCpp.toString()});`)() as typeof bindAudioCpp;
    const library = inlined(fakeKoffi, "/fake/libaudiocpp.so");
    const model = library.loadSpeechModel("/fake/tts.gguf", { backend: "cpu", threads: 1 });
    expect(model.languages).toEqual(["en", "zh"]);
    model.dispose();
    library.dispose();
    expect(state.liveHandles.size).toBe(0);
  });
});

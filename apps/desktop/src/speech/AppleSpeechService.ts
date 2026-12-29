import type { DesktopAppleSpeechResult } from "@cheche/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class AppleSpeech extends Context.Service<
  AppleSpeech,
  {
    readonly supportedLocales: Effect.Effect<readonly string[]>;
    readonly prepare: (locale: string) => Effect.Effect<DesktopAppleSpeechResult>;
    readonly transcribe: (
      locale: string,
      pcm: Uint8Array,
    ) => Effect.Effect<DesktopAppleSpeechResult>;
  }
>()("@cheche/desktop/speech/AppleSpeechService/AppleSpeech") {}

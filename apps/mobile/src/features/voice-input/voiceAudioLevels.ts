import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";

export type VoiceAudioLevelsListener = (levels: ReadonlyArray<number>) => void;

/**
 * Publishes voice metering samples directly to mounted waveform views without React state
 * or Reanimated worklet commits.
 */
export interface VoiceAudioLevels {
  readonly getLevels: () => ReadonlyArray<number>;
  readonly setLevels: (levels: ReadonlyArray<number>) => void;
  readonly subscribe: (listener: VoiceAudioLevelsListener) => () => void;
}

export function createVoiceAudioLevels(): VoiceAudioLevels {
  let current: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);
  const listeners = new Set<VoiceAudioLevelsListener>();
  return {
    getLevels: () => current,
    setLevels: (levels) => {
      current = levels;
      for (const listener of listeners) listener(levels);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

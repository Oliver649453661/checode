const TARGET_RATE = 16_000;
const FIR_TAPS = 63;
// Power-of-2 ring buffer lets the FIR inner loop mask with `& 63` instead of integer `%`.
const HISTORY_SIZE = 64;
const HISTORY_MASK = HISTORY_SIZE - 1;
const PHASES = 64;

// Browsers can deliver microphone samples slightly past ±1; the server rejects those.
const clamp = (sample: number) => (sample < -1 ? -1 : sample > 1 ? 1 : sample);

/**
 * Low-pass before downsampling, preserving filter and sample phase across capture blocks. Slower
 * rates, such as a Bluetooth headset on its 8 kHz call profile, are interpolated up instead.
 */
export class PcmResampler {
  private readonly phases: Float32Array;
  private readonly history: Float32Array;
  private scratch = new Float32Array(256);
  private position = 0;
  // Advance by whole rate units so fractional ratios such as 44.1/16 cannot lose a sample.
  private phase = 0;
  private previous = 0;
  private readonly inputRate: number;

  constructor(sampleRate: number) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0)
      throw new Error("Invalid microphone sample rate.");
    this.inputRate = sampleRate;
    // The first interpolated sample lands on the first input sample.
    if (sampleRate < TARGET_RATE) this.phase = TARGET_RATE;
    const downsampling = sampleRate > TARGET_RATE;
    this.history = new Float32Array(downsampling ? HISTORY_SIZE : 1);
    // Windowed-sinc low-pass sampled at PHASES fractional delays, so each output is filtered at
    // its exact position between input samples. Every row spans all 64 history slots: shifting
    // the 63-tap kernel by a fraction of a sample moves its support one slot later.
    this.phases = new Float32Array(downsampling ? (PHASES + 1) * HISTORY_SIZE : 0);
    if (!downsampling) return;
    const middle = (FIR_TAPS - 1) / 2;
    const cutoff = 7_200 / sampleRate;
    for (let phase = 0; phase <= PHASES; phase++) {
      const row = phase * HISTORY_SIZE;
      let sum = 0;
      for (let tap = 0; tap < HISTORY_SIZE; tap++) {
        const x = tap - middle - phase / PHASES;
        if (Math.abs(x) > middle) continue;
        const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        const window = 0.54 + 0.46 * Math.cos((Math.PI * x) / middle);
        this.phases[row + tap] = sinc * window;
        sum += sinc * window;
      }
      for (let tap = 0; tap < HISTORY_SIZE; tap++) this.phases[row + tap]! /= sum;
    }
  }

  /**
   * Resamples `samples` into an internal reusable scratch buffer and invokes `emit` with the
   * filled view, avoiding per-quantum heap allocations on the real-time AudioWorklet thread.
   */
  pushInto(samples: Float32Array, emit: (output: Float32Array, count: number) => void): void {
    const sampleCount = samples.length;
    if (sampleCount === 0) return;
    const maxOutput = Math.ceil((sampleCount * TARGET_RATE) / this.inputRate);
    if (this.scratch.length < maxOutput) this.scratch = new Float32Array(maxOutput);
    const out = this.scratch;
    let written = 0;

    if (this.inputRate === TARGET_RATE) {
      for (let i = 0; i < sampleCount; i++) out[written++] = clamp(samples[i]!);
      emit(out, written);
      return;
    }

    if (this.inputRate < TARGET_RATE) {
      for (let i = 0; i < sampleCount; i++) {
        const sample = samples[i]!;
        const delta = sample - this.previous;
        for (; this.phase <= TARGET_RATE; this.phase += this.inputRate)
          out[written++] = clamp(this.previous + delta * (this.phase / TARGET_RATE));
        this.phase -= TARGET_RATE;
        this.previous = sample;
      }
      if (written > 0) emit(out, written);
      return;
    }

    const phases = this.phases;
    const history = this.history;
    for (let i = 0; i < sampleCount; i++) {
      history[this.position] = samples[i]!;
      this.phase += TARGET_RATE;
      if (this.phase >= this.inputRate) {
        this.phase -= this.inputRate;
        const offset = (this.phase * PHASES) / TARGET_RATE;
        const lower = Math.floor(offset);
        const blend = offset - lower;
        const row = lower * HISTORY_SIZE;
        let value = 0;
        for (let tap = 0; tap < HISTORY_SIZE; tap++) {
          const low = phases[row + tap]!;
          const coefficient = low + (phases[row + HISTORY_SIZE + tap]! - low) * blend;
          value += history[(this.position - tap) & HISTORY_MASK]! * coefficient;
        }
        out[written++] = clamp(value);
      }
      this.position = (this.position + 1) & HISTORY_MASK;
    }
    if (written > 0) emit(out, written);
  }

  push(samples: Float32Array): Float32Array {
    let result: Float32Array = new Float32Array(0);
    this.pushInto(samples, (out, count) => {
      result = out.slice(0, count);
    });
    return result;
  }

  flush(): Float32Array {
    return this.phases.length === 0
      ? new Float32Array(0)
      : this.push(new Float32Array(HISTORY_SIZE - 1));
  }
}

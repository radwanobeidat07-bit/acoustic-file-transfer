/**
 * Streaming band-limited resampler (Kaiser-windowed sinc, polyphase table with linear
 * interpolation between phases). Converts an arbitrary input rate to an output rate,
 * e.g. a 44.1 kHz microphone stream to the OFDM modem's 48 kHz internal rate. The
 * low-pass cutoff is placed at 0.45 × the lower of the two rates (anti-aliasing when
 * downsampling, anti-imaging when upsampling). State persists across push() calls, so
 * arbitrary chunk boundaries produce identical output.
 */

const HALF_TAPS = 24;
const PHASES = 256;

function bessel0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 30; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

export class Resampler {
  readonly ratio: number;
  private readonly table: Float32Array; // [(PHASES+1) * 2*HALF_TAPS]
  private readonly hist: Float32Array;
  private histLen = 0;
  /** Input time (in input samples, relative to hist[0]) of the next output sample. */
  private t: number;
  readonly passthrough: boolean;

  constructor(
    readonly inRate: number,
    readonly outRate: number,
  ) {
    this.ratio = outRate / inRate;
    this.passthrough = inRate === outRate;
    const taps = 2 * HALF_TAPS;
    const fc = (0.45 * Math.min(inRate, outRate)) / inRate; // cycles per input sample
    const beta = 8;
    const i0b = bessel0(beta);
    this.table = new Float32Array((PHASES + 1) * taps);
    for (let p = 0; p <= PHASES; p++) {
      const frac = p / PHASES;
      for (let j = 0; j < taps; j++) {
        // Tap j corresponds to input sample (floor(t) - HALF_TAPS + 1 + j); distance = t - that.
        const x = frac + HALF_TAPS - 1 - j;
        const s = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
        const w = Math.abs(x) >= HALF_TAPS ? 0 : bessel0(beta * Math.sqrt(1 - (x / HALF_TAPS) ** 2)) / i0b;
        this.table[p * taps + j] = s * w;
      }
    }
    this.hist = new Float32Array(1 << 16);
    // Zero left context so output sample 0 corresponds exactly to input time 0.
    this.histLen = HALF_TAPS - 1;
    this.t = HALF_TAPS - 1;
  }

  /** Resample a block. Returns a new array (empty if not enough input yet). */
  push(input: Float32Array): Float32Array {
    if (this.passthrough) return input;
    const taps = 2 * HALF_TAPS;
    const out: number[] = [];
    let off = 0;
    while (off < input.length) {
      // Append as much input as fits.
      const room = this.hist.length - this.histLen;
      const n = Math.min(room, input.length - off);
      this.hist.set(input.subarray(off, off + n), this.histLen);
      this.histLen += n;
      off += n;
      const step = 1 / this.ratio;
      const { table, hist } = this;
      while (Math.floor(this.t) + HALF_TAPS < this.histLen) {
        const i0 = Math.floor(this.t);
        const frac = (this.t - i0) * PHASES;
        const p = Math.floor(frac);
        const a = frac - p;
        const base = i0 - HALF_TAPS + 1;
        let acc0 = 0;
        let acc1 = 0;
        const r0 = p * taps;
        const r1 = r0 + taps;
        for (let j = 0; j < taps; j++) {
          const v = hist[base + j];
          acc0 += v * table[r0 + j];
          acc1 += v * table[r1 + j];
        }
        out.push(acc0 + (acc1 - acc0) * a);
        this.t += step;
      }
      // Discard consumed history, keeping the filter's left context.
      const keepFrom = Math.max(0, Math.floor(this.t) - HALF_TAPS + 1);
      if (keepFrom > 0) {
        this.hist.copyWithin(0, keepFrom, this.histLen);
        this.histLen -= keepFrom;
        this.t -= keepFrom;
      }
    }
    return Float32Array.from(out);
  }
}

/** One-shot convenience. */
export function resampleBuffer(x: Float32Array, inRate: number, outRate: number): Float32Array {
  if (inRate === outRate) return x;
  const r = new Resampler(inRate, outRate);
  const a = r.push(x);
  const tail = r.push(new Float32Array(HALF_TAPS * 2 + 2));
  const out = new Float32Array(a.length + tail.length);
  out.set(a);
  out.set(tail, a.length);
  return out.subarray(0, Math.round(x.length * (outRate / inRate)));
}

import type { MfskParams } from './profiles';
import { rawBitrate } from './profiles';
import type { Modulator } from './types';

/** Pack bytes into symbols of `bitsPerSymbol` bits, MSB first; the final symbol is zero-padded. */
export function bytesToSymbols(bytes: Uint8Array, bitsPerSymbol: number): Uint8Array {
  const count = Math.ceil((bytes.length * 8) / bitsPerSymbol);
  const out = new Uint8Array(count);
  const mask = (1 << bitsPerSymbol) - 1;
  let acc = 0;
  let accBits = 0;
  let o = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    accBits += 8;
    while (accBits >= bitsPerSymbol) {
      accBits -= bitsPerSymbol;
      out[o++] = (acc >> accBits) & mask;
    }
    acc &= (1 << accBits) - 1;
  }
  if (accBits > 0) out[o++] = (acc << (bitsPerSymbol - accBits)) & mask;
  return out;
}

/** Inverse of bytesToSymbols; trailing padding bits are discarded. */
export function symbolsToBytes(symbols: ArrayLike<number>, bitsPerSymbol: number, byteCount: number): Uint8Array {
  const out = new Uint8Array(byteCount);
  let acc = 0;
  let accBits = 0;
  let o = 0;
  for (let i = 0; i < symbols.length && o < byteCount; i++) {
    acc = (acc << bitsPerSymbol) | symbols[i];
    accBits += bitsPerSymbol;
    if (accBits >= 8) {
      accBits -= 8;
      out[o++] = (acc >> accBits) & 0xff;
      acc &= (1 << accBits) - 1;
    }
  }
  return out;
}

export function symbolCountForBytes(byteLength: number, bitsPerSymbol: number): number {
  return Math.ceil((byteLength * 8) / bitsPerSymbol);
}

/**
 * Continuous-phase tone-hopping MFSK modulator.
 *
 * Symbol i occupies samples [round(i*L), round((i+1)*L)) where L = sampleRate / baud
 * (fractional L is allowed, so any sample rate works). Phase is continuous across
 * symbol boundaries, so tone changes do not produce clicks; a short raised-cosine
 * ramp is applied at the very start and end of each frame.
 */
export class MfskModulator implements Modulator {
  readonly symbolLength: number;
  readonly rawBitrate: number;
  private readonly rampLength: number;

  constructor(
    readonly params: MfskParams,
    readonly sampleRate: number,
    readonly amplitude = 0.7,
  ) {
    if (!(amplitude > 0 && amplitude <= 1)) throw new Error('amplitude must be in (0, 1]');
    this.symbolLength = sampleRate / params.baud;
    this.rawBitrate = rawBitrate(params);
    this.rampLength = Math.max(1, Math.round(sampleRate * ((params.shaping?.rampMs ?? 1.5) / 1000)));
  }

  frameSymbols(bytes: Uint8Array): Uint8Array {
    const data = bytesToSymbols(bytes, this.params.bitsPerSymbol);
    const out = new Uint8Array(this.params.preamble.length + data.length);
    out.set(this.params.preamble);
    out.set(data, this.params.preamble.length);
    return out;
  }

  frameSampleCount(byteLength: number): number {
    const n = this.params.preamble.length + symbolCountForBytes(byteLength, this.params.bitsPerSymbol);
    return Math.round(n * this.symbolLength);
  }

  renderFrame(bytes: Uint8Array): Float32Array {
    return this.renderSymbols(this.frameSymbols(bytes));
  }

  /** Render a symbol sequence; symbol i uses tone set i % (number of sets). */
  renderSymbols(symbols: ArrayLike<number>): Float32Array {
    const L = this.symbolLength;
    const total = Math.round(symbols.length * L);
    const out = new Float32Array(total);
    const twoPiOverFs = (2 * Math.PI) / this.sampleRate;
    let phase = 0;
    const glide = this.params.shaping?.glide ?? 0;
    let prevFreq = 0;
    for (let i = 0; i < symbols.length; i++) {
      const freq = this.params.toneSets[i % this.params.toneSets.length][symbols[i]];
      const inc = freq * twoPiOverFs;
      const s0 = Math.round(i * L);
      const s1 = Math.round((i + 1) * L);
      const g = i > 0 && glide > 0 ? Math.max(1, Math.round(glide * L)) : 0;
      const prevInc = prevFreq * twoPiOverFs;
      for (let n = s0; n < s1; n++) {
        out[n] = this.amplitude * Math.sin(phase);
        const k = n - s0;
        // Continuous-phase glide: the instantaneous frequency follows a raised cosine from
        // the previous tone to this one (V1 profiles: g = 0, an immediate step).
        phase += k < g ? prevInc + (inc - prevInc) * (0.5 - 0.5 * Math.cos((Math.PI * (k + 0.5)) / g)) : inc;
      }
      phase %= 2 * Math.PI;
      prevFreq = freq;
    }
    const r = Math.min(this.rampLength, total >> 1);
    for (let n = 0; n < r; n++) {
      const g = 0.5 - 0.5 * Math.cos((Math.PI * n) / r);
      out[n] *= g;
      out[total - 1 - n] *= g;
    }
    return out;
  }
}

import { MfskDemodulator, type DemodulatorOptions } from '../src/modem/mfskDemodulator';
import { MfskModulator } from '../src/modem/mfskModulator';
import type { MfskParams } from '../src/modem/profiles';
import type { FrameInfo } from '../src/modem/types';
import { mulberry32 } from '../src/utils/hash';

export function randomBytes(n: number, seed: number): Uint8Array {
  const r = mulberry32(seed);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(r() * 256);
  return b;
}

/** Gaussian noise via Box–Muller. */
export function gaussian(r: () => number): number {
  const u = Math.max(r(), 1e-12);
  const v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function concatF32(parts: Float32Array[]): Float32Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function silence(seconds: number, sampleRate: number): Float32Array {
  return new Float32Array(Math.round(seconds * sampleRate));
}

export function addNoise(x: Float32Array, rms: number, seed: number): Float32Array {
  const r = mulberry32(seed);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] + rms * gaussian(r);
  return out;
}

export function scale(x: Float32Array, g: number): Float32Array {
  return x.map((v) => v * g);
}

export function clip(x: Float32Array, limit: number): Float32Array {
  return x.map((v) => Math.max(-limit, Math.min(limit, v)));
}

/** Add delayed, attenuated copies (simple multipath / room echo model). */
export function addEchoes(x: Float32Array, sampleRate: number, taps: Array<[delaySec: number, gain: number]>): Float32Array {
  const out = x.slice();
  for (const [d, g] of taps) {
    const ds = Math.round(d * sampleRate);
    for (let i = ds; i < x.length; i++) out[i] += g * x[i - ds];
  }
  return out;
}

/**
 * Resample by linear interpolation. ratio > 1 means the receiver's clock runs fast
 * relative to the sender's (more output samples per unit of signal).
 */
export function resample(x: Float32Array, ratio: number): Float32Array {
  const n = Math.floor((x.length - 1) * ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / ratio;
    const i0 = Math.floor(t);
    const f = t - i0;
    out[i] = x[i0] * (1 - f) + (x[i0 + 1] ?? 0) * f;
  }
  return out;
}

/** Feed samples to a sink in randomly sized chunks. */
export function pushChunked(push: (c: Float32Array) => void, x: Float32Array, seed: number, maxChunk = 3000): void {
  const r = mulberry32(seed);
  let o = 0;
  while (o < x.length) {
    const n = 1 + Math.floor(r() * maxChunk);
    push(x.subarray(o, Math.min(x.length, o + n)));
    o += n;
  }
}

/** A raw modem harness: fixed-length frames, no protocol. */
export function rawModemRoundTrip(
  params: MfskParams,
  frames: Uint8Array[],
  build: (rendered: Float32Array[], sampleRate: number) => Float32Array,
  opts: { sampleRate?: number; rxSampleRate?: number; demod?: DemodulatorOptions; chunkSeed?: number } = {},
): { frames: Uint8Array[]; infos: FrameInfo[] } {
  const sr = opts.sampleRate ?? 48000;
  const mod = new MfskModulator(params, sr, 0.7);
  const rendered = frames.map((f) => mod.renderFrame(f));
  const signal = build(rendered, sr);
  const lengths = new Set(frames.map((f) => f.length));
  if (lengths.size !== 1) throw new Error('raw harness needs equal-length frames');
  const len = frames[0].length;
  const got: Uint8Array[] = [];
  const infos: FrameInfo[] = [];
  const demod = new MfskDemodulator(
    params,
    opts.rxSampleRate ?? sr,
    {
      frameLength: () => len,
      frame: (b, info) => {
        got.push(b);
        infos.push(info);
      },
    },
    opts.demod,
  );
  pushChunked((c) => demod.push(c), signal, opts.chunkSeed ?? 1);
  return { frames: got, infos };
}

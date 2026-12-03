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

/** Second-order section (RBJ) filter applied to a whole buffer. */
export function biquad(x: Float32Array, type: 'lp' | 'hp' | 'peak', f: number, q: number, sr: number, gainDb = 0): Float32Array {
  const w = (2 * Math.PI * f) / sr;
  const cs = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (type === 'lp') [b0, b1, b2, a0, a1, a2] = [(1 - cs) / 2, 1 - cs, (1 - cs) / 2, 1 + alpha, -2 * cs, 1 - alpha];
  else if (type === 'hp') [b0, b1, b2, a0, a1, a2] = [(1 + cs) / 2, -(1 + cs), (1 + cs) / 2, 1 + alpha, -2 * cs, 1 - alpha];
  else {
    const A = Math.pow(10, gainDb / 40);
    [b0, b1, b2, a0, a1, a2] = [1 + alpha * A, -2 * cs, 1 - alpha * A, 1 + alpha / A, -2 * cs, 1 - alpha / A];
  }
  const out = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}

/**
 * Crude small-speaker + MEMS-microphone response: steep roll-off below ~700 Hz and
 * above ~9 kHz, a resonance peak at 3 kHz and a dip at 6.5 kHz.
 */
export function deviceResponse(x: Float32Array, sr: number): Float32Array {
  let y = biquad(x, 'hp', 700, 0.7, sr);
  y = biquad(y, 'hp', 700, 0.7, sr);
  y = biquad(y, 'lp', 9000, 0.7, sr);
  y = biquad(y, 'lp', 11000, 0.7, sr);
  y = biquad(y, 'peak', 3000, 1.5, sr, 6);
  return biquad(y, 'peak', 6500, 2, sr, -9);
}

/** Exponentially decaying random reverberation tail (seeded), mixed after the direct sound. */
export function reverb(x: Float32Array, sr: number, rt60: number, wet: number, seed: number): Float32Array {
  const r = (() => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  const taps: Array<[number, number]> = [];
  const len = Math.round(rt60 * sr);
  const decay = Math.log(1000) / len;
  for (let i = 0; i < 60; i++) {
    const d = Math.round(sr * 0.001) + Math.floor(r() * len);
    taps.push([d, (r() - 0.5) * 2 * Math.exp(-decay * d)]);
  }
  const norm = Math.sqrt(taps.reduce((a, [, g]) => a + g * g, 0)) || 1;
  const out = x.slice();
  for (const [d, g0] of taps) {
    const g = (g0 / norm) * wet;
    for (let i = d; i < x.length; i++) out[i] += g * x[i - d];
  }
  return out;
}

/**
 * Band-limited resampling (Kaiser-windowed sinc, 64 taps, cutoff 0.45 × the lower rate):
 * models a real clock-rate difference, which ADC/DAC filtering keeps free of the
 * in-band images and droop that linear interpolation adds near 19 kHz.
 */
export function resampleSinc(x: Float32Array, ratio: number): Float32Array {
  const n = Math.floor((x.length - 1) * ratio);
  const out = new Float32Array(n);
  const half = 32;
  const fc = 0.45 * Math.min(1, ratio);
  const beta = 8;
  const i0 = (v: number) => { let s = 1, t = 1; const q = (v * v) / 4; for (let k = 1; k < 40; k++) { t *= q / (k * k); s += t; } return s; };
  const ib = i0(beta);
  for (let i = 0; i < n; i++) {
    const t = i / ratio;
    const c = Math.floor(t);
    let acc = 0;
    for (let k = c - half + 1; k <= c + half; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = t - k;
      const s = Math.abs(d) < 1e-9 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d);
      const r = d / half;
      acc += x[k] * s * (Math.abs(r) < 1 ? i0(beta * Math.sqrt(1 - r * r)) / ib : 0);
    }
    out[i] = acc;
  }
  return out;
}

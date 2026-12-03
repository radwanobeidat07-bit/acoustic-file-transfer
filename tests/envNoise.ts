/**
 * Deterministic synthetic environmental sounds for V6 noise testing.
 *
 * No recorded audio is used (nothing to license, fully reproducible). Each generator
 * models the spectral and temporal structure that matters to a near-ultrasonic modem:
 * where the energy sits in frequency, how impulsive it is, and how much of it reaches
 * the 17–21 kHz band. They are approximations, not recordings: real voices, rooms and
 * microphones differ, and physical tests remain necessary.
 *
 * Every generator returns a signal normalised to RMS 1 (callers scale it), so mixing
 * levels are stated as interference-to-signal ratios.
 */
import { mulberry32 } from '../src/utils/hash';

type Rng = () => number;
const TAU = 2 * Math.PI;

function gauss(r: Rng): number {
  let u = 0;
  while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * r());
}

/** In-place biquad (RBJ cookbook). */
class Biquad {
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(type: 'lp' | 'hp' | 'bp', f: number, q: number, sr: number) {
    this.set(type, f, q, sr);
  }
  set(type: 'lp' | 'hp' | 'bp', f: number, q: number, sr: number): void {
    const w = (TAU * Math.min(f, sr * 0.49)) / sr;
    const c = Math.cos(w), s = Math.sin(w), al = s / (2 * q);
    let b0, b1, b2;
    if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    else { b0 = al; b1 = 0; b2 = -al; }
    const a0 = 1 + al;
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = (-2 * c) / a0; this.a2 = (1 - al) / a0;
  }
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

function normalize(x: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  const g = s > 0 ? 1 / Math.sqrt(s / x.length) : 0;
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

const VOWELS: Array<[number, number, number]> = [
  [730, 1090, 2440], [270, 2290, 3010], [530, 1840, 2480], [660, 1720, 2410], [570, 840, 2410], [440, 1020, 2240], [300, 870, 2240], [640, 1190, 2390],
];

/**
 * One talker: syllables of voiced vowels (glottal pulse train through three formant
 * resonators, harmonics falling ~12 dB/octave above 1 kHz), fricatives (/s/-like noise
 * peaking at 5–8 kHz with a broadband tail reaching the quiet band about 35 dB down),
 * plosive bursts and pauses between phrases.
 */
export function speech(seconds: number, sr: number, seed: number, f0 = 120 + (seed % 7) * 15): Float32Array {
  const r = mulberry32(0x5eec4 ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const f1 = new Biquad('bp', 500, 6, sr), f2 = new Biquad('bp', 1500, 10, sr), f3 = new Biquad('bp', 2500, 12, sr);
  const fric = new Biquad('bp', 6000, 1.5, sr), fricHp = new Biquad('hp', 3000, 0.7, sr), fricLp = new Biquad('lp', 10000, 0.7, sr);
  const vlp1 = new Biquad('lp', 3500, 0.7, sr), vlp2 = new Biquad('lp', 5000, 0.7, sr);
  const tailLp = new Biquad('lp', 9000, 0.7, sr), tailLp2 = new Biquad('lp', 11000, 0.7, sr);
  const burstLp = new Biquad('lp', 5000, 0.7, sr);
  let phase = 0;
  let i = 0;
  while (i < n) {
    const kind = r();
    const dur = Math.round((0.08 + 0.22 * r()) * sr);
    const end = Math.min(n, i + dur);
    if (kind < 0.12) {
      i = Math.min(n, i + Math.round((0.15 + 0.35 * r()) * sr)); // pause
      continue;
    }
    if (kind < 0.27) {
      // Fricative.
      fric.set('bp', 4500 + 3500 * r(), 1.2 + r(), sr);
      for (let k = i; k < end; k++) {
        const env = Math.sin((Math.PI * (k - i)) / (end - i));
        const w = gauss(r);
        out[k] += env * 0.35 * (fricLp.run(fric.run(fricHp.run(w))) + 0.05 * tailLp2.run(tailLp.run(w)));
      }
    } else if (kind < 0.33) {
      // Plosive burst: short broadband click and a little aspiration.
      const b = Math.min(end, i + Math.round(0.012 * sr));
      for (let k = i; k < b; k++) out[k] += 0.8 * Math.exp((-(k - i) / sr) * 400) * burstLp.run(gauss(r)) * 0.6;
    } else {
      const v = VOWELS[Math.floor(r() * VOWELS.length)];
      f1.set('bp', v[0], 6, sr); f2.set('bp', v[1], 10, sr); f3.set('bp', v[2], 12, sr);
      const pitch = f0 * (0.85 + 0.3 * r());
      const glide = (r() - 0.5) * 0.3;
      let prev = 0;
      for (let k = i; k < end; k++) {
        const u = (k - i) / (end - i);
        const f = pitch * (1 + glide * u) * (1 + 0.01 * gauss(r));
        phase += f / sr;
        if (phase >= 1) phase -= 1;
        // Rosenberg glottal pulse; its derivative (lip radiation) is the excitation.
        const g = phase < 0.4 ? 0.5 * (1 - Math.cos((Math.PI * phase) / 0.4)) : phase < 0.56 ? Math.cos((Math.PI * (phase - 0.4)) / 0.32) : 0;
        const d = g - prev;
        prev = g;
        const env = Math.min(1, u * 12, (1 - u) * 8);
        out[k] += env * vlp2.run(vlp1.run(f1.run(d) * 1.0 + f2.run(d) * 0.6 + f3.run(d) * 0.3)) * 120;
      }
    }
    i = end;
  }
  return normalize(out);
}

/** Several simultaneous talkers (café / classroom babble). */
export function babble(seconds: number, sr: number, seed: number, talkers = 4): Float32Array {
  const out = new Float32Array(Math.round(seconds * sr));
  for (let t = 0; t < talkers; t++) {
    const s = speech(seconds, sr, seed * 31 + t * 7, 100 + t * 37);
    const g = 0.6 + 0.4 * ((t * 0.37) % 1);
    for (let i = 0; i < out.length; i++) out[i] += g * s[i];
  }
  return normalize(out);
}

/** Café: babble plus cutlery / cup clinks (decaying partials, some up to 12 kHz) and low rumble. */
export function cafe(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0xcafe ^ seed);
  const out = babble(seconds, sr, seed, 5);
  const lp = new Biquad('lp', 200, 0.7, sr);
  for (let i = 0; i < out.length; i++) out[i] += 0.5 * lp.run(gauss(r)) * 3;
  let t = Math.round(r() * sr * 0.5);
  while (t < out.length) {
    const partials = [2000 + 3000 * r(), 4500 + 4000 * r(), 8000 + 4000 * r()];
    const amp = 0.8 + 1.5 * r();
    for (let k = 0; k < sr * 0.25 && t + k < out.length; k++) {
      const e = Math.exp((-k / sr) * 25);
      let v = 0;
      for (const p of partials) v += Math.sin((TAU * p * k) / sr);
      out[t + k] += amp * e * v * 0.4;
    }
    t += Math.round((0.4 + 1.6 * r()) * sr);
  }
  return normalize(out);
}

/** Music: chords of harmonic notes (decaying, harmonics to ~8 kHz), kick drum and hi-hat (noise above 7 kHz, which does reach the quiet band). */
export function music(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x3a51c ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const beat = Math.round(sr * 0.5);
  const hh = new Biquad('hp', 7000, 0.7, sr), hhLp = new Biquad('lp', 12000, 0.7, sr);
  const roots = [220, 246.9, 261.6, 293.7, 329.6, 196];
  for (let b = 0; b * beat < n; b++) {
    const t0 = b * beat;
    if (b % 2 === 0) {
      const root = roots[Math.floor(r() * roots.length)];
      for (const ratio of [1, 1.26, 1.5, 2]) {
        const f = root * ratio;
        for (let h = 1; h <= 12 && f * h < 8000; h++) {
          const a = 0.3 / h;
          for (let k = 0; k < 2 * beat && t0 + k < n; k++) out[t0 + k] += a * Math.exp((-k / sr) * 2.5) * Math.sin((TAU * f * h * k) / sr);
        }
      }
    }
    for (let k = 0; k < sr * 0.15 && t0 + k < n; k++) out[t0 + k] += 1.5 * Math.exp((-k / sr) * 30) * Math.sin(TAU * (50 + 80 * Math.exp((-k / sr) * 40)) * (k / sr));
    const hat = t0 + (beat >> 1);
    for (let k = 0; k < sr * 0.06 && hat + k < n; k++) out[hat + k] += 0.35 * Math.exp((-k / sr) * 60) * hhLp.run(hh.run(gauss(r)));
  }
  return normalize(out);
}

/** Keyboard typing: short broadband clicks (energy to 20 kHz) at 4–10 per second. */
export function keyboard(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x4eb ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  let t = Math.round(r() * sr * 0.2);
  const res = new Biquad('bp', 3000, 4, sr), klp = new Biquad('lp', 8000, 0.7, sr);
  while (t < n) {
    res.set('bp', 1500 + 3000 * r(), 3, sr);
    const amp = 0.6 + 0.8 * r();
    for (let k = 0; k < sr * 0.02 && t + k < n; k++) {
      const e = Math.exp((-k / sr) * 500);
      const w = gauss(r);
      out[t + k] += amp * e * (klp.run(w) + 2 * res.run(w));
    }
    t += Math.round((0.1 + 0.15 * r()) * sr);
  }
  return normalize(out);
}

/** Fan or air conditioner: pinkish low-frequency noise, airflow hiss to ~6 kHz, motor/blade harmonics. */
export function fan(seconds: number, sr: number, seed: number, hum = 50): Float32Array {
  const r = mulberry32(0xfa ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const lp1 = new Biquad('lp', 400, 0.7, sr), lp2 = new Biquad('lp', 6000, 0.7, sr);
  for (let i = 0; i < n; i++) {
    const w = gauss(r);
    let v = 3 * lp1.run(w) + 0.25 * lp2.run(gauss(r));
    for (let h = 1; h <= 6; h++) v += (0.3 / h) * Math.sin((TAU * hum * 2 * h * i) / sr);
    out[i] = v;
  }
  return normalize(out);
}

/** Machinery: strong low-frequency harmonic series up to 3 kHz plus broadband rumble. */
export function machinery(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x3ac ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const f0 = 37 + 10 * r();
  const lp = new Biquad('lp', 1500, 0.7, sr);
  for (let i = 0; i < n; i++) {
    let v = 0.8 * lp.run(gauss(r));
    for (let h = 1; h * f0 < 3000; h++) v += (0.6 / Math.sqrt(h)) * Math.sin((TAU * f0 * h * i) / sr + h);
    out[i] = v;
  }
  return normalize(out);
}

/** Traffic: low-frequency rumble swelling as vehicles pass. */
export function traffic(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x7aff ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const lp = new Biquad('lp', 600, 0.7, sr), lp2 = new Biquad('lp', 3000, 0.7, sr);
  const period = 2 + 3 * r();
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const swell = 0.4 + 0.6 * Math.pow(Math.sin((Math.PI * t) / period) ** 2, 2);
    out[i] = swell * (3 * lp.run(gauss(r)) + 0.3 * lp2.run(gauss(r)));
  }
  return normalize(out);
}

/** Wind on the microphone: very low-frequency gusty noise. */
export function wind(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x3d ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const lp = new Biquad('lp', 150, 0.7, sr);
  let gust = 0.5;
  for (let i = 0; i < n; i++) {
    if (i % 480 === 0) gust = Math.max(0.1, Math.min(1.5, gust + 0.15 * gauss(r)));
    out[i] = gust * lp.run(gauss(r));
  }
  return normalize(out);
}

/** Sudden sounds: hand claps, a door impact and a dropped object (broadband, 5–40 ms, energy to 20 kHz). */
export function impulses(seconds: number, sr: number, seed: number, perSecond = 1.5): Float32Array {
  const r = mulberry32(0x1a9 ^ seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  let t = Math.round(r() * sr * 0.3);
  const ilp = new Biquad('lp', 6000, 0.7, sr);
  while (t < n) {
    const kind = r();
    const decay = kind < 0.5 ? 180 : kind < 0.8 ? 40 : 90;
    const thump = kind >= 0.5 && kind < 0.8;
    for (let k = 0; k < sr * 0.15 && t + k < n; k++) {
      const e = Math.exp((-k / sr) * decay);
      out[t + k] += e * (ilp.run(gauss(r)) * 2 + (thump ? 2 * Math.sin((TAU * 80 * k) / sr) : 0));
    }
    t += Math.round(((0.5 + r()) / perSecond) * sr);
  }
  return normalize(out);
}

export function whiteNoise(seconds: number, sr: number, seed: number): Float32Array {
  const r = mulberry32(0x3417e ^ seed);
  const out = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < out.length; i++) out[i] = gauss(r);
  return normalize(out);
}

/** A steady tone inside the quiet band (e.g. another device's ultrasonic sensor). */
export function tone(seconds: number, sr: number, hz: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < out.length; i++) out[i] = Math.SQRT2 * Math.sin((TAU * hz * i) / sr);
  return out;
}

export type NoiseKind = 'speech' | 'babble' | 'cafe' | 'music' | 'keyboard' | 'fan' | 'aircon' | 'machinery' | 'traffic' | 'wind' | 'impulses' | 'white' | 'tone';

export const NOISE_LABELS: Record<NoiseKind, string> = {
  speech: 'One nearby talker',
  babble: 'Four simultaneous talkers',
  cafe: 'Café (babble, clinks, rumble)',
  music: 'Music (chords, kick, hi-hat)',
  keyboard: 'Keyboard typing',
  fan: 'Desk fan',
  aircon: 'Air conditioner (60 Hz)',
  machinery: 'Machinery',
  traffic: 'Traffic',
  wind: 'Wind on the microphone',
  impulses: 'Claps, door, dropped objects',
  white: 'Broadband white noise',
  tone: 'Steady tone at 19.1 kHz (in band)',
};

export function noise(kind: NoiseKind, seconds: number, sr: number, seed: number): Float32Array {
  switch (kind) {
    case 'speech': return speech(seconds, sr, seed);
    case 'babble': return babble(seconds, sr, seed);
    case 'cafe': return cafe(seconds, sr, seed);
    case 'music': return music(seconds, sr, seed);
    case 'keyboard': return keyboard(seconds, sr, seed);
    case 'fan': return fan(seconds, sr, seed, 50);
    case 'aircon': return fan(seconds, sr, seed + 99, 60);
    case 'machinery': return machinery(seconds, sr, seed);
    case 'traffic': return traffic(seconds, sr, seed);
    case 'wind': return wind(seconds, sr, seed);
    case 'impulses': return impulses(seconds, sr, seed);
    case 'white': return whiteNoise(seconds, sr, seed);
    case 'tone': return tone(seconds, sr, 19100);
  }
}

/** RMS of x restricted to samples (whole signal). */
export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

/**
 * Mix: signal + interference scaled to `inrDb` relative to the signal's RMS (over the
 * signal's active part), optionally only within [fromSec, toSec), plus a microphone
 * noise floor (RMS `floor`).
 */
export function mix(signal: Float32Array, interference: Float32Array, inrDb: number, signalRms: number, sr: number, opts: { fromSec?: number; toSec?: number; floor?: number; seed?: number } = {}): Float32Array {
  const g = signalRms * Math.pow(10, inrDb / 20);
  const out = new Float32Array(signal.length);
  const a = Math.round((opts.fromSec ?? 0) * sr), b = Math.round((opts.toSec ?? Infinity) * sr);
  const r = mulberry32(0xf100 ^ (opts.seed ?? 1));
  for (let i = 0; i < out.length; i++) {
    let v = signal[i];
    if (i >= a && i < b) v += g * interference[i % interference.length];
    if (opts.floor) v += opts.floor * gauss(r);
    out[i] = v;
  }
  return out;
}

/** Fraction of a signal's energy between loHz and hiHz (FFT-free: via the modem test helpers' Welch would be nicer; this uses a crude DFT on a decimated grid). */
export function bandEnergyDb(x: Float32Array, sr: number, loHz: number, hiHz: number): number {
  // Two biquad band edges (4th order each), good enough for a coarse figure.
  const hp1 = new Biquad('hp', loHz, 0.54, sr), hp2 = new Biquad('hp', loHz, 1.31, sr);
  const lp1 = new Biquad('lp', hiHz, 0.54, sr), lp2 = new Biquad('lp', hiHz, 1.31, sr);
  let inb = 0, tot = 0;
  for (let i = 0; i < x.length; i++) {
    const y = lp2.run(lp1.run(hp2.run(hp1.run(x[i]))));
    inb += y * y;
    tot += x[i] * x[i];
  }
  return 10 * Math.log10(Math.max(inb, 1e-30) / Math.max(tot, 1e-30));
}

/** 8th-order Butterworth high-pass (four biquads), used to separate in-band from out-of-band energy in diagnostics. */
export function highpass(x: Float32Array, hz: number, sr: number): Float32Array {
  let y = x;
  for (const q of [0.51, 0.6, 0.9, 2.56]) {
    const f = new Biquad('hp', hz, q, sr);
    const o = new Float32Array(y.length);
    for (let i = 0; i < y.length; i++) o[i] = f.run(y[i]);
    y = o;
  }
  return y;
}

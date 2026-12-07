/**
 * V9.4 structured frequency-response test.
 *
 * One device plays a short, fixed sequence of single tones; the other measures each of them over
 * the WHOLE sequence (not from an instantaneous spectrum): background level before the tones,
 * received level, in-band signal-to-noise ratio, detected frequency, clipping and whether every
 * pass of the sequence was detected. The receiver needs no return link and no synchronisation: it
 * tracks every test frequency continuously and reports sustained narrow-band detections.
 *
 * Everything here is a DIGITAL measurement (dBFS at the samples the decoder receives). It includes
 * the speaker, the air, the microphone and any operating-system or browser processing; it is not a
 * sound-pressure measurement.
 */

export type ToneTier = 'quiet' | 'hf' | 'audible';

/** Test frequencies (Hz). 3 and 8 kHz are audible references; 20.5 kHz only where the rate allows. */
export const DIAG_TONES = [3000, 8000, 12000, 15000, 16000, 17000, 17500, 18000, 18500, 19000, 19500, 20000, 20500] as const;

/**
 * Second tone set, 250 Hz above the first. A transmit test plays set A with the sender's
 * microphone closed and set B with it open: the receiver tells the two conditions apart by
 * frequency alone, with no synchronisation and no return link. (250 Hz changes a speaker's or a
 * microphone's response negligibly next to the effect being looked for.)
 */
export const DIAG_TONE_B_OFFSET_HZ = 250;
export const DIAG_TONES_B = DIAG_TONES.map((f) => f + DIAG_TONE_B_OFFSET_HZ);

/** Below 13 kHz everyone hears the tone; 13–17.5 kHz many people do; from 17.5 kHz it is the quiet range. */
export function toneTier(hz: number): ToneTier {
  return hz < 13000 ? 'audible' : hz < 17500 ? 'hf' : 'quiet';
}

export const TONE_MS = 400;
export const TONE_GAP_MS = 150;
export const TONE_FADE_MS = 25;
/** The sequence is played this many times: a tone counts as consistent only if every pass is detected. */
export const TONE_PASSES = 2;
/** Digital peak levels per tier: audible tones are played much more quietly than the quiet ones. */
export const TONE_LEVEL: Record<ToneTier, number> = { quiet: 0.3, hf: 0.2, audible: 0.08 };
/** Guard below the Nyquist frequency (Hz). */
export const TONE_NYQUIST_GUARD_HZ = 1000;

export interface ToneConsent {
  /** 13–17.5 kHz tones: perceptible to many people. */
  hf: boolean;
  /** 3, 8 and 12 kHz: clearly audible. */
  audible: boolean;
}

/** Tones this output can play, limited to what the user allowed. Never above Nyquist − guard. */
export function sweepTones(sampleRate: number, consent: ToneConsent, set: 'a' | 'b' = 'a'): number[] {
  return (set === 'a' ? [...DIAG_TONES] : DIAG_TONES_B).filter((f) => f <= sampleRate / 2 - TONE_NYQUIST_GUARD_HZ && (toneTier(f) === 'quiet' || (toneTier(f) === 'hf' && consent.hf) || (toneTier(f) === 'audible' && consent.audible)));
}

/** Peak level actually used for a tone: the tier level, never above the user's quiet level setting. */
export function toneAmplitude(hz: number, userAmplitude: number): number {
  const tier = toneTier(hz);
  return tier === 'quiet' ? Math.min(TONE_LEVEL.quiet, userAmplitude) : Math.min(TONE_LEVEL[tier], userAmplitude);
}

export function sweepSeconds(tones: number): number {
  return (TONE_GAP_MS + TONE_PASSES * tones * (TONE_MS + TONE_GAP_MS)) / 1000;
}

/** Render the sweep directly at the output rate (no resampling, which would low-pass the highest tones). */
export function renderToneSweep(freqs: number[], sampleRate: number, userAmplitude: number): Float32Array {
  if (!(userAmplitude > 0 && userAmplitude <= 0.7)) throw new Error('test amplitude must be in (0, 0.7]');
  const tone = Math.round((TONE_MS / 1000) * sampleRate);
  const gap = Math.round((TONE_GAP_MS / 1000) * sampleRate);
  const fade = Math.round((TONE_FADE_MS / 1000) * sampleRate);
  const out = new Float32Array(gap + TONE_PASSES * freqs.length * (tone + gap));
  let o = gap;
  for (let pass = 0; pass < TONE_PASSES; pass++) {
    for (const f of freqs) {
      if (!(f > 0 && f <= sampleRate / 2 - TONE_NYQUIST_GUARD_HZ)) throw new Error(`test tone ${f} Hz is too close to the Nyquist frequency at ${sampleRate} Hz`);
      const a = toneAmplitude(f, userAmplitude);
      const w = (2 * Math.PI * f) / sampleRate;
      for (let n = 0; n < tone; n++) {
        const env = n < fade ? 0.5 - 0.5 * Math.cos((Math.PI * n) / fade) : n >= tone - fade ? 0.5 - 0.5 * Math.cos((Math.PI * (tone - 1 - n)) / fade) : 1;
        out[o + n] = a * env * Math.sin(w * n);
      }
      o += tone + gap;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------- receiver

export interface ToneResult {
  hz: number;
  tier: ToneTier;
  /** False: this capture rate cannot represent the tone (nothing was measured). */
  supported: boolean;
  /** Background level at this frequency before any tone was detected (dBFS; null: not enough quiet time yet). */
  noiseDb: number | null;
  /** Strongest sustained level (dBFS; null: never detected). */
  levelDb: number | null;
  /** Level above the background at this frequency (dB; null: never detected). */
  snrDb: number | null;
  /** Measured frequency of the strongest detection (Hz). */
  detectedHz: number | null;
  /** Separate sustained detections (expected: one per pass of the sequence). */
  events: number;
  /** Longest detection (ms). */
  durationMs: number;
  /** Input samples at or above 0.99 full scale while this tone was being detected. */
  clipped: number;
  /** 0..1 from signal-to-noise ratio, frequency accuracy and repeatability. */
  confidence: number;
  detected: boolean;
  /** Detected in every pass of the sequence. */
  consistent: boolean;
}

const BLOCK = 2048;
const FLOOR_BLOCKS = 256;
/** A detection block: this far above the frequency's own background, and above the neighbouring frequencies. */
export const TONE_FLOOR_MARGIN_DB = 12;
export const TONE_LOCAL_MARGIN_DB = 10;
/** A detection lasts at least this many consecutive blocks (≈ 170 ms at 48 kHz). */
const MIN_RUN = 4;
const REF_OFFSETS = [-650, -350, 350, 650];
const DB_MIN = -160;

interface Track {
  hz: number;
  supported: boolean;
  /** Goertzel coefficients: bin below, centre, bin above, then the reference offsets. */
  coefs: Float64Array;
  history: Float32Array;
  histN: number;
  histPos: number;
  floor: number | null;
  pre: number[];
  preNoise: number | null;
  run: { levels: number[]; hz: number[]; clipped: number; gap: number } | null;
  best: { levelDb: number; hz: number; durationMs: number; clipped: number } | null;
  events: number;
  clipped: number;
}

function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : DB_MIN;
}

function percentile(a: number[], q: number): number {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : DB_MIN;
}

/** Streaming analyser: push microphone samples, read `results()` at any time. */
export class ToneSweepAnalyzer {
  private readonly tracks: Track[];
  private readonly win: Float64Array;
  private readonly winSum: number;
  private readonly buf = new Float64Array(BLOCK);
  private fill = 0;
  private blockClipped = 0;
  private anyEvent = false;
  private blocks = 0;
  readonly blockMs: number;

  constructor(readonly sampleRate: number, freqs: readonly number[] = DIAG_TONES) {
    this.blockMs = (BLOCK / sampleRate) * 1000;
    this.win = new Float64Array(BLOCK);
    let ws = 0;
    for (let i = 0; i < BLOCK; i++) {
      this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / BLOCK);
      ws += this.win[i];
    }
    this.winSum = ws;
    const bin = sampleRate / BLOCK;
    this.tracks = freqs.map((hz) => {
      const supported = hz <= sampleRate / 2 - TONE_NYQUIST_GUARD_HZ;
      // The last two are the companion frequencies of the other tone set (±250 Hz): a tone of the
      // other set must never be counted here through spectral leakage.
      const fs = [hz - bin, hz, hz + bin, ...REF_OFFSETS.map((d) => hz + d), hz - DIAG_TONE_B_OFFSET_HZ, hz + DIAG_TONE_B_OFFSET_HZ];
      return {
        hz, supported,
        coefs: Float64Array.from(fs.map((f) => 2 * Math.cos((2 * Math.PI * f) / sampleRate))),
        history: new Float32Array(FLOOR_BLOCKS), histN: 0, histPos: 0, floor: null, pre: [], preNoise: null, run: null, best: null, events: 0, clipped: 0,
      };
    });
  }

  /** Seconds of audio analysed. */
  get seconds(): number {
    return (this.blocks * BLOCK) / this.sampleRate;
  }

  push(x: Float32Array): void {
    let i = 0;
    while (i < x.length) {
      const n = Math.min(x.length - i, BLOCK - this.fill);
      for (let k = 0; k < n; k++) {
        const v = x[i + k];
        if (v >= 0.99 || v <= -0.99) this.blockClipped++;
        this.buf[this.fill + k] = v * this.win[this.fill + k];
      }
      this.fill += n;
      i += n;
      if (this.fill === BLOCK) {
        this.block();
        this.fill = 0;
        this.blockClipped = 0;
      }
    }
  }

  /** Level (dBFS, a full-scale sine reads 0) of the windowed block at one Goertzel coefficient. */
  private level(coef: number): number {
    let s1 = 0, s2 = 0;
    const b = this.buf;
    for (let n = 0; n < BLOCK; n++) {
      const s0 = b[n] + coef * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const p = s1 * s1 + s2 * s2 - coef * s1 * s2;
    const amp = (2 * Math.sqrt(Math.max(p, 0))) / this.winSum;
    return amp > 0 ? Math.max(DB_MIN, 20 * Math.log10(amp)) : DB_MIN;
  }

  private block(): void {
    this.blocks++;
    const bin = this.sampleRate / BLOCK;
    for (const t of this.tracks) {
      if (!t.supported) continue;
      const lo = this.level(t.coefs[0]), mid = this.level(t.coefs[1]), hi = this.level(t.coefs[2]);
      const refs = [this.level(t.coefs[3]), this.level(t.coefs[4]), this.level(t.coefs[5]), this.level(t.coefs[6])];
      const ref = Math.max(median(refs), this.level(t.coefs[7]), this.level(t.coefs[8]));
      // Strongest of the three adjacent bins (a tone played a few Hz off still counts), and a
      // parabolic estimate of where between them the peak is.
      const peak = Math.max(lo, mid, hi);
      const denom = lo - 2 * mid + hi;
      const delta = denom < -1e-6 ? Math.max(-1, Math.min(1, (0.5 * (lo - hi)) / denom)) : 0;
      const estHz = t.hz + delta * bin;
      const floor = t.floor;
      const active = floor !== null && peak >= floor + TONE_FLOOR_MARGIN_DB && peak >= ref + TONE_LOCAL_MARGIN_DB;
      if (active) {
        t.run ??= { levels: [], hz: [], clipped: 0, gap: 0 };
        t.run.levels.push(peak);
        t.run.hz.push(estHz);
        t.run.clipped += this.blockClipped;
        t.run.gap = 0;
      } else if (t.run) {
        // One weak block inside a tone (a fade, a dropout) does not end it.
        if (++t.run.gap > 1) this.endRun(t);
      }
      if (!active) {
        t.history[t.histPos] = peak;
        t.histPos = (t.histPos + 1) % FLOOR_BLOCKS;
        t.histN = Math.min(FLOOR_BLOCKS, t.histN + 1);
        if (!this.anyEvent) {
          t.pre.push(peak);
          if (t.pre.length > 512) t.pre.shift();
        }
      }
      // Background: a low percentile of recent blocks without a detection (needs ≈ 0.35 s of audio
      // first). Not the median: modem frames on the same frequencies between two tone sweeps would
      // otherwise raise it for ten seconds and hide the following tones.
      if (t.histN >= 8 && (this.blocks % 4 === 0 || t.floor === null)) t.floor = percentile(Array.from(t.history.subarray(0, t.histN)), 0.3);
    }
  }

  private endRun(t: Track): void {
    const r = t.run!;
    t.run = null;
    if (r.levels.length < MIN_RUN) return;
    if (!this.anyEvent) {
      this.anyEvent = true;
      // "Before transmission": every frequency's background up to the first detection anywhere.
      for (const x of this.tracks) x.preNoise = x.pre.length >= 8 ? median(x.pre) : null;
    }
    t.events++;
    t.clipped += r.clipped;
    // Interior blocks only: the first and last straddle the fades.
    const inner = r.levels.length > 2 ? r.levels.slice(1, -1) : r.levels;
    const levelDb = median(inner);
    const hz = median(r.hz.length > 2 ? r.hz.slice(1, -1) : r.hz);
    const durationMs = r.levels.length * this.blockMs;
    if (!t.best || levelDb > t.best.levelDb) t.best = { levelDb, hz, durationMs, clipped: r.clipped };
  }

  results(): ToneResult[] {
    return this.tracks.map((t) => {
      // A tone still in progress counts once it is long enough.
      const live = t.run && t.run.levels.length >= MIN_RUN ? t.run : null;
      const events = t.events + (live ? 1 : 0);
      let best = t.best;
      if (live) {
        const lv = median(live.levels.slice(1));
        if (!best || lv > best.levelDb) best = { levelDb: lv, hz: median(live.hz), durationMs: live.levels.length * this.blockMs, clipped: live.clipped };
      }
      const noiseDb = t.preNoise ?? t.floor;
      const snrDb = best && noiseDb !== null ? best.levelDb - noiseDb : null;
      const detected = !!best;
      const consistent = events >= TONE_PASSES;
      let confidence = 0;
      if (best && snrDb !== null) {
        confidence = Math.max(0, Math.min(1, (snrDb - 8) / 17));
        if (Math.abs(best.hz - t.hz) > 30) confidence *= 0.6;
        if (!consistent) confidence *= 0.7;
      }
      return {
        hz: t.hz, tier: toneTier(t.hz), supported: t.supported, noiseDb: t.supported ? noiseDb : null, levelDb: best?.levelDb ?? null, snrDb,
        detectedHz: best ? Math.round(best.hz) : null, events, durationMs: Math.round(best?.durationMs ?? 0), clipped: t.clipped + (live?.clipped ?? 0), confidence, detected, consistent,
      };
    });
  }
}

/** Highest quiet-range frequency detected consistently, and the lowest one missed (summary for the diagnosis). */
export function toneSummary(r: ToneResult[]): { anyDetected: boolean; audibleDetected: boolean; quietDetected: number[]; quietMissed: number[]; highestDetectedHz: number | null } {
  const sup = r.filter((x) => x.supported);
  const det = sup.filter((x) => x.detected);
  return {
    anyDetected: det.length > 0,
    audibleDetected: det.some((x) => x.tier === 'audible'),
    quietDetected: det.filter((x) => x.tier === 'quiet').map((x) => x.hz),
    quietMissed: sup.filter((x) => x.tier === 'quiet' && !x.detected).map((x) => x.hz),
    highestDetectedHz: det.length ? Math.max(...det.map((x) => x.hz)) : null,
  };
}

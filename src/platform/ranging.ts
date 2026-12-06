/**
 * V24 acoustic two-way ranging (experimental).
 *
 * Method: both devices record continuously. Device A (initiator) plays an up-chirp, device B
 * (responder) answers with a down-chirp. Each device locates BOTH chirps in ITS OWN recording:
 *
 *   ΔA = tA(B's chirp) − tA(A's chirp)      (A's sample clock)
 *   ΔB = tB(B's chirp) − tB(A's chirp)      (B's sample clock)
 *
 * Every unknown delay that both of a device's measurements share cancels: playback latency,
 * capture latency, buffering, scheduling jitter of when B decided to answer and the clock
 * offset between devices. What remains is the acoustic path:
 *
 *   ΔA − ΔB = 2·d/c − (dAA + dBB)/c   →   d = c/2 · (ΔA − ΔB) + (dAA + dBB)/2
 *
 * dAA, dBB = each device's own speaker-to-microphone distance (a few centimetres; unknown in
 * general, so it is a configurable calibration offset). This is the structure of the BeepBeep
 * ranging scheme (C. Peng et al., "BeepBeep: a high accuracy acoustic ranging system using COTS
 * mobile devices", ACM SenSys 2007). Sample-clock drift scales ΔA and ΔB by (1 ± ppm): at
 * 100 ppm and a 0.6 s exchange the error is ~2 cm.
 *
 * Detection: matched filter computed in the frequency domain, analytic envelope (negative
 * frequencies removed), first-arrival peak (earliest local maximum ≥ 50 % of the strongest
 * one within the preceding 6 ms, so a strong reflection does not replace the direct path),
 * parabolic sub-sample interpolation, and a peak-to-median quality figure.
 */
import { getFFT } from '../dsp/fft';

export const SPEED_OF_SOUND = 343;
export const CHIRP_LO_HZ = 18000;
export const CHIRP_HI_HZ = 20000;
export const CHIRP_SECONDS = 0.04;
/** A measurement is accepted only with peak / median-envelope ratio above this. */
export const MIN_QUALITY = 8;
/** Default combined self-path offset (dAA + dBB)/2 in metres; configurable. */
export const DEFAULT_SELF_OFFSET_M = 0.06;

export type ChirpKind = 'up' | 'down';

const chirpCache = new Map<string, Float32Array>();

/** Unit-amplitude linear chirp (Tukey-windowed 10 % edges) at the given rate. */
export function chirp(kind: ChirpKind, sampleRate: number, amplitude = 1): Float32Array {
  const key = `${kind}:${sampleRate}`;
  let base = chirpCache.get(key);
  if (!base) {
    const n = Math.round(CHIRP_SECONDS * sampleRate);
    base = new Float32Array(n);
    const f0 = kind === 'up' ? CHIRP_LO_HZ : CHIRP_HI_HZ;
    const f1 = kind === 'up' ? CHIRP_HI_HZ : CHIRP_LO_HZ;
    const k = (f1 - f0) / CHIRP_SECONDS;
    const edge = Math.max(1, Math.round(n * 0.1));
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      let w = 1;
      if (i < edge) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / edge);
      else if (i >= n - edge) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / edge);
      base[i] = w * Math.sin(2 * Math.PI * (f0 * t + 0.5 * k * t * t));
    }
    chirpCache.set(key, base);
  }
  if (amplitude === 1) return base;
  const out = new Float32Array(base.length);
  for (let i = 0; i < out.length; i++) out[i] = base[i] * amplitude;
  return out;
}

export interface ChirpDetection {
  /** Arrival of the chirp's first sample (fractional sample index in the analysed buffer). */
  sample: number;
  /** Peak / median envelope ratio. */
  quality: number;
  valid: boolean;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Locate a chirp in `x` (sample rate `sampleRate`). Returns the first-arrival time and a
 * quality figure; `valid` is false when nothing chirp-like is present.
 */
export function detectChirp(x: Float32Array, sampleRate: number, kind: ChirpKind, window?: { from: number; to: number }): ChirpDetection {
  const ref = chirp(kind, sampleRate);
  const n = nextPow2(x.length + ref.length);
  const fft = getFFT(n);
  const xr = new Float64Array(n), xi = new Float64Array(n);
  for (let i = 0; i < x.length; i++) xr[i] = x[i];
  const rr = new Float64Array(n), ri = new Float64Array(n);
  for (let i = 0; i < ref.length; i++) rr[i] = ref[i];
  fft.forward(xr, xi);
  fft.forward(rr, ri);
  // Correlation (X · conj R), analytic: keep positive frequencies only (×2), drop negatives.
  for (let k = 0; k < n; k++) {
    if (k === 0 || k >= n / 2) { xr[k] = 0; xi[k] = 0; continue; }
    const a = xr[k], b = xi[k], c = rr[k], d = -ri[k];
    xr[k] = 2 * (a * c - b * d);
    xi[k] = 2 * (a * d + b * c);
  }
  fft.inverse(xr, xi);
  const m = x.length; // valid lags 0..m-1 (chirp starting at that sample)
  const lo = Math.max(0, Math.floor(window?.from ?? 0));
  const hi = Math.min(m, Math.ceil(window?.to ?? m));
  if (hi - lo < 8) return { sample: 0, quality: 0, valid: false };
  const env = new Float64Array(m);
  let max = 0, imax = lo;
  for (let i = 0; i < m; i++) env[i] = Math.hypot(xr[i], xi[i]);
  for (let i = lo; i < hi; i++) if (env[i] > max) { max = env[i]; imax = i; }
  if (max <= 0) return { sample: 0, quality: 0, valid: false };
  // Median of the envelope (a sampled estimate keeps this cheap on long buffers).
  const step = Math.max(1, Math.floor((hi - lo) / 4096));
  const sample: number[] = [];
  for (let i = lo; i < hi; i += step) sample.push(env[i]);
  sample.sort((a, b) => a - b);
  const median = sample[sample.length >> 1] || 1e-12;
  // First arrival: earliest local maximum ≥ 50 % of the peak within 6 ms before it.
  let pick = imax;
  const back = Math.round(0.006 * sampleRate);
  for (let i = Math.max(1, lo, imax - back); i < imax; i++) {
    if (env[i] >= 0.5 * max && env[i] >= env[i - 1] && env[i] >= env[i + 1]) { pick = i; break; }
  }
  // Parabolic interpolation around the pick.
  let frac = 0;
  if (pick > 0 && pick < m - 1) {
    const a = env[pick - 1], b = env[pick], c = env[pick + 1];
    const den = a - 2 * b + c;
    if (den < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  }
  const quality = max / median;
  return { sample: pick + frac, quality, valid: quality >= MIN_QUALITY };
}

/** What one device measured in its own recording. */
export interface RangingCapture {
  id: number;
  sampleRate: number;
  /** Arrival (samples) of the up-chirp (initiator) and down-chirp (responder) in the capture. */
  up: ChirpDetection;
  down: ChirpDetection;
  /** Capture length (samples). */
  length: number;
  /** V29: capture-clock time (s since the microphone started) of the capture's first sample, when known. */
  startSec?: number;
}

/** Seconds between the two chirps as heard by one device (responder − initiator). */
export function captureInterval(c: RangingCapture): number | null {
  if (!c.up.valid || !c.down.valid) return null;
  const dt = (c.down.sample - c.up.sample) / c.sampleRate;
  return dt > 0 ? dt : null;
}

export interface RangeEstimate {
  /** Metres, or null when the measurement was rejected. */
  distanceM: number | null;
  /** Rough one-sigma uncertainty (m): detection resolution, clock drift and the self-offset guess. */
  uncertaintyM: number;
  reason?: string;
}

/**
 * Distance from the two devices' intervals (seconds). `selfOffsetM` = (dAA + dBB)/2.
 * Rejects negative or implausible results instead of reporting them.
 */
export function estimateDistance(intervalA: number, intervalB: number, o: { speedOfSound?: number; selfOffsetM?: number; maxRangeM?: number } = {}): RangeEstimate {
  const c = o.speedOfSound ?? SPEED_OF_SOUND;
  const off = o.selfOffsetM ?? DEFAULT_SELF_OFFSET_M;
  const d = (c / 2) * (intervalA - intervalB) + off;
  // Drift term: 100 ppm on the longer interval; resolution ~ 1/4 sample at 44.1 kHz (≈ 2 mm) and
  // the self-offset guess (±3 cm).
  const unc = Math.hypot((c / 2) * 100e-6 * Math.max(intervalA, intervalB), 0.004, 0.03);
  if (!Number.isFinite(d)) return { distanceM: null, uncertaintyM: unc, reason: 'invalid timing' };
  if (d < -0.05) return { distanceM: null, uncertaintyM: unc, reason: 'negative distance (detection error)' };
  if (d > (o.maxRangeM ?? 30)) return { distanceM: null, uncertaintyM: unc, reason: 'implausibly long distance' };
  return { distanceM: Math.max(0, d), uncertaintyM: unc };
}

/** Robust combination of repeated estimates: median, spread = median absolute deviation × 1.4826. */
export function combineEstimates(values: number[]): { median: number; spread: number; n: number } | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const med = v[v.length >> 1];
  const dev = v.map((x) => Math.abs(x - med)).sort((a, b) => a - b);
  return { median: med, spread: 1.4826 * dev[dev.length >> 1], n: v.length };
}

/** Human-readable estimate without false precision. */
export function formatDistance(d: number | null, unc: number): string {
  if (d === null) return 'Distance unavailable';
  if (unc >= 0.5 || d >= 3) {
    const lo = Math.max(0, Math.floor(d - unc)), hi = Math.ceil(d + unc);
    return lo === hi ? `About ${lo} m` : `About ${lo}–${hi} m`;
  }
  return `About ${d.toFixed(1)} m (±${Math.max(0.1, Math.round(unc * 10) / 10).toFixed(1)} m)`;
}

/**
 * Ring of recent input samples kept while ranging is available. `arm` keeps collecting for
 * `futureSec` and then hands back the last `pastSec + futureSec` seconds for analysis.
 */
export class RangingRecorder {
  private ring: Float32Array;
  private pos = 0;
  private filled = 0;
  /** Samples pushed since creation: the capture clock (V29). */
  private pushed = 0;
  private pending: { id: number; remaining: number; total: number; cb: (x: Float32Array, id: number, startSample: number) => void } | null = null;

  constructor(readonly sampleRate: number, readonly seconds = 4) {
    this.ring = new Float32Array(Math.round(sampleRate * seconds));
  }

  arm(id: number, futureSec: number, pastSec: number, cb: (x: Float32Array, id: number, startSample: number) => void): void {
    const total = Math.min(this.ring.length, Math.round((futureSec + pastSec) * this.sampleRate));
    this.pending = { id, remaining: Math.round(futureSec * this.sampleRate), total, cb };
  }

  push(x: Float32Array): void {
    const ring = this.ring;
    for (let i = 0; i < x.length; i++) {
      ring[this.pos] = x[i];
      this.pos = (this.pos + 1) % ring.length;
    }
    this.filled = Math.min(ring.length, this.filled + x.length);
    this.pushed += x.length;
    const p = this.pending;
    if (p) {
      p.remaining -= x.length;
      if (p.remaining <= 0) {
        this.pending = null;
        const start = this.startOfRecent(p.total);
        p.cb(this.recent(p.total), p.id, start);
      }
    }
  }

  /** Capture-clock sample index of the first sample `recent(n)` returns. */
  startOfRecent(n: number): number {
    return this.pushed - Math.min(n, this.filled);
  }

  recent(n: number): Float32Array {
    const m = Math.min(n, this.filled);
    const out = new Float32Array(m);
    const ring = this.ring;
    for (let i = 0; i < m; i++) out[i] = ring[(this.pos - m + i + ring.length * 2) % ring.length];
    return out;
  }
}

/** Minimum spacing between the initiator's and the responder's chirps (s). */
export const MIN_CHIRP_SPACING_S = 0.12;

/**
 * Analyse one capture for both chirps. The device's own chirp is by far the loudest in its own
 * recording and its matched-filter sidelobes leak into the detector of the other chirp, so the
 * own chirp is located first and the other is searched only where the protocol allows it:
 * the responder's down-chirp after the initiator's up-chirp, at least MIN_CHIRP_SPACING_S later.
 */
export function analyseCapture(x: Float32Array, sampleRate: number, id: number, role: 'initiator' | 'responder' = 'initiator'): RangingCapture {
  const gap = Math.round(MIN_CHIRP_SPACING_S * sampleRate);
  if (role === 'initiator') {
    const up = detectChirp(x, sampleRate, 'up');
    const down = up.valid ? detectChirp(x, sampleRate, 'down', { from: up.sample + gap, to: x.length }) : { sample: 0, quality: 0, valid: false };
    return { id, sampleRate, up, down, length: x.length };
  }
  const down = detectChirp(x, sampleRate, 'down');
  const up = down.valid ? detectChirp(x, sampleRate, 'up', { from: 0, to: down.sample - gap }) : { sample: 0, quality: 0, valid: false };
  return { id, sampleRate, up, down, length: x.length };
}

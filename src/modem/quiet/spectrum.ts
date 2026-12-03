/**
 * Digital spectrum analysis for V5 quiet transmission (diagnostics, tests, compatibility
 * tester). Everything here measures *digital samples* (dBFS), never sound pressure:
 * applied to a generated waveform it says nothing about what a speaker emits, and
 * applied to a recording it includes the microphone's and browser's response.
 */
import { getFFT } from '../../dsp/fft';

export interface SpectrumPoint {
  hz: number;
  /** Power spectral density, dB relative to digital full scale per bin (Hann window, averaged). */
  db: number;
}

export interface WaveformAnalysis {
  sampleRate: number;
  seconds: number;
  /** Peak |sample| (digital). */
  peak: number;
  peakDbfs: number;
  rms: number;
  rmsDbfs: number;
  /** Samples at or above 0.999 full scale. */
  clippedSamples: number;
  /** Fraction of total energy inside [loHz, hiHz]. */
  inBandFraction: number;
  /** Energy below `audibleLimitHz`, in dB relative to the in-band energy (more negative = cleaner). */
  audibleLeakageDb: number;
  /** Energy outside [loHz − guard, hiHz + guard], in dB relative to in-band energy. */
  outOfBandDb: number;
  /** Strongest frequency. */
  peakHz: number;
  spectrum: SpectrumPoint[];
}

export interface AnalysisOptions {
  loHz: number;
  hiHz: number;
  /** Everything below this counts as "audible-region" energy (default 16 kHz). */
  audibleLimitHz?: number;
  /** Guard around the band for the out-of-band measure (default 250 Hz). */
  guardHz?: number;
  fftSize?: number;
  /** Points in the returned display spectrum (default 256, max fftSize/2). */
  displayPoints?: number;
}

const dB = (p: number) => 10 * Math.log10(Math.max(p, 1e-30));

/** Welch power spectrum (Hann window, 50 % overlap); returns per-bin mean power. */
export function welch(x: Float32Array, fftSize = 4096): Float64Array {
  const n = fftSize;
  const fft = getFFT(n);
  const win = new Float64Array(n);
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    wsum += win[i] * win[i];
  }
  const psd = new Float64Array(n / 2 + 1);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let segments = 0;
  const hop = n / 2;
  const last = Math.max(0, x.length - n);
  for (let start = 0; start <= last; start += hop) {
    re.fill(0);
    im.fill(0);
    const m = Math.min(n, x.length - start);
    for (let i = 0; i < m; i++) re[i] = x[start + i] * win[i];
    fft.forward(re, im);
    for (let k = 0; k <= n / 2; k++) psd[k] += (re[k] * re[k] + im[k] * im[k]) / (wsum * n);
    segments++;
    if (x.length < n) break;
  }
  if (segments) for (let k = 0; k < psd.length; k++) psd[k] /= segments;
  return psd;
}

export function analyzeWaveform(x: Float32Array, sampleRate: number, o: AnalysisOptions): WaveformAnalysis {
  const fftSize = o.fftSize ?? 4096;
  const audible = o.audibleLimitHz ?? 16000;
  const guard = o.guardHz ?? 250;
  let peak = 0;
  let sq = 0;
  let clipped = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    if (a >= 0.999) clipped++;
    sq += x[i] * x[i];
  }
  const rms = Math.sqrt(sq / Math.max(1, x.length));
  const psd = welch(x, fftSize);
  const binHz = sampleRate / fftSize;
  let inBand = 0, total = 0, aud = 0, oob = 0, best = 0, bestK = 0;
  for (let k = 1; k < psd.length; k++) {
    const f = k * binHz;
    const p = psd[k];
    total += p;
    if (f >= o.loHz && f <= o.hiHz) inBand += p;
    if (f < audible) aud += p;
    if (f < o.loHz - guard || f > o.hiHz + guard) oob += p;
    if (p > best) { best = p; bestK = k; }
  }
  const points = Math.min(o.displayPoints ?? 256, psd.length - 1);
  const per = (psd.length - 1) / points;
  const spectrum: SpectrumPoint[] = [];
  for (let i = 0; i < points; i++) {
    const a = 1 + Math.floor(i * per);
    const b = Math.max(a + 1, 1 + Math.floor((i + 1) * per));
    let mx = 0;
    for (let k = a; k < b && k < psd.length; k++) mx = Math.max(mx, psd[k]);
    spectrum.push({ hz: ((a + b - 1) / 2) * binHz, db: dB(mx) });
  }
  return {
    sampleRate,
    seconds: x.length / sampleRate,
    peak,
    peakDbfs: dB(peak * peak),
    rms,
    rmsDbfs: dB(rms * rms),
    clippedSamples: clipped,
    inBandFraction: total > 0 ? inBand / total : 0,
    audibleLeakageDb: dB(aud) - dB(inBand),
    outOfBandDb: dB(oob) - dB(inBand),
    peakHz: bestK * binHz,
    spectrum,
  };
}

export interface ToneMeasurement {
  hz: number;
  /** Power at the tone (dBFS, Hann-windowed FFT bin power). */
  levelDb: number;
  /** Median power of nearby bins excluding the tone (dBFS): the local noise floor. */
  noiseDb: number;
  snrDb: number;
  /** Tone level relative to the strongest bin of the whole window (0 = it is the strongest). */
  dominanceDb: number;
  /** Fraction of the window's energy within ±3 bins of the tone (a steady test tone ≈ 1; hopping data ≪ 0.5). */
  purity: number;
  /** Frequency of the strongest bin within ±150 Hz of the expected tone. */
  detectedHz: number;
  detected: boolean;
}

/**
 * Measure a test tone in a recording: strongest bin near `hz` against the median of the
 * bins 300–1000 Hz away. `detected` requires a 10 dB margin and that the tone is the
 * dominant component of the window (within 6 dB of the strongest bin) and carries at least
 * half of its energy, so a frequency-hopping data transmission or other signals are not
 * mistaken for test tones.
 */
export function measureTone(x: Float32Array, sampleRate: number, hz: number, fftSize = 8192): ToneMeasurement {
  const n = Math.min(fftSize, 1 << Math.floor(Math.log2(Math.max(256, x.length))));
  const psd = welch(x, n);
  const binHz = sampleRate / n;
  const k0 = Math.round(hz / binHz);
  const near = Math.max(1, Math.round(150 / binHz));
  let best = 0, bestK = k0;
  for (let k = Math.max(1, k0 - near); k <= Math.min(psd.length - 1, k0 + near); k++) if (psd[k] > best) { best = psd[k]; bestK = k; }
  const lo = Math.round(300 / binHz), hi = Math.round(1000 / binHz);
  const noise: number[] = [];
  for (let d = lo; d <= hi; d++) for (const k of [k0 - d, k0 + d]) if (k > 0 && k < psd.length) noise.push(psd[k]);
  noise.sort((a, b) => a - b);
  const floor = noise.length ? noise[noise.length >> 1] : 1e-30;
  const snr = dB(best) - dB(floor);
  let peak = 0;
  for (let k = 1; k < psd.length; k++) if (psd[k] > peak) peak = psd[k];
  const dominance = dB(best) - dB(peak);
  let around = 0, total = 0;
  for (let k = 1; k < psd.length; k++) {
    total += psd[k];
    if (Math.abs(k - bestK) <= 3) around += psd[k];
  }
  const purity = total > 0 ? around / total : 0;
  return { hz, levelDb: dB(best), noiseDb: dB(floor), snrDb: snr, dominanceDb: dominance, purity, detectedHz: bestK * binHz, detected: snr >= 10 && dominance >= -6 && purity >= 0.5 };
}

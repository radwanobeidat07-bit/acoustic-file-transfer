import { getFFT } from '../../dsp/fft';
import { BOOT_FFT, BOOT_HI_BIN, BOOT_LO_BIN, pnSign, type CarrierPlan } from './params';

/** Known training value on bin k (unit-magnitude QPSK, deterministic). */
export function trainingValue(k: number, salt: number): [number, number] {
  return [pnSign(k, salt) * Math.SQRT1_2, pnSign(k, salt ^ 0x77) * Math.SQRT1_2];
}

export const SALT_PREAMBLE = 0x51c0;
export const SALT_BOOT_TRAIN = 0x7a1b;
export const SALT_PAYLOAD_TRAIN = 0x3e8d;

/**
 * Real time-domain OFDM symbol body (without CP) from values on positive bins.
 * Builds a Hermitian-symmetric spectrum (X[N−k] = conj X[k], DC and Nyquist zero)
 * so the inverse FFT is real. Output is scaled so a unit-magnitude carrier yields a
 * sinusoid of amplitude 2/N·… (absolute scale is irrelevant: bursts are normalised).
 */
export function synthesize(n: number, bins: ArrayLike<number>, re: ArrayLike<number>, im: ArrayLike<number>, out: Float64Array, outOffset: number): void {
  const R = new Float64Array(n);
  const I = new Float64Array(n);
  for (let i = 0; i < bins.length; i++) {
    const k = bins[i];
    R[k] = re[i];
    I[k] = im[i];
    R[n - k] = re[i];
    I[n - k] = -im[i];
  }
  getFFT(n).inverse(R, I);
  for (let t = 0; t < n; t++) out[outOffset + t] = R[t] * n;
}

/** Write CP + body for one symbol into `out` at `offset`; returns samples written. */
export function writeSymbol(n: number, cp: number, bins: ArrayLike<number>, re: ArrayLike<number>, im: ArrayLike<number>, out: Float64Array, offset: number): number {
  synthesize(n, bins, re, im, out, offset + cp);
  for (let t = 0; t < cp; t++) out[offset + t] = out[offset + n + t];
  return n + cp;
}

/** Preamble: BPSK on EVEN bootstrap bins only -> time signal repeats every N/2 (Schmidl–Cox). */
export function preambleSpectrum(): { bins: Int32Array; re: Float64Array; im: Float64Array } {
  const bins: number[] = [];
  for (let k = BOOT_LO_BIN + (BOOT_LO_BIN & 1); k <= BOOT_HI_BIN; k += 2) bins.push(k);
  return {
    bins: Int32Array.from(bins),
    // Scale by √2 so per-symbol energy matches symbols that use every bin.
    re: Float64Array.from(bins, (k) => pnSign(k, SALT_PREAMBLE) * Math.SQRT2),
    im: new Float64Array(bins.length),
  };
}

export function trainingSpectrum(bins: ArrayLike<number>, salt: number): { re: Float64Array; im: Float64Array } {
  const re = new Float64Array(bins.length);
  const im = new Float64Array(bins.length);
  for (let i = 0; i < bins.length; i++) [re[i], im[i]] = trainingValue(bins[i], salt);
  return { re, im };
}

let bootTrainBody: Float64Array | null = null;
/** Time-domain body of the bootstrap training symbol (matched-filter template for fine timing). */
export function bootTrainingBody(): Float64Array {
  if (!bootTrainBody) {
    const bins = Array.from({ length: BOOT_HI_BIN - BOOT_LO_BIN + 1 }, (_, i) => BOOT_LO_BIN + i);
    const t = trainingSpectrum(bins, SALT_BOOT_TRAIN);
    bootTrainBody = new Float64Array(BOOT_FFT);
    synthesize(BOOT_FFT, bins, t.re, t.im, bootTrainBody, 0);
  }
  return bootTrainBody;
}

/** Index of each bin within plan.active, for quick lookups. */
export function activeIndex(plan: CarrierPlan): Map<number, number> {
  return new Map(Array.from(plan.active, (k, i) => [k, i]));
}

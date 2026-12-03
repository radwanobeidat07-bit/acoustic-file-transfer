import type { BitsPerCarrier } from '../../dsp/constellation';
import { codedLength, type CodeRate } from '../../dsp/convolutional';
import { mulberry32 } from '../../utils/hash';

/** Internal sample rate of the OFDM modem. Other device rates are resampled to/from this. */
export const OFDM_RATE = 48000;

export interface OfdmParams {
  /** FFT size (power of two, 256–2048). */
  fftSize: number;
  /** Cyclic prefix length in samples. */
  cpLength: number;
  /** Lowest and highest subcarrier frequency (Hz) used for payload. */
  loHz: number;
  hiHz: number;
  /** Every pilotSpacing-th active bin (starting at the lowest, always including the highest) is a pilot. */
  pilotSpacing: number;
  /** Bits per data subcarrier: 1 = BPSK, 2 = QPSK, 4 = 16-QAM. */
  bitsPerCarrier: BitsPerCarrier;
  /** Inner convolutional code rate (0 = uncoded). */
  codeRate?: CodeRate;
}

export interface CarrierPlan {
  fftSize: number;
  cpLength: number;
  loBin: number;
  hiBin: number;
  pilotSpacing: number;
  bitsPerCarrier: BitsPerCarrier;
  /** All active bins (pilots + data), ascending. */
  active: Int32Array;
  pilots: Int32Array;
  /** BPSK pilot values (+1/−1), aligned with `pilots`. */
  pilotValues: Float64Array;
  data: Int32Array;
  binHz: number;
  symbolSamples: number;
  symbolsPerSecond: number;
  bitsPerSymbol: number;
  /** Raw modulation rate: data carriers × bits × OFDM symbols per second. */
  rawBitrate: number;
}

/** Deterministic ±1 sequence keyed by bin index (shared by sender and receiver). */
export function pnSign(bin: number, salt: number): number {
  const r = mulberry32((bin * 2654435761) ^ salt);
  return r() < 0.5 ? -1 : 1;
}

export function planFromBins(fftSize: number, cpLength: number, loBin: number, hiBin: number, pilotSpacing: number, bitsPerCarrier: BitsPerCarrier): CarrierPlan {
  const active: number[] = [];
  const pilots: number[] = [];
  const data: number[] = [];
  for (let k = loBin; k <= hiBin; k++) {
    active.push(k);
    if ((k - loBin) % pilotSpacing === 0 || k === hiBin) pilots.push(k);
    else data.push(k);
  }
  const symbolSamples = fftSize + cpLength;
  const symbolsPerSecond = OFDM_RATE / symbolSamples;
  const bitsPerSymbol = data.length * bitsPerCarrier;
  return {
    fftSize,
    cpLength,
    loBin,
    hiBin,
    pilotSpacing,
    bitsPerCarrier,
    active: Int32Array.from(active),
    pilots: Int32Array.from(pilots),
    pilotValues: Float64Array.from(pilots, (k) => pnSign(k, 0x5eed)),
    data: Int32Array.from(data),
    binHz: OFDM_RATE / fftSize,
    symbolSamples,
    symbolsPerSecond,
    bitsPerSymbol,
    rawBitrate: bitsPerSymbol * symbolsPerSecond,
  };
}

export function planCarriers(p: OfdmParams): CarrierPlan {
  const binHz = OFDM_RATE / p.fftSize;
  const loBin = Math.max(1, Math.ceil(p.loHz / binHz));
  const hiBin = Math.min(p.fftSize / 2 - 1, Math.floor(p.hiHz / binHz));
  return planFromBins(p.fftSize, p.cpLength, loBin, hiBin, p.pilotSpacing, p.bitsPerCarrier);
}

/** Validate a parameter set; returns human-readable problems (empty if valid). */
export function validateOfdm(p: OfdmParams): string[] {
  const errs: string[] = [];
  if (![256, 512, 1024, 2048].includes(p.fftSize)) errs.push('FFT size must be 256, 512, 1024 or 2048');
  if (!Number.isInteger(p.cpLength) || p.cpLength < 16 || p.cpLength > p.fftSize / 2) errs.push(`cyclic prefix must be 16–${p.fftSize / 2} samples`);
  if (!(p.loHz >= 300)) errs.push('lower frequency must be ≥ 300 Hz');
  if (!(p.hiHz <= 20000)) errs.push('upper frequency must be ≤ 20 kHz');
  if (!(p.hiHz - p.loHz >= 1000)) errs.push('band must be at least 1 kHz wide');
  if (!Number.isInteger(p.pilotSpacing) || p.pilotSpacing < 2 || p.pilotSpacing > 32) errs.push('pilot spacing must be 2–32');
  if (![1, 2, 4].includes(p.bitsPerCarrier)) errs.push('modulation must be BPSK, QPSK or 16-QAM');
  if (!errs.length) {
    const plan = planCarriers(p);
    if (plan.data.length < 8) errs.push('fewer than 8 data subcarriers in this band');
    if (plan.pilots.length < 3) errs.push('need at least 3 pilots');
  }
  return errs;
}

// ---------------------------------------------------------------------------------
// Bootstrap: a FIXED, conservative configuration used for the acquisition preamble,
// the bootstrap training symbol and the burst header. Every receiver knows it in
// advance, so it can decode the header (which describes the payload configuration)
// without any prior knowledge of the profile — no circular dependency.
// ---------------------------------------------------------------------------------
export const BOOT_FFT = 512;
export const BOOT_CP = 256;
/** 1.5–6 kHz: reproduced by essentially every phone and laptop speaker/microphone. */
export const BOOT_LO_BIN = 16;
export const BOOT_HI_BIN = 64;
export const BOOT_PILOT_SPACING = 4;
export const BOOT_PLAN = planFromBins(BOOT_FFT, BOOT_CP, BOOT_LO_BIN, BOOT_HI_BIN, BOOT_PILOT_SPACING, 1);
export const BOOT_SYMBOL = BOOT_FFT + BOOT_CP;
/** Burst header: 18 bytes + 8 RS parity. */
export const BURST_HEADER_BYTES = 18;
export const BURST_HEADER_PARITY = 8;
/** Header is RS-coded, then rate-1/2 convolutionally coded (soft-decision), BPSK. */
export const BOOT_HEADER_SYMBOLS = Math.ceil(codedLength((BURST_HEADER_BYTES + BURST_HEADER_PARITY) * 8, 1) / BOOT_PLAN.bitsPerSymbol);
/** Symbols before the payload section: preamble + bootstrap training + header. */
export const BOOT_SYMBOLS = 2 + BOOT_HEADER_SYMBOLS;
/** Payload channel-estimation training symbols (identical; their difference measures noise). */
export const PAYLOAD_TRAINING = 2;

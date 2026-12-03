/**
 * Link profiles: modulation parameters plus the FEC configuration. Sender and
 * receiver must use the same profile; the profile id is also carried in META so a
 * mismatch is reported.
 *
 * Modulation: tone-hopping MFSK. Symbols rotate through three disjoint tone sets
 * (symbol i uses set i % 3). Energy lingering from the previous two symbols (speaker
 * ring-down, room echo up to ~2 symbol periods) therefore falls on tones that are
 * not candidates for the current decision, which greatly reduces inter-symbol
 * interference, and it makes the early/late timing detector unambiguous.
 * Benchmarks showing why three sets were chosen over two: docs/BENCHMARKS.md.
 */
import type { FecConfig } from '../protocol/frameCodec';

export interface MfskParams {
  /** Symbols per second. */
  baud: number;
  /** Bits carried per symbol; each tone set has 2^bitsPerSymbol tones. */
  bitsPerSymbol: number;
  /**
   * Two or more disjoint tone sets in Hz, each of length 2^bitsPerSymbol. Symbol i
   * uses set i % toneSets.length, so echoes arriving up to (sets − 1) symbols late
   * land on tones that are not candidates for the current decision.
   */
  toneSets: number[][];
  /**
   * Fraction of each symbol used for detection. The detection window is aligned with
   * the *end* of the symbol so the first part, where echoes of the previous symbol are
   * strongest, is ignored.
   */
  windowFraction: number;
  /** Acquisition preamble: tone indices (within the active set) for each preamble symbol. */
  preamble: number[];
}

export interface LinkProfile {
  id: number;
  name: string;
  description: string;
  modem: MfskParams;
  fec: FecConfig;
}

export const CUSTOM_PROFILE_ID = 255;

const PREAMBLE_4 = [1, 2, 2, 0, 3, 1, 2, 0, 0, 3, 1, 1, 3, 2, 0, 3, 0, 3, 2, 2, 2, 1, 3, 0, 1, 3, 3, 0, 0, 1, 1, 2];
const PREAMBLE_8 = [5, 0, 3, 4, 4, 6, 5, 2, 2, 5, 1, 1, 6, 5, 4, 7, 7, 0, 1, 1, 0, 3, 3, 2, 4, 3, 6, 7, 7, 6, 2, 0];

const DEFAULT_FEC: FecConfig = { headerParity: 8, bodyParity: 16 };

export const PROFILES: LinkProfile[] = [
  {
    id: 1,
    name: 'Robust (4-FSK, 100 baud, 200 bit/s raw)',
    description: 'Longer symbols, tones 1.0–3.2 kHz; best for reverberant rooms, longer distances or weak speakers.',
    modem: {
      baud: 100,
      bitsPerSymbol: 2,
      toneSets: [
        [1000, 1600, 2200, 2800],
        [1200, 1800, 2400, 3000],
        [1400, 2000, 2600, 3200],
      ],
      windowFraction: 0.75,
      preamble: PREAMBLE_4,
    },
    fec: DEFAULT_FEC,
  },
  {
    id: 2,
    name: 'Standard (4-FSK, 200 baud, 400 bit/s raw)',
    description: 'Default. Tones 1.2–4.5 kHz, reproduced well by phone and laptop speakers.',
    modem: {
      baud: 200,
      bitsPerSymbol: 2,
      toneSets: [
        [1200, 2100, 3000, 3900],
        [1500, 2400, 3300, 4200],
        [1800, 2700, 3600, 4500],
      ],
      windowFraction: 0.8,
      preamble: PREAMBLE_4,
    },
    fec: DEFAULT_FEC,
  },
  {
    id: 3,
    name: 'Fast (8-FSK, 200 baud, 600 bit/s raw)',
    description: 'Three bits per symbol, 24 tones 1.0–6.75 kHz at 250 Hz spacing. Needs a quieter, closer link.',
    modem: {
      baud: 200,
      bitsPerSymbol: 3,
      toneSets: [
        [1000, 1750, 2500, 3250, 4000, 4750, 5500, 6250],
        [1250, 2000, 2750, 3500, 4250, 5000, 5750, 6500],
        [1500, 2250, 3000, 3750, 4500, 5250, 6000, 6750],
      ],
      windowFraction: 0.8,
      preamble: PREAMBLE_8,
    },
    fec: DEFAULT_FEC,
  },
];

export const DEFAULT_PROFILE_ID = 2;

export function getProfile(id: number): LinkProfile | undefined {
  return PROFILES.find((p) => p.id === id);
}

export function rawBitrate(p: MfskParams): number {
  return p.baud * p.bitsPerSymbol;
}

export function preambleFor(bitsPerSymbol: number): number[] {
  if (bitsPerSymbol === 2) return PREAMBLE_4;
  if (bitsPerSymbol === 3) return PREAMBLE_8;
  // Generic fallback: cycle through tones in a stride pattern.
  const m = 1 << bitsPerSymbol;
  return Array.from({ length: 32 }, (_, i) => (i * 5 + (i >> 2)) % m);
}

/** Validate MFSK parameters; returns a list of problems (empty if valid). */
export function validateParams(p: MfskParams, sampleRate = 48000): string[] {
  const errs: string[] = [];
  const m = 1 << p.bitsPerSymbol;
  if (!Number.isInteger(p.bitsPerSymbol) || p.bitsPerSymbol < 1 || p.bitsPerSymbol > 4) errs.push('bits per symbol must be 1–4');
  if (!(p.baud >= 10 && p.baud <= 2000)) errs.push('baud must be 10–2000');
  if (p.toneSets.length < 2 || p.toneSets.length > 6 || p.toneSets.some((s) => s.length !== m)) {
    errs.push(`need 2–6 tone sets of ${m} tones each`);
  }
  const all = p.toneSets.flat();
  if (all.some((f) => !(f > 0 && f < sampleRate / 2 - 500))) errs.push('tones must be between 0 and Nyquist − 500 Hz');
  if (new Set(all).size !== all.length) errs.push('tones must be distinct');
  if (!(p.windowFraction >= 0.4 && p.windowFraction <= 1)) errs.push('window fraction must be 0.4–1');
  if (p.preamble.length < 8 || p.preamble.some((v) => v < 0 || v >= m || !Number.isInteger(v))) errs.push('invalid preamble');
  const sorted = [...all].sort((a, b) => a - b);
  const minSpacing = Math.min(...sorted.slice(1).map((f, i) => f - sorted[i]));
  const window = p.windowFraction / p.baud;
  if (minSpacing * window < 0.9) errs.push(`tone spacing ${minSpacing.toFixed(0)} Hz is too small for a ${(window * 1000).toFixed(1)} ms window (need ≳ ${(1 / window).toFixed(0)} Hz)`);
  return errs;
}

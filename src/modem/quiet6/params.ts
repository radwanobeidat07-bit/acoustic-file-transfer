/**
 * V6 quiet modem ("Q6") parameters.
 *
 * Narrowband OFDM with differential PSK, defined at a fixed complex baseband rate so
 * that symbol timing is identical on 44.1 kHz and 48 kHz devices (the transmitter
 * synthesises directly at the device rate; the receiver's front end resamples to FB).
 *
 *   FB = 3000 Hz, FFT N = 64 → carrier spacing 46.875 Hz, useful symbol 21.33 ms
 *   cyclic prefix 16 samples (5.33 ms) → symbol period 80 samples = 26.67 ms
 *   2 ms raised-cosine overlap between symbols (spectral containment)
 *
 * Burst layout (baseband samples):  preamble = 16-sample CP + 4 × 64-sample known block
 * (90.7 ms) · header symbols (DBPSK, rate-1/2 code, CRC-8: mode + body length) · body
 * symbols (D(B/Q)PSK, convolutional code, interleaved; body ends in CRC-32).
 */
import { codedLength, type CodeRate } from '../../dsp/convolutional';

export const FB = 3000;
export const NFFT = 64;
export const CP = 16;
export const SYM = NFFT + CP;
export const CARRIER_HZ = FB / NFFT;
/** Preamble: PRE_CP + PRE_BLOCKS × NFFT samples. */
export const PRE_BLOCKS = 4;
export const PRE_CP = 16;
export const PRE_LEN = PRE_CP + PRE_BLOCKS * NFFT;
/** FFT window starts this many samples into each symbol (4 samples before the useful part: margin for timing error and early echoes). */
export const FFT_OFFSET = CP - 4;
/** Inner symbol-boundary taper (baseband samples) and burst edge ramps (seconds). */
export const TAPER = 6;
export const EDGE_IN_S = 0.004;
export const EDGE_OUT_S = 0.005;
/** Header: 24 bits (mode 3, body length 11, reserved 2, CRC-8), rate-1/2 coded → 60 bits. */
export const HEADER_BYTES = 3;
export const HEADER_CODED_BITS = codedLength(HEADER_BYTES * 8, 1);
export const MAX_BODY = 2047;
export const SCRAMBLE_Q6 = 0x51e7c0de;
export const NYQUIST_GUARD_HZ = 1000;

export interface Q6Band {
  key: 'near' | 'high' | 'compat' | 'ultra' | 'speech' | 'hf17' | 'hf16' | 'hf15';
  label: string;
  centerHz: number;
  /** Carrier indices loK..hiK (frequency = centerHz + k·CARRIER_HZ). */
  loK: number;
  hiK: number;
}

export const Q6_BANDS: Q6Band[] = [
  { key: 'near', label: '18.5–20 kHz', centerHz: 19250, loK: -16, hiK: 15 },
  { key: 'high', label: '19–20 kHz', centerHz: 19500, loK: -10, hiK: 10 },
  { key: 'compat', label: '17.5–19 kHz', centerHz: 18250, loK: -16, hiK: 15 },
  { key: 'ultra', label: '20–21 kHz (experimental)', centerHz: 20500, loK: -10, hiK: 10 },
];

/**
 * V21/V23 audible "speaker-compatible" band (2.25–3.75 kHz): the V6 modem moved into the
 * range every loudspeaker, public-address system and lossy audio codec reproduces. It is
 * clearly AUDIBLE. Deliberately not in Q6_BANDS: ordinary receivers do not listen for it
 * (speech in that range would cost CPU on false preambles); only capsule import and the
 * speaker-broadcast receiver add it.
 */
export const SPEECH_BAND: Q6Band = { key: 'speech', label: '2.25–3.75 kHz (audible, speaker-compatible)', centerHz: 3000, loK: -16, hiK: 15 };

/**
 * V9.4 high-frequency compatibility bands (EXPERIMENTAL). Candidates for devices whose speaker or
 * microphone does not pass 17.5–20 kHz. They are NOT quiet: many people, especially younger ones,
 * hear 15–18 kHz clearly. Never selected automatically and never part of Quiet Mode: a device
 * transmits on one only after the user allowed it and a diagnostic frame on it was decoded by the
 * other device (src/platform/linkProfile.ts). Deliberately not in Q6_BANDS: ordinary receivers
 * listen for them only when the user enabled one on that device.
 */
export const HF_COMPAT_BANDS: Q6Band[] = [
  { key: 'hf17', label: '16.5–18 kHz (high-frequency compatibility)', centerHz: 17250, loK: -16, hiK: 15 },
  { key: 'hf16', label: '16–17.5 kHz (high-frequency compatibility)', centerHz: 16750, loK: -16, hiK: 15 },
  { key: 'hf15', label: '15.25–16.75 kHz (high-frequency compatibility)', centerHz: 16000, loK: -16, hiK: 15 },
];

/** Every band the V6 modem can use, by key (quiet, high-frequency compatibility, audible). */
export function q6BandByKey(key: string): Q6Band | undefined {
  return [...Q6_BANDS, ...HF_COMPAT_BANDS, SPEECH_BAND].find((b) => b.key === key);
}

/** How perceptible a band is: Quiet Mode only ever uses 'quiet'. */
export type BandTier = 'quiet' | 'hf' | 'audible';
export function bandTier(b: Q6Band): BandTier {
  return b.key === 'speech' ? 'audible' : b.key === 'hf17' || b.key === 'hf16' || b.key === 'hf15' ? 'hf' : 'quiet';
}

export interface Q6Mode {
  id: number;
  label: string;
  bits: 1 | 2;
  rate: Exclude<CodeRate, 0>;
  /**
   * V9.1 long range: every coded bit is sent `rep` times. The cyclic fill and the interleaver
   * already place repeats on different carriers and symbols, and the demodulator already sums
   * their soft values (the same path that combines the header repetition), so a repeat mode
   * changes only the burst length. V8.2/V9.0 receivers reject the unknown mode id in the burst
   * header (CRC-checked) and never misdecode it.
   */
  rep?: 1 | 2 | 4;
}

/** Body modulation/coding, signalled in each burst header (receivers need no configuration). */
export const Q6_MODES: Q6Mode[] = [
  { id: 0, label: 'DBPSK, rate 1/2', bits: 1, rate: 1 },
  { id: 1, label: 'DQPSK, rate 1/2', bits: 2, rate: 1 },
  { id: 2, label: 'DQPSK, rate 2/3', bits: 2, rate: 2 },
  { id: 3, label: 'DQPSK, rate 3/4', bits: 2, rate: 3 },
  { id: 4, label: 'DBPSK, rate 1/2, 2× repetition (long range)', bits: 1, rate: 1, rep: 2 },
  { id: 5, label: 'DBPSK, rate 1/2, 4× repetition (long range)', bits: 1, rate: 1, rep: 4 },
];

export interface Q6Profile {
  id: number;
  key: string;
  name: string;
  band: Q6Band;
  /** Mode of DATA bursts. */
  mode: Q6Mode;
  /** Mode of FILE / META bursts (the critical ones: without metadata nothing can be assembled). */
  metaMode: Q6Mode;
  /** Payload bytes per DATA burst for multi-packet files. */
  packetSize: number;
  experimental?: boolean;
}

export const Q6_PROFILE_BASE_ID = 60;
const band = (k: Q6Band['key']) => Q6_BANDS.find((b) => b.key === k)!;
const mode = (i: number) => Q6_MODES[i];

export const Q6_PROFILES: Q6Profile[] = [
  { id: 60, key: 'q6-auto', name: 'V6 Automatic · 18.5–20 kHz (metadata DBPSK, data DQPSK, rate 1/2)', band: band('near'), metaMode: mode(0), mode: mode(1), packetSize: 240 },
  { id: 61, key: 'q6-robust', name: 'V6 Robust · 18.5–20 kHz · DBPSK r1/2 (reverberant or noisy rooms)', band: band('near'), metaMode: mode(0), mode: mode(0), packetSize: 160 },
  { id: 62, key: 'q6-fast', name: 'V6 Fast · 18.5–20 kHz · DQPSK r3/4 (short distance, quiet room)', band: band('near'), metaMode: mode(1), mode: mode(3), packetSize: 240 },
  { id: 63, key: 'q6-standard', name: 'V6 Standard · 18.5–20 kHz · DQPSK r1/2', band: band('near'), metaMode: mode(1), mode: mode(1), packetSize: 240 },
  { id: 64, key: 'q6-high', name: 'V6 Quieter · 19–20 kHz (metadata DBPSK, data DQPSK)', band: band('high'), metaMode: mode(0), mode: mode(1), packetSize: 200 },
  { id: 65, key: 'q6-compat', name: 'V6 Compatibility · 17.5–19 kHz (metadata DBPSK, data DQPSK)', band: band('compat'), metaMode: mode(0), mode: mode(1), packetSize: 240 },
  { id: 66, key: 'q6-ultra', name: 'V6 Ultrasonic · 20–21 kHz (experimental; metadata DBPSK, data DQPSK)', band: band('ultra'), metaMode: mode(0), mode: mode(1), packetSize: 200, experimental: true },
  // V8.1 Speed: V6 Fast with rate-2/3 data coding (physical V7.2 and V8 reports: r3/4 lost packets on the user's laptop → phone link).
  { id: 67, key: 'q6-speed', name: 'V8.1 Speed · 18.5–20 kHz · DQPSK r2/3', band: band('near'), metaMode: mode(1), mode: mode(2), packetSize: 240 },
  // V9.1 long range (V12): repetition on top of Robust; receivers need V9.1. Benchmarked in docs/bench-v9/v12-range.md.
  { id: 68, key: 'q6-range', name: 'V9.1 Long range · 18.5–20 kHz · DBPSK r1/2 ×2 (experimental; receivers need V9.1)', band: band('near'), metaMode: mode(5), mode: mode(4), packetSize: 120, experimental: true },
];
export const DEFAULT_Q6_PROFILE = Q6_PROFILES[0];

export function getQ6Profile(idOrKey: number | string): Q6Profile | undefined {
  return Q6_PROFILES.find((p) => p.id === idOrKey || p.key === idOrKey);
}

export function carrierCount(b: Q6Band): number {
  return b.hiK - b.loK + 1;
}

/** Occupied band edges (Hz), including half a carrier spacing either side. */
export function bandEdges(b: Q6Band): { lo: number; hi: number } {
  return { lo: b.centerHz + (b.loK - 0.5) * CARRIER_HZ, hi: b.centerHz + (b.hiK + 0.5) * CARRIER_HZ };
}

/** Header symbols: the coded header is repeated ≥ 2× across symbols, so one symbol lost to a click or knock does not lose the burst. */
export function headerSymbols(b: Q6Band): number {
  return Math.ceil((2 * HEADER_CODED_BITS) / carrierCount(b));
}

export function bodySymbols(b: Q6Band, m: Q6Mode, bodyBytes: number): number {
  return Math.ceil((codedLength(bodyBytes * 8, m.rate) * (m.rep ?? 1)) / (carrierCount(b) * m.bits));
}

/** Baseband samples of a burst (without the trailing edge ramp). */
export function burstBasebandLength(b: Q6Band, m: Q6Mode, bodyBytes: number): number {
  return PRE_LEN + SYM * (headerSymbols(b) + bodySymbols(b, m, bodyBytes));
}

export function burstSeconds(b: Q6Band, m: Q6Mode, bodyBytes: number): number {
  return burstBasebandLength(b, m, bodyBytes) / FB + EDGE_OUT_S;
}

export function rawBitrate(b: Q6Band, m: Q6Mode): number {
  return (carrierCount(b) * m.bits * FB) / SYM;
}

export function infoBitrate(b: Q6Band, m: Q6Mode): number {
  return (rawBitrate(b, m) * [1, 1 / 2, 2 / 3, 3 / 4, 5 / 6][m.rate]) / (m.rep ?? 1);
}

/** Problems with using a band at a sample rate (empty = usable). Never substitutes another band. */
export function validateBand(b: Q6Band, sampleRate: number): string[] {
  const e = bandEdges(b);
  const out: string[] = [];
  if (e.hi > sampleRate / 2 - NYQUIST_GUARD_HZ) out.push(`${b.label} needs a sample rate of at least ${Math.ceil(2 * (e.hi + NYQUIST_GUARD_HZ))} Hz (this device: ${sampleRate} Hz)`);
  return out;
}

/** Chirp root per band: different roots keep a band's detector from locking onto a neighbouring band's preamble where the bands overlap. */
const PRE_ROOT: Record<Q6Band['key'], number> = { near: 1, high: 2, compat: 3, ultra: 5, speech: 7, hf17: 9, hf16: 11, hf15: 13 };

/** Known preamble block: unit-magnitude carriers with quadratic (chirp) phases π·u·i²/C — low crest factor. */
export function preambleValues(b: Q6Band): { re: Float64Array; im: Float64Array } {
  const C = carrierCount(b);
  const u = PRE_ROOT[b.key];
  const re = new Float64Array(C), im = new Float64Array(C);
  for (let i = 0; i < C; i++) {
    const ph = (Math.PI * u * i * i) / C;
    re[i] = Math.cos(ph);
    im[i] = Math.sin(ph);
  }
  return { re, im };
}

/** CRC-8 (poly 0x07, init 0). */
export function crc8(data: Uint8Array, len = data.length): number {
  let c = 0;
  for (let i = 0; i < len; i++) {
    c ^= data[i];
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

export function encodeBurstHeader(modeId: number, bodyLen: number): Uint8Array {
  if (bodyLen < 1 || bodyLen > MAX_BODY) throw new Error(`burst body length ${bodyLen} out of range`);
  const v = ((modeId & 7) << 13) | (bodyLen << 2);
  const h = new Uint8Array([v >> 8, v & 0xff, 0]);
  h[2] = crc8(h, 2);
  return h;
}

export function decodeBurstHeader(h: Uint8Array): { ok: true; mode: Q6Mode; bodyLen: number } | { ok: false; reason: string } {
  if (crc8(h, 2) !== h[2]) return { ok: false, reason: 'header CRC-8 mismatch' };
  const v = (h[0] << 8) | h[1];
  const m = Q6_MODES[(v >> 13) & 7];
  const len = (v >> 2) & 0x7ff;
  if (!m) return { ok: false, reason: `unknown mode ${(v >> 13) & 7}` };
  if (v & 3) return { ok: false, reason: 'reserved header bits set' };
  if (len < 1) return { ok: false, reason: 'empty body' };
  return { ok: true, mode: m, bodyLen: len };
}

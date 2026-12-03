/**
 * V5 quiet transmission: high-frequency MFSK profiles.
 *
 * The quiet modem reuses the V1 tone-hopping MFSK modem (continuous-phase FSK, sliding
 * Goertzel detection, amplitude-independent preamble correlation, early/late timing),
 * moved into a narrow high-frequency band and shaped for low audibility:
 *   - frequency glides (raised cosine) instead of steps between symbols;
 *   - long raised-cosine fades at frame start and end;
 *   - a lead-in pilot inside the quiet band (the V1 lead-in uses an audible 500 Hz tone);
 *   - a conservative default amplitude.
 * Why MFSK rather than narrowband OFDM: docs/V5.md §4 (measured in simulation).
 *
 * Quiet profiles are NOT in the default receive set (`PROFILES`): direct audible
 * reception is unchanged, and a quiet receiver listens only for quiet profiles.
 */
import type { MfskLinkProfile, MfskParams } from '../profiles';
import { preambleFor, validateParams } from '../profiles';
import type { FecConfig } from '../../protocol/frameCodec';

export type QuietBandId = 'compat' | 'near' | 'ultra';

export interface QuietBand {
  id: QuietBandId;
  name: string;
  loHz: number;
  hiHz: number;
  note: string;
}

/** Frequency regions (brief §5). Operating points are profiles inside these regions. */
export const QUIET_BANDS: QuietBand[] = [
  { id: 'compat', name: 'Compatibility 17.5–19 kHz', loHz: 17500, hiHz: 19000, note: 'Best hardware support; audible to many younger listeners.' },
  { id: 'near', name: 'Near-ultrasonic 18.5–20 kHz', loHz: 18500, hiHz: 20000, note: 'Default. Inaudible or faint for most adults; most laptops and phones reproduce it.' },
  { id: 'ultra', name: 'Ultrasonic 20–21 kHz (experimental)', loHz: 20000, hiHz: 21000, note: 'Many speakers and microphones (and 44.1 kHz anti-aliasing filters) attenuate this strongly.' },
];

/** Minimum distance between the highest tone and the Nyquist frequency (anti-aliasing filters roll off there). */
export const NYQUIST_GUARD_HZ = 1000;

export interface QuietModemConfig {
  loHz: number;
  hiHz: number;
  baud: number;
  bitsPerSymbol: 1 | 2 | 3;
  /** Rotating tone sets (echo protection): 2 or 3. */
  sets: 2 | 3;
  windowFraction: number;
  glide: number;
  rampMs: number;
  /** Reed–Solomon parity bytes for the frame body (header parity is fixed at 8). */
  bodyParity: number;
  packetSize: number;
}

export const QUIET_PROFILE_BASE_ID = 40;
export const CUSTOM_QUIET_PROFILE_ID = 253;

export interface QuietPreset {
  id: number;
  key: string;
  name: string;
  description: string;
  band: QuietBandId;
  config: QuietModemConfig;
}

const COMMON = { windowFraction: 0.8, glide: 0.2, rampMs: 10, bodyParity: 16, packetSize: 128 } as const;

/**
 * Built-in quiet profiles, chosen from the simulated sweep in docs/V5.md §5.
 * "Robust" (default) passed every simulated channel; "Fast" uses 8-FSK on two sets.
 * Faster two-set 4-FSK (150–175 baud) failed the echo + clock-drift channel and is
 * only reachable as a custom configuration.
 */
export const QUIET_PRESETS: QuietPreset[] = [
  {
    id: QUIET_PROFILE_BASE_ID,
    key: 'near-robust',
    name: 'Quiet 18.5–20 kHz · Robust (4-FSK, 100 baud)',
    description: '12 tones 125 Hz apart in three rotating sets; 200 bit/s raw.',
    band: 'near',
    config: { ...COMMON, loHz: 18500, hiHz: 20000, baud: 100, bitsPerSymbol: 2, sets: 3 },
  },
  {
    id: QUIET_PROFILE_BASE_ID + 1,
    key: 'near-fast',
    name: 'Quiet 18.5–20 kHz · Fast (8-FSK, 90 baud)',
    description: '16 tones 94 Hz apart in two rotating sets; 270 bit/s raw; less echo protection.',
    band: 'near',
    config: { ...COMMON, loHz: 18500, hiHz: 20000, baud: 90, bitsPerSymbol: 3, sets: 2, windowFraction: 0.9, glide: 0.1 },
  },
  {
    id: QUIET_PROFILE_BASE_ID + 2,
    key: 'compat-robust',
    name: 'Quiet 17.5–19 kHz · Compatibility (4-FSK, 100 baud)',
    description: 'The Robust modem 1 kHz lower, for devices that attenuate 19–20 kHz. More likely to be audible.',
    band: 'compat',
    config: { ...COMMON, loHz: 17500, hiHz: 19000, baud: 100, bitsPerSymbol: 2, sets: 3 },
  },
  {
    id: QUIET_PROFILE_BASE_ID + 3,
    key: 'ultra-robust',
    name: 'Quiet 20–21 kHz · Ultrasonic (4-FSK, 70 baud, experimental)',
    description: '12 tones 83 Hz apart; 140 bit/s raw. Many devices cannot reproduce or capture this band.',
    band: 'ultra',
    config: { ...COMMON, loHz: 20000, hiHz: 21000, baud: 70, bitsPerSymbol: 2, sets: 3 },
  },
];

export const DEFAULT_QUIET_PRESET = QUIET_PRESETS[0];

/** Tone frequencies: K = sets·2^bits tones evenly inside [lo, hi], interleaved across sets. */
export function quietToneSets(c: Pick<QuietModemConfig, 'loHz' | 'hiHz' | 'bitsPerSymbol' | 'sets'>): number[][] {
  const m = 1 << c.bitsPerSymbol;
  const k = m * c.sets;
  const spacing = (c.hiHz - c.loHz) / k;
  const sets: number[][] = Array.from({ length: c.sets }, () => []);
  for (let j = 0; j < k; j++) sets[j % c.sets].push(Math.round((c.loHz + spacing * (j + 0.5)) * 100) / 100);
  return sets;
}

export function quietToneSpacing(c: Pick<QuietModemConfig, 'loHz' | 'hiHz' | 'bitsPerSymbol' | 'sets'>): number {
  return (c.hiHz - c.loHz) / ((1 << c.bitsPerSymbol) * c.sets);
}

export function quietModemParams(c: QuietModemConfig): MfskParams {
  return {
    baud: c.baud,
    bitsPerSymbol: c.bitsPerSymbol,
    toneSets: quietToneSets(c),
    windowFraction: c.windowFraction,
    preamble: preambleFor(c.bitsPerSymbol),
    shaping: { rampMs: c.rampMs, glide: c.glide },
  };
}

export function quietFec(c: QuietModemConfig): FecConfig {
  return { headerParity: 8, bodyParity: c.bodyParity };
}

/** Build the link profile for a quiet configuration. */
export function quietProfile(c: QuietModemConfig, id = CUSTOM_QUIET_PROFILE_ID, name = 'Quiet · custom', description = ''): MfskLinkProfile {
  return { kind: 'mfsk', id, name, description, modem: quietModemParams(c), fec: quietFec(c) };
}

export function presetProfile(p: QuietPreset): MfskLinkProfile {
  return quietProfile(p.config, p.id, p.name, p.description);
}

export const QUIET_PROFILES: MfskLinkProfile[] = QUIET_PRESETS.map(presetProfile);

export function getQuietPreset(key: string): QuietPreset | undefined {
  return QUIET_PRESETS.find((p) => p.key === key);
}

/**
 * Validate a quiet configuration against the actual sample rate. Returns problems
 * (empty = valid). Never silently moves frequencies: the caller must choose another band.
 */
export function validateQuietConfig(c: QuietModemConfig, sampleRate: number): string[] {
  const errs: string[] = [];
  const nyq = sampleRate / 2;
  if (!(c.loHz >= 15000)) errs.push('lower limit must be at least 15 kHz (quiet transmission)');
  if (!(c.hiHz > c.loHz + 400)) errs.push('band must be wider than 400 Hz');
  if (c.hiHz > nyq - NYQUIST_GUARD_HZ) errs.push(`upper limit ${(c.hiHz / 1000).toFixed(2)} kHz is too close to the Nyquist frequency at ${sampleRate} Hz (max ${((nyq - NYQUIST_GUARD_HZ) / 1000).toFixed(2)} kHz)`);
  if (![1, 2, 3].includes(c.bitsPerSymbol)) errs.push('bits per symbol must be 1, 2 or 3');
  if (![2, 3].includes(c.sets)) errs.push('tone sets must be 2 or 3');
  if (!(c.bodyParity >= 4 && c.bodyParity <= 64 && c.bodyParity % 2 === 0)) errs.push('error-correction parity must be an even number 4–64');
  if (!(c.packetSize >= 16 && c.packetSize <= 200)) errs.push('packet size must be 16–200 bytes');
  if (errs.length) return errs;
  return validateParams(quietModemParams(c), sampleRate);
}

/** Raw bitrate and the payload bitrate after framing, FEC and per-frame preamble (estimate). */
export function quietRates(c: QuietModemConfig): { raw: number; payloadEstimate: number; frameSeconds: number } {
  const raw = c.baud * c.bitsPerSymbol;
  // Frame: 32-symbol preamble + header 14 B (+8 parity) + payload (+parity) + CRC (inside the RS body).
  const frameBytes = 14 + 8 + c.packetSize + 4 + c.bodyParity;
  const symbols = 32 + Math.ceil((frameBytes * 8) / c.bitsPerSymbol);
  const frameSeconds = symbols / c.baud + 0.03;
  return { raw, payloadEstimate: (c.packetSize * 8) / frameSeconds, frameSeconds };
}

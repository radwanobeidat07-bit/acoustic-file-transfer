/**
 * V17 physical channels: frequency-division use of the V6 quiet bands.
 *
 * A logical channel (room / stream id in the APP header) says WHICH conversation a frame
 * belongs to. A physical channel says WHERE in the spectrum it is sent. Logical channels share
 * one physical channel by taking turns (listen-before-talk + bounded random back-off).
 * Physical channels that do not overlap can carry traffic at the same time.
 *
 *   index  band            occupied (Hz)        overlaps
 *   0      near (default)  18 492 – 19 992      1, 2 — the file-transfer band
 *   1      compat (A)      17 477 – 18 977      0
 *   2      high (B)        19 008 – 19 992      0
 *   3      ultra (C)       20 008 – 20 992      none  (experimental; needs a ≥ 44.1 kHz path
 *                                                     that passes 21 kHz — many do not)
 *
 * 1, 2 and 3 are mutually disjoint (guard bands of 31 Hz and 16 Hz: narrow, which is why
 * simultaneous use is verified by a rendered-waveform test rather than assumed). Narrower
 * bands carry fewer carriers: B and C have 21 carriers instead of 32, about 2/3 of the rate.
 */
import { bandEdges, bandTier, carrierCount, HF_COMPAT_BANDS, Q6_BANDS, Q6_MODES, rawBitrate, SPEECH_BAND, validateBand, type BandTier, type Q6Band, type Q6Mode } from '../modem/quiet6/params';

export interface PhysicalChannel {
  index: number;
  name: string;
  band: Q6Band;
  experimental?: boolean;
}

const band = (k: Q6Band['key']) => Q6_BANDS.find((b) => b.key === k)!;

export const PHYSICAL_CHANNELS: PhysicalChannel[] = [
  { index: 0, name: 'Main (18.5–20 kHz)', band: band('near') },
  { index: 1, name: 'Channel A (17.5–19 kHz)', band: band('compat') },
  { index: 2, name: 'Channel B (19–20 kHz)', band: band('high') },
  { index: 3, name: 'Channel C (20–21 kHz, experimental)', band: band('ultra'), experimental: true },
];

/**
 * V9.4 compatibility channels (indices 4–7). Never offered for rooms or chosen automatically: a
 * device transmits on one only through a link profile the user allowed and a diagnostic frame
 * validated (src/platform/linkProfile.ts). 4–6 are perceptible to many people; 7 is plainly audible.
 */
export const COMPAT_CHANNELS: PhysicalChannel[] = [
  { index: 4, name: 'High-frequency compatibility (16.5–18 kHz)', band: HF_COMPAT_BANDS[0], experimental: true },
  { index: 5, name: 'High-frequency compatibility (16–17.5 kHz)', band: HF_COMPAT_BANDS[1], experimental: true },
  { index: 6, name: 'High-frequency compatibility (15.25–16.75 kHz)', band: HF_COMPAT_BANDS[2], experimental: true },
  { index: 7, name: 'Audible compatibility (2.25–3.75 kHz)', band: SPEECH_BAND },
];

export function physicalChannel(i: number): PhysicalChannel {
  return PHYSICAL_CHANNELS[i] ?? COMPAT_CHANNELS[i - PHYSICAL_CHANNELS.length] ?? PHYSICAL_CHANNELS[0];
}

/** Channel index of a band key (−1: not a channel). */
export function channelOfBand(key: string): number {
  return [...PHYSICAL_CHANNELS, ...COMPAT_CHANNELS].find((c) => c.band.key === key)?.index ?? -1;
}

/** How perceptible a channel is: 'quiet' (Quiet Mode), 'hf' (may be heard), 'audible'. */
export function channelTier(i: number): BandTier {
  return bandTier(physicalChannel(i).band);
}

export function channelsOverlap(a: number, b: number): boolean {
  const ea = bandEdges(physicalChannel(a).band), eb = bandEdges(physicalChannel(b).band);
  return ea.lo < eb.hi && eb.lo < ea.hi;
}

/** Channels this device's audio path can carry at `sampleRate` (by Nyquist margin only — the speaker may still not reproduce them). */
export function usableChannels(sampleRate: number): PhysicalChannel[] {
  return PHYSICAL_CHANNELS.filter((c) => validateBand(c.band, sampleRate).length === 0);
}

export interface ChannelInfo {
  index: number;
  name: string;
  loHz: number;
  hiHz: number;
  carriers: number;
  rawBitrateByMode: Array<{ mode: string; bps: number }>;
}

export function channelInfo(c: PhysicalChannel): ChannelInfo {
  const e = bandEdges(c.band);
  return { index: c.index, name: c.name, loHz: Math.round(e.lo), hiHz: Math.round(e.hi), carriers: carrierCount(c.band), rawBitrateByMode: Q6_MODES.map((m: Q6Mode) => ({ mode: m.label, bps: Math.round(rawBitrate(c.band, m)) })) };
}

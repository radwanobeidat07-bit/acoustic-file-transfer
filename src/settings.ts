import type { BitsPerCarrier } from './dsp/constellation';
import type { CodeRate } from './dsp/convolutional';
import {
  CUSTOM_OFDM_PROFILE_ID,
  CUSTOM_PROFILE_ID,
  DEFAULT_PROFILE_ID,
  getMfskProfile,
  getProfile,
  MFSK_PROFILES,
  OFDM_BASE,
  OFDM_PROFILES,
  preambleFor,
  PROFILES,
  validateParams,
  type LinkProfile,
  type MfskLinkProfile,
  type OfdmLinkProfile,
} from './modem/profiles';
import { validateOfdm } from './modem/ofdm/params';
import type { RenderOptions } from './transfer/render';

export interface CustomModemSettings {
  baud: number;
  bitsPerSymbol: number;
  /** Comma-separated tone frequencies (Hz) for each set; set C may be empty (two sets). */
  tonesA: string;
  tonesB: string;
  tonesC: string;
  windowFraction: number;
}

export interface CustomOfdmSettings {
  fftSize: number;
  cpLength: number;
  loHz: number;
  hiHz: number;
  pilotSpacing: number;
  bitsPerCarrier: BitsPerCarrier;
  codeRate: CodeRate;
  framesPerBurst: number;
  bodyParity: number;
}

export type ListenMode = 'auto' | number;

export interface AppSettings {
  /** Profile used for sending. */
  profileId: number;
  /** What the receiver listens for: every profile ('auto') or one profile id. */
  receiveMode: ListenMode;
  custom: CustomModemSettings;
  customOfdm: CustomOfdmSettings;
  /** Packet payload for MFSK profiles. */
  packetSize: number;
  /** Packet payload for OFDM profiles. */
  ofdmPacketSize: number;
  amplitude: number;
  /** META repeat interval for MFSK profiles (OFDM profiles define their own). */
  metaInterval: number;
  compression: 'auto' | 'off';
  maxFileSizeKiB: number;
  leadInMs: number;
  gapMs: number;
  detectionThreshold: number;
}

const std = getMfskProfile(DEFAULT_PROFILE_ID)!.modem;

export const DEFAULT_SETTINGS: AppSettings = {
  profileId: DEFAULT_PROFILE_ID,
  receiveMode: 'auto',
  custom: {
    baud: std.baud,
    bitsPerSymbol: std.bitsPerSymbol,
    tonesA: std.toneSets[0].join(', '),
    tonesB: std.toneSets[1].join(', '),
    tonesC: (std.toneSets[2] ?? []).join(', '),
    windowFraction: std.windowFraction,
  },
  customOfdm: {
    ...OFDM_BASE,
    bitsPerCarrier: 2,
    codeRate: 1,
    framesPerBurst: 8,
    bodyParity: 16,
  },
  packetSize: 128,
  ofdmPacketSize: 512,
  amplitude: 0.7,
  metaInterval: 8,
  compression: 'auto',
  maxFileSizeKiB: 1024,
  leadInMs: 400,
  gapMs: 30,
  detectionThreshold: 0.5,
};

/** Frequency-band presets for OFDM experiments (prompt §18). */
export const BAND_PRESETS: Array<{ name: string; loHz: number; hiHz: number }> = [
  { name: 'Narrow compatibility 1.5–6 kHz', loHz: 1500, hiHz: 6000 },
  { name: 'Balanced 1.5–12 kHz (default)', loHz: 1500, hiHz: 12000 },
  { name: 'Extended 1–16 kHz', loHz: 1000, hiHz: 16000 },
];

const KEY = 'afx.settings.v1';

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const merged: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      custom: { ...DEFAULT_SETTINGS.custom, ...(parsed.custom ?? {}) },
      customOfdm: { ...DEFAULT_SETTINGS.customOfdm, ...(parsed.customOfdm ?? {}) },
    };
    if (merged.profileId !== CUSTOM_PROFILE_ID && merged.profileId !== CUSTOM_OFDM_PROFILE_ID && !getProfile(merged.profileId)) merged.profileId = DEFAULT_PROFILE_ID;
    return merged;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: AppSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable (private mode) — settings just won't persist */
  }
}

function parseTones(s: string): number[] {
  return s
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((v) => Number(v));
}

export type ProfileResult = { ok: true; profile: LinkProfile } | { ok: false; errors: string[] };

function customMfsk(s: AppSettings, sampleRate: number): { ok: true; profile: MfskLinkProfile } | { ok: false; errors: string[] } {
  const c = s.custom;
  const sets = [parseTones(c.tonesA), parseTones(c.tonesB), parseTones(c.tonesC)].filter((t) => t.length > 0);
  const modem = {
    baud: Number(c.baud),
    bitsPerSymbol: Number(c.bitsPerSymbol),
    toneSets: sets,
    windowFraction: Number(c.windowFraction),
    preamble: preambleFor(Number(c.bitsPerSymbol)),
  };
  const errors = validateParams(modem, sampleRate);
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    profile: {
      kind: 'mfsk',
      id: CUSTOM_PROFILE_ID,
      name: `V1 · Custom MFSK (${1 << modem.bitsPerSymbol}-FSK, ${modem.baud} baud)`,
      description: 'User-defined experimental profile',
      modem,
      fec: MFSK_PROFILES[0].fec,
    },
  };
}

function customOfdm(s: AppSettings): { ok: true; profile: OfdmLinkProfile } | { ok: false; errors: string[] } {
  const c = s.customOfdm;
  const ofdm = {
    fftSize: Number(c.fftSize),
    cpLength: Number(c.cpLength),
    loHz: Number(c.loHz),
    hiHz: Number(c.hiHz),
    pilotSpacing: Number(c.pilotSpacing),
    bitsPerCarrier: Number(c.bitsPerCarrier) as BitsPerCarrier,
    codeRate: Number(c.codeRate) as CodeRate,
  };
  const errors = validateOfdm(ofdm);
  const fpb = Number(c.framesPerBurst);
  if (!(fpb >= 1 && fpb <= 64)) errors.push('frames per burst must be 1–64');
  const bp = Number(c.bodyParity);
  if (![0, 8, 16, 24, 32].includes(bp)) errors.push('RS parity must be 0, 8, 16, 24 or 32');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    profile: {
      kind: 'ofdm',
      id: CUSTOM_OFDM_PROFILE_ID,
      name: 'V2 · Custom OFDM (experimental)',
      description: 'User-defined OFDM parameters. The receiver reads them from each burst header automatically.',
      ofdm,
      fec: { headerParity: 8, bodyParity: bp },
      framesPerBurst: fpb,
      packetSize: s.ofdmPacketSize,
      metaInterval: 32,
    },
  };
}

/** Profile used for sending. */
export function resolveProfile(s: AppSettings, sampleRate = 48000): ProfileResult {
  if (s.profileId === CUSTOM_PROFILE_ID) return customMfsk(s, sampleRate);
  if (s.profileId === CUSTOM_OFDM_PROFILE_ID) return customOfdm(s);
  return { ok: true, profile: getProfile(s.profileId) ?? getProfile(DEFAULT_PROFILE_ID)! };
}

/** Profiles the receiver listens for. */
export function listenProfiles(s: AppSettings, sampleRate = 48000): { ok: true; profiles: LinkProfile[] } | { ok: false; errors: string[] } {
  if (s.receiveMode === 'auto') {
    const list: LinkProfile[] = [...PROFILES];
    const cm = customMfsk(s, sampleRate);
    // A custom MFSK profile needs its own demodulator; custom OFDM is covered by the OFDM receiver.
    if (s.profileId === CUSTOM_PROFILE_ID && cm.ok) list.push(cm.profile);
    return { ok: true, profiles: list };
  }
  if (s.receiveMode === CUSTOM_PROFILE_ID) {
    const cm = customMfsk(s, sampleRate);
    return cm.ok ? { ok: true, profiles: [cm.profile] } : cm;
  }
  if (s.receiveMode === CUSTOM_OFDM_PROFILE_ID) return { ok: true, profiles: [OFDM_PROFILES[0]] };
  const p = getProfile(s.receiveMode);
  return p ? { ok: true, profiles: [p] } : { ok: true, profiles: [...PROFILES] };
}

export function packetSizeFor(s: AppSettings, p: LinkProfile): number {
  return p.kind === 'ofdm' ? s.ofdmPacketSize : s.packetSize;
}

export function metaIntervalFor(s: AppSettings, p: LinkProfile): number {
  return p.kind === 'ofdm' ? p.metaInterval : s.metaInterval;
}

export function renderOptions(s: AppSettings): RenderOptions {
  return { leadInMs: s.leadInMs, gapMs: s.gapMs };
}

export function maxFileSize(s: AppSettings): number {
  return Math.max(1, Math.round(s.maxFileSizeKiB * 1024));
}

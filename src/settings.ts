import { CUSTOM_PROFILE_ID, DEFAULT_PROFILE_ID, getProfile, preambleFor, PROFILES, validateParams, type LinkProfile } from './modem/profiles';
import type { RenderOptions } from './transfer/render';

export interface CustomModemSettings {
  baud: number;
  bitsPerSymbol: number;
  /** Comma-separated tone frequencies (Hz) for set A and set B. */
  tonesA: string;
  tonesB: string;
  windowFraction: number;
}

export interface AppSettings {
  profileId: number;
  custom: CustomModemSettings;
  packetSize: number;
  amplitude: number;
  metaInterval: number;
  maxFileSizeKiB: number;
  leadInMs: number;
  gapMs: number;
  detectionThreshold: number;
}

const std = getProfile(DEFAULT_PROFILE_ID)!.modem;

export const DEFAULT_SETTINGS: AppSettings = {
  profileId: DEFAULT_PROFILE_ID,
  custom: {
    baud: std.baud,
    bitsPerSymbol: std.bitsPerSymbol,
    tonesA: std.toneSets[0].join(', '),
    tonesB: std.toneSets[1].join(', '),
    windowFraction: std.windowFraction,
  },
  packetSize: 128,
  amplitude: 0.7,
  metaInterval: 8,
  maxFileSizeKiB: 1024,
  leadInMs: 400,
  gapMs: 30,
  detectionThreshold: 0.5,
};

const KEY = 'afx.settings.v1';

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return { ...DEFAULT_SETTINGS, ...parsed, custom: { ...DEFAULT_SETTINGS.custom, ...(parsed.custom ?? {}) } };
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

export function resolveProfile(s: AppSettings, sampleRate = 48000): ProfileResult {
  if (s.profileId !== CUSTOM_PROFILE_ID) {
    const p = getProfile(s.profileId) ?? getProfile(DEFAULT_PROFILE_ID)!;
    return { ok: true, profile: p };
  }
  const c = s.custom;
  const modem = {
    baud: Number(c.baud),
    bitsPerSymbol: Number(c.bitsPerSymbol),
    toneSets: [parseTones(c.tonesA), parseTones(c.tonesB)] as [number[], number[]],
    windowFraction: Number(c.windowFraction),
    preamble: preambleFor(Number(c.bitsPerSymbol)),
  };
  const errors = validateParams(modem, sampleRate);
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    profile: {
      id: CUSTOM_PROFILE_ID,
      name: `Custom (${modem.bitsPerSymbol * 1}-bit, ${modem.baud} baud)`,
      description: 'User-defined experimental profile',
      modem,
      fec: PROFILES[0].fec,
    },
  };
}

export function renderOptions(s: AppSettings): RenderOptions {
  return { leadInMs: s.leadInMs, gapMs: s.gapMs };
}

export function maxFileSize(s: AppSettings): number {
  return Math.max(1, Math.round(s.maxFileSizeKiB * 1024));
}

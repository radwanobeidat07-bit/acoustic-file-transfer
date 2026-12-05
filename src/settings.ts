import { DEFAULT_Q6_PROFILE, getQ6Profile, validateBand, type Q6Profile } from './modem/quiet6/params';
import { chooseQuietProfile, type StrategyDecision } from './v7/strategy';
import { chooseV71, type V71Decision } from './v71/strategy';
import type { ChannelObservation } from './v71/channelMemory';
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
import {
  DEFAULT_QUIET_PRESET,
  getQuietPreset,
  QUIET_PRESETS,
  presetProfile,
  quietProfile,
  quietToneSpacing,
  validateQuietConfig,
  type QuietModemConfig,
} from './modem/quiet/profiles';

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

/** Manual physical-layer override for V3 sessions (advanced engineering control). */
export type V3Manual = 'adaptive' | 'v1-standard' | 'v1-robust' | 'v2-qpsk' | 'v2-16qam';

export interface V3Settings {
  preference: 'auto' | 'reliability' | 'speed';
  manual: V3Manual;
  /** Allow the controller to change configuration during a transfer. */
  adaptive: boolean;
  experimental256: boolean;
  probe: 'auto' | 'always' | 'never';
  turnaroundMs: number;
  /** V3.1 internal transfer strategy (engineering override; 'auto' = selector decides). */
  strategy: 'auto' | 'fast' | 'light' | 'full';
  /** Protocol timing: 'v3.1' (default) or the original 'v3.0' behaviour, for comparison. */
  timing: 'v3.0' | 'v3.1' | 'v3.2';
  /** Reuse the configuration of a recent confirmed session for an immediate start. */
  reuseLink: boolean;
  /** Settings schema marker (3.1 migrated the 250 ms turnaround default to 120 ms). */
  schema?: number;
}

/** V4: nearby-device discovery and persistent sessions (optional; direct mode never needs them). */
export interface V4Settings {
  /** Feature flag: show the Nearby devices mode. Off leaves only direct Send/Receive. */
  enabled: boolean;
  /** Display name advertised to nearby devices (sanitised and length-limited when used). */
  deviceName: string;
  /** Reuse link knowledge between files of a session (engineering switch for benchmarking). */
  reuseSession: boolean;
}

/** V5: quiet (high-frequency) transmission. Independent of V3/V4; one-way Send/Receive. */
export interface V5Settings {
  /** The "Quiet transmission" toggle (Send and Receive tabs). */
  enabled: boolean;
  /** Built-in preset key, or 'custom' (advanced controls). */
  preset: string;
  custom: QuietModemConfig;
  /** Waveform peak amplitude (digital, not sound pressure). Capped at QUIET_MAX_AMPLITUDE. */
  amplitude: number;
  /** Receiver: listen for every built-in quiet profile (true) or only the selected one. */
  listenAll: boolean;
  detectionThreshold: number;
  /** Repeat the file description (META) every N packets. */
  metaInterval: number;
}

/**
 * V6: improved quiet modem (narrowband OFDM + band-isolating receiver). Shares the V5
 * "Quiet transmission" toggle and amplitude; `modem: 'v5'` restores the original V5
 * transmitter and receiver unchanged.
 */
export interface V6Settings {
  modem: 'v6' | 'v5';
  /** Q6 profile key (send). Receivers detect every V6 profile and mode automatically. */
  profile: string;
  /** V6 receiver also listens for V5 quiet transmissions. */
  listenV5: boolean;
  /** V6 receiver: 16 kHz high-pass in front of the V5 demodulators (rejects speech, music, fans). */
  v5Prefilter: boolean;
  /** Preamble acquisition threshold (normalized matched-filter correlation, 0.1–0.6). */
  threshold: number;
  /** Receiver stages (engineering). */
  blanking: boolean;
  notch: boolean;
}

/** V7: automatic receiver and lightweight strategy controller (engineering overrides). */
export interface V7Settings {
  /** Receive tab with Quiet transmission on: 'auto' = every signal type (default), 'v6' = the preserved V6 receiver only. */
  receiver: 'auto' | 'v6';
  /** Direct quiet send: false = the Speed–Automatic–Reliability preference chooses the V6 profile; true = use `v6.profile`. */
  manualProfile: boolean;
  /** V7.1: recovery packets for multi-packet quiet files (false = the V7 transmission). */
  recovery: boolean;
  /** V7.1: the quiet sender listens (microphone) for repair requests after multi-packet files. */
  senderFeedback: boolean;
  /** V7.1: the quiet receiver answers a sender that listens (a short quiet reply: done / what is missing). */
  answerRepairs: boolean;
  /** Sender coordination generation. Historical selections remain available for interoperability. */
  coordination: 'v82' | 'v81' | 'v8';
}

export const DEFAULT_V7: V7Settings = { receiver: 'auto', manualProfile: false, recovery: true, senderFeedback: true, answerRepairs: true, coordination: 'v82' };

export const DEFAULT_V6: V6Settings = { modem: 'v6', profile: 'q6-auto', listenV5: true, v5Prefilter: true, threshold: 0.2, blanking: true, notch: true };

export const QUIET_MAX_AMPLITUDE = 0.7;
export const QUIET_DEFAULT_AMPLITUDE = 0.35;

export interface AppSettings {
  /** 'v3' = bidirectional adaptive sessions (default); 'legacy' = V1/V2 one-way tools. */
  engine: 'v3' | 'legacy';
  v3: V3Settings;
  v4: V4Settings;
  v5: V5Settings;
  v6: V6Settings;
  v7: V7Settings;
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
  engine: 'v3',
  v3: { preference: 'auto', manual: 'adaptive', adaptive: true, experimental256: false, probe: 'auto', turnaroundMs: 250, strategy: 'auto', timing: 'v3.2', reuseLink: true, schema: 32 },
  v4: { enabled: true, deviceName: '', reuseSession: true },
  // V7: Quiet transmission is the preferred default for new installations.
  v5: { enabled: true, preset: DEFAULT_QUIET_PRESET.key, custom: { ...DEFAULT_QUIET_PRESET.config }, amplitude: QUIET_DEFAULT_AMPLITUDE, listenAll: true, detectionThreshold: 0.5, metaInterval: 8 },
  v6: { ...DEFAULT_V6 },
  v7: { ...DEFAULT_V7 },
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
      v3: { ...DEFAULT_SETTINGS.v3, ...(parsed.v3 ?? {}) },
      v4: { ...DEFAULT_SETTINGS.v4, ...(parsed.v4 ?? {}) },
      v5: { ...DEFAULT_SETTINGS.v5, ...(parsed.v5 ?? {}), custom: { ...DEFAULT_SETTINGS.v5.custom, ...(parsed.v5?.custom ?? {}) } },
      v6: { ...DEFAULT_V6, ...(parsed.v6 ?? {}) },
      v7: { ...DEFAULT_V7, ...(parsed.v7 ?? {}) },
    };
    if (merged.v7.receiver !== 'v6') merged.v7.receiver = 'auto';
    merged.v7.manualProfile = merged.v7.manualProfile === true;
    merged.v7.recovery = merged.v7.recovery !== false;
    merged.v7.senderFeedback = merged.v7.senderFeedback !== false;
    merged.v7.coordination = ['v8', 'v81'].includes(merged.v7.coordination) ? merged.v7.coordination : 'v82';
    merged.v7.answerRepairs = merged.v7.answerRepairs !== false;
    if (!getQ6Profile(merged.v6.profile)) merged.v6.profile = DEFAULT_V6.profile;
    if (merged.v6.modem !== 'v5') merged.v6.modem = 'v6';
    merged.v6.threshold = Math.min(0.6, Math.max(0.1, Number(merged.v6.threshold) || DEFAULT_V6.threshold));
    merged.v5.amplitude = Math.min(QUIET_MAX_AMPLITUDE, Math.max(0.02, Number(merged.v5.amplitude) || QUIET_DEFAULT_AMPLITUDE));
    // V3.0 stored the old 250 ms turnaround default: move untouched defaults to V3.1's 120 ms.
    if ((merged.v3.schema ?? 0) < 31) {
      if (merged.v3.turnaroundMs === 250) merged.v3.turnaroundMs = 120;
      merged.v3.schema = 31;
    }
    // V3.2: the 120 ms turnaround is suspected of clipping replies on real devices (browser
    // echo/noise suppression right after playback); move untouched defaults back to 250 ms
    // and move the old default protocol (v3.1) to v3.2.
    if ((merged.v3.schema ?? 0) < 32) {
      if (merged.v3.turnaroundMs === 120) merged.v3.turnaroundMs = 250;
      if (merged.v3.timing === 'v3.1') merged.v3.timing = 'v3.2';
      merged.v3.schema = 32;
    }
    // Settings saved by V1/V2 builds have no engine field: start V3 users on V3.
    if (parsed.engine !== 'v3' && parsed.engine !== 'legacy') merged.engine = 'v3';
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

/** Translate the manual override into a fixed session configuration (undefined = adaptive). */
export function v3FixedConfig(m: V3Manual): import('./protocol/adaptive/linkController').TxConfig | undefined {
  switch (m) {
    case 'v1-standard':
      return { kind: 'mfsk', profileId: 2, epoch: 0, label: 'V1 MFSK Standard (manual)', infoRate: 400 };
    case 'v1-robust':
      return { kind: 'mfsk', profileId: 1, epoch: 0, label: 'V1 MFSK Robust (manual)', infoRate: 200 };
    case 'v2-qpsk': {
      const p = OFDM_PROFILES[0];
      return { kind: 'ofdm', params: p.ofdm, framesPerBurst: p.framesPerBurst, epoch: 0, label: 'V2 OFDM-QPSK r1/2 (manual)', infoRate: 7350 };
    }
    case 'v2-16qam': {
      const p = OFDM_PROFILES[1];
      return { kind: 'ofdm', params: p.ofdm, framesPerBurst: p.framesPerBurst, epoch: 0, label: 'V2 OFDM-16QAM r1/2 (manual)', infoRate: 14700 };
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------- V5 quiet transmission
export type QuietResolution = { ok: true; profile: MfskLinkProfile; config: QuietModemConfig; label: string } | { ok: false; errors: string[] };

/** The quiet profile used for sending, validated against the actual sample rate. Never falls back to an audible profile. */
export function quietSendProfile(s: AppSettings, sampleRate = 48000): QuietResolution {
  if (s.v5.preset === 'custom') {
    const errors = validateQuietConfig(s.v5.custom, sampleRate);
    return errors.length ? { ok: false, errors } : { ok: true, profile: quietProfile(s.v5.custom), config: s.v5.custom, label: 'Custom quiet configuration' };
  }
  const p = getQuietPreset(s.v5.preset) ?? DEFAULT_QUIET_PRESET;
  const errors = validateQuietConfig(p.config, sampleRate);
  return errors.length ? { ok: false, errors } : { ok: true, profile: presetProfile(p), config: p.config, label: p.name };
}

/** Quiet profiles a receiver listens for at this sample rate (unsupported bands are skipped and reported). */
export function quietListenProfiles(s: AppSettings, sampleRate = 48000): { profiles: MfskLinkProfile[]; skipped: string[]; errors: string[] } {
  const skipped: string[] = [];
  const profiles: MfskLinkProfile[] = [];
  const selected = quietSendProfile(s, sampleRate);
  if (s.v5.listenAll) {
    for (const p of QUIET_PRESETS) {
      if (validateQuietConfig(p.config, sampleRate).length) skipped.push(p.name);
      else profiles.push(presetProfile(p));
    }
    if (s.v5.preset === 'custom' && selected.ok) profiles.push(selected.profile);
  } else if (selected.ok) profiles.push(selected.profile);
  return { profiles, skipped, errors: selected.ok || s.v5.listenAll ? [] : selected.errors };
}

/** Lead-in with the amplifier-wake pilot inside the quiet band, between two modem tones. */
export function quietRenderOptions(c: QuietModemConfig, amplitude: number): RenderOptions {
  const k = (1 << c.bitsPerSymbol) * c.sets;
  return { leadInMs: 300, gapMs: 30, pilotHz: c.loHz + quietToneSpacing(c) * (k / 2), pilotAmplitude: Math.min(0.05, amplitude * 0.15) };
}

export function quietAmplitude(s: AppSettings): number {
  return Math.min(QUIET_MAX_AMPLITUDE, Math.max(0.02, s.v5.amplitude));
}

/**
 * V7 direct quiet send: the V6 profile chosen by the lightweight strategy controller
 * (preference + file size, or the manual profile), validated at the real sample rate.
 */
export function q7SendDecision(s: AppSettings, size: number, sampleRate = 48000): { ok: true; decision: StrategyDecision } | { ok: false; errors: string[]; decision: StrategyDecision } {
  const decision = chooseQuietProfile({ size, preference: s.v3.preference, manualProfile: s.v7.manualProfile ? s.v6.profile : null });
  const errors = validateBand(decision.profile.band, sampleRate);
  return errors.length ? { ok: false, errors, decision } : { ok: true, decision };
}

/**
 * V7.1 direct quiet send: V6 profile, recovery packets and repair feedback from the
 * preference (or the manual profile), validated at the real sample rate. The band is
 * never substituted.
 */
export function q71SendDecision(s: AppSettings, size?: number, sampleRate = 48000, observation: ChannelObservation | null = null): { ok: true; decision: V71Decision } | { ok: false; errors: string[]; decision: V71Decision } {
  const decision = chooseV71({ preference: s.v3.preference, size, manualProfile: s.v7.manualProfile ? s.v6.profile : null, protection: s.v7.recovery, senderFeedback: s.v7.senderFeedback, observation, generation: s.v7.coordination });
  const errors = validateBand(decision.profile.band, sampleRate);
  return errors.length ? { ok: false, errors, decision } : { ok: true, decision };
}

/** V6 send profile (never substitutes another band: an unsupported band is an error). */
export function q6SendProfile(s: AppSettings, sampleRate = 48000): { ok: true; profile: Q6Profile } | { ok: false; errors: string[] } {
  const p = getQ6Profile(s.v6.profile) ?? DEFAULT_Q6_PROFILE;
  const errors = validateBand(p.band, sampleRate);
  return errors.length ? { ok: false, errors } : { ok: true, profile: p };
}

/**
 * V9.4 directional link profiles.
 *
 * A link has two independent directions. How THIS device transmits to a peer (band, robust mode,
 * whether its microphone is released while it plays, wake-up pilot length) is chosen from what the
 * peer actually decoded, and says nothing about how the peer transmits back. The laptop can keep
 * using 18.5–20 kHz while the phone answers on another validated profile.
 *
 * Three tiers, never mixed up in the interface:
 *   quiet    17.5–21 kHz bands. The only tier used without an explicit choice.
 *   hf       15.25–18 kHz "high-frequency compatibility". Many people hear it. Needs consent on
 *            the transmitting device.
 *   audible  2.25–3.75 kHz "audible compatibility" (short control frames). Clearly audible. Needs
 *            consent on the transmitting device, and the receiving device must listen for it.
 *
 * Nothing here raises the output level: a profile changes WHERE and HOW a frame is sent, never how
 * loud. The amplitude stays the user's setting, below the existing maximum.
 */
import { channelTier, physicalChannel } from './channels';
import type { BandTier } from '../modem/quiet6/params';

export interface TxProfile {
  /** Physical channel index (src/platform/channels.ts): 0–3 quiet, 4–6 high-frequency compatibility, 7 audible. */
  channel: number;
  robust: boolean;
  /** Release this device's microphone while it plays this frame (it cannot hear for about a second). */
  micRelease?: boolean;
  /** Wake-up pilot before the burst (ms). Absent: the default (80 ms). */
  leadMs?: number;
  /**
   * Play through the direct file player (native-rate "playback" output, src/audio/player.ts)
   * instead of the platform's 48 kHz low-latency player. Set only by a diagnostic that showed the
   * direct player gets through where the platform player does not, or by hand.
   */
  direct?: boolean;
}

/** Wake-up pilot lengths that can be selected and carried on the wire (2 bits). */
export const LEAD_OPTIONS_MS = [80, 150, 250, 300] as const;
export const DEFAULT_LEAD_MS = 80;

export type MicReleaseMode = 'auto' | 'always' | 'never';

export interface LinkPrefs {
  /** This device may TRANSMIT on the 15.25–18 kHz compatibility bands (explicit consent). */
  allowHf: boolean;
  /** This device may TRANSMIT short control frames on the audible band (explicit consent). */
  allowAudible: boolean;
  /** This device also LISTENS on the audible band (implied by allowAudible; set alone on the receiving side). */
  listenAudible: boolean;
  /**
   * Release the microphone while transmitting: 'auto' tries it as a later step when a peer does not
   * hear this device (Android only: other systems reopen the microphone unreliably without a tap),
   * 'always' uses it for every frame, 'never' disables it.
   */
  micRelease: MicReleaseMode;
  /** Wake-up pilot for APP frames (ms). */
  leadMs: number;
  /** Play every platform frame through the direct file player (see TxProfile.direct). */
  direct: boolean;
  /** Microphone to capture from (MediaDeviceInfo.deviceId); null: the system default. */
  inputDeviceId: string | null;
  /** Its label when it was chosen (shown when the device is no longer present). */
  inputLabel: string | null;
  /**
   * Profile validated for this DEVICE by a diagnostic (or the last successful exchange): used for
   * the first frame to a peer without a record of its own, and for file-completion answers.
   */
  bootstrap: (TxProfile & { at: number; source: 'diagnostic' | 'exchange' | 'manual'; peer?: string }) | null;
}

export const DEFAULT_LINK_PREFS: LinkPrefs = { allowHf: false, allowAudible: false, listenAudible: false, micRelease: 'auto', leadMs: DEFAULT_LEAD_MS, direct: false, inputDeviceId: null, inputLabel: null, bootstrap: null };

export interface LinkEnv {
  /** The microphone can be released and reopened without a user tap (Android; or forced with 'always'). */
  canRelease: boolean;
}

export function profileTier(p: TxProfile): BandTier {
  return channelTier(p.channel);
}

/** May this device transmit `p` with these preferences? Quiet always; the other tiers only after consent. */
export function profilePermitted(p: TxProfile, prefs: Pick<LinkPrefs, 'allowHf' | 'allowAudible' | 'micRelease'>): boolean {
  const tier = profileTier(p);
  if (tier === 'hf' && !prefs.allowHf) return false;
  if (tier === 'audible' && !prefs.allowAudible) return false;
  if (p.micRelease && prefs.micRelease === 'never') return false;
  return true;
}

export function sameProfile(a: TxProfile | null | undefined, b: TxProfile | null | undefined): boolean {
  if (!a || !b) return false;
  return a.channel === b.channel && a.robust === b.robust && !!a.micRelease === !!b.micRelease && !!a.direct === !!b.direct && (a.leadMs ?? DEFAULT_LEAD_MS) === (b.leadMs ?? DEFAULT_LEAD_MS);
}

export function profileKey(p: TxProfile): string {
  return `${p.channel}${p.robust ? 'r' : ''}${p.micRelease ? 'm' : ''}${p.direct ? 'd' : ''}${p.leadMs && p.leadMs !== DEFAULT_LEAD_MS ? `l${p.leadMs}` : ''}`;
}

const TIER_NAME: Record<BandTier, string> = { quiet: 'Quiet', hf: 'High-frequency compatibility', audible: 'Audible compatibility' };

export function tierName(t: BandTier): string {
  return TIER_NAME[t];
}

function bandText(channel: number): string {
  const b = physicalChannel(channel).band;
  const lo = (b.centerHz + (b.loK - 0.5) * 46.875) / 1000;
  const hi = (b.centerHz + (b.hiK + 0.5) * 46.875) / 1000;
  const f = (x: number) => String(Math.round(x * 4) / 4);
  return `${f(lo)}–${f(hi)} kHz`;
}

/** e.g. "Quiet, 17.5–19 kHz, robust, microphone released while sending". */
export function profileLabel(p: TxProfile): string {
  const parts = [TIER_NAME[profileTier(p)], bandText(p.channel), p.robust ? 'robust' : 'automatic mode'];
  if (p.micRelease) parts.push('microphone released while sending');
  if (p.leadMs && p.leadMs !== DEFAULT_LEAD_MS) parts.push(`${p.leadMs} ms wake-up`);
  if (p.direct) parts.push('direct file player');
  return parts.join(', ');
}

/**
 * Ordered candidates for frames to one peer, least intrusive first. Indices 0–2 are exactly the
 * V9.3 levels (main band automatic, main band robust, 17.5–19 kHz robust). Later entries exist
 * only where permitted: microphone-release variants of the two robust quiet profiles, then the
 * high-frequency compatibility bands, then the audible band.
 */
export function txLadder(prefs: LinkPrefs, env: LinkEnv): TxProfile[] {
  const lead = prefs.leadMs && prefs.leadMs !== DEFAULT_LEAD_MS ? { leadMs: prefs.leadMs } : {};
  const always = prefs.micRelease === 'always' && env.canRelease;
  const base = (channel: number, robust: boolean): TxProfile => ({ channel, robust, ...(always ? { micRelease: true } : {}), ...lead, ...(prefs.direct ? { direct: true } : {}) });
  const out: TxProfile[] = [base(0, false), base(0, true), base(1, true)];
  if (prefs.micRelease === 'auto' && env.canRelease) out.push({ ...base(0, true), micRelease: true }, { ...base(1, true), micRelease: true });
  if (prefs.allowHf) for (const ch of [4, 5, 6]) out.push({ ...base(ch, true), ...(prefs.micRelease === 'auto' && env.canRelease ? { micRelease: true } : {}) });
  if (prefs.allowAudible) out.push(base(7, true));
  // A profile a diagnostic validated for this device is always a candidate, whatever its band
  // (for example 19–20 kHz, which the automatic ladder does not try on its own).
  const b = prefs.bootstrap;
  if (b && profilePermitted(b, prefs) && (!b.micRelease || env.canRelease) && !out.some((x) => sameProfile(x, b))) {
    out.push({ channel: b.channel, robust: b.robust, ...(b.micRelease ? { micRelease: true } : {}), ...(b.leadMs && b.leadMs !== DEFAULT_LEAD_MS ? { leadMs: b.leadMs } : {}), ...(b.direct ? { direct: true } : {}) });
  }
  return out;
}

/** Index of `p` in the ladder, or −1. */
export function ladderIndex(ladder: TxProfile[], p: TxProfile | null | undefined): number {
  return p ? ladder.findIndex((x) => sameProfile(x, p)) : -1;
}

// ---------------------------------------------------------------------------------- wire codec

/** One byte: channel (bits 0–2) · robust (3) · micRelease (4) · lead code (5–6) · direct player (7). */
export function encodeProfile(p: TxProfile): number {
  const lead = Math.max(0, LEAD_OPTIONS_MS.indexOf((p.leadMs ?? DEFAULT_LEAD_MS) as (typeof LEAD_OPTIONS_MS)[number]));
  return (p.channel & 7) | (p.robust ? 8 : 0) | (p.micRelease ? 16 : 0) | (lead << 5) | (p.direct ? 128 : 0);
}

export function decodeProfile(b: number): TxProfile {
  const lead = LEAD_OPTIONS_MS[(b >> 5) & 3];
  return { channel: b & 7, robust: !!(b & 8), ...(b & 16 ? { micRelease: true } : {}), ...(lead !== DEFAULT_LEAD_MS ? { leadMs: lead } : {}), ...(b & 128 ? { direct: true } : {}) };
}

/**
 * What adopting a validated profile changes in the device preferences: the parts of a profile that
 * belong to this device's hardware (wake-up pilot, player, microphone release) apply to every
 * frame from now on; the band is remembered as the starting point for devices without a record.
 * Consent (allowHf, allowAudible) is never changed here.
 */
export function adoptProfile(prefs: LinkPrefs, env: LinkEnv, p: TxProfile, source: PeerLinkRecord['source'], at: number, peer?: string): LinkPrefs {
  const next: LinkPrefs = { ...prefs, leadMs: p.leadMs ?? DEFAULT_LEAD_MS, direct: !!p.direct };
  // Evidence that this device is decoded only with its microphone released, on a system where
  // release is not tried automatically: use it for every frame.
  if (p.micRelease && !(prefs.micRelease === 'auto' && env.canRelease)) next.micRelease = 'always';
  next.bootstrap = { channel: p.channel, robust: p.robust, ...(p.micRelease ? { micRelease: true } : {}), ...(p.leadMs && p.leadMs !== DEFAULT_LEAD_MS ? { leadMs: p.leadMs } : {}), ...(p.direct ? { direct: true } : {}), at, source, ...(peer ? { peer } : {}) };
  return next;
}

// ---------------------------------------------------------------------------------- persistence

export interface PeerLinkRecord {
  /** How this device transmits to the peer (validated: the peer decoded a frame sent this way). */
  tx: TxProfile;
  /** Wall-clock time of the proof (ms). */
  provenAt: number;
  source: 'exchange' | 'diagnostic' | 'manual';
  /** Channel on which this device last decoded the peer, and its SNR there (the other direction). */
  rxChannel?: number;
  rxSnrDb?: number;
  name?: string;
}

export interface LinkStore {
  load(): Record<string, PeerLinkRecord>;
  save(all: Record<string, PeerLinkRecord>): void;
}

/** A stored record is reused for this long; after that the link is searched again (hardware and rooms change). */
export const PEER_LINK_MAX_AGE_MS = 30 * 24 * 3600_000;

const PREFS_KEY = 'aft94-link';
const PEERS_KEY = 'aft94-peer-links';

function validProfile(p: unknown): p is TxProfile {
  const x = p as TxProfile | null;
  return !!x && Number.isInteger(x.channel) && x.channel >= 0 && x.channel <= 7 && typeof x.robust === 'boolean' && (x.leadMs === undefined || (LEAD_OPTIONS_MS as readonly number[]).includes(x.leadMs));
}

export function loadLinkPrefs(): LinkPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<LinkPrefs> | null;
    if (!v) return { ...DEFAULT_LINK_PREFS };
    const p: LinkPrefs = { ...DEFAULT_LINK_PREFS, ...v };
    if (!(LEAD_OPTIONS_MS as readonly number[]).includes(p.leadMs)) p.leadMs = DEFAULT_LEAD_MS;
    if (p.micRelease !== 'auto' && p.micRelease !== 'always' && p.micRelease !== 'never') p.micRelease = 'auto';
    if (p.bootstrap && !validProfile(p.bootstrap)) p.bootstrap = null;
    // A stored profile never outlives the consent it needed.
    if (p.bootstrap && !profilePermitted(p.bootstrap, p)) p.bootstrap = null;
    return p;
  } catch {
    return { ...DEFAULT_LINK_PREFS };
  }
}

export function saveLinkPrefs(p: LinkPrefs): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch { /* storage unavailable */ }
}

export function localLinkStore(): LinkStore {
  return {
    load: () => {
      try {
        const v = JSON.parse(localStorage.getItem(PEERS_KEY) ?? '{}') as Record<string, PeerLinkRecord>;
        const out: Record<string, PeerLinkRecord> = {};
        for (const [k, r] of Object.entries(v ?? {})) if (r && validProfile(r.tx) && typeof r.provenAt === 'number') out[k] = r;
        return out;
      } catch {
        return {};
      }
    },
    save: (all) => {
      try { localStorage.setItem(PEERS_KEY, JSON.stringify(all)); } catch { /* storage unavailable */ }
    },
  };
}

export function memoryLinkStore(initial: Record<string, PeerLinkRecord> = {}): LinkStore & { data: Record<string, PeerLinkRecord> } {
  const s = { data: { ...initial }, load: () => ({ ...s.data }), save: (all: Record<string, PeerLinkRecord>) => { s.data = { ...all }; } };
  return s;
}

/**
 * V9.4 transmit test: the fixed sequence one device plays so that another device, in receive-only
 * mode, can say exactly which kind of transmission gets through. No return link is used.
 *
 * Two phases, told apart by the receiver without any synchronisation:
 *   microphone open      tone set B, then test frames flagged MicOpen
 *   microphone released  tone set A, then test frames without the flag, then a real direct quiet file
 * Every test frame carries its own condition (band, wake-up pilot, player, microphone state), so a
 * receiver that decodes ONE frame knows what the whole run contained.
 *
 * This file is pure (no audio): the runtime plays the plan, the tests check it.
 */
import { DiagFlag, type DiagFrame } from '../platform/payloads';
import { channelTier, physicalChannel } from '../platform/channels';
import { decodeProfile, DEFAULT_LEAD_MS, type TxProfile } from '../platform/linkProfile';
import { validateBand } from '../modem/quiet6/params';

export interface DiagCondition {
  channel: number;
  leadMs: number;
  /** The sender's microphone was open while it played. */
  micOpen: boolean;
  /** Played through the direct file player instead of the platform player. */
  direct: boolean;
}

/** Each condition is sent this many times; "reliable" means every copy was decoded. */
export const DIAG_COPIES = 2;
/** Phase ids carried in DiagFrame.step. */
export const DIAG_PHASE_OPEN = 1;
export const DIAG_PHASE_RELEASED = 2;
/** A self-test frame (a device listening to itself): never part of another device's receive test. */
export const DIAG_PHASE_SELF = 3;

export const QUIET_TEST_CHANNELS = [0, 1, 2, 3];
export const HF_TEST_CHANNELS = [4, 5, 6];
export const AUDIBLE_TEST_CHANNEL = 7;

export interface DiagConsent {
  hf: boolean;
  audible: boolean;
}

export function conditionKey(c: DiagCondition): string {
  return `${c.channel}:${c.leadMs}:${c.micOpen ? 1 : 0}:${c.direct ? 1 : 0}`;
}

/** Channels a run uses: every quiet band, then the other tiers only with consent; only bands the output rate can produce. */
export function testChannels(consent: DiagConsent, sampleRate = 48000): number[] {
  const all = [...QUIET_TEST_CHANNELS, ...(consent.hf ? HF_TEST_CHANNELS : []), ...(consent.audible ? [AUDIBLE_TEST_CHANNEL] : [])];
  return all.filter((ch) => validateBand(physicalChannel(ch).band, sampleRate).length === 0);
}

/**
 * The conditions of one phase, in the order they are played.
 *   every channel × wake-up 80 ms and 300 ms            (which band, and whether the speaker needs waking)
 *   main band × 150 ms and 250 ms (released phase only)  (the shortest reliable wake-up)
 *   main band through the direct file player             (platform player versus direct sender)
 */
export function phaseConditions(micOpen: boolean, consent: DiagConsent, sampleRate = 48000): DiagCondition[] {
  const chans = testChannels(consent, sampleRate);
  const out: DiagCondition[] = [];
  for (const leadMs of [80, 300]) for (const channel of chans) out.push({ channel, leadMs, micOpen, direct: false });
  if (!micOpen && chans.includes(0)) for (const leadMs of [150, 250]) out.push({ channel: 0, leadMs, micOpen, direct: false });
  if (chans.includes(0)) out.push({ channel: 0, leadMs: 80, micOpen, direct: true });
  return out;
}

/** Every condition of a run (what a receiver should expect once it knows the consent flags). */
export function runConditions(consent: DiagConsent, sampleRate = 48000): DiagCondition[] {
  return [...phaseConditions(true, consent, sampleRate), ...phaseConditions(false, consent, sampleRate)];
}

/** How a condition is transmitted (the phase handles the microphone; the profile carries the rest). */
export function conditionProfile(c: DiagCondition): TxProfile {
  return { channel: c.channel, robust: true, ...(c.leadMs !== DEFAULT_LEAD_MS ? { leadMs: c.leadMs } : {}), ...(c.direct ? { direct: true } : {}) };
}

export function conditionFlags(c: DiagCondition, consent: DiagConsent, first = false): number {
  return (c.micOpen ? DiagFlag.MicOpen : 0) | (c.direct ? DiagFlag.DirectPlayer : 0) | (first ? DiagFlag.FirstAfterMicStart : 0) | (consent.hf ? DiagFlag.HfConsent : 0) | (consent.audible ? DiagFlag.AudibleConsent : 0);
}

/** The condition a decoded test frame was sent under (from the frame itself). */
export function conditionOfFrame(d: Pick<DiagFrame, 'profile' | 'flags'>): DiagCondition {
  const p = decodeProfile(d.profile);
  return { channel: p.channel, leadMs: p.leadMs ?? DEFAULT_LEAD_MS, micOpen: !!(d.flags & DiagFlag.MicOpen), direct: !!(d.flags & DiagFlag.DirectPlayer) };
}

export function consentOfFrame(d: Pick<DiagFrame, 'flags'>): DiagConsent {
  return { hf: !!(d.flags & DiagFlag.HfConsent), audible: !!(d.flags & DiagFlag.AudibleConsent) };
}

const TIER_SHORT = { quiet: 'quiet', hf: 'high-frequency', audible: 'audible' } as const;

export function channelText(channel: number): string {
  const b = physicalChannel(channel).band;
  const lo = (b.centerHz + (b.loK - 0.5) * 46.875) / 1000;
  const hi = (b.centerHz + (b.hiK + 0.5) * 46.875) / 1000;
  const f = (x: number) => String(Math.round(x * 4) / 4);
  return `${f(lo)}–${f(hi)} kHz (${TIER_SHORT[channelTier(channel)]})`;
}

export function conditionLabel(c: DiagCondition): string {
  return `${channelText(c.channel)}, ${c.leadMs} ms wake-up, microphone ${c.micOpen ? 'open' : 'released'}${c.direct ? ', direct file player' : ''}`;
}

// ---------------------------------------------------------------------------------- direct file

/** Name prefix of the small real file sent through the direct sender at the end of a run. */
export const DIAG_FILE_PREFIX = 'aft-link-test-';
export const DIAG_FILE_BYTES = 96;

/** Deterministic contents: a receiver verifies them byte for byte (on top of the transfer's SHA-256). */
export function diagFileBytes(run: number): Uint8Array {
  const out = new Uint8Array(DIAG_FILE_BYTES);
  let x = (((run & 0xffff) + 1) * 0x9e3779b1) >>> 0;
  for (let i = 0; i < out.length; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out[i] = x & 255;
  }
  return out;
}

export function diagFileName(run: number): string {
  return `${DIAG_FILE_PREFIX}${(run & 0xffff).toString(16).padStart(4, '0')}.bin`;
}

/** null: not a diagnostic file. Otherwise whether its contents are exactly the expected ones. */
export function checkDiagFile(name: string, bytes: Uint8Array): { run: number; intact: boolean } | null {
  const m = /^aft-link-test-([0-9a-f]{4})\.bin$/.exec(name);
  if (!m) return null;
  const run = parseInt(m[1], 16);
  const want = diagFileBytes(run);
  return { run, intact: bytes.length === want.length && bytes.every((b, i) => b === want[i]) };
}

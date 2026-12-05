/**
 * V7.1 transmission strategy for direct quiet transfers.
 *
 * Small files (one FILE burst) keep the V6 path exactly — no recovery layer, no
 * microphone on the sender, no extra burst — except in Reliability, which sends the
 * FILE burst twice (a second chance against an impulse or a fade; the receiver keeps
 * the first copy that verifies). Every preference sends a file of ≤ 240 B with V6
 * Automatic: its single FILE burst is already in the most robust mode (DBPSK r½).
 * V7 Reliability used V6 Robust, whose 160-byte packets split a 161–240-byte file into
 * several packets: twice the air time and, measured (benchmark B6 before this change),
 * no more reliable than the single burst.
 *
 * Multi-packet files get, per preference (chosen from the V7.1 simulations, docs/V7.1.md):
 *   Speed       V6 Fast (data DQPSK r¾), ≈ 12.5 % recovery packets (at least 1)
 *   Automatic   V6 Automatic (data DQPSK r½), ≈ 25 % recovery packets (at least 2)
 *   Reliability V6 Robust (DBPSK r½ everywhere, 160-byte packets), ≈ 35 % (at least 2)
 * and, when the sender may use its microphone, the hybrid repair loop (TRAILER → NEED /
 * DONE → only the missing amount of NEW recovery packets).
 *
 * Why Speed keeps r¾: with repair on request, a 4 KiB transfer is confirmed in 30 s on a
 * clean channel (Automatic modes + 12.5 %: 43 s; Automatic: 47 s) and is still the fastest
 * at a fading 11 dB; below that Automatic is faster and far more reliable (fading 9 dB:
 * 5/8 vs 8/8). Speed is the fast choice for a good channel, not a free lunch.
 * Automatic keeps 25 % proactive recovery because the sender may be unable to listen
 * (microphone denied or feedback off): one-way, that margin is the only protection.
 *
 * V7.2 keeps these first-pass choices (Reliability exactly as in V7.1) and changes what
 * happens after the first pass (src/v71/repairSender.ts): recovery rounds climb a
 * modulation ladder chosen from the measured loss (Speed: r¾ → DQPSK r½ → DBPSK r½), so a
 * Speed transfer on a channel where r¾ fails converges on what works instead of repeating
 * it. See docs/V7.2.md.
 */
import { getQ6Profile, type Q6Profile } from '../modem/quiet6/params';
import type { Q6Protection } from '../modem/quiet6/plan';
import { SINGLE_BURST_BYTES, type Preference } from '../v7/strategy';
import { automaticShouldStartRobust, OBSERVATION_MAX_AGE_MS, type ChannelObservation } from './channelMemory';

export interface V71Decision {
  profile: Q6Profile;
  /** Erasure protection, applied only if the file needs several packets (null: the V6 plan). */
  protection: Q6Protection | null;
  /** Copies of the FILE burst, applied only to a one-burst file. */
  repeatSingle: number;
  /** The sender listens for repair requests after each pass (multi-packet files only). */
  feedback: boolean;
  reason: string;
  packetSizeForPayload?: (payloadBytes: number) => number;
}

export interface V71Input {
  preference: Preference;
  /** Original file size (bytes), if known: Speed sends one-burst files with V6 Automatic. */
  size?: number;
  /** Manual V6 profile key (advanced settings) or null. */
  manualProfile?: string | null;
  /** V7.1 recovery layer enabled (advanced setting; off = V7 behaviour). */
  protection: boolean;
  /** The sender may open its microphone to hear repair requests. */
  senderFeedback: boolean;
  /** V7.2: recent first-pass loss on this channel (channelMemory), for Automatic. */
  observation?: ChannelObservation | null;
  /** V8.1 (default): Speed's multi-packet files use DQPSK r⅔ ('q6-speed'); 'v8' = DQPSK r¾ ('q6-fast'). */
  generation?: 'v82' | 'v81' | 'v8';
}

const AUTO = getQ6Profile('q6-auto')!;
const FAST = getQ6Profile('q6-fast')!;
const ROBUST = getQ6Profile('q6-robust')!;
const SPEED81 = getQ6Profile('q6-speed')!;

export const V71_PROTECTION: Record<Preference, Q6Protection> = {
  speed: { ratio: 0.125, min: 1, groupMax: 32 },
  auto: { ratio: 0.25, min: 2, groupMax: 32 },
  reliability: { ratio: 0.35, min: 2, groupMax: 32 },
};

export function chooseV71(i: V71Input): V71Decision {
  const manual = i.manualProfile ? getQ6Profile(i.manualProfile) : undefined;
  const oneBurst = i.size !== undefined && i.size <= SINGLE_BURST_BYTES;
  // One-burst files: every preference sends the same V6 FILE burst (metadata mode,
  // DBPSK r½) with V6 Automatic — Robust's 160-byte packets would split a 161–240-byte
  // file into several packets, slower and (measured) no more reliable than that burst.
  // V7.2: Automatic adapts its starting configuration to evidence from the last transfer.
  const adapt = !manual && !oneBurst && i.preference === 'auto' && automaticShouldStartRobust(i.observation ?? null);
  const last = i.observation;
  const recentSpeedLoss = i.generation === 'v82' && last?.modeId === SPEED81.mode.id &&
    last.loss > 0.15 && performance.now() - last.t <= OBSERVATION_MAX_AGE_MS;
  const speed = i.generation === 'v8' ? FAST : recentSpeedLoss ? AUTO : SPEED81;
  const profile = manual ?? (oneBurst ? AUTO : i.preference === 'reliability' || adapt ? ROBUST : i.preference === 'speed' ? speed : AUTO);
  const why = adapt
    ? `Automatic: V6 Robust (DBPSK r½) — the last transfer lost ${Math.round((i.observation?.loss ?? 0) * 100)} % of its first pass on this channel`
    : manual
    ? 'manual V6 profile (advanced settings)'
    : i.preference === 'reliability'
      ? oneBurst ? 'Reliability: one-burst file (DBPSK r½), sent twice' : 'Reliability: V6 Robust (DBPSK r½)'
      : i.preference === 'speed'
        ? recentSpeedLoss && !oneBurst ? 'Speed: rate 1/2 after measured loss in rate 2/3' : oneBurst ? 'Speed: one-burst file — the proven V6 fast path' : `Speed: faster data coding (${speed === FAST ? 'r¾' : 'r⅔'}), light recovery`
        : 'Automatic: V6 default configuration';
  if (!i.protection) return { profile, protection: null, repeatSingle: 1, feedback: false, reason: `${why}; recovery layer off (V7 behaviour)` };
  const protection = V71_PROTECTION[i.preference];
  // Small multi-packet payloads use the 192-byte candidate. Keep the existing FILE
  // cutoff and large-file setting, for which the screening did not favor 192 bytes.
  const packetSizeForPayload = i.generation === 'v82' && !manual && profile === SPEED81
    ? (bytes: number) => bytes > SPEED81.packetSize && bytes <= 1200 ? 192 : SPEED81.packetSize
    : undefined;
  return {
    profile,
    protection,
    packetSizeForPayload,
    repeatSingle: i.preference === 'reliability' ? 2 : 1,
    feedback: i.senderFeedback,
    reason: `${why}; files of several packets: recovery packets ≈ ${Math.round(protection.ratio * 100)} % (at least ${protection.min})${i.senderFeedback ? ', then repair on request' : ', one-way'}`,
  };
}

/** What a plan built from a decision actually sends (for the UI). */
export function describePlan(d: V71Decision, plan: { single: boolean; packetCount: number; repairCount: number; repeatSingle: number }): string {
  if (plan.single) return plan.repeatSingle > 1 ? `one burst, sent ${plan.repeatSingle}× (Reliability)` : 'one burst — the unchanged V6 fast path';
  if (!plan.repairCount) return `${plan.packetCount} packets, no recovery packets (V7 behaviour)`;
  return `${plan.packetCount} file packets + ${plan.repairCount} recovery packets${d.feedback ? ', then repair on request' : ''}`;
}

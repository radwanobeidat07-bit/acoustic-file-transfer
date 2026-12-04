/**
 * V7 lightweight transmission controller.
 *
 * Chooses the V6 quiet profile for a transfer from information that is already
 * available — file size, the Speed–Automatic–Reliability preference, an optional manual
 * override and (connected sessions only) evidence from earlier files of the session.
 * It never starts a calibration, negotiation or any other acoustic exchange: the
 * decision is a pure function that runs in microseconds, and the chosen profile is then
 * handed unchanged to the V6 sender (Q6Plan + renderQ6).
 *
 * What the preference really changes (only measurable, implemented differences):
 *  - Automatic: V6 Automatic (18.5–20 kHz, metadata DBPSK, data DQPSK r½) — the
 *    configuration of the physical V6 result, for every file size.
 *  - Speed: a file that fits one burst (≤ 240 B) also uses V6 Automatic, because the
 *    single FILE burst is the proven fast path and a faster metadata mode would trade the
 *    robustness of the only burst for a few hundred milliseconds. Multi-burst files
 *    use V6 Fast (data DQPSK r¾: ~1.5× the data rate of Automatic, less margin).
 *  - Reliability: V6 Robust (DBPSK r½ for everything, smaller packets).
 *  - Connected sessions: if the previous file of the session needed more than 20 % of its
 *    packets again, the next file uses V6 Robust; Speed only moves to V6 Fast after a
 *    clean previous file (no repeated packets).
 * Audible profiles are never chosen here: Quiet Mode never falls back to audible sound.
 */
import { getQ6Profile, type Q6Profile } from '../modem/quiet6/params';

export type Preference = 'speed' | 'auto' | 'reliability';

export interface SessionEvidence {
  /** Fraction of the previous file's packets that had to be sent again (0 = clean). */
  lastLossRate: number;
  /** The previous file failed or was interrupted. */
  lastFailed: boolean;
}

export interface StrategyInput {
  /** Original file size in bytes (compression only shrinks it). */
  size: number;
  preference: Preference;
  /** Manual V6 profile key (advanced settings), or null for the slider's choice. */
  manualProfile?: string | null;
  session?: SessionEvidence | null;
}

export interface StrategyDecision {
  profile: Q6Profile;
  reason: string;
  /** True when the decision is exactly the V6 default path (identical waveform to V6). */
  v6Default: boolean;
}

const AUTO = getQ6Profile('q6-auto')!;
const FAST = getQ6Profile('q6-fast')!;
const ROBUST = getQ6Profile('q6-robust')!;

/** Files up to this size travel as a single V6 FILE burst with every profile used here. */
export const SINGLE_BURST_BYTES = Math.min(AUTO.packetSize, FAST.packetSize);

export function chooseQuietProfile(i: StrategyInput): StrategyDecision {
  const d = (profile: Q6Profile, reason: string): StrategyDecision => ({ profile, reason, v6Default: profile.key === AUTO.key });
  if (i.manualProfile) {
    const p = getQ6Profile(i.manualProfile);
    if (p) return d(p, 'manual V6 profile (advanced settings)');
  }
  const s = i.session;
  if (s && (s.lastFailed || s.lastLossRate > 0.2)) return d(ROBUST, `previous file in this session ${s.lastFailed ? 'failed' : `needed ${Math.round(s.lastLossRate * 100)} % of its packets again`}`);
  if (i.preference === 'reliability') return d(ROBUST, 'Reliability: most robust V6 mode');
  if (i.preference === 'speed') {
    if (i.size <= SINGLE_BURST_BYTES) return d(AUTO, 'Speed: one-burst file — the proven V6 fast path');
    if (s && s.lastLossRate > 0) return d(AUTO, 'Speed: previous file needed repeats — keeping the V6 default');
    return d(FAST, 'Speed: multi-burst file — faster data coding');
  }
  return d(AUTO, 'Automatic: V6 default configuration');
}

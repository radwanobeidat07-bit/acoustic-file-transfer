/**
 * V7.2 channel memory (this page session only, in memory, never stored): the first-pass loss
 * the sender measured on its last protected transfer (from the receiver's NEED, or 0 when the
 * receiver answered DONE to the first pass). It is evidence about the current pair of devices
 * and room, used without any calibration exchange:
 *
 *  - Automatic starts the next transfer in the Reliability profile (DBPSK r½, V6 Robust)
 *    when the last first pass in DQPSK r½ lost more than 30 % of its packets, or the last
 *    first pass in DQPSK r¾ (Speed) lost more than 90 % (V7.2 simulations: where r¾ loses
 *    ~90 %, DQPSK r½ still loses ~50 %);
 *  - Speed keeps its fast first pass (the user chose it) but the sender suggests Automatic
 *    after a first pass that lost more than half of its packets.
 *
 * Observations expire after 10 minutes (devices and rooms change). A DBPSK first pass gives
 * no reason to change anything.
 */
export interface ChannelObservation {
  /** performance.now() of the observation. */
  t: number;
  /** Q6 mode id of the first pass's data. */
  modeId: number;
  /** First-pass packet loss (0..1). */
  loss: number;
}

export const OBSERVATION_MAX_AGE_MS = 10 * 60 * 1000;
let last: ChannelObservation | null = null;

export function noteFirstPass(o: ChannelObservation): void {
  last = o;
}

export function recentObservation(now: number): ChannelObservation | null {
  return last && now - last.t <= OBSERVATION_MAX_AGE_MS && now >= last.t ? last : null;
}

export function clearChannelMemory(): void {
  last = null;
}

/** Automatic: start in the Reliability profile? */
export function automaticShouldStartRobust(o: ChannelObservation | null): boolean {
  if (!o) return false;
  if (o.modeId === 1 || o.modeId === 2) return o.loss > 0.3;
  if (o.modeId === 3) return o.loss > 0.9;
  return false;
}

/** Speed: suggest Automatic? */
export function speedShouldSuggestAutomatic(o: ChannelObservation | null): boolean {
  return !!o && o.modeId === 3 && o.loss > 0.5;
}

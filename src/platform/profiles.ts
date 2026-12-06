/**
 * V27 learned link profiles (persistent, local, per direction).
 *
 * The V7.2/V8.2 channel memory keeps the last first-pass loss for 10 minutes in memory. This
 * store keeps a decaying history per (peer, modulation mode) on the SENDING device, so a
 * known pair of devices starts with what worked last time instead of re-discovering it:
 *
 *   peer   = the paired device id when the file is encrypted for it, otherwise 'any' (a plain
 *            quiet transfer is a broadcast: the sender does not know who listens)
 *   record = exponentially weighted first-pass loss, confirmed / unconfirmed counts, last
 *            duration, last update
 *
 * Direction is implicit: each device stores what IT measured while sending, so laptop→phone
 * and phone→laptop are separate profiles on separate devices. Evidence older than 14 days is
 * ignored and weights decay with a 2-day half-life (rooms, positions and volumes change).
 * Nothing is fingerprinted: only the mode id, loss figures and timestamps are kept.
 *
 * The store produces a ChannelObservation for the UNCHANGED V7.2/V8.2 decision rules
 * (automaticShouldStartRobust, Speed's rate-1/2 fallback); it never chooses an unvalidated
 * configuration and never changes band or switches to audible sound.
 */
import type { ChannelObservation } from '../v71/channelMemory';

export interface ModeRecord {
  lossEwma: number;
  /** Sum of decayed weights behind lossEwma. */
  weight: number;
  observations: number;
  confirmed: number;
  unconfirmed: number;
  lastDurationMs: number | null;
  updatedAt: number;
}

export type ProfileStore = Record<string, Record<number, ModeRecord>>;

const KEY = 'aft9-link-profiles';
export const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
export const HALF_LIFE_MS = 2 * 24 * 3600 * 1000;
export const MIN_WEIGHT = 0.75;

export interface KV {
  get(): string | null;
  set(v: string): void;
  remove(): void;
}

const localKV: KV = {
  get: () => { try { return localStorage.getItem(KEY); } catch { return null; } },
  set: (v) => { try { localStorage.setItem(KEY, v); } catch { /* quota or private mode */ } },
  remove: () => { try { localStorage.removeItem(KEY); } catch { /* ignore */ } },
};

export function loadProfiles(kv: KV = localKV): ProfileStore {
  try {
    const s = JSON.parse(kv.get() ?? '{}');
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

function decay(r: ModeRecord, now: number): number {
  return r.weight * Math.pow(0.5, Math.max(0, now - r.updatedAt) / HALF_LIFE_MS);
}

export interface Outcome {
  peer: string;
  modeId: number;
  /** First-pass loss 0..1 from the receiver's answer, or null when unknown (no answer). */
  firstPassLoss: number | null;
  result: 'confirmed' | 'unconfirmed';
  durationMs: number | null;
  now: number;
}

export function recordOutcome(o: Outcome, kv: KV = localKV): ProfileStore {
  const s = loadProfiles(kv);
  const peer = (s[o.peer] ??= {});
  const r: ModeRecord = peer[o.modeId] ?? { lossEwma: 0, weight: 0, observations: 0, confirmed: 0, unconfirmed: 0, lastDurationMs: null, updatedAt: o.now };
  if (o.firstPassLoss !== null && Number.isFinite(o.firstPassLoss)) {
    const w = decay(r, o.now);
    r.lossEwma = (r.lossEwma * w + Math.max(0, Math.min(1, o.firstPassLoss))) / (w + 1);
    r.weight = w + 1;
    r.observations++;
  }
  if (o.result === 'confirmed') r.confirmed++; else r.unconfirmed++;
  r.lastDurationMs = o.durationMs;
  r.updatedAt = o.now;
  peer[o.modeId] = r;
  // Bound the store: at most 32 peers, oldest dropped.
  const peers = Object.entries(s);
  if (peers.length > 32) {
    peers.sort((a, b) => Math.max(...Object.values(b[1]).map((x) => x.updatedAt)) - Math.max(...Object.values(a[1]).map((x) => x.updatedAt)));
    for (const [k] of peers.slice(32)) delete s[k];
  }
  kv.set(JSON.stringify(s));
  return s;
}

/**
 * Most informative recent evidence for `peer` as a ChannelObservation (for the existing
 * decision rules), or null when there is not enough recent evidence.
 * `t` is expressed on the performance.now() clock the rules expect (`perfNow`).
 */
export function learnedObservation(peer: string, now: number, perfNow: number, kv: KV = localKV): (ChannelObservation & { weight: number; observations: number }) | null {
  const recs = loadProfiles(kv)[peer];
  if (!recs) return null;
  let best: { modeId: number; r: ModeRecord; w: number } | null = null;
  for (const [mode, r] of Object.entries(recs)) {
    if (now - r.updatedAt > MAX_AGE_MS || r.observations < 1) continue;
    const w = decay(r, now);
    if (w < MIN_WEIGHT) continue;
    if (!best || r.updatedAt > best.r.updatedAt) best = { modeId: Number(mode), r, w };
  }
  if (!best) return null;
  return { t: perfNow, modeId: best.modeId, loss: best.r.lossEwma, weight: best.w, observations: best.r.observations };
}

export function clearProfiles(kv: KV = localKV): void {
  kv.remove();
}

export function profileSummary(kv: KV = localKV): Array<{ peer: string; modeId: number; loss: number; observations: number; confirmed: number; unconfirmed: number; ageMs: number }> {
  const now = Date.now();
  return Object.entries(loadProfiles(kv)).flatMap(([peer, recs]) => Object.entries(recs).map(([m, r]) => ({ peer, modeId: Number(m), loss: r.lossEwma, observations: r.observations, confirmed: r.confirmed, unconfirmed: r.unconfirmed, ageMs: now - r.updatedAt })));
}

/** V27 learned link profiles: persistence, decay, expiry and use by the unchanged V7.2 rules. */
import { describe, expect, it } from 'vitest';
import { clearProfiles, HALF_LIFE_MS, learnedObservation, loadProfiles, MAX_AGE_MS, recordOutcome, type KV } from '../src/platform/profiles';
import { automaticShouldStartRobust } from '../src/v71/channelMemory';

function memKV(): KV {
  let v: string | null = null;
  return { get: () => v, set: (x) => { v = x; }, remove: () => { v = null; } };
}

const DAY = 24 * 3600 * 1000;

describe('V27 link profiles', () => {
  it('no evidence → no observation (first transfer behaves exactly like V8.2)', () => {
    expect(learnedObservation('any', Date.now(), 0, memKV())).toBeNull();
  });

  it('a lossy DQPSK r1/2 history makes Automatic start robust; a clean one does not', () => {
    const kv = memKV();
    const t0 = 1_000_000_000_000;
    recordOutcome({ peer: 'peerA', modeId: 2, firstPassLoss: 0.5, result: 'confirmed', durationMs: 3000, now: t0 }, kv);
    recordOutcome({ peer: 'peerB', modeId: 2, firstPassLoss: 0.02, result: 'confirmed', durationMs: 2000, now: t0 }, kv);
    const a = learnedObservation('peerA', t0 + 60_000, 5, kv)!;
    expect(a.modeId).toBe(2);
    expect(automaticShouldStartRobust(a)).toBe(true);
    expect(automaticShouldStartRobust(learnedObservation('peerB', t0 + 60_000, 5, kv))).toBe(false);
    expect(learnedObservation('peerC', t0, 5, kv)).toBeNull(); // per-peer: no leakage between devices
  });

  it('weighted average follows new evidence; old evidence decays and expires', () => {
    const kv = memKV();
    const t0 = 1_000_000_000_000;
    recordOutcome({ peer: 'p', modeId: 2, firstPassLoss: 0.8, result: 'unconfirmed', durationMs: null, now: t0 }, kv);
    // Two half-lives later, a clean pass dominates the stale lossy one.
    recordOutcome({ peer: 'p', modeId: 2, firstPassLoss: 0, result: 'confirmed', durationMs: 2000, now: t0 + 2 * HALF_LIFE_MS }, kv);
    const o = learnedObservation('p', t0 + 2 * HALF_LIFE_MS, 0, kv)!;
    expect(o.loss).toBeCloseTo(0.8 * 0.25 / 1.25, 5);
    expect(automaticShouldStartRobust(o)).toBe(false);
    // Weight decays below the threshold after a few idle half-lives, and nothing survives MAX_AGE.
    expect(learnedObservation('p', t0 + 2 * HALF_LIFE_MS + 3 * HALF_LIFE_MS, 0, kv)).toBeNull();
    expect(learnedObservation('p', t0 + MAX_AGE_MS + 3 * DAY, 0, kv)).toBeNull();
  });

  it('outcomes without loss evidence (single packet, no answer) count but do not invent a loss', () => {
    const kv = memKV();
    recordOutcome({ peer: 'any', modeId: 3, firstPassLoss: null, result: 'unconfirmed', durationMs: null, now: 1 }, kv);
    expect(loadProfiles(kv).any[3].unconfirmed).toBe(1);
    expect(learnedObservation('any', 2, 0, kv)).toBeNull();
  });

  it('bounded to 32 peers; reset clears everything; corrupted storage is ignored', () => {
    const kv = memKV();
    for (let i = 0; i < 40; i++) recordOutcome({ peer: `p${i}`, modeId: 1, firstPassLoss: 0.1, result: 'confirmed', durationMs: 1, now: 1000 + i }, kv);
    const s = loadProfiles(kv);
    expect(Object.keys(s).length).toBe(32);
    expect(s.p0).toBeUndefined();
    expect(s.p39).toBeDefined();
    clearProfiles(kv);
    expect(loadProfiles(kv)).toEqual({});
    kv.set('{not json');
    expect(loadProfiles(kv)).toEqual({});
  });
});

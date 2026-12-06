/**
 * V29 (V9.1) clock-offset estimation between microphone sample clocks. Estimator unit tests on
 * synthetic exchanges, and the full node exchange in the PROTOCOL SIMULATOR with a chirp model
 * (ideal arrivals + Gaussian detection jitter). Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { estimateClock, exchangeOffset, formatClock, type ClockExchange } from '../src/platform/clockSync';
import { AcousticMedium } from './platformSim';
import { mulberry32 } from '../src/utils/hash';

const C = 343;

/** Synthetic exchanges: A's clock = global time; B's = (g − sB)(1 + ppm). */
function exchanges(o: { sB: number; ppm: number; d: number; n: number; spacing: number; jitterMs: number; seed: number }): ClockExchange[] {
  const r = mulberry32(o.seed);
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()) * o.jitterMs / 1000;
  const B = (t: number) => (t - o.sB) * (1 + o.ppm * 1e-6);
  const out: ClockExchange[] = [];
  for (let k = 0; k < o.n; k++) {
    const eA = 10 + k * o.spacing; // A emits
    const eB = eA + 0.45 + r() * 0.1; // B answers
    out.push({ t1: eA + 0.05 / C + g(), t2: B(eA + o.d / C) + g(), t3: B(eB + 0.07 / C) + g(), t4: eB + o.d / C + g() });
  }
  return out;
}
const truthAt = (t: number, sB: number, ppm: number) => ((t - sB) * (1 + ppm * 1e-6) - t) * 1000;

describe('V29 clock estimator (synthetic exchanges)', () => {
  it('recovers offset (sub-millisecond) and drift (ppm) between two sample clocks', () => {
    const o = { sB: -123.456, ppm: 40, d: 2, n: 6, spacing: 5, jitterMs: 0.02, seed: 1 };
    const ex = exchanges(o);
    const c = estimateClock(ex)!;
    const last = (ex[ex.length - 1].t1 + ex[ex.length - 1].t4) / 2;
    expect(Math.abs(c.offsetMs - truthAt(last, o.sB, o.ppm))).toBeLessThan(0.2);
    expect(c.driftPpm!).toBeGreaterThan(35);
    expect(c.driftPpm!).toBeLessThan(45);
    expect(c.delayS * C / 2).toBeCloseTo(2 - (0.05 + 0.07) / 2, 2); // distance minus the mean self path (ranging corrects this with selfOffsetM)
    expect(c.accepted).toBe(6);
  });

  it('a single exchange gives the offset with no drift claim', () => {
    const o = { sB: 5, ppm: 0, d: 1, n: 1, spacing: 0, jitterMs: 0.01, seed: 2 };
    const c = estimateClock(exchanges(o))!;
    expect(c.driftPpm).toBeNull();
    expect(Math.abs(c.offsetMs - -5000)).toBeLessThan(0.2);
    expect(formatClock(c)).toContain('drift not measured');
  });

  it('rejects an exchange that locked onto an echo (inconsistent round trip)', () => {
    const o = { sB: 2, ppm: -20, d: 1.5, n: 5, spacing: 4, jitterMs: 0.02, seed: 3 };
    const ex = exchanges(o);
    ex[2] = { ...ex[2], t4: ex[2].t4 + 0.003 }; // 3 ms late: a reflection ≈ 1 m longer
    const c = estimateClock(ex)!;
    expect(c.rejected).toBe(1);
    const last = (ex[4].t1 + ex[4].t4) / 2;
    expect(Math.abs(c.offsetMs - truthAt(last, o.sB, o.ppm))).toBeLessThan(0.2);
  });

  it('offset formula is the NTP four-timestamp formula; never reports false precision', () => {
    expect(exchangeOffset({ t1: 0, t2: 10.003, t3: 10.5, t4: 0.503 })).toEqual({ offset: 10, delay: expect.closeTo(0.006, 9) });
    expect(estimateClock([])).toBeNull();
    expect(formatClock(null)).toBe('Clock offset unavailable');
    const c = estimateClock(exchanges({ sB: 0, ppm: 0, d: 1, n: 1, spacing: 0, jitterMs: 0, seed: 4 }))!;
    expect(c.uncertaintyMs).toBeGreaterThanOrEqual(0.15); // asymmetry floor
  });
});

describe('V29 clock exchange through the platform node (protocol simulation, chirp model)', () => {
  const A = 0xa0000001, B = 0xb0000002;

  it('estimates offset and drift between two devices 2 m apart', async () => {
    const m = new AcousticMedium(91);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], capture: { startSec: 0, ppm: 0, jitterMs: 0.02 } });
    m.add({ id: B, name: 'B', pos: [2, 0], capture: { startSec: -37.25, ppm: 55, jitterMs: 0.02, selfPathM: 0.07 } });
    const p = a.estimateClockOffset(B, 4);
    await m.clock.run(120_000);
    const run = await p;
    expect(run.state).toBe('done');
    const c = run.result!;
    const last = run.exchanges[run.exchanges.length - 1];
    const tA = (last.t1 + last.t4) / 2; // A's clock = global seconds here
    expect(Math.abs(c.offsetMs - truthAt(tA, -37.25, 55))).toBeLessThan(0.25);
    expect(c.driftPpm).not.toBeNull();
    expect(Math.abs(c.driftPpm! - 55)).toBeLessThan(15);
    expect(c.delayS * 343 / 2).toBeGreaterThan(1.9);
    expect(c.delayS * 343 / 2).toBeLessThan(2.1);
    expect(a.log.some((l) => l.what.includes('Capture clocks differ by'))).toBe(true);
  });

  it('fails honestly when the other device cannot measure (no chirp capability)', async () => {
    const m = new AcousticMedium(92);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], capture: { startSec: 0, ppm: 0 } });
    m.add({ id: B, name: 'B', pos: [1, 0] }); // no ranging I/O: never answers
    const p = a.estimateClockOffset(B, 2);
    await m.clock.run(60_000);
    const run = await p;
    expect(run.state).toBe('failed');
    expect(run.result).toBeNull();
    expect(formatClock(run.result)).toBe('Clock offset unavailable');
  });
});

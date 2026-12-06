/** V25 (V9.1) trilateration from user-placed anchors and distance sorting. Numerical tests only. */
import { describe, expect, it } from 'vitest';
import { byDistance, formatPosition, trilaterate, type Anchor } from '../src/platform/spatial';
import { mulberry32 } from '../src/utils/hash';

const anchorsAt = (pts: Array<[number, number]>, me: [number, number], unc = 0.05, noise = 0, seed = 1): Anchor[] => {
  const r = mulberry32(seed);
  return pts.map(([x, y], i) => ({ id: i + 1, name: `A${i}`, x, y, unc, d: Math.hypot(me[0] - x, me[1] - y) + noise * (2 * r() - 1) }));
};

describe('V25 spatial (numerical)', () => {
  it('exact distances to 3 anchors give the exact position', () => {
    const r = trilaterate(anchorsAt([[0, 0], [4, 0], [0, 3]], [1.2, 0.9]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.estimate.x).toBeCloseTo(1.2, 6);
    expect(r.estimate.y).toBeCloseTo(0.9, 6);
    expect(r.estimate.consistent).toBe(true);
  });

  it('noisy distances: error within the stated uncertainty (most trials), more anchors help', () => {
    let within = 0, err3 = 0, err5 = 0;
    for (let s = 0; s < 40; s++) {
      const me: [number, number] = [1.5, 1.0];
      const r3 = trilaterate(anchorsAt([[0, 0], [4, 0], [0, 3]], me, 0.1, 0.1, s));
      const r5 = trilaterate(anchorsAt([[0, 0], [4, 0], [0, 3], [4, 3], [2, -1]], me, 0.1, 0.1, s));
      if (!r3.ok || !r5.ok) throw new Error('unexpected failure');
      const e3 = Math.hypot(r3.estimate.x - me[0], r3.estimate.y - me[1]);
      err3 += e3; err5 += Math.hypot(r5.estimate.x - me[0], r5.estimate.y - me[1]);
      if (e3 <= 2 * r3.estimate.uncertaintyM) within++;
    }
    expect(within).toBeGreaterThanOrEqual(36);
    expect(err5).toBeLessThan(err3);
  });

  it('refuses collinear anchors, too few anchors and far-outside geometry', () => {
    expect(trilaterate(anchorsAt([[0, 0], [1, 0], [2, 0]], [1, 1])).ok).toBe(false);
    expect(trilaterate(anchorsAt([[0, 0], [1, 0]], [1, 1])).ok).toBe(false);
    const far = trilaterate(anchorsAt([[0, 0], [0.3, 0], [0, 0.3]], [30, 30]));
    expect(far.ok).toBe(false);
    if (!far.ok) expect(far.reason).toContain('geometry');
    expect(formatPosition(trilaterate([]))).toMatch(/^Position unavailable/);
  });

  it('flags distances that cannot all be true', () => {
    const a = anchorsAt([[0, 0], [4, 0], [0, 3]], [1, 1], 0.05);
    a[2].d += 1.5;
    const r = trilaterate(a);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.estimate.consistent).toBe(false);
    expect(formatPosition(r)).toContain('unreliable');
  });

  it('distance list contains only measured devices, closest first', () => {
    const list = byDistance([{ n: 'a', distance: { m: 2.1, uncertaintyM: 0.1 } }, { n: 'b' }, { n: 'c', distance: { m: 0.7, uncertaintyM: 0.1 } }, { n: 'd', distance: null }]);
    expect(list.map((x) => x.n)).toEqual(['c', 'a']);
  });
});

/**
 * V24 ranging — SIMULATED propagation (not a physical measurement). Two virtual devices with
 * different sample rates, unknown playback latencies, a clock-rate error, attenuation,
 * noise and a reflection. Checks that the self-referenced two-way method recovers the
 * simulated distance.
 */
import { describe, expect, it } from 'vitest';
import { combineEstimates, detectChirp, estimateDistance, formatDistance, RangingRecorder } from '../src/platform/ranging';
import { addChirp, noise, simulate } from './rangingSim';

describe('V24 two-way ranging (simulated propagation)', () => {
  it('detects a chirp at the right sample with sub-sample precision', () => {
    const sr = 48000;
    const x = new Float32Array(sr);
    addChirp(x, sr, 'up', 0.3 + 0.37 / sr, 0.5);
    noise(x, 0.01, 3);
    const d = detectChirp(x, sr, 'up');
    expect(d.valid).toBe(true);
    expect(Math.abs(d.sample - (0.3 * sr + 0.37))).toBeLessThan(1);
    // The other chirp kind is not mistaken for it.
    expect(detectChirp(x, sr, 'down').quality).toBeLessThan(d.quality / 3);
  });

  it('reports no detection in noise alone', () => {
    const x = new Float32Array(48000);
    noise(x, 0.05, 9);
    expect(detectChirp(x, 48000, 'up').valid).toBe(false);
  });

  for (const d of [0.3, 1, 2, 5]) {
    it(`recovers ${d} m within 3 cm despite unknown latency, clock offset and 60 ppm drift`, () => {
      const { est } = simulate({ d, seed: 11 + d * 10 });
      expect(est).not.toBeNull();
      expect(Math.abs(est! - d)).toBeLessThan(0.03);
    });
  }

  it('picks the direct path, not a stronger-delayed reflection, within 5 cm', () => {
    for (const d of [0.5, 1.5]) {
      const { est } = simulate({ d, seed: 77, echo: true });
      expect(est).not.toBeNull();
      expect(Math.abs(est! - d)).toBeLessThan(0.05);
    }
  });

  it('same-rate devices and heavy noise: repeated estimates combine robustly', () => {
    const ests: number[] = [];
    for (let k = 0; k < 7; k++) {
      const { est } = simulate({ d: 1.2, seed: 300 + k, srB: 48000, noiseRms: 0.02 });
      if (est !== null) ests.push(est);
    }
    const c = combineEstimates(ests)!;
    expect(c.n).toBeGreaterThanOrEqual(5);
    expect(Math.abs(c.median - 1.2)).toBeLessThan(0.05);
  });

  it('rejects impossible results and formats without false precision', () => {
    expect(estimateDistance(0.1, 0.5).distanceM).toBeNull();
    expect(formatDistance(null, 0.1)).toBe('Distance unavailable');
    expect(formatDistance(0.84, 0.03)).toBe('About 0.8 m (±0.1 m)');
    expect(formatDistance(4.2, 0.6)).toBe('About 3–5 m');
  });

  it('recorder returns past + future samples after arming', () => {
    const rec = new RangingRecorder(1000, 2);
    rec.push(new Float32Array(1500).fill(1));
    let got: Float32Array | null = null;
    rec.arm(5, 0.5, 1, (x) => (got = x));
    rec.push(new Float32Array(300).fill(2));
    expect(got).toBeNull();
    rec.push(new Float32Array(300).fill(3));
    expect(got!.length).toBe(1500);
    expect(got![0]).toBe(1);
    expect(got![got!.length - 1]).toBe(3);
  });
});

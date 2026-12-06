/**
 * V9.1 long-range profile (V12): WAVEFORM SIMULATION through the full receiver. Not physical.
 * The threshold comparison lives in tests/v12range.bench.ts (docs/bench-v9/v12-range.md).
 */
import { describe, expect, it } from 'vitest';
import { decodeBurstHeader, encodeBurstHeader, getQ6Profile, Q6_MODES } from '../src/modem/quiet6/params';
import { runQ6 } from './q6pipeline';
import { mulberry32 } from '../src/utils/hash';

const bytes = (n: number, seed: number) => { const r = mulberry32(seed); return Uint8Array.from({ length: n }, () => Math.floor(r() * 256)); };

function awgn(rms: number | { snrDb: number }, seed: number) {
  return (x: Float32Array) => {
    const r = mulberry32(seed);
    if (typeof rms !== 'number') {
      // In-band SNR over the 1.5 kHz band, from the measured power of the active samples (as in the benchmark).
      let p = 0, n = 0;
      for (const v of x) if (v !== 0) { p += v * v; n++; }
      rms = Math.sqrt(p / n / 10 ** (rms.snrDb / 10) / (1500 / 24000));
    }
    const sigma = rms;
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] + sigma * Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
    return y;
  };
}

describe('V9.1 long-range profile (waveform simulation)', () => {
  it('repetition modes round-trip through the burst header; unused mode ids are still rejected', () => {
    for (const m of Q6_MODES) {
      const h = decodeBurstHeader(encodeBurstHeader(m.id, 321));
      expect(h.ok && h.mode.id === m.id && h.bodyLen === 321).toBe(true);
    }
    const bad = decodeBurstHeader(encodeBurstHeader(6, 10));
    expect(bad.ok).toBe(false);
  });

  it('a multi-packet file in the long-range profile is verified byte-exact', async () => {
    const data = bytes(700, 4);
    const r = await runQ6(data, getQ6Profile('q6-range')!, awgn(0.002, 9));
    expect(r.completed).toBe(true);
    expect(r.bursts).toBeGreaterThan(3);
  });

  it('decodes at a noise level where the Robust profile fails (same seed, same file)', async () => {
    // 1 dB in-band SNR (benchmark: Robust 0 of 8, long range 7 of 8 at this level).
    const data = bytes(64, 11);
    const noise = { snrDb: 1 };
    const robust = await runQ6(data, getQ6Profile('q6-robust')!, awgn(noise, 21));
    const range = await runQ6(data, getQ6Profile('q6-range')!, awgn(noise, 21));
    expect(robust.completed).toBe(false);
    expect(range.completed).toBe(true);
  });
});

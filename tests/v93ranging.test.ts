/**
 * V9.3 distance measurement through the node: prerequisites, calibration at a known distance,
 * early stop when the return direction fails, cancellation.
 * PROTOCOL SIMULATION with the chirp model (ideal arrivals + Gaussian detection jitter, per-device
 * speaker-to-microphone path). Not a physical result: real speakers and microphones add delays.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';

const A = 0xa0000001, B = 0xb0000002;

async function connected(seed: number, dist: number, opts: { offsetM?: number } = {}) {
  const m = new AcousticMedium(seed);
  m.halfDuplex = true;
  const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: { discoverable: true, rangingOffsetM: opts.offsetM }, capture: { startSec: 0, ppm: 0, jitterMs: 0.02, selfPathM: 0.12 } });
  const b = m.add({ id: B, name: 'Phone', pos: [dist, 0], opts: { discoverable: true }, capture: { startSec: -12.5, ppm: 30, jitterMs: 0.02, selfPathM: 0.04 } });
  const p = a.announce();
  await m.clock.run(15_000);
  await p;
  return { m, a, b };
}

describe('V9.3 distance measurement prerequisites', () => {
  it('without a verified two-way connection it refuses at once, with the reason, and sends nothing', async () => {
    const m = new AcousticMedium(801);
    const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], capture: { startSec: 0, ppm: 0 } });
    m.add({ id: B, name: 'Phone', pos: [1, 0], capture: { startSec: 0, ppm: 0 } });
    // The laptop only HEARS the phone (no proof the phone hears the laptop).
    const before = m.delivered.length;
    const run = await a.measureDistance(B, 3);
    expect(run.state).toBe('failed');
    expect(run.result?.reason).toMatch(/has not heard that device|two-way connection/);
    expect(m.delivered.length).toBe(before);
  });

  it('a device without ranging support is explained, not waited for', async () => {
    const m = new AcousticMedium(802);
    const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: { discoverable: true }, capture: { startSec: 0, ppm: 0 } });
    m.add({ id: B, name: 'Phone', pos: [1, 0], opts: { discoverable: true } }); // no recording I/O
    const p = a.announce();
    await m.clock.run(15_000);
    await p;
    expect(a.linkState(B).state).toBe('connected');
    expect(a.rangingBlocker(B)).toMatch(/does not offer distance measurement/);
  });
});

describe('V9.3 calibration and measurement (chirp model)', () => {
  it('calibrating at a known 1.00 m gives the pair offset; a later measurement at 2.40 m is then correct', async () => {
    const { m, a } = await connected(803, 1.0);
    const cal = a.calibrateRanging(B, 1.0);
    await m.clock.run(m.clock.t + 60_000);
    const r = await cal;
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The offset is what the two speaker-to-microphone paths add (0.12 m and 0.04 m here).
    expect(r.offsetM).toBeGreaterThan(0.03);
    expect(r.offsetM).toBeLessThan(0.13);
    // Second session at 2.40 m using the stored offset.
    const s = await connected(804, 2.4, { offsetM: r.offsetM });
    const meas = s.a.measureDistance(B, 3);
    await s.m.clock.run(s.m.clock.t + 60_000);
    const run = await meas;
    expect(run.state).toBe('done');
    expect(Math.abs(run.result!.m! - 2.4)).toBeLessThan(0.05);
    expect(s.a.peers.get(B)?.distance?.m).toBe(run.result!.m);
  }, 60_000);

  it('rejects a calibration whose result is far from the entered distance (wrong tape reading)', async () => {
    const { m, a } = await connected(805, 2.0);
    const cal = a.calibrateRanging(B, 1.0); // devices are really 2 m apart
    await m.clock.run(m.clock.t + 60_000);
    const r = await cal;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/from the distance you entered/);
  }, 60_000);

  it('return direction fails after connecting: stops after 2 silent exchanges with the reason (no endless waiting)', async () => {
    const { m, a } = await connected(806, 1.5);
    m.directedLoss.set(`${B}>${A}`, 1);
    const t0 = m.clock.t;
    const meas = a.measureDistance(B, 5);
    await m.clock.run(t0 + 90_000);
    const run = await meas;
    expect(run.state).toBe('failed');
    expect(run.attempts).toBe(2);
    expect(run.result?.reason).toMatch(/return direction is not working/);
    expect(a.peers.get(B)?.distance).toBeUndefined(); // nothing invented
  }, 60_000);

  it('cancel ends the measurement immediately', async () => {
    const { m, a } = await connected(807, 1.5);
    const meas = a.measureDistance(B, 5);
    await m.clock.run(m.clock.t + 1000);
    a.cancelRanging();
    await m.clock.run(m.clock.t + 15_000);
    const run = await meas;
    expect(run.state).toBe('failed');
    expect(run.result?.reason).toBe('cancelled');
    expect(run.attempts).toBe(1);
  }, 60_000);
});

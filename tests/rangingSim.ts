/** V24 ranging simulator shared by the tests and the V9 benchmark — SIMULATED propagation, not physical. */
import { analyseCapture, captureInterval, CHIRP_HI_HZ, CHIRP_LO_HZ, CHIRP_SECONDS, estimateDistance, SPEED_OF_SOUND, type ChirpKind } from '../src/platform/ranging';
import { mulberry32 } from '../src/utils/hash';

/** Add a chirp starting at continuous time t0 (s) with gain g into buffer x at rate sr (rate scaled by (1+ppm)). */
export function addChirp(x: Float32Array, sr: number, kind: ChirpKind, t0: number, g: number): void {
  const f0 = kind === 'up' ? CHIRP_LO_HZ : CHIRP_HI_HZ;
  const f1 = kind === 'up' ? CHIRP_HI_HZ : CHIRP_LO_HZ;
  const k = (f1 - f0) / CHIRP_SECONDS;
  const i0 = Math.max(0, Math.ceil(t0 * sr));
  const i1 = Math.min(x.length, Math.floor((t0 + CHIRP_SECONDS) * sr));
  for (let i = i0; i < i1; i++) {
    const t = i / sr - t0;
    const u = t / CHIRP_SECONDS;
    const w = u < 0.1 ? 0.5 - 0.5 * Math.cos((Math.PI * u) / 0.1) : u > 0.9 ? 0.5 - 0.5 * Math.cos((Math.PI * (1 - u)) / 0.1) : 1;
    x[i] += g * w * Math.sin(2 * Math.PI * (f0 * t + 0.5 * k * t * t));
  }
}

export function noise(x: Float32Array, rms: number, seed: number): void {
  const r = mulberry32(seed);
  for (let i = 0; i < x.length; i++) x[i] += rms * Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

export interface Scenario { d: number; seed: number; srA?: number; srB?: number; ppmB?: number; noiseRms?: number; echo?: boolean }

/** Simulate one exchange; returns the estimated distance. Global time in seconds. */
export function simulate(s: Scenario): { est: number | null; qualityMin: number } {
  const r = mulberry32(s.seed);
  const srA = s.srA ?? 48000, srB = s.srB ?? 44100;
  const ppmB = s.ppmB ?? 60; // B's clock runs fast by this many ppm
  const dAA = 0.05, dBB = 0.07; // self paths (speaker → own mic)
  const c = SPEED_OF_SOUND;
  const len = 1.6;
  const recA = new Float32Array(Math.round(len * srA));
  const recB = new Float32Array(Math.round(len * srB * (1 + ppmB * 1e-6)));
  // Device A's recording starts at global 0; B's at global offB (unknown clock offset).
  const offB = -(0.05 + r() * 0.2); // B started recording before global 0
  const latA = 0.03 + r() * 0.08; // A's playback latency (unknown)
  const tA = 0.2 + latA; // global emission of A's chirp
  const tB = tA + 0.45 + r() * 0.1; // B answers whenever its decoder and player get to it
  const gainAt = (dist: number) => 0.3 / Math.max(0.05, dist);
  const place = (rec: Float32Array, sr: number, kind: ChirpKind, tGlobal: number, recStart: number, g: number, scale: number) => {
    addChirp(rec, sr * scale, kind, tGlobal - recStart, g);
    if (s.echo) addChirp(rec, sr * scale, kind, tGlobal - recStart + 0.0031, g * 0.6);
  };
  // B's samples are taken at srB·(1+ppm) of true time: model by rendering at that rate.
  place(recA, srA, 'up', tA + dAA / c, 0, gainAt(dAA), 1);
  place(recA, srA, 'down', tB + s.d / c, 0, gainAt(s.d), 1);
  place(recB, srB, 'up', tA + s.d / c, offB, gainAt(s.d), 1 + ppmB * 1e-6);
  place(recB, srB, 'down', tB + dBB / c, offB, gainAt(dBB), 1 + ppmB * 1e-6);
  noise(recA, s.noiseRms ?? 0.003, s.seed + 1);
  noise(recB, s.noiseRms ?? 0.003, s.seed + 2);
  const capA = analyseCapture(recA, srA, 1);
  const capB = analyseCapture(recB, srB, 1, 'responder'); // B believes its nominal rate
  const iA = captureInterval(capA), iB = captureInterval(capB);
  const qualityMin = Math.min(capA.up.quality, capA.down.quality, capB.up.quality, capB.down.quality);
  if (iA === null || iB === null) return { est: null, qualityMin };
  return { est: estimateDistance(iA, iB, { selfOffsetM: (dAA + dBB) / 2 }).distanceM, qualityMin };
}


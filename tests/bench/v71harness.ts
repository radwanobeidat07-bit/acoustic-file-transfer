/**
 * V7.1 benchmark harness: one-way protected/unprotected V6 transfers and two-way hybrid
 * recovery, through deterministic channel models — including a time-varying ("fading")
 * channel whose in-band SNR wanders around a mean, the condition under which a
 * multi-packet transfer loses some bursts and keeps others (the physical report: 2 of 3,
 * 2 of 4 packets).
 *
 * Every run decodes the real rendered waveform with the real receiver; nothing is
 * shortcut at the frame level. Failed runs are kept.
 */
import { getQ6Profile, Q6_BANDS, type Q6Profile } from '../../src/modem/quiet6/params';
import { Q6Plan, renderQ6, type Q6Protection } from '../../src/modem/quiet6/plan';
import { ReceiverEngine } from '../../src/transfer/engine';
import { bytesEqual } from '../../src/utils/bytes';
import { mulberry32 } from '../../src/utils/hash';
import { concatF32, gaussian, silence } from '../helpers';
import { repairPair } from '../v71repair';

export const SR = 48000;
export const LIMIT = 1 << 21;

/** Passband power of the V6 signal at amplitude 0.35 (measured once). */
let refPower = 0;

export async function measureSignalPower(): Promise<number> {
  if (refPower) return refPower;
  const plan = await Q6Plan.create({ name: 'x', mime: '', bytes: new Uint8Array(600).map((_, i) => (i * 37) & 255) }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT });
  const b = [...renderQ6(plan, plan.bursts().slice(1, 3), SR, 0.35, { leadInMs: 0, gapMs: 0 })];
  let s = 0, n = 0;
  for (const c of b) for (const v of c.samples) { s += v * v; n++; }
  refPower = s / n;
  return refPower;
}

/** White-noise RMS giving an in-band (1.5 kHz) SNR of `snrDb` against the reference signal. */
export function noiseRmsFor(snrDb: number): number {
  return Math.sqrt((refPower / 10 ** (snrDb / 10)) * (SR / 2) / 1500);
}

export interface ChannelSpec {
  id: string;
  label: string;
  /** Mean in-band SNR (dB). */
  snrDb: number;
  /** Fading: standard deviation (dB) and correlation time (s) of the signal level; 0 = static. */
  fadeDb?: number;
  fadeTauSec?: number;
  /** Impulses per second (clicks/knocks of 2–30 ms at in-band level ≫ signal). */
  impulsesPerSec?: number;
  /** A sustained drop of the received level by `dropDb` from `dropFromSec` on (AGC/limiter-like hypothesis). */
  dropDb?: number;
  dropFromSec?: number;
}

/** Apply a channel to `x` (signal starts at `x[0]`); deterministic for a seed. */
export function applyChannel(x: Float32Array, c: ChannelSpec, seed: number): Float32Array {
  const r = mulberry32(seed * 7919 + 17);
  const out = new Float32Array(x.length);
  // Level process: AR(1) in dB, updated every 10 ms, linearly interpolated.
  const step = Math.round(SR * 0.01);
  const a = c.fadeDb && c.fadeTauSec ? Math.exp(-0.01 / c.fadeTauSec) : 0;
  const s = c.fadeDb ? c.fadeDb * Math.sqrt(1 - a * a) : 0;
  let lvl = c.fadeDb ? c.fadeDb * gaussian(r) : 0;
  let prev = lvl;
  const sigma = noiseRmsFor(c.snrDb);
  for (let i = 0; i < x.length; i++) {
    if (i % step === 0) {
      prev = lvl;
      if (c.fadeDb) lvl = a * lvl + s * gaussian(r);
    }
    const f = (i % step) / step;
    let db = prev + (lvl - prev) * f;
    if (c.dropDb && i / SR >= (c.dropFromSec ?? 0)) db -= c.dropDb;
    out[i] = x[i] * 10 ** (db / 20) + sigma * gaussian(r);
  }
  if (c.impulsesPerSec) {
    const n = Math.round((x.length / SR) * c.impulsesPerSec);
    for (let k = 0; k < n; k++) {
      const at = Math.floor(r() * x.length);
      const len = Math.round(SR * (0.002 + r() * 0.028));
      const amp = 0.5 + r();
      for (let i = at; i < Math.min(x.length, at + len); i++) out[i] += amp * (r() - 0.5) * Math.exp(-(i - at) / (len / 3));
    }
  }
  return out;
}

export interface Config {
  id: string;
  label: string;
  profile: Q6Profile;
  protection: Q6Protection | null;
  repeatSingle?: number;
  compression?: 'auto' | 'off';
  /** Override the profile's packet size (packet-size study). */
  packetSize?: number;
  /** V7.2 sender/receiver repair behaviour (two-way runs); false/undefined = V7.1. */
  adaptive?: boolean;
  /** V8.1 transfer coordination (two-way runs); false/undefined = V7.2/V8 (the earlier benchmarks). */
  v81?: boolean;
  checkpointRatio?: number;
}

const P = (k: string) => getQ6Profile(k)!;
export const CONFIGS: Record<string, Config> = {
  'v6-auto': { id: 'v6-auto', label: 'V6 / V7 Automatic (V6 Automatic, no recovery)', profile: P('q6-auto'), protection: null },
  'v7-speed': { id: 'v7-speed', label: 'V7 Speed (V6 Fast, DQPSK r¾, no recovery)', profile: P('q6-fast'), protection: null },
  'v7-reliability': { id: 'v7-reliability', label: 'V7 Reliability (V6 Robust, no recovery)', profile: P('q6-robust'), protection: null },
  'v71-speed': { id: 'v71-speed', label: 'V7.1 Speed (Fast r¾ + ≈12.5 % recovery)', profile: P('q6-fast'), protection: { ratio: 0.125, min: 1, groupMax: 32 } },
  'v71-auto': { id: 'v71-auto', label: 'V7.1 Automatic (Automatic modes + ≈25 % recovery, ≥ 2)', profile: P('q6-auto'), protection: { ratio: 0.25, min: 2, groupMax: 32 } },
  'v71-reliability': { id: 'v71-reliability', label: 'V7.1 Reliability (Robust + ≈35 % recovery, ≥ 2)', profile: P('q6-robust'), protection: { ratio: 0.35, min: 2, groupMax: 32 }, repeatSingle: 2 },
};

export interface OneWayResult {
  config: string;
  channel: string;
  bytes: number;
  trial: number;
  completed: boolean;
  /** Seconds from playback start to SHA-256 verification (receiver clock), null if not verified. */
  verifiedSec: number | null;
  /** Air time of the pass (seconds, with lead-in and gaps). */
  airSec: number;
  sourcePackets: number;
  repairPackets: number;
  bursts: number;
  decodedBursts: number;
  crcFailed: number;
  headerRejected: number;
  reconstructed: number;
  missingAfter: number | null;
  neededAfter: number | null;
  cpuMs: number;
}

export async function makePlan(data: Uint8Array, c: Config, tid = 0x2a2a): Promise<Q6Plan> {
  const profile = c.packetSize ? { ...c.profile, packetSize: c.packetSize } : c.profile;
  return Q6Plan.create({ name: 'bench.bin', mime: 'application/octet-stream', bytes: data }, { profile, maxFileSize: LIMIT, tid, protection: c.protection, repeatSingle: c.repeatSingle, compression: c.compression });
}

/** One-way pass through a channel, decoded by the full V6/V7.1 receiver. */
export async function oneWay(data: Uint8Array, c: Config, ch: ChannelSpec, trial: number): Promise<OneWayResult> {
  await measureSignalPower();
  const plan = await makePlan(data, c);
  const bursts = plan.bursts();
  const pre = 0.4;
  const parts: Float32Array[] = [silence(pre, SR)];
  for (const k of renderQ6(plan, bursts, SR, 0.35)) parts.push(k.samples);
  const clean = concatF32(parts);
  const airSec = (clean.length - pre * SR) / SR;
  const sig = applyChannel(concatF32([clean, silence(0.5, SR)]), ch, trial * 1009 + data.length);
  let verifiedAt: number | null = null;
  let pushed = 0;
  const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: LIMIT, quiet6: [Q6_BANDS[0]] }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') verifiedAt ??= pushed / SR;
  });
  const t0 = performance.now();
  for (let i = 0; i < sig.length; i += 4096) {
    const chunk = sig.subarray(i, i + 4096);
    pushed += chunk.length;
    e.push(chunk);
    if (verifiedAt === null) await e.idle();
  }
  await e.idle();
  const cpuMs = performance.now() - t0;
  const tid = (0x51600000 | plan.info.tid) >>> 0;
  const file = e.receiver.getFile(tid)?.file;
  const completed = !!file && bytesEqual(file, data);
  const snap = e.snapshot();
  const t = snap.transfers.find((x) => x.transferId === tid);
  const q = snap.quiet6!;
  return {
    config: c.id, channel: ch.id, bytes: data.length, trial, completed,
    verifiedSec: completed && verifiedAt !== null ? Math.max(0, verifiedAt - pre) : null,
    airSec, sourcePackets: plan.single ? 1 : plan.packetCount, repairPackets: plan.repairCount, bursts: bursts.length,
    decodedBursts: q.stageCounts.decoded, crcFailed: q.stageCounts.crcFailed, headerRejected: q.stageCounts.headerRejected,
    reconstructed: t?.erasure?.reconstructed ?? 0, missingAfter: t?.missing ?? null, neededAfter: t?.erasure?.neededTotal ?? null, cpuMs,
  };
}

export function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 1];
  const z = 1.96, p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

export function pct(k: number, n: number): string {
  const [lo, hi] = wilson(k, n);
  return `${k}/${n} (${Math.round((100 * k) / n)} %, 95 % CI ${Math.round(lo * 100)}–${Math.round(hi * 100)} %)`;
}

export function med(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/**
 * Time-continuous fading for the two-device simulator: a level track (AR(1) in dB on a
 * 10 ms grid, same statistics as `applyChannel`) indexed by absolute time, so every
 * transmission — passes, replies, polls — sees the same evolving channel. Impulses are
 * added within transmissions. Noise is the simulator's endpoint noise (continuous).
 */
export function fader(c: ChannelSpec, seed: number): (x: Float32Array, startSec: number) => Float32Array {
  const r = mulberry32(seed * 104729 + 3);
  const a = c.fadeDb && c.fadeTauSec ? Math.exp(-0.01 / c.fadeTauSec) : 0;
  const s = c.fadeDb ? c.fadeDb * Math.sqrt(1 - a * a) : 0;
  const track: number[] = [c.fadeDb ? c.fadeDb * gaussian(r) : 0];
  const level = (sec: number) => {
    const k = sec / 0.01;
    while (track.length < k + 2) track.push(a * track[track.length - 1] + s * gaussian(r));
    const i = Math.floor(k), f = k - i;
    return track[i] + (track[i + 1] - track[i]) * f;
  };
  const ri = mulberry32(seed * 31 + 11);
  return (x, startSec) => {
    const out = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const t = startSec + i / SR;
      let db = c.fadeDb ? level(t) : 0;
      if (c.dropDb && t >= (c.dropFromSec ?? 0)) db -= c.dropDb;
      out[i] = x[i] * 10 ** (db / 20);
    }
    if (c.impulsesPerSec) {
      const n = Math.round((x.length / SR) * c.impulsesPerSec + ri());
      for (let k = 0; k < n; k++) {
        const at = Math.floor(ri() * x.length);
        const len = Math.round(SR * (0.002 + ri() * 0.028));
        const amp = 0.5 + ri();
        for (let i = at; i < Math.min(x.length, at + len); i++) out[i] += amp * (ri() - 0.5) * Math.exp(-(i - at) / (len / 3));
      }
    }
    return out;
  };
}

export interface TwoWayResult {
  config: string;
  channel: string;
  bytes: number;
  trial: number;
  /** The receiver holds the SHA-256-verified file. */
  verified: boolean;
  /** The receiver produced a file whose bytes differ from the original (must never happen). */
  wrongFile: boolean;
  /** Sender's final state (confirmed = the receiver's DONE was heard). */
  state: string;
  /** Seconds from the start to verification at the receiver (null if never). */
  verifiedSec: number | null;
  /** Seconds from the start until the sender stopped (confirmed / unconfirmed / failed). */
  endSec: number;
  repairPasses: number;
  extraRepairs: number;
  polls: number;
  firstPassSec: number | null;
  /** V7.2 metrics (also measured for V7.1 runs). */
  robustPasses?: number;
  blindPasses?: number;
  repairAirSec?: number;
  airSec?: number;
  answers?: number;
  undecodedAnswers?: number;
  /** Receiver replies played (each NEED/DONE transmission). */
  replies?: number;
  /** V8.1: seconds of sender transmission after the receiver verified (null if never verified). */
  airAfterVerifySec?: number | null;
  /** V8.1: the first pass stopped at a checkpoint. */
  checkpoint?: boolean;
}

/** Two-way channel overrides (asymmetric links). */
export interface TwoWayLinks {
  forward?: (x: Float32Array, startSec: number) => Float32Array;
  reverse?: (x: Float32Array, startSec: number) => Float32Array;
  noiseReceiver?: number;
  noiseSender?: number;
}

/** Hybrid recovery between two simulated devices; the same channel statistics in both directions. */
export async function twoWay(data: Uint8Array, c: Config, ch: ChannelSpec, trial: number, maxSec = 600, links: TwoWayLinks = {}): Promise<TwoWayResult> {
  await measureSignalPower();
  if (!c.protection) throw new Error('two-way needs a protected configuration');
  const noise = noiseRmsFor(ch.snrDb);
  const p = await repairPair({
    bytes: data, profile: c.profile, protection: c.protection, packetSize: c.packetSize,
    forward: links.forward ?? fader(ch, trial * 2 + 1), reverse: links.reverse ?? fader(ch, trial * 2 + 2),
    noiseReceiver: links.noiseReceiver ?? noise, noiseSender: links.noiseSender ?? noise, seed: trial,
    adaptive: !!c.adaptive,
    v81: !!c.v81,
    combine: !!c.v81,
    checkpointRatio: c.checkpointRatio,
  });
  let verifiedAt: number | null = null;
  p.sender.start();
  await p.sim.run(() => {
    if (verifiedAt === null && p.verifiedFile()) verifiedAt = p.sim.t / SR;
    return p.finished();
  }, maxSec);
  const f = p.verifiedFile();
  const s = p.sender.snapshot();
  return {
    config: c.id, channel: ch.id, bytes: data.length, trial,
    verified: !!f && bytesEqual(f, data), wrongFile: !!f && !bytesEqual(f, data), state: s.state,
    verifiedSec: verifiedAt, endSec: p.sim.t / SR,
    repairPasses: s.repairPasses, extraRepairs: s.extraRepairs, polls: s.polls,
    firstPassSec: s.timing.firstPassMs !== null ? s.timing.firstPassMs / 1000 : null,
    robustPasses: s.robustPasses, blindPasses: s.blindPasses, repairAirSec: s.timing.repairAirMs / 1000, airSec: s.timing.airMs / 1000,
    answers: s.answersHeard, undecodedAnswers: s.undecodedAnswers, replies: p.replyLog.length,
    airAfterVerifySec: p.airAfterVerify() === null ? null : p.airAfterVerify()! / 1000, checkpoint: s.checkpoint,
  };
}

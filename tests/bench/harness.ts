/**
 * Permanent cross-version benchmark harness (simulation).
 *
 * Every implementation runs the real encoders/decoders (and, for sessions, the real
 * sender/receiver state machines) over the same simulated channel with the same
 * deterministic payload. Each run records three *separate* completion milestones:
 *
 *   senderPlaybackSec   the sender finished playing its last data (all versions)
 *   receiverVerifiedSec the receiver reconstructed the file and the SHA-256 matched (all versions)
 *   senderConfirmedSec  the sender decoded the receiver's acoustic confirmation (V3+ only)
 *
 * They are never mixed: tables compare like with like. Failed runs are kept.
 *
 * To benchmark a future version, add an entry to IMPLEMENTATIONS.
 */
import { getQuietPreset, presetProfile, QUIET_PROFILES } from '../../src/modem/quiet/profiles';
import { QUIET_DEFAULT_AMPLITUDE, quietRenderOptions } from '../../src/settings';
import { getProfile, PROFILES } from '../../src/modem/profiles';
import { createTransmitter } from '../../src/modem/transmitter';
import type { Preference } from '../../src/protocol/adaptive/linkController';
import type { StrategyChoice } from '../../src/protocol/adaptive/strategy';
import { planCarriers } from '../../src/modem/ofdm/params';
import { getMfskProfile, rawBitrate } from '../../src/modem/profiles';
import { ReceiverEngine } from '../../src/transfer/engine';
import { renderToSamples } from '../../src/transfer/render';
import { addEchoes, addNoise, concatF32, deviceResponse, randomBytes, resample, reverb, silence } from '../helpers';
import { LIMIT, makePlan } from '../pipeline';
import { finished, sessionPair, type SimChannel } from '../sim';

export const SR = 48000;

// ------------------------------------------------------------------ implementations
export type Impl =
  | { id: string; label: string; kind: 'oneway'; profileId: number; maxBytes: number; quiet?: string }
  | { id: string; label: string; kind: 'session'; timing: 'v3.0' | 'v3.1' | 'v3.2'; preference: Preference; strategy: StrategyChoice };

export const IMPLEMENTATIONS: Impl[] = [
  // V1 one-way MFSK: 260 bit/s goodput; beyond 5 KB a single run is > 2.5 min of air and adds nothing new.
  { id: 'v1', label: 'V1 MFSK Standard (one-way)', kind: 'oneway', profileId: 2, maxBytes: 5120 },
  { id: 'v2-qpsk', label: 'V2 OFDM-QPSK Balanced (one-way)', kind: 'oneway', profileId: 16, maxBytes: Infinity },
  { id: 'v2-16qam', label: 'V2 OFDM-16QAM High Speed (one-way)', kind: 'oneway', profileId: 17, maxBytes: Infinity },
  { id: 'v3.0', label: 'V3.0 adaptive (original protocol)', kind: 'session', timing: 'v3.0', preference: 'auto', strategy: 'full' },
  { id: 'v3.1-speed', label: 'V3.1 Speed', kind: 'session', timing: 'v3.1', preference: 'speed', strategy: 'auto' },
  { id: 'v3.1-auto', label: 'V3.1 Automatic', kind: 'session', timing: 'v3.1', preference: 'auto', strategy: 'auto' },
  { id: 'v3.1-reliability', label: 'V3.1 Reliability', kind: 'session', timing: 'v3.1', preference: 'reliability', strategy: 'auto' },
  { id: 'v3.1-fast', label: 'V3.1 internal Fast Path (Automatic)', kind: 'session', timing: 'v3.1', preference: 'auto', strategy: 'fast' },
  { id: 'v3.1-light', label: 'V3.1 internal Lightweight Adaptive (Automatic)', kind: 'session', timing: 'v3.1', preference: 'auto', strategy: 'light' },
  { id: 'v3.1-full', label: 'V3.1 internal Full Adaptive (Automatic)', kind: 'session', timing: 'v3.1', preference: 'auto', strategy: 'full' },
  { id: 'v3.2-speed', label: 'V3.2 Speed', kind: 'session', timing: 'v3.2', preference: 'speed', strategy: 'auto' },
  { id: 'v3.2-auto', label: 'V3.2 Automatic', kind: 'session', timing: 'v3.2', preference: 'auto', strategy: 'auto' },
  { id: 'v3.2-reliability', label: 'V3.2 Reliability', kind: 'session', timing: 'v3.2', preference: 'reliability', strategy: 'auto' },
  // V5 quiet (one-way, 18.5–20 kHz, default amplitude 0.35 — half the audible modes' 0.7, against the same absolute noise).
  { id: 'v5-quiet-robust', label: 'V5 Quiet Robust 18.5–20 kHz (one-way)', kind: 'oneway', profileId: 40, maxBytes: 5120, quiet: 'near-robust' },
  { id: 'v5-quiet-fast', label: 'V5 Quiet Fast 18.5–20 kHz (one-way)', kind: 'oneway', profileId: 41, maxBytes: 5120, quiet: 'near-fast' },
];

// ------------------------------------------------------------------ channels
export interface Channel {
  id: string;
  label: string;
  fwd: SimChannel;
  rev: SimChannel;
  /** Floor noise and self-echo (0 for the perfect loopback). */
  noise?: number;
  selfEcho?: number;
}

const seeded = (seed: number, t0: number) => seed * 7919 + Math.floor(t0 * 1000);
const noisy = (rms: number, seed: number): SimChannel => (x, t0) => addNoise(x, rms, seeded(seed, t0));
const between = (from: number, to: number, f: (x: Float32Array, t0: number) => Float32Array): SimChannel => (x, t0) => {
  const y = f(x, t0);
  return x.map((v, i) => (t0 + i / SR >= from && t0 + i / SR < to ? y[i] : v));
};

export function channels(seed: number): Channel[] {
  return [
    { id: 'loopback', label: 'Perfect digital loopback', fwd: (x) => x, rev: (x) => x, noise: 0, selfEcho: 0 },
    { id: 'noise', label: 'Acoustic noise (in-band SNR ≈ 12 dB)', fwd: noisy(0.05, seed), rev: noisy(0.05, seed + 1) },
    { id: 'freqsel', label: 'Frequency-selective (speaker/mic response) + noise', fwd: (x, t) => addNoise(deviceResponse(x, SR), 0.01, seeded(seed, t)), rev: (x, t) => addNoise(deviceResponse(x, SR), 0.01, seeded(seed + 1, t)) },
    { id: 'multipath', label: 'Multipath (desk echoes + reverb RT60 0.4 s)', fwd: (x, t) => reverb(addEchoes(x, SR, [[0.0012, 0.6], [0.0035, 0.3]]), SR, 0.4, 0.2, seeded(seed, t)), rev: (x, t) => reverb(x, SR, 0.4, 0.2, seeded(seed + 1, t)) },
    { id: 'clock', label: 'Clock drift (±300 ppm)', fwd: (x) => resample(x, 1.0003), rev: (x) => resample(x, 0.9997) },
    { id: 'interrupt', label: 'Interrupted signal (forward muted 1.0–3.0 s)', fwd: between(1.0, 3.0, (x) => new Float32Array(x.length)), rev: (x) => x },
    { id: 'weakrev', label: 'Weak reverse channel (replies at SNR ≈ 6 dB)', fwd: noisy(0.01, seed), rev: noisy(0.1, seed + 1) },
    { id: 'revofdm', label: "Receiver's OFDM replies not decodable (reverse SNR very low; MFSK survives)", fwd: noisy(0.01, seed), rev: noisy(0.35, seed + 1) },
    { id: 'changing', label: 'Changing conditions (noise rises at 4 s)', fwd: (x, t0) => { const y = x.slice(); const n = addNoise(new Float32Array(x.length), 0.07, seeded(seed, t0)); for (let i = 0; i < y.length; i++) if (t0 + i / SR >= 4) y[i] += n[i]; return y; }, rev: (x) => x },
  ];
}

// ------------------------------------------------------------------ run records
export interface RunRecord {
  impl: string;
  channel: string;
  bytes: number;
  trial: number;
  /** Set when the run was not attempted; the reason is reported instead of a result. */
  skipped?: string;
  completed: boolean;
  shaOk: boolean;
  receiverConfirmed: boolean;
  senderPlaybackSec: number | null;
  receiverVerifiedSec: number | null;
  senderConfirmedSec: number | null;
  firstAudioSec: number | null;
  setupSec: number | null;
  handshakeTxSec: number;
  probeTxSec: number;
  dataTxSec: number;
  retxTxSec: number;
  controlTxSec: number;
  replyTxSec: number;
  waitSec: number | null;
  rawBitrate: number | null;
  infoBitrate: number | null;
  /** Original-file bits ÷ receiver-verified time (common milestone for all versions). */
  verifiedGoodputBps: number | null;
  /** Payload bits ÷ data air time. */
  payloadAirBps: number | null;
  /** 1 − first-pass data air ÷ receiver-verified time. */
  overheadPct: number | null;
  framesSent: number;
  retransmittedFrames: number;
  /** Corrupt frames ÷ frames received or rejected, at the receiver. */
  packetErrorRate: number | null;
  timeouts: number;
  strategy: string | null;
  escalated: boolean;
  config: string | null;
  cpuMs: number;
  heapMB: number;
}

const empty = (impl: string, channel: string, bytes: number, trial: number): RunRecord => ({
  impl, channel, bytes, trial, completed: false, shaOk: false, receiverConfirmed: false, senderPlaybackSec: null, receiverVerifiedSec: null,
  senderConfirmedSec: null, firstAudioSec: null, setupSec: null, handshakeTxSec: 0, probeTxSec: 0, dataTxSec: 0, retxTxSec: 0, controlTxSec: 0,
  replyTxSec: 0, waitSec: null, rawBitrate: null, infoBitrate: null, verifiedGoodputBps: null, payloadAirBps: null, overheadPct: null, framesSent: 0,
  retransmittedFrames: 0, packetErrorRate: null, timeouts: 0, strategy: null, escalated: false, config: null, cpuMs: 0, heapMB: 0,
});

export function payload(bytes: number, seed: number): Uint8Array {
  return randomBytes(bytes, 100_003 * seed + bytes);
}

function same(a: Uint8Array | null | undefined, b: Uint8Array): boolean {
  return !!a && a.length === b.length && a.every((v, i) => v === b[i]);
}

/** One-way V1/V2 transmission: single pass, no feedback (the user must notice a failure). */
async function runOneway(impl: Extract<Impl, { kind: 'oneway' }>, ch: Channel, bytes: Uint8Array, trial: number): Promise<RunRecord> {
  const r = empty(impl.id, ch.id, bytes.length, trial);
  const preset = impl.quiet ? getQuietPreset(impl.quiet)! : null;
  const profile = preset ? presetProfile(preset) : getProfile(impl.profileId)!;
  const plan = await makePlan(bytes, profile);
  const amp = preset ? QUIET_DEFAULT_AMPLITUDE : 0.7;
  const tx = createTransmitter(profile, SR, amp);
  const render = preset ? quietRenderOptions(preset.config, amp) : { leadInMs: 400, gapMs: 30 };
  const leadIn = render.leadInMs / 1000;
  const clean = renderToSamples(plan, plan.sequence(), tx, render);
  let sig = ch.fwd(concatF32([clean, silence(0.5, SR)]), 0);
  if ((ch.noise ?? 0.0005) > 0) sig = addNoise(sig, ch.noise ?? 0.0005, 99 + trial);
  let verifiedAt: number | null = null;
  let pushed = 0;
  let ok = 0;
  let bad = 0;
  const e = new ReceiverEngine({ profiles: preset ? QUIET_PROFILES : PROFILES, sampleRate: SR, maxFileSize: LIMIT }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified' && ev.event.transferId === plan.transferId) verifiedAt = pushed / SR;
    if (ev.kind === 'receiver' && ev.event.kind === 'packet') ok++;
    if (ev.kind === 'receiver' && ev.event.kind === 'corrupt') bad++;
  });
  for (let o = 0; o < sig.length; o += 4096) {
    const c = sig.subarray(o, o + 4096);
    pushed += c.length;
    e.push(c);
    if (verifiedAt === null) await e.idle();
  }
  await e.idle();
  verifiedAt ??= e.receiver.getFile(plan.transferId) ? pushed / SR : null;
  const air = clean.length / SR;
  const file = e.receiver.getFile(plan.transferId)?.file;
  r.shaOk = same(file, bytes);
  r.completed = r.shaOk;
  r.senderPlaybackSec = air;
  r.receiverVerifiedSec = r.completed ? Math.min(verifiedAt ?? air, air + 0.5) : null;
  r.firstAudioSec = leadIn;
  r.dataTxSec = air - leadIn;
  r.framesSent = plan.sequence().length;
  r.packetErrorRate = ok + bad ? bad / (ok + bad) : null;
  if (profile.kind === 'mfsk') {
    r.rawBitrate = rawBitrate(profile.modem);
    r.infoBitrate = r.rawBitrate;
    r.config = profile.name;
  } else {
    const pc = planCarriers(profile.ofdm);
    r.rawBitrate = pc.rawBitrate;
    r.infoBitrate = pc.rawBitrate * [0, 0.5, 2 / 3, 0.75, 5 / 6][profile.ofdm.codeRate ?? 0];
    r.config = profile.name;
  }
  return finish(r, bytes.length);
}

async function runSession(impl: Extract<Impl, { kind: 'session' }>, ch: Channel, bytes: Uint8Array, trial: number, maxSec: number): Promise<RunRecord> {
  const r = empty(impl.id, ch.id, bytes.length, trial);
  const p = await sessionPair({
    bytes,
    preference: impl.preference,
    strategy: impl.strategy,
    timing: impl.timing,
    forward: ch.fwd,
    reverse: ch.rev,
    noiseSender: ch.noise,
    noiseReceiver: ch.noise,
    selfEcho: ch.selfEcho,
    seed: trial + 1,
    outputLatencyMs: 40,
  });
  let verifiedAt: number | null = null;
  const origLog = p.receiver.log;
  p.sender.start();
  await p.sim.run(() => {
    if (verifiedAt === null && origLog.some((l) => l.message.startsWith('File verified'))) verifiedAt = p.sim.t / SR;
    return finished(p);
  }, maxSec);
  const s = p.sender.snapshot();
  const rs = p.receiver.snapshot();
  const file = p.rxEngine.receiver.getFile(p.plan.transferId)?.file;
  const eng = p.rxEngine.snapshot();
  r.shaOk = same(file, bytes);
  r.receiverConfirmed = s.receiverConfirmed;
  r.completed = r.shaOk && s.state === 'complete' && s.receiverConfirmed;
  const v = origLog.find((l) => l.message.startsWith('File verified'));
  r.receiverVerifiedSec = r.shaOk ? (v ? v.t / 1000 : verifiedAt) : null;
  r.senderConfirmedSec = s.timing.confirmedMs !== null ? s.timing.confirmedMs / 1000 : null;
  r.senderPlaybackSec = s.timing.lastDataEndMs !== null ? s.timing.lastDataEndMs / 1000 : null;
  r.firstAudioSec = s.timing.firstAudioMs !== null ? s.timing.firstAudioMs / 1000 : null;
  r.setupSec = s.timing.setupMs !== null ? s.timing.setupMs / 1000 : null;
  r.handshakeTxSec = s.timing.handshakeTxMs / 1000;
  r.probeTxSec = s.timing.probeTxMs / 1000;
  r.dataTxSec = s.timing.dataTxMs / 1000;
  r.retxTxSec = s.timing.retxTxMs / 1000;
  r.controlTxSec = s.timing.controlTxMs / 1000;
  r.replyTxSec = rs.controlTxMs / 1000;
  r.waitSec = s.timing.waitMs / 1000;
  r.framesSent = s.framesSent;
  r.retransmittedFrames = s.retransmittedFrames;
  r.timeouts = s.timeouts;
  r.strategy = s.strategy;
  r.escalated = s.escalated;
  r.config = s.config?.label ?? null;
  r.infoBitrate = s.config?.infoRate ?? null;
  r.rawBitrate = s.config ? (s.config.kind === 'ofdm' ? planCarriers(s.config.params).rawBitrate : rawBitrate(getMfskProfile(s.config.profileId)!.modem)) : null;
  const fr = eng.frames;
  r.packetErrorRate = fr.valid + fr.corrupt ? fr.corrupt / (fr.valid + fr.corrupt) : null;
  return finish(r, bytes.length);
}

function finish(r: RunRecord, bytes: number): RunRecord {
  if (r.completed && r.receiverVerifiedSec) {
    r.verifiedGoodputBps = (bytes * 8) / r.receiverVerifiedSec;
    r.overheadPct = Math.max(0, 1 - (r.dataTxSec - r.retxTxSec) / r.receiverVerifiedSec) * 100;
  }
  if (r.dataTxSec > 0) r.payloadAirBps = (bytes * 8) / r.dataTxSec;
  return r;
}

export async function runOne(impl: Impl, ch: Channel, bytes: number, trial: number, maxSec = 1500): Promise<RunRecord> {
  if (impl.kind === 'oneway' && bytes > impl.maxBytes) return { ...empty(impl.id, ch.id, bytes, trial), skipped: `impractical: > ${impl.maxBytes} B at ${impl.id} speed` };
  const data = payload(bytes, trial);
  const cpu0 = process.cpuUsage();
  const r = impl.kind === 'oneway' ? await runOneway(impl, ch, data, trial) : await runSession(impl, ch, data, trial, maxSec);
  const cpu = process.cpuUsage(cpu0);
  r.cpuMs = (cpu.user + cpu.system) / 1000;
  r.heapMB = process.memoryUsage().heapUsed / 1048576;
  return r;
}

// ------------------------------------------------------------------ statistics
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

export interface Cell {
  impl: string;
  channel: string;
  bytes: number;
  trials: number;
  completed: number;
  skipped?: string;
  medianVerifiedSec: number | null;
  minVerifiedSec: number | null;
  maxVerifiedSec: number | null;
  medianConfirmedSec: number | null;
  medianPlaybackSec: number | null;
  medianGoodputBps: number | null;
  medianOverheadPct: number | null;
  medianRetx: number | null;
  strategy: string | null;
  config: string | null;
}

export function summarize(runs: RunRecord[]): Cell[] {
  const keys = new Map<string, RunRecord[]>();
  for (const r of runs) {
    const k = `${r.impl}|${r.channel}|${r.bytes}`;
    keys.set(k, [...(keys.get(k) ?? []), r]);
  }
  return [...keys.values()].map((rs) => {
    const ok = rs.filter((r) => r.completed);
    const ver = ok.map((r) => r.receiverVerifiedSec!).filter((x) => x !== null);
    const strategies = [...new Set(rs.map((r) => r.strategy).filter(Boolean))];
    return {
      impl: rs[0].impl,
      channel: rs[0].channel,
      bytes: rs[0].bytes,
      trials: rs.filter((r) => !r.skipped).length,
      completed: ok.length,
      skipped: rs[0].skipped,
      medianVerifiedSec: median(ver),
      minVerifiedSec: ver.length ? Math.min(...ver) : null,
      maxVerifiedSec: ver.length ? Math.max(...ver) : null,
      medianConfirmedSec: median(ok.map((r) => r.senderConfirmedSec).filter((x): x is number => x !== null)),
      medianPlaybackSec: median(rs.map((r) => r.senderPlaybackSec).filter((x): x is number => x !== null)),
      medianGoodputBps: median(ok.map((r) => r.verifiedGoodputBps!).filter((x) => x !== null)),
      medianOverheadPct: median(ok.map((r) => r.overheadPct!).filter((x) => x !== null)),
      medianRetx: median(rs.filter((r) => !r.skipped).map((r) => r.retransmittedFrames)),
      strategy: strategies.join('/') || null,
      config: rs[0].config,
    };
  });
}

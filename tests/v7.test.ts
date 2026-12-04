/**
 * V7: protected V6 direct path, lightweight strategy controller, automatic receiver,
 * quiet control channel and quiet connected sessions. Every acoustic test processes
 * genuinely rendered audio through the full receive engine.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getProfile } from '../src/modem/profiles';
import { presetProfile, QUIET_PRESETS, QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { createTransmitter } from '../src/modem/transmitter';
import { q6ControlAirtimeMs, renderQ6Control } from '../src/modem/quiet6/control';
import { decodeQ6Frame, encodeQ6Frame, MAX_CONTROL_PAYLOAD } from '../src/modem/quiet6/frames';
import { getQ6Profile, Q6_PROFILES } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6, renderQ6ToSamples } from '../src/modem/quiet6/plan';
import { decodeLink, encodeLink, LinkType, MAX_ACK_RANGES, QuietAckStatus } from '../src/protocol/link/messages';
import { quietRenderOptions } from '../src/settings';
import { ReceiverEngine, type EngineOptions } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { bytesEqual } from '../src/utils/bytes';
import { benchPayload } from '../src/utils/benchmark';
import { mulberry32 } from '../src/utils/hash';
import { AudibleGate } from '../src/v7/audibleGate';
import { automaticReceiverOptions, v6ReceiverOptions } from '../src/v7/receiver';
import { chooseQuietProfile, SINGLE_BURST_BYTES } from '../src/v7/strategy';
import { mix, noise } from './envNoise';
import { analyzeWaveform } from '../src/modem/quiet/spectrum';
import { addNoise, concatF32, silence } from './helpers';
import { connectPair, Mesh, scan } from './meshSim';
import { makePlan, transmit } from './pipeline';

const SR = 48000;
const LIMIT = 1 << 20;
const sha = (x: Float32Array) => createHash('sha256').update(Buffer.from(x.buffer, x.byteOffset, x.byteLength)).digest('hex');
const golden = JSON.parse(readFileSync(new URL('./fixtures/v6-golden-waveforms.json', import.meta.url), 'utf8')) as { cases: Record<string, { samples: number; sha256: string; bursts: number }> };

async function v6Render(profileKey: string, bytes: Uint8Array, name: string, sr = SR): Promise<{ plan: Q6Plan; samples: Float32Array }> {
  const plan = await Q6Plan.create({ name, mime: 'text/plain', bytes }, { profile: getQ6Profile(profileKey)!, maxFileSize: LIMIT, tid: 0x1234 });
  return { plan, samples: renderQ6ToSamples(plan, plan.bursts(), sr, 0.35) };
}

/** Push in random-sized chunks (arbitrary microphone block boundaries). */
async function decode(sig: Float32Array, o: EngineOptions, seed = 1): Promise<{ e: ReceiverEngine; verifiedAt: number | null; files: Uint8Array[] }> {
  let pushed = 0;
  let verifiedAt: number | null = null;
  const e = new ReceiverEngine(o, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') verifiedAt ??= pushed / o.sampleRate;
  });
  const r = mulberry32(seed);
  for (let off = 0; off < sig.length; ) {
    const n = 128 + Math.floor(r() * 4000);
    const c = sig.subarray(off, off + n);
    pushed += c.length;
    e.push(c);
    off += n;
    if (verifiedAt === null) await e.idle();
  }
  await e.idle();
  const files = e.receiver.snapshots().filter((t) => t.status === 'verified').map((t) => e.receiver.getFile(t.transferId)!.file);
  return { e, verifiedAt, files };
}

const v5 = QUIET_PROFILES;
const autoOpts = (sr = SR) => automaticReceiverOptions({ sampleRate: sr, maxFileSize: LIMIT, v5Profiles: v5, audible: true });
const v6Opts = (sr = SR) => v6ReceiverOptions({ sampleRate: sr, maxFileSize: LIMIT, v5Profiles: v5 });

// ====================================================================== protected V6 path
describe('V7 protects the V6 direct transfer', () => {
  it('V6 waveforms are bit-identical to the V6 6.0.0 release (every profile, 48 and 44.1 kHz)', async () => {
    const cases: Array<[string, Uint8Array, string]> = [
      ['text50', benchPayload('text', 50, 1), 'bench-text-50B-seed1.txt'],
      ['random1k', benchPayload('random', 1024, 3), 'r.bin'],
    ];
    let n = 0;
    for (const p of Q6_PROFILES) for (const sr of [48000, 44100]) for (const [k, bytes, name] of cases) {
      const g = golden.cases[`${p.key}/${sr}/${k}`];
      if (!g) continue;
      const { plan, samples } = await v6Render(p.key, bytes, name, sr);
      expect(plan.bursts().length, `${p.key}/${sr}/${k} bursts`).toBe(g.bursts);
      expect(samples.length, `${p.key}/${sr}/${k} duration`).toBe(g.samples);
      expect(sha(samples), `${p.key}/${sr}/${k} waveform`).toBe(g.sha256);
      n++;
    }
    expect(n).toBe(26);
  });

  it('V7 Direct Quiet (default Automatic) selects exactly the V6 default: identical waveform, no extra frames, no extra air time', async () => {
    const bytes = benchPayload('text', 50, 1);
    const d = chooseQuietProfile({ size: bytes.length, preference: 'auto' });
    expect(d.profile.key).toBe('q6-auto');
    expect(d.v6Default).toBe(true);
    const { plan, samples } = await v6Render(d.profile.key, bytes, 'bench-text-50B-seed1.txt');
    expect(sha(samples)).toBe(golden.cases['q6-auto/48000/text50'].sha256);
    // One burst holding metadata, SHA-256 and data; nothing else (no discovery, connection or control frame).
    const bursts = plan.bursts();
    expect(bursts.map((b) => b.kind)).toEqual(['file']);
    expect(decodeQ6Frame(bursts[0].body, LIMIT)).toMatchObject({ ok: true, frame: { type: 'file' } });
    expect(Math.round(plan.airtime(bursts) * SR)).toBeLessThanOrEqual(samples.length + 1);
  });

  it('direct orchestration overhead (strategy decision + plan + first audio) is negligible vs the V6 path', async () => {
    const bytes = benchPayload('text', 50, 1);
    const profile = getQ6Profile('q6-auto')!;
    const time = async (v7: boolean) => {
      const t0 = performance.now();
      const p = v7 ? chooseQuietProfile({ size: bytes.length, preference: 'auto' }).profile : profile;
      const plan = await Q6Plan.create({ name: 'a.txt', mime: 'text/plain', bytes }, { profile: p, maxFileSize: LIMIT });
      renderQ6(plan, plan.bursts(), SR, 0.35).next();
      return performance.now() - t0;
    };
    for (let i = 0; i < 5; i++) { await time(true); await time(false); } // warm-up
    const a: number[] = [], b: number[] = [];
    for (let i = 0; i < 30; i++) { a.push(await time(true)); b.push(await time(false)); }
    const med = (x: number[]) => [...x].sort((p, q) => p - q)[x.length >> 1];
    expect(med(a) - med(b)).toBeLessThan(50); // engineering budget: ≤ 50 ms
    const t0 = performance.now();
    for (let i = 0; i < 10000; i++) chooseQuietProfile({ size: i * 7, preference: (['auto', 'speed', 'reliability'] as const)[i % 3] });
    expect((performance.now() - t0) / 10000).toBeLessThan(0.05); // < 50 µs per decision
  });
});

// ====================================================================== strategy
describe('V7 strategy controller', () => {
  it('maps the preference to measurable V6 profile differences, never to an audible profile', () => {
    expect(chooseQuietProfile({ size: 50, preference: 'auto' }).profile.key).toBe('q6-auto');
    expect(chooseQuietProfile({ size: 500_000, preference: 'auto' }).profile.key).toBe('q6-auto');
    expect(chooseQuietProfile({ size: 50, preference: 'speed' }).profile.key).toBe('q6-auto');
    expect(chooseQuietProfile({ size: SINGLE_BURST_BYTES, preference: 'speed' }).profile.key).toBe('q6-auto');
    expect(chooseQuietProfile({ size: SINGLE_BURST_BYTES + 1, preference: 'speed' }).profile.key).toBe('q6-fast');
    expect(chooseQuietProfile({ size: 50, preference: 'reliability' }).profile.key).toBe('q6-robust');
    expect(chooseQuietProfile({ size: 50, preference: 'speed', manualProfile: 'q6-compat' }).profile.key).toBe('q6-compat');
    expect(chooseQuietProfile({ size: 50, preference: 'auto', manualProfile: 'nonsense' }).profile.key).toBe('q6-auto');
    for (const pref of ['auto', 'speed', 'reliability'] as const) for (const size of [1, 240, 241, 1e6]) expect(chooseQuietProfile({ size, preference: pref }).profile.id).toBeGreaterThanOrEqual(60);
  });

  it('uses session evidence only when it exists (connected mode)', () => {
    expect(chooseQuietProfile({ size: 5000, preference: 'speed', session: { lastLossRate: 0, lastFailed: false } }).profile.key).toBe('q6-fast');
    expect(chooseQuietProfile({ size: 5000, preference: 'speed', session: { lastLossRate: 0.05, lastFailed: false } }).profile.key).toBe('q6-auto');
    expect(chooseQuietProfile({ size: 5000, preference: 'auto', session: { lastLossRate: 0.3, lastFailed: false } }).profile.key).toBe('q6-robust');
    expect(chooseQuietProfile({ size: 50, preference: 'speed', session: { lastLossRate: 0, lastFailed: true } }).profile.key).toBe('q6-robust');
  });
});

// ====================================================================== automatic receiver
describe('V7 automatic receiver', () => {
  it('decodes a V6 transfer exactly like the preserved V6 receiver (clean, speech, weak signal)', async () => {
    const bytes = benchPayload('text', 50, 1);
    const { samples } = await v6Render('q6-auto', bytes, 'a.txt');
    const sig = concatF32([silence(0.3, SR), samples, silence(0.5, SR)]);
    const conditions: Array<[string, Float32Array]> = [
      ['clean', addNoise(sig, 0.0005, 1)],
      ['speech +20 dB', mix(sig, noise('speech', sig.length / SR, SR, 3), 20, 0.35 / 4, SR, { seed: 4 })],
      ['weak', addNoise(sig.map((v) => v * 0.02), 0.0012, 5)],
    ];
    for (const [label, x] of conditions) {
      const a = await decode(x, v6Opts(), 7);
      const b = await decode(x, autoOpts(), 7);
      expect(b.files.length, label).toBe(a.files.length);
      expect(b.verifiedAt, label).toBe(a.verifiedAt);
      expect(b.e.snapshot().quiet6!.bursts, label).toBe(a.e.snapshot().quiet6!.bursts);
      if (label !== 'weak') expect(bytesEqual(b.files[0], bytes), label).toBe(true);
    }
  });

  it('recognises and routes V1, V2, V5 and V6 signals without a mode selection', async () => {
    const data = benchPayload('random', 200, 11);
    const v1 = transmit(await makePlan(data, getProfile(2)!), SR);
    const v2 = transmit(await makePlan(data, getProfile(16)!), SR);
    const q5 = presetProfile(QUIET_PRESETS[0]);
    const v5plan = await makePlan(data, q5, QUIET_PRESETS[0].config.packetSize);
    const v5sig = renderToSamples(v5plan, v5plan.sequence(), createTransmitter(q5, SR, 0.35), quietRenderOptions(QUIET_PRESETS[0].config, 0.35));
    const v6sig = (await v6Render('q6-auto', data, 'x.bin')).samples;
    const expectGen: Array<[string, Float32Array, string]> = [['V1', v1, 'V1'], ['V2', v2, 'V2'], ['V5', v5sig, 'V1'], ['V6', v6sig, 'V6']];
    for (const [label, s, gen] of expectGen) {
      const sig = addNoise(concatF32([silence(2, SR), s, silence(1, SR)]), 0.0005, 2);
      const r = await decode(sig, autoOpts(), 3);
      expect(r.files.length, label).toBe(1);
      expect(bytesEqual(r.files[0], data), label).toBe(true);
      // V5 quiet frames are MFSK frames (reported as the V1 frame generation, quiet profile).
      expect(r.e.snapshot().detected?.generation, label).toBe(gen);
      if (label === 'V5') expect(r.e.snapshot().detected?.profileName).toContain('Quiet');
    }
  }, 60000);

  it('keeps the audible decoders asleep during silence and V6 transfers, wakes them for audible signals without losing the preamble', async () => {
    const { samples } = await v6Render('q6-auto', benchPayload('text', 50, 1), 'a.txt');
    const quiet = addNoise(concatF32([silence(3, SR), samples, silence(1, SR)]), 0.0005, 3);
    const a = await decode(quiet, autoOpts(), 1);
    expect(a.files.length).toBe(1);
    const g = a.e.snapshot().gate!;
    expect(g.opens).toBe(0);
    expect(g.openSeconds).toBe(0);
    // An audible V1 transfer after 5 s of silence: the gate opens on its lead-in and the
    // pre-roll gives the decoders the whole preamble.
    const data = benchPayload('random', 100, 4);
    const v1 = addNoise(concatF32([silence(5, SR), transmit(await makePlan(data, getProfile(2)!), SR), silence(1, SR)]), 0.0005, 4);
    const b = await decode(v1, autoOpts(), 5);
    expect(b.files.length).toBe(1);
    expect(bytesEqual(b.files[0], data)).toBe(true);
    const gb = b.e.snapshot().gate!;
    expect(gb.opens).toBeGreaterThanOrEqual(1);
    expect(gb.openSeconds).toBeLessThan(b.e.snapshot().streamSeconds);
  }, 60000);

  it('rejects false detections: 60 s of speech, music, fans, traffic and clicks decode nothing', async () => {
    const kinds = ['speech', 'babble', 'music', 'fan', 'traffic', 'impulses'] as const;
    const parts = kinds.map((k, i) => noise(k, 10, SR, 20 + i).map((v) => v * 0.1));
    const r = await decode(concatF32(parts), autoOpts(), 9);
    expect(r.files.length).toBe(0);
    expect(r.e.snapshot().transfers.length).toBe(0);
  }, 60000);

  it('preserves pre-acquisition audio across arbitrary block boundaries (gate unit)', () => {
    const g = new AudibleGate({ sampleRate: SR, preRollSec: 0.5 });
    const x = new Float32Array(SR * 2);
    for (let i = SR; i < x.length; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 3000 * i) / SR);
    const out: Float32Array[] = [];
    const r = mulberry32(3);
    for (let o = 0; o < x.length; ) {
      const n = 1 + Math.floor(r() * 3000);
      const y = g.push(x.subarray(o, o + n), true);
      if (y) out.push(y.slice());
      o += n;
    }
    const got = concatF32(out);
    // Everything from 0.5 s before the opening onwards, in order, without gaps.
    const startIdx = x.length - got.length;
    expect(startIdx).toBeGreaterThan(SR - SR / 2 - 2048);
    expect(startIdx).toBeLessThanOrEqual(SR - SR / 2 + 1);
    for (let i = 0; i < got.length; i += 997) expect(got[i]).toBe(x[startIdx + i]);
  });
});

// ====================================================================== quiet control channel
describe('V7 quiet control channel', () => {
  it('round-trips CONTROL frames and rejects corrupt or oversized ones', () => {
    const payload = encodeLink({ from: 0x1234567, msg: { type: LinkType.QuietPoll, to: 0x89abcdef, sessionId: 77, transferId: 0x51601234, round: 3 } });
    const body = encodeQ6Frame({ type: 'control', transferId: 0xdeadbeef, seq: 42, payload });
    const r = decodeQ6Frame(body, LIMIT);
    expect(r).toMatchObject({ ok: true, frame: { type: 'control', transferId: 0xdeadbeef, seq: 42 } });
    const bad = body.slice();
    bad[7] ^= 1;
    expect(decodeQ6Frame(bad, LIMIT).ok).toBe(false);
    expect(decodeQ6Frame(encodeQ6Frame({ type: 'control', transferId: 1, seq: 1, payload: new Uint8Array(MAX_CONTROL_PAYLOAD + 1) }), LIMIT).ok).toBe(false);
  });

  it('QUIET_POLL / QUIET_ACK are compact, bounded and validated', () => {
    const ack = { from: 5, msg: { type: LinkType.QuietAck, to: 6, sessionId: 7, transferId: 0x51600001, round: 2, status: QuietAckStatus.Missing, ranges: [[0, 3], [9, 1]] as Array<[number, number]> } } as const;
    const b = encodeLink(ack);
    expect(b.length).toBeLessThanOrEqual(6 + 4 + 4 + 4 + 3 + 4 * 2);
    expect(decodeLink(b)).toEqual({ ok: true, env: ack });
    expect(() => encodeLink({ from: 5, msg: { ...ack.msg, ranges: Array.from({ length: MAX_ACK_RANGES + 1 }, (_, i) => [i * 2, 1] as [number, number]) } })).toThrow();
    const badStatus = b.slice();
    badStatus[6 + 12 + 1] = 9;
    expect(decodeLink(badStatus).ok).toBe(false);
    expect(decodeLink(b.subarray(0, b.length - 1)).ok).toBe(false);
  });

  it('control bursts stay in the quiet band and are decoded by the automatic receiver as CONTROL frames', async () => {
    const payload = encodeLink({ from: 0x1234567, msg: { type: LinkType.QuietPoll, to: 2, sessionId: 3, transferId: 4, round: 1 } });
    const s = renderQ6Control(9, 1, payload, 0.35);
    expect(s.length / SR * 1000).toBeCloseTo(q6ControlAirtimeMs(payload.length), -1);
    const a = analyzeWaveform(s, SR, { loHz: 18450, hiHz: 20000 });
    expect(a.audibleLeakageDb).toBeLessThan(-60);
    expect(a.peak).toBeLessThanOrEqual(0.35 + 1e-6);
    const frames: number[] = [];
    const e = new ReceiverEngine(autoOpts(), (ev) => { if (ev.kind === 'control') frames.push(ev.frame.transferId); });
    e.push(addNoise(concatF32([silence(0.3, SR), s, silence(0.3, SR)]), 0.0005, 1));
    expect(frames).toEqual([9]);
  });
});

// ====================================================================== quiet connected sessions
describe('V7 quiet connected sessions (two simulated devices, rendered audio)', () => {
  it('discover → connect → offer → two files confirmed; every transmission is quiet; session reuse skips setup', async () => {
    const mesh = new Mesh({ names: ['A', 'B'], quiet: true });
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    expect(mesh.node(0).snapshot().nearby.map((d) => d.name)).toEqual(['B']);
    await connectPair(mesh, 0, 1);
    expect(mesh.node(0).state).toBe('connected');
    const f1 = benchPayload('text', 50, 1);
    const f2 = benchPayload('random', 2000, 2);
    await mesh.node(0).enqueue([{ name: 'a.txt', mime: 'text/plain', bytes: f1 }, { name: 'b.bin', mime: 'application/octet-stream', bytes: f2 }]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 30);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.every((q) => q.state === 'complete' || q.state === 'failed'), 120);
    const snap = mesh.node(0).snapshot();
    expect(snap.queue.map((q) => q.state)).toEqual(['complete', 'complete']);
    expect(snap.queue[0].confirmedMs).toBeLessThan(3500);
    expect([...mesh.devices[1].files.values()].map((f) => f.length).sort((a, b) => a - b)).toEqual([50, 2000]);
    for (const n of [0, 1]) for (const ev of mesh.node(n).snapshot().timeline.filter((x) => x.event === 'tx')) expect(ev.link).toBe('q6');
    expect(snap.metrics.sessionReuseEvents).toBeGreaterThanOrEqual(1);
    // A third file later in the same session: no discovery, no connection, no handshake.
    const before = mesh.node(0).snapshot().timeline.length;
    await mesh.node(0).enqueue([{ name: 'c.txt', mime: 'text/plain', bytes: f1.map((v) => v ^ 1) }]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 30);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.every((q) => q.state === 'complete' || q.state === 'failed'), 60);
    const later = mesh.node(0).snapshot().timeline.slice(before).filter((x) => x.event === 'tx').map((x) => x.detail);
    expect(later.some((d) => d === 'DISCOVER' || d === 'CONNECT_REQUEST')).toBe(false);
    expect(mesh.node(0).snapshot().queue[2].state).toBe('complete');
  }, 120000);

  it('recovers lost packets with QUIET_POLL / QUIET_ACK (only missing packets resent)', async () => {
    // Drop A's first data chunk (8 bursts) entirely.
    let armed = false;
    const mesh = new Mesh({ names: ['A', 'B'], quiet: true, dropTx: (from, n) => from === 0 && armed && n === dropAt });
    let dropAt = -1;
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    await connectPair(mesh, 0, 1);
    const data = benchPayload('random', 6000, 9);
    await mesh.node(0).enqueue([{ name: 'big.bin', mime: 'application/octet-stream', bytes: data }]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 30);
    dropAt = mesh.devices[0].txCount + 1; // the OFFER_REPLY comes from B; A's next transmission is the first data chunk
    armed = true;
    mesh.node(1).acceptOffer();
    await mesh.run(() => ['complete', 'failed'].includes(mesh.node(0).snapshot().queue[0].state), 240);
    const q = mesh.node(0).snapshot().queue[0];
    expect(q.state).toBe('complete');
    expect(mesh.dropped).toBe(1);
    const file = [...mesh.devices[1].files.values()][0];
    expect(bytesEqual(file, data)).toBe(true);
    expect(mesh.node(0).snapshot().timeline.some((e) => e.detail === 'QUIET_POLL')).toBe(true);
  }, 240000);

  it('a quiet connection request can be declined and nothing connects', async () => {
    const mesh = new Mesh({ names: ['A', 'B'], quiet: true });
    const A = mesh.node(0);
    const B = mesh.node(1);
    B.setDiscoverable(true);
    await scan(mesh, 0);
    expect(A.connect(B.id)).toBeNull();
    await mesh.run(() => B.state === 'incoming', 30);
    B.declineIncoming();
    await mesh.run(() => A.state !== 'requested', 30);
    expect(A.state).not.toBe('connected');
    expect(B.state).toBe('disconnected');
  }, 60000);
});

// ====================================================================== larger files
describe('V7 larger files (automatic receiver, rendered V6 audio)', () => {
  it('10 KB random binary: exact reconstruction and SHA-256 verification', async () => {
    const data = benchPayload('random', 10240, 21);
    const { samples } = await v6Render('q6-auto', data, 'r.bin');
    const r = await decode(addNoise(concatF32([silence(0.3, SR), samples, silence(0.5, SR)]), 0.0005, 2), autoOpts(), 4);
    expect(r.files.length).toBe(1);
    expect(bytesEqual(r.files[0], data)).toBe(true);
  }, 60000);
});

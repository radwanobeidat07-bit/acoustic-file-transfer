/**
 * V3 protocol and session tests.
 *  Stage B — control message codec, capability negotiation, malformed input.
 *  Stage C — selective repeat (bitmaps, lost ACKs, completion confirmation).
 *  Stage D — full bidirectional sessions over simulated acoustic channels (rendered audio).
 *  Stage E — adaptive behaviour (weak/strong channels, degradation and recovery, fallback).
 *  Stage H — malformed / hostile control input.
 */
import { describe, expect, it } from 'vitest';
import { getMfskProfile } from '../src/modem/profiles';
import { LinkController, REQUIRED_DB } from '../src/protocol/adaptive/linkController';
import { controlFrameBytes } from '../src/protocol/session/air';
import {
  AckStatus,
  bitmapMissing,
  buildBitmap,
  Cap,
  ControlType,
  decodeControl,
  encodeControl,
  intersectCaps,
  MAX_BITMAP_BITS,
  type ChannelReport,
  type ControlEnvelope,
} from '../src/protocol/session/control';
import { CONTROL_FEC, localCapabilities } from '../src/protocol/session/links';
import { ReceiverSession } from '../src/protocol/session/receiverSession';
import { FrameCodec } from '../src/protocol/frameCodec';
import { TransferReceiver } from '../src/transfer/receiver';
import { addNoise, randomBytes } from './helpers';
import { finished, sessionPair, type SimChannel } from './sim';

const SR = 48000;
const caps = localCapabilities(48000, 1 << 20, true);
const report = (db: number, loHz = 1000, hiHz = 16000): ChannelReport => ({ loHz, hiHz, groupDb: new Array(16).fill(db), snrDb: db, evmDb: -db, clockPpm: 0, sync: 1 });

/** Channel that adds noise only between `from` and `to` seconds (deterministic). */
const interference = (from: number, to: number, rms: number): SimChannel => (x, t0) => {
  const y = x.slice();
  let s = Math.floor(t0 * 1000) + 1;
  for (let i = 0; i < y.length; i++) {
    const t = t0 + i / SR;
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    if (t >= from && t < to) y[i] += rms * ((s / 0x7fffffff) * 2 - 1) * 1.7;
  }
  return y;
};
const mute = (from: number, to: number): SimChannel => (x, t0) => x.map((v, i) => (t0 + i / SR >= from && t0 + i / SR < to ? 0 : v));

describe('Stage B: control messages and capabilities', () => {
  const envs: ControlEnvelope[] = [
    { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Hello, body: { caps, fileSize: 1000, payloadSize: 800, packetCount: 2, probeMs: 650 } } },
    { direction: 'toSender', epoch: 0, msg: { type: ControlType.HelloAck, body: { caps, received: 3, helloReport: report(20, 1500, 6000), probeReport: report(18) } } },
    { direction: 'toReceiver', epoch: 4, msg: { type: ControlType.Poll, body: { sentUpTo: 40, packetCount: 100, framesSent: 24, final: false, compactDone: false, replyRobust: false } } },
    {
      direction: 'toSender',
      epoch: 4,
      msg: {
        type: ControlType.Ack,
        body: { inReplyTo: 9, status: AckStatus.Receiving, received: 30, base: 12, bitmapBits: 28, bitmap: buildBitmap((s) => s % 5 === 0, 12, 40).bytes, framesOk: 20, framesBad: 4, bursts: 3, link: report(14), shaPrefix: null },
      },
    },
    { direction: 'toReceiver', epoch: 1, msg: { type: ControlType.Cancel, body: { reason: 1 } } },
  ];
  for (const env of envs) {
    it(`round-trips ${ControlType[Object.keys(ControlType).find((k) => ControlType[k as keyof typeof ControlType] === env.msg.type) as keyof typeof ControlType] ? env.msg.type : env.msg.type}`, () => {
      const r = decodeControl(encodeControl(env));
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.env).toEqual(env);
      expect(encodeControl(env).length).toBeLessThan(80); // compact: no verbose encodings
    });
  }

  it('quantises reports to 2 dB steps and bounds values', () => {
    const r = decodeControl(encodeControl({ direction: 'toSender', epoch: 0, msg: { type: ControlType.HelloAck, body: { caps, received: 0, helloReport: { ...report(0), groupDb: [3, 40, -5, 7.9, ...new Array(12).fill(10)] }, probeReport: null } } }));
    expect(r.ok && r.env.msg.type === ControlType.HelloAck && r.env.msg.body.helloReport!.groupDb.slice(0, 4)).toEqual([2, 30, 0, 6]);
  });

  it('missing-packet bitmaps are exact and bounded', () => {
    const miss = new Set([12, 13, 20, 39]);
    const bm = buildBitmap((s) => miss.has(s), 12, 40);
    expect(bitmapMissing(12, bm.bits, bm.bytes)).toEqual([12, 13, 20, 39]);
    expect(buildBitmap(() => true, 0, 100000).bits).toBe(MAX_BITMAP_BITS);
  });

  it('capability intersection limits the configuration the sender may choose', () => {
    const v1only = { flags: Cap.MfskV1, maxHz: 20000, maxFileSize: 1 << 20 };
    const c1 = new LinkController({ preference: 'speed', caps: intersectCaps(caps, v1only) });
    expect(c1.initial(report(30)).kind).toBe('mfsk');
    const v2only = { flags: Cap.MfskV1 | Cap.OfdmV2, maxHz: 20000, maxFileSize: 1 << 20 };
    const c2 = new LinkController({ preference: 'speed', caps: intersectCaps(caps, v2only) });
    const cfg = c2.initial(report(30));
    expect(cfg.kind === 'ofdm' && cfg.params.bitMap).toBeFalsy(); // no bit loading for a V2-only peer
    expect(cfg.kind === 'ofdm' && cfg.params.bitsPerCarrier).toBeLessThanOrEqual(4);
    const lowRate = { ...caps, maxHz: 9000 };
    const c3 = new LinkController({ preference: 'auto', caps: intersectCaps(caps, lowRate) });
    const cfg3 = c3.initial(report(30));
    expect(cfg3.kind === 'ofdm' && cfg3.params.hiHz).toBeLessThanOrEqual(8500);
  });
});

describe('Stage E (unit): link controller decisions', () => {
  it('weak channel → conservative; strong → fast; preference ordering holds', () => {
    const rate = (pref: 'reliability' | 'auto' | 'speed', db: number) => new LinkController({ preference: pref, caps }).initial(report(db)).infoRate;
    expect(new LinkController({ preference: 'auto', caps }).initial(report(4)).kind).toBe('mfsk');
    expect(rate('auto', 30)).toBeGreaterThan(rate('auto', 14));
    expect(rate('speed', 30)).toBeGreaterThan(rate('auto', 30));
    expect(rate('auto', 30)).toBeGreaterThan(rate('reliability', 30));
  });

  it('disables unusable groups and trims the band', () => {
    const r: ChannelReport = { ...report(25), groupDb: [0, 0, 20, 25, 25, 25, 25, 25, 25, 25, 25, 25, 25, 0, 0, 0] };
    const cfg = new LinkController({ preference: 'auto', caps }).initial(r);
    expect(cfg.kind).toBe('ofdm');
    if (cfg.kind === 'ofdm') {
      expect(cfg.params.loHz).toBeGreaterThan(2500);
      expect(cfg.params.hiHz).toBeLessThan(13500);
    }
  });

  it('uses the measured thresholds table (monotone in bits and rate)', () => {
    for (const r of [1, 2, 3, 4] as const) for (const [a, b] of [[1, 2], [2, 4], [4, 6], [6, 8]]) expect(REQUIRED_DB[r][a]).toBeLessThanOrEqual(REQUIRED_DB[r][b]);
    for (const b of [1, 2, 4, 6]) expect(REQUIRED_DB[1][b]).toBeLessThanOrEqual(REQUIRED_DB[3][b]);
  });

  it('downshifts fast, upshifts slowly with cooldown, and does not oscillate on a steady channel', () => {
    const c = new LinkController({ preference: 'auto', caps });
    const start = c.initial(report(28));
    const afterLoss = c.onFeedback({ sent: 20, ok: 6, bad: 14, link: report(28) });
    expect(afterLoss.infoRate).toBeLessThan(start.infoRate);
    // Steady clean channel: count configuration changes over many windows.
    let changes = 0;
    let prev = afterLoss.label;
    for (let i = 0; i < 30; i++) {
      const cfg = c.onFeedback({ sent: 20, ok: 20, bad: 0, link: report(28) });
      if (cfg.label !== prev) changes++;
      prev = cfg.label;
    }
    expect(changes).toBeLessThanOrEqual(3);
    expect(c.current.infoRate).toBeGreaterThanOrEqual(afterLoss.infoRate);
  });

  it('falls back step by step to V1 MFSK under persistent loss', () => {
    const c = new LinkController({ preference: 'auto', caps });
    c.initial(report(28));
    let cfg = c.current;
    for (let i = 0; i < 12 && cfg.kind === 'ofdm'; i++) cfg = c.onFeedback({ sent: 16, ok: 0, bad: 0, link: null });
    expect(cfg.kind).toBe('mfsk');
    expect(c.events.some((e) => /fallback step 3/.test(e.message))).toBe(true);
  });
});

describe('Stage H: hostile and malformed control input', () => {
  it('rejects malformed, oversized and unknown messages without throwing', () => {
    expect(decodeControl(new Uint8Array([9, 1, 0, 0])).ok).toBe(false);
    expect(decodeControl(new Uint8Array([3, 99, 0, 0])).ok).toBe(false);
    expect(decodeControl(new Uint8Array([3, 7, 0, 0, 0xff, 0xff])).ok).toBe(false); // probe filler 65535
    const ack = encodeControl({
      direction: 'toSender',
      epoch: 0,
      msg: { type: ControlType.Ack, body: { inReplyTo: 1, status: 0, received: 0, base: 0, bitmapBits: 8, bitmap: new Uint8Array(1), framesOk: 0, framesBad: 0, bursts: 0, link: null, shaPrefix: null } },
    });
    const hostile = ack.slice();
    hostile[15] = 0xff; // bitmapBits high byte → 65k bits
    expect(decodeControl(hostile).ok).toBe(false);
    for (let i = 0; i < 2000; i++) expect(() => decodeControl(randomBytes(1 + (i % 90), i))).not.toThrow();
  });

  it('receiver answers each request once, ignores its own direction and malformed payloads', () => {
    const timers: Array<() => void> = [];
    let sent = 0;
    const io = { now: () => 0, setTimer: (_ms: number, cb: () => void) => (timers.push(cb), timers.length), clearTimer: () => {}, transmit: async () => void sent++ };
    const rx = new ReceiverSession({ io, receiver: new TransferReceiver({ maxFileSize: 1 << 20 }), caps });
    const codec = new FrameCodec(CONTROL_FEC);
    const mk = (env: ControlEnvelope, seq: number) => codec.decode(controlFrameBytes(codec, 77, seq, env));
    const poll: ControlEnvelope = { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Poll, body: { sentUpTo: 0, packetCount: 4, framesSent: 0, final: false } } };
    const f = mk(poll, 5);
    if (!f.ok) throw new Error('codec');
    rx.handleControl(f.frame, { kind: 'ofdm', t: 0 });
    rx.handleControl(f.frame, { kind: 'ofdm', t: 0 }); // duplicate decode of the same message
    const echo = mk({ ...poll, direction: 'toSender' }, 6);
    if (echo.ok) rx.handleControl(echo.frame, { kind: 'ofdm', t: 0 }); // own-direction message
    rx.handleControl({ ...f.frame, seq: 8, payload: new Uint8Array([3, 4, 0, 0, 1]) }, { kind: 'ofdm', t: 0 });
    expect(timers.length).toBe(1);
  });
});

describe('Stage D/E: bidirectional acoustic sessions (simulated audio both ways)', () => {
  it('clean channel: calibrates, transfers, receiver confirms; faster than V2 one-way Balanced', async () => {
    const bytes = randomBytes(20000, 1);
    const p = await sessionPair({ bytes });
    p.sender.start();
    await p.sim.run(() => finished(p), 120);
    const s = p.sender.snapshot();
    expect(s.state).toBe('complete');
    expect(s.receiverConfirmed).toBe(true);
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)?.file).toEqual(bytes);
    expect(s.retransmittedFrames).toBe(0);
    // V2 Balanced one-way goodput in simulation is 5.58 kbit/s (docs/BENCHMARKS.md).
    expect(s.ackedGoodputBps!).toBeGreaterThan(8000);
  }, 120000);

  it('tiny file skips calibration (no probe) and still completes', async () => {
    const bytes = new TextEncoder().encode('Hello V3 🔊');
    const p = await sessionPair({ bytes });
    p.sender.start();
    await p.sim.run(() => finished(p), 60);
    expect(p.sender.state).toBe('complete');
    expect(p.receiver.snapshot().probeMeasured).toBe(false);
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)?.file).toEqual(bytes);
  }, 60000);

  it('temporary interference: adapts down, retransmits only missing packets, recovers speed, completes', async () => {
    const bytes = randomBytes(150000, 3);
    const p = await sessionPair({ bytes, forward: interference(12, 32, 0.1) });
    p.sender.start();
    await p.sim.run(() => finished(p), 600);
    const s = p.sender.snapshot();
    expect(s.state).toBe('complete');
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)?.file).toEqual(bytes);
    const msgs = s.adaptations.map((a) => a.message).join('\n');
    expect(msgs).toMatch(/Reduced speed/);
    expect(msgs).toMatch(/Increased speed/);
    // Selective repeat: retransmissions are a fraction of the file, never a full resend.
    expect(s.retransmittedFrames).toBeGreaterThan(0);
    expect(s.retransmittedFrames).toBeLessThan(p.plan.meta.packetCount / 2);
    expect(s.config!.kind).toBe('ofdm');
  }, 300000);

  it('OFDM unusable: handshake falls back to MFSK control and data, file still delivered', async () => {
    const bytes = randomBytes(600, 4);
    const p = await sessionPair({ bytes, forward: (x) => addNoise(x, 0.22, 9), reverse: (x) => addNoise(x, 0.22, 10) });
    p.sender.start();
    await p.sim.run(() => finished(p), 600);
    expect(p.sender.state).toBe('complete');
    expect(p.sender.snapshot().config!.kind).toBe('mfsk');
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)?.file).toEqual(bytes);
  }, 300000);

  it('lost ACKs are recovered with status polls (reverse channel drops replies)', async () => {
    const bytes = randomBytes(12000, 5);
    let n = 0;
    const p = await sessionPair({ bytes, dropTx: (who) => who === 'b' && ++n % 3 === 2 });
    p.sender.start();
    await p.sim.run(() => finished(p), 300);
    expect(p.sender.state).toBe('complete');
    expect(p.sim.dropped).toBeGreaterThan(0);
    expect(p.sender.snapshot().timeouts).toBeGreaterThan(0);
  }, 300000);

  it('lost completion confirmation: sender re-polls and the receiver repeats the confirmation', async () => {
    const bytes = randomBytes(3000, 6);
    let droppedFinal = false;
    let p: Awaited<ReturnType<typeof sessionPair>>;
    p = await sessionPair({
      bytes,
      dropTx: (who) => {
        if (who === 'b' && !droppedFinal && p.rxEngine.receiver.transferInfo(p.plan.transferId)?.status === 'verified') return (droppedFinal = true);
        return false;
      },
    });
    p.sender.start();
    await p.sim.run(() => finished(p), 300);
    expect(droppedFinal).toBe(true);
    expect(p.sender.state).toBe('complete');
    expect(p.sender.snapshot().receiverConfirmed).toBe(true);
  }, 300000);

  it('long interruption → interrupted state keeps progress; resume sends only what is missing', async () => {
    const bytes = randomBytes(30000, 7);
    const p = await sessionPair({ bytes, forward: mute(10, 70), reverse: mute(10, 70), maxPollRetries: 3 });
    p.sender.start();
    await p.sim.run(() => p.sender.state === 'interrupted' || finished(p), 200);
    expect(p.sender.state).toBe('interrupted');
    const before = p.sender.snapshot();
    expect(before.acked).toBeGreaterThan(0);
    await p.sim.run(() => p.sim.t / SR > 72, 100);
    p.sender.resume();
    await p.sim.run(() => finished(p), 300);
    const after = p.sender.snapshot();
    expect(after.state).toBe('complete');
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)?.file).toEqual(bytes);
    // Packets confirmed before the interruption were never resent from scratch.
    expect(after.framesSent).toBeLessThan(before.framesSent + p.plan.meta.packetCount + 4);
  }, 300000);

  it('cancel: sender stops, receiver learns of the cancellation acoustically', async () => {
    const bytes = randomBytes(40000, 8);
    const p = await sessionPair({ bytes });
    p.sender.start();
    await p.sim.run(() => p.sender.snapshot().windows >= 1 && p.sender.state === 'awaitingAck', 60);
    p.sender.cancel();
    await p.sim.run(() => p.receiver.state === 'cancelled', 20);
    expect(p.sender.state).toBe('cancelled');
    expect(p.receiver.state).toBe('cancelled');
    expect(p.rxEngine.receiver.getFile(p.plan.transferId)).toBeNull();
  }, 120000);

  it('manual engineering mode: fixed legacy V1 MFSK configuration with V3 feedback', async () => {
    const bytes = randomBytes(300, 9);
    const p = await sessionPair({ bytes, fixed: { kind: 'mfsk', profileId: 2, epoch: 0, label: 'V1 MFSK (manual)', infoRate: 400 } });
    p.sender.start();
    await p.sim.run(() => finished(p), 300);
    expect(p.sender.state).toBe('complete');
    expect(p.sender.snapshot().config!.kind).toBe('mfsk');
    expect(getMfskProfile(2)).toBeTruthy();
  }, 300000);
});

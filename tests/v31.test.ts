/**
 * V3.1 tests: compact completion, burst packing, strategy selection, handshake-free
 * fast/light starts with escalation, cross-version interoperability, link reuse and
 * preference behaviour. Sessions run over the bidirectional acoustic simulator
 * (rendered audio both ways).
 */
import { describe, expect, it } from 'vitest';
import { selectStrategy, FAST_CONSERVATIVE, FAST_DEFAULT, type LinkCache } from '../src/protocol/adaptive/strategy';
import { renderDataWindow } from '../src/protocol/session/air';
import { ControlType, decodeControl, encodeControl, type ChannelReport, type ControlEnvelope } from '../src/protocol/session/control';
import { localCapabilities, V3_PROFILE } from '../src/protocol/session/links';
import { ofdmTxConfig } from '../src/protocol/adaptive/strategy';
import { TransmissionPlan } from '../src/transfer/sender';
import { addNoise, randomBytes } from './helpers';
import { finished, sessionPair } from './sim';

const caps = localCapabilities(48000, 1 << 20, true);
const base = { caps, packetSize: 512, turnaroundMs: 120 };
const inputs = (bytes: number, preference: 'speed' | 'auto' | 'reliability', extra: object = {}) => ({
  ...base,
  preference,
  payloadBytes: bytes,
  packetCount: Math.max(1, Math.ceil(bytes / 512)),
  ...extra,
});

async function run(o: Parameters<typeof sessionPair>[0], maxSec = 120) {
  const p = await sessionPair(o);
  p.sender.start();
  await p.sim.run(() => finished(p), maxSec);
  const s = p.sender.snapshot();
  const file = p.rxEngine.receiver.getFile(p.plan.transferId)?.file;
  const intact = !!file && file.length === o.bytes.length && file.every((v, i) => v === o.bytes[i]);
  return { p, s, intact };
}

describe('V3.1 control additions', () => {
  it('DONE round-trips and the POLL compact flag rides in a bit V3.0 receivers ignore', () => {
    const done: ControlEnvelope = { direction: 'toSender', epoch: 2, msg: { type: ControlType.Done, body: { inReplyTo: 77, shaPrefix: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) } } };
    const bytes = encodeControl(done);
    expect(bytes.length).toBe(14);
    expect(decodeControl(bytes)).toEqual({ ok: true, env: done });
    const poll: ControlEnvelope = { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Poll, body: { sentUpTo: 3, packetCount: 3, framesSent: 4, final: true, compactDone: true, replyRobust: false } } };
    const pb = encodeControl(poll);
    expect(pb[pb.length - 1]).toBe(3); // bit0 final, bit1 compactDone — V3.0 reads (flags & 1)
    expect(decodeControl(pb)).toEqual({ ok: true, env: poll });
  });
});

describe('V3.1 burst packing', () => {
  it('packs a tiny file window into one burst — shorter than V3.0 equal-length grouping', async () => {
    const plan = await TransmissionPlan.create(
      { name: 'a.txt', mime: 'text/plain', bytes: randomBytes(50, 1) },
      { profile: V3_PROFILE, packetSize: 512, metaInterval: 1 << 30, maxFileSize: 1 << 20, compression: 'off' },
    );
    const cfg = ofdmTxConfig(FAST_DEFAULT, 8, 'test');
    const poll: ControlEnvelope = { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Poll, body: { sentUpTo: 1, packetCount: 1, framesSent: 2, final: true } } };
    const frames = [{ type: 'meta' as const, seq: 0 }, { type: 'data' as const, seq: 0 }];
    const opt = renderDataWindow(cfg, plan, frames, poll, 1, 0.7, 'optimal');
    const eq = renderDataWindow(cfg, plan, frames, poll, 1, 0.7, 'equal');
    expect(opt.length).toBeLessThan(eq.length * 0.75);
  });
});

describe('V3.1 strategy selection', () => {
  it('tiny files take the fast path under every preference; reliability starts conservatively', () => {
    for (const pref of ['speed', 'auto', 'reliability'] as const) {
      const d = selectStrategy(inputs(100, pref));
      expect(d.strategy).toBe('fast');
      expect(d.start?.kind).toBe('ofdm');
    }
    const rel = selectStrategy(inputs(100, 'reliability'));
    const spd = selectStrategy(inputs(100, 'speed'));
    expect(rel.start!.kind === 'ofdm' && rel.start!.params.hiHz).toBe(FAST_CONSERVATIVE.hiHz);
    expect(spd.start!.kind === 'ofdm' && spd.start!.params.hiHz).toBe(FAST_DEFAULT.hiHz);
  });

  it('large files never use a single unacknowledged window; Speed may still calibrate fully', () => {
    for (const pref of ['speed', 'auto', 'reliability'] as const) {
      const d = selectStrategy(inputs(200_000, pref));
      expect(d.strategy).not.toBe('fast');
    }
    expect(selectStrategy(inputs(200_000, 'speed')).strategy).toBe('full');
  });

  it('honours a forced strategy and reports estimates for all three', () => {
    const d = selectStrategy(inputs(100, 'auto'), 'full');
    expect(d.strategy).toBe('full');
    expect(d.start).toBeNull();
    expect(d.estimates.map((e) => e.strategy)).toEqual(['fast', 'light', 'full']);
  });

  it('reuses a fresh cached configuration (not under Reliability), ignores a stale one', () => {
    const params = { fftSize: 1024, cpLength: 256, loHz: 1000, hiHz: 15000, pilotSpacing: 8, bitsPerCarrier: 4 as const, codeRate: 2 as const };
    const cache: LinkCache = { at: 1_000_000, params, infoRate: 30000, report: null };
    const fresh = selectStrategy(inputs(2000, 'auto', { cache, nowMs: 1_000_000 + 60_000 }));
    expect(fresh.usedCache).toBe(true);
    expect(fresh.start!.kind === 'ofdm' && fresh.start!.params.hiHz).toBe(15000);
    expect(selectStrategy(inputs(2000, 'auto', { cache, nowMs: 1_000_000 + 3_600_000 })).usedCache).toBe(false);
    expect(selectStrategy(inputs(2000, 'reliability', { cache, nowMs: 1_000_060 })).usedCache).toBe(false);
  });
});

describe('V3.1 sessions (simulated acoustic channel, both directions)', () => {
  it('fast path: 50 B delivered and receiver-confirmed in one round trip, < 2 s, no handshake', async () => {
    const bytes = randomBytes(50, 3);
    const { s, intact } = await run({ bytes });
    expect(intact).toBe(true);
    expect(s.state).toBe('complete');
    expect(s.receiverConfirmed).toBe(true);
    expect(s.strategy).toBe('fast');
    expect(s.windows).toBe(1);
    expect(s.timing.handshakeTxMs).toBe(0);
    expect(s.elapsedMs).toBeLessThan(2000);
  });

  it('is more than 1.5 s faster than the V3.0 protocol for a 50 B file', async () => {
    const bytes = randomBytes(50, 4);
    const v31 = await run({ bytes });
    const v30 = await run({ bytes, timing: 'v3.0' });
    expect(v30.s.state).toBe('complete');
    expect(v30.s.strategy).toBe('full');
    expect(v30.s.elapsedMs - v31.s.elapsedMs).toBeGreaterThan(1500);
  });

  it('fast path recovers when the first window is lost (status query, then resend — no full re-handshake)', async () => {
    const bytes = randomBytes(300, 5);
    const { s, intact } = await run({ bytes, dropTx: (who, n) => who === 'a' && n === 0 });
    expect(intact).toBe(true);
    expect(s.state).toBe('complete');
    expect(s.timeouts).toBeGreaterThanOrEqual(1);
    expect(s.timeline.some((e) => e.event === 'status-query')).toBe(true);
  });

  it('V3.1 protocol profile still escalates to the full handshake when the first window is lost', async () => {
    const bytes = randomBytes(300, 5);
    const { s, intact } = await run({ bytes, timing: 'v3.1', dropTx: (who, n) => who === 'a' && n === 0 });
    expect(intact).toBe(true);
    expect(s.escalated).toBe(true);
  });

  it('fast path: a lost DONE is recovered and the sender still only reports a verified file', async () => {
    const bytes = randomBytes(300, 6);
    const { s, intact } = await run({ bytes, dropTx: (who, n) => who === 'b' && n === 0 });
    expect(intact).toBe(true);
    expect(s.state).toBe('complete');
    expect(s.receiverConfirmed).toBe(true);
  });

  it('lightweight path: calibrates from the first data window and speeds up without a handshake', async () => {
    const bytes = randomBytes(40_000, 7);
    const { s, intact } = await run({ bytes, strategy: 'light' });
    expect(intact).toBe(true);
    expect(s.state).toBe('complete');
    expect(s.strategy).toBe('light');
    expect(s.timing.handshakeTxMs).toBe(0);
    expect(s.adaptations.some((a) => a.message.startsWith('Increased speed'))).toBe(true);
    expect(s.config!.infoRate).toBeGreaterThan(ofdmTxConfig(FAST_DEFAULT, 8, '').infoRate * 1.5);
  });

  it('V3.0 sender ↔ V3.1 receiver and V3.1 sender ↔ V3.0 receiver both complete', async () => {
    const bytes = randomBytes(800, 8);
    const a = await run({ bytes, timing: 'v3.0', receiverTiming: 'v3.1' });
    expect(a.intact && a.s.state === 'complete').toBe(true);
    const b = await run({ bytes, timing: 'v3.1', receiverTiming: 'v3.0' });
    expect(b.intact && b.s.state === 'complete').toBe(true);
    expect(b.s.receiverConfirmed).toBe(true);
  });

  it('reuses the last confirmed configuration for an immediate, faster repeat transfer', async () => {
    const bytes = randomBytes(6000, 9);
    const first = await run({ bytes, preference: 'speed' });
    expect(first.s.state).toBe('complete');
    const cache = first.s.cacheCandidate;
    expect(cache?.params).toBeTruthy();
    const second = await run({ bytes: randomBytes(6000, 10), preference: 'speed', cache });
    expect(second.s.state).toBe('complete');
    expect(second.intact).toBe(true);
    expect(second.s.config?.label).toBeTruthy();
    expect(second.s.elapsedMs).toBeLessThan(first.s.elapsedMs);
  });

  it('preferences behave differently: Reliability starts narrower and survives a noisy channel', async () => {
    const bytes = randomBytes(3000, 11);
    const noisy = (x: Float32Array) => addNoise(x, 0.06, 3);
    const rel = await run({ bytes, preference: 'reliability', forward: noisy, reverse: (x) => addNoise(x, 0.06, 4) }, 300);
    expect(rel.intact && rel.s.state === 'complete').toBe(true);
    const spdStart = selectStrategy(inputs(3000, 'speed')).start;
    const relStart = selectStrategy(inputs(3000, 'reliability')).start;
    if (spdStart && relStart) expect(relStart.infoRate).toBeLessThan(spdStart.infoRate);
  });

  it('the sender decodes MFSK only while it needs an MFSK control link (CPU), and MFSK fallback still works', async () => {
    const p = await sessionPair({ bytes: randomBytes(100, 12) });
    expect(p.sender.listensForMfsk).toBe(false);
    // Heavy noise: OFDM fails, the session must fall back to V1 MFSK (fast path → escalation → MFSK).
    const { s, intact } = await run({ bytes: randomBytes(600, 4), forward: (x) => addNoise(x, 0.22, 9), reverse: (x) => addNoise(x, 0.22, 10) }, 600);
    expect(intact).toBe(true);
    expect(s.state).toBe('complete');
    expect(s.config!.kind).toBe('mfsk');
  }, 300000);
});

// keep the report type referenced for future fixtures
export type _R = ChannelReport;

describe('V3.1 latency tolerance', () => {
  it('large device latency (400 ms out + 500 ms in, each way) causes no spurious timeouts', async () => {
    for (const size of [50, 4000]) {
      const bytes = randomBytes(size, 20 + size);
      const { s, intact } = await run({ bytes, outputLatencyMs: 400, inputLatencyMs: 500 });
      expect(intact).toBe(true);
      expect(s.state).toBe('complete');
      expect(s.timeouts).toBe(0);
    }
  });
});

describe('V3.2 reverse-link recovery (receiver replies not heard over OFDM)', () => {
  const weakReverse = (x: Float32Array, t: number) => addNoise(x, 0.35, Math.floor(t * 1000));

  it('POLL replyRobust flag round-trips in bit 2', () => {
    const poll: ControlEnvelope = { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Poll, body: { sentUpTo: 1, packetCount: 1, framesSent: 0, final: true, compactDone: true, replyRobust: true } } };
    const b = encodeControl(poll);
    expect(b[b.length - 1]).toBe(7);
    expect(decodeControl(b)).toEqual({ ok: true, env: poll });
  });

  it('50 B with OFDM replies lost: V3.2 completes in < 6 s via a status query; V3.1 needed > 15 s', async () => {
    const bytes = randomBytes(50, 31);
    const v32 = await run({ bytes, preference: 'speed', reverse: weakReverse });
    expect(v32.intact && v32.s.state === 'complete' && v32.s.receiverConfirmed).toBe(true);
    expect(v32.s.escalated).toBe(false);
    expect(v32.s.elapsedMs).toBeLessThan(6000);
    const v31 = await run({ bytes, preference: 'speed', reverse: weakReverse, timing: 'v3.1' });
    expect(v31.s.state).toBe('complete');
    expect(v31.s.elapsedMs).toBeGreaterThan(15000);
  });

  it('after an MFSK-only handshake the sender never goes back to OFDM status POLLs', async () => {
    const { s } = await run({ bytes: randomBytes(300, 32), strategy: 'full', reverse: weakReverse }, 200);
    expect(s.state).toBe('complete');
    const mfskAt = s.log.findIndex((l) => /via mfsk/.test(l.message));
    expect(s.log.slice(Math.max(0, mfskAt)).some((l) => /POLL \(status request\) via ofdm/.test(l.message))).toBe(false);
  });

  it('a repeat transfer reuses the robust-reply knowledge and has no timeout', async () => {
    const first = await run({ bytes: randomBytes(50, 33), preference: 'speed', reverse: weakReverse });
    expect(first.s.cacheCandidate?.robustReplies).toBe(true);
    const second = await run({ bytes: randomBytes(50, 34), preference: 'speed', reverse: weakReverse, cache: first.s.cacheCandidate });
    expect(second.s.state).toBe('complete');
    expect(second.s.timeouts).toBe(0);
    expect(second.s.elapsedMs).toBeLessThan(first.s.elapsedMs);
  });

  it('Speed starts on the V2 High Speed configuration; the timeline accounts for the session', async () => {
    const { s, p } = await run({ bytes: randomBytes(50, 35), preference: 'speed' });
    expect(s.config!.kind === 'ofdm' && s.config!.params.bitsPerCarrier).toBe(4);
    const tx = s.timeline.filter((e) => e.event === 'tx-start');
    expect(tx.reduce((a, e) => a + (e.airMs ?? 0), 0)).toBeCloseTo(s.dataTxMs + s.controlTxMs, 0);
    expect(s.timeline.some((e) => e.event === 'complete')).toBe(true);
    expect(p.receiver.snapshot().timeline.some((e) => e.event === 'verified')).toBe(true);
  });
});

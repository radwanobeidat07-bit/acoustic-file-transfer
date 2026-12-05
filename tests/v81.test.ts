/**
 * V8.1 tests: transfer coordination. Absorbing completion (DONE in any pass or state, playback
 * stopped), the first-pass checkpoint, stale answers, listen-window extension, bounded silent
 * recovery, the receiver's completed-transfer cache, sender phases, soft combining of reply
 * copies, the worker's feedback filter, the r⅔ Speed profile, and waveform-level two-device runs.
 */
import { describe, expect, it } from 'vitest';
import { convEncode } from '../src/dsp/convolutional';
import { scramble } from '../src/dsp/interleaver';
import { combineControlCopies, controlCopyDelta } from '../src/modem/quiet6/combine';
import { q6ControlBody } from '../src/modem/quiet6/control';
import { getQ6Profile, Q6_MODES, SCRAMBLE_Q6 } from '../src/modem/quiet6/params';
import { Q6Plan, type Q6Burst, type Q6Protection } from '../src/modem/quiet6/plan';
import { getProfile } from '../src/modem/profiles';
import type { SessionIO } from '../src/protocol/session/air';
import { TransferReceiver } from '../src/transfer/receiver';
import { TransmissionPlan } from '../src/transfer/sender';
import { encodeRepairMessage, isFeedbackPayload, isRepairPayload, type RepairMessage } from '../src/v71/repairMessages';
import { RepairRequester } from '../src/v71/repairRequester';
import { RepairSender, type RepairSenderIO } from '../src/v71/repairSender';
import { senderReport } from '../src/v71/report';
import { chooseV71 } from '../src/v71/strategy';
import { authenticateRepair } from '../src/security/controlAuth';
import { DEFAULT_SETTINGS, loadSettings } from '../src/settings';
import { mulberry32 } from '../src/utils/hash';
import { gaussian, randomBytes } from './helpers';
import { repairPair } from './v71repair';

const FAST = getQ6Profile('q6-fast')!;
const ROBUST = getQ6Profile('q6-robust')!;
const SPEED_PROT: Q6Protection = { ratio: 0.125, min: 1, groupMax: 32 };
const PROT: Q6Protection = { ratio: 0.25, min: 2, groupMax: 32 };

/** Deterministic clock; play() ends after the bursts' air time, or at once when aborted. */
class FakeIO implements RepairSenderIO {
  t = 0;
  private timers: Array<{ at: number; id: number; cb: () => void }> = [];
  private id = 1;
  played: Q6Burst[][] = [];
  aborts = 0;
  private ending: (() => void) | null = null;
  private endTimer = 0;
  constructor(private readonly plan: Q6Plan) {}
  now = () => this.t;
  setTimer = (ms: number, cb: () => void) => { const id = this.id++; this.timers.push({ at: this.t + ms, id, cb }); return id; };
  clearTimer = (id: number) => { this.timers = this.timers.filter((x) => x.id !== id); };
  play = (bursts: Q6Burst[]) => {
    this.played.push(bursts);
    return new Promise<void>((resolve) => {
      this.ending = resolve;
      this.endTimer = this.setTimer(this.plan.airtime(bursts) * 1000, () => { this.ending = null; resolve(); });
    });
  };
  abort = () => {
    this.aborts++;
    this.clearTimer(this.endTimer);
    const e = this.ending;
    this.ending = null;
    e?.();
  };
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      for (let i = 0; i < 4; i++) await Promise.resolve();
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.cb();
    }
    this.t = end;
    for (let i = 0; i < 4; i++) await Promise.resolve();
  }
}

async function makePlan(bytes: Uint8Array, profile = FAST, protection: Q6Protection = SPEED_PROT) {
  return Q6Plan.create({ name: 'v81.bin', mime: 'application/octet-stream', bytes }, { profile, maxFileSize: 1 << 21, tid: 0x8101, protection, compression: 'off' });
}
const need = (pass: number, needs: Array<[number, number]>): RepairMessage => ({ type: 'need', pass, noMeta: false, needs: needs.map(([g, n]) => ({ g, need: n })) });
const repairsIn = (b: Q6Burst[]) => b.filter((x) => x.kind === 'repair').length;

describe('V8.1 completion is absorbing (sender)', () => {
  it('a DONE for an earlier pass (late answer) confirms; V8 ignored it', async () => {
    for (const v81 of [true, false]) {
      const plan = await makePlan(randomBytes(1400, 1));
      const io = new FakeIO(plan);
      const s = new RepairSender({ io, plan, v81 });
      s.start();
      await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
      s.handle(need(1, [[0, 2]]), 1);
      await io.advance(1); // repair round (pass 2) now playing
      s.handle({ type: 'done', pass: 1 }, 2);
      expect(s.state).toBe(v81 ? 'confirmed' : 'sending');
    }
  });

  it('DONE heard during playback stops the playback at once and nothing is transmitted afterwards', async () => {
    const plan = await makePlan(randomBytes(1400, 2));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 2]]), 1);
    await io.advance(300);
    expect(s.state).toBe('sending');
    s.handle({ type: 'done', pass: 2 }, 2);
    expect(s.state).toBe('confirmed');
    expect(io.aborts).toBe(1);
    const n = io.played.length;
    await io.advance(120_000);
    expect(io.played.length).toBe(n);
    expect(s.snapshot().events.map((e) => e.kind)).toContain('playback-aborted');
    expect(s.snapshot().phase).toBe('delivered');
  });

  it('after confirmation every later answer (NEED, duplicate DONE) is ignored: no new pass, state unchanged', async () => {
    const plan = await makePlan(randomBytes(1400, 3));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle({ type: 'done', pass: 1 }, 2);
    const t = s.snapshot().timing.confirmedMs;
    s.handle(need(1, [[0, 3]]), 1);
    s.handle({ type: 'done', pass: 1 }, 3);
    await io.advance(60_000);
    expect(io.played.length).toBe(1);
    expect(s.state).toBe('confirmed');
    expect(s.snapshot().timing.confirmedMs).toBe(t);
  });

  it('stale NEED (an older pass) never starts a round; the current pass is still answered normally', async () => {
    const plan = await makePlan(randomBytes(1400, 4));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 2]]), 1);
    await io.advance(plan.airtime(io.played[1]) * 1000 + 10);
    expect(s.snapshot().pass).toBe(2);
    const n = io.played.length;
    s.handle(need(1, [[0, 2]]), 1); // stale: for pass 1
    await io.advance(1);
    expect(io.played.length).toBe(n);
    expect(s.state).toBe('listening');
  });
});

describe('V8.1 first-pass checkpoint', () => {
  it('long proactive recovery: data first, TRAILER, no recovery packets; DONE → done without them', async () => {
    const plan = await makePlan(randomBytes(4000, 5), ROBUST, PROT);
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan, checkpointRatio: 0 });
    s.start();
    expect(repairsIn(io.played[0])).toBe(0);
    expect(io.played[0].at(-1)!.kind).toBe('trailer');
    expect(io.played[0].filter((b) => b.kind === 'data').length).toBe(plan.packetCount);
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle({ type: 'done', pass: 1 }, 2);
    expect(s.state).toBe('confirmed');
    expect(io.played.length).toBe(1);
    expect(s.snapshot().checkpoint).toBe(true);
  });

  it('no answer at the checkpoint: the proactive recovery packets follow (same pass), then the usual listen', async () => {
    const plan = await makePlan(randomBytes(4000, 6), ROBUST, PROT);
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan, checkpointRatio: 0 });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + s.snapshot().listenMs + 20);
    expect(io.played.length).toBe(2);
    expect(repairsIn(io.played[1])).toBe(plan.repairCount);
    expect(io.played[1].find((b) => b.kind === 'trailer')!.seq).toBe(1);
    expect(s.snapshot().events.map((e) => e.kind)).toContain('proactive');
  });

  it('NEED at the checkpoint: a targeted round; loss counted over the data packets only', async () => {
    const plan = await makePlan(randomBytes(4000, 7), ROBUST, PROT);
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan, checkpointRatio: 0 });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    const n = plan.packetCount;
    s.handle(need(1, [[0, 1]]), 1);
    await io.advance(1);
    expect(io.played.length).toBe(2);
    expect(repairsIn(io.played[1])).toBeGreaterThanOrEqual(1);
    expect(s.snapshot().lastLoss).toBeCloseTo(1 / n);
  });

  it('default threshold: short proactive recovery (Speed, 1 KiB) keeps the V8 single first pass', async () => {
    const plan = await makePlan(randomBytes(1024, 8));
    const io = new FakeIO(plan);
    new RepairSender({ io, plan }).start();
    expect(repairsIn(io.played[0])).toBe(plan.repairCount);
  });

  it('V8 behaviour (v81: false) never uses a checkpoint', async () => {
    const plan = await makePlan(randomBytes(4000, 9), ROBUST, PROT);
    const io = new FakeIO(plan);
    new RepairSender({ io, plan, v81: false, checkpointRatio: 0 }).start();
    expect(repairsIn(io.played[0])).toBe(plan.repairCount);
  });
});

describe('V8.1 listening and bounded recovery', () => {
  it('a preamble near the end of the listen window extends it (≤ 3 times) instead of polling over the answer', async () => {
    const plan = await makePlan(randomBytes(1400, 10));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000);
    const L = s.snapshot().listenMs;
    await io.advance(L - 100);
    s.noteActivity();
    await io.advance(200);
    expect(s.state).toBe('listening');
    expect(io.played.length).toBe(1);
    for (let i = 0; i < 5; i++) { s.noteActivity(); await io.advance(400); }
    expect(s.snapshot().events.filter((e) => e.kind === 'listen-extended').length).toBeLessThanOrEqual(3);
    await io.advance(5000);
    expect(io.played.length).toBeGreaterThanOrEqual(2); // eventually polls
  });

  it('nothing ever heard: after the blind pass one poll, not two (V8 polled twice)', async () => {
    const polls = async (v81: boolean) => {
      const plan = await makePlan(randomBytes(1400, 11));
      const io = new FakeIO(plan);
      const s = new RepairSender({ io, plan, v81 });
      s.start();
      await io.advance(200_000);
      expect(s.state).toBe('unconfirmed');
      expect(s.snapshot().phase).toBe('unconfirmed');
      return s.snapshot().events.filter((e) => e.kind === 'poll').length;
    };
    expect(await polls(false)).toBe(4);
    expect(await polls(true)).toBe(3);
  });

  it('phases follow the state machine: transmitting → listening → repair-requested → repairing → delivered', async () => {
    const plan = await makePlan(randomBytes(1400, 12));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    expect(s.snapshot().phase).toBe('transmitting');
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    expect(s.snapshot().phase).toBe('listening');
    s.handle(need(1, [[0, 2]]), 0); // first copy: waits for the second
    expect(s.snapshot().phase).toBe('repair-requested');
    await io.advance(2000);
    expect(s.snapshot().phase).toBe('repairing');
    await io.advance(plan.airtime(io.played[1]) * 1000);
    s.handle({ type: 'done', pass: 2 }, 2);
    expect(s.snapshot().phase).toBe('delivered');
    const rep = senderReport({ version: 't', file: { name: 'a', size: 1, sha256: 'x', packets: 1, repairs: 1, packetSize: 240, groups: 1 }, profile: 'p', preference: 'speed', snapshot: s.snapshot(), mic: null });
    expect(rep).toContain('phase delivered');
    expect(rep).toContain('transmissions (start → end');
  });
});

describe('V8.1 receiver: completed transfers stay completed', () => {
  const profile = getProfile(2)!;
  async function verifiedReceiver() {
    const rx = new TransferReceiver({ maxFileSize: 1 << 20, maxTransfers: 2 });
    const mk = (id: number) => TransmissionPlan.create({ name: `f${id}`, mime: '', bytes: randomBytes(300, id) }, { profile, packetSize: 128, maxFileSize: 1 << 20, transferId: id });
    const a = await mk(0xa1);
    for (const pf of a.sequence()) rx.acceptFrame(a.frame(pf), 1, 2);
    await rx.idle();
    expect(rx.transferInfo(0xa1)?.status).toBe('verified');
    for (const id of [0xb1, 0xb2, 0xb3]) {
      const p = await mk(id);
      rx.acceptFrame(p.frame({ type: 'meta', seq: 0 }), 10, 11);
    }
    return { rx, a };
  }

  it('evicted from the live table, a verified transfer still reports verified (a late poll gets DONE)', async () => {
    const { rx, a } = await verifiedReceiver();
    expect(rx.isCompleted(0xa1)).toBe(true);
    expect(rx.transferInfo(0xa1)?.status).toBe('verified');
    // A duplicate burst of it does not reopen it.
    rx.acceptFrame(a.frame({ type: 'data', seq: 0 }), 20, 21);
    await rx.idle();
    expect(rx.transferInfo(0xa1)?.status).toBe('verified');
    expect(rx.groupNeeds(0xa1)).toBeNull();
  });

  it('the requester answers DONE for the evicted, completed transfer', async () => {
    const { rx } = await verifiedReceiver();
    let t = 0;
    const io: SessionIO = { now: () => t, setTimer: (_ms, cb) => { setTimeout(cb, 0); return 1; }, clearTimer: () => {}, transmit: async () => {} };
    const rq = new RepairRequester({ io, receiver: rx, amplitude: 0.35 });
    rq.trailer(0xa1, true, 3);
    await new Promise((r) => setTimeout(r, 20));
    t = 1;
    expect(rq.log[0]?.message).toBe('done');
  });

  it('the cache is bounded (64 entries)', () => {
    expect(TransferReceiver.COMPLETED_MAX).toBe(64);
  });
});

describe('V8.1 reverse channel: soft combining of the two reply copies', () => {
  it('the two copies differ by exactly the precomputed Δ (seq bit 0 and the CRC difference)', () => {
    for (const payload of [encodeRepairMessage({ type: 'done', pass: 3 }), encodeRepairMessage({ type: 'need', pass: 1, noMeta: false, needs: [{ g: 0, need: 2 }, { g: 1, need: 1 }] })]) {
      const a = q6ControlBody(0x51608101, 6, payload);
      const b = q6ControlBody(0x51608101, 7, payload);
      const d = controlCopyDelta(a.length);
      expect(Array.from(a.map((x, i) => x ^ b[i]))).toEqual(Array.from(d));
    }
  });

  it('two copies too noisy to decode alone decode when combined; mismatched pairs are refused', () => {
    const mode = Q6_MODES[0];
    const payload = encodeRepairMessage({ type: 'done', pass: 1 });
    const b1 = q6ControlBody(0x51608101, 2, payload), b2 = q6ControlBody(0x51608101, 3, payload);
    const soft = (body: Uint8Array, seed: number, sigma: number) => {
      const bits = convEncode(scramble(body, SCRAMBLE_Q6), mode.rate);
      const r = mulberry32(seed);
      return Float32Array.from(bits, (x) => (x ? -1 : 1) + sigma * gaussian(r));
    };
    let alone = 0, combined = 0;
    const T = 30;
    for (let t = 0; t < T; t++) {
      const s1 = soft(b1, 100 + t, 1.25), s2 = soft(b2, 200 + t, 1.25);
      const c = combineControlCopies({ soft: s1, bodyLen: b1.length, mode, startSample: 0, endSample: 100 }, { soft: s2, bodyLen: b2.length, mode, startSample: 430, endSample: 530 });
      if (c && c.every((x, i) => x === b1[i])) combined++;
      // A single copy decoded alone (combining it with itself = the same decision as one copy).
      const zero = new Float32Array(s1.length);
      const a1 = combineControlCopies({ soft: s1, bodyLen: b1.length, mode, startSample: 0, endSample: 100 }, { soft: zero, bodyLen: b1.length, mode, startSample: 430, endSample: 530 });
      if (a1 && a1.every((x, i) => x === b1[i])) alone++;
    }
    expect(combined).toBeGreaterThan(alone + 5);
    const s = soft(b1, 1, 0);
    expect(combineControlCopies({ soft: s, bodyLen: b1.length, mode, startSample: 0, endSample: 100 }, { soft: s, bodyLen: b1.length, mode, startSample: 5000, endSample: 5100 })).toBeNull(); // too far apart
    expect(combineControlCopies({ soft: s, bodyLen: b1.length, mode, startSample: 0, endSample: 100 }, { soft: s.subarray(8), bodyLen: b1.length - 1, mode, startSample: 430, endSample: 530 })).toBeNull(); // different lengths
  });
});

describe('V8.1 decoder worker feedback filter', () => {
  it('forwards plain (0x71) and authenticated (0x81) answers; V8 forwarded only 0x71', () => {
    const plain = encodeRepairMessage({ type: 'done', pass: 1 });
    const auth = authenticateRepair(plain, new Uint8Array(32).fill(7), 0x51600001, new Uint8Array(32));
    expect(auth[0]).toBe(0x81);
    expect(isFeedbackPayload(plain)).toBe(true);
    expect(isFeedbackPayload(auth)).toBe(true);
    expect(isRepairPayload(auth)).toBe(false); // the V8 predicate: the defect
    expect(isFeedbackPayload(new Uint8Array([0x40, 1, 2]))).toBe(false);
    expect(isFeedbackPayload(new Uint8Array([0x81]))).toBe(false);
  });
});

describe('V8.1 Speed profile and settings', () => {
  it('Speed multi-packet files use DQPSK r⅔ (q6-speed); V8 coordination keeps r¾; one-burst files unchanged', () => {
    const base = { preference: 'speed' as const, protection: true, senderFeedback: true };
    expect(chooseV71({ ...base, size: 1024 }).profile.key).toBe('q6-speed');
    expect(chooseV71({ ...base, size: 1024 }).profile.mode.label).toContain('2/3');
    expect(chooseV71({ ...base, size: 1024, generation: 'v8' }).profile.key).toBe('q6-fast');
    expect(chooseV71({ ...base, size: 100 }).profile.key).toBe('q6-auto');
    expect(chooseV71({ ...base, preference: 'reliability', size: 1024 }).profile.key).toBe('q6-robust');
  });

  it('coordination defaults to V8.2 and preserves historical selections', () => {
    expect(DEFAULT_SETTINGS.v7.coordination).toBe('v82');
    const store = new Map<string, string>();
    const g = globalThis as unknown as { localStorage?: Storage };
    const prev = g.localStorage;
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: () => {}, clear: () => {}, key: () => null, length: 0 } as Storage;
    try {
      for (const [stored, want] of [['v8', 'v8'], ['v81', 'v81'], ['x', 'v82']] as const) {
        store.clear();
        store.set('afx.settings.v1', JSON.stringify({ v7: { coordination: stored } }));
        expect(loadSettings().v7.coordination).toBe(want);
      }
    } finally {
      g.localStorage = prev;
    }
  });
});

describe('V8.1 waveform-level two-device runs (rendered audio both ways)', () => {
  it('Reliability 1 KiB, clean: confirmed with ≤ 2 s of transmission after the receiver verified (V8: ≥ 5 s)', async () => {
    const run = async (v81: boolean) => {
      const d = chooseV71({ preference: 'reliability', size: 1024, protection: true, senderFeedback: true });
      const p = await repairPair({ bytes: randomBytes(1024, 21), profile: d.profile, protection: d.protection!, v81 });
      p.sender.start();
      await p.sim.run(p.finished, 90);
      expect(p.sender.state).toBe('confirmed');
      expect(p.verifiedFile()).not.toBeNull();
      return p.airAfterVerify()!;
    };
    expect(await run(true)).toBeLessThan(2000);
    expect(await run(false)).toBeGreaterThan(5000);
  }, 120_000);

  it('Speed 1 KiB with two data packets lost: repaired, verified and confirmed (same transfer id)', async () => {
    const d = chooseV71({ preference: 'speed', size: 1024, protection: true, senderFeedback: true });
    let k = 0;
    const p = await repairPair({ bytes: randomBytes(1024, 22), profile: d.profile, protection: d.protection!, damage: (b, pass) => pass === 1 && b.kind === 'data' && (++k === 2 || k === 4) });
    p.sender.start();
    await p.sim.run(p.finished, 90);
    expect(p.verifiedFile()).not.toBeNull();
    expect(p.sender.state).toBe('confirmed');
    expect(p.airAfterVerify()!).toBeLessThan(3500);
  }, 120_000);

  it('dead reverse channel: the file still arrives and the sender honestly reports "unconfirmed" — sooner than V8', async () => {
    const run = async (v81: boolean) => {
      const d = chooseV71({ preference: 'speed', size: 1024, protection: true, senderFeedback: true });
      let k = 0;
      const p = await repairPair({ bytes: randomBytes(1024, 23), profile: d.profile, protection: d.protection!, v81, damageReply: () => 'all', damage: (b, pass) => pass === 1 && b.kind === 'data' && ++k === 2 });
      p.sender.start();
      await p.sim.run(p.finished, 120);
      expect(p.verifiedFile()).not.toBeNull();
      expect(p.sender.state).toBe('unconfirmed');
      return p.sim.t / 48;
    };
    const t81 = await run(true), t8 = await run(false);
    expect(t81).toBeLessThan(t8 - 2000);
  }, 200_000);
});

describe('V8.2 half-duplex coordination', () => {
  const nonce = 0x8202;
  const done: RepairMessage = { type: 'done', pass: 1, nonce };

  async function setup() {
    const plan = await makePlan(randomBytes(1400, 82), ROBUST, PROT);
    const io = new FakeIO(plan);
    const sender = new RepairSender({ io, plan, v82: true, nonce, checkpointRatio: 0 });
    sender.start();
    return { plan, io, sender };
  }

  it('ignores a premature or stale DONE, accepts the current DONE once and clears queued NEED', async () => {
    const { plan, io, sender } = await setup();
    sender.start();
    sender.handle(done, 2);
    expect(sender.state).toBe('sending');
    await io.advance(plan.airtime(io.played[0]) * 1000 + 1);
    sender.handle({ ...done, nonce: nonce + 1 }, 2);
    expect(sender.state).toBe('listening');
    sender.handle({ ...need(1, [[0, 1]]), nonce }, 2);
    sender.handle({ ...need(1, [[0, 1]]), nonce }, 2);
    expect(io.played).toHaveLength(1);
    sender.handle(done, 4);
    sender.handle(done, 5);
    sender.handle({ ...need(1, [[0, 1]]), nonce }, 3);
    await io.advance(20_000);
    expect(sender.state).toBe('confirmed');
    expect(sender.snapshot().answersHeard).toBe(3);
    expect(io.played).toHaveLength(1);
  });

  it('silence and undecodable feedback only send one trailer poll', async () => {
    const { plan, io, sender } = await setup();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 1000);
    sender.noteUndecoded('crc-failed');
    await io.advance(60_000);
    expect(sender.state).toBe('unconfirmed');
    expect(sender.snapshot().needsHeard).toBe(0);
    expect(io.played).toHaveLength(2);
    expect(io.played[1].map((b) => b.kind)).toEqual(['trailer']);
    expect(io.played.flat().filter((b) => b.kind === 'repair')).toHaveLength(0);
  });

  it('keeps sending the initial batch when the microphone fails, then stops without polling', async () => {
    const { plan, io, sender } = await setup();
    sender.noteMicrophone('permission denied', true);
    expect(sender.state).toBe('sending');
    await io.advance(plan.airtime(io.played[0]) * 1000 + 1);
    expect(sender.state).toBe('unconfirmed');
    expect(io.played).toHaveLength(1);
    expect(sender.snapshot().timing.waitingMs).toBe(0);
  });

  it('cancels a scheduled pass and makes start and feedback inert for that sender', async () => {
    const { io, sender } = await setup();
    sender.cancel();
    sender.cancel();
    sender.start();
    sender.handle(done);
    await io.advance(30_000);
    expect(io.aborts).toBe(1);
    expect(io.played).toHaveLength(1);
    expect(sender.state).toBe('cancelled');
    expect(sender.snapshot().timing.airMs).toBe(0);
  });

  it('terminates on playback rejection instead of leaving recovery running', async () => {
    const plan = await makePlan(randomBytes(1400, 83));
    const io = new FakeIO(plan);
    const sender = new RepairSender({ plan, v82: true, io: { ...io, play: async () => { throw new Error('device closed'); } } });
    sender.start();
    await io.advance(20_000);
    expect(sender.state).toBe('failed');
    expect(sender.snapshot().timing.airMs).toBe(0);
  });

  it('uses rendered amounts, excludes callback delay and resets counters for the next transfer', async () => {
    const plan = await makePlan(randomBytes(1400, 86));
    const io = new FakeIO(plan);
    const mk = () => new RepairSender({
      plan, v82: true, nonce, pressedAt: io.now(),
      io: { ...io, play: () => new Promise((resolve) => {
        const startedAt = io.now() + 200;
        io.setTimer(1500, () => resolve({ airMs: 1000, controlMs: 200, startedAt }));
      }) },
    });
    const first = mk();
    first.start();
    await io.advance(1700);
    first.handle(done);
    expect(first.snapshot().timing).toMatchObject({
      airMs: 1000, firstPassMs: 800, controlMs: 200, preparationMs: 200, waitingMs: 200, confirmedMs: 1700, sessionMs: 1700,
    });
    const second = mk();
    expect(second.snapshot().timing).toMatchObject({ airMs: 0, firstPassMs: null, confirmedMs: null, sessionMs: null });
    second.start();
    await io.advance(1600);
    second.handle(done);
    expect(second.snapshot().timing).toMatchObject({ airMs: 1000, confirmedMs: 1600 });
  });

  for (const [label, lost] of [['first', [0]], ['two separated', [0, 2]], ['two consecutive', [1, 2]]] as const) {
    it(`repairs ${label} lost source packet(s) through the quiet channel`, async () => {
      const bytes = randomBytes(1024, 87);
      const p = await repairPair({
        bytes, profile: FAST, protection: SPEED_PROT, v82: true,
        damage: (b, pass) => pass === 1 && b.kind === 'data' && (lost as readonly number[]).includes(b.seq),
      });
      p.sender.start();
      await p.sim.run(p.finished, 80);
      expect(p.sender.state).toBe('confirmed');
      expect(p.verifiedFile()).toEqual(bytes);
    }, 60_000);
  }

  it('recovers a lost trailer and then re-answers a lost DONE on the next transfer window', async () => {
    for (const lost of ['trailer', 'done'] as const) {
      const bytes = randomBytes(750, 88);
      const p = await repairPair({
        bytes, profile: ROBUST, protection: PROT, v82: true,
        damage: (b, _pass, call) => lost === 'trailer' && call === 1 && b.kind === 'trailer',
        damageReply: (call) => lost === 'done' && call === 1 ? 'all' : false,
      });
      p.sender.start();
      await p.sim.run(p.finished, 80);
      expect(p.sender.state).toBe('confirmed');
      expect(p.verifiedFile()).toEqual(bytes);
      expect(p.sender.snapshot().repairPasses).toBe(0);
      expect(p.sender.snapshot().polls).toBe(1);
    }
  }, 60_000);

  it('re-polls a lost NEED and recovers after a lost repair pass', async () => {
    const bytes = randomBytes(1024, 89);
    const p = await repairPair({
      bytes, profile: FAST, protection: SPEED_PROT, v82: true,
      damageReply: (call) => call === 1 ? 'all' : false,
      damage: (b, pass) => (pass === 1 && b.kind === 'data' && b.seq < 2) || (pass === 2 && b.kind === 'repair'),
    });
    p.sender.start();
    await p.sim.run(p.finished, 90);
    expect(p.sender.state).toBe('confirmed');
    expect(p.verifiedFile()).toEqual(bytes);
    expect(p.sender.snapshot().repairPasses).toBe(2);
    expect(p.sender.snapshot().events.filter((e) => e.kind === 'poll')).toHaveLength(1);
  }, 60_000);
});

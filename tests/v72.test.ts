/**
 * V7.2 tests: adaptive repair escalation, robust reverse control (paired NEED copies),
 * computed listen windows, blind robust pass, bidirectional event logs, and waveform-level
 * two-device scenarios (rendered audio both ways, decoded by the real receiver engines).
 */
import { describe, expect, it } from 'vitest';
import { getQ6Profile, Q6_MODES } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6, type Q6Burst, type Q6Protection } from '../src/modem/quiet6/plan';
import { q6ControlAirtimeMs } from '../src/modem/quiet6/control';
import { computedListenMs, DEFAULT_LISTEN_MS, RepairSender, type RepairSenderIO } from '../src/v71/repairSender';
import { RepairRequester } from '../src/v71/repairRequester';
import { decodeRepairMessage, type RepairMessage } from '../src/v71/repairMessages';
import { receiverReport, senderReport } from '../src/v71/report';
import { ReceiverEngine } from '../src/transfer/engine';
import { Q6_BANDS } from '../src/modem/quiet6/params';
import { bytesEqual } from '../src/utils/bytes';
import { randomBytes, addNoise, concatF32, silence } from './helpers';
import { repairPair } from './v71repair';

const FAST = getQ6Profile('q6-fast')!;
const AUTO = getQ6Profile('q6-auto')!;
const ROBUST = getQ6Profile('q6-robust')!;
const SPEED_PROT: Q6Protection = { ratio: 0.125, min: 1, groupMax: 32 };
const PROT: Q6Protection = { ratio: 0.25, min: 2, groupMax: 32 };

/** Deterministic clock and timers; play() records the bursts and ends after their air time. */
class FakeIO implements RepairSenderIO {
  t = 0;
  private timers: Array<{ at: number; id: number; cb: () => void }> = [];
  private id = 1;
  played: Q6Burst[][] = [];
  constructor(private readonly plan: Q6Plan) {}
  now = () => this.t;
  setTimer = (ms: number, cb: () => void) => { const id = this.id++; this.timers.push({ at: this.t + ms, id, cb }); return id; };
  clearTimer = (id: number) => { this.timers = this.timers.filter((x) => x.id !== id); };
  play = (bursts: Q6Burst[]) => {
    this.played.push(bursts);
    return new Promise<void>((resolve) => this.setTimer(this.plan.airtime(bursts) * 1000, resolve));
  };
  /** Advance the clock by ms, firing due timers in order. */
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await Promise.resolve();
      await Promise.resolve();
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.cb();
    }
    this.t = end;
    await Promise.resolve();
    await Promise.resolve();
  }
}

async function makePlan(bytes: Uint8Array, profile = FAST, protection: Q6Protection = SPEED_PROT) {
  return Q6Plan.create({ name: 'v72.bin', mime: 'application/octet-stream', bytes }, { profile, maxFileSize: 1 << 21, tid: 0x7202, protection, compression: 'off' });
}

const need = (pass: number, needs: Array<[number, number]>, noMeta = false): RepairMessage => ({ type: 'need', pass, noMeta, needs: needs.map(([g, n]) => ({ g, need: n })) });
const repairModes = (plan: Q6Plan, bursts: Q6Burst[]) => bursts.filter((b) => b.kind === 'repair').map((b) => plan.modeOf(b).id);

describe('V7.2 plan: per-burst modulation and the repair ladder', () => {
  it('ladders: Fast r¾ → DQPSK r½ → DBPSK r½; Automatic DQPSK r½ → DBPSK r½; Robust DBPSK only', async () => {
    const d = randomBytes(900, 1);
    expect((await makePlan(d, FAST)).repairLadder).toEqual([3, 1, 0]);
    expect((await makePlan(d, AUTO, PROT)).repairLadder).toEqual([1, 0]);
    expect((await makePlan(d, ROBUST, PROT)).repairLadder).toEqual([0]);
  });

  it('repairPass with modeId: repairs in that mode, META/TRAILER at least as robust, new repair indices only', async () => {
    const plan = await makePlan(randomBytes(900, 2));
    const b = plan.repairPass([{ g: 0, from: 1, count: 3 }], { meta: true, modeId: 0, trailer: { pass: 2, listenMs: 2000 } });
    expect(repairModes(plan, b)).toEqual([0, 0, 0]);
    expect(b.filter((x) => x.kind === 'repair').map((x) => x.seq)).toEqual([1, 2, 3]);
    for (const x of b.filter((x) => x.kind !== 'repair')) expect(plan.modeOf(x).id).toBe(0);
    // A data-mode round keeps the profile's choices untouched (bit-identical to V7.1).
    const v71 = plan.repairPass([{ g: 0, from: 1, count: 2 }], { trailer: { pass: 2, listenMs: 2000 } });
    const v72 = plan.repairPass([{ g: 0, from: 1, count: 2 }], { modeId: 3, trailer: { pass: 2, listenMs: 2000 } });
    expect(v72.map((x) => [x.kind, x.seq, plan.modeOf(x).id, x.modeId])).toEqual(v71.map((x) => [x.kind, x.seq, plan.modeOf(x).id, undefined]));
  });

  it('a burst rendered in an escalated mode is decoded by the unchanged receiver (mode read from the header)', async () => {
    const data = randomBytes(700, 3);
    const plan = await makePlan(data);
    const bursts = [plan.metaBurst(0), ...[0, 1, 2].map((r) => ({ ...plan.repairBurst(0, r), modeId: r === 0 ? 1 : 0 })), plan.metaBurst(1)];
    const sig = addNoise(concatF32([silence(0.3, 48000), ...[...renderQ6(plan, bursts, 48000, 0.35)].map((c) => c.samples), silence(0.5, 48000)]), 0.0005, 3);
    const e = new ReceiverEngine({ profiles: [], sampleRate: 48000, maxFileSize: 1 << 21, quiet6: [Q6_BANDS[0]] });
    for (let i = 0; i < sig.length; i += 4096) { e.push(sig.subarray(i, i + 4096)); await e.idle(); }
    await e.idle();
    const f = e.receiver.getFile((0x51600000 | plan.info.tid) >>> 0);
    expect(f && bytesEqual(f.file, data)).toBe(true); // 3 sources rebuilt from 3 repairs alone
  }, 60000);
});

describe('V7.2 sender state machine (deterministic clock, no audio)', () => {
  it('listen window is computed from the reply air time (two copies + latency), shorter than V7.1\'s 4 s', () => {
    const w = computedListenMs(1);
    expect(w).toBeGreaterThan(2 * q6ControlAirtimeMs(7) + 250);
    expect(w).toBeLessThan(DEFAULT_LISTEN_MS);
  });

  it('first pass then NEED: one step more robust after a clear loss (smoothed estimate), same transfer id, new equations only', async () => {
    const plan = await makePlan(randomBytes(700, 4)); // 3 sources + 1 proactive repair (Fast)
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    expect(s.state).toBe('listening');
    s.handle(need(1, [[0, 2]]), 3); // odd seq: last copy → respond now. Lost 1 repair + 2 sources of 4 = 75 %.
    await io.advance(1);
    const round = io.played[1];
    expect(repairModes(plan, round).every((m) => m === 1)).toBe(true); // DQPSK r½, not DBPSK
    expect(round.filter((b) => b.kind === 'repair').map((b) => b.seq)).toEqual([1, 2, 3].slice(0, round.filter((b) => b.kind === 'repair').length));
    expect(round.filter((b) => b.kind === 'repair').length).toBeGreaterThanOrEqual(3); // need 2 + margin
    expect(s.snapshot().lastLoss).toBeCloseTo(0.75);
    const kinds = s.snapshot().events.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['pass-queued', 'playback-started', 'playback-completed', 'listening', 'answer-decoded', 'repair-scheduled']));
  });

  it('a near-total loss still climbs one step only (DQPSK r½); a round without progress never repeats its mode', async () => {
    const plan = await makePlan(randomBytes(240 * 9, 5)); // 9 sources + 2 repairs
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 9]]), 1); // everything lost
    await io.advance(1);
    expect(repairModes(plan, io.played[1]).every((m) => m === 1)).toBe(true);

    const plan2 = await makePlan(randomBytes(700, 6));
    const io2 = new FakeIO(plan2);
    const s2 = new RepairSender({ io: io2, plan: plan2 });
    s2.start();
    await io2.advance(plan2.airtime(io2.played[0]) * 1000 + 10);
    s2.handle(need(1, [[0, 1]]), 1); // light loss: 2 of 4 → (2.5/5) one step
    await io2.advance(1);
    const m1 = repairModes(plan2, io2.played[1])[0];
    await io2.advance(plan2.airtime(io2.played[1]) * 1000 + 10);
    s2.handle(need(2, [[0, 1]]), 1); // no progress
    await io2.advance(1);
    const m2 = repairModes(plan2, io2.played[2])[0];
    expect(m2).toBeLessThan(m1);
    // Repair indices never repeat across rounds.
    const seqs = io2.played.slice(1).flatMap((b) => b.filter((x) => x.kind === 'repair').map((x) => x.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(Math.min(...seqs)).toBeGreaterThanOrEqual(plan2.firstPassRepairs(0));
  });

  it('first NEED copy (even seq): waits for the second copy, then responds once; duplicates never start a second round', async () => {
    const plan = await makePlan(randomBytes(700, 7));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 1]]), 2);
    await io.advance(50);
    expect(io.played.length).toBe(1); // still waiting: the second copy is on the air
    s.handle(need(1, [[0, 1]]), 3);
    await io.advance(1);
    expect(io.played.length).toBe(2);
    s.handle(need(1, [[0, 1]]), 3); // late duplicate of the old pass
    await io.advance(1);
    expect(io.played.length).toBe(2);
    expect(s.snapshot().events.some((e) => e.kind === 'answer-ignored')).toBe(true);
    expect(s.snapshot().repairPasses).toBe(1);
  });

  it('second copy lost: the guard expires and the sender responds to the first copy', async () => {
    const plan = await makePlan(randomBytes(700, 8));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 1]]), 4);
    await io.advance(q6ControlAirtimeMs(7) + 200);
    expect(io.played.length).toBe(2);
  });

  it('an answer detected but unreadable triggers an early poll in DBPSK r½; self-echo right after playback is ignored', async () => {
    const plan = await makePlan(randomBytes(700, 9));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.noteUndecoded('crc-failed'); // 10 ms after playback: our own echo
    expect(s.snapshot().undecodedAnswers).toBe(0);
    await io.advance(900);
    s.noteUndecoded('crc-failed');
    expect(s.snapshot().undecodedAnswers).toBe(1);
    await io.advance(q6ControlAirtimeMs(7) + 200);
    expect(io.played.length).toBe(2);
    const poll = io.played[1];
    expect(poll.length).toBe(1);
    expect(poll[0].kind).toBe('trailer');
    expect(plan.modeOf(poll[0]).id).toBe(0);
    expect(io.t).toBeLessThan(plan.airtime(io.played[0]) * 1000 + computedListenMs(1)); // earlier than the window
  });

  it('silence: polls, then exactly one bounded blind pass in the most robust mode with META, then "unconfirmed"', async () => {
    const plan = await makePlan(randomBytes(700, 10));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(120_000);
    expect(s.state).toBe('unconfirmed');
    const blind = io.played.slice(1).filter((b) => b.some((x) => x.kind === 'repair'));
    expect(blind.length).toBe(1);
    expect(blind[0].some((x) => x.kind === 'meta')).toBe(true);
    expect(repairModes(plan, blind[0]).every((m) => m === 0)).toBe(true);
    expect(plan.airtime(blind[0])).toBeLessThan(1.5 * plan.airtime(plan.bursts()) + 2);
    expect(s.snapshot().blindPasses).toBe(1);
    // V7.1 behaviour: no blind pass.
    const io1 = new FakeIO(plan);
    const s1 = new RepairSender({ io: io1, plan, adaptive: false });
    s1.start();
    await io1.advance(120_000);
    expect(s1.state).toBe('unconfirmed');
    expect(io1.played.slice(1).filter((b) => b.some((x) => x.kind === 'repair')).length).toBe(0);
  });

  it('bounded: at most maxRepairPasses rounds, then "failed" (never unbounded retries)', async () => {
    const plan = await makePlan(randomBytes(700, 11));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan, maxRepairPasses: 3 });
    s.start();
    for (let p = 1; p <= 5; p++) {
      await io.advance(plan.airtime(io.played.at(-1)!) * 1000 + 10);
      s.handle(need(s.snapshot().pass, [[0, 2]]), 1);
      await io.advance(1);
    }
    expect(s.state).toBe('failed');
    expect(s.snapshot().repairPasses).toBe(3);
  });

  it('DONE confirms immediately; reports include the event log, the mic line and no audio', async () => {
    const plan = await makePlan(randomBytes(700, 12));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle({ type: 'done', pass: 1 }, 2);
    expect(s.state).toBe('confirmed');
    const rep = senderReport({ version: 'test', file: { name: 'a', size: 700, sha256: 'x', packets: 3, repairs: 1, packetSize: 240, groups: 1 }, profile: 'Fast', preference: 'speed', snapshot: s.snapshot(), mic: null });
    expect(rep).toContain('SENDER diagnostic report');
    expect(rep).toContain('answer-decoded — DONE');
    expect(rep).toContain('microphone: not open');
    const rr = receiverReport({ version: 'test', t0: 0, mic: null, replies: [{ t: 1000, transferId: 1, pass: 1, message: 'need', needed: 2, noMeta: false, groups: 1, copies: 2, playStartT: null, playEndT: null }], trailers: [] });
    expect(rr).toContain('started NOT YET');
  });
});

describe('V7.2 receiver requester: paired copies and playback timestamps', () => {
  it('NEED is sent as two back-to-back copies (even then odd CONTROL seq), logged queued → started → completed', async () => {
    const data = randomBytes(700, 13);
    const p = await repairPair({ bytes: data, profile: FAST, protection: SPEED_PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq <= 1 });
    const seqs: number[] = [];
    const origHandle = p.sender.handle.bind(p.sender);
    p.sender.handle = (m, seq) => { if (seq !== undefined) seqs.push(seq); origHandle(m, seq); };
    p.sender.start();
    await p.sim.run(p.finished, 90);
    expect(p.sender.state).toBe('confirmed');
    const first = p.requester!.log[0];
    expect(first.message).toBe('need');
    expect(first.copies).toBe(2);
    expect(first.playStartT).not.toBeNull();
    expect(first.playEndT!).toBeGreaterThan(first.playStartT!);
    expect(p.requester!.trailers.length).toBeGreaterThanOrEqual(2);
    expect(seqs[0] % 2).toBe(0);
  }, 120000);
});

describe('V7.2 waveform-level two-device scenarios', () => {
  const data = randomBytes(1300, 41); // Fast: 6 sources + 1 proactive repair
  const run = async (o: Parameters<typeof repairPair>[0], maxSec = 150) => {
    const p = await repairPair(o);
    p.sender.start();
    await p.sim.run(p.finished, maxSec);
    return p;
  };

  for (const [name, lost] of [['the first packet', [0]], ['the first two packets', [0, 1]], ['a middle packet', [3]], ['the final packet', [5]]] as const) {
    it(`missing ${name}: repaired and verified, SHA-256 matches`, async () => {
      const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && (lost as readonly number[]).includes(b.seq) });
      expect(p.sender.state).toBe('confirmed');
      expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
    }, 160000);
  }

  it('repairs lost in the data mode: the next round escalates and completes (same transfer id)', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, damage: (b, pass) => (pass === 1 && b.kind === 'data' && b.seq <= 2) || (pass === 2 && b.kind === 'repair') });
    expect(p.sender.state).toBe('confirmed');
    const sn = p.sender.snapshot();
    expect(sn.repairPasses).toBe(2);
    expect(sn.robustPasses).toBe(2);
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
  }, 160000);

  it('first NEED copy destroyed: the second copy is enough (no poll needed)', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq === 2, damageReply: (n) => (n === 1 ? 'first' : false) });
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().events.filter((e) => e.kind === 'poll').length).toBe(0);
  }, 160000);

  it('a whole reply lost: the sender polls and the receiver answers again', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq === 2, damageReply: (n) => (n === 1 ? 'all' : false) });
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().events.some((e) => e.kind === 'poll')).toBe(true);
  }, 160000);

  it('delayed reply (receiver 700 ms slower to answer) still lands inside the computed listen window', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, replyDelayMs: 700, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq === 1 });
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().events.filter((e) => e.kind === 'poll').length).toBe(0);
  }, 160000);

  it('reverse channel completely dead: one blind robust pass still delivers the file (sender honestly "unconfirmed")', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, dropTx: (who) => who === 'b', damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq <= 1 }, 200);
    expect(p.sender.state).toBe('unconfirmed');
    expect(p.sender.snapshot().blindPasses).toBe(1);
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
  }, 210000);

  it('insufficient information never yields a file: no repairs possible (feedback off, data lost) → no file, nothing false', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, feedback: false, blind: false, listenMs: 1500, damage: (b) => b.kind === 'data' && b.seq <= 2 });
    expect(p.verifiedFile()).toBeNull();
    expect(p.sender.state).toBe('unconfirmed');
  }, 160000);

  it('compatibility: a V7.1 receiver (one NEED copy) with a V7.2 sender, and a V7.2 receiver with a V7.1 sender', async () => {
    const a = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, needCopies: 1, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq === 4 });
    expect(a.sender.state).toBe('confirmed');
    const b = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, adaptive: false, needCopies: 2, damage: (x, pass) => pass === 1 && x.kind === 'data' && x.seq === 4 });
    expect(b.sender.state).toBe('confirmed');
    expect(bytesEqual(b.verifiedFile()!, data)).toBe(true);
  }, 200000);

  it('asymmetric channels: noisy reverse path (≈ 6 dB in-band at the sender) still completes', async () => {
    const p = await run({ bytes: data, profile: FAST, protection: SPEED_PROT, noiseSender: 0.02, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq === 3 });
    expect(['confirmed', 'unconfirmed']).toContain(p.sender.state);
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
  }, 200000);

  it('the decoded NEED message round-trips (format unchanged from V7.1)', () => {
    const m = need(3, [[0, 2], [5, 1]], true);
    const enc = new Uint8Array([0x71, 1, 3, 1, 2, 0, 2, 5, 1]);
    expect(decodeRepairMessage(enc)).toEqual(m);
    expect(Q6_MODES[0].label).toContain('DBPSK');
  });
});

void RepairRequester;

describe('V7.2 Automatic adapts to the last measured first-pass loss (memory only)', () => {
  it('Automatic starts in the Reliability profile after a heavy DQPSK loss; Speed and Reliability keep their first pass; one-burst files unchanged', async () => {
    const { chooseV71 } = await import('../src/v71/strategy');
    const mem = await import('../src/v71/channelMemory');
    const base = { protection: true, senderFeedback: true, size: 1444 } as const;
    expect(chooseV71({ ...base, preference: 'auto' }).profile.key).toBe('q6-auto');
    const heavy = { t: 0, modeId: 1, loss: 0.5 };
    expect(chooseV71({ ...base, preference: 'auto', observation: heavy }).profile.key).toBe('q6-robust');
    expect(chooseV71({ ...base, preference: 'auto', observation: heavy }).protection).toEqual({ ratio: 0.25, min: 2, groupMax: 32 });
    expect(chooseV71({ ...base, preference: 'auto', observation: { t: 0, modeId: 1, loss: 0.2 } }).profile.key).toBe('q6-auto');
    expect(chooseV71({ ...base, preference: 'auto', observation: { t: 0, modeId: 3, loss: 0.95 } }).profile.key).toBe('q6-robust');
    expect(chooseV71({ ...base, preference: 'auto', observation: { t: 0, modeId: 3, loss: 0.7 } }).profile.key).toBe('q6-auto');
    expect(chooseV71({ ...base, preference: 'speed', observation: heavy, generation: 'v8' }).profile.key).toBe('q6-fast');
    expect(chooseV71({ ...base, preference: 'speed', observation: heavy }).profile.key).toBe('q6-speed'); // V8.1 default
    expect(chooseV71({ ...base, preference: 'reliability', observation: heavy }).profile.key).toBe('q6-robust');
    expect(chooseV71({ ...base, size: 50, preference: 'auto', observation: heavy }).profile.key).toBe('q6-auto');
    expect(mem.speedShouldSuggestAutomatic({ t: 0, modeId: 3, loss: 0.75 })).toBe(true);
    expect(mem.speedShouldSuggestAutomatic({ t: 0, modeId: 3, loss: 0.25 })).toBe(false);
    mem.noteFirstPass({ t: 1000, modeId: 1, loss: 0.4 });
    expect(mem.recentObservation(2000)?.loss).toBe(0.4);
    expect(mem.recentObservation(1000 + mem.OBSERVATION_MAX_AGE_MS + 1)).toBeNull();
    mem.clearChannelMemory();
    expect(mem.recentObservation(2000)).toBeNull();
  });

  it('the sender reports the first-pass loss (from the first NEED, or 0 after a first-pass DONE)', async () => {
    const plan = await makePlan(randomBytes(700, 14));
    const io = new FakeIO(plan);
    const s = new RepairSender({ io, plan });
    s.start();
    await io.advance(plan.airtime(io.played[0]) * 1000 + 10);
    s.handle(need(1, [[0, 1]]), 1);
    expect(s.snapshot().firstPassLoss).toBeCloseTo(0.5);
    const io2 = new FakeIO(plan);
    const s2 = new RepairSender({ io: io2, plan });
    s2.start();
    await io2.advance(plan.airtime(io2.played[0]) * 1000 + 10);
    s2.handle({ type: 'done', pass: 1 }, 3);
    expect(s2.snapshot().firstPassLoss).toBe(0);
  });
});

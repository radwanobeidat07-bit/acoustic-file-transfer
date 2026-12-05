/**
 * V7.1 tests: packet-level erasure code, REPAIR/TRAILER frames, protected plans,
 * reconstruction in the receiver (decoded-frame level AND waveform level), and the
 * demodulator's independent acquisition.
 */
import { describe, expect, it } from 'vitest';
import { coefficient, encodeRepair, gfInv, gfMul, groupSize, layoutFor, member, recoverGroup, validLayout } from '../src/v71/erasure';
import { decodeQ6Frame, encodeQ6Frame, toV1Frames } from '../src/modem/quiet6/frames';
import { encodeBurstHeader, FB, getQ6Profile, Q6_BANDS, Q6_MODES } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6, type Q6Burst, type Q6Protection } from '../src/modem/quiet6/plan';
import { Q6Modulator } from '../src/modem/quiet6/modulator';
import { Q6Demodulator } from '../src/modem/quiet6/demodulator';
import { QuietFrontEnd } from '../src/modem/quiet6/dsp';
import { TransferReceiver } from '../src/transfer/receiver';
import { ReceiverEngine } from '../src/transfer/engine';
import { bytesEqual } from '../src/utils/bytes';
import { mulberry32 } from '../src/utils/hash';
import { addNoise, concatF32, randomBytes, silence } from './helpers';

const SR = 48000;
const LIMIT = 1 << 20;
const AUTO = getQ6Profile('q6-auto')!;
const PROT: Q6Protection = { ratio: 0.25, min: 2, groupMax: 32 };

// ------------------------------------------------------------------ erasure code
describe('V7.1 erasure code (Cauchy Reed–Solomon over GF(256))', () => {
  it('GF(256) arithmetic: inverses and distributivity', () => {
    for (let a = 1; a < 256; a++) expect(gfMul(a, gfInv(a))).toBe(1);
    const r = mulberry32(3);
    for (let i = 0; i < 500; i++) {
      const a = Math.floor(r() * 256), b = Math.floor(r() * 256), c = Math.floor(r() * 256);
      expect(gfMul(a, b ^ c)).toBe(gfMul(a, b) ^ gfMul(a, c));
    }
  });

  it('every erasure pattern up to R missing is rebuilt exactly (K = 5, R = 3, all patterns)', () => {
    const K = 5, R = 3, L = 37;
    const src = Array.from({ length: K }, (_, j) => randomBytes(j === K - 1 ? 20 : L, 100 + j)); // short last packet
    const reps = Array.from({ length: R }, (_, r) => encodeRepair(src, r, L));
    const padded = src.map((s) => { const p = new Uint8Array(L); p.set(s); return p; });
    let patterns = 0;
    for (let mask = 0; mask < 1 << (K + R); mask++) {
      // mask bit set = packet lost; sources are bits 0..K-1, repairs K..K+R-1
      const have = new Map<number, Uint8Array>();
      const rep = new Map<number, Uint8Array>();
      for (let j = 0; j < K; j++) if (!(mask & (1 << j))) have.set(j, src[j]);
      for (let r = 0; r < R; r++) if (!(mask & (1 << (K + r)))) rep.set(r, reps[r]);
      const missing = K - have.size;
      const out = recoverGroup(K, L, have, rep);
      if (missing > rep.size) {
        expect(out).toBeNull();
        continue;
      }
      patterns++;
      expect(out).not.toBeNull();
      for (const [j, d] of out!) expect(bytesEqual(d, padded[j])).toBe(true);
      expect(out!.size).toBe(missing);
    }
    expect(patterns).toBe(93); // recoverable patterns of 256: lost sources ≤ repairs kept
  });

  it('large groups and late repair indices (K = 64, 12 missing, repairs 40..51)', () => {
    const K = 64, L = 48;
    const src = Array.from({ length: K }, (_, j) => randomBytes(L, j));
    const lost = [0, 1, 2, 7, 13, 31, 32, 33, 50, 61, 62, 63];
    const have = new Map(src.map((s, j) => [j, s] as [number, Uint8Array]).filter(([j]) => !lost.includes(j)));
    const rep = new Map<number, Uint8Array>();
    for (let r = 40; r < 52; r++) rep.set(r, encodeRepair(src, r, L));
    const out = recoverGroup(K, L, have, rep)!;
    for (const j of lost) expect(bytesEqual(out.get(j)!, src[j])).toBe(true);
  });

  it('layouts interleave packets across groups and validate untrusted values', () => {
    const l = layoutFor(100, 32);
    expect(l.G).toBe(4);
    expect([0, 1, 2, 3].map((g) => groupSize(l, g)).reduce((a, b) => a + b, 0)).toBe(100);
    expect(member(l, 1, 2)).toBe(9);
    expect(validLayout({ n: 3, G: 4 })).toBe(false);
    expect(validLayout({ n: 1000, G: 1 })).toBe(false); // group larger than MAX_GROUP
    expect(() => coefficient(128, 0)).toThrow();
  });
});

// ------------------------------------------------------------------ frames
describe('V7.1 REPAIR and TRAILER frames', () => {
  it('round-trip and are ignored (no V1 frames) by the V1 conversion', () => {
    const rep = { type: 'repair' as const, tid: 0xbeef, n: 9, G: 1, g: 0, r: 3, data: randomBytes(240, 1) };
    const d = decodeQ6Frame(encodeQ6Frame(rep), LIMIT);
    expect(d.ok && d.frame).toEqual(rep);
    const tr = { type: 'trailer' as const, tid: 7, listening: true, pass: 2, listenMs: 4500, G: 3 };
    const t = decodeQ6Frame(encodeQ6Frame(tr), LIMIT);
    expect(t.ok && t.frame).toEqual(tr);
    expect(toV1Frames(rep, 60)).toEqual([]);
  });

  it('reject malformed or corrupted REPAIR/TRAILER bodies', () => {
    const body = encodeQ6Frame({ type: 'repair', tid: 1, n: 5, G: 2, g: 1, r: 0, data: new Uint8Array(10) });
    const bad = body.slice();
    bad[8] ^= 0x40;
    expect(decodeQ6Frame(bad, LIMIT).ok).toBe(false); // CRC-32
    expect(() => encodeQ6Frame({ type: 'repair', tid: 1, n: 2, G: 3, g: 0, r: 0, data: new Uint8Array(4) })).toThrow();
    expect(() => encodeQ6Frame({ type: 'repair', tid: 1, n: 5, G: 2, g: 2, r: 0, data: new Uint8Array(4) })).toThrow();
  });
});

// ------------------------------------------------------------------ plan
describe('V7.1 protected plan', () => {
  it('without protection, bursts are exactly V6 (same bodies, same order)', async () => {
    const data = randomBytes(1100, 4);
    const a = await Q6Plan.create({ name: 'a', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 9 });
    const b = await Q6Plan.create({ name: 'a', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 9, protection: null });
    expect(b.bursts().map((x) => x.body)).toEqual(a.bursts().map((x) => x.body));
  });

  it('sources first, then repairs round-robin over groups, META, optional TRAILER', async () => {
    const plan = await Q6Plan.create({ name: 'a', mime: '', bytes: randomBytes(240 * 40, 5) }, { profile: AUTO, maxFileSize: LIMIT, tid: 9, protection: PROT });
    expect(plan.layout).toEqual({ n: 40, G: 2 });
    const bursts = plan.bursts(undefined, { trailer: { pass: 1, listenMs: 4000 } });
    const kinds = bursts.map((b) => b.kind);
    const firstRepair = kinds.indexOf('repair');
    expect(kinds.slice(0, firstRepair).filter((k) => k === 'data')).toHaveLength(40);
    expect(plan.repairCount).toBe(10);
    expect(kinds.filter((k) => k === 'repair')).toHaveLength(10);
    expect(bursts.filter((b) => b.kind === 'repair').slice(0, 4).map((b) => `${b.group}/${b.seq}`)).toEqual(['0/0', '1/0', '0/1', '1/1']);
    expect(kinds.at(-1)).toBe('trailer');
    expect(kinds.at(-2)).toBe('meta');
  });

  it('single-burst files keep the V6 FILE burst; Reliability may repeat it', async () => {
    const plan = await Q6Plan.create({ name: 't', mime: '', bytes: randomBytes(50, 1) }, { profile: AUTO, maxFileSize: LIMIT, protection: PROT, repeatSingle: 2 });
    const b = plan.bursts();
    expect(b.map((x) => x.kind)).toEqual(['file', 'file']);
    expect(plan.layout).toBeNull();
  });
});

// ------------------------------------------------------------------ decoded-frame level reconstruction
async function feedPlan(rx: TransferReceiver, _plan: Q6Plan, bursts: Q6Burst[], drop: (b: Q6Burst, i: number) => boolean): Promise<void> {
  bursts.forEach((b, i) => {
    if (drop(b, i)) return;
    const d = decodeQ6Frame(b.body, LIMIT);
    if (!d.ok) throw new Error(d.reason);
    const f = d.frame;
    if (f.type === 'repair') rx.acceptRepair(0x51600000 | f.tid, { n: f.n, G: f.G, g: f.g, r: f.r, payload: f.data }, i, i + 1);
    else for (const v1 of toV1Frames(f, 60)) rx.acceptFrame(v1, i, i + 1);
  });
  await rx.idle();
}

describe('V7.1 reconstruction in the receiver (decoded frames)', () => {
  const cases: Array<[string, (b: Q6Burst) => boolean, boolean]> = [
    ['missing first packet', (b) => b.kind === 'data' && b.seq === 0, true],
    ['missing middle packet', (b) => b.kind === 'data' && b.seq === 2, true],
    ['missing final packet (short, padded)', (b) => b.kind === 'data' && b.seq === 4, true],
    ['two missing packets', (b) => b.kind === 'data' && (b.seq === 1 || b.seq === 3), true],
    ['two consecutive packets + first META', (b) => (b.kind === 'data' && (b.seq === 2 || b.seq === 3)) || (b.kind === 'meta' && b.seq === 0), true],
    ['one data packet and one repair packet lost', (b) => (b.kind === 'data' && b.seq === 1) || (b.kind === 'repair' && b.seq === 0), true],
    ['three missing packets with two repairs (insufficient)', (b) => b.kind === 'data' && b.seq < 3, false],
    ['both META lost (no file description)', (b) => b.kind === 'meta', false],
  ];
  for (const [name, drop, ok] of cases) {
    it(`${name} → ${ok ? 'exact file' : 'never verified'}`, async () => {
      const data = randomBytes(1100, 11); // 5 packets of 240 B (last 140 B), 2 repairs
      const plan = await Q6Plan.create({ name: 'f.bin', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 0x42, protection: PROT });
      const rx = new TransferReceiver({ maxFileSize: LIMIT });
      await feedPlan(rx, plan, plan.bursts(), drop);
      const got = rx.getFile(0x51600042);
      if (ok) expect(got && bytesEqual(got.file, data)).toBe(true);
      else {
        expect(got).toBeNull();
        const s = rx.snapshots()[0];
        expect(s.status).not.toBe('verified');
      }
    });
  }

  it('repairs before META, duplicates, out-of-order arrival and per-group needs', async () => {
    const data = randomBytes(240 * 40 + 17, 12);
    const plan = await Q6Plan.create({ name: 'f', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 0x43, protection: PROT });
    const bursts = plan.bursts();
    const shuffled = [...bursts.filter((b) => b.kind === 'repair'), ...bursts.filter((b) => b.kind !== 'repair').reverse(), ...bursts.slice(0, 6)];
    const rx = new TransferReceiver({ maxFileSize: LIMIT });
    // Lose 5 packets of group 0 (needs 5 > 5 repairs? group 0 has 20 packets → 5 repairs) and 2 of group 1.
    const lost = new Set([0, 2, 4, 6, 8, 1, 3]);
    await feedPlan(rx, plan, shuffled, (b) => b.kind === 'data' && lost.has(b.seq));
    const s = rx.snapshots()[0];
    expect(s.status).toBe('verified');
    expect(bytesEqual(rx.getFile(0x51600043)!.file, data)).toBe(true);
    // Reconstruction happens as soon as the information suffices, so some packets are rebuilt
    // before their (later, out-of-order) direct copies arrive.
    expect(s.erasure!.reconstructed).toBeGreaterThanOrEqual(7);
    expect(s.duplicates).toBeGreaterThan(0);
  });

  it('reports exactly how many packets each group still needs', async () => {
    const data = randomBytes(240 * 40, 13);
    const plan = await Q6Plan.create({ name: 'f', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 0x44, protection: PROT });
    const rx = new TransferReceiver({ maxFileSize: LIMIT });
    // group 0 loses 7 (has 5 repairs → needs 2); group 1 loses 1 of its repairs only (needs 0)
    const lost = new Set([0, 2, 4, 6, 8, 10, 12]);
    await feedPlan(rx, plan, plan.bursts(), (b) => (b.kind === 'data' && lost.has(b.seq)) || (b.kind === 'repair' && b.group === 1 && b.seq === 0));
    expect(rx.groupNeeds(0x51600044)).toEqual([2, 0]);
    // Two new repair packets for group 0 complete the file.
    const extra = plan.repairPass([{ g: 0, from: 5, count: 2 }]);
    await feedPlan(rx, plan, extra, () => false);
    expect(bytesEqual(rx.getFile(0x51600044)!.file, data)).toBe(true);
  });

  it('a REPAIR whose layout or size contradicts META is rejected; memory before META is bounded', async () => {
    const rx = new TransferReceiver({ maxFileSize: 1000 });
    const plan = await Q6Plan.create({ name: 'f', mime: '', bytes: randomBytes(900, 1) }, { profile: AUTO, maxFileSize: 1000, tid: 5, protection: PROT });
    const r0 = decodeQ6Frame(plan.repairBurst(0, 0).body, LIMIT);
    if (!r0.ok || r0.frame.type !== 'repair') throw new Error('bad');
    // Wrong layout for the same transfer.
    rx.acceptRepair(0x51600005, { n: r0.frame.n, G: 1, g: 0, r: 0, payload: r0.frame.data }, 0, 1);
    rx.acceptRepair(0x51600005, { n: r0.frame.n + 1, G: 1, g: 0, r: 1, payload: r0.frame.data }, 0, 1);
    expect(rx.snapshots()[0].rejected).toBe(1);
    // Flood before META: bounded by maxFileSize.
    for (let r = 2; r < 20; r++) rx.acceptRepair(0x51600005, { n: r0.frame.n, G: 1, g: 0, r, payload: new Uint8Array(240) }, 0, 1);
    expect(rx.snapshots()[0].erasure!.repairsHeld).toBeLessThanOrEqual(4);
  });

  it('a lying REPAIR (valid CRC, wrong content) can never produce a verified file', async () => {
    const data = randomBytes(1100, 14);
    const plan = await Q6Plan.create({ name: 'f', mime: '', bytes: data }, { profile: AUTO, maxFileSize: LIMIT, tid: 0x46, protection: PROT });
    const rx = new TransferReceiver({ maxFileSize: LIMIT });
    const bursts = plan.bursts().map((b) => {
      if (b.kind !== 'repair' || b.seq !== 0) return b;
      const d = decodeQ6Frame(b.body, LIMIT);
      if (!d.ok || d.frame.type !== 'repair') throw new Error('bad');
      const forged = d.frame.data.slice();
      forged[3] ^= 1;
      return { ...b, body: encodeQ6Frame({ ...d.frame, data: forged }) };
    });
    let failed = 0;
    await feedPlan(new Proxy(rx, {}), plan, bursts, (b) => b.kind === 'data' && b.seq === 1 || (b.kind === 'repair' && b.seq === 1));
    const s = rx.snapshots()[0];
    if (s.status === 'failed' || s.verifyFailures) failed++;
    expect(rx.getFile(0x51600046)).toBeNull();
    expect(failed).toBe(1);
  });
});

// ------------------------------------------------------------------ waveform level
/** Render a pass, then remove or corrupt the audio of selected bursts. */
async function waveformRun(data: Uint8Array, o: { protection?: Q6Protection | null; damage: (b: Q6Burst) => 'zero' | 'noise' | null; profile?: typeof AUTO; snr?: number }) {
  const plan = await Q6Plan.create({ name: 'w.bin', mime: '', bytes: data }, { profile: o.profile ?? AUTO, maxFileSize: LIMIT, tid: 0x77, protection: o.protection ?? null });
  const parts: Float32Array[] = [silence(0.3, SR)];
  const damaged: string[] = [];
  for (const c of renderQ6(plan, plan.bursts(), SR, 0.35)) {
    const x = c.samples.slice();
    const d = c.burst ? o.damage(c.burst) : null;
    if (d) {
      damaged.push(`${c.burst!.kind}${c.burst!.seq}`);
      // Damage the middle of the burst (body): a dropout or a loud in-band noise burst.
      const a = Math.floor(x.length * 0.35), b = Math.floor(x.length * 0.65);
      const r = mulberry32(x.length);
      for (let i = a; i < b; i++) x[i] = d === 'zero' ? 0 : x[i] + 2.5 * (r() - 0.5); // ≈ −3 dB in-band SNR
    }
    parts.push(x);
  }
  parts.push(silence(0.5, SR));
  let sig = concatF32(parts);
  if (o.snr !== undefined) sig = addNoise(sig, 0.0005, 3);
  const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: LIMIT, quiet6: [Q6_BANDS[0]] });
  for (let i = 0; i < sig.length; i += 2048) e.push(sig.subarray(i, i + 2048));
  await e.idle();
  const file = e.receiver.getFile(0x51600077);
  return { ok: !!file && bytesEqual(file.file, data), snap: e.snapshot(), damaged };
}

describe('V7.1 waveform-level packet loss (real modem, real receiver)', () => {
  const data = randomBytes(1100, 21);

  it('V6 baseline: one damaged DATA burst loses the file', async () => {
    const r = await waveformRun(data, { damage: (b) => (b.kind === 'data' && b.seq === 2 ? 'zero' : null) });
    expect(r.ok).toBe(false);
    expect(r.snap.transfers[0].missing).toBe(1);
  });

  it('protected: first, middle and final DATA bursts each removed → exact file', async () => {
    for (const seq of [0, 2, 4]) {
      const r = await waveformRun(data, { protection: PROT, damage: (b) => (b.kind === 'data' && b.seq === seq ? 'zero' : null) });
      expect(r.ok, `data ${seq}`).toBe(true);
      expect(r.snap.transfers[0].erasure!.reconstructed).toBe(1);
    }
  });

  it('protected: two DATA bursts hit by loud in-band noise → exact file; the journal shows the CRC failures', async () => {
    const r = await waveformRun(data, { protection: PROT, damage: (b) => (b.kind === 'data' && (b.seq === 1 || b.seq === 2) ? 'noise' : null) });
    expect(r.ok).toBe(true);
    const q = r.snap.quiet6!;
    expect(q.stageCounts.crcFailed).toBeGreaterThanOrEqual(2);
    expect(q.journal.filter((j) => j.stage === 'crc-failed').length).toBeGreaterThanOrEqual(2);
    expect(q.journal.some((j) => j.frame?.startsWith('REPAIR'))).toBe(true);
  });

  it('protected: a damaged REPAIR burst plus a damaged DATA burst → exact file', async () => {
    const r = await waveformRun(data, { protection: PROT, damage: (b) => ((b.kind === 'data' && b.seq === 3) || (b.kind === 'repair' && b.seq === 0) ? 'zero' : null) });
    expect(r.ok).toBe(true);
  });

  it('protected: the first META damaged → the final META still describes the file', async () => {
    const r = await waveformRun(data, { protection: PROT, damage: (b) => ((b.kind === 'meta' && b.seq === 0) || (b.kind === 'data' && b.seq === 1) ? 'zero' : null) });
    expect(r.ok).toBe(true);
  });

  it('protected but unrecoverable (3 DATA lost, 2 repairs) → never a false success', async () => {
    const r = await waveformRun(data, { protection: PROT, damage: (b) => (b.kind === 'data' && b.seq <= 2 ? 'zero' : null) });
    expect(r.ok).toBe(false);
    const t = r.snap.transfers[0];
    expect(t.status).not.toBe('verified');
    expect(t.erasure!.neededTotal).toBe(1);
  });

  it('a lost burst never prevents detection of the following bursts (every later burst decoded)', async () => {
    const r = await waveformRun(data, { damage: (b) => (b.kind === 'data' && b.seq === 1 ? 'zero' : null) });
    const decoded = r.snap.quiet6!.journal.filter((j) => j.stage === 'decoded').map((j) => j.frame);
    expect(decoded).toEqual(expect.arrayContaining(['DATA #0', 'DATA #2', 'DATA #3', 'DATA #4']));
  });
});

// ------------------------------------------------------------------ independent acquisition
describe('V7.1 demodulator: a bogus long header cannot blind the receiver', () => {
  /** A burst whose header claims `claim` bytes but whose body is only `real` bytes, followed by normal bursts. */
  function bogus(claimBytes: number, lookahead: boolean): { ok: number; superseded: number } {
    const band = Q6_BANDS[0];
    const mod = new Q6Modulator(band, SR, 0.35);
    const m = Q6_MODES[0];
    // Render a valid short burst, then replace its header with one claiming a long body.
    const shortBody = encodeQ6Frame({ type: 'data', tid: 1, seq: 0, data: randomBytes(20, 1) });
    const realHeaderBurst = mod.render(shortBody, m);
    void encodeBurstHeader(m.id, claimBytes);
    // Emulate the bogus header by rendering a burst that really has the long length but truncating it
    // (the receiver's view of a CRC-8 false accept: a header says "long", the sound stops early).
    const longBody = encodeQ6Frame({ type: 'data', tid: 1, seq: 0, data: randomBytes(claimBytes - 9, 2) });
    const truncated = mod.render(longBody, m).subarray(0, realHeaderBurst.length);
    const parts: Float32Array[] = [silence(0.3, SR), truncated, silence(0.03, SR)];
    for (let i = 1; i <= 4; i++) {
      parts.push(mod.render(encodeQ6Frame({ type: 'data', tid: 1, seq: i, data: randomBytes(100, 10 + i) }), m));
      parts.push(silence(0.025, SR));
    }
    parts.push(silence(0.5, SR));
    const sig = addNoise(concatF32(parts), 0.0005, 9);
    const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: band.centerHz });
    let ok = 0;
    let superseded = 0;
    const d = new Q6Demodulator(band, {
      burst: (b) => { if (decodeQ6Frame(b, LIMIT).ok) ok++; },
      superseded: () => { superseded++; },
    }, { lookahead });
    for (let i = 0; i < sig.length; i += 2048) { const r = fe.push(sig.subarray(i, i + 2048)); d.push(r.re, r.im, r.count); }
    void FB;
    return { ok, superseded };
  }

  it('V6 behaviour (lookahead off): the bursts after a truncated 1500-byte claim are lost', () => {
    expect(bogus(1500, false).ok).toBe(0);
  });

  it('V7.1: the four following bursts are all decoded', () => {
    const r = bogus(1500, true);
    expect(r.ok).toBe(4);
    expect(r.superseded).toBe(1);
  });
});

// ------------------------------------------------------------------ hybrid recovery over sound
import { decodeRepairMessage, encodeRepairMessage } from '../src/v71/repairMessages';
import { repairPair } from './v71repair';

describe('V7.1 repair messages', () => {
  it('NEED/DONE round-trip and reject malformed payloads', () => {
    const need = { type: 'need' as const, pass: 3, noMeta: true, needs: [{ g: 0, need: 2 }, { g: 5, need: 1 }] };
    expect(decodeRepairMessage(encodeRepairMessage(need))).toEqual(need);
    expect(decodeRepairMessage(encodeRepairMessage({ type: 'done', pass: 9 }))).toEqual({ type: 'done', pass: 9 });
    expect(decodeRepairMessage(new Uint8Array([0x71, 1, 0, 2, 1, 0]))).toBeNull(); // unknown flag
    expect(decodeRepairMessage(new Uint8Array([4, 2, 0]))).toBeNull(); // a V4 link message
  });
});

describe('V7.1 hybrid recovery between two simulated devices (rendered audio both ways)', () => {
  const data = randomBytes(1100, 31); // 5 source packets, 2 proactive repairs

  it('clean channel: verified in the first pass, the sender gets DONE (receiver-confirmed)', async () => {
    const p = await repairPair({ bytes: data, protection: PROT });
    p.sender.start();
    await p.sim.run(p.finished, 60);
    expect(p.sender.state).toBe('confirmed');
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
    expect(p.sender.snapshot().repairPasses).toBe(0);
  }, 60000);

  it('three DATA bursts lost (beyond the proactive repair): one NEED, one repair pass, verified and confirmed', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq <= 2 });
    p.sender.start();
    await p.sim.run(p.finished, 90);
    expect(p.sender.state).toBe('confirmed');
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
    const s = p.sender.snapshot();
    expect(s.repairPasses).toBe(1);
    expect(s.lastNeed).toBe(1);
    expect(s.extraRepairs).toBe(2); // need 1 + margin 1: never the whole file
  }, 90000);

  it('the first NEED is lost: the sender polls again and still completes', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, damage: (b, pass) => pass === 1 && b.kind === 'data' && b.seq <= 2, dropTx: (who, n) => who === 'b' && n === 0 });
    p.sender.start();
    await p.sim.run(p.finished, 120);
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().polls + p.sim.dropped).toBeGreaterThanOrEqual(1);
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
  }, 120000);

  it('a repair pass is damaged too: a second round completes it (V7.1 escalation rule)', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, adaptive: false, damage: (b, pass) => (pass === 1 && b.kind === 'data' && b.seq <= 2) || (pass === 2 && b.kind === 'repair') });
    p.sender.start();
    await p.sim.run(p.finished, 150);
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().repairPasses).toBe(2);
    expect(p.sender.snapshot().robustPasses).toBe(1); // round 2 escalated to the metadata mode
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true);
  }, 150000);

  it('the DONE is lost: the poll gets a second DONE (never a duplicate file, never a false claim)', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, dropTx: (who, n) => who === 'b' && n === 0 });
    p.sender.start();
    await p.sim.run(p.finished, 60);
    expect(p.sender.state).toBe('confirmed');
    expect(p.sender.snapshot().polls).toBe(1);
  }, 60000);

  it('no feedback at all (receiver never answers): the sender ends "unconfirmed" after bounded polls', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, feedback: false, listenMs: 2000, v81: false }); // V7.2/V8 polling (V8.1: tests/v81.test.ts)
    p.sender.start();
    await p.sim.run(p.finished, 60);
    expect(p.sender.state).toBe('unconfirmed');
    expect(p.sender.snapshot().polls).toBe(2);
    expect(bytesEqual(p.verifiedFile()!, data)).toBe(true); // one-way FEC still delivered it
  }, 60000);

  it('bounded: a channel that destroys every repair ends in a failure report, never a false success', async () => {
    const p = await repairPair({ bytes: data, protection: PROT, maxRepairPasses: 2, damage: (b) => b.kind === 'data' || b.kind === 'repair' });
    p.sender.start();
    await p.sim.run(p.finished, 200);
    expect(['failed', 'unconfirmed']).toContain(p.sender.state);
    expect(p.verifiedFile()).toBeNull();
  }, 200000);

  it('cancellation stops immediately', async () => {
    const p = await repairPair({ bytes: data, protection: PROT });
    p.sender.start();
    await p.sim.run(() => false, 2);
    p.sender.cancel();
    expect(p.sender.state).toBe('cancelled');
  }, 30000);
});

// ------------------------------------------------------------------ strategy and settings
import { chooseV71, describePlan, V71_PROTECTION } from '../src/v71/strategy';
import { DEFAULT_SETTINGS, loadSettings, q71SendDecision } from '../src/settings';

describe('V7.1 strategy (what each preference does)', () => {
  const base = { protection: true, senderFeedback: true } as const;
  it('one-burst files keep the V6 path (Speed and Automatic: V6 Automatic, no repeat); Reliability repeats the burst', () => {
    for (const pref of ['speed', 'auto'] as const) {
      const d = chooseV71({ ...base, preference: pref, size: 50 });
      expect(d.profile.key).toBe('q6-auto');
      expect(d.repeatSingle).toBe(1);
    }
    // Reliability: the same one-burst V6 FILE burst (DBPSK r½), sent twice — also for 161–240 B,
    // which Robust's 160-byte packets would split into several packets.
    for (const size of [50, 200]) {
      const r = chooseV71({ ...base, preference: 'reliability', size });
      expect(r.profile.key).toBe('q6-auto');
      expect(r.repeatSingle).toBe(2);
    }
    expect(chooseV71({ ...base, preference: 'reliability', size: 241 }).profile.key).toBe('q6-robust');
  });
  it('multi-packet files: Speed = Fast r¾ + light recovery, Automatic = V6 Automatic + 25 %, Reliability = Robust + 35 %', () => {
    expect(chooseV71({ ...base, preference: 'speed', size: 4096, generation: 'v8' }).profile.key).toBe('q6-fast'); // V8.1: q6-speed (tests/v81.test.ts)
    expect(chooseV71({ ...base, preference: 'auto', size: 4096 }).profile.key).toBe('q6-auto');
    expect(chooseV71({ ...base, preference: 'reliability', size: 4096 }).profile.key).toBe('q6-robust');
    expect(V71_PROTECTION.speed.ratio).toBeLessThan(V71_PROTECTION.auto.ratio);
    expect(V71_PROTECTION.auto.ratio).toBeLessThan(V71_PROTECTION.reliability.ratio);
    expect(chooseV71({ ...base, preference: 'auto', size: 4096 }).feedback).toBe(true);
  });
  it('recovery off = the V7 transmission; manual profile wins; feedback follows the setting', () => {
    const off = chooseV71({ preference: 'auto', size: 4096, protection: false, senderFeedback: true });
    expect(off.protection).toBeNull();
    expect(off.feedback).toBe(false);
    expect(off.repeatSingle).toBe(1);
    expect(chooseV71({ ...base, preference: 'speed', size: 4096, manualProfile: 'q6-robust' }).profile.key).toBe('q6-robust');
    expect(chooseV71({ ...base, senderFeedback: false, preference: 'auto' }).feedback).toBe(false);
  });
  it('the plan applies protection only to multi-packet files, and describePlan says what is sent', async () => {
    const d = chooseV71({ ...base, preference: 'auto', size: 2000 });
    const multi = await Q6Plan.create({ name: 'm', mime: '', bytes: randomBytes(2000, 3) }, { profile: d.profile, maxFileSize: LIMIT, protection: d.protection, repeatSingle: d.repeatSingle });
    expect(multi.repairCount).toBeGreaterThan(0);
    expect(describePlan(d, multi)).toMatch(/recovery packets, then repair on request/);
    const one = await Q6Plan.create({ name: 's', mime: '', bytes: randomBytes(50, 3) }, { profile: d.profile, maxFileSize: LIMIT, protection: d.protection, repeatSingle: d.repeatSingle });
    expect(one.repairCount).toBe(0);
    expect(one.bursts().length).toBe(1);
    expect(describePlan(d, one)).toMatch(/unchanged V6 fast path/);
  });
});

describe('V7.1 repair escalation', () => {
  it('an escalated repair pass uses the metadata mode; the receiver rebuilds from it like any repair', async () => {
    const plan = await Q6Plan.create({ name: 'e', mime: '', bytes: randomBytes(2000, 9) }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT, protection: { ratio: 0.25, min: 2, groupMax: 32 } });
    const normal = plan.repairPass([{ g: 0, from: 5, count: 2 }]);
    const robust = plan.repairPass([{ g: 0, from: 5, count: 2 }], { robust: true });
    const reps = (b: Q6Burst[]) => b.filter((x) => x.kind === 'repair');
    expect(reps(normal).every((b) => plan.modeOf(b).id === plan.profile.mode.id)).toBe(true);
    expect(reps(robust).every((b) => plan.modeOf(b).id === plan.profile.metaMode.id)).toBe(true);
    // Same frame bodies: only the modulation changes.
    expect(reps(robust).map((b) => [...b.body])).toEqual(reps(normal).map((b) => [...b.body]));
  });
});

describe('V7.1 settings', () => {
  it('defaults: recovery, sender feedback and receiver answers on; stored V7 settings without them load as on', () => {
    expect(DEFAULT_SETTINGS.v7).toMatchObject({ recovery: true, senderFeedback: true, answerRepairs: true });
    const store = new Map<string, string>();
    const g = globalThis as unknown as { localStorage?: unknown };
    const prev = g.localStorage;
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    try {
      const old = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
      old.v7 = { receiver: 'auto', manualProfile: false };
      store.set('afx.settings.v1', JSON.stringify(old));
      const s = loadSettings();
      expect(s.v7).toMatchObject({ recovery: true, senderFeedback: true, answerRepairs: true });
    } finally {
      g.localStorage = prev;
    }
  });
  it('q71SendDecision validates the band at the real sample rate and never substitutes it', () => {
    const r = q71SendDecision(DEFAULT_SETTINGS, 4096, 48000);
    expect(r.ok).toBe(true);
    const low = q71SendDecision(DEFAULT_SETTINGS, 4096, 32000);
    expect(low.ok).toBe(false);
    expect(low.decision.profile.band.centerHz).toBe(r.decision.profile.band.centerHz);
  });
});

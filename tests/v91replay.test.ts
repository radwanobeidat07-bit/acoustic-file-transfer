/**
 * V9.1 persistent replay guard for encrypted APP frames. PROTOCOL SIMULATION (frames injected
 * as decoded bytes, exactly what the receiver engine hands to the node). Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { AppKind, encodeApp, sealApp } from '../src/platform/appFrame';
import { encodeAck, encodeText } from '../src/platform/payloads';
import { AppReplayGuard, MAX_PER_PEER, type ReplayKV } from '../src/platform/replay';

const A = 0xa0000001, B = 0xb0000002;
const pairKey = new Uint8Array(32).fill(3);
const keysAB = (me: number) => (peer: number) => ((me === A && peer === B) || (me === B && peer === A) ? pairKey : null);

function memKV(): ReplayKV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v), remove: (k) => void data.delete(k) };
}

const nonce = (b: number) => new Uint8Array(12).fill(b);
const text = (s: string, id: number, n: Uint8Array, key = pairKey) =>
  sealApp({ kind: AppKind.Text, secure: true, src: A, dst: B, chan: 0, id }, encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode(s) }), key, n).then(encodeApp);

const texts = (m: AcousticMedium) => (m.nodes.get(B)!.conversations.get(`d:${A}`)?.messages ?? []).map((x) => x.text);

describe('V9.1 replay guard (unit)', () => {
  it('reports new → session → replay across a reload, per device, bounded', () => {
    const kv = memKV();
    const g1 = new AppReplayGuard(kv);
    expect(g1.status(A, nonce(1))).toBe('new');
    g1.accept(A, nonce(1));
    expect(g1.status(A, nonce(1))).toBe('session');
    expect(g1.status(B, nonce(1))).toBe('new'); // per device
    const g2 = new AppReplayGuard(kv); // reload
    expect(g2.status(A, nonce(1))).toBe('replay');
    expect(g2.status(A, nonce(2))).toBe('new');
    // Ring bound: after MAX_PER_PEER newer frames the oldest is forgotten (documented limit).
    for (let i = 0; i < MAX_PER_PEER; i++) {
      const n = new Uint8Array(12);
      new DataView(n.buffer).setUint32(0, i + 1000);
      g2.accept(A, n);
    }
    expect(new AppReplayGuard(kv).status(A, nonce(1))).toBe('new');
    expect(kv.data.get(`aft9-replay:${A.toString(16)}`)!.length).toBe(MAX_PER_PEER * 16);
    g2.forget(A);
    expect(kv.data.size).toBe(0);
  });

  it('ignores a corrupted store instead of failing', () => {
    const kv = memKV();
    kv.set(`aft9-replay:${A.toString(16)}`, '<not hex> 0101010101010101 zz');
    const g = new AppReplayGuard(kv);
    expect(g.status(A, nonce(1))).toBe('replay'); // the one valid entry survives
    expect(g.status(A, nonce(2))).toBe('new');
  });
});

describe('V9.1 replay guard in the platform node (protocol simulation)', () => {
  it('a recorded encrypted message replayed after a reload is dropped; new messages still arrive', async () => {
    const kv = memKV();
    const m1 = new AcousticMedium(31);
    const b1 = m1.add({ id: B, name: 'B', pos: [0, 0], opts: { keyFor: keysAB(B), replayGuard: new AppReplayGuard(kv) } });
    const rec = await text('meet at 5', 41, nonce(7));
    await b1.receive(rec);
    await m1.clock.run(3000);
    expect(texts(m1)).toEqual(['meet at 5']);
    // Same recording again in the same session: an ordinary duplicate (no second message).
    await b1.receive(rec);
    await m1.clock.run(3000);
    expect(texts(m1)).toEqual(['meet at 5']);
    expect(b1.stats.replays).toBe(0);

    // Reload: a fresh node (empty history) with the same persistent store.
    const m2 = new AcousticMedium(32);
    const b2 = m2.add({ id: B, name: 'B', pos: [0, 0], opts: { keyFor: keysAB(B), replayGuard: new AppReplayGuard(kv) } });
    await b2.receive(rec);
    await m2.clock.run(3000);
    expect(texts(m2)).toEqual([]);
    expect(b2.stats.replays).toBe(1);
    expect(b2.stats.authFailures).toBe(0);
    // A genuinely new message from the same device is accepted.
    await b2.receive(await text('new plan: 6', 42, nonce(8)));
    await m2.clock.run(3000);
    expect(texts(m2)).toEqual(['new plan: 6']);
  });

  it('replayed encrypted acknowledgements from an earlier session are dropped too', async () => {
    const kv = memKV();
    const g = new AppReplayGuard(kv);
    g.accept(B, nonce(9));
    const m = new AcousticMedium(33);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A), replayGuard: new AppReplayGuard(kv) } });
    const ack = await sealApp({ kind: AppKind.Ack, secure: true, src: B, dst: A, chan: 0, id: 5 }, encodeAck({ acked: 1, bitmap: 1 }), pairKey, nonce(9));
    await a.receive(encodeApp(ack));
    expect(a.stats.replays).toBe(1);
  });

  it('forged frames do not enter the store (no poisoning of a later genuine nonce)', async () => {
    const kv = memKV();
    const m = new AcousticMedium(34);
    const b = m.add({ id: B, name: 'B', pos: [0, 0], opts: { keyFor: keysAB(B), replayGuard: new AppReplayGuard(kv) } });
    await b.receive(await text('forged', 50, nonce(5), new Uint8Array(32).fill(9)));
    await m.clock.run(2000);
    expect(b.stats.authFailures).toBe(1);
    expect(kv.data.size).toBe(0);
    await b.receive(await text('genuine', 51, nonce(5)));
    await m.clock.run(2000);
    expect(texts(m)).toEqual(['genuine']);
  });

  it('without a guard (V9.0 behaviour) the same replay was shown again', async () => {
    const rec = await text('meet at 5', 41, nonce(7));
    for (const seed of [35, 36]) {
      const m = new AcousticMedium(seed);
      const b = m.add({ id: B, name: 'B', pos: [0, 0], opts: { keyFor: keysAB(B) } });
      await b.receive(rec);
      await m.clock.run(2000);
      expect(texts(m)).toEqual(['meet at 5']);
    }
  });

  it('two-way encrypted conversation still delivers and acknowledges with guards on both sides', async () => {
    const m = new AcousticMedium(37);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A), replayGuard: new AppReplayGuard(memKV()) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B), replayGuard: new AppReplayGuard(memKV()) } });
    m.loss = 0.2;
    const p1 = a.sendText(B, 'one');
    await m.clock.run(30_000);
    const p2 = b.sendText(A, 'two');
    await m.clock.run(60_000); // run() takes an absolute virtual time
    const states = [(await p1).state, (await p2).state];
    for (const s of states) expect(['delivered', 'unconfirmed']).toContain(s);
    expect(a.stats.replays + b.stats.replays).toBe(0);
  });
});

describe('V9.1 broadcast receipt retry rounds (protocol simulation)', () => {
  const tag = new Uint8Array(32).fill(5);

  it('a later round collects answers that collided or were lost, and answered devices stay silent', async () => {
    const { AcousticMedium: M } = await import('./platformSim');
    let one = 0, three = 0;
    const n = 8, trials = 6;
    for (let t = 0; t < trials; t++) {
      for (const rounds of [1, 3]) {
        const m = new M(500 + t);
        m.loss = 0.15;
        const a = m.add({ id: 1, name: 'S', pos: [0, 0] });
        for (let i = 0; i < n; i++) m.add({ id: 100 + i, name: `R${i}`, pos: [Math.cos(i) * 1.5, Math.sin(i) * 1.5], opts: { receipts: true, fileStatus: () => ({ status: 'verified', deficit: 0 }) } });
        const p = a.requestReceipts(0x1234, tag, 8, rounds);
        await m.clock.run(60_000);
        const s = await p;
        // Never a duplicate entry, never an invented device.
        const ids = s.verified.map((x) => x.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) expect(id).toBeGreaterThanOrEqual(100);
        if (rounds === 1) one += ids.length; else three += ids.length;
      }
    }
    expect(three).toBeGreaterThan(one);
    expect(three / trials).toBeGreaterThanOrEqual(7);
  });

  it('round 1 is byte-identical to the V9.0 request; excluded devices do not answer', async () => {
    const { encodeReceiptRequest } = await import('../src/platform/node');
    const { encodeReceipt } = await import('../src/platform/payloads');
    expect(encodeReceiptRequest(0x1234, 6, tag.slice(0, 8))).toEqual(encodeReceipt({ tid: 0x1234, status: 0, deficit: 6, tag: tag.slice(0, 8) }));
    const m = new AcousticMedium(77);
    const b = m.add({ id: B, name: 'B', pos: [0, 0], opts: { receipts: true, fileStatus: () => ({ status: 'verified', deficit: 0 }) } });
    const req = (ex: number[], id: number) => encodeApp({ kind: AppKind.Receipt, secure: false, src: A, dst: 0, chan: 0, id, payload: encodeReceiptRequest(0x1234, 2, tag.slice(0, 8), ex) });
    await b.receive(req([B], 1));
    await m.clock.run(5000);
    expect(b.stats.framesOut).toBe(0);
    await b.receive(req([0x12345678], 2));
    await m.clock.run(10_000);
    expect(b.stats.framesOut).toBe(1);
    // Malformed exclude list (not a multiple of 4 bytes) is rejected.
    const bad = encodeReceiptRequest(0x1234, 2, tag.slice(0, 8), [1]).slice(0, 15);
    await b.receive(encodeApp({ kind: AppKind.Receipt, secure: false, src: A, dst: 0, chan: 0, id: 3, payload: bad }));
    expect(b.stats.malformed).toBe(1);
  });
});

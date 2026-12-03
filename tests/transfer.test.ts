import { describe, expect, it } from 'vitest';
import { getProfile } from '../src/modem/profiles';
import { FrameType, type Frame } from '../src/protocol/frame';
import { TransferReceiver, type ReceiverEvent } from '../src/transfer/receiver';
import { TransmissionPlan } from '../src/transfer/sender';
import { mulberry32 } from '../src/utils/hash';
import { randomBytes } from './helpers';

const profile = getProfile(2)!;
const LIMIT = 1 << 20;

async function setup(size: number, packetSize = 128) {
  const bytes = randomBytes(size, size + 1);
  const plan = await TransmissionPlan.create(
    { name: 'test.bin', mime: 'application/octet-stream', bytes },
    { profile, packetSize, maxFileSize: LIMIT, transferId: 0xabc },
  );
  const events: ReceiverEvent[] = [];
  const rx = new TransferReceiver({ maxFileSize: LIMIT }, (e) => events.push(e));
  return { bytes, plan, rx, events };
}

const deliver = (rx: TransferReceiver, f: Frame, t = 0) => rx.acceptFrame(f, t, t + 1);

describe('transmission plan', () => {
  it('sequences META, DATA (with periodic META) and END', async () => {
    const { plan } = await setup(2000);
    const seq = plan.sequence();
    expect(plan.meta.packetCount).toBe(16);
    expect(seq[0]).toEqual({ type: 'meta', seq: 0 });
    expect(seq.at(-1)).toEqual({ type: 'end', seq: 0 });
    expect(seq.filter((f) => f.type === 'data').map((f) => f.seq)).toEqual([...Array(16).keys()]);
    expect(seq.filter((f) => f.type === 'meta').length).toBe(2);
    expect(plan.sequence([3, 7]).map((f) => f.type)).toEqual(['meta', 'data', 'data', 'end']);
  });

  it('enforces the prototype size limit and packet size bounds', async () => {
    await expect(
      TransmissionPlan.create({ name: 'a', mime: '', bytes: new Uint8Array(11) }, { profile, packetSize: 128, maxFileSize: 10 }),
    ).rejects.toThrow(/limit/);
    await expect(
      TransmissionPlan.create({ name: 'a', mime: '', bytes: new Uint8Array(5) }, { profile, packetSize: 8, maxFileSize: 10 }),
    ).rejects.toThrow(/Packet size/);
  });
});

describe('transfer receiver', () => {
  it('reconstructs a file delivered in order', async () => {
    const { bytes, plan, rx, events } = await setup(1000);
    for (const pf of plan.sequence()) deliver(rx, plan.frame(pf));
    await rx.idle();
    const v = events.find((e) => e.kind === 'verified');
    expect(v && v.kind === 'verified' && v.file).toEqual(bytes);
    expect(rx.snapshots()[0]).toMatchObject({ status: 'verified', received: 8, missing: 0 });
  });

  it('accepts out-of-order and duplicate packets, and DATA before META', async () => {
    const { bytes, plan, rx } = await setup(3000);
    const data = plan.sequence().filter((f) => f.type === 'data');
    const r = mulberry32(5);
    const shuffled = [...data, ...data.slice(0, 5)].sort(() => r() - 0.5);
    for (const pf of shuffled) deliver(rx, plan.frame(pf));
    expect(rx.snapshots()[0].status).toBe('awaiting-meta');
    deliver(rx, plan.frame({ type: 'meta', seq: 0 }));
    await rx.idle();
    expect(rx.getFile(0xabc)?.file).toEqual(bytes);
    expect(rx.snapshots()[0].duplicates).toBe(5);
  });

  it('tracks missing packets and completes on a repeat pass', async () => {
    const { bytes, plan, rx } = await setup(2500);
    const seq = plan.sequence();
    const drop = new Set([2, 3, 11, 19]);
    for (const pf of seq) if (!(pf.type === 'data' && drop.has(pf.seq))) deliver(rx, plan.frame(pf));
    let s = rx.snapshots()[0];
    expect(s.status).toBe('receiving');
    expect(s.missing).toBe(4);
    expect(s.missingRanges).toBe('2-3, 11, 19');
    expect(s.endSeen).toBe(true);
    // Second pass loses different packets; previously received ones are retained.
    for (const pf of seq) if (!(pf.type === 'data' && [0, 1, 11].includes(pf.seq))) deliver(rx, plan.frame(pf));
    await rx.idle();
    s = rx.snapshots()[0];
    expect(s.missing).toBe(1);
    // Selective retransmission of the remaining packet.
    for (const pf of plan.sequence([11])) deliver(rx, plan.frame(pf));
    await rx.idle();
    expect(rx.getFile(0xabc)?.file).toEqual(bytes);
  });

  it('rejects packets with bad index or length once META is known', async () => {
    const { plan, rx, events } = await setup(1000);
    deliver(rx, plan.frame({ type: 'meta', seq: 0 }));
    const f = plan.frame({ type: 'data', seq: 0 });
    deliver(rx, { ...f, seq: 99 });
    deliver(rx, { ...f, payload: f.payload.subarray(0, 10), payloadLength: 10 });
    expect(events.filter((e) => e.kind === 'rejected').length).toBe(2);
    expect(rx.snapshots()[0].received).toBe(0);
  });

  it('never reports success when assembled data does not match the hash', async () => {
    const { plan, rx, events } = await setup(600);
    // Simulate a corrupted packet that slipped past the CRC (e.g. a forged frame).
    for (const pf of plan.sequence()) {
      const f = plan.frame(pf);
      if (f.type === FrameType.Data && f.seq === 2) {
        const p = f.payload.slice();
        p[7] ^= 1;
        deliver(rx, { ...f, payload: p });
      } else deliver(rx, f);
    }
    await rx.idle();
    expect(events.some((e) => e.kind === 'verified')).toBe(false);
    expect(events.find((e) => e.kind === 'failed')).toBeTruthy();
    const s = rx.snapshots()[0];
    expect(s.status).toBe('receiving');
    expect(s.received).toBe(0); // discarded, awaiting a clean repeat
    expect(rx.getFile(0xabc)).toBeNull();
    // A clean repeat then succeeds.
    for (const pf of plan.sequence()) deliver(rx, plan.frame(pf));
    await rx.idle();
    expect(rx.getFile(0xabc)?.file).toEqual(plan.file.bytes);
  });

  it('handles empty files', async () => {
    const { plan, rx } = await setup(0);
    expect(plan.meta.packetCount).toBe(0);
    for (const pf of plan.sequence()) deliver(rx, plan.frame(pf));
    await rx.idle();
    expect(rx.getFile(0xabc)?.file).toEqual(new Uint8Array(0));
  });

  it('keeps separate transfers apart and bounds memory before META', async () => {
    const a = await setup(500);
    const b = await TransmissionPlan.create(
      { name: 'b', mime: '', bytes: randomBytes(500, 77) },
      { profile, packetSize: 128, maxFileSize: LIMIT, transferId: 0xdef },
    );
    const interleaved = a.plan.sequence().flatMap((pf, i) => [a.plan.frame(pf), b.frame(b.sequence()[i])]);
    for (const f of interleaved) deliver(a.rx, f);
    await a.rx.idle();
    expect(a.rx.getFile(0xabc)?.file).toEqual(a.bytes);
    expect(a.rx.getFile(0xdef)?.file).toEqual(b.file.bytes);

    const small = new TransferReceiver({ maxFileSize: 300 });
    const f = b.frame({ type: 'data', seq: 0 });
    for (let i = 0; i < 10; i++) deliver(small, { ...f, seq: i });
    expect(small.snapshots()[0].received).toBeLessThanOrEqual(2);
  });
});

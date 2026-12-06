/**
 * V9/V13/V17/V18 platform node in the virtual acoustic environment (tests/platformSim.ts).
 * PROTOCOL SIMULATION unless a test says "waveform". Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { AppKind, encodeApp, sealApp } from '../src/platform/appFrame';
import { encodeAck, encodeText } from '../src/platform/payloads';
import type { PlatformNode } from '../src/platform/node';

const A = 0xa0000001, B = 0xb0000002, C = 0xc0000003, D = 0xd0000004;
const pairKey = new Uint8Array(32).fill(3);
const keysAB = (me: number) => (peer: number) => ((me === A && peer === B) || (me === B && peer === A) ? pairKey : null);

function convText(n: PlatformNode, key: string): string[] {
  return (n.conversations.get(key)?.messages ?? []).map((m) => m.text);
}

describe('V18 messaging (protocol simulation)', () => {
  it('direct message is delivered and acknowledged', async () => {
    const m = new AcousticMedium(1);
    const a = m.add({ id: A, name: 'Laptop', pos: [0, 0] });
    const b = m.add({ id: B, name: 'Phone', pos: [1, 0] });
    const p = a.sendText(B, 'Hello from the laptop');
    await m.clock.run(20_000);
    const msg = await p;
    expect(msg.state).toBe('delivered');
    expect(convText(b, `d:${A}`)).toEqual(['Hello from the laptop']);
    expect(b.conversations.get(`d:${A}`)!.messages[0].secure).toBe(false);
  });

  it('long multi-fragment Unicode message is reassembled exactly', async () => {
    const m = new AcousticMedium(2);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    const b = m.add({ id: B, name: 'B', pos: [1, 0] });
    const text = 'السلام عليكم — this is a longer message with emoji 🎧 and Arabic text. '.repeat(6);
    const p = a.sendText(B, text);
    await m.clock.run(60_000);
    expect((await p).state).toBe('delivered');
    expect(convText(b, `d:${A}`)).toEqual([text.normalize('NFC')]);
  });

  it('with 30 % frame loss: "delivered" is never reported unless the recipient has the exact message, and no duplicates appear', async () => {
    let delivered = 0, unconfirmed = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const m = new AcousticMedium(seed);
      m.loss = 0.3;
      const a = m.add({ id: A, name: 'A', pos: [0, 0] });
      const b = m.add({ id: B, name: 'B', pos: [1, 0] });
      const text = `message ${seed} `.repeat(30);
      const p = a.sendText(B, text);
      await m.clock.run(120_000);
      const msg = await p;
      const got = convText(b, `d:${A}`);
      expect(got.length).toBeLessThanOrEqual(1);
      if (msg.state === 'delivered') { delivered++; expect(got).toEqual([text]); }
      else { unconfirmed++; expect(msg.state).toBe('unconfirmed'); }
    }
    expect(delivered).toBeGreaterThanOrEqual(5);
    expect(delivered + unconfirmed).toBe(12);
  });

  it('unreachable recipient: bounded attempts, then "delivery unconfirmed"', async () => {
    const m = new AcousticMedium(3);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    m.add({ id: B, name: 'B', pos: [50, 0] });
    const p = a.sendText(B, 'anyone there?');
    await m.clock.run(60_000);
    expect((await p).state).toBe('unconfirmed');
    const sent = m.delivered.length; // nobody in range: nothing delivered at all
    expect(sent).toBe(0);
    expect(a.stats.framesOut).toBe(4); // first attempt + 3 retries (V9.3), then stop
  });

  it('duplicate frames produce one message and a repeated acknowledgement', async () => {
    const m = new AcousticMedium(4);
    m.add({ id: A, name: 'A', pos: [0, 0] });
    const b = m.add({ id: B, name: 'B', pos: [1, 0] });
    const f = encodeApp({ kind: AppKind.Text, secure: false, src: A, dst: B, chan: 0, id: 77, payload: encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('once') }) });
    await b.receive(f);
    await b.receive(f);
    await m.clock.run(5000);
    expect(convText(b, `d:${A}`)).toEqual(['once']);
    expect(b.stats.duplicates).toBe(1);
  });

  it('incoming text is stored as plain text (no markup interpretation happens in the node)', async () => {
    const m = new AcousticMedium(5);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    const b = m.add({ id: B, name: 'B', pos: [1, 0] });
    const p = a.sendText(B, '<img src=x onerror=alert(1)>');
    await m.clock.run(20_000);
    await p;
    expect(convText(b, `d:${A}`)).toEqual(['<img src=x onerror=alert(1)>']);
  });
});

describe('V18 secure messaging (protocol simulation)', () => {
  it('paired devices exchange encrypted, authenticated messages and acknowledgements', async () => {
    const m = new AcousticMedium(6);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B) } });
    const p = a.sendText(B, 'private');
    await m.clock.run(20_000);
    const msg = await p;
    expect(msg.secure).toBe(true);
    expect(msg.state).toBe('delivered');
    const got = b.conversations.get(`d:${A}`)!.messages[0];
    expect(got.text).toBe('private');
    expect(got.secure).toBe(true);
  });

  it('a forged encrypted frame (wrong key) is dropped and counted', async () => {
    const m = new AcousticMedium(7);
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B) } });
    const forged = await sealApp({ kind: AppKind.Text, secure: true, src: A, dst: B, chan: 0, id: 5 }, encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('fake') }), new Uint8Array(32).fill(9));
    await b.receive(encodeApp(forged));
    await m.clock.run(3000);
    expect(b.stats.authFailures).toBe(1);
    expect(b.conversations.get(`d:${A}`)).toBeUndefined();
  });

  it('a plain direct message impersonating a paired device is dropped (no downgrade)', async () => {
    const m = new AcousticMedium(8);
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B), encrypt: true } });
    await b.receive(encodeApp({ kind: AppKind.Text, secure: false, src: A, dst: B, chan: 0, id: 6, payload: encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('spoof') }) }));
    await m.clock.run(3000);
    expect(b.stats.authFailures).toBe(1);
    expect(b.conversations.get(`d:${A}`)).toBeUndefined();
    // Broadcasts stay plain by design and are still shown (marked not encrypted).
    await b.receive(encodeApp({ kind: AppKind.Text, secure: false, src: A, dst: 0, chan: 0, id: 7, payload: encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('hello all') }) }));
    await m.clock.run(1000);
    expect(b.conversations.get('all')!.messages[0].secure).toBe(false);
  });

  it('an unauthenticated acknowledgement cannot confirm an encrypted message', async () => {
    const m = new AcousticMedium(8);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A) } });
    m.add({ id: B, name: 'B', pos: [40, 0], opts: { keyFor: keysAB(B) } }); // out of range
    const p = a.sendText(B, 'secret');
    await m.clock.run(500);
    const id = a.conversations.get(`d:${B}`)!.messages[0].id;
    // Attacker near A injects a plain ACK claiming to come from B.
    await a.receive(encodeApp({ kind: AppKind.Ack, secure: false, src: B, dst: A, chan: 0, id: 999, payload: encodeAck({ acked: id, bitmap: 1 }) }));
    await m.clock.run(60_000);
    expect((await p).state).toBe('unconfirmed');
  });

  it('a third device in range cannot read the encrypted message', async () => {
    const m = new AcousticMedium(9);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A) } });
    m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B) } });
    const c = m.add({ id: C, name: 'C', pos: [1, 1] });
    const p = a.sendText(B, 'for B only');
    await m.clock.run(20_000);
    await p;
    for (const conv of c.conversations.values()) expect(conv.messages.map((x) => x.text)).not.toContain('for B only');
  });
});

describe('V4/V9 presence and V17 rooms (protocol simulation)', () => {
  it('an announcement is answered by discoverable devices only, with spread replies', async () => {
    const m = new AcousticMedium(10);
    const a = m.add({ id: A, name: 'Laptop', pos: [0, 0] });
    m.add({ id: B, name: 'Phone', pos: [1, 0] });
    m.add({ id: C, name: 'Tablet', pos: [0, 1] });
    m.add({ id: D, name: 'Hidden', pos: [1, 1], opts: { discoverable: false } });
    const ann = a.announce();
    await m.clock.run(10_000);
    await ann;
    expect([...a.peers.values()].map((p) => p.name).sort()).toEqual(['Phone', 'Tablet']);
    expect(m.delivered.filter((d) => d.reason === 'collision').length).toBeLessThanOrEqual(2);
  });

  it('room on physical channel A: create, join, message reaches participants', async () => {
    const m = new AcousticMedium(11);
    const a = m.add({ id: A, name: 'Host', pos: [0, 0] });
    const b = m.add({ id: B, name: 'Guest', pos: [1, 0] });
    const room = await (async () => { const p = a.createRoom('Study group', 1); await m.clock.run(5000); return p; })();
    expect(b.rooms.get(room.id)?.name).toBe('Study group');
    const j = b.joinRoom(room.id);
    await m.clock.run(10_000);
    await j;
    expect([...a.rooms.get(room.id)!.members.keys()].sort()).toEqual([A, B].sort());
    const s = a.sendText({ room: room.id }, 'Welcome');
    await m.clock.run(20_000);
    expect((await s).state).toBe('sent'); // no per-member acknowledgement for rooms
    expect(convText(b, `r:${room.id}`)).toEqual(['Welcome']);
  });

  it('listen-before-talk: two devices sending at once both get through', async () => {
    const m = new AcousticMedium(12);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    const b = m.add({ id: B, name: 'B', pos: [1, 0] });
    const pa = a.sendText(B, 'from A');
    await m.clock.run(30);
    const pb = b.sendText(A, 'from B');
    await m.clock.run(60_000);
    expect((await pa).state).toBe('delivered');
    expect((await pb).state).toBe('delivered');
  });
});

describe('V13 opt-in relay (protocol simulation)', () => {
  it('A reaches C through B when A and C cannot hear each other; no loops, bounded forwarding', async () => {
    const m = new AcousticMedium(13);
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { relay: true } });
    const b = m.add({ id: B, name: 'B', pos: [5, 0], opts: { relay: true } });
    const c = m.add({ id: C, name: 'C', pos: [10, 0], opts: { relay: true } });
    expect(m.hears(A, C)).toBe(false);
    const p = a.sendText(C, 'hop hop');
    await m.clock.run(60_000);
    expect((await p).state).toBe('delivered');
    expect(convText(c, `d:${A}`)).toEqual(['hop hop']);
    expect(c.conversations.get(`d:${A}`)!.messages[0].relayed).toBe(true);
    expect(b.stats.relayed).toBeGreaterThanOrEqual(2); // message + acknowledgement
    expect(b.stats.relayed).toBeLessThanOrEqual(6);
  });

  it('relay disabled: the message stays unconfirmed', async () => {
    const m = new AcousticMedium(14);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    m.add({ id: B, name: 'B', pos: [5, 0] });
    m.add({ id: C, name: 'C', pos: [10, 0] });
    const p = a.sendText(C, 'no relay');
    await m.clock.run(60_000);
    expect((await p).state).toBe('unconfirmed');
  });
});

describe('V9 broadcast receipts (protocol simulation)', () => {
  it('collects verified / incomplete reports from receivers in random slots', async () => {
    const m = new AcousticMedium(15);
    const tag = new Uint8Array(32).fill(5);
    const a = m.add({ id: A, name: 'Sender', pos: [0, 0] });
    m.add({ id: B, name: 'Phone', pos: [1, 0], opts: { receipts: true, fileStatus: () => ({ status: 'verified', deficit: 0 }) } });
    m.add({ id: C, name: 'Tablet', pos: [0, 1], opts: { receipts: true, fileStatus: () => ({ status: 'incomplete', deficit: 2 }) } });
    m.add({ id: D, name: 'Other', pos: [1, 1], opts: { receipts: true, fileStatus: () => null } });
    const p = a.requestReceipts(0x1234, tag, 6);
    await m.clock.run(20_000);
    const s = await p;
    expect(s.verified.map((x) => x.id)).toEqual([B]);
    expect(s.incomplete).toEqual([{ id: C, name: 'Device C000', deficit: 2 }]);
  });
});

describe('Waveform channel (each frame rendered and decoded by the real receiver)', () => {
  it('direct message delivered over the per-frame waveform channel', async () => {
    const m = new AcousticMedium(16);
    m.phy = 'waveform';
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    const b = m.add({ id: B, name: 'B', pos: [1, 0] });
    const p = a.sendText(B, 'over real waveforms: مرحبا');
    await m.clock.run(30_000);
    expect((await p).state).toBe('delivered');
    expect(convText(b, `d:${A}`)).toEqual(['over real waveforms: مرحبا']);
  });
});

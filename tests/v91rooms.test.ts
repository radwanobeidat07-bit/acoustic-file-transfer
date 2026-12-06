/**
 * V9.1 private rooms (experimental) and re-acknowledgement of repeated frames.
 * PROTOCOL SIMULATION (tests/platformSim.ts). Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { AppKind, encodeApp, sealApp } from '../src/platform/appFrame';
import { encodeGame, encodeRoomGrant, encodeText, GameOp } from '../src/platform/payloads';
import type { PlatformNode } from '../src/platform/node';

const A = 0xa0000001, B = 0xb0000002, C = 0xc0000003, D = 0xd0000004;
const kAB = new Uint8Array(32).fill(3), kAD = new Uint8Array(32).fill(4);
const keys = (me: number) => (peer: number) => {
  const pair = [me, peer].sort().join('-');
  if (pair === [A, B].sort().join('-')) return kAB;
  if (pair === [A, D].sort().join('-')) return kAD;
  return null;
};
const roomTexts = (n: PlatformNode, room: number) => (n.conversations.get(`r:${room}`)?.messages ?? []).map((m) => `${m.text}${m.secure ? ' 🔒' : ''}`);

describe('V9.1 private rooms (protocol simulation)', () => {
  it('only devices granted the key read the room; a non-member in range sees nothing', async () => {
    const m = new AcousticMedium(81);
    const a = m.add({ id: A, name: 'Host', pos: [0, 0], opts: { keyFor: keys(A) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keys(B) } });
    const c = m.add({ id: C, name: 'C', pos: [0, 1], opts: { keyFor: keys(C) } });
    const p = a.createPrivateRoom('Study group', [B, C]); // C is not paired: skipped
    await m.clock.run(20_000);
    const { room, grants } = await p;
    expect(grants).toEqual([{ peer: B, state: 'delivered' }]);
    expect(b.rooms.get(room.id)?.key).toBeDefined();
    expect(c.rooms.get(room.id)).toBeUndefined(); // private rooms are not announced
    const s = a.sendText({ room: room.id }, 'chapter 3 tonight');
    await m.clock.run(40_000);
    expect((await s).state).toBe('sent');
    expect(roomTexts(b, room.id)).toEqual(['chapter 3 tonight 🔒']);
    for (const conv of c.conversations.values()) expect(conv.messages.map((x) => x.text)).not.toContain('chapter 3 tonight');
    expect(c.stats.authFailures).toBeGreaterThan(0);
    // B answers in the room; the host reads it.
    const back = b.sendText({ room: room.id }, 'ok');
    await m.clock.run(60_000);
    await back;
    expect(roomTexts(a, room.id)).toContain('ok 🔒');
  });

  it('removing a member rotates the key: the removed device cannot read later messages', async () => {
    const m = new AcousticMedium(82);
    const a = m.add({ id: A, name: 'Host', pos: [0, 0], opts: { keyFor: keys(A) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keys(B) } });
    const d = m.add({ id: D, name: 'D', pos: [0, 1], opts: { keyFor: keys(D) } });
    const p = a.createPrivateRoom('Team', [B, D]);
    await m.clock.run(30_000);
    const { room } = await p;
    expect(d.rooms.get(room.id)?.epoch).toBe(1);
    const r = a.removeRoomMember(room.id, D);
    await m.clock.run(60_000);
    expect(await r).toEqual([{ peer: B, state: 'delivered' }]);
    expect(b.rooms.get(room.id)?.epoch).toBe(2);
    expect(d.rooms.get(room.id)?.epoch).toBe(1);
    const s = a.sendText({ room: room.id }, 'after removal');
    await m.clock.run(90_000);
    await s;
    expect(roomTexts(b, room.id)).toEqual(['after removal 🔒']);
    expect(roomTexts(d, room.id)).toEqual([]);
  });

  it('rejects plain messages in a private room, grants that are not encrypted, and grants from a non-host', async () => {
    const m = new AcousticMedium(83);
    const a = m.add({ id: A, name: 'Host', pos: [0, 0], opts: { keyFor: keys(A) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keys(B) } });
    const p = a.createPrivateRoom('R', [B]);
    await m.clock.run(20_000);
    const { room } = await p;
    const before = b.stats.authFailures;
    // Plain text claiming to be in the private room.
    await b.receive(encodeApp({ kind: AppKind.Text, secure: false, src: C, dst: 0, chan: room.id, id: 9, payload: encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('fake') }) }));
    // A plain grant (anyone could send it).
    await b.receive(encodeApp({ kind: AppKind.Room, secure: false, src: C, dst: B, chan: 0, id: 10, payload: encodeRoomGrant({ room: 777, band: 0, name: 'x', epoch: 1, key: new Uint8Array(32) }) }));
    // An encrypted grant from D (paired with A only, so B cannot open it) for the same room.
    const dGrant = await sealApp({ kind: AppKind.Room, secure: true, src: D, dst: B, chan: 0, id: 11 }, encodeRoomGrant({ room: room.id, band: 0, name: 'hijack', epoch: 9, key: new Uint8Array(32) }), kAD);
    await b.receive(encodeApp(dGrant));
    await m.clock.run(30_000);
    expect(roomTexts(b, room.id)).toEqual([]);
    expect(b.rooms.get(777)).toBeUndefined();
    expect(b.rooms.get(room.id)!.name).toBe('R');
    expect(b.stats.authFailures - before).toBe(3);
  });
});

describe('V9.1 re-acknowledgement of repeated acknowledged frames', () => {
  it('a repeated game frame (its acknowledgement was lost) is acknowledged again, not processed twice', async () => {
    const m = new AcousticMedium(84);
    const got: unknown[] = [];
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { onGame: (g) => got.push(g) } });
    const frame = encodeApp({ kind: AppKind.Game, secure: false, src: A, dst: B, chan: 0, id: 33, payload: encodeGame({ game: 1, op: GameOp.Invite, gameId: 5, turn: 0, hash: 0, data: new Uint8Array(0) }) });
    await b.receive(frame);
    await m.clock.run(3000);
    await b.receive(frame);
    await m.clock.run(6000);
    expect(got).toHaveLength(1);
    expect(b.stats.framesOut).toBe(2);
  });

  it('with 30 % frame loss, more game messages end confirmed than before the fix would allow', async () => {
    const m = new AcousticMedium(85);
    m.loss = 0.3;
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    m.add({ id: B, name: 'B', pos: [1, 0], opts: { onGame: () => undefined } });
    const states: string[] = [];
    for (let i = 0; i < 12; i++) {
      const p = a.sendGame(B, { game: 1, op: GameOp.Invite, gameId: 100 + i, turn: 0, hash: 0, data: new Uint8Array(0) });
      await m.clock.run(m.clock.t + 15_000);
      states.push(await p);
    }
    // Delivery is unconfirmed only when all three attempts lost the frame or its acknowledgement.
    expect(states.filter((s) => s === 'delivered').length).toBeGreaterThanOrEqual(10);
  });
});

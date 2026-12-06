/** V20 (V9.1) device configuration: validation, approval inbox, and the encrypted CONFIG frame (protocol simulation). */
import { describe, expect, it } from 'vitest';
import { ConfigInbox, CONFIG_SCHEMA_PREFS, describePrefs, encodePrefs, MAX_PENDING, PENDING_MS, validatePrefs } from '../src/platform/config';
import { AcousticMedium } from './platformSim';
import { AppKind, encodeApp } from '../src/platform/appFrame';
import { encodeConfig, encodeGame, GameOp } from '../src/platform/payloads';

const A = 0xa0000001, B = 0xb0000002;
const pairKey = new Uint8Array(32).fill(3);
const keysAB = (me: number) => (peer: number) => ((me === A && peer === B) || (me === B && peer === A) ? pairKey : null);

describe('V20 preference validation', () => {
  it('accepts only whitelisted keys with valid values; rejects the whole proposal otherwise', () => {
    expect(validatePrefs('{"name":"Kitchen tablet","theme":"dark","receipts":false}')).toEqual({ ok: true, prefs: { name: 'Kitchen tablet', theme: 'dark', receipts: false } });
    for (const bad of [
      '{"name":"x","url":"https://example.com"}', // unknown key
      '{"theme":"purple"}',
      '{"discoverable":"yes"}',
      '{"name":""}',
      '{"name":"' + 'a'.repeat(25) + '"}',
      '{"name":"evil\\u202etxt.exe"}', // bidi override (format character)
      '{"name":"line\\nbreak"}', // control character
      '[]', '"text"', '{}', 'not json', '{"__proto__":{"x":1}}',
    ]) expect(validatePrefs(bad).ok, bad).toBe(false);
  });

  it('descriptions show exactly what will change', () => {
    expect(describePrefs({ discoverable: false, theme: 'light' })).toEqual([
      { key: 'discoverable', label: 'Answer announcements from nearby devices', value: 'Off' },
      { key: 'theme', label: 'Appearance', value: 'Light' },
    ]);
    expect(() => encodePrefs({ name: '' })).toThrow();
  });
});

describe('V20 approval inbox', () => {
  it('queues only authenticated proposals from paired devices; bounded; expiring; replaces per device', () => {
    let now = 0;
    const box = new ConfigInbox(() => now);
    const body = encodePrefs({ theme: 'dark' });
    expect('rejected' in box.receive(CONFIG_SCHEMA_PREFS, body, A, 'A', true, false)).toBe(true); // not paired
    expect('rejected' in box.receive(CONFIG_SCHEMA_PREFS, body, A, 'A', false, true)).toBe(true); // not authenticated
    expect('rejected' in box.receive(9, body, A, 'A', true, true)).toBe(true); // unknown schema
    expect('queued' in box.receive(CONFIG_SCHEMA_PREFS, body, A, 'A', true, true)).toBe(true);
    expect('queued' in box.receive(CONFIG_SCHEMA_PREFS, encodePrefs({ theme: 'light' }), A, 'A', true, true)).toBe(true);
    expect(box.pending).toHaveLength(1); // newer replaced older
    expect(box.pending[0].prefs.theme).toBe('light');
    for (let i = 1; i < MAX_PENDING; i++) box.receive(CONFIG_SCHEMA_PREFS, body, 100 + i, 'X', true, true);
    expect('rejected' in box.receive(CONFIG_SCHEMA_PREFS, body, 999, 'Y', true, true)).toBe(true);
    now = PENDING_MS + 1;
    expect(box.take(box.pending[0]?.id ?? 1)).toBeNull(); // expired
    expect(box.pending).toHaveLength(0);
  });
});

describe('V20 CONFIG frames between devices (protocol simulation)', () => {
  it('a paired device proposes settings encrypted; the receiver gets them authenticated', async () => {
    const m = new AcousticMedium(61);
    const got: Array<{ body: string; secure: boolean }> = [];
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { keyFor: keysAB(A) } });
    m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B), onConfig: (_s, body, _f, secure) => got.push({ body, secure }) } });
    const p = a.sendConfig(B, CONFIG_SCHEMA_PREFS, encodePrefs({ receipts: false }));
    await m.clock.run(20_000);
    expect(await p).toBe('delivered');
    expect(got).toEqual([{ body: '{"receipts":false}', secure: true }]);
  });

  it('refuses to send to an unpaired device; a plain forged proposal from a paired id is dropped', async () => {
    const m = new AcousticMedium(62);
    const a = m.add({ id: A, name: 'A', pos: [0, 0] });
    await expect(a.sendConfig(B, CONFIG_SCHEMA_PREFS, '{"theme":"dark"}')).rejects.toThrow(/paired/);
    const box = new ConfigInbox(() => 0);
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B), onConfig: (s, body, from, secure) => box.receive(s, body, from, 'A', secure, true) } });
    await b.receive(encodeApp({ kind: AppKind.Config, secure: false, src: A, dst: B, chan: 0, id: 5, payload: encodeConfig({ schema: 1, body: '{"discoverable":false}' }) }));
    await m.clock.run(3000);
    // Dropped by the node's no-downgrade rule before it reaches the inbox, and not acknowledged.
    expect(box.pending).toHaveLength(0);
    expect(b.stats.authFailures).toBe(1);
    expect(b.stats.framesOut).toBe(0);
  });

  it('a plain game invite claiming to come from a paired device is dropped (no downgrade)', async () => {
    const m = new AcousticMedium(63);
    const games: unknown[] = [];
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { keyFor: keysAB(B), onGame: (g) => games.push(g) } });
    await b.receive(encodeApp({ kind: AppKind.Game, secure: false, src: A, dst: B, chan: 0, id: 8, payload: encodeGame({ game: 1, op: GameOp.Invite, gameId: 7, turn: 0, hash: 0, data: new Uint8Array(0) }) }));
    await m.clock.run(3000);
    expect(games).toHaveLength(0);
    expect(b.stats.authFailures).toBe(1);
  });
});

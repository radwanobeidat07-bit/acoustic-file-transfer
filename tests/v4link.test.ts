/**
 * V4 unit tests: identity, link message codec, registry, channel scheduler, state table.
 * (Waveform integration tests are in v4mesh.test.ts.)
 */
import { describe, expect, it } from 'vitest';
import { decodeControl } from '../src/protocol/session/control';
import { localCapabilities } from '../src/protocol/session/links';
import { MAX_NAME_BYTES, nameFromBytes, randomDeviceId, sanitizeName } from '../src/protocol/link/identity';
import {
  addressee,
  Availability,
  decodeLink,
  encodeLink,
  isLinkPayload,
  LinkType,
  MAX_OFFER_FILES,
  type LinkEnvelope,
} from '../src/protocol/link/messages';
import { DeviceRegistry } from '../src/protocol/link/registry';
import { ChannelScheduler } from '../src/protocol/link/scheduler';
import { TRANSITIONS } from '../src/protocol/link/node';
import { mulberry32 } from '../src/utils/hash';
import { ReceiverEngine } from '../src/transfer/engine';
import { BALANCED_PROFILE_ID, PROFILES, getProfile } from '../src/modem/profiles';
import { makePlan, transmit } from './pipeline';
import { pushChunked } from './helpers';

const caps = localCapabilities(48000, 1 << 20, true);
const report = { loHz: 1500, hiHz: 6000, groupDb: new Array(16).fill(20), snrDb: 20, evmDb: -20, clockPpm: 3, sync: 0.9 };

describe('V4 identity', () => {
  it('sanitises and length-limits display names', () => {
    expect(sanitizeName('  John\'s   iPhone  ')).toBe("John's iPhone");
    expect(sanitizeName('a\u0000b‮c​d\n')).toBe('abcd');
    expect(sanitizeName('')).toBe('My device');
    expect(sanitizeName('\u0007\u0008')).toBe('My device');
    const long = sanitizeName('Ü'.repeat(40));
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(MAX_NAME_BYTES);
    expect(long).toBe('Ü'.repeat(12)); // cut on a code-point boundary
    // Emoji (4 bytes) are never split.
    expect(new TextEncoder().encode(sanitizeName('📱'.repeat(10))).length).toBe(24);
    // Untrusted bytes from the air are re-sanitised.
    expect(nameFromBytes(new Uint8Array([0x41, 0x00, 0x42, 0xff]))).toBe('AB�');
  });

  it('temporary ids are non-zero, random and collision-resistant', () => {
    const r = mulberry32(5);
    const ids = new Set(Array.from({ length: 5000 }, () => randomDeviceId(r)));
    expect(ids.has(0)).toBe(false);
    expect(ids.size).toBe(5000);
  });
});

describe('V4 link message codec', () => {
  const from = 0x12345678;
  const envs: LinkEnvelope[] = [
    { from, msg: { type: LinkType.Discover, reqId: 0xbeef, round: 2, slots: 8, slotMs: 810, suppress: [1, 2, 0xffffffff] } },
    { from, msg: { type: LinkType.DiscoverResponse, reqId: 0xbeef, round: 1, status: Availability.Available, protocol: 1, capFlags: caps.flags, name: 'Windows Laptop' } },
    { from, msg: { type: LinkType.DeviceAnnounce, status: Availability.Busy, protocol: 1, capFlags: 3, name: 'Tablet' } },
    { from, msg: { type: LinkType.DeviceUnavailable } },
    { from, msg: { type: LinkType.ConnectRequest, to: 7, nonce: 99, protocol: 1, caps, name: 'MacBook' } },
    { from, msg: { type: LinkType.ConnectAccept, to: 7, nonce: 99, sessionId: 0xabcdef01, caps, report } },
    { from, msg: { type: LinkType.ConnectAccept, to: 7, nonce: 99, sessionId: 5, caps, report: null } },
    { from, msg: { type: LinkType.ConnectDecline, to: 7, nonce: 99, reason: 0 } },
    { from, msg: { type: LinkType.ConnectBusy, to: 7, nonce: 99 } },
    { from, msg: { type: LinkType.ConnectConfirm, to: 7, sessionId: 5, report } },
    { from, msg: { type: LinkType.Disconnect, to: 7, sessionId: 5, nonce: 1 } },
    { from, msg: { type: LinkType.SessionCheck, to: 7, sessionId: 5, nonce: 1, replyRobust: true } },
    { from, msg: { type: LinkType.SessionStatus, to: 7, sessionId: 5, nonce: 1, state: 1, report } },
    { from, msg: { type: LinkType.Offer, to: 7, sessionId: 5, offerId: 3, files: [{ transferId: 11, size: 50, name: 'a.bin' }, { transferId: 12, size: 1 << 20, name: 'photo 2026.jpg' }] } },
    { from, msg: { type: LinkType.OfferReply, to: 7, sessionId: 5, offerId: 3, status: 0 } },
    { from, msg: { type: LinkType.BatchDone, to: 7, sessionId: 5, offerId: 3 } },
  ];
  for (const env of envs) {
    it(`round-trips ${env.msg.type}${'report' in env.msg && !env.msg.report ? ' (no report)' : ''}`, () => {
      const bytes = encodeLink(env);
      expect(isLinkPayload(bytes)).toBe(true);
      const r = decodeLink(bytes);
      expect(r.ok).toBe(true);
      if (r.ok) {
        // Reports are quantised (2 dB groups): compare after one quantising round trip.
        const again = decodeLink(encodeLink(r.env));
        expect(again.ok && again.env).toEqual(r.env);
        expect(r.env.from).toBe(from);
        expect(r.env.msg.type).toBe(env.msg.type);
        if (!('report' in env.msg)) expect(r.env).toEqual(env);
      }
    });
  }

  it('is compact (no verbose encodings)', () => {
    const size = (i: number) => encodeLink(envs[i]).length;
    expect(size(0)).toBeLessThanOrEqual(13 + 12); // DISCOVER with 3 suppressed ids
    expect(size(1)).toBeLessThanOrEqual(13 + 1 + 14); // DISCOVER_RESPONSE: 13 fixed + name
    expect(size(4)).toBeLessThanOrEqual(26 + 8); // CONNECT_REQUEST incl. capabilities and name
    expect(size(5)).toBe(42); // ACCEPT: 6 prefix + 10 ids + 8 capabilities + 1 + 17 channel report
    expect(size(8)).toBe(12); // BUSY
  });

  it('rejects corrupted, truncated, padded and foreign payloads without throwing', () => {
    const good = encodeLink(envs[4]);
    for (let n = 0; n < good.length; n++) expect(decodeLink(good.subarray(0, n)).ok).toBe(false);
    expect(decodeLink(new Uint8Array([...good, 0])).ok).toBe(false);
    expect(decodeLink(new Uint8Array([3, ...good.subarray(1)])).ok).toBe(false); // V3 version byte
    expect(decodeLink(new Uint8Array([4, 99, 0, 0, 0, 1])).ok).toBe(false); // unknown type
    expect(decodeLink(new Uint8Array([4, 5, 0, 0, 0, 0])).ok).toBe(false); // zero device id
    // Oversized name length field.
    const bad = encodeLink(envs[1]);
    bad[13] = 200;
    expect(decodeLink(bad).ok).toBe(false);
    // Random garbage never throws.
    const r = mulberry32(9);
    for (let i = 0; i < 2000; i++) {
      const b = new Uint8Array(1 + Math.floor(r() * 60)).map(() => Math.floor(r() * 256));
      if (r() < 0.5) b[0] = 4;
      expect(() => decodeLink(b)).not.toThrow();
    }
    // A V3 receiver rejects V4 link messages (no confusion between the layers).
    expect(decodeControl(good).ok).toBe(false);
  });

  it('bounds lists and sanitises file names', () => {
    const files = Array.from({ length: MAX_OFFER_FILES + 1 }, (_, i) => ({ transferId: i + 1, size: 1, name: 'x' }));
    expect(() => encodeLink({ from, msg: { type: LinkType.Offer, to: 1, sessionId: 1, offerId: 1, files } })).toThrow();
    const r = decodeLink(encodeLink({ from, msg: { type: LinkType.Offer, to: 1, sessionId: 1, offerId: 1, files: [{ transferId: 1, size: 1, name: '../../etc/passwd' }] } }));
    expect(r.ok && r.env.msg.type === LinkType.Offer && r.env.msg.files[0].name).toBe('.._.._etc_passwd');
    expect(addressee(envs[0].msg)).toBe(0);
    expect(addressee(envs[4].msg)).toBe(7);
  });
});

describe('V4 nearby-device registry', () => {
  const dev = (id: number, name: string) => ({ id, name, advertised: Availability.Available, protocol: 1, capFlags: 0, signal: null });

  it('expires stale devices and never shows them as available indefinitely', () => {
    const reg = new DeviceRegistry({ staleMs: 1000, expireMs: 5000 });
    reg.observe(0, dev(1, 'Phone'));
    expect(reg.list(500)[0].state).toBe('available');
    expect(reg.list(1500)[0].state).toBe('gone');
    expect(reg.list(6000)).toHaveLength(0);
  });

  it('keeps devices with identical names apart and flags the duplicate', () => {
    const reg = new DeviceRegistry();
    reg.observe(0, dev(1, 'Phone'));
    reg.observe(0, dev(2, 'Phone'));
    const l = reg.list(0);
    expect(l).toHaveLength(2);
    expect(l.every((d) => d.duplicateName)).toBe(true);
    reg.remove(2);
    expect(reg.list(0)[0].duplicateName).toBe(false);
  });

  it('detects two devices answering with one id in the same round', () => {
    const reg = new DeviceRegistry();
    reg.observe(0, dev(9, 'Phone'), 'r1');
    reg.observe(10, dev(9, 'Tablet'), 'r1');
    expect(reg.get(9)!.idConflict).toBe(true);
    reg.newScan();
    expect(reg.get(9)!.idConflict).toBe(false);
    // The same device heard again in a later round is not a conflict.
    reg.observe(20, dev(9, 'Tablet'), 'r2');
    expect(reg.get(9)!.idConflict).toBe(false);
  });

  it('is bounded and keeps the connected device', () => {
    const reg = new DeviceRegistry({ maxDevices: 3 });
    reg.observe(0, dev(1, 'a'));
    reg.setConnection(1, 'connected');
    for (let i = 2; i < 10; i++) reg.observe(i, dev(i, `d${i}`));
    const ids = reg.list(10).map((d) => d.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain(1);
    expect(reg.list(10 + 60 * 60 * 1000).map((d) => d.id)).toEqual([1]);
  });
});

describe('V4 channel scheduler', () => {
  const fakeIo = () => {
    const played: string[] = [];
    let release: Array<() => void> = [];
    return {
      played,
      flushPlayback: () => {
        const r = release;
        release = [];
        r.forEach((f) => f());
      },
      io: {
        now: () => 0,
        setTimer: () => 0,
        clearTimer: () => {},
        transmit: (s: Float32Array) => {
          played.push(String(s[0]));
          return new Promise<void>((res) => release.push(res));
        },
      },
    };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const sig = (v: number) => new Float32Array([v]);

  it('never overlaps playback and orders by priority', async () => {
    const f = fakeIo();
    const s = new ChannelScheduler(f.io, 8);
    void s.transmit(sig(1), 'discovery');
    void s.transmit(sig(2), 'discovery');
    void s.transmit(sig(3), 'control');
    void s.transmit(sig(4), 'transfer');
    expect(f.played).toEqual(['1']); // one at a time
    for (let i = 0; i < 4; i++) {
      f.flushPlayback();
      await tick();
    }
    expect(f.played).toEqual(['1', '4', '3', '2']);
  });

  it('is bounded: drops discovery first, never transfer traffic for discovery', async () => {
    const f = fakeIo();
    const s = new ChannelScheduler(f.io, 2);
    void s.transmit(sig(0), 'transfer'); // playing
    const d1 = s.transmit(sig(1), 'discovery');
    void s.transmit(sig(2), 'transfer');
    void s.transmit(sig(3), 'transfer'); // queue full → drops the discovery entry
    expect(await d1).toBe(false);
    const d2 = await s.transmit(sig(4), 'discovery'); // full of transfer entries → refused
    expect(d2).toBe(false);
    expect(s.stats.dropped).toBe(2);
  });

  it('flushes a class (discovery deferred during a transfer)', async () => {
    const f = fakeIo();
    const s = new ChannelScheduler(f.io, 8);
    void s.transmit(sig(0), 'transfer');
    const a = s.transmit(sig(1), 'discovery');
    const b = s.transmit(sig(2), 'discovery');
    expect(s.flush('discovery')).toBe(2);
    expect(await a).toBe(false);
    expect(await b).toBe(false);
  });
});

describe('V4 session state machine', () => {
  it('every state can reach disconnected and no state is a dead end', () => {
    for (const [from, to] of Object.entries(TRANSITIONS)) {
      expect(to.length).toBeGreaterThan(0);
      const seen = new Set([from]);
      const stack = [from];
      while (stack.length) for (const n of TRANSITIONS[stack.pop() as keyof typeof TRANSITIONS]) if (!seen.has(n)) seen.add(n), stack.push(n);
      expect(seen.has('disconnected')).toBe(true);
    }
  });
});

describe('V4 consent gate in the receive engine', () => {
  it('a filtered engine does not reassemble unsolicited transfers', async () => {
    const plan = await makePlan(new Uint8Array(300).fill(7), getProfile(BALANCED_PROFILE_ID)!);
    const files: number[] = [];
    const make = (allow: boolean) => {
      const e = new ReceiverEngine({ profiles: PROFILES, sampleRate: 48000, maxFileSize: 1 << 20 }, (ev) => {
        if (ev.kind === 'receiver' && ev.event.kind === 'verified') files.push(ev.event.transferId);
      });
      e.setTransferFilter((id) => allow && id === plan.transferId);
      return e;
    };
    const sig = transmit(plan);
    const denied = make(false);
    pushChunked((c) => denied.push(c), sig, 1);
    await denied.idle();
    expect(files).toEqual([]);
    const allowed = make(true);
    pushChunked((c) => allowed.push(c), sig, 1);
    await allowed.idle();
    expect(files).toEqual([plan.transferId]);
  });
});

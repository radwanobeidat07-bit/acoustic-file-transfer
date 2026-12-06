/**
 * V9 APP frames: codec, authenticated encryption, and rendered-waveform decoding through the
 * full ReceiverEngine (front end, V6 demodulator, frame CRC). Waveform tests use synthetic
 * audio, not physical playback.
 */
import { describe, expect, it } from 'vitest';
import { appAad, AppKind, decodeApp, encodeApp, openApp, sealApp, shortIdOf, type AppFrame } from '../src/platform/appFrame';
import { renderApp, appAirtimeMs } from '../src/platform/air';
import { channelsOverlap, PHYSICAL_CHANNELS } from '../src/platform/channels';
import { decodeHello, decodeText, encodeHello, encodeText, fragmentText, MAX_TEXT_BYTES, decodeGame, encodeGame, decodeRange, encodeRange, decodeReceipt, encodeReceipt, decodeAck, encodeAck } from '../src/platform/payloads';
import { decodeQ6Frame, encodeQ6Frame } from '../src/modem/quiet6/frames';
import { Q6_BANDS } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { addNoise, concatF32, silence } from './helpers';
import { babble, mix } from './envNoise';

const frame = (o: Partial<AppFrame> = {}): AppFrame => ({ kind: AppKind.Text, secure: false, src: 0x1234abcd, dst: 0, chan: 0, id: 42, payload: encodeText({ fi: 0, fc: 1, sentAt: 1700000000, chunk: new TextEncoder().encode('hello') }), ...o });

function decodeAppsFromAudio(sig: Float32Array, sr: number) {
  const got: Array<{ data: Uint8Array; band: string; t: number }> = [];
  const files: number[] = [];
  const e = new ReceiverEngine({ profiles: [], sampleRate: sr, maxFileSize: 1 << 20, quiet6: Q6_BANDS }, (ev) => {
    if (ev.kind === 'app') got.push({ data: ev.data, band: ev.band, t: ev.t });
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') files.push(ev.event.transferId);
  });
  for (let o = 0; o < sig.length; o += 2048) e.push(sig.subarray(o, o + 2048));
  return { got, files, idle: e.idle(), engine: e };
}

describe('V9 APP frame codec', () => {
  it('round-trips minimal and full headers', () => {
    for (const f of [frame(), frame({ dst: 0xdeadbeef, chan: 7, relay: { ttl: 3, via: 0x01020304 } })]) {
      const d = decodeApp(encodeApp(f));
      expect(d.ok).toBe(true);
      if (!d.ok) return;
      expect(d.frame).toEqual({ ...f, relay: f.relay });
    }
    expect(encodeApp(frame()).length).toBe(10 + frame().payload.length);
  });

  it('rejects malformed input without throwing', () => {
    for (const bad of [new Uint8Array(3), new Uint8Array([1, 0x80, 0, 0, 0, 1, 0, 0, 0, 1]), new Uint8Array([0, 0, 0, 0, 0, 1, 0, 0, 0, 1]), new Uint8Array([1, 2, 0, 0, 0, 1, 0, 0])]) {
      expect(decodeApp(bad).ok).toBe(false);
    }
    // Random bytes never throw.
    for (let i = 0; i < 500; i++) {
      const b = new Uint8Array(1 + (i % 40)).map(() => (Math.random() * 256) | 0);
      expect(() => decodeApp(b)).not.toThrow();
    }
  });

  it('V6 frame type 7 carries the APP body; CRC protects it', () => {
    const body = encodeQ6Frame({ type: 'app', data: encodeApp(frame()) });
    const r = decodeQ6Frame(body, 1 << 20);
    expect(r.ok && r.frame.type === 'app').toBe(true);
    body[5] ^= 1;
    expect(decodeQ6Frame(body, 1 << 20).ok).toBe(false);
  });

  it('payload codecs round-trip and reject garbage', () => {
    const h = { op: 1, caps: 5, name: 'Laptop ✓ لابتوب', deviceId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) };
    expect(decodeHello(encodeHello(h))).toEqual(h);
    const g = { game: 1, op: 4, gameId: 99, turn: 3, data: new Uint8Array([4]), hash: 0xabcdef01 };
    expect(decodeGame(encodeGame(g))).toEqual(g);
    const rg = { op: 2, session: 5, interval: 0.4721, quality: 120 };
    expect(decodeRange(encodeRange(rg))).toEqual(rg);
    const rc = { tid: 0x1234, status: 2, deficit: 3, tag: new Uint8Array(8).fill(9) };
    expect(decodeReceipt(encodeReceipt(rc))).toEqual(rc);
    expect(decodeAck(encodeAck({ acked: 7, bitmap: 3 }))).toEqual({ acked: 7, bitmap: 3 });
    expect(decodeText(new Uint8Array([3, 2]))).toBeNull();
    expect(decodeHello(new Uint8Array([9]))).toBeNull();
  });

  it('fragments UTF-8 text on code-point boundaries (Arabic, emoji)', () => {
    const text = 'مرحبا بالعالم 👋 '.repeat(14);
    const parts = fragmentText(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(() => new TextDecoder('utf-8', { fatal: true }).decode(p)).not.toThrow();
    const joined = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { joined.set(p, o); o += p.length; }
    expect(new TextDecoder().decode(joined)).toBe(text);
    expect(() => fragmentText('x'.repeat(MAX_TEXT_BYTES + 1))).toThrow();
  });
});

describe('V9 secure APP frames (AES-256-GCM, key from the pairing)', () => {
  const key = new Uint8Array(32).fill(7);
  it('seals and opens; any modification or wrong key fails', async () => {
    const pt = new TextEncoder().encode('secret message');
    const f = await sealApp({ kind: AppKind.Text, secure: true, src: 5, dst: 6, chan: 0, id: 77 }, pt, key);
    const enc = encodeApp(f);
    const d = decodeApp(enc);
    if (!d.ok) throw new Error(d.reason);
    expect(await openApp(d, key)).toEqual(pt);
    expect(await openApp(d, new Uint8Array(32).fill(8))).toBeNull();
    // Modified header (sender id) → authentication fails.
    const forged = enc.slice();
    forged[5] ^= 1;
    const df = decodeApp(forged);
    expect(df.ok && (await openApp(df, key))).toBeFalsy();
    // Modified ciphertext.
    const flipped = enc.slice();
    flipped[flipped.length - 20] ^= 0x40;
    const dc = decodeApp(flipped);
    expect(dc.ok && (await openApp(dc, key))).toBeFalsy();
  });
  it('relay fields are outside the authenticated data (relays may decrement the hop budget)', async () => {
    const f = await sealApp({ kind: AppKind.Text, secure: true, src: 5, dst: 6, chan: 0, id: 1 }, new Uint8Array([1, 2, 3]), key);
    const relayed = { ...f, relay: { ttl: 1, via: 99 } };
    const d = decodeApp(encodeApp(relayed));
    if (!d.ok) throw new Error(d.reason);
    expect(d.aad).toEqual(appAad(f));
    expect(await openApp(d, key)).toEqual(new Uint8Array([1, 2, 3]));
  });
  it('short id is derived from the device id', () => {
    expect(shortIdOf('0a1b2c3d4e5f6071')).toBe(0x0a1b2c3d);
  });
});

describe('V9 APP frames over rendered audio (simulation)', () => {
  it('decodes text, hello and game frames at 48 kHz and 44.1 kHz with noise', async () => {
    for (const sr of [48000, 44100]) {
      const frames = [frame(), frame({ kind: AppKind.Hello, id: 2, payload: encodeHello({ op: 0, caps: 3, name: 'Phone', deviceId: null }) }), frame({ kind: AppKind.Game, id: 3, dst: 9, payload: encodeGame({ game: 1, op: 4, gameId: 1, turn: 0, data: new Uint8Array([4]), hash: 1 }) })];
      const parts: Float32Array[] = [silence(0.3, sr)];
      for (const f of frames) parts.push(renderApp(f, { sampleRate: sr, amplitude: 0.35 }), silence(0.1, sr));
      parts.push(silence(0.4, sr));
      const sig = addNoise(concatF32(parts), 0.004, 5);
      const r = decodeAppsFromAudio(sig, sr);
      await r.idle;
      const decoded = r.got.map((g) => decodeApp(g.data)).filter((d) => d.ok).map((d) => (d as { frame: AppFrame }).frame);
      expect(decoded.map((f) => f.id)).toEqual([42, 2, 3]);
      expect(decoded[0].payload).toEqual(frames[0].payload);
    }
  });

  it('decodes a text frame under speech babble', async () => {
    const sr = 48000;
    const f = frame({ payload: encodeText({ fi: 0, fc: 1, sentAt: 1, chunk: new TextEncoder().encode('Meeting moved to 3 pm, room 204. — مرحبا') }) });
    const clean = concatF32([silence(0.3, sr), renderApp(f, { sampleRate: sr, amplitude: 0.35 }), silence(0.4, sr)]);
    const sig = mix(clean, babble(clean.length / sr, sr, 4), 10, 0.35 / Math.SQRT2, sr);
    const r = decodeAppsFromAudio(sig, sr);
    await r.idle;
    expect(r.got.length).toBe(1);
  });

  it('two frames sent AT THE SAME TIME on disjoint physical channels A and B are both decoded', async () => {
    expect(channelsOverlap(1, 2)).toBe(false);
    expect(channelsOverlap(0, 1)).toBe(true);
    const sr = 48000;
    const a = renderApp(frame({ id: 1001, chan: 11 }), { sampleRate: sr, amplitude: 0.25, channel: 1 });
    const b = renderApp(frame({ id: 2002, chan: 22 }), { sampleRate: sr, amplitude: 0.25, channel: 2 });
    const n = Math.max(a.length, b.length);
    const sum = new Float32Array(n);
    for (let i = 0; i < a.length; i++) sum[i] += a[i];
    for (let i = 0; i < b.length; i++) sum[i] += b[i];
    const sig = addNoise(concatF32([silence(0.3, sr), sum, silence(0.4, sr)]), 0.003, 9);
    const r = decodeAppsFromAudio(sig, sr);
    await r.idle;
    const ids = r.got.map((g) => decodeApp(g.data)).filter((d) => d.ok).map((d) => (d as { frame: AppFrame }).frame.id);
    expect(new Set(ids)).toEqual(new Set([1001, 2002]));
    const bands = new Map(r.got.map((g) => { const d = decodeApp(g.data); return [(d as { frame: AppFrame }).frame.id, g.band]; }));
    expect(bands.get(1001)).toBe(PHYSICAL_CHANNELS[1].band.key);
    expect(bands.get(2002)).toBe(PHYSICAL_CHANNELS[2].band.key);
  });

  it('an APP frame between file bursts leaves the file transfer intact', async () => {
    const { Q6Plan, renderQ6ToSamples } = await import('../src/modem/quiet6/plan');
    const { getQ6Profile } = await import('../src/modem/quiet6/params');
    const sr = 48000;
    const data = new Uint8Array(700).map((_, i) => (i * 37) & 255);
    const plan = await Q6Plan.create({ name: 'x.bin', mime: 'application/octet-stream', bytes: data }, { profile: getQ6Profile('q6-auto')!, maxFileSize: 1 << 20, tid: 0x2222 });
    const fileAudio = renderQ6ToSamples(plan, plan.bursts(), sr, 0.35);
    const sig = concatF32([silence(0.3, sr), renderApp(frame(), { sampleRate: sr, amplitude: 0.35 }), fileAudio, renderApp(frame({ id: 43 }), { sampleRate: sr, amplitude: 0.35 }), silence(0.5, sr)]);
    const r = decodeAppsFromAudio(addNoise(sig, 0.003, 1), sr);
    await r.idle;
    expect(r.got.length).toBe(2);
    expect(r.files).toEqual([0x51602222]);
  });

  it('air time of a short text frame (robust DBPSK) is under 0.8 s', () => {
    expect(appAirtimeMs(frame())).toBeLessThan(800);
  });
});

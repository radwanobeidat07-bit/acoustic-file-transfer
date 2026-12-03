import { describe, expect, it } from 'vitest';
import { decodeHeader, encodeHeader, FrameType, HEADER_SIZE, PROTOCOL_VERSION, type Frame } from '../src/protocol/frame';
import { FrameCodec } from '../src/protocol/frameCodec';
import { decodeEnd, decodeMeta, encodeEnd, encodeMeta, sanitizeFilename, sanitizeMime, type FileMeta } from '../src/protocol/metadata';
import { rsDecode, rsEncode } from '../src/protocol/reedSolomon';
import { fromHex, toHex, utf8Encode } from '../src/utils/bytes';
import { crc16ccitt, crc32 } from '../src/utils/crc';
import { mulberry32, sha256 } from '../src/utils/hash';
import { randomBytes } from './helpers';

const ascii = (s: string) => utf8Encode(s);

describe('CRC', () => {
  it('CRC-32 matches standard check values', () => {
    expect(crc32(ascii('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(ascii('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });
  it('CRC-16/CCITT-FALSE matches standard check value', () => {
    expect(crc16ccitt(ascii('123456789'))).toBe(0x29b1);
  });
});

describe('SHA-256', () => {
  it('matches the FIPS 180-2 "abc" vector', async () => {
    expect(toHex(await sha256(ascii('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('Reed–Solomon', () => {
  it('encodes systematically', () => {
    const msg = randomBytes(100, 1);
    const cw = rsEncode(msg, 16);
    expect(cw.length).toBe(116);
    expect(cw.subarray(0, 100)).toEqual(msg);
    expect(rsDecode(cw, 16)).toMatchObject({ ok: true, corrected: 0 });
  });

  it('corrects up to nsym/2 random byte errors at many lengths', () => {
    const r = mulberry32(42);
    for (const [len, nsym] of [
      [14, 8],
      [50, 16],
      [132, 16],
      [239, 16],
      [10, 4],
    ] as const) {
      for (let trial = 0; trial < 40; trial++) {
        const msg = randomBytes(len, trial * 31 + len);
        const cw = rsEncode(msg, nsym);
        const nErr = Math.floor(r() * (nsym / 2 + 1));
        const positions = new Set<number>();
        while (positions.size < nErr) positions.add(Math.floor(r() * cw.length));
        for (const p of positions) cw[p] ^= 1 + Math.floor(r() * 255);
        const d = rsDecode(cw, nsym);
        expect(d.ok).toBe(true);
        expect(d.corrected).toBe(nErr);
        expect(d.data).toEqual(msg);
      }
    }
  });

  it('reports failure (never silently returns wrong data) beyond capacity, in most cases', () => {
    const r = mulberry32(7);
    let wrongButOk = 0;
    for (let trial = 0; trial < 200; trial++) {
      const msg = randomBytes(60, trial);
      const cw = rsEncode(msg, 8);
      for (let i = 0; i < 9; i++) cw[Math.floor(r() * cw.length)] ^= 1 + Math.floor(r() * 255);
      const d = rsDecode(cw, 8);
      if (d.ok && toHex(d.data) !== toHex(msg)) wrongButOk++;
    }
    // Miscorrection is possible with RS beyond capacity; the frame CRC catches it. It must be rare.
    expect(wrongButOk).toBeLessThan(10);
  });
});

describe('frame header', () => {
  const h = { version: PROTOCOL_VERSION, type: FrameType.Data, transferId: 0xdeadbeef, seq: 0x01020304, payloadLength: 128 } as const;

  it('serialises to the documented test vector', () => {
    expect(toHex(encodeHeader(h))).toBe('0102deadbeef010203040080' + crc16ccitt(fromHex('0102deadbeef010203040080')).toString(16).padStart(4, '0'));
    expect(encodeHeader(h).length).toBe(HEADER_SIZE);
  });

  it('round-trips and rejects corruption, bad version, bad type and oversize length', () => {
    const b = encodeHeader(h);
    expect(decodeHeader(b)).toEqual({ ok: true, header: h });
    for (let i = 0; i < HEADER_SIZE; i++) {
      const c = b.slice();
      c[i] ^= 0x10;
      expect(decodeHeader(c).ok).toBe(false);
    }
    const reCrc = (bytes: Uint8Array) => {
      new DataView(bytes.buffer).setUint16(12, crc16ccitt(bytes, 0, 12));
      return bytes;
    };
    const v = b.slice();
    v[0] = 9;
    expect(decodeHeader(reCrc(v))).toMatchObject({ ok: false, reason: expect.stringContaining('version') });
    const t = b.slice();
    t[1] = 7;
    expect(decodeHeader(reCrc(t))).toMatchObject({ ok: false, reason: expect.stringContaining('type') });
    const l = b.slice();
    l[10] = 0xff;
    expect(decodeHeader(reCrc(l))).toMatchObject({ ok: false, reason: expect.stringContaining('length') });
  });
});

describe('frame codec', () => {
  const codec = new FrameCodec({ headerParity: 8, bodyParity: 16 });
  const frame = (payload: Uint8Array, seq = 5): Frame => ({
    version: PROTOCOL_VERSION,
    type: FrameType.Data,
    transferId: 0x12345678,
    seq,
    payloadLength: payload.length,
    payload,
  });

  it('computes sizes', () => {
    expect(codec.headerBlockSize).toBe(22);
    expect(codec.frameSize(128)).toBe(22 + 132 + 16);
    expect(codec.frameSize(300)).toBe(22 + 304 + 32); // two body blocks
    expect(new FrameCodec({ headerParity: 0, bodyParity: 0 }).frameSize(128)).toBe(14 + 132);
  });

  it('round-trips payloads of many sizes, with and without FEC', () => {
    for (const c of [codec, new FrameCodec({ headerParity: 0, bodyParity: 0 })]) {
      for (const n of [0, 1, 16, 128, 235, 236, 500, 1024]) {
        const f = frame(randomBytes(n, n));
        const enc = c.encode(f);
        expect(enc.length).toBe(c.frameSize(n));
        expect(c.expectedLength(enc, c.headerBlockSize - 1)).toBe(0);
        expect(c.expectedLength(enc, c.headerBlockSize)).toBe(enc.length);
        const d = c.decode(enc);
        expect(d.ok && d.frame).toEqual(f);
      }
    }
  });

  it('produces a stable wire test vector', () => {
    const enc = codec.encode(frame(ascii('hello'), 1));
    expect(toHex(enc)).toMatchInlineSnapshot(`"0102123456780000000100053e38e5efd746bff978ac68656c6c6fdc4ad0d77d434b752d0bd19e4db326dccf78e2cb"`);
  });

  it('corrects scattered byte errors and rejects heavy corruption', () => {
    const f = frame(randomBytes(128, 9));
    const enc = codec.encode(f);
    const r = mulberry32(3);
    const light = enc.slice();
    for (let i = 0; i < 4; i++) light[Math.floor(r() * 22)] ^= 0x5a; // header block (<= 4 errors)
    for (let i = 0; i < 6; i++) light[22 + Math.floor(r() * 148)] ^= 0xa5;
    const d = codec.decode(light);
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.frame).toEqual(f);

    const heavy = enc.slice();
    for (let i = 30; i < 60; i++) heavy[i] ^= 0xff;
    const h = codec.decode(heavy);
    expect(h.ok).toBe(false);
    if (!h.ok) expect(h.header?.seq).toBe(5); // header survived, body rejected
  });

  it('never accepts a frame whose payload differs from what was sent (no-FEC mode)', () => {
    const c = new FrameCodec({ headerParity: 0, bodyParity: 0 });
    const enc = c.encode(frame(randomBytes(64, 1)));
    for (let i = HEADER_SIZE; i < enc.length; i++) {
      const x = enc.slice();
      x[i] ^= 1;
      expect(c.decode(x).ok).toBe(false);
    }
  });

  it('aborts early on garbage headers', () => {
    const r = mulberry32(11);
    let accepted = 0;
    for (let i = 0; i < 2000; i++) {
      const g = randomBytes(22, Math.floor(r() * 1e9));
      if (codec.expectedLength(g, 22) > 0) accepted++;
    }
    expect(accepted).toBe(0);
  });
});

describe('metadata', () => {
  const base: FileMeta = {
    profileId: 2,
    fileSize: 1000,
    compression: 0,
    originalSize: 1000,
    packetCount: 8,
    packetSize: 128,
    sha256: new Uint8Array(32).fill(7),
    name: 'résumé (final).pdf',
    mime: 'application/pdf',
  };
  const limits = { maxFileSize: 1 << 20 };

  it('round-trips, including UTF-8 names', () => {
    const d = decodeMeta(encodeMeta(base), limits);
    expect(d).toEqual({ ok: true, meta: base });
  });

  it('END round-trips', () => {
    const e = { packetCount: 9, sha256: new Uint8Array(32).fill(1) };
    expect(decodeEnd(encodeEnd(e))).toEqual({ ok: true, info: e });
    expect(decodeEnd(new Uint8Array(10)).ok).toBe(false);
  });

  it('sanitises hostile filenames and MIME types', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Windows\\evil.exe')).toBe('evil.exe');
    expect(sanitizeFilename('a\u0000b\u001fc.txt')).toBe('abc.txt');
    expect(sanitizeFilename('...')).toBe('received.bin');
    expect(sanitizeFilename('')).toBe('received.bin');
    expect(sanitizeFilename('x'.repeat(500)).length).toBe(200);
    expect(sanitizeMime('text/html')).toBe('text/html');
    expect(sanitizeMime('text/html; charset=<script>')).toBe('application/octet-stream');
  });

  it('rejects malicious or inconsistent metadata before allocation', () => {
    const mk = (m: Partial<FileMeta>) => encodeMeta({ ...base, ...m });
    expect(decodeMeta(mk({ fileSize: 2 << 20, packetCount: Math.ceil((2 << 20) / 128) }), limits)).toMatchObject({ ok: false });
    expect(decodeMeta(mk({ packetCount: 9 }), limits)).toMatchObject({ ok: false, reason: expect.stringContaining('packet count') });
    expect(decodeMeta(mk({ packetSize: 4, packetCount: 250 }), limits)).toMatchObject({ ok: false });
    const good = encodeMeta(base);
    expect(decodeMeta(good.subarray(0, 20), limits).ok).toBe(false);
    const trailing = new Uint8Array(good.length + 1);
    trailing.set(good);
    expect(decodeMeta(trailing, limits).ok).toBe(false);
    // Name length claiming more bytes than present.
    const lying = good.slice();
    lying[1 + 4 + 4 + 2 + 32] = 250;
    expect(decodeMeta(lying, limits).ok).toBe(false);
    // Invalid UTF-8 in name.
    const badUtf = good.slice();
    badUtf[1 + 4 + 4 + 2 + 32 + 1] = 0xff;
    expect(decodeMeta(badUtf, limits).ok).toBe(false);
  });

  it('survives fuzzing without throwing', () => {
    const r = mulberry32(99);
    for (let i = 0; i < 3000; i++) {
      const n = Math.floor(r() * 120);
      const b = randomBytes(n, i);
      expect(() => decodeMeta(b, limits)).not.toThrow();
      expect(() => decodeEnd(b)).not.toThrow();
      expect(() => decodeHeader(b)).not.toThrow();
    }
  });
});

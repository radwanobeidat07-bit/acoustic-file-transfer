import { describe, expect, it } from 'vitest';
import { utf8Encode } from '../src/utils/bytes';
import { classify, hexDump } from '../src/utils/preview';
import { randomBytes } from './helpers';

const b = (...v: number[]) => new Uint8Array(v);
const withHead = (head: Uint8Array | string, size = 64) => {
  const h = typeof head === 'string' ? utf8Encode(head) : head;
  const out = new Uint8Array(Math.max(size, h.length));
  out.set(h);
  return out;
};

describe('content-based preview classification', () => {
  it('detects common formats from magic bytes', () => {
    expect(classify(withHead(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).mime).toBe('image/png');
    expect(classify(withHead(b(0xff, 0xd8, 0xff, 0xe0))).mime).toBe('image/jpeg');
    expect(classify(withHead('GIF89a')).mime).toBe('image/gif');
    expect(classify(withHead('%PDF-1.7\n')).kind).toBe('pdf');
    expect(classify(withHead('ID3\u0004')).mime).toBe('audio/mpeg');
    expect(classify(withHead('OggS')).kind).toBe('audio');
    const wav = withHead('RIFF\0\0\0\0WAVEfmt ');
    expect(classify(wav).mime).toBe('audio/wav');
    expect(classify(withHead('\0\0\0\u0018ftypisom')).mime).toBe('video/mp4');
    expect(classify(withHead('\0\0\0\u0018ftypM4A ')).mime).toBe('audio/mp4');
    expect(classify(withHead(b(0x1a, 0x45, 0xdf, 0xa3))).kind).toBe('video');
  });

  it('ignores the sender-claimed type: HTML and scripts are previewed only as plain text', () => {
    for (const src of ['<!doctype html><script>alert(1)</script>', '<html><body onload="x()">', 'alert(document.cookie)']) {
      expect(classify(utf8Encode(src))).toMatchObject({ kind: 'text', mime: 'text/plain' });
    }
  });

  it('shows SVG only as an inert image', () => {
    const svg = utf8Encode('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(classify(svg)).toMatchObject({ kind: 'image', mime: 'image/svg+xml' });
  });

  it('treats UTF-8 text as text and random/binary data as binary', () => {
    expect(classify(utf8Encode('Hello, wörld 🔊\nline 2\n')).kind).toBe('text');
    expect(classify(randomBytes(4096, 1)).kind).toBe('binary');
    expect(classify(b(0x4d, 0x5a, 0x90, 0x00, 0x03)).kind).toBe('binary'); // Windows executable: never run
    expect(classify(b(0xff, 0xfe, 0x48, 0x00, 0x69, 0x00)).kind).toBe('binary'); // UTF-16 BOM is not MP3
    expect(classify(new Uint8Array(0)).kind).toBe('empty');
  });

  it('produces a bounded hex dump', () => {
    const d = hexDump(new Uint8Array(600).map((_, i) => i & 0xff), 512);
    expect(d.split('\n')[0]).toBe('00000000  00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f  ................');
    expect(d).toContain('… 88 more bytes');
  });
});

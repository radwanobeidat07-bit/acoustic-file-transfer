/**
 * Minimal WAV (RIFF) support.
 *  - Writer: 16-bit PCM mono, streamed as header + chunks (bounded memory).
 *  - Reader: PCM 8/16/24/32-bit integer and 32/64-bit float, any channel count
 *    (mixed down to mono), including WAVE_FORMAT_EXTENSIBLE.
 */

export function wavHeader(sampleCount: number, sampleRate: number): Uint8Array {
  const dataBytes = sampleCount * 2;
  const b = new Uint8Array(44);
  const v = new DataView(b.buffer);
  const ascii = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, dataBytes, true);
  return b;
}

/** Convert float samples to little-endian 16-bit PCM bytes (with TPDF-free rounding and clipping). */
export function floatToPcm16(x: Float32Array): Uint8Array {
  const out = new Uint8Array(x.length * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < x.length; i++) {
    const s = Math.max(-1, Math.min(1, x[i]));
    v.setInt16(i * 2, Math.round(s < 0 ? s * 32768 : s * 32767), true);
  }
  return out;
}

export function encodeWav(x: Float32Array, sampleRate: number): Uint8Array {
  const h = wavHeader(x.length, sampleRate);
  const out = new Uint8Array(44 + x.length * 2);
  out.set(h);
  out.set(floatToPcm16(x), 44);
  return out;
}

export interface DecodedWav {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  samples: Float32Array;
}

export class WavError extends Error {}

/** Parse a WAV file. Throws WavError for unsupported or malformed input. */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new WavError('not a RIFF/WAVE file');
  let fmt: { format: number; channels: number; rate: number; bits: number; blockAlign: number } | null = null;
  let dataOff = -1;
  let dataLen = 0;
  let o = 12;
  while (o + 8 <= bytes.length) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw new WavError('bad fmt chunk');
      let format = v.getUint16(body, true);
      const channels = v.getUint16(body + 2, true);
      const rate = v.getUint32(body + 4, true);
      const blockAlign = v.getUint16(body + 12, true);
      const bits = v.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 40 && body + 26 <= bytes.length) format = v.getUint16(body + 24, true);
      fmt = { format, channels, rate, bits, blockAlign };
    } else if (id === 'data') {
      dataOff = body;
      dataLen = Math.min(size, bytes.length - body);
      break;
    }
    o = body + size + (size & 1);
  }
  if (!fmt) throw new WavError('missing fmt chunk');
  if (dataOff < 0) throw new WavError('missing data chunk');
  const { format, channels, rate, bits, blockAlign } = fmt;
  if (channels < 1 || channels > 32) throw new WavError(`unsupported channel count ${channels}`);
  if (rate < 3000 || rate > 768000) throw new WavError(`unsupported sample rate ${rate}`);
  const bytesPer = bits / 8;
  if (blockAlign !== bytesPer * channels) throw new WavError('inconsistent block alignment');
  const isFloat = format === 3;
  if (!(format === 1 || isFloat)) throw new WavError(`unsupported WAV format ${format}`);
  if (isFloat ? !(bits === 32 || bits === 64) : !(bits === 8 || bits === 16 || bits === 24 || bits === 32)) {
    throw new WavError(`unsupported bit depth ${bits}`);
  }
  const frames = Math.floor(dataLen / blockAlign);
  const out = new Float32Array(frames);
  const read = (p: number): number => {
    if (isFloat) return bits === 32 ? v.getFloat32(p, true) : v.getFloat64(p, true);
    switch (bits) {
      case 8:
        return (bytes[p] - 128) / 128;
      case 16:
        return v.getInt16(p, true) / 32768;
      case 24: {
        let s = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
        if (s & 0x800000) s -= 0x1000000;
        return s / 8388608;
      }
      default:
        return v.getInt32(p, true) / 2147483648;
    }
  };
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    const base = dataOff + i * blockAlign;
    for (let c = 0; c < channels; c++) acc += read(base + c * bytesPer);
    out[i] = acc / channels;
  }
  return { sampleRate: rate, channels, bitsPerSample: bits, samples: out };
}

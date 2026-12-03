import { mulberry32 } from '../utils/hash';

/**
 * Deterministic pseudo-random byte interleaver. The permutation depends only on the
 * length, so sender and receiver derive it independently. It spreads both time bursts
 * (lost OFDM symbols) and frequency-selective fades (a weak subcarrier hits the same
 * position in every symbol) across all Reed–Solomon blocks of a burst.
 */
const cache = new Map<number, Uint32Array>();

export function permutation(length: number): Uint32Array {
  let p = cache.get(length);
  if (!p) {
    p = new Uint32Array(length);
    for (let i = 0; i < length; i++) p[i] = i;
    const r = mulberry32(0x9e3779b9 ^ length);
    for (let i = length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = p[i];
      p[i] = p[j];
      p[j] = t;
    }
    if (cache.size > 64) cache.clear();
    cache.set(length, p);
  }
  return p;
}

/** out[i] = data[perm[i]] */
export function interleave(data: Uint8Array): Uint8Array {
  const p = permutation(data.length);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[p[i]];
  return out;
}

export function deinterleave(data: Uint8Array): Uint8Array {
  const p = permutation(data.length);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[p[i]] = data[i];
  return out;
}

const scramblerCache = new Map<string, Uint8Array>();

/**
 * Additive scrambler (whitening): XOR with a fixed pseudo-random byte stream.
 * Without it, runs of identical bytes (zero padding, sparse files) put every
 * subcarrier on the same constellation point, which adds up coherently into a huge
 * time-domain peak (measured: 23 dB PAPR vs ~10 dB scrambled). Self-inverse.
 */
export function scramble(data: Uint8Array, seed: number): Uint8Array {
  const key = `${seed}:${data.length}`;
  let stream = scramblerCache.get(key);
  if (!stream) {
    const r = mulberry32(seed);
    stream = new Uint8Array(data.length);
    for (let i = 0; i < stream.length; i++) stream[i] = Math.floor(r() * 256);
    if (scramblerCache.size > 64) scramblerCache.clear();
    scramblerCache.set(key, stream);
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ stream[i];
  return out;
}

export const SCRAMBLE_PAYLOAD = 0x0fdb5eed;
export const SCRAMBLE_HEADER = 0x4ead5eed;

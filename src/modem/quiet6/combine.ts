/**
 * V8.1: soft combining of the two back-to-back copies of a quiet CONTROL reply (NEED/DONE).
 *
 * The receiver sends each reply twice (V7.2): copy 1 with an even CONTROL sequence number s,
 * copy 2 with s + 1 — the frames differ only in bit 0 of the sequence number and,
 * consequently, in the CRC-32. Until V8 the sender decoded each copy on its own ("either
 * copy" ≈ 1 dB better than one). When both fail their CRC, their soft bits are added before
 * decoding (maximal-ratio combining, up to ≈ 3 dB in white noise) at no extra air time.
 *
 * Exact, not approximate: scrambling (XOR with a length-dependent key), the punctured
 * convolutional code and CRC-32 are all linear over GF(2), so the difference Δ between the
 * two frames is known in advance and its encoded form tells which coded bits are inverted
 * in copy 2. Those soft bits are negated, the copies added, and the sum decoded as copy 1.
 * The result is accepted only if it passes the normal frame CRC and parser, like any burst.
 */
import { convEncode, viterbiDecode } from '../../dsp/convolutional';
import { scramble } from '../../dsp/interleaver';
import { crc32 } from '../../utils/crc';
import { SCRAMBLE_Q6, type Q6Mode } from './params';

/** Soft bits of a burst whose body failed (deinterleaved, before Viterbi; negative = 1). */
export interface SoftBurst {
  soft: Float32Array;
  bodyLen: number;
  mode: Q6Mode;
  startSample: number;
  endSample: number;
}

/** Bodies up to this size carry their soft bits (CONTROL replies are 13–60 bytes). */
export const SOFT_MAX_BODY = 64;
/** Largest gap between the end of copy 1 and the start of copy 2 (baseband samples at 3 kHz ≈ 300 ms; the copies are ≈ 110 ms apart: gap + lead-in). */
export const COPY_GAP_MAX = 900;
/** CONTROL body: type (1) · transferId (4) · seq (4, big-endian) · payload · CRC-32 (4). */
const SEQ_LAST_BYTE = 8;
const MIN_CONTROL_BODY = 1 + 4 + 4 + 2 + 4;

/** Body difference between copy 1 (seq even) and copy 2 (seq + 1) of a CONTROL frame of `len` bytes. */
export function controlCopyDelta(len: number): Uint8Array {
  const d = new Uint8Array(len);
  d[SEQ_LAST_BYTE] = 1;
  // CRC-32 is affine: crc(a ⊕ δ) = crc(a) ⊕ crc(δ) ⊕ crc(0) for equal lengths.
  const c = (crc32(d, 0, len - 4) ^ crc32(new Uint8Array(len), 0, len - 4)) >>> 0;
  d[len - 4] = c >>> 24;
  d[len - 3] = (c >>> 16) & 0xff;
  d[len - 2] = (c >>> 8) & 0xff;
  d[len - 1] = c & 0xff;
  return d;
}

const maskCache = new Map<string, Uint8Array>();

/** Decoded body of `first` (assumed copy 1) from both copies' soft bits, or null if they cannot be paired. */
export function combineControlCopies(first: SoftBurst, second: SoftBurst): Uint8Array | null {
  if (first.bodyLen !== second.bodyLen || first.mode.id !== second.mode.id || first.soft.length !== second.soft.length) return null;
  if (first.bodyLen < MIN_CONTROL_BODY || first.bodyLen > SOFT_MAX_BODY) return null;
  const gap = second.startSample - first.endSample;
  if (gap < -30 || gap > COPY_GAP_MAX) return null;
  const key = `${first.bodyLen}:${first.mode.rate}`;
  let mask = maskCache.get(key);
  if (!mask) {
    mask = convEncode(controlCopyDelta(first.bodyLen), first.mode.rate);
    if (maskCache.size > 64) maskCache.clear();
    maskCache.set(key, mask);
  }
  if (mask.length !== first.soft.length) return null;
  const comb = new Float32Array(first.soft.length);
  for (let i = 0; i < comb.length; i++) comb[i] = first.soft[i] + (mask[i] ? -second.soft[i] : second.soft[i]);
  return scramble(viterbiDecode(comb, first.bodyLen, first.mode.rate), SCRAMBLE_Q6);
}

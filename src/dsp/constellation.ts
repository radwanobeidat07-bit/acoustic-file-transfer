/**
 * Gray-coded constellations with unit average power.
 *
 *  BPSK  (1 bit):  0 -> +1, 1 -> -1
 *  QPSK  (2 bits): b0 selects the sign of I, b1 the sign of Q (0 -> +, 1 -> -), scaled 1/√2
 *  16QAM (4 bits): b0b1 -> I level, b2b3 -> Q level, Gray map 00->-3 01->-1 11->+1 10->+3,
 *                  scaled 1/√10
 *  64QAM (6 bits), 256QAM (8 bits) [V3, experimental]: square QAM, the first half of the
 *                  bits select the I level and the second half the Q level, each a
 *                  binary-reflected Gray code over PAM levels −(L−1)…+(L−1) (the same rule
 *                  16-QAM follows), scaled to unit average power by 1/√(2(M−1)/3).
 *
 * Bits are taken MSB-first from the symbol value (b0 is the most significant bit).
 */

export type BitsPerCarrier = 1 | 2 | 4 | 6 | 8;

/** Every supported bits-per-carrier value. */
export const ALL_BITS: BitsPerCarrier[] = [1, 2, 4, 6, 8];

const QPSK_SCALE = Math.SQRT1_2;
const QAM16_SCALE = 1 / Math.sqrt(10);
/** Gray map for a 2-bit PAM-4 axis: index = bits, value = level. */
const PAM4 = [-3, -1, 3, 1];

export function modulationName(bits: number): string {
  return bits === 1 ? 'BPSK' : bits === 2 ? 'QPSK' : bits === 4 ? '16-QAM' : bits === 6 ? '64-QAM' : bits === 8 ? '256-QAM' : bits === 0 ? 'off' : `${bits}-bit`;
}

/** Gray-coded square-QAM axis tables for 2, 3 and 4 bits per axis (16/64/256-QAM). */
interface Axis {
  /** level[bits] in unscaled units (odd integers). */
  level: Int8Array;
  scale: number;
  bits: number;
}
const AXES = new Map<number, Axis>();
function axis(bitsPerAxis: number): Axis {
  let a = AXES.get(bitsPerAxis);
  if (!a) {
    const L = 1 << bitsPerAxis;
    const level = new Int8Array(L);
    for (let i = 0; i < L; i++) level[i ^ (i >> 1)] = 2 * i - (L - 1); // gray(i) -> i-th level
    const m = L * L;
    a = { level, scale: 1 / Math.sqrt((2 * (m - 1)) / 3), bits: bitsPerAxis };
    AXES.set(bitsPerAxis, a);
  }
  return a;
}

function pamDecide(x: number, a: Axis): number {
  // Nearest odd level, clamped, then back to its Gray bits.
  const L = 1 << a.bits;
  let i = Math.round((x / a.scale + (L - 1)) / 2);
  if (i < 0) i = 0;
  else if (i > L - 1) i = L - 1;
  return i ^ (i >> 1);
}

export function mapSymbol(value: number, bits: BitsPerCarrier): [number, number] {
  switch (bits) {
    case 1:
      return [value & 1 ? -1 : 1, 0];
    case 2:
      return [(value & 2 ? -1 : 1) * QPSK_SCALE, (value & 1 ? -1 : 1) * QPSK_SCALE];
    case 4:
      return [PAM4[(value >> 2) & 3] * QAM16_SCALE, PAM4[value & 3] * QAM16_SCALE];
    default: {
      const h = bits >> 1;
      const a = axis(h);
      const mask = (1 << h) - 1;
      return [a.level[(value >> h) & mask] * a.scale, a.level[value & mask] * a.scale];
    }
  }
}

function pam4Decide(x: number): number {
  // Thresholds at -2, 0, +2 (in unscaled units).
  if (x < -2) return 0; // -3
  if (x < 0) return 1; // -1
  if (x < 2) return 3; // +1
  return 2; // +3
}

/** Hard-decision demapping (nearest constellation point). */
export function demapSymbol(re: number, im: number, bits: BitsPerCarrier): number {
  switch (bits) {
    case 1:
      return re < 0 ? 1 : 0;
    case 2:
      return (re < 0 ? 2 : 0) | (im < 0 ? 1 : 0);
    case 4:
      return (pam4Decide(re / QAM16_SCALE) << 2) | pam4Decide(im / QAM16_SCALE);
    default: {
      const h = bits >> 1;
      const a = axis(h);
      return (pamDecide(re, a) << h) | pamDecide(im, a);
    }
  }
}

/**
 * Max-log LLRs (positive = bit 0) for one point, written MSB-first into out[o…],
 * scaled by reliability w (1 / noise variance). Exact per-axis search for 16/64/256-QAM
 * (16-QAM's legacy Gray table equals the generic one); closed forms for BPSK/QPSK.
 * Returns the next write index.
 */
export function writeLlrsGeneric(out: Float32Array, o: number, re: number, im: number, bits: number, w: number): number {
  // Exact max-log values d(bit=1)² − d(bit=0)² so carriers with different
  // modulations share one consistent LLR scale inside a bit-loaded burst.
  if (bits === 1) {
    out[o] = w * 4 * re;
    return o + 1;
  }
  if (bits === 2) {
    out[o] = w * 4 * QPSK_SCALE * re;
    out[o + 1] = w * 4 * QPSK_SCALE * im;
    return o + 2;
  }
  const h = bits >> 1;
  const a = axis(h);
  const L = 1 << h;
  for (const [x, base] of [
    [re, o],
    [im, o + h],
  ] as const) {
    for (let b = 0; b < h; b++) {
      const bitMask = 1 << (h - 1 - b);
      let d0 = Infinity;
      let d1 = Infinity;
      for (let g = 0; g < L; g++) {
        const d = (x - a.level[g] * a.scale) ** 2;
        if (g & bitMask) {
          if (d < d1) d1 = d;
        } else if (d < d0) d0 = d;
      }
      out[base + b] = w * (d1 - d0);
    }
  }
  return o + bits;
}

/** All constellation points, indexed by symbol value. */
export function constellation(bits: BitsPerCarrier): Array<[number, number]> {
  return Array.from({ length: 1 << bits }, (_, v) => mapSymbol(v, bits));
}

/** Write `bits`-bit values from a byte stream (MSB first), zero-padded at the end. */
export function bytesToValues(bytes: Uint8Array, bits: number, count: number): Uint8Array {
  const out = new Uint8Array(count);
  const mask = (1 << bits) - 1;
  let acc = 0;
  let accBits = 0;
  let bi = 0;
  for (let i = 0; i < count; i++) {
    while (accBits < bits) {
      acc = (acc << 8) | (bi < bytes.length ? bytes[bi] : 0);
      bi++;
      accBits += 8;
    }
    accBits -= bits;
    out[i] = (acc >> accBits) & mask;
    acc &= (1 << accBits) - 1;
  }
  return out;
}

export function valuesToBytes(values: ArrayLike<number>, bits: number, byteCount: number): Uint8Array {
  const out = new Uint8Array(byteCount);
  let acc = 0;
  let accBits = 0;
  let o = 0;
  for (let i = 0; i < values.length && o < byteCount; i++) {
    acc = (acc << bits) | values[i];
    accBits += bits;
    while (accBits >= 8 && o < byteCount) {
      accBits -= 8;
      out[o++] = (acc >> accBits) & 0xff;
      acc &= (1 << accBits) - 1;
    }
  }
  return out;
}

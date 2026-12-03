/**
 * Gray-coded constellations with unit average power.
 *
 *  BPSK  (1 bit):  0 -> +1, 1 -> -1
 *  QPSK  (2 bits): b0 selects the sign of I, b1 the sign of Q (0 -> +, 1 -> -), scaled 1/√2
 *  16QAM (4 bits): b0b1 -> I level, b2b3 -> Q level, Gray map 00->-3 01->-1 11->+1 10->+3,
 *                  scaled 1/√10
 *
 * Bits are taken MSB-first from the symbol value (b0 is the most significant bit).
 */

export type BitsPerCarrier = 1 | 2 | 4;

const QPSK_SCALE = Math.SQRT1_2;
const QAM16_SCALE = 1 / Math.sqrt(10);
/** Gray map for a 2-bit PAM-4 axis: index = bits, value = level. */
const PAM4 = [-3, -1, 3, 1];

export function modulationName(bits: number): string {
  return bits === 1 ? 'BPSK' : bits === 2 ? 'QPSK' : bits === 4 ? '16-QAM' : `${bits}-bit`;
}

export function mapSymbol(value: number, bits: BitsPerCarrier): [number, number] {
  switch (bits) {
    case 1:
      return [value & 1 ? -1 : 1, 0];
    case 2:
      return [(value & 2 ? -1 : 1) * QPSK_SCALE, (value & 1 ? -1 : 1) * QPSK_SCALE];
    case 4:
      return [PAM4[(value >> 2) & 3] * QAM16_SCALE, PAM4[value & 3] * QAM16_SCALE];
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
  }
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

/**
 * OFDM burst header (carried in the bootstrap section, BPSK, RS-protected).
 *
 *   0  u8   magic/version  0xA2
 *   1  u8   bitsPerCarrier 1 | 2 | 4
 *   2  u8   log2(fftSize)  8..11
 *   3  u16  cpLength
 *   5  u16  loBin
 *   7  u16  hiBin
 *   9  u8   pilotSpacing
 *  10  u8   frame-codec header RS parity
 *  11  u8   frame-codec body RS parity
 *  12  u8   frameCount     1..64   (protocol frames aggregated in this burst)
 *  13  u16  slotSize       bytes per frame slot (frames are zero-padded to a slot)
 *  15  u8   flags          bit0 = payload byte-interleaved, bits1-2 = inner code rate
 *                          (0 uncoded, 1 = 1/2, 2 = 2/3, 3 = 3/4 convolutional K=7)
 *  16  u16  CRC-16/CCITT-FALSE over bytes 0..15
 *
 * V3 header (magic 0xA3, 26 bytes + 8 RS), used when a burst needs a bit-loading map,
 * code rate 5/6 or a configuration epoch:
 *   0 u8 0xA3 | 1 u8 flags (bits0-2 code rate 0…4, bit3 byte-interleaved)
 *   2 u8 log2 FFT | 3 u16 CP | 5 u16 loBin | 7 u16 hiBin | 9 u8 pilot spacing
 *   10 u8 header RS | 11 u8 body RS | 12 u8 frame count | 13 u16 slot size | 15 u8 epoch
 *   16…23 bit map: 16 groups × 4 bits (high nibble first), each 0,1,2,4,6,8
 *   24 u16 CRC-16 over bytes 0…23
 * The receiver tries the V2 length first (12 header symbols) and the V3 length
 * (16 symbols) if that fails, so V2 bursts stay decodable.
 */
import { rsDecode, rsEncode } from '../../protocol/reedSolomon';
import { crc16ccitt } from '../../utils/crc';
import type { BitsPerCarrier } from '../../dsp/constellation';
import type { CodeRate } from '../../dsp/convolutional';
import { BIT_MAP_GROUPS, BURST_HEADER_BYTES, BURST_HEADER_BYTES_V3, BURST_HEADER_PARITY, OFDM_RATE, VALID_CARRIER_BITS } from './params';

export const BURST_MAGIC = 0xa2;
export const BURST_MAGIC_V3 = 0xa3;
export const MAX_BURST_PAYLOAD = 64 * 1024;

export interface BurstHeader {
  /** Header format: 2 (V2, uniform modulation) or 3 (V3, bit map / 5/6 / epoch). */
  version?: 2 | 3;
  /** Uniform bits per carrier (V2), or the largest value in the bit map (V3). */
  bitsPerCarrier: BitsPerCarrier;
  fftSize: number;
  cpLength: number;
  loBin: number;
  hiBin: number;
  pilotSpacing: number;
  headerParity: number;
  bodyParity: number;
  frameCount: number;
  slotSize: number;
  interleaved: boolean;
  codeRate: CodeRate;
  /** V3: configuration epoch (0–255). */
  epoch?: number;
  /** V3: bits per data carrier for each of 16 frequency groups. */
  bitMap?: number[];
}

export function burstPayloadBytes(h: BurstHeader): number {
  return h.frameCount * h.slotSize;
}

/** True if the header can only be expressed in the V3 format. */
export function needsV3(h: BurstHeader): boolean {
  return h.version === 3 || !!h.bitMap || h.codeRate === 4 || h.epoch !== undefined || h.bitsPerCarrier > 4;
}

export function encodeBurstHeader(h: BurstHeader): Uint8Array {
  if (needsV3(h)) return encodeV3(h);
  const b = new Uint8Array(BURST_HEADER_BYTES);
  const v = new DataView(b.buffer);
  v.setUint8(0, BURST_MAGIC);
  v.setUint8(1, h.bitsPerCarrier);
  v.setUint8(2, Math.log2(h.fftSize));
  v.setUint16(3, h.cpLength);
  v.setUint16(5, h.loBin);
  v.setUint16(7, h.hiBin);
  v.setUint8(9, h.pilotSpacing);
  v.setUint8(10, h.headerParity);
  v.setUint8(11, h.bodyParity);
  v.setUint8(12, h.frameCount);
  v.setUint16(13, h.slotSize);
  v.setUint8(15, (h.interleaved ? 1 : 0) | (h.codeRate << 1));
  v.setUint16(16, crc16ccitt(b, 0, 16));
  return rsEncode(b, BURST_HEADER_PARITY);
}

function encodeV3(h: BurstHeader): Uint8Array {
  const b = new Uint8Array(BURST_HEADER_BYTES_V3);
  const v = new DataView(b.buffer);
  const map = h.bitMap ?? new Array<number>(BIT_MAP_GROUPS).fill(h.bitsPerCarrier);
  v.setUint8(0, BURST_MAGIC_V3);
  v.setUint8(1, (h.codeRate & 7) | (h.interleaved ? 8 : 0));
  v.setUint8(2, Math.log2(h.fftSize));
  v.setUint16(3, h.cpLength);
  v.setUint16(5, h.loBin);
  v.setUint16(7, h.hiBin);
  v.setUint8(9, h.pilotSpacing);
  v.setUint8(10, h.headerParity);
  v.setUint8(11, h.bodyParity);
  v.setUint8(12, h.frameCount);
  v.setUint16(13, h.slotSize);
  v.setUint8(15, (h.epoch ?? 0) & 0xff);
  for (let g = 0; g < BIT_MAP_GROUPS; g += 2) v.setUint8(16 + g / 2, ((map[g] & 15) << 4) | (map[g + 1] & 15));
  v.setUint16(24, crc16ccitt(b, 0, 24));
  return rsEncode(b, BURST_HEADER_PARITY);
}

export type BurstHeaderResult = { ok: true; header: BurstHeader; corrected: number } | { ok: false; reason: string };

function validateCommon(h: BurstHeader): string | null {
  const log2 = Math.log2(h.fftSize);
  if (!Number.isInteger(log2) || log2 < 8 || log2 > 11) return `invalid FFT size ${h.fftSize}`;
  if (h.cpLength < 16 || h.cpLength > h.fftSize / 2) return 'invalid cyclic prefix';
  if (h.loBin < 1 || h.hiBin >= h.fftSize / 2 || h.hiBin - h.loBin < 8) return 'invalid band';
  if ((h.hiBin * OFDM_RATE) / h.fftSize > 20000) return 'band above 20 kHz';
  if (h.pilotSpacing < 2 || h.pilotSpacing > 32) return 'invalid pilot spacing';
  if (h.headerParity % 2 || h.headerParity > 64 || h.bodyParity % 2 || h.bodyParity > 64) return 'invalid FEC';
  if (h.frameCount < 1 || h.frameCount > 64) return 'invalid frame count';
  if (h.slotSize < 16 || burstPayloadBytes(h) > MAX_BURST_PAYLOAD) return 'invalid slot size';
  return null;
}

/** Decode and validate a V2 header block (26 coded bytes). */
export function decodeBurstHeader(coded: Uint8Array): BurstHeaderResult {
  const rs = rsDecode(coded.subarray(0, BURST_HEADER_BYTES + BURST_HEADER_PARITY), BURST_HEADER_PARITY);
  if (!rs.ok) return { ok: false, reason: 'burst header uncorrectable' };
  const b = rs.data;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (v.getUint16(16) !== crc16ccitt(b, 0, 16)) return { ok: false, reason: 'burst header CRC mismatch' };
  if (v.getUint8(0) !== BURST_MAGIC) return { ok: false, reason: `unsupported burst version 0x${v.getUint8(0).toString(16)}` };
  const bits = v.getUint8(1);
  const h: BurstHeader = {
    version: 2,
    bitsPerCarrier: bits as BitsPerCarrier,
    fftSize: 1 << v.getUint8(2),
    cpLength: v.getUint16(3),
    loBin: v.getUint16(5),
    hiBin: v.getUint16(7),
    pilotSpacing: v.getUint8(9),
    headerParity: v.getUint8(10),
    bodyParity: v.getUint8(11),
    frameCount: v.getUint8(12),
    slotSize: v.getUint16(13),
    interleaved: (v.getUint8(15) & 1) === 1,
    codeRate: ((v.getUint8(15) >> 1) & 3) as CodeRate,
  };
  if (v.getUint8(15) & 0xf8) return { ok: false, reason: 'unknown burst flags' };
  if (![1, 2, 4].includes(bits)) return { ok: false, reason: `invalid modulation ${bits}` };
  if (v.getUint8(2) < 8 || v.getUint8(2) > 11) return { ok: false, reason: `invalid FFT size 2^${v.getUint8(2)}` };
  const err = validateCommon(h);
  return err ? { ok: false, reason: err } : { ok: true, header: h, corrected: rs.corrected };
}

/** Decode and validate a V3 header block (34 coded bytes). */
export function decodeBurstHeaderV3(coded: Uint8Array): BurstHeaderResult {
  const rs = rsDecode(coded.subarray(0, BURST_HEADER_BYTES_V3 + BURST_HEADER_PARITY), BURST_HEADER_PARITY);
  if (!rs.ok) return { ok: false, reason: 'V3 burst header uncorrectable' };
  const b = rs.data;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (v.getUint16(24) !== crc16ccitt(b, 0, 24)) return { ok: false, reason: 'V3 burst header CRC mismatch' };
  if (v.getUint8(0) !== BURST_MAGIC_V3) return { ok: false, reason: `unsupported burst version 0x${v.getUint8(0).toString(16)}` };
  const flags = v.getUint8(1);
  if (flags & 0xf0) return { ok: false, reason: 'unknown V3 burst flags' };
  const codeRate = flags & 7;
  if (codeRate > 4) return { ok: false, reason: `invalid code rate ${codeRate}` };
  const log2 = v.getUint8(2);
  if (log2 < 8 || log2 > 11) return { ok: false, reason: `invalid FFT size 2^${log2}` };
  const bitMap: number[] = [];
  for (let i = 0; i < BIT_MAP_GROUPS / 2; i++) {
    const x = v.getUint8(16 + i);
    bitMap.push(x >> 4, x & 15);
  }
  if (bitMap.some((x) => !VALID_CARRIER_BITS.includes(x))) return { ok: false, reason: 'invalid bit map' };
  if (bitMap.every((x) => x === 0)) return { ok: false, reason: 'bit map disables every carrier' };
  const h: BurstHeader = {
    version: 3,
    bitsPerCarrier: Math.max(...bitMap) as BitsPerCarrier,
    fftSize: 1 << log2,
    cpLength: v.getUint16(3),
    loBin: v.getUint16(5),
    hiBin: v.getUint16(7),
    pilotSpacing: v.getUint8(9),
    headerParity: v.getUint8(10),
    bodyParity: v.getUint8(11),
    frameCount: v.getUint8(12),
    slotSize: v.getUint16(13),
    interleaved: (flags & 8) !== 0,
    codeRate: codeRate as CodeRate,
    epoch: v.getUint8(15),
    bitMap,
  };
  const err = validateCommon(h);
  return err ? { ok: false, reason: err } : { ok: true, header: h, corrected: rs.corrected };
}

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
 */
import { rsDecode, rsEncode } from '../../protocol/reedSolomon';
import { crc16ccitt } from '../../utils/crc';
import type { BitsPerCarrier } from '../../dsp/constellation';
import type { CodeRate } from '../../dsp/convolutional';
import { BURST_HEADER_BYTES, BURST_HEADER_PARITY, OFDM_RATE } from './params';

export const BURST_MAGIC = 0xa2;
export const MAX_BURST_PAYLOAD = 64 * 1024;

export interface BurstHeader {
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
}

export function burstPayloadBytes(h: BurstHeader): number {
  return h.frameCount * h.slotSize;
}

export function encodeBurstHeader(h: BurstHeader): Uint8Array {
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

export type BurstHeaderResult = { ok: true; header: BurstHeader; corrected: number } | { ok: false; reason: string };

/** Decode and validate; every field is range-checked before any allocation depends on it. */
export function decodeBurstHeader(coded: Uint8Array): BurstHeaderResult {
  const rs = rsDecode(coded.subarray(0, BURST_HEADER_BYTES + BURST_HEADER_PARITY), BURST_HEADER_PARITY);
  if (!rs.ok) return { ok: false, reason: 'burst header uncorrectable' };
  const b = rs.data;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (v.getUint16(16) !== crc16ccitt(b, 0, 16)) return { ok: false, reason: 'burst header CRC mismatch' };
  if (v.getUint8(0) !== BURST_MAGIC) return { ok: false, reason: `unsupported burst version 0x${v.getUint8(0).toString(16)}` };
  const bits = v.getUint8(1);
  const log2 = v.getUint8(2);
  const h: BurstHeader = {
    bitsPerCarrier: bits as BitsPerCarrier,
    fftSize: 1 << log2,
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
  if (log2 < 8 || log2 > 11) return { ok: false, reason: `invalid FFT size 2^${log2}` };
  if (h.cpLength < 16 || h.cpLength > h.fftSize / 2) return { ok: false, reason: 'invalid cyclic prefix' };
  if (h.loBin < 1 || h.hiBin >= h.fftSize / 2 || h.hiBin - h.loBin < 8) return { ok: false, reason: 'invalid band' };
  if ((h.hiBin * OFDM_RATE) / h.fftSize > 20000) return { ok: false, reason: 'band above 20 kHz' };
  if (h.pilotSpacing < 2 || h.pilotSpacing > 32) return { ok: false, reason: 'invalid pilot spacing' };
  if (h.headerParity % 2 || h.headerParity > 64 || h.bodyParity % 2 || h.bodyParity > 64) return { ok: false, reason: 'invalid FEC' };
  if (h.frameCount < 1 || h.frameCount > 64) return { ok: false, reason: 'invalid frame count' };
  if (h.slotSize < 16 || burstPayloadBytes(h) > MAX_BURST_PAYLOAD) return { ok: false, reason: 'invalid slot size' };
  return { ok: true, header: h, corrected: rs.corrected };
}

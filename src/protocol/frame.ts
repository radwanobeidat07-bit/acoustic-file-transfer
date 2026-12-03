/**
 * Frame header and frame model. See docs/PROTOCOL.md for the exact wire format.
 *
 * Header (14 bytes, big-endian):
 *   0  u8   version        (PROTOCOL_VERSION)
 *   1  u8   frameType      (1 = META, 2 = DATA, 3 = END, 4 = META2 [v2: compression], 5 = CONTROL [v3 session])
 *   2  u32  transferId
 *   6  u32  seq            (DATA: packet index; META/END: repeat counter)
 *   10 u16  payloadLength  (0..MAX_PAYLOAD)
 *   12 u16  headerCrc      CRC-16/CCITT-FALSE over bytes 0..11
 */
import { crc16ccitt } from '../utils/crc';

export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 14;
/** Hard upper bound on any frame payload accepted from the air. */
export const MAX_PAYLOAD = 1024;

export const FrameType = {
  Meta: 1,
  Data: 2,
  End: 3,
  /** V2: metadata with compression method and original size (sent only when compressing). */
  Meta2: 4,
  /** V3: bidirectional session control message (protocol/session/control.ts). */
  Control: 5,
} as const;
export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export function frameTypeName(t: number): string {
  switch (t) {
    case FrameType.Meta:
      return 'META';
    case FrameType.Data:
      return 'DATA';
    case FrameType.End:
      return 'END';
    case FrameType.Meta2:
      return 'META2';
    case FrameType.Control:
      return 'CONTROL';
    default:
      return `UNKNOWN(${t})`;
  }
}

export interface FrameHeader {
  version: number;
  type: FrameTypeValue;
  transferId: number;
  seq: number;
  payloadLength: number;
}

export interface Frame extends FrameHeader {
  payload: Uint8Array;
}

export function encodeHeader(h: FrameHeader): Uint8Array {
  if (h.payloadLength < 0 || h.payloadLength > MAX_PAYLOAD) throw new Error(`payload length ${h.payloadLength} out of range`);
  const b = new Uint8Array(HEADER_SIZE);
  const v = new DataView(b.buffer);
  v.setUint8(0, h.version);
  v.setUint8(1, h.type);
  v.setUint32(2, h.transferId >>> 0, false);
  v.setUint32(6, h.seq >>> 0, false);
  v.setUint16(10, h.payloadLength, false);
  v.setUint16(12, crc16ccitt(b, 0, 12), false);
  return b;
}

export type HeaderResult = { ok: true; header: FrameHeader } | { ok: false; reason: string };

export function decodeHeader(b: Uint8Array): HeaderResult {
  if (b.length < HEADER_SIZE) return { ok: false, reason: 'short header' };
  const v = new DataView(b.buffer, b.byteOffset, HEADER_SIZE);
  const crc = v.getUint16(12, false);
  if (crc !== crc16ccitt(b, 0, 12)) return { ok: false, reason: 'header CRC mismatch' };
  const version = v.getUint8(0);
  if (version !== PROTOCOL_VERSION) return { ok: false, reason: `unsupported protocol version ${version}` };
  const type = v.getUint8(1);
  if (type !== FrameType.Meta && type !== FrameType.Data && type !== FrameType.End && type !== FrameType.Meta2 && type !== FrameType.Control) {
    return { ok: false, reason: `unknown frame type ${type}` };
  }
  const payloadLength = v.getUint16(10, false);
  if (payloadLength > MAX_PAYLOAD) return { ok: false, reason: `payload length ${payloadLength} exceeds limit` };
  return {
    ok: true,
    header: {
      version,
      type: type as FrameTypeValue,
      transferId: v.getUint32(2, false),
      seq: v.getUint32(6, false),
      payloadLength,
    },
  };
}

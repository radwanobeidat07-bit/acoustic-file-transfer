/**
 * Frame codec: turns a Frame into the byte sequence handed to the modem, and back.
 *
 * On-air byte layout (after the modem's acquisition preamble):
 *
 *   [header block]  RS(HEADER_SIZE + headerParity) over the 14-byte header
 *   [body blocks]   (payload || CRC-32) split into chunks of <= (255 - bodyParity)
 *                   bytes, each followed by bodyParity RS parity bytes
 *
 * The CRC-32 covers header (14 bytes) || payload, so a body cannot be spliced
 * onto a different header. With parity = 0 the RS layer is bypassed entirely.
 */
import { crc32 } from '../utils/crc';
import { decodeHeader, encodeHeader, Frame, FrameHeader, HEADER_SIZE, MAX_PAYLOAD } from './frame';
import { rsDecode, rsEncode } from './reedSolomon';

export interface FecConfig {
  /** RS parity bytes protecting the header block (0 disables). */
  headerParity: number;
  /** RS parity bytes per body block (0 disables). */
  bodyParity: number;
}

export const CRC_SIZE = 4;

export type FrameDecodeResult =
  | { ok: true; frame: Frame; correctedBytes: number }
  | { ok: false; reason: string; header?: FrameHeader; correctedBytes: number };

export class FrameCodec {
  readonly headerBlockSize: number;
  private readonly bodyChunk: number;

  constructor(readonly fec: FecConfig) {
    if (fec.headerParity < 0 || fec.headerParity > 64 || fec.headerParity % 2) throw new Error('invalid header parity');
    if (fec.bodyParity < 0 || fec.bodyParity > 64 || fec.bodyParity % 2) throw new Error('invalid body parity');
    this.headerBlockSize = HEADER_SIZE + fec.headerParity;
    this.bodyChunk = fec.bodyParity ? 255 - fec.bodyParity : Number.MAX_SAFE_INTEGER;
  }

  /** Number of on-air bytes for the body of a frame with this payload length. */
  bodyBlockSize(payloadLength: number): number {
    const raw = payloadLength + CRC_SIZE;
    if (!this.fec.bodyParity) return raw;
    const chunks = Math.ceil(raw / this.bodyChunk);
    return raw + chunks * this.fec.bodyParity;
  }

  frameSize(payloadLength: number): number {
    return this.headerBlockSize + this.bodyBlockSize(payloadLength);
  }

  encode(frame: Frame): Uint8Array {
    if (frame.payload.length !== frame.payloadLength) throw new Error('payloadLength mismatch');
    if (frame.payloadLength > MAX_PAYLOAD) throw new Error('payload too large');
    const header = encodeHeader(frame);
    const body = new Uint8Array(frame.payloadLength + CRC_SIZE);
    body.set(frame.payload);
    const crcInput = new Uint8Array(HEADER_SIZE + frame.payloadLength);
    crcInput.set(header);
    crcInput.set(frame.payload, HEADER_SIZE);
    new DataView(body.buffer).setUint32(frame.payloadLength, crc32(crcInput), false);

    const out = new Uint8Array(this.frameSize(frame.payloadLength));
    out.set(rsEncode(header, this.fec.headerParity), 0);
    let o = this.headerBlockSize;
    if (!this.fec.bodyParity) {
      out.set(body, o);
    } else {
      for (let i = 0; i < body.length; i += this.bodyChunk) {
        const block = rsEncode(body.subarray(i, Math.min(body.length, i + this.bodyChunk)), this.fec.bodyParity);
        out.set(block, o);
        o += block.length;
      }
    }
    return out;
  }

  /** Decode just the header block (first headerBlockSize bytes). */
  decodeHeaderBlock(bytes: Uint8Array): { ok: true; header: FrameHeader; corrected: number } | { ok: false; reason: string } {
    if (bytes.length < this.headerBlockSize) return { ok: false, reason: 'short header block' };
    const rs = rsDecode(bytes.subarray(0, this.headerBlockSize), this.fec.headerParity);
    if (!rs.ok) return { ok: false, reason: 'header uncorrectable' };
    const h = decodeHeader(rs.data);
    if (!h.ok) return h;
    return { ok: true, header: h.header, corrected: rs.corrected };
  }

  /**
   * Streaming length resolver for the demodulator: given the first `count` bytes of a
   * frame, return the total frame length, 0 if more bytes are needed, or -1 to abort.
   */
  expectedLength(bytes: Uint8Array, count: number): number {
    if (count < this.headerBlockSize) return 0;
    const h = this.decodeHeaderBlock(bytes.subarray(0, this.headerBlockSize));
    if (!h.ok) return -1;
    return this.frameSize(h.header.payloadLength);
  }

  decode(bytes: Uint8Array): FrameDecodeResult {
    const h = this.decodeHeaderBlock(bytes);
    if (!h.ok) return { ok: false, reason: h.reason, correctedBytes: 0 };
    const header = h.header;
    let corrected = h.corrected;
    const expected = this.frameSize(header.payloadLength);
    if (bytes.length < expected) return { ok: false, reason: 'truncated frame', header, correctedBytes: corrected };

    const bodyLen = header.payloadLength + CRC_SIZE;
    const body = new Uint8Array(bodyLen);
    let o = this.headerBlockSize;
    if (!this.fec.bodyParity) {
      body.set(bytes.subarray(o, o + bodyLen));
    } else {
      for (let i = 0; i < bodyLen; i += this.bodyChunk) {
        const dataLen = Math.min(this.bodyChunk, bodyLen - i);
        const blockLen = dataLen + this.fec.bodyParity;
        const rs = rsDecode(bytes.subarray(o, o + blockLen), this.fec.bodyParity);
        if (!rs.ok) return { ok: false, reason: 'body uncorrectable', header, correctedBytes: corrected };
        corrected += rs.corrected;
        body.set(rs.data, i);
        o += blockLen;
      }
    }

    const payload = body.slice(0, header.payloadLength);
    const crcInput = new Uint8Array(HEADER_SIZE + header.payloadLength);
    crcInput.set(encodeHeader(header));
    crcInput.set(payload, HEADER_SIZE);
    const crc = new DataView(body.buffer).getUint32(header.payloadLength, false);
    if (crc !== crc32(crcInput)) return { ok: false, reason: 'payload CRC-32 mismatch', header, correctedBytes: corrected };
    return { ok: true, frame: { ...header, payload }, correctedBytes: corrected };
  }
}

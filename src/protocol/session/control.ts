/**
 * V3 session control messages (carried in CONTROL frames, frame type 5).
 *
 * Every control message starts with a 4-byte prefix:
 *   u8 version (3) | u8 type | u8 flags (bit0 direction: 0 = sender→receiver, 1 = receiver→sender) | u8 epoch
 * The frame header's transferId binds the message to a session, and its seq field is
 * the per-direction message counter (duplicates are recognised by it).
 *
 * All fields are big-endian, fixed-size or length-prefixed, and validated on decode.
 */
import { ByteReader, ByteWriter } from '../../utils/bytes';

export const CONTROL_VERSION = 3;

export const ControlType = {
  Hello: 1,
  HelloAck: 2,
  Poll: 4,
  Ack: 5,
  Cancel: 6,
  Probe: 7,
  /** V3.1 compact completion confirmation (sent instead of a full ACK when the POLL allows it). */
  Done: 8,
} as const;
export type ControlTypeValue = (typeof ControlType)[keyof typeof ControlType];

export type Direction = 'toReceiver' | 'toSender';

// ------------------------------------------------------------------ capabilities
export const Cap = {
  MfskV1: 1 << 0,
  OfdmV2: 1 << 1,
  OfdmV3Header: 1 << 2,
  Qam64: 1 << 3,
  Qam256: 1 << 4,
  Rate56: 1 << 5,
  BitLoading: 1 << 6,
  Deflate: 1 << 7,
  Fft2048: 1 << 8,
} as const;

export interface Capabilities {
  /** Bitmask of Cap flags. */
  flags: number;
  /** Highest frequency the device can reproduce/capture, in Hz (from its sample rate). */
  maxHz: number;
  /** Largest file this device accepts (bytes). */
  maxFileSize: number;
}

export function hasCap(c: Capabilities, cap: number): boolean {
  return (c.flags & cap) === cap;
}

/** Capabilities both sides support. */
export function intersectCaps(a: Capabilities, b: Capabilities): Capabilities {
  return { flags: a.flags & b.flags, maxHz: Math.min(a.maxHz, b.maxHz), maxFileSize: Math.min(a.maxFileSize, b.maxFileSize) };
}

export function writeCaps(w: ByteWriter, c: Capabilities): void {
  w.u16(c.flags & 0xffff).u16(Math.min(0xffff, Math.round(c.maxHz / 10))).u32(c.maxFileSize);
}

export function readCaps(r: ByteReader): Capabilities {
  return { flags: r.u16(), maxHz: r.u16() * 10, maxFileSize: r.u32() };
}

// ------------------------------------------------------------------ channel report
/** Number of frequency groups in a channel report (matches the bit-map grouping). */
export const REPORT_GROUPS = 16;

export interface ChannelReport {
  /** Measured band (Hz) the groups span. */
  loHz: number;
  hiHz: number;
  /** Per-group quality in dB (quantised to 2 dB steps, 0–30 dB; 0 means ≤ 0 dB / unusable). */
  groupDb: number[];
  /** Mean decision-directed SNR (dB) and EVM (dB) of the measured burst. */
  snrDb: number;
  evmDb: number;
  /** Estimated sample-clock offset between the devices (ppm, measured). */
  clockPpm: number;
  /** Synchronisation correlation (0–1). */
  sync: number;
}

export function writeReport(w: ByteWriter, rep: ChannelReport): void {
  w.u16(Math.round(rep.loHz / 10)).u16(Math.round(rep.hiHz / 10));
  for (let g = 0; g < REPORT_GROUPS; g += 2) {
    const q = (x: number) => Math.max(0, Math.min(15, Math.floor(x / 2)));
    w.u8((q(rep.groupDb[g]) << 4) | q(rep.groupDb[g + 1]));
  }
  const i8 = (x: number) => Math.max(-128, Math.min(127, Math.round(x))) & 0xff;
  w.u8(i8(rep.snrDb)).u8(i8(rep.evmDb)).u16(Math.max(-32768, Math.min(32767, Math.round(rep.clockPpm))) & 0xffff).u8(Math.round(Math.max(0, Math.min(1, rep.sync)) * 200));
}

export function readReport(r: ByteReader): ChannelReport {
  const loHz = r.u16() * 10;
  const hiHz = r.u16() * 10;
  const groupDb: number[] = [];
  for (let g = 0; g < REPORT_GROUPS / 2; g++) {
    const x = r.u8();
    groupDb.push((x >> 4) * 2, (x & 15) * 2);
  }
  const s8 = (x: number) => (x > 127 ? x - 256 : x);
  const snrDb = s8(r.u8());
  const evmDb = s8(r.u8());
  const ppmRaw = r.u16();
  const sync = r.u8() / 200;
  if (!(hiHz > loHz && hiHz <= 24000)) throw new Error('invalid report band');
  return { loHz, hiHz, groupDb, snrDb, evmDb, clockPpm: ppmRaw > 32767 ? ppmRaw - 65536 : ppmRaw, sync };
}

// ------------------------------------------------------------------ messages
export interface HelloBody {
  caps: Capabilities;
  /** Original file size and transmitted payload size (bytes), packet count. */
  fileSize: number;
  payloadSize: number;
  packetCount: number;
  /** A calibration probe burst follows this message; its duration in ms. */
  probeMs: number;
}

export interface HelloAckBody {
  caps: Capabilities;
  /** Packets of this transfer the receiver already holds (resume). */
  received: number;
  /** Measurement of the HELLO burst (always) … */
  helloReport: ChannelReport | null;
  /** … and of the probe burst (if one was sent and decoded). */
  probeReport: ChannelReport | null;
}

export interface PollBody {
  /** Packets sent so far at least once (receiver reports missing below this). */
  sentUpTo: number;
  packetCount: number;
  /** Data frames the sender transmitted since the previous poll (for loss accounting). */
  framesSent: number;
  /** Set when every packet has been sent at least once. */
  final: boolean;
  /**
   * V3.1: the sender understands the compact DONE reply. Carried in bit 1 of the flags
   * byte, which V3.0 receivers ignore (they read only bit 0).
   */
  compactDone?: boolean;
  /**
   * V3.2: the sender did not hear an earlier reply — answer on the robust V1 MFSK control
   * link instead of "in kind". Bit 2 of the flags byte (ignored by V3.0/V3.1 receivers).
   */
  replyRobust?: boolean;
}

export interface DoneBody {
  inReplyTo: number;
  /** First 8 bytes of the verified SHA-256. */
  shaPrefix: Uint8Array;
}

export const AckStatus = {
  Receiving: 0,
  Complete: 1,
  Failed: 2,
  NeedMeta: 3,
} as const;

export interface AckBody {
  /** Seq of the POLL being answered (stale ACKs are ignored by the sender). */
  inReplyTo: number;
  status: number;
  received: number;
  /** First missing packet; packets below it are all held. */
  base: number;
  /** Missing-packet bitmap over [base, base + bitmapBits): bit set = missing. */
  bitmapBits: number;
  bitmap: Uint8Array;
  /** Frames of this transfer decoded OK / rejected since the previous ACK. */
  framesOk: number;
  framesBad: number;
  /** OFDM bursts acquired (header decoded) since the previous ACK. */
  bursts: number;
  /** Link quality of the most recent data burst (null if none). */
  link: ChannelReport | null;
  /** First 8 bytes of the verified SHA-256 (status Complete only). */
  shaPrefix: Uint8Array | null;
}

export const MAX_BITMAP_BITS = 512;

export type ControlMessage =
  | { type: typeof ControlType.Hello; body: HelloBody }
  | { type: typeof ControlType.HelloAck; body: HelloAckBody }
  | { type: typeof ControlType.Poll; body: PollBody }
  | { type: typeof ControlType.Ack; body: AckBody }
  | { type: typeof ControlType.Cancel; body: { reason: number } }
  | { type: typeof ControlType.Probe; body: { filler: number } }
  | { type: typeof ControlType.Done; body: DoneBody };

export interface ControlEnvelope {
  direction: Direction;
  epoch: number;
  msg: ControlMessage;
}

export function controlTypeName(t: number): string {
  return ['?', 'HELLO', 'HELLO_ACK', '?', 'POLL', 'ACK', 'CANCEL', 'PROBE', 'DONE'][t] ?? `type ${t}`;
}

export function encodeControl(env: ControlEnvelope): Uint8Array {
  const w = new ByteWriter(64);
  w.u8(CONTROL_VERSION).u8(env.msg.type).u8(env.direction === 'toSender' ? 1 : 0).u8(env.epoch & 0xff);
  const m = env.msg;
  switch (m.type) {
    case ControlType.Hello:
      writeCaps(w, m.body.caps);
      w.u32(m.body.fileSize).u32(m.body.payloadSize).u32(m.body.packetCount).u16(Math.min(0xffff, m.body.probeMs));
      break;
    case ControlType.HelloAck:
      writeCaps(w, m.body.caps);
      w.u32(m.body.received).u8((m.body.helloReport ? 1 : 0) | (m.body.probeReport ? 2 : 0));
      if (m.body.helloReport) writeReport(w, m.body.helloReport);
      if (m.body.probeReport) writeReport(w, m.body.probeReport);
      break;
    case ControlType.Poll:
      w.u32(m.body.sentUpTo).u32(m.body.packetCount).u16(Math.min(0xffff, m.body.framesSent)).u8((m.body.final ? 1 : 0) | (m.body.compactDone ? 2 : 0) | (m.body.replyRobust ? 4 : 0));
      break;
    case ControlType.Done:
      w.u16(m.body.inReplyTo).bytes(m.body.shaPrefix.subarray(0, 8));
      break;
    case ControlType.Ack: {
      const b = m.body;
      if (b.bitmapBits > MAX_BITMAP_BITS || b.bitmap.length !== Math.ceil(b.bitmapBits / 8)) throw new Error('bad ACK bitmap');
      w.u16(b.inReplyTo).u8(b.status).u32(b.received).u32(b.base).u16(b.bitmapBits).bytes(b.bitmap);
      w.u16(Math.min(0xffff, b.framesOk)).u16(Math.min(0xffff, b.framesBad)).u8(Math.min(255, b.bursts));
      w.u8((b.link ? 1 : 0) | (b.shaPrefix ? 2 : 0));
      if (b.link) writeReport(w, b.link);
      if (b.shaPrefix) w.bytes(b.shaPrefix.subarray(0, 8));
      break;
    }
    case ControlType.Cancel:
      w.u8(m.body.reason);
      break;
    case ControlType.Probe:
      // Filler so the probe burst has enough symbols to measure every carrier.
      w.u16(m.body.filler);
      for (let i = 0; i < m.body.filler; i++) w.u8((i * 151 + 7) & 0xff);
      break;
  }
  return w.finish();
}

export type ControlResult = { ok: true; env: ControlEnvelope } | { ok: false; reason: string };

/** Decode untrusted control bytes; never throws. */
export function decodeControl(bytes: Uint8Array): ControlResult {
  try {
    const r = new ByteReader(bytes);
    const version = r.u8();
    if (version !== CONTROL_VERSION) return { ok: false, reason: `unsupported control version ${version}` };
    const type = r.u8();
    const flags = r.u8();
    if (flags & 0xfe) return { ok: false, reason: 'unknown control flags' };
    const direction: Direction = flags & 1 ? 'toSender' : 'toReceiver';
    const epoch = r.u8();
    let msg: ControlMessage;
    switch (type) {
      case ControlType.Hello: {
        const caps = readCaps(r);
        msg = { type, body: { caps, fileSize: r.u32(), payloadSize: r.u32(), packetCount: r.u32(), probeMs: r.u16() } };
        if (msg.body.probeMs > 10000) return { ok: false, reason: 'probe too long' };
        break;
      }
      case ControlType.HelloAck: {
        const caps = readCaps(r);
        const received = r.u32();
        const f = r.u8();
        if (f & 0xfc) return { ok: false, reason: 'unknown HELLO_ACK flags' };
        msg = { type, body: { caps, received, helloReport: f & 1 ? readReport(r) : null, probeReport: f & 2 ? readReport(r) : null } };
        break;
      }
      case ControlType.Poll: {
        const sentUpTo = r.u32();
        const packetCount = r.u32();
        const framesSent = r.u16();
        const pf = r.u8();
        msg = { type, body: { sentUpTo, packetCount, framesSent, final: (pf & 1) === 1, compactDone: (pf & 2) === 2, replyRobust: (pf & 4) === 4 } };
        if (msg.body.sentUpTo > msg.body.packetCount) return { ok: false, reason: 'POLL beyond packet count' };
        break;
      }
      case ControlType.Done:
        msg = { type, body: { inReplyTo: r.u16(), shaPrefix: r.bytes(8) } };
        break;
      case ControlType.Ack: {
        const inReplyTo = r.u16();
        const status = r.u8();
        if (status > 3) return { ok: false, reason: 'invalid ACK status' };
        const received = r.u32();
        const base = r.u32();
        const bitmapBits = r.u16();
        if (bitmapBits > MAX_BITMAP_BITS) return { ok: false, reason: 'ACK bitmap too long' };
        const bitmap = r.bytes(Math.ceil(bitmapBits / 8));
        const framesOk = r.u16();
        const framesBad = r.u16();
        const bursts = r.u8();
        const f = r.u8();
        if (f & 0xfc) return { ok: false, reason: 'unknown ACK flags' };
        const link = f & 1 ? readReport(r) : null;
        const shaPrefix = f & 2 ? r.bytes(8) : null;
        msg = { type, body: { inReplyTo, status, received, base, bitmapBits, bitmap, framesOk, framesBad, bursts, link, shaPrefix } };
        break;
      }
      case ControlType.Cancel:
        msg = { type, body: { reason: r.u8() } };
        break;
      case ControlType.Probe: {
        const filler = r.u16();
        if (filler > 2048) return { ok: false, reason: 'probe filler too long' };
        r.bytes(filler);
        msg = { type, body: { filler } };
        break;
      }
      default:
        return { ok: false, reason: `unknown control type ${type}` };
    }
    if (r.remaining !== 0) return { ok: false, reason: 'trailing bytes in control message' };
    return { ok: true, env: { direction, epoch, msg } };
  } catch (e) {
    return { ok: false, reason: `malformed control message: ${(e as Error).message}` };
  }
}

/** Missing-packet bitmap helpers. */
export function buildBitmap(missing: (seq: number) => boolean, base: number, upTo: number): { bits: number; bytes: Uint8Array } {
  const bits = Math.max(0, Math.min(MAX_BITMAP_BITS, upTo - base));
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (let i = 0; i < bits; i++) if (missing(base + i)) bytes[i >> 3] |= 1 << (7 - (i & 7));
  return { bits, bytes };
}

export function bitmapMissing(base: number, bits: number, bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < bits; i++) if ((bytes[i >> 3] >> (7 - (i & 7))) & 1) out.push(base + i);
  return out;
}

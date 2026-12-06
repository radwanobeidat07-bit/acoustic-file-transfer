/**
 * V6 quiet link layer: compact frames carried one per burst.
 *
 * Every frame body: [type<<4 | version] [fields…] [CRC-32 over everything before it].
 *
 *   FILE (1): tid u16 · flags u8 (bit0 = DEFLATE) · originalSize varint · [payloadSize
 *             varint if compressed] · SHA-256 (32) · nameLen u8 + UTF-8 · mime · payload
 *             — a whole small file (metadata and data) in one burst.
 *   META (2): tid u16 · flags · originalSize · [payloadSize] · packetSize u16 · SHA-256 ·
 *             name · mime
 *   DATA (3): tid u16 · seq varint · payload
 *   CONTROL (4, V7): transferId u32 · seq u32 · payload — a V3/V4 CONTROL payload (link
 *             messages: discovery, connection, offers, quiet POLL/ACK) carried in the
 *             quiet band. V6 builds reject type 4 as unknown; FILE/META/DATA are unchanged.
 *   REPAIR (5, V7.1): tid u16 · n varint (source packets) · G u8 (interleaved groups) ·
 *             g u8 (group) · r u8 (repair index) · payload (packetSize bytes) — a Cauchy
 *             Reed–Solomon combination of group g's source packets (src/v71/erasure.ts).
 *             Self-describing: the receiver needs META only for the file description.
 *   TRAILER (6, V7.1): tid u16 · flags u8 (bit0 = the sender now listens for a repair
 *             request) · pass u8 · listen window u8 (×100 ms) · G u8 (interleaved groups of
 *             the REPAIR layout, 0 = none) — last burst of a pass.
 *   V6 and V7 receivers reject types 5 and 6 as unknown, and still decode the unchanged
 *   META and DATA bursts of a V7.1 transmission.
 *   APP (7, V9): opaque application frame (messaging, presence, receipts, games, ranging,
 *             relay): the body after the type byte is parsed by src/platform/appFrame.ts.
 *             Never enters file reassembly. V6–V8 receivers reject type 7 as unknown.
 *
 * mime: one byte, an index into COMMON_MIME, or 0 followed by u8 length + ASCII.
 * The full 32-byte SHA-256 is always sent; the receiver accepts a file only after the
 * assembled bytes hash to it. Frames are converted to the V1 frame model so the
 * existing TransferReceiver (reassembly, missing-packet tracking, decompression,
 * SHA-256 verification) is reused unchanged.
 */
import { FrameType, PROTOCOL_VERSION, type Frame } from '../../protocol/frame';
import { encodeMeta, encodeMeta2, MAX_NAME_BYTES, MIN_PACKET_SIZE, packetCountFor, sanitizeFilename, sanitizeMime, SHA256_SIZE, type FileMeta } from '../../protocol/metadata';
import { truncateUtf8, utf8Decode, utf8Encode } from '../../utils/bytes';
import { crc32 } from '../../utils/crc';
import { Compression } from '../../utils/compression';
import { MAX_BODY } from './params';
import { MAX_REPAIR, validLayout } from '../../v71/erasure';

export const Q6_FRAME_VERSION = 1;
export const Q6FrameType = { File: 1, Meta: 2, Data: 3, Control: 4, Repair: 5, Trailer: 6, App: 7 } as const;
/** Smallest APP body (platform header without payload is larger; this bounds obviously bogus frames). */
export const MIN_APP_BODY = 4;
/** V1 transfer ids used for V6 transfers: 0x5160xxxx (xxxx = the 16-bit V6 id). */
export const Q6_TRANSFER_PREFIX = 0x51600000;

/** Largest CONTROL payload accepted (link messages are far smaller; bounds untrusted input). */
export const MAX_CONTROL_PAYLOAD = 512;

export const COMMON_MIME = [
  '', 'application/octet-stream', 'text/plain', 'image/png', 'image/jpeg', 'application/pdf', 'application/json', 'application/zip', 'audio/wav',
  'text/html', 'text/csv', 'image/gif', 'image/webp', 'video/mp4', 'audio/mpeg', 'text/markdown', 'image/svg+xml', 'application/xml',
];

export interface Q6FileInfo {
  tid: number;
  compressed: boolean;
  originalSize: number;
  payloadSize: number;
  packetSize: number;
  sha256: Uint8Array;
  name: string;
  mime: string;
}

export type Q6Frame =
  | { type: 'file'; info: Q6FileInfo; data: Uint8Array }
  | { type: 'meta'; info: Q6FileInfo }
  | { type: 'data'; tid: number; seq: number; data: Uint8Array }
  | { type: 'control'; transferId: number; seq: number; payload: Uint8Array }
  | { type: 'repair'; tid: number; n: number; G: number; g: number; r: number; data: Uint8Array }
  | { type: 'trailer'; tid: number; listening: boolean; pass: number; listenMs: number; G: number; scope?: Q6FeedbackScope }
  | { type: 'app'; data: Uint8Array };

/** TRAILER flag: the sender listens for a repair request after this pass. */
export const TRAILER_LISTENING = 1;
const TRAILER_SCOPED = 2;
export const TRAILER_HASH_BYTES = 8;
export interface Q6FeedbackScope {
  nonce: number;
  fileTag: Uint8Array;
}

class W {
  private b: number[] = [];
  u8(v: number) { this.b.push(v & 0xff); }
  u16(v: number) { this.b.push((v >> 8) & 0xff, v & 0xff); }
  u32(v: number) { this.u16((v >>> 16) & 0xffff); this.u16(v & 0xffff); }
  varint(v: number) {
    if (!(v >= 0 && v <= 0xffffffff && Number.isInteger(v))) throw new Error('varint out of range');
    do { let x = v % 128; v = Math.floor(v / 128); if (v) x |= 0x80; this.b.push(x); } while (v);
  }
  bytes(a: Uint8Array) { for (const x of a) this.b.push(x); }
  done(): Uint8Array {
    const out = new Uint8Array(this.b.length + 4);
    out.set(this.b);
    new DataView(out.buffer).setUint32(this.b.length, crc32(out, 0, this.b.length), false);
    return out;
  }
}

class R {
  o = 0;
  constructor(private readonly b: Uint8Array, private readonly end: number) {}
  need(n: number) { if (this.o + n > this.end) throw new Error('truncated frame'); }
  u8() { this.need(1); return this.b[this.o++]; }
  u16() { this.need(2); const v = (this.b[this.o] << 8) | this.b[this.o + 1]; this.o += 2; return v; }
  u32() { return ((this.u16() << 16) | this.u16()) >>> 0; }
  varint() {
    let v = 0, mul = 1;
    for (let i = 0; i < 5; i++) {
      const x = this.u8();
      v += (x & 0x7f) * mul;
      if (!(x & 0x80)) return v;
      mul *= 128;
    }
    throw new Error('varint too long');
  }
  bytes(n: number) { this.need(n); const v = this.b.slice(this.o, this.o + n); this.o += n; return v; }
  get remaining() { return this.end - this.o; }
}

function writeMeta(w: W, i: Q6FileInfo, withPacket: boolean): void {
  w.u16(i.tid);
  w.u8(i.compressed ? 1 : 0);
  w.varint(i.originalSize);
  if (i.compressed) w.varint(i.payloadSize);
  if (withPacket) w.u16(i.packetSize);
  if (i.sha256.length !== SHA256_SIZE) throw new Error('sha256 must be 32 bytes');
  w.bytes(i.sha256);
  const name = utf8Encode(truncateUtf8(i.name, Math.min(MAX_NAME_BYTES, 120)));
  w.u8(name.length);
  w.bytes(name);
  const idx = COMMON_MIME.indexOf(i.mime);
  if (idx > 0) w.u8(idx);
  else {
    const m = new TextEncoder().encode(i.mime.slice(0, 100));
    w.u8(0);
    w.u8(m.length);
    w.bytes(m);
  }
}

export function encodeQ6Frame(f: Q6Frame): Uint8Array {
  const w = new W();
  if (f.type === 'file') {
    w.u8((Q6FrameType.File << 4) | Q6_FRAME_VERSION);
    writeMeta(w, f.info, false);
    w.bytes(f.data);
  } else if (f.type === 'meta') {
    w.u8((Q6FrameType.Meta << 4) | Q6_FRAME_VERSION);
    writeMeta(w, f.info, true);
  } else if (f.type === 'control') {
    w.u8((Q6FrameType.Control << 4) | Q6_FRAME_VERSION);
    w.u32(f.transferId >>> 0);
    w.u32(f.seq >>> 0);
    w.bytes(f.payload);
  } else if (f.type === 'app') {
    if (f.data.length < MIN_APP_BODY) throw new Error('APP frame too short');
    w.u8((Q6FrameType.App << 4) | Q6_FRAME_VERSION);
    w.bytes(f.data);
  } else if (f.type === 'repair') {
    if (!validLayout({ n: f.n, G: f.G }) || f.g < 0 || f.g >= f.G || f.r < 0 || f.r >= MAX_REPAIR || !f.data.length) throw new Error('invalid REPAIR frame');
    w.u8((Q6FrameType.Repair << 4) | Q6_FRAME_VERSION);
    w.u16(f.tid);
    w.varint(f.n);
    w.u8(f.G);
    w.u8(f.g);
    w.u8(f.r);
    w.bytes(f.data);
  } else if (f.type === 'trailer') {
    w.u8((Q6FrameType.Trailer << 4) | Q6_FRAME_VERSION);
    w.u16(f.tid);
    w.u8((f.listening ? TRAILER_LISTENING : 0) | (f.scope ? TRAILER_SCOPED : 0));
    w.u8(f.pass & 0xff);
    w.u8(Math.max(0, Math.min(255, Math.round(f.listenMs / 100))));
    w.u8(f.G & 0xff);
    if (f.scope) { w.u32(f.scope.nonce); w.bytes(f.scope.fileTag); }
  } else {
    w.u8((Q6FrameType.Data << 4) | Q6_FRAME_VERSION);
    w.u16(f.tid);
    w.varint(f.seq);
    w.bytes(f.data);
  }
  const out = w.done();
  if (out.length > MAX_BODY) throw new Error(`V6 frame of ${out.length} bytes exceeds ${MAX_BODY}`);
  return out;
}

export type Q6DecodeResult = { ok: true; frame: Q6Frame } | { ok: false; reason: string };

/** Validate CRC-32 and parse. All fields are untrusted: sizes are checked against `maxFileSize`. */
export function decodeQ6Frame(body: Uint8Array, maxFileSize: number): Q6DecodeResult {
  if (body.length < 6) return { ok: false, reason: 'frame too short' };
  const end = body.length - 4;
  const crc = new DataView(body.buffer, body.byteOffset, body.length).getUint32(end, false);
  if (crc !== crc32(body, 0, end)) return { ok: false, reason: 'CRC-32 mismatch' };
  try {
    const r = new R(body, end);
    const tv = r.u8();
    if ((tv & 15) !== Q6_FRAME_VERSION) return { ok: false, reason: `unsupported V6 frame version ${tv & 15}` };
    const type = tv >> 4;
    if (type === Q6FrameType.Data) {
      const tid = r.u16();
      const seq = r.varint();
      return { ok: true, frame: { type: 'data', tid, seq, data: r.bytes(r.remaining) } };
    }
    if (type === Q6FrameType.Control) {
      const transferId = r.u32();
      const seq = r.u32();
      if (r.remaining < 2 || r.remaining > MAX_CONTROL_PAYLOAD) return { ok: false, reason: 'CONTROL payload length out of range' };
      return { ok: true, frame: { type: 'control', transferId, seq, payload: r.bytes(r.remaining) } };
    }
    if (type === Q6FrameType.App) {
      if (r.remaining < MIN_APP_BODY) return { ok: false, reason: 'APP frame too short' };
      return { ok: true, frame: { type: 'app', data: r.bytes(r.remaining) } };
    }
    if (type === Q6FrameType.Repair) {
      const tid = r.u16();
      const n = r.varint();
      const G = r.u8();
      const g = r.u8();
      const rr = r.u8();
      if (!validLayout({ n, G }) || g >= G || rr >= MAX_REPAIR) return { ok: false, reason: 'REPAIR layout out of range' };
      if (r.remaining < 1 || r.remaining > MAX_BODY) return { ok: false, reason: 'REPAIR payload length out of range' };
      return { ok: true, frame: { type: 'repair', tid, n, G, g, r: rr, data: r.bytes(r.remaining) } };
    }
    if (type === Q6FrameType.Trailer) {
      const tid = r.u16();
      const flags = r.u8();
      if (flags & ~(TRAILER_LISTENING | TRAILER_SCOPED)) return { ok: false, reason: 'unknown TRAILER flags' };
      const pass = r.u8();
      const listenMs = r.u8() * 100;
      const G = r.u8();
      const scope = flags & TRAILER_SCOPED ? { nonce: r.u32(), fileTag: r.bytes(TRAILER_HASH_BYTES) } : undefined;
      if (r.remaining) return { ok: false, reason: 'trailing bytes in TRAILER' };
      return { ok: true, frame: { type: 'trailer', tid, listening: !!(flags & TRAILER_LISTENING), pass, listenMs, G, scope } };
    }
    if (type !== Q6FrameType.File && type !== Q6FrameType.Meta) return { ok: false, reason: `unknown V6 frame type ${type}` };
    const tid = r.u16();
    const flags = r.u8();
    if (flags & ~1) return { ok: false, reason: 'unknown flags' };
    const compressed = !!(flags & 1);
    const originalSize = r.varint();
    const payloadSize = compressed ? r.varint() : originalSize;
    const packetSize = type === Q6FrameType.Meta ? r.u16() : Math.max(MIN_PACKET_SIZE, payloadSize);
    const sha256 = r.bytes(SHA256_SIZE);
    const nameLen = r.u8();
    const name = sanitizeFilename(utf8Decode(r.bytes(nameLen)));
    const mi = r.u8();
    let mime: string;
    if (mi === 0) mime = sanitizeMime(new TextDecoder().decode(r.bytes(r.u8())));
    else if (mi < COMMON_MIME.length) mime = COMMON_MIME[mi];
    else return { ok: false, reason: `unknown MIME index ${mi}` };
    if (originalSize > maxFileSize || payloadSize > maxFileSize) return { ok: false, reason: `file size ${originalSize} exceeds receiver limit ${maxFileSize}` };
    const info: Q6FileInfo = { tid, compressed, originalSize, payloadSize, packetSize, sha256, name, mime };
    if (type === Q6FrameType.Meta) {
      if (r.remaining) return { ok: false, reason: 'trailing bytes in META' };
      return { ok: true, frame: { type: 'meta', info } };
    }
    const data = r.bytes(r.remaining);
    if (data.length !== payloadSize) return { ok: false, reason: 'FILE payload length mismatch' };
    return { ok: true, frame: { type: 'file', info, data } };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/** V1 FileMeta equivalent of V6 file information. */
export function toFileMeta(i: Q6FileInfo, profileId: number): FileMeta {
  return {
    profileId,
    fileSize: i.payloadSize,
    compression: i.compressed ? Compression.DeflateRaw : Compression.None,
    originalSize: i.originalSize,
    packetCount: packetCountFor(i.payloadSize, i.packetSize),
    packetSize: i.packetSize,
    sha256: i.sha256,
    name: i.name,
    mime: i.mime,
  };
}

/** Convert a V6 frame into V1 frames for TransferReceiver. */
export function toV1Frames(f: Q6Frame, profileId: number): Frame[] {
  // V7.1 REPAIR / TRAILER have no V1 equivalent: the engine hands them to the receiver directly.
  if (f.type === 'repair' || f.type === 'trailer' || f.type === 'app') return [];
  if (f.type === 'control') return [{ version: PROTOCOL_VERSION, type: FrameType.Control, transferId: f.transferId, seq: f.seq, payloadLength: f.payload.length, payload: f.payload }];
  const tid = Q6_TRANSFER_PREFIX | (f.type === 'data' ? f.tid : f.info.tid);
  const frame = (type: Frame['type'], seq: number, payload: Uint8Array): Frame => ({ version: PROTOCOL_VERSION, type, transferId: tid, seq, payloadLength: payload.length, payload });
  if (f.type === 'data') return [frame(FrameType.Data, f.seq, f.data)];
  const meta = toFileMeta(f.info, profileId);
  const mp = meta.compression ? encodeMeta2(meta) : encodeMeta(meta);
  const out = [frame(meta.compression ? FrameType.Meta2 : FrameType.Meta, 0, mp)];
  if (f.type === 'file' && f.data.length) out.push(frame(FrameType.Data, 0, f.data));
  return out;
}

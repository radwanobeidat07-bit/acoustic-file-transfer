/**
 * Payload codecs for V9 APP frame kinds (plaintext; SECURE frames carry the same bytes
 * encrypted). All decoders treat input as untrusted and return null on any inconsistency.
 */
import { truncateUtf8 } from '../utils/bytes';

class W {
  b: number[] = [];
  u8(v: number) { this.b.push(v & 255); return this; }
  u16(v: number) { this.b.push((v >> 8) & 255, v & 255); return this; }
  u32(v: number) { this.u16((v >>> 16) & 0xffff); this.u16(v & 0xffff); return this; }
  f64(v: number) { const a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, v); return this.bytes(a); }
  bytes(a: Uint8Array) { for (const x of a) this.b.push(x); return this; }
  str8(s: string, max: number) { const e = new TextEncoder().encode(truncateUtf8(s, max)); this.u8(e.length); return this.bytes(e); }
  done() { return new Uint8Array(this.b); }
}

class R {
  o = 0;
  constructor(private readonly b: Uint8Array) {}
  ok(n: number) { return this.o + n <= this.b.length; }
  u8() { if (!this.ok(1)) throw 0; return this.b[this.o++]; }
  u16() { if (!this.ok(2)) throw 0; const v = (this.b[this.o] << 8) | this.b[this.o + 1]; this.o += 2; return v; }
  u32() { return ((this.u16() << 16) | this.u16()) >>> 0; }
  f64() { const a = this.bytes(8); return new DataView(a.buffer, a.byteOffset).getFloat64(0); }
  bytes(n: number) { if (!this.ok(n)) throw 0; const v = this.b.slice(this.o, this.o + n); this.o += n; return v; }
  rest() { return this.bytes(this.b.length - this.o); }
  str8(max: number) { const n = this.u8(); if (n > max) throw 0; return new TextDecoder('utf-8', { fatal: true }).decode(this.bytes(n)); }
  get end() { return this.o === this.b.length; }
}

function guard<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- TEXT

/** Text bytes per fragment: one fragment ≈ one short burst. */
export const TEXT_FRAGMENT_BYTES = 160;
/** Longest message (UTF-8 bytes): 8 fragments, one ACK bitmap byte. */
export const MAX_TEXT_BYTES = TEXT_FRAGMENT_BYTES * 8;

export interface TextFragment {
  fi: number;
  fc: number;
  /** First fragment only: sender's clock (unix seconds; not synchronised) and the message replied to. */
  sentAt?: number;
  replyTo?: number;
  chunk: Uint8Array;
}

export function encodeText(f: TextFragment): Uint8Array {
  const w = new W().u8(f.fi).u8(f.fc);
  if (f.fi === 0) w.u32(f.sentAt ?? 0).u32(f.replyTo ?? 0);
  return w.bytes(f.chunk).done();
}

export function decodeText(b: Uint8Array): TextFragment | null {
  return guard(() => {
    const r = new R(b);
    const fi = r.u8(), fc = r.u8();
    if (fc < 1 || fc > 8 || fi >= fc) return null;
    const f: TextFragment = { fi, fc, chunk: new Uint8Array() };
    if (fi === 0) { f.sentAt = r.u32(); f.replyTo = r.u32() || undefined; }
    f.chunk = r.rest();
    if (f.chunk.length > TEXT_FRAGMENT_BYTES) return null;
    return f;
  });
}

/** Split UTF-8 text into fragments without breaking a code point. */
export function fragmentText(text: string): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_TEXT_BYTES) throw new Error(`message is ${bytes.length} bytes; the limit is ${MAX_TEXT_BYTES}`);
  const out: Uint8Array[] = [];
  let o = 0;
  while (o < bytes.length || !out.length) {
    let end = Math.min(bytes.length, o + TEXT_FRAGMENT_BYTES);
    while (end < bytes.length && end > o && (bytes[end] & 0xc0) === 0x80) end--; // continuation byte: back up
    out.push(bytes.slice(o, end));
    o = end;
    if (o >= bytes.length) break;
  }
  return out;
}

// ---------------------------------------------------------------- ACK / READ

export interface Ack {
  acked: number;
  /** Bit i = fragment i received. All fc bits set = message delivered. */
  bitmap: number;
}
export const encodeAck = (a: Ack) => new W().u32(a.acked).u8(a.bitmap).done();
export const decodeAck = (b: Uint8Array): Ack | null => guard(() => { const r = new R(b); const a = { acked: r.u32(), bitmap: r.u8() }; return r.end ? a : null; });

export const encodeRead = (ids: number[]) => { const w = new W().u8(Math.min(ids.length, 16)); for (const id of ids.slice(0, 16)) w.u32(id); return w.done(); };
export const decodeRead = (b: Uint8Array): number[] | null => guard(() => { const r = new R(b); const n = r.u8(); if (n > 16) return null; const ids: number[] = []; for (let i = 0; i < n; i++) ids.push(r.u32()); return r.end ? ids : null; });

// ---------------------------------------------------------------- HELLO (presence)

/** Confirm and Check (V9.2) are sent only to devices advertising Cap.LinkCheck; V9.1 rejects them as malformed. */
export const HelloOp = { Announce: 0, Reply: 1, Confirm: 2, Check: 3 } as const;
/** LinkCheck (V9.2): understands HELLO Confirm and Check (two-way connection verification). */
export const Cap = { Messaging: 1, Secure: 2, Games: 4, Ranging: 8, Relay: 16, Receipts: 32, LinkCheck: 64 } as const;
export const MAX_NAME_BYTES = 24;

export interface Hello {
  op: number;
  caps: number;
  name: string;
  /** Full V8 device id (8 bytes), when the device has an identity: lets a receiver match a trusted device. */
  deviceId: Uint8Array | null;
}

export function encodeHello(h: Hello): Uint8Array {
  const w = new W().u8(h.op).u16(h.caps).str8(h.name, MAX_NAME_BYTES);
  if (h.deviceId) w.bytes(h.deviceId.slice(0, 8));
  return w.done();
}

export function decodeHello(b: Uint8Array): Hello | null {
  return guard(() => {
    const r = new R(b);
    const op = r.u8();
    if (op > HelloOp.Check) return null;
    const caps = r.u16();
    const name = r.str8(MAX_NAME_BYTES).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    let deviceId: Uint8Array | null = null;
    if (!r.end) deviceId = r.bytes(8);
    return r.end ? { op, caps, name: name || 'Unnamed device', deviceId } : null;
  });
}

// ---------------------------------------------------------------- PROBE (V9.2 diagnostic test frame)

/** Fixed content of every test frame: a receiver checks it byte for byte. */
export const PROBE_PATTERN = new Uint8Array([0x41, 0x46, 0x54, 0x39, 0x32, 0x2d, 0x54, 0x45, 0x53, 0x54, 0x46, 0x52, 0x41, 0x4d, 0x45, 0x21]); // "AFT92-TESTFRAME!"

export function encodeProbe(seq: number): Uint8Array {
  const out = new Uint8Array(2 + PROBE_PATTERN.length);
  out[0] = (seq >>> 8) & 0xff;
  out[1] = seq & 0xff;
  out.set(PROBE_PATTERN, 2);
  return out;
}

export function decodeProbe(b: Uint8Array): { seq: number; intact: boolean } | null {
  if (b.length < 2) return null;
  const body = b.subarray(2);
  const intact = body.length === PROBE_PATTERN.length && body.every((x, i) => x === PROBE_PATTERN[i]);
  return { seq: (b[0] << 8) | b[1], intact };
}

// ---------------------------------------------------------------- RECEIPT (broadcast delivery)

export const ReceiptStatus = { Verified: 1, Incomplete: 2 } as const;
export interface Receipt {
  /** 16-bit V6 transfer id of the broadcast. */
  tid: number;
  status: number;
  /** Incomplete: how many more recovery packets this receiver needs (largest group deficit sum). */
  deficit: number;
  /** First 8 bytes of the file's SHA-256 (binds the receipt to one file). */
  tag: Uint8Array;
}
export const encodeReceipt = (r: Receipt) => new W().u16(r.tid).u8(r.status).u16(Math.min(0xffff, r.deficit)).bytes(r.tag.slice(0, 8)).done();
export const decodeReceipt = (b: Uint8Array): Receipt | null => guard(() => { const r = new R(b); const x = { tid: r.u16(), status: r.u8(), deficit: r.u16(), tag: r.bytes(8) }; return r.end && (x.status === 1 || x.status === 2) ? x : null; });

// ---------------------------------------------------------------- GAME

export const GameOp = { Invite: 1, Accept: 2, Decline: 3, Move: 4, Resign: 5, SyncRequest: 6, State: 7 } as const;
export interface GameMsg {
  game: number;
  op: number;
  gameId: number;
  /** Move number this message refers to (Move: the move's index; State: moves played). */
  turn: number;
  data: Uint8Array;
  /** Hash of the game state after this message (lets peers detect divergence). */
  hash: number;
}
export const MAX_GAME_DATA = 255;
export const encodeGame = (g: GameMsg) => { if (g.data.length > MAX_GAME_DATA) throw new Error('game data too long'); return encodeGameUnchecked(g); };
const encodeGameUnchecked = (g: GameMsg) => new W().u8(g.game).u8(g.op).u32(g.gameId).u16(g.turn).u32(g.hash).u8(g.data.length).bytes(g.data).done();
export const decodeGame = (b: Uint8Array): GameMsg | null => guard(() => {
  const r = new R(b);
  const g = { game: r.u8(), op: r.u8(), gameId: r.u32(), turn: r.u16(), hash: r.u32(), data: new Uint8Array() };
  const n = r.u8();
  if (n > 128) return null;
  g.data = r.bytes(n);
  return r.end && g.op >= 1 && g.op <= 7 ? g : null;
});

// ---------------------------------------------------------------- RANGE

export const RangeOp = { Request: 1, Report: 2, Failed: 3, ClockRequest: 4, ClockReport: 5 } as const;
export interface RangeMsg {
  op: number;
  session: number;
  /** Report: this device's chirp interval in seconds (responder − initiator chirp). */
  interval: number;
  /** Report: min detection quality ×10 (saturating). */
  quality: number;
}
export const encodeRange = (m: RangeMsg) => new W().u8(m.op).u32(m.session).f64(m.interval).u16(Math.min(0xffff, Math.round(m.quality))).done();
export const decodeRange = (b: Uint8Array): RangeMsg | null => guard(() => { const r = new R(b); const m = { op: r.u8(), session: r.u32(), interval: r.f64(), quality: r.u16() }; return r.end && m.op >= 1 && m.op <= 4 && Number.isFinite(m.interval) ? m : null; });

/**
 * V29 (V9.1) clock report: a ranging report plus the responder's capture-clock time (s) at which
 * it heard the initiator's chirp. Sent only in answer to ClockRequest (op 4), so V9.0 devices,
 * which never send op 4, never receive it.
 */
export interface ClockReport extends RangeMsg {
  heardAt: number;
}
export const encodeClockReport = (m: Omit<ClockReport, 'op'>) => new W().u8(RangeOp.ClockReport).u32(m.session).f64(m.interval).u16(Math.min(0xffff, Math.round(m.quality))).f64(m.heardAt).done();
export const decodeClockReport = (b: Uint8Array): ClockReport | null => guard(() => { const r = new R(b); const m = { op: r.u8(), session: r.u32(), interval: r.f64(), quality: r.u16(), heardAt: r.f64() }; return r.end && m.op === RangeOp.ClockReport && Number.isFinite(m.interval) && Number.isFinite(m.heardAt) && m.heardAt >= 0 ? m : null; });

// ---------------------------------------------------------------- ROOM

export const RoomOp = { Announce: 1, Join: 2, Leave: 3 } as const;
export interface RoomMsg {
  op: number;
  room: number;
  /** Physical channel index (Q6 band) the room's traffic uses: see src/platform/channels.ts. */
  band: number;
  name: string;
}
export const encodeRoom = (m: RoomMsg) => new W().u8(m.op).u16(m.room).u8(m.band).str8(m.name, 32).done();
/**
 * V9.1 private room (experimental): the host grants the room key to one paired device, inside
 * that pair's encrypted channel (APP SECURE + destination). op 4; V9.0 devices reject it.
 */
export interface RoomGrant extends RoomMsg {
  epoch: number;
  key: Uint8Array;
}
export const ROOM_KEY_BYTES = 32;
export const encodeRoomGrant = (m: Omit<RoomGrant, 'op'>) => new W().u8(4).u16(m.room).u8(m.band).str8(m.name, 32).u8(m.epoch).bytes(m.key.slice(0, ROOM_KEY_BYTES)).done();
export const decodeRoomGrant = (b: Uint8Array): RoomGrant | null => guard(() => { const r = new R(b); const m = { op: r.u8(), room: r.u16(), band: r.u8(), name: r.str8(32), epoch: r.u8(), key: r.bytes(ROOM_KEY_BYTES) }; return r.end && m.op === 4 && m.room > 0 ? m : null; });
export const decodeRoom = (b: Uint8Array): RoomMsg | null => guard(() => { const r = new R(b); const m = { op: r.u8(), room: r.u16(), band: r.u8(), name: r.str8(32) }; return r.end && m.op >= 1 && m.op <= 3 && m.room > 0 ? m : null; });

// ---------------------------------------------------------------- CONFIG

export interface ConfigMsg {
  schema: number;
  body: string;
}
export const MAX_CONFIG_BYTES = 400;
export const encodeConfig = (m: ConfigMsg) => { const e = new TextEncoder().encode(m.body); if (e.length > MAX_CONFIG_BYTES) throw new Error('configuration too large'); return new W().u8(m.schema).u16(e.length).bytes(e).done(); };
export const decodeConfig = (b: Uint8Array): ConfigMsg | null => guard(() => { const r = new R(b); const schema = r.u8(); const n = r.u16(); if (n > MAX_CONFIG_BYTES) return null; const body = new TextDecoder('utf-8', { fatal: true }).decode(r.bytes(n)); return r.end ? { schema, body } : null; });

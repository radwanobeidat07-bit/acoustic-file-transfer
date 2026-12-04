/**
 * V4 link-layer messages: discovery, connection, session and file-offer control.
 *
 * They travel in ordinary CONTROL frames (frame type 5, Reed–Solomon + CRC protected) on
 * the existing V3 control links (OFDM control band or V1 MFSK). The first payload byte is
 * the link version (4); V3 session messages carry 3, so a V3 build rejects these as an
 * unsupported control version and a V4 build routes them by that byte.
 *
 * Common prefix (6 bytes): u8 version (4) | u8 type | u32 from (sender's temporary device id)
 * Frame header: transferId = discovery request id / session id (0 if none), seq = message counter.
 *
 * Everything is big-endian, fixed-size or length-prefixed, bounded and validated on decode.
 * Names are at most MAX_NAME_BYTES of UTF-8 and re-sanitised on receipt.
 */
import { ByteReader, ByteWriter } from '../../utils/bytes';
import { readCaps, readReport, writeCaps, writeReport, type Capabilities, type ChannelReport } from '../session/control';
import { MAX_NAME_BYTES, nameBytes, nameFromBytes } from './identity';

export const LINK_VERSION = 4;
/** Link protocol revision advertised in discovery/connection messages (minor, for compatibility checks). */
export const LINK_PROTOCOL = 1;
/** Oldest peer revision this build can connect to. */
export const LINK_PROTOCOL_MIN = 1;

export const LinkType = {
  Discover: 1,
  DiscoverResponse: 2,
  DeviceAnnounce: 3,
  DeviceUnavailable: 5,
  ConnectRequest: 10,
  ConnectAccept: 11,
  ConnectDecline: 12,
  ConnectBusy: 13,
  ConnectConfirm: 14,
  Disconnect: 15,
  SessionCheck: 20,
  SessionStatus: 21,
  Offer: 30,
  OfferReply: 31,
  BatchDone: 32,
  /** V7 quiet sessions: the sender finished a pass of a V6 transfer and asks what is missing. */
  QuietPoll: 40,
  /** V7 quiet sessions: the receiver's answer — verified, or the missing packet ranges. */
  QuietAck: 41,
} as const;
export type LinkTypeValue = (typeof LinkType)[keyof typeof LinkType];

export const LINK_TYPE_NAMES: Record<number, string> = {
  1: 'DISCOVER',
  2: 'DISCOVER_RESPONSE',
  3: 'DEVICE_ANNOUNCE',
  5: 'DEVICE_UNAVAILABLE',
  10: 'CONNECT_REQUEST',
  11: 'CONNECT_ACCEPT',
  12: 'CONNECT_DECLINE',
  13: 'CONNECT_BUSY',
  14: 'CONNECT_CONFIRM',
  15: 'DISCONNECT',
  20: 'SESSION_CHECK',
  21: 'SESSION_STATUS',
  30: 'OFFER',
  31: 'OFFER_REPLY',
  32: 'BATCH_DONE',
  40: 'QUIET_POLL',
  41: 'QUIET_ACK',
};

/** QUIET_ACK status. */
export const QuietAckStatus = { Verified: 0, Missing: 1, NoMetadata: 2, Failed: 3, NotAccepted: 4 } as const;
/** Missing ranges listed in one QUIET_ACK (more → the sender repeats them and polls again). */
export const MAX_ACK_RANGES = 12;

/** Availability advertised in discovery messages. */
export const Availability = { Available: 0, Busy: 1, Connected: 2 } as const;
export type AvailabilityValue = (typeof Availability)[keyof typeof Availability];

export const DeclineReason = { User: 0, Expired: 1, UnsupportedVersion: 2, RateLimited: 3 } as const;

/** SESSION_STATUS state byte. */
export const PeerState = { Idle: 0, Receiving: 1, Sending: 2, UnknownSession: 3 } as const;

/** OFFER_REPLY status. */
export const OfferStatus = { Accept: 0, Decline: 1, Busy: 2, TooLarge: 3 } as const;

export const MAX_SUPPRESS = 8;
export const MAX_OFFER_FILES = 8;
export const MAX_OFFER_NAME_BYTES = 40;

export interface OfferFile {
  transferId: number;
  /** Original file size (bytes). */
  size: number;
  name: string;
}

export type LinkMessage =
  | { type: typeof LinkType.Discover; reqId: number; round: number; slots: number; slotMs: number; suppress: number[] }
  | { type: typeof LinkType.DiscoverResponse; reqId: number; round: number; status: AvailabilityValue; protocol: number; capFlags: number; name: string }
  | { type: typeof LinkType.DeviceAnnounce; status: AvailabilityValue; protocol: number; capFlags: number; name: string }
  | { type: typeof LinkType.DeviceUnavailable }
  | { type: typeof LinkType.ConnectRequest; to: number; nonce: number; protocol: number; caps: Capabilities; name: string }
  | { type: typeof LinkType.ConnectAccept; to: number; nonce: number; sessionId: number; caps: Capabilities; report: ChannelReport | null }
  | { type: typeof LinkType.ConnectDecline; to: number; nonce: number; reason: number }
  | { type: typeof LinkType.ConnectBusy; to: number; nonce: number }
  | { type: typeof LinkType.ConnectConfirm; to: number; sessionId: number; report: ChannelReport | null }
  | { type: typeof LinkType.Disconnect; to: number; sessionId: number; nonce: number }
  | { type: typeof LinkType.SessionCheck; to: number; sessionId: number; nonce: number; replyRobust: boolean }
  | { type: typeof LinkType.SessionStatus; to: number; sessionId: number; nonce: number; state: number; report: ChannelReport | null }
  | { type: typeof LinkType.Offer; to: number; sessionId: number; offerId: number; files: OfferFile[] }
  | { type: typeof LinkType.OfferReply; to: number; sessionId: number; offerId: number; status: number }
  | { type: typeof LinkType.BatchDone; to: number; sessionId: number; offerId: number }
  | { type: typeof LinkType.QuietPoll; to: number; sessionId: number; transferId: number; round: number }
  | { type: typeof LinkType.QuietAck; to: number; sessionId: number; transferId: number; round: number; status: number; ranges: Array<[start: number, count: number]> };

export interface LinkEnvelope {
  from: number;
  msg: LinkMessage;
}

function writeName(w: ByteWriter, name: string, max = MAX_NAME_BYTES): void {
  let b = nameBytes(name);
  if (b.length > max) b = b.subarray(0, max);
  w.u8(b.length).bytes(b);
}

function readName(r: ByteReader, max = MAX_NAME_BYTES): string {
  const n = r.u8();
  if (n > max) throw new Error('name too long');
  return nameFromBytes(r.bytes(n));
}

/** File names in offers: longer limit, cut on a UTF-8 boundary, re-sanitised as safe names on receipt. */
function writeFileName(w: ByteWriter, name: string): void {
  const enc = new TextEncoder();
  let out = '';
  let bytes = 0;
  // eslint-disable-next-line no-control-regex
  for (const ch of name.replace(/[\u0000-\u001f\u007f]/g, '')) {
    const n = enc.encode(ch).length;
    if (bytes + n > MAX_OFFER_NAME_BYTES) break;
    out += ch;
    bytes += n;
  }
  const b = enc.encode(out);
  w.u8(b.length).bytes(b);
}

function readFileName(r: ByteReader): string {
  const n = r.u8();
  if (n > MAX_OFFER_NAME_BYTES) throw new Error('file name too long');
  // eslint-disable-next-line no-control-regex
  return new TextDecoder('utf-8', { fatal: false }).decode(r.bytes(n)).replace(/[\u0000-\u001f\u007f/\\]/g, '_') || 'file';
}

function writeOptReport(w: ByteWriter, rep: ChannelReport | null): void {
  w.u8(rep ? 1 : 0);
  if (rep) writeReport(w, rep);
}

function readOptReport(r: ByteReader): ChannelReport | null {
  const f = r.u8();
  if (f > 1) throw new Error('bad report flag');
  return f ? readReport(r) : null;
}

export function encodeLink(env: LinkEnvelope): Uint8Array {
  const m = env.msg;
  const w = new ByteWriter(48);
  w.u8(LINK_VERSION).u8(m.type).u32(env.from >>> 0);
  switch (m.type) {
    case LinkType.Discover:
      if (m.suppress.length > MAX_SUPPRESS) throw new Error('too many suppressed ids');
      w.u16(m.reqId).u8(m.round).u8(m.slots).u16(m.slotMs).u8(m.suppress.length);
      for (const id of m.suppress) w.u32(id >>> 0);
      break;
    case LinkType.DiscoverResponse:
      w.u16(m.reqId).u8(m.round).u8(m.status).u8(m.protocol).u16(m.capFlags & 0xffff);
      writeName(w, m.name);
      break;
    case LinkType.DeviceAnnounce:
      w.u8(m.status).u8(m.protocol).u16(m.capFlags & 0xffff);
      writeName(w, m.name);
      break;
    case LinkType.DeviceUnavailable:
      break;
    case LinkType.ConnectRequest:
      w.u32(m.to >>> 0).u16(m.nonce).u8(m.protocol);
      writeCaps(w, m.caps);
      writeName(w, m.name);
      break;
    case LinkType.ConnectAccept:
      w.u32(m.to >>> 0).u16(m.nonce).u32(m.sessionId >>> 0);
      writeCaps(w, m.caps);
      writeOptReport(w, m.report);
      break;
    case LinkType.ConnectDecline:
      w.u32(m.to >>> 0).u16(m.nonce).u8(m.reason);
      break;
    case LinkType.ConnectBusy:
      w.u32(m.to >>> 0).u16(m.nonce);
      break;
    case LinkType.ConnectConfirm:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0);
      writeOptReport(w, m.report);
      break;
    case LinkType.Disconnect:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.nonce);
      break;
    case LinkType.SessionCheck:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.nonce).u8(m.replyRobust ? 1 : 0);
      break;
    case LinkType.SessionStatus:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.nonce).u8(m.state);
      writeOptReport(w, m.report);
      break;
    case LinkType.Offer:
      if (m.files.length < 1 || m.files.length > MAX_OFFER_FILES) throw new Error('offer must list 1–8 files');
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.offerId).u8(m.files.length);
      for (const f of m.files) {
        w.u32(f.transferId >>> 0).u32(f.size >>> 0);
        writeFileName(w, f.name);
      }
      break;
    case LinkType.OfferReply:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.offerId).u8(m.status);
      break;
    case LinkType.BatchDone:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u16(m.offerId);
      break;
    case LinkType.QuietPoll:
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u32(m.transferId >>> 0).u8(m.round);
      break;
    case LinkType.QuietAck:
      if (m.ranges.length > MAX_ACK_RANGES) throw new Error('too many ranges');
      w.u32(m.to >>> 0).u32(m.sessionId >>> 0).u32(m.transferId >>> 0).u8(m.round).u8(m.status).u8(m.ranges.length);
      for (const [a, n] of m.ranges) w.u16(a).u16(n);
      break;
  }
  return w.finish();
}

export type LinkResult = { ok: true; env: LinkEnvelope } | { ok: false; reason: string };

/** True if a CONTROL payload is a V4 link message (route it here, not to the V3 session). */
export function isLinkPayload(payload: Uint8Array): boolean {
  return payload.length >= 2 && payload[0] === LINK_VERSION;
}

/** Decode untrusted bytes; never throws. */
export function decodeLink(bytes: Uint8Array): LinkResult {
  try {
    const r = new ByteReader(bytes);
    const version = r.u8();
    if (version !== LINK_VERSION) return { ok: false, reason: `unsupported link version ${version}` };
    const type = r.u8();
    const from = r.u32();
    if (from === 0) return { ok: false, reason: 'zero device id' };
    let msg: LinkMessage;
    switch (type) {
      case LinkType.Discover: {
        const reqId = r.u16();
        const round = r.u8();
        const slots = r.u8();
        const slotMs = r.u16();
        const n = r.u8();
        if (n > MAX_SUPPRESS) return { ok: false, reason: 'too many suppressed ids' };
        if (slots < 1 || slots > 32 || slotMs < 100 || slotMs > 5000) return { ok: false, reason: 'invalid response window' };
        const suppress: number[] = [];
        for (let i = 0; i < n; i++) suppress.push(r.u32());
        msg = { type, reqId, round, slots, slotMs, suppress };
        break;
      }
      case LinkType.DiscoverResponse: {
        const reqId = r.u16();
        const round = r.u8();
        const status = r.u8();
        if (status > 2) return { ok: false, reason: 'invalid availability' };
        msg = { type, reqId, round, status: status as AvailabilityValue, protocol: r.u8(), capFlags: r.u16(), name: readName(r) };
        break;
      }
      case LinkType.DeviceAnnounce: {
        const status = r.u8();
        if (status > 2) return { ok: false, reason: 'invalid availability' };
        msg = { type, status: status as AvailabilityValue, protocol: r.u8(), capFlags: r.u16(), name: readName(r) };
        break;
      }
      case LinkType.DeviceUnavailable:
        msg = { type };
        break;
      case LinkType.ConnectRequest:
        msg = { type, to: r.u32(), nonce: r.u16(), protocol: r.u8(), caps: readCaps(r), name: readName(r) };
        break;
      case LinkType.ConnectAccept:
        msg = { type, to: r.u32(), nonce: r.u16(), sessionId: r.u32(), caps: readCaps(r), report: readOptReport(r) };
        if (msg.sessionId === 0) return { ok: false, reason: 'zero session id' };
        break;
      case LinkType.ConnectDecline:
        msg = { type, to: r.u32(), nonce: r.u16(), reason: r.u8() };
        break;
      case LinkType.ConnectBusy:
        msg = { type, to: r.u32(), nonce: r.u16() };
        break;
      case LinkType.ConnectConfirm:
        msg = { type, to: r.u32(), sessionId: r.u32(), report: readOptReport(r) };
        break;
      case LinkType.Disconnect:
        msg = { type, to: r.u32(), sessionId: r.u32(), nonce: r.u16() };
        break;
      case LinkType.SessionCheck: {
        const to = r.u32();
        const sessionId = r.u32();
        const nonce = r.u16();
        const f = r.u8();
        if (f > 1) return { ok: false, reason: 'unknown SESSION_CHECK flags' };
        msg = { type, to, sessionId, nonce, replyRobust: f === 1 };
        break;
      }
      case LinkType.SessionStatus: {
        const to = r.u32();
        const sessionId = r.u32();
        const nonce = r.u16();
        const state = r.u8();
        if (state > 3) return { ok: false, reason: 'invalid peer state' };
        msg = { type, to, sessionId, nonce, state, report: readOptReport(r) };
        break;
      }
      case LinkType.Offer: {
        const to = r.u32();
        const sessionId = r.u32();
        const offerId = r.u16();
        const n = r.u8();
        if (n < 1 || n > MAX_OFFER_FILES) return { ok: false, reason: 'invalid offer file count' };
        const files: OfferFile[] = [];
        for (let i = 0; i < n; i++) files.push({ transferId: r.u32(), size: r.u32(), name: readFileName(r) });
        msg = { type, to, sessionId, offerId, files };
        break;
      }
      case LinkType.OfferReply: {
        const to = r.u32();
        const sessionId = r.u32();
        const offerId = r.u16();
        const status = r.u8();
        if (status > 3) return { ok: false, reason: 'invalid offer status' };
        msg = { type, to, sessionId, offerId, status };
        break;
      }
      case LinkType.BatchDone:
        msg = { type, to: r.u32(), sessionId: r.u32(), offerId: r.u16() };
        break;
      case LinkType.QuietPoll:
        msg = { type, to: r.u32(), sessionId: r.u32(), transferId: r.u32(), round: r.u8() };
        break;
      case LinkType.QuietAck: {
        const to = r.u32();
        const sessionId = r.u32();
        const transferId = r.u32();
        const round = r.u8();
        const status = r.u8();
        if (status > 4) return { ok: false, reason: 'invalid ack status' };
        const n = r.u8();
        if (n > MAX_ACK_RANGES) return { ok: false, reason: 'too many ranges' };
        const ranges: Array<[number, number]> = [];
        for (let i = 0; i < n; i++) {
          const a = r.u16();
          const c = r.u16();
          if (c < 1) return { ok: false, reason: 'empty range' };
          ranges.push([a, c]);
        }
        msg = { type, to, sessionId, transferId, round, status, ranges };
        break;
      }
      default:
        return { ok: false, reason: `unknown link message type ${type}` };
    }
    if (r.remaining !== 0) return { ok: false, reason: 'trailing bytes in link message' };
    return { ok: true, env: { from, msg } };
  } catch (e) {
    return { ok: false, reason: `malformed link message: ${(e as Error).message}` };
  }
}

/** The device a message is addressed to (0 = everyone: discovery traffic). */
export function addressee(m: LinkMessage): number {
  return 'to' in m ? m.to >>> 0 : 0;
}

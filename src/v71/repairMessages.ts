/**
 * V7.1 repair feedback messages, carried as the payload of a quiet V6 CONTROL burst
 * (frame type 4, DBPSK rate ½, 18.5–20 kHz). The CONTROL frame's transferId is the V6
 * transfer id (0x5160xxxx) and protects the association; its CRC-32 protects the content.
 *
 *   NEED  receiver → sender   [0x71][1][pass u8][flags u8][count u8] count × (group u8, need u8)
 *         flags bit0 = the receiver has no file description (META).
 *         need = additional packets the group still needs (any NEW repair packets do).
 *   DONE  receiver → sender   [0x71][2][pass u8] — the SHA-256 matched.
 *
 * The version byte 0x71 cannot be confused with V3 control envelopes (3) or V4 link
 * messages (4). One message answers one sender pass: there is never a per-packet ACK.
 */

export const REPAIR_MSG_VERSION = 0x71;
export const RepairMsgType = { Need: 1, Done: 2 } as const;
/** Largest number of (group, need) pairs in one NEED (later rounds ask for the rest). */
export const MAX_NEED_GROUPS = 64;
/** A scoped NEED with 13 groups fits in the 64-byte soft-combining limit even with its tag. */
export const MAX_SCOPED_NEED_GROUPS = 13;

export type RepairMessage = { nonce?: number } & (
  | { type: 'need'; pass: number; noMeta: boolean; needs: Array<{ g: number; need: number }> }
  | { type: 'done'; pass: number });

export function encodeRepairMessage(m: RepairMessage): Uint8Array {
  if (m.type === 'done') return encodeScoped(new Uint8Array([REPAIR_MSG_VERSION, RepairMsgType.Done, m.pass & 0xff]), m.nonce);
  const maxGroups = m.nonce === undefined ? MAX_NEED_GROUPS : MAX_SCOPED_NEED_GROUPS;
  const needs = m.needs.filter((n) => n.need > 0).slice(0, maxGroups);
  const out = new Uint8Array(5 + needs.length * 2);
  out.set([REPAIR_MSG_VERSION, RepairMsgType.Need, m.pass & 0xff, m.noMeta ? 1 : 0, needs.length]);
  needs.forEach((n, i) => {
    out[5 + i * 2] = n.g & 0xff;
    out[6 + i * 2] = Math.min(255, n.need);
  });
  return encodeScoped(out, m.nonce);
}

const SCOPED = 0x80;
export const REPAIR_NONCE_BYTES = 4;
function encodeScoped(payload: Uint8Array, nonce: number | undefined): Uint8Array {
  if (nonce === undefined) return payload;
  const out = new Uint8Array(payload.length + REPAIR_NONCE_BYTES);
  out.set(payload);
  out[1] |= SCOPED;
  new DataView(out.buffer).setUint32(payload.length, nonce);
  return out;
}

export function isRepairPayload(p: Uint8Array): boolean {
  return p.length >= 3 && p[0] === REPAIR_MSG_VERSION;
}

/** V8 authenticated NEED/DONE (src/security/controlAuth.ts): version byte 0x81 + body + 16-byte tag. */
export const AUTH_REPAIR_MSG_VERSION = 0x81;

/**
 * V8.1: any repair feedback the direct quiet sender must see — plain V7.1 (0x71) or V8
 * authenticated (0x81). (V8 forwarded only 0x71 from the decoder worker, so the answers of
 * encrypted transfers never reached the sender in the browser.)
 */
export function isFeedbackPayload(p: Uint8Array): boolean {
  return p.length >= 3 && (p[0] === REPAIR_MSG_VERSION || p[0] === AUTH_REPAIR_MSG_VERSION);
}

export function decodeRepairMessage(p: Uint8Array): RepairMessage | null {
  if (!isRepairPayload(p)) return null;
  const type = p[1] & ~SCOPED;
  let scope: { nonce?: number } = {};
  if (p[1] & SCOPED) {
    if (p.length < 3 + REPAIR_NONCE_BYTES) return null;
    const end = p.length - REPAIR_NONCE_BYTES;
    scope = { nonce: new DataView(p.buffer, p.byteOffset + end, REPAIR_NONCE_BYTES).getUint32(0) };
    p = p.subarray(0, end);
  }
  if (type === RepairMsgType.Done) return p.length === 3 ? { type: 'done', pass: p[2], ...scope } : null;
  if (type !== RepairMsgType.Need || p.length < 5) return null;
  const flags = p[3], count = p[4];
  if (flags & ~1 || count > (scope.nonce === undefined ? MAX_NEED_GROUPS : MAX_SCOPED_NEED_GROUPS) || p.length !== 5 + count * 2) return null;
  const needs: Array<{ g: number; need: number }> = [];
  for (let i = 0; i < count; i++) needs.push({ g: p[5 + i * 2], need: p[6 + i * 2] });
  return { type: 'need', pass: p[2], noMeta: !!(flags & 1), needs, ...scope };
}

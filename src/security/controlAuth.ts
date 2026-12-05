/**
 * V8 authenticated repair messages for encrypted transfers.
 *
 * Plain V7.1 NEED / DONE (version byte 0x71) are unauthenticated: any nearby device could
 * forge a "done" (a false delivery confirmation) or a "need" (extra retransmissions). For an
 * encrypted transfer between paired devices the receiver sends the same body with version
 * byte 0x81 and a 16-byte tag:
 *
 *   tag = HMAC-SHA-256(controlKey, "AFT8 ctl v1" ‖ transferId u32 ‖ SHA-256(envelope) ‖ body)
 *         truncated to 128 bits (the standard HMAC-SHA-256-128 length, RFC 4868)
 *
 * controlKey is the per-pair key from the pairing (both devices hold it). Binding to the
 * transfer id and the envelope hash means a tag is valid for one transfer only: a recorded
 * "done" cannot confirm a later transfer. The tag is computed synchronously (@noble/hashes)
 * so the decoder worker can answer within its usual turnaround.
 *
 * What an authenticated DONE proves: a holder of this pair's control key rebuilt the exact
 * envelope bytes (SHA-256 match) of this transfer. The recipient decrypts that envelope with
 * the private key paired alongside the control key.
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { AUTH_REPAIR_MSG_VERSION, decodeRepairMessage, REPAIR_MSG_VERSION, type RepairMessage } from '../v71/repairMessages';
import { concatBytes, constantTimeEqual } from './bytes';

export const AUTH_REPAIR_VERSION = AUTH_REPAIR_MSG_VERSION;
export const CONTROL_TAG_BYTES = 16;
const LABEL = new TextEncoder().encode('AFT8 ctl v1');

function tagFor(key: Uint8Array, transferId: number, envelopeSha: Uint8Array, body: Uint8Array): Uint8Array {
  const tid = new Uint8Array(4);
  new DataView(tid.buffer).setUint32(0, transferId >>> 0);
  return hmac(sha256, key, concatBytes(LABEL, tid, envelopeSha, body)).slice(0, CONTROL_TAG_BYTES);
}

/** Authenticate an encoded V7.1 repair payload (0x71 …) → 0x81 … ‖ tag. */
export function authenticateRepair(payload: Uint8Array, key: Uint8Array, transferId: number, envelopeSha: Uint8Array): Uint8Array {
  if (payload[0] !== REPAIR_MSG_VERSION) throw new Error('not a V7.1 repair payload');
  const body = payload.slice(1);
  return concatBytes(new Uint8Array([AUTH_REPAIR_VERSION]), body, tagFor(key, transferId, envelopeSha, body));
}

export type VerifiedRepair = { message: RepairMessage; authenticated: boolean } | null;

/**
 * Decode a repair payload for a sender of an encrypted transfer. Returns the message with
 * authenticated = true only if the tag verifies; plain 0x71 messages are returned with
 * authenticated = false (the caller decides what an unauthenticated message may do).
 */
export function verifyRepair(payload: Uint8Array, key: Uint8Array | null, transferId: number, envelopeSha: Uint8Array | null): VerifiedRepair {
  if (payload[0] === REPAIR_MSG_VERSION) {
    const m = decodeRepairMessage(payload);
    return m ? { message: m, authenticated: false } : null;
  }
  if (payload[0] !== AUTH_REPAIR_VERSION || payload.length < 1 + 2 + CONTROL_TAG_BYTES || !key || !envelopeSha) return null;
  const body = payload.slice(1, payload.length - CONTROL_TAG_BYTES);
  const tag = payload.slice(payload.length - CONTROL_TAG_BYTES);
  if (!constantTimeEqual(tag, tagFor(key, transferId, envelopeSha, body))) return null;
  const m = decodeRepairMessage(concatBytes(new Uint8Array([REPAIR_MSG_VERSION]), body));
  return m ? { message: m, authenticated: true } : null;
}

/** May a sender of an encrypted transfer act on this message? */
export function acceptForSealed(v: VerifiedRepair): boolean {
  if (!v) return false;
  if (v.authenticated) return true;
  // Before the receiver has the file description it cannot know the transfer is encrypted
  // (nor which key to use): an unauthenticated "need … + description" is honoured, because
  // the worst a forged one can do is cause one bounded extra pass. A plain DONE never is.
  return v.message.type === 'need' && v.message.noMeta;
}

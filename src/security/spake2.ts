/**
 * SPAKE2 (RFC 9382), ciphersuite SPAKE2-P256-SHA256-HKDF-HMAC, on @noble/curves (audited).
 *
 * Implemented exactly as specified and checked against the RFC's Appendix B test vector
 * (tests/v8security.test.ts). Used only for pairing: two people type the same short code,
 * the devices exchange pA / pB acoustically, and each side learns a key only if the other
 * used the same code. A passive listener learns nothing it can test codes against; an
 * active attacker gets one guess per pairing attempt (and a failed attempt burns the code).
 */
import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, constantTimeEqual, randomBytesSecure } from './bytes';

const P = p256.Point;
type Pt = InstanceType<typeof P>;
const ORDER = P.Fn.ORDER;

/** RFC 9382 §6, P-256. */
export const SPAKE2_M = P.fromHex('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f');
export const SPAKE2_N = P.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49');

function toBig(b: Uint8Array): bigint {
  let x = 0n;
  for (const v of b) x = (x << 8n) | BigInt(v);
  return x;
}

function toBytes32(x: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** 8-byte little-endian length prefix (RFC 9382 §3.3). */
function lenPrefixed(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + b.length);
  let n = b.length;
  for (let i = 0; i < 8; i++) {
    out[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  out.set(b, 8);
  return out;
}

/** A uniform scalar in [1, n-1] from 48 random bytes (negligible bias). */
export function randomScalar(rand: (n: number) => Uint8Array = randomBytesSecure): bigint {
  for (;;) {
    const x = toBig(rand(48)) % ORDER;
    if (x !== 0n) return x;
  }
}

/**
 * w from the pairing code. RFC 9382 leaves this to the application ("w = MHF(pw) mod p").
 * HKDF-SHA256 over the code with an application label, 48 bytes reduced mod n. A memory-hard
 * function would not change the security of a 6-digit code: SPAKE2 already prevents offline
 * guessing, and online guesses are limited to one per pairing attempt.
 */
export function passwordScalar(code: string): bigint {
  const okm = hkdf(sha256, new TextEncoder().encode(code.trim()), new TextEncoder().encode('AFT8 pairing v1'), new TextEncoder().encode('SPAKE2 w'), 48);
  return toBig(okm) % ORDER;
}

export interface Spake2State {
  role: 'A' | 'B';
  idA: Uint8Array;
  idB: Uint8Array;
  w: bigint;
  secret: bigint;
  /** This side's message (pA for A, pB for B), uncompressed SEC1 (65 bytes). */
  message: Uint8Array;
}

export interface Spake2Keys {
  Ke: Uint8Array;
  Ka: Uint8Array;
  KcA: Uint8Array;
  KcB: Uint8Array;
  /** The confirmation MAC this side sends, and the one it expects from the peer. */
  myConfirm: Uint8Array;
  peerConfirm: Uint8Array;
  TT: Uint8Array;
  hashTT: Uint8Array;
}

export function spake2Start(role: 'A' | 'B', w: bigint, idA: Uint8Array, idB: Uint8Array, secret = randomScalar()): Spake2State {
  const X = P.BASE.multiply(secret);
  if (w % ORDER === 0n) throw new Error('invalid SPAKE2 password scalar');
  const blind = (role === 'A' ? SPAKE2_M : SPAKE2_N).multiply(w % ORDER);
  const msg = blind.add(X);
  return { role, idA, idB, w, secret, message: msg.toBytes(false) };
}

/** Decode and validate a peer element (on curve, not the identity). Throws if invalid. */
export function decodeElement(bytes: Uint8Array): Pt {
  const pt = P.fromBytes(bytes);
  pt.assertValidity();
  if (pt.equals(P.ZERO)) throw new Error('invalid SPAKE2 element');
  return pt;
}

export function spake2Finish(s: Spake2State, peerMessage: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Spake2Keys {
  const peer = decodeElement(peerMessage);
  const peerBlind = (s.role === 'A' ? SPAKE2_N : SPAKE2_M).multiply(s.w % ORDER);
  // h = 1 for P-256.
  const K = peer.subtract(peerBlind).multiply(s.secret);
  if (K.equals(P.ZERO)) throw new Error('invalid SPAKE2 shared element');
  const pA = s.role === 'A' ? s.message : peer.toBytes(false);
  const pB = s.role === 'B' ? s.message : peer.toBytes(false);
  const TT = concatBytes(lenPrefixed(s.idA), lenPrefixed(s.idB), lenPrefixed(pA), lenPrefixed(pB), lenPrefixed(K.toBytes(false)), lenPrefixed(toBytes32(s.w)));
  const hashTT = sha256(TT);
  const Ke = hashTT.slice(0, 16);
  const Ka = hashTT.slice(16, 32);
  const kc = hkdf(sha256, Ka, undefined, concatBytes(new TextEncoder().encode('ConfirmationKeys'), aad), 32);
  const KcA = kc.slice(0, 16);
  const KcB = kc.slice(16, 32);
  const cA = hmac(sha256, KcA, TT);
  const cB = hmac(sha256, KcB, TT);
  return { Ke, Ka, KcA, KcB, TT, hashTT, myConfirm: s.role === 'A' ? cA : cB, peerConfirm: s.role === 'A' ? cB : cA };
}

/** Constant-time check of the peer's confirmation MAC. */
export function spake2Verify(keys: Spake2Keys, received: Uint8Array): boolean {
  return constantTimeEqual(keys.peerConfirm, received);
}

/** Compressed (33-byte) form for the acoustic channel; the transcript always uses 65 bytes. */
export function compressElement(uncompressed: Uint8Array): Uint8Array {
  return decodeElement(uncompressed).toBytes(true);
}

export function decompressElement(compressed: Uint8Array): Uint8Array {
  return decodeElement(compressed).toBytes(false);
}

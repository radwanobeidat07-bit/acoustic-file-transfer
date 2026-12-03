/**
 * V4 local device identity.
 *
 * - The **display name** is chosen by the user, validated and length-limited. It is a
 *   label only: names are not unique and not authenticated (anyone can advertise any name).
 * - The **device identifier** is a random, temporary 32-bit value. It is generated when the
 *   link layer starts and rotated at discovery/session boundaries, never derived from
 *   hardware or OS identifiers and never persisted, so it cannot serve as a long-term
 *   acoustic tracking identifier. It is distinct from session ids and transfer ids.
 */
export const MAX_NAME_BYTES = 24;
export const DEFAULT_DEVICE_NAME = 'My device';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

/**
 * Normalise a user-entered display name: strip control/format characters, collapse
 * whitespace, trim, and cut to MAX_NAME_BYTES of UTF-8 on a code-point boundary.
 * Returns the default name when nothing printable remains.
 */
export function sanitizeName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let s = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (bytes + n > MAX_NAME_BYTES) break;
    out += ch;
    bytes += n;
  }
  out = out.trim();
  return out || DEFAULT_DEVICE_NAME;
}

/** Encode a name for the air (already-sanitised names round-trip exactly). */
export function nameBytes(name: string): Uint8Array {
  return enc.encode(sanitizeName(name));
}

/** Decode a name received from the air: untrusted, so re-sanitised. */
export function nameFromBytes(b: Uint8Array): string {
  return sanitizeName(dec.decode(b));
}

/** Random non-zero u32 (0 is reserved for "nobody / broadcast"). */
export function randomDeviceId(random: () => number = cryptoRandom): number {
  for (;;) {
    const v = Math.floor(random() * 0x1_0000_0000) >>> 0;
    if (v !== 0) return v;
  }
}

/** Random u16 nonce (request ids, offer ids). */
export function randomU16(random: () => number = cryptoRandom): number {
  return Math.floor(random() * 0x10000) & 0xffff;
}

export function cryptoRandom(): number {
  const a = new Uint32Array(1);
  globalThis.crypto.getRandomValues(a);
  return a[0] / 0x1_0000_0000;
}

/** Short printable form of an identifier for diagnostics (never shown as a "device serial"). */
export function shortId(id: number): string {
  return (id >>> 0).toString(16).padStart(8, '0');
}

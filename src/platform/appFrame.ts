/**
 * V9 APP frames: the compact, versioned application layer carried by V6 frame type 7.
 *
 * Wire format (bytes after the V6 type byte, before the V6 CRC-32):
 *
 *   kind u8 · flags u8 · src u32 · [dst u32] · [chan u16] · id u32 · [ttl u8 · via u32] · payload
 *
 *   flags bit0 SECURE   payload = nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
 *         bit1 DST      a destination short id follows src (absent = everyone in range)
 *         bit2 CHAN     a logical channel / room id follows (absent = channel 0, direct)
 *         bit3 RELAY    hop budget and the relaying device follow the id (mutable in transit,
 *                       therefore outside the authenticated data)
 *         bits 4–7      reserved: frames with them set are rejected (forward compatibility is
 *                       by new kinds, which older builds ignore)
 *
 * src/dst are 32-bit short ids: the first four bytes of the V8 device id (SHA-256 of the
 * device's public key) when an identity exists, otherwise a random per-install value. They
 * address frames; they authenticate nothing. A SECURE frame is authenticated with the per-pair
 * key from V8 pairing: only the two paired devices can produce or read it.
 *
 * Header overhead: 10 bytes (broadcast, channel 0) to 20 bytes (addressed, channel, relayed),
 * plus 28 bytes when SECURE. The V6 burst adds its own type byte and CRC-32.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const AppKind = {
  Text: 1,
  Ack: 2,
  Hello: 3,
  Receipt: 4,
  Game: 5,
  Range: 6,
  Room: 7,
  Config: 8,
  Read: 9,
  /** V9.2 diagnostic test frame (Developer → diagnostic ladder). Older versions ignore it. */
  Probe: 10,
  /** V9.4 transmit-test frame (Nearby → Fix connection). Older versions ignore it. */
  Diag: 11,
  /** V9.4 return-profile exchange (offer / report / result). Older versions ignore it. */
  Link: 12,
} as const;
export type AppKindValue = (typeof AppKind)[keyof typeof AppKind];
export const APP_KIND_NAMES: Record<number, string> = Object.fromEntries(Object.entries(AppKind).map(([k, v]) => [v, k.toUpperCase()]));

export const APP_FLAG_SECURE = 1;
export const APP_FLAG_DST = 2;
export const APP_FLAG_CHAN = 4;
export const APP_FLAG_RELAY = 8;
const KNOWN_FLAGS = APP_FLAG_SECURE | APP_FLAG_DST | APP_FLAG_CHAN | APP_FLAG_RELAY;

export const AEAD_NONCE = 12;
export const AEAD_TAG = 16;
/** Largest APP payload accepted (bounds allocation on untrusted input; one V6 burst ≤ 2047 bytes). */
export const MAX_APP_PAYLOAD = 1500;
export const BROADCAST = 0;

export interface AppHeader {
  kind: number;
  secure: boolean;
  src: number;
  /** 0 = everyone in range. */
  dst: number;
  /** Logical channel (room / stream); 0 = direct. */
  chan: number;
  id: number;
  relay?: { ttl: number; via: number };
}

export interface AppFrame extends AppHeader {
  payload: Uint8Array;
}

export interface DecodedApp {
  frame: AppFrame;
  /** Header bytes bound into the AEAD (everything before the relay fields). */
  aad: Uint8Array;
}

function u32(b: number[], v: number): void {
  b.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
}

function headerBytes(h: AppHeader): { aad: number[]; relay: number[] } {
  const b: number[] = [h.kind & 255, (h.secure ? APP_FLAG_SECURE : 0) | (h.dst ? APP_FLAG_DST : 0) | (h.chan ? APP_FLAG_CHAN : 0) | (h.relay ? APP_FLAG_RELAY : 0)];
  u32(b, h.src >>> 0);
  if (h.dst) u32(b, h.dst >>> 0);
  if (h.chan) b.push((h.chan >> 8) & 255, h.chan & 255);
  u32(b, h.id >>> 0);
  const relay: number[] = [];
  if (h.relay) {
    relay.push(h.relay.ttl & 255);
    u32(relay, h.relay.via >>> 0);
  }
  return { aad: b, relay };
}

/** Header bytes used as AEAD associated data: independent of the relay fields and the RELAY flag. */
export function appAad(h: AppHeader): Uint8Array {
  const a = new Uint8Array(headerBytes(h).aad);
  a[1] &= ~APP_FLAG_RELAY;
  return a;
}

export function encodeApp(f: AppFrame): Uint8Array {
  if (f.payload.length > MAX_APP_PAYLOAD + AEAD_NONCE + AEAD_TAG) throw new Error('APP payload too large');
  if (!Number.isInteger(f.chan) || f.chan < 0 || f.chan > 0xffff) throw new Error('channel out of range');
  const { aad, relay } = headerBytes(f);
  const out = new Uint8Array(aad.length + relay.length + f.payload.length);
  out.set(aad);
  out.set(relay, aad.length);
  out.set(f.payload, aad.length + relay.length);
  return out;
}

export type AppDecodeResult = ({ ok: true } & DecodedApp) | { ok: false; reason: string };

/** Parse an APP body. Every field is untrusted: lengths and flags are checked before use. */
export function decodeApp(b: Uint8Array): AppDecodeResult {
  let o = 0;
  const need = (n: number) => o + n <= b.length;
  const rd32 = () => {
    const v = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    o += 4;
    return v;
  };
  if (!need(2 + 4 + 4)) return { ok: false, reason: 'APP frame truncated' };
  const kind = b[o++];
  const flags = b[o++];
  if (flags & ~KNOWN_FLAGS) return { ok: false, reason: 'unknown APP flags' };
  if (kind === 0) return { ok: false, reason: 'APP kind 0' };
  const src = rd32();
  let dst = 0, chan = 0;
  if (flags & APP_FLAG_DST) {
    if (!need(4)) return { ok: false, reason: 'APP frame truncated' };
    dst = rd32();
    if (!dst) return { ok: false, reason: 'explicit broadcast destination' };
  }
  if (flags & APP_FLAG_CHAN) {
    if (!need(2)) return { ok: false, reason: 'APP frame truncated' };
    chan = (b[o] << 8) | b[o + 1];
    o += 2;
    if (!chan) return { ok: false, reason: 'explicit channel 0' };
  }
  if (!need(4)) return { ok: false, reason: 'APP frame truncated' };
  const id = rd32();
  const aadEnd = o;
  let relay: AppHeader['relay'];
  if (flags & APP_FLAG_RELAY) {
    if (!need(5)) return { ok: false, reason: 'APP frame truncated' };
    const ttl = b[o++];
    relay = { ttl, via: rd32() };
  }
  const payload = b.slice(o);
  const secure = !!(flags & APP_FLAG_SECURE);
  if (payload.length > MAX_APP_PAYLOAD + (secure ? AEAD_NONCE + AEAD_TAG : 0)) return { ok: false, reason: 'APP payload too large' };
  if (secure && payload.length < AEAD_NONCE + AEAD_TAG) return { ok: false, reason: 'secure APP payload too short' };
  if (!src) return { ok: false, reason: 'APP source 0' };
  const aad = b.slice(0, aadEnd);
  aad[1] &= ~APP_FLAG_RELAY;
  return { ok: true, frame: { kind, secure, src, dst, chan, id, relay, payload }, aad };
}

// ---------------------------------------------------------------- authenticated encryption

const INFO = new TextEncoder().encode('AFT9 app frame v1');
const SALT = new TextEncoder().encode('AFT9');
const keyCache = new Map<string, Promise<CryptoKey>>();

function keyId(k: Uint8Array): string {
  let s = '';
  for (const x of sha256(k).subarray(0, 12)) s += x.toString(16).padStart(2, '0');
  return s;
}

/** AES-256-GCM key for APP frames between one pair: HKDF-SHA-256(pair control key). */
export function appKey(controlKey: Uint8Array): Promise<CryptoKey> {
  const id = keyId(controlKey);
  let k = keyCache.get(id);
  if (!k) {
    const raw = hkdf(sha256, controlKey, SALT, INFO, 32);
    k = crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    keyCache.set(id, k);
  }
  return k;
}

function randomNonce(): Uint8Array {
  const n = new Uint8Array(AEAD_NONCE);
  crypto.getRandomValues(n);
  return n;
}

/**
 * Seal a plaintext payload: random 96-bit nonce per frame (no counter state to lose; the
 * collision bound for random GCM nonces is far beyond the number of acoustic frames a pair
 * can exchange), header bound as associated data.
 */
export async function sealApp(h: AppHeader, plaintext: Uint8Array, controlKey: Uint8Array, nonce = randomNonce()): Promise<AppFrame> {
  const header: AppHeader = { ...h, secure: true };
  const key = await appKey(controlKey);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer>, additionalData: appAad(header) as Uint8Array<ArrayBuffer>, tagLength: 128 }, key, plaintext as Uint8Array<ArrayBuffer>));
  const payload = new Uint8Array(AEAD_NONCE + ct.length);
  payload.set(nonce);
  payload.set(ct, AEAD_NONCE);
  return { ...header, payload };
}

/** Open a SECURE frame; null if authentication fails (wrong key, modified header or payload). */
export async function openApp(d: DecodedApp, controlKey: Uint8Array): Promise<Uint8Array | null> {
  if (!d.frame.secure) return null;
  const p = d.frame.payload;
  try {
    const key = await appKey(controlKey);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: p.slice(0, AEAD_NONCE), additionalData: d.aad as Uint8Array<ArrayBuffer>, tagLength: 128 }, key, p.slice(AEAD_NONCE));
    return new Uint8Array(pt);
  } catch {
    return null;
  }
}

/** Short id of a V8 device id (16 hex characters): its first four bytes. */
export function shortIdOf(deviceId: string): number {
  const v = parseInt(deviceId.slice(0, 8), 16);
  return Number.isFinite(v) && v > 0 ? v >>> 0 : 1;
}

export function formatShortId(id: number): string {
  return (id >>> 0).toString(16).padStart(8, '0').toUpperCase().replace(/(.{4})/, '$1 ');
}

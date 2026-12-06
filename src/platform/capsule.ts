/**
 * V23 acoustic data capsules: a file encoded as a WAV recording that can be stored, copied
 * and played back later; V21 uses the same rendering for broadcasts through existing
 * loudspeakers.
 *
 * Encrypted capsule container (the bytes that get transmitted when a password is set):
 *
 *   "AFTC" · version 1 · PBKDF2 iterations u32 · salt (16) · IV (12) · AES-256-GCM(inner) ‖ tag
 *   inner = nameLen u16 · name (UTF-8) · mimeLen u8 · mime · file bytes
 *
 * Key = PBKDF2-HMAC-SHA-256(password, salt, iterations) — 600 000 iterations by default (the
 * OWASP 2023 recommendation for PBKDF2-SHA-256). The transfer layer's SHA-256 still verifies
 * the container byte for byte; GCM authenticates the content and the password. A wrong
 * password and a modified capsule are indistinguishable by design: both fail authentication.
 *
 * Profiles: 'quiet' = V6 Robust (18.5–20 kHz, DBPSK) — near-ultrasonic, does NOT survive MP3/AAC
 * or most phone/social-media processing; 'speaker' = the V6 modem on the audible 2.25–3.75 kHz
 * band, which ordinary speakers, PA systems and lossy codecs reproduce. Both carry recovery
 * packets (any K of K + R rebuild the file).
 */
import { encodeWav } from '../audio/wav';
import { Q6Plan, renderQ6ToSamples } from '../modem/quiet6/plan';
import { getQ6Profile, Q6_MODES, SPEECH_BAND, type Q6Profile } from '../modem/quiet6/params';

export const CAPSULE_MIME = 'application/x-aft-capsule';
const MAGIC = [0x41, 0x46, 0x54, 0x43]; // "AFTC"
export const CAPSULE_VERSION = 1;
export const DEFAULT_ITERATIONS = 600_000;
const SALT = 16, IV = 12;

export const SPEAKER_PROFILE: Q6Profile = {
  id: 69,
  key: 'q6-speaker',
  name: 'V21 Speaker-compatible · 2.25–3.75 kHz (audible) · DBPSK r1/2',
  band: SPEECH_BAND,
  metaMode: Q6_MODES[0],
  mode: Q6_MODES[0],
  packetSize: 160,
};

export function isCapsule(b: Uint8Array): boolean {
  return b.length > 4 + 1 + 4 + SALT + IV + 16 && MAGIC.every((m, i) => b[i] === m);
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt as Uint8Array<ArrayBuffer>, iterations, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface CapsuleFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export async function sealCapsule(f: CapsuleFile, password: string, iterations = DEFAULT_ITERATIONS): Promise<Uint8Array> {
  if (!password) throw new Error('a password is required');
  const name = new TextEncoder().encode(f.name.slice(0, 200));
  const mime = new TextEncoder().encode((f.mime || 'application/octet-stream').slice(0, 100));
  const inner = new Uint8Array(2 + name.length + 1 + mime.length + f.bytes.length);
  inner[0] = name.length >> 8; inner[1] = name.length & 255;
  inner.set(name, 2);
  inner[2 + name.length] = mime.length;
  inner.set(mime, 3 + name.length);
  inner.set(f.bytes, 3 + name.length + mime.length);
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const key = await deriveKey(password, salt, iterations);
  const header = new Uint8Array(4 + 1 + 4);
  header.set(MAGIC);
  header[4] = CAPSULE_VERSION;
  new DataView(header.buffer).setUint32(5, iterations);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, inner));
  const out = new Uint8Array(header.length + SALT + IV + ct.length);
  out.set(header);
  out.set(salt, header.length);
  out.set(iv, header.length + SALT);
  out.set(ct, header.length + SALT + IV);
  return out;
}

export class CapsuleError extends Error {}

export async function openCapsule(b: Uint8Array, password: string): Promise<CapsuleFile> {
  if (!isCapsule(b)) throw new CapsuleError('not an encrypted capsule');
  if (b[4] !== CAPSULE_VERSION) throw new CapsuleError(`unsupported capsule version ${b[4]}`);
  const header = b.slice(0, 9);
  const iterations = new DataView(header.buffer).getUint32(5);
  if (iterations < 10_000 || iterations > 10_000_000) throw new CapsuleError('implausible key-derivation parameters');
  const salt = b.slice(9, 9 + SALT), iv = b.slice(9 + SALT, 9 + SALT + IV);
  const key = await deriveKey(password, salt, iterations);
  let inner: Uint8Array;
  try {
    inner = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: header }, key, b.slice(9 + SALT + IV)));
  } catch {
    throw new CapsuleError('wrong password, or the capsule was modified');
  }
  const nl = (inner[0] << 8) | inner[1];
  const name = new TextDecoder().decode(inner.slice(2, 2 + nl));
  const ml = inner[2 + nl];
  const mime = new TextDecoder().decode(inner.slice(3 + nl, 3 + nl + ml));
  return { name, mime, bytes: inner.slice(3 + nl + ml) };
}

export type CapsuleProfile = 'quiet' | 'speaker';

export function capsuleQ6Profile(p: CapsuleProfile): Q6Profile {
  return p === 'speaker' ? SPEAKER_PROFILE : getQ6Profile('q6-robust')!;
}

/** Strong one-way protection: recovery packets for ~half the source packets (at least 3). */
export const CAPSULE_PROTECTION = { ratio: 0.5, min: 3, groupMax: 32 };

export async function capsulePlan(f: CapsuleFile, profile: CapsuleProfile, maxFileSize: number): Promise<Q6Plan> {
  return Q6Plan.create(f, { profile: capsuleQ6Profile(profile), maxFileSize, compression: 'auto', protection: CAPSULE_PROTECTION, repeatSingle: 2 });
}

export interface CapsuleRender {
  wav: Uint8Array;
  seconds: number;
  sampleRate: number;
  bursts: number;
}

export function renderCapsule(plan: Q6Plan, amplitude: number, sampleRate = 48000): CapsuleRender {
  const bursts = plan.bursts();
  const samples = renderQ6ToSamples(plan, bursts, sampleRate, amplitude);
  return { wav: encodeWav(samples, sampleRate), seconds: samples.length / sampleRate, sampleRate, bursts: bursts.length };
}

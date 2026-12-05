/**
 * V8 encrypted file envelope: HPKE (RFC 9180) in Auth mode,
 * DHKEM(P-256, HKDF-SHA256) + HKDF-SHA256 + AES-128-GCM, via @hpke/core (Web Crypto).
 *
 * Auth mode: the sender encrypts to the recipient's paired public key AND authenticates with
 * its own paired private key, so only the recipient can decrypt and the recipient knows
 * which trusted device produced the envelope. A fresh ephemeral key per envelope means a
 * fresh key and nonce per file (no nonce reuse is possible). Whole-file AEAD: truncation,
 * reordering, duplication or substitution of any byte makes the tag check fail.
 *
 *   envelope = header ‖ ciphertext
 *   header   = "AFT8S" ‖ version u8 (1) ‖ suite u8 (1) ‖ senderId (8) ‖ recipientId (8) ‖ enc (33)
 *              (enc = the HPKE encapsulated key as a compressed SEC1 point; it is expanded to the
 *              65-byte form RFC 9180 specifies before opening — an encoding choice, not a change to HPKE)
 *   info     = "AFT8 file v1" ‖ senderId ‖ recipientId        aad = header
 *   inner    = flags u8 (bit0 DEFLATE) ‖ createdAt u64 (ms) ‖ nameLen u8 ‖ name ‖ mimeLen u8 ‖
 *              mime (empty = application/octet-stream) ‖ SHA-256 of the original file (32) ‖ data
 *
 * The envelope is what the modem carries; the acoustic layers (FEC, erasure recovery, the
 * transport SHA-256) operate on it unchanged. Visible to a listener: the header (which
 * device ids talk to each other), the envelope length and timing. Protected: filename, type,
 * original hash, size of the original (only the compressed length shows), contents.
 */
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { compressionAvailable, deflateRaw, inflateRawBounded } from '../utils/compression';
import { buf, concatBytes, constantTimeEqual, hex } from './bytes';
import { compressPublicKey, importPublicKey, normalizePublicKey, sha256, type DeviceIdentity, type KeyValueStore, type TrustedDevice } from './identity';

export { SEALED_MIME, sealedMetaName, senderIdFromMetaName } from './names';
const MAGIC = new TextEncoder().encode('AFT8S');
export const ENVELOPE_VERSION = 1;
export const SUITE_P256_SHA256_AES128GCM = 1;
export const HEADER_BYTES = 5 + 1 + 1 + 8 + 8 + 33;
const DEFAULT_MIME = 'application/octet-stream';
const TAG_BYTES = 16;
/** Accepted age of an envelope (its sender clock) and future skew. */
export const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const MAX_SKEW_MS = 24 * 3600 * 1000;

export const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });

export function isSealed(bytes: Uint8Array): boolean {
  return bytes.length > HEADER_BYTES + TAG_BYTES && MAGIC.every((b, i) => bytes[i] === b);
}

function infoFor(senderId: Uint8Array, recipientId: Uint8Array): Uint8Array {
  return concatBytes(new TextEncoder().encode('AFT8 file v1'), senderId, recipientId);
}

function idBytes(id: string): Uint8Array {
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('invalid device id');
  return Uint8Array.from(id.match(/../g)!.map((h) => parseInt(h, 16)));
}

export interface SealInput {
  bytes: Uint8Array;
  name: string;
  mime: string;
  /** Compress before encrypting when it helps (default true where available). */
  compress?: boolean;
  now?: number;
}

export interface SealResult {
  envelope: Uint8Array;
  /** Bytes added by security (header + tag + inner fields), and whether DEFLATE was used. */
  overheadBytes: number;
  compressed: boolean;
  ms: number;
}

export async function sealFile(me: DeviceIdentity, to: TrustedDevice, input: SealInput): Promise<SealResult> {
  const t0 = performance.now();
  const original = input.bytes;
  let data = original;
  let flags = 0;
  if (input.compress !== false && compressionAvailable() && original.length > 64) {
    const c = await deflateRaw(original);
    if (c.length + 8 < original.length) {
      data = c;
      flags |= 1;
    }
  }
  const name = new TextEncoder().encode(input.name.slice(0, 120)).slice(0, 200);
  const mime = new TextEncoder().encode(input.mime === DEFAULT_MIME ? '' : input.mime.slice(0, 100));
  const created = new Uint8Array(8);
  new DataView(created.buffer).setBigUint64(0, BigInt(Math.floor(input.now ?? Date.now())));
  const inner = concatBytes(new Uint8Array([flags]), created, new Uint8Array([name.length]), name, new Uint8Array([mime.length]), mime, await sha256(original), data);
  const sid = idBytes(me.id);
  const rid = idBytes(to.id);
  const sender = await suite.createSenderContext({ recipientPublicKey: await importPublicKey(to.publicKey), senderKey: me.keyPair, info: buf(infoFor(sid, rid)) });
  const enc = compressPublicKey(new Uint8Array(sender.enc));
  const header = concatBytes(MAGIC, new Uint8Array([ENVELOPE_VERSION, SUITE_P256_SHA256_AES128GCM]), sid, rid, enc);
  const ct = new Uint8Array(await sender.seal(buf(inner), buf(header)));
  const envelope = concatBytes(header, ct);
  return { envelope, overheadBytes: envelope.length - data.length, compressed: !!(flags & 1), ms: performance.now() - t0 };
}

export type OpenFailure = 'not-sealed' | 'bad-version' | 'not-for-me' | 'unknown-sender' | 'auth-failed' | 'malformed' | 'hash-mismatch' | 'replay' | 'stale' | 'too-large';

export class OpenError extends Error {
  constructor(readonly reason: OpenFailure, message: string) {
    super(message);
  }
}

export const OPEN_MESSAGES: Record<OpenFailure, string> = {
  'not-sealed': 'This is not an encrypted file envelope.',
  'bad-version': 'The encrypted file uses an unsupported format version.',
  'not-for-me': 'The encrypted file is addressed to another device.',
  'unknown-sender': 'The encrypted file comes from a device this device does not trust. Pair the devices first.',
  'auth-failed': 'Security verification failed: the encrypted file is not authentic (modified, damaged, or not from the claimed sender). Nothing was saved.',
  malformed: 'Security verification failed: the decrypted contents are malformed. Nothing was saved.',
  'hash-mismatch': 'Security verification failed: the decrypted file does not match its SHA-256. Nothing was saved.',
  replay: 'This encrypted file was already received (a replayed recording?). It was not delivered again.',
  stale: 'The encrypted file is too old or dated in the future (possible replay). It was not delivered.',
  'too-large': 'The encrypted file would exceed the size limit when decompressed.',
};

export interface OpenedFile {
  bytes: Uint8Array;
  name: string;
  mime: string;
  sha256: Uint8Array;
  sender: TrustedDevice;
  createdAt: number;
  compressed: boolean;
  payloadBytes: number;
  overheadBytes: number;
  ms: number;
}

/** Bounded replay memory: hashes of envelopes' ephemeral keys (enc), kept MAX_AGE_MS + 1 day. */
export class ReplayGuard {
  constructor(private readonly kv: KeyValueStore, private readonly max = 2000) {}
  private async list(): Promise<Array<{ k: string; t: number }>> {
    return (await this.kv.get<Array<{ k: string; t: number }>>('replay-v1')) ?? [];
  }
  async seen(k: string): Promise<boolean> {
    return (await this.list()).some((e) => e.k === k);
  }
  async add(k: string, now = Date.now()): Promise<void> {
    const keep = (await this.list()).filter((e) => now - e.t < MAX_AGE_MS + 86400000);
    keep.push({ k, t: now });
    await this.kv.put('replay-v1', keep.slice(-this.max));
  }
}

/**
 * Authenticate, decrypt, decompress (bounded) and verify an envelope. Throws OpenError; no
 * plaintext is returned unless every check passed.
 */
export async function openFile(me: DeviceIdentity, trusted: TrustedDevice[], envelope: Uint8Array, replay: ReplayGuard, opts: { maxSize: number; now?: number }): Promise<OpenedFile> {
  const t0 = performance.now();
  const fail = (r: OpenFailure): never => {
    throw new OpenError(r, OPEN_MESSAGES[r]);
  };
  if (!isSealed(envelope)) fail('not-sealed');
  if (envelope[5] !== ENVELOPE_VERSION || envelope[6] !== SUITE_P256_SHA256_AES128GCM) fail('bad-version');
  const sid = envelope.slice(7, 15);
  const rid = envelope.slice(15, 23);
  const enc = envelope.slice(23, HEADER_BYTES);
  if (hex(rid) !== me.id) fail('not-for-me');
  const sender = trusted.find((d) => d.id === hex(sid));
  if (!sender) fail('unknown-sender');
  let encFull: Uint8Array;
  try {
    encFull = normalizePublicKey(enc); // validates the point (compressed encoding is unique per point)
  } catch {
    return fail('auth-failed');
  }
  const replayKey = hex((await sha256(enc)).slice(0, 16));
  if (await replay.seen(replayKey)) fail('replay');
  let inner: Uint8Array;
  try {
    const r = await suite.createRecipientContext({ recipientKey: me.keyPair, enc: buf(encFull), senderPublicKey: await importPublicKey(sender!.publicKey), info: buf(infoFor(sid, rid)) });
    inner = new Uint8Array(await r.open(buf(envelope.slice(HEADER_BYTES)), buf(envelope.slice(0, HEADER_BYTES))));
  } catch {
    return fail('auth-failed');
  }
  // Authenticated from here on; still parse defensively.
  if (inner.length < 1 + 8 + 1 + 1 + 32) fail('malformed');
  const flags = inner[0];
  if (flags & ~1) fail('malformed');
  const createdAt = Number(new DataView(inner.buffer, inner.byteOffset + 1, 8).getBigUint64(0));
  let o = 9;
  const nl = inner[o++];
  if (o + nl + 1 > inner.length) fail('malformed');
  const name = new TextDecoder().decode(inner.slice(o, o + nl));
  o += nl;
  const ml = inner[o++];
  if (o + ml + 32 > inner.length) fail('malformed');
  const mime = ml ? new TextDecoder().decode(inner.slice(o, o + ml)) : DEFAULT_MIME;
  o += ml;
  const hash = inner.slice(o, o + 32);
  o += 32;
  const now = opts.now ?? Date.now();
  if (createdAt < now - MAX_AGE_MS || createdAt > now + MAX_SKEW_MS) fail('stale');
  let data: Uint8Array = inner.slice(o);
  if (flags & 1) {
    try {
      data = await inflateRawBounded(data, opts.maxSize);
    } catch (e) {
      return fail(/exceeds/.test((e as Error).message) ? 'too-large' : 'malformed');
    }
  } else if (data.length > opts.maxSize) fail('too-large');
  if (!constantTimeEqual(await sha256(data), hash)) fail('hash-mismatch');
  await replay.add(replayKey, now);
  return { bytes: data, name, mime, sha256: hash, sender: sender!, createdAt, compressed: !!(flags & 1), payloadBytes: inner.length - o, overheadBytes: envelope.length - (inner.length - o), ms: performance.now() - t0 };
}

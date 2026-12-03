/**
 * META and END payloads. All received metadata is treated as untrusted and validated
 * before any allocation depends on it.
 *
 * META payload (big-endian):
 *   u8   profileId          link profile used by the sender
 *   u32  fileSize           bytes
 *   u32  packetCount        = ceil(fileSize / packetSize)
 *   u16  packetSize         payload bytes per DATA frame (last may be shorter)
 *   32B  sha256             of the original file
 *   u8   nameLength, then UTF-8 filename bytes   (<= MAX_NAME_BYTES)
 *   u8   mimeLength, then ASCII MIME type bytes  (<= MAX_MIME_BYTES)
 *
 * META2 payload (frame type 4, V2 — used only when the payload is compressed):
 *   u8   profileId
 *   u32  payloadSize        transmitted (compressed) bytes; packets cover this
 *   u32  packetCount        = ceil(payloadSize / packetSize)
 *   u16  packetSize
 *   u8   compression        1 = DEFLATE (raw)
 *   u32  originalSize       bytes after decompression (<= receiver limit)
 *   32B  sha256             of the ORIGINAL (uncompressed) file
 *   u8 + name, u8 + mime    as in META
 *
 * END payload:
 *   u32  packetCount
 *   32B  sha256
 */
import { ByteReader, ByteWriter, truncateUtf8, utf8Decode, utf8Encode } from '../utils/bytes';
import { MAX_PAYLOAD } from './frame';
import { Compression } from '../utils/compression';

export const MAX_NAME_BYTES = 200;
export const MAX_MIME_BYTES = 100;
export const MIN_PACKET_SIZE = 16;
export const SHA256_SIZE = 32;
export const DEFAULT_MIME = 'application/octet-stream';

export interface FileMeta {
  profileId: number;
  /** Size of the transmitted payload (what the packets carry). */
  fileSize: number;
  /** Compression applied to the payload (0 = none: payload is the file). */
  compression: number;
  /** Size of the original file (== fileSize when uncompressed). */
  originalSize: number;
  packetCount: number;
  packetSize: number;
  /** SHA-256 of the original file. */
  sha256: Uint8Array;
  name: string;
  mime: string;
}

export interface EndInfo {
  packetCount: number;
  sha256: Uint8Array;
}

const MIME_RE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}$/;

/** Remove path components, control characters and reserved characters from an untrusted filename. */
export function sanitizeFilename(name: string): string {
  let n = name.replace(/[\u0000-\u001f\u007f]/g, '');
  n = n.split(/[\\/]/).pop() ?? '';
  n = n.replace(/[<>:"|?*]/g, '_').trim();
  n = n.replace(/^\.+/, '');
  if (!n) n = 'received.bin';
  return truncateUtf8(n, MAX_NAME_BYTES);
}

export function sanitizeMime(mime: string): string {
  const m = mime.trim().toLowerCase();
  return MIME_RE.test(m) && m.length <= MAX_MIME_BYTES ? m : DEFAULT_MIME;
}

export function packetCountFor(fileSize: number, packetSize: number): number {
  return Math.ceil(fileSize / packetSize);
}

export function encodeMeta(meta: FileMeta): Uint8Array {
  const name = utf8Encode(sanitizeFilename(meta.name));
  const mime = utf8Encode(sanitizeMime(meta.mime));
  if (meta.sha256.length !== SHA256_SIZE) throw new Error('sha256 must be 32 bytes');
  return new ByteWriter(64 + name.length + mime.length)
    .u8(meta.profileId)
    .u32(meta.fileSize)
    .u32(meta.packetCount)
    .u16(meta.packetSize)
    .bytes(meta.sha256)
    .u8(name.length)
    .bytes(name)
    .u8(mime.length)
    .bytes(mime)
    .finish();
}

export type MetaResult = { ok: true; meta: FileMeta } | { ok: false; reason: string };

export interface MetaLimits {
  maxFileSize: number;
}

export function decodeMeta(payload: Uint8Array, limits: MetaLimits): MetaResult {
  try {
    const r = new ByteReader(payload);
    const profileId = r.u8();
    const fileSize = r.u32();
    const packetCount = r.u32();
    const packetSize = r.u16();
    const sha = r.bytes(SHA256_SIZE);
    const nameLen = r.u8();
    if (nameLen > MAX_NAME_BYTES) return { ok: false, reason: 'filename too long' };
    const nameBytes = r.bytes(nameLen);
    const mimeLen = r.u8();
    if (mimeLen > MAX_MIME_BYTES) return { ok: false, reason: 'MIME type too long' };
    const mimeBytes = r.bytes(mimeLen);
    if (r.remaining !== 0) return { ok: false, reason: 'trailing bytes in META' };

    if (fileSize > limits.maxFileSize) {
      return { ok: false, reason: `file size ${fileSize} exceeds receiver limit ${limits.maxFileSize}` };
    }
    if (packetSize < MIN_PACKET_SIZE || packetSize > MAX_PAYLOAD) return { ok: false, reason: `invalid packet size ${packetSize}` };
    if (packetCount !== packetCountFor(fileSize, packetSize)) return { ok: false, reason: 'packet count inconsistent with file size' };

    let name: string;
    let mime: string;
    try {
      name = sanitizeFilename(utf8Decode(nameBytes));
      mime = sanitizeMime(utf8Decode(mimeBytes));
    } catch {
      return { ok: false, reason: 'malformed UTF-8 in metadata' };
    }
    return { ok: true, meta: { profileId, fileSize, compression: Compression.None, originalSize: fileSize, packetCount, packetSize, sha256: sha, name, mime } };
  } catch (e) {
    return { ok: false, reason: `malformed META: ${(e as Error).message}` };
  }
}

export function encodeEnd(info: EndInfo): Uint8Array {
  return new ByteWriter(36).u32(info.packetCount).bytes(info.sha256).finish();
}

export function decodeEnd(payload: Uint8Array): { ok: true; info: EndInfo } | { ok: false; reason: string } {
  if (payload.length !== 4 + SHA256_SIZE) return { ok: false, reason: 'END payload has wrong length' };
  const r = new ByteReader(payload);
  return { ok: true, info: { packetCount: r.u32(), sha256: r.bytes(SHA256_SIZE) } };
}

export function encodeMeta2(meta: FileMeta): Uint8Array {
  const name = utf8Encode(sanitizeFilename(meta.name));
  const mime = utf8Encode(sanitizeMime(meta.mime));
  if (meta.sha256.length !== SHA256_SIZE) throw new Error('sha256 must be 32 bytes');
  return new ByteWriter(72 + name.length + mime.length)
    .u8(meta.profileId)
    .u32(meta.fileSize)
    .u32(meta.packetCount)
    .u16(meta.packetSize)
    .u8(meta.compression)
    .u32(meta.originalSize)
    .bytes(meta.sha256)
    .u8(name.length)
    .bytes(name)
    .u8(mime.length)
    .bytes(mime)
    .finish();
}

export function decodeMeta2(payload: Uint8Array, limits: MetaLimits): MetaResult {
  try {
    const r = new ByteReader(payload);
    const profileId = r.u8();
    const fileSize = r.u32();
    const packetCount = r.u32();
    const packetSize = r.u16();
    const compression = r.u8();
    const originalSize = r.u32();
    const sha = r.bytes(SHA256_SIZE);
    const nameLen = r.u8();
    if (nameLen > MAX_NAME_BYTES) return { ok: false, reason: 'filename too long' };
    const nameBytes = r.bytes(nameLen);
    const mimeLen = r.u8();
    if (mimeLen > MAX_MIME_BYTES) return { ok: false, reason: 'MIME type too long' };
    const mimeBytes = r.bytes(mimeLen);
    if (r.remaining !== 0) return { ok: false, reason: 'trailing bytes in META2' };
    if (compression !== Compression.DeflateRaw) return { ok: false, reason: `unsupported compression method ${compression}` };
    if (originalSize > limits.maxFileSize) return { ok: false, reason: `file size ${originalSize} exceeds receiver limit ${limits.maxFileSize}` };
    if (fileSize > limits.maxFileSize) return { ok: false, reason: 'compressed payload exceeds receiver limit' };
    if (packetSize < MIN_PACKET_SIZE || packetSize > MAX_PAYLOAD) return { ok: false, reason: `invalid packet size ${packetSize}` };
    if (packetCount !== packetCountFor(fileSize, packetSize)) return { ok: false, reason: 'packet count inconsistent with payload size' };
    let name: string;
    let mime: string;
    try {
      name = sanitizeFilename(utf8Decode(nameBytes));
      mime = sanitizeMime(utf8Decode(mimeBytes));
    } catch {
      return { ok: false, reason: 'malformed UTF-8 in metadata' };
    }
    return { ok: true, meta: { profileId, fileSize, compression, originalSize, packetCount, packetSize, sha256: sha, name, mime } };
  } catch (e) {
    return { ok: false, reason: `malformed META2: ${(e as Error).message}` };
  }
}

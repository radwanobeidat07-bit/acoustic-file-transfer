/**
 * Safe preview classification for received files.
 *
 * The type is determined from the file's own bytes (magic numbers / UTF-8 validity),
 * never from the sender-supplied MIME type or filename, so a received file cannot
 * talk the receiver into rendering it as something more dangerous. Every preview kind
 * maps to an inert presentation:
 *   image -> <img>   (SVG scripts never execute inside <img>)
 *   audio -> <audio>, video -> <video>
 *   pdf   -> browser's built-in PDF viewer, only on explicit request
 *   text  -> escaped text in <pre> (HTML/JS/etc. are shown as source, never rendered)
 *   binary-> hex dump
 */

export type PreviewKind = 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'binary' | 'empty';

export interface PreviewInfo {
  kind: PreviewKind;
  /** MIME type used for the preview Blob, derived from content only. */
  mime: string;
  /** Human-readable detected format. */
  format: string;
}

/** Maximum characters of text shown in a text preview. */
export const TEXT_PREVIEW_LIMIT = 64 * 1024;
/** Bytes shown in a hex dump. */
export const HEX_PREVIEW_LIMIT = 512;

const ascii = (b: Uint8Array, off: number, s: string) => {
  if (b.length < off + s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[off + i] !== s.charCodeAt(i)) return false;
  return true;
};
const bytes = (b: Uint8Array, off: number, sig: number[]) => b.length >= off + sig.length && sig.every((v, i) => b[off + i] === v);

/** Decode as strict UTF-8 if the content looks like text (few control characters). */
export function asText(b: Uint8Array): string | null {
  const sample = b.subarray(0, Math.min(b.length, 1 << 20));
  let s: string;
  try {
    // Allow a code point split at the sample boundary.
    s = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.length < b.length });
  } catch {
    return null;
  }
  let control = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return null;
    if (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12) control++;
  }
  return control <= s.length * 0.01 ? s : null;
}

export function classify(b: Uint8Array): PreviewInfo {
  if (b.length === 0) return { kind: 'empty', mime: 'application/octet-stream', format: 'empty file' };
  // Images
  if (bytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'image', mime: 'image/png', format: 'PNG image' };
  if (bytes(b, 0, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg', format: 'JPEG image' };
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return { kind: 'image', mime: 'image/gif', format: 'GIF image' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return { kind: 'image', mime: 'image/webp', format: 'WebP image' };
  if (ascii(b, 0, 'BM') && b.length > 26) return { kind: 'image', mime: 'image/bmp', format: 'BMP image' };
  if (bytes(b, 0, [0x00, 0x00, 0x01, 0x00])) return { kind: 'image', mime: 'image/x-icon', format: 'ICO image' };
  if (ascii(b, 4, 'ftyp') && /^(avif|avis)/.test(String.fromCharCode(...b.subarray(8, 12)))) {
    return { kind: 'image', mime: 'image/avif', format: 'AVIF image' };
  }
  // Documents
  if (ascii(b, 0, '%PDF-')) return { kind: 'pdf', mime: 'application/pdf', format: 'PDF document' };
  // Audio
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return { kind: 'audio', mime: 'audio/wav', format: 'WAV audio' };
  const mpegSync =
    b.length > 4 &&
    b[0] === 0xff &&
    (b[1] & 0xe0) === 0xe0 &&
    ((b[1] >> 3) & 3) !== 1 && // version not reserved
    (((b[1] >> 1) & 3) === 1 || ((b[1] >> 1) & 3) === 2) && // Layer III or II (Layer I is rare and collides with the UTF-16 BOM)
    b[2] >> 4 !== 15 && // bitrate index valid
    ((b[2] >> 2) & 3) !== 3; // sample-rate index valid
  if (ascii(b, 0, 'ID3') || mpegSync) return { kind: 'audio', mime: 'audio/mpeg', format: 'MP3 audio' };
  if (ascii(b, 0, 'fLaC')) return { kind: 'audio', mime: 'audio/flac', format: 'FLAC audio' };
  if (ascii(b, 0, 'OggS')) return { kind: 'audio', mime: 'audio/ogg', format: 'Ogg audio' };
  // MP4 family
  if (ascii(b, 4, 'ftyp')) {
    const brand = String.fromCharCode(...b.subarray(8, 12));
    if (brand.startsWith('M4A') || brand.startsWith('M4B')) return { kind: 'audio', mime: 'audio/mp4', format: 'M4A audio' };
    if (brand === 'qt  ') return { kind: 'video', mime: 'video/quicktime', format: 'QuickTime video' };
    return { kind: 'video', mime: 'video/mp4', format: 'MP4 video' };
  }
  if (bytes(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) return { kind: 'video', mime: 'video/webm', format: 'WebM/Matroska video' };
  // Text (including SVG/HTML, which are deliberately shown as source)
  const text = asText(b);
  if (text !== null) {
    const head = text.slice(0, 1024).trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return { kind: 'image', mime: 'image/svg+xml', format: 'SVG image (shown as an inert image)' };
    }
    return { kind: 'text', mime: 'text/plain', format: 'text' };
  }
  return { kind: 'binary', mime: 'application/octet-stream', format: 'binary data' };
}

/** Classic 16-bytes-per-line hex dump with an ASCII column. */
export function hexDump(b: Uint8Array, limit = HEX_PREVIEW_LIMIT): string {
  const n = Math.min(b.length, limit);
  const lines: string[] = [];
  for (let off = 0; off < n; off += 16) {
    const row = b.subarray(off, Math.min(n, off + 16));
    const hex = Array.from(row, (v) => v.toString(16).padStart(2, '0')).join(' ');
    const chars = Array.from(row, (v) => (v >= 32 && v < 127 ? String.fromCharCode(v) : '.')).join('');
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${chars}`);
  }
  if (b.length > n) lines.push(`… ${b.length - n} more bytes`);
  return lines.join('\n');
}

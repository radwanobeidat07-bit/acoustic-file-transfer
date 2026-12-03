/**
 * Optional lossless compression using the platform's DEFLATE implementation
 * (CompressionStream / DecompressionStream, "deflate-raw"): available in current
 * Chrome, Edge, Firefox, Safari and Node ≥ 18, with no added dependency.
 */

export const Compression = {
  None: 0,
  DeflateRaw: 1,
} as const;
export type CompressionMethod = (typeof Compression)[keyof typeof Compression];

export function compressionName(m: number): string {
  return m === Compression.DeflateRaw ? 'DEFLATE' : m === Compression.None ? 'none' : `unknown(${m})`;
}

export function compressionAvailable(): boolean {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
}

async function pump(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`decompressed data exceeds the advertised size (${maxBytes} bytes)`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes.slice());
      c.close();
    },
  });
}

export async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  return pump(streamOf(bytes).pipeThrough(new CompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>), Number.MAX_SAFE_INTEGER);
}

/**
 * Bounded decompression: aborts as soon as output exceeds `maxBytes`, so a malicious
 * or corrupted stream cannot exhaust memory ("zip bomb"). Throws on malformed input.
 */
export async function inflateRawBounded(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  return pump(streamOf(bytes).pipeThrough(new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>), maxBytes);
}

export interface CompressionDecision {
  method: CompressionMethod;
  payload: Uint8Array;
  ms: number;
  /** Why compression was or was not used (for diagnostics). */
  reason?: string;
}

/**
 * Content signatures of formats that are already entropy-coded. Detected from bytes,
 * never from the file name. (PDF is deliberately absent: many PDFs still compress.)
 */
const COMPRESSED_SIGNATURES: Array<[string, number[], number?]> = [
  ['JPEG', [0xff, 0xd8, 0xff]],
  ['PNG', [0x89, 0x50, 0x4e, 0x47]],
  ['GIF', [0x47, 0x49, 0x46, 0x38]],
  ['ZIP/Office/EPUB', [0x50, 0x4b, 0x03, 0x04]],
  ['gzip', [0x1f, 0x8b]],
  ['7-Zip', [0x37, 0x7a, 0xbc, 0xaf]],
  ['RAR', [0x52, 0x61, 0x72, 0x21]],
  ['xz', [0xfd, 0x37, 0x7a, 0x58]],
  ['bzip2', [0x42, 0x5a, 0x68]],
  ['zstd', [0x28, 0xb5, 0x2f, 0xfd]],
  ['MP3', [0x49, 0x44, 0x33]],
  ['Ogg', [0x4f, 0x67, 0x67, 0x53]],
  ['FLAC', [0x66, 0x4c, 0x61, 0x43]],
  ['WebM/MKV', [0x1a, 0x45, 0xdf, 0xa3]],
  ['MP4/MOV/HEIC/AVIF', [0x66, 0x74, 0x79, 0x70], 4],
  ['WebP', [0x57, 0x45, 0x42, 0x50], 8],
];

export function compressedFormat(b: Uint8Array): string | null {
  for (const [name, sig, off = 0] of COMPRESSED_SIGNATURES) {
    if (b.length >= off + sig.length && sig.every((v, i) => b[off + i] === v)) return name;
  }
  return null;
}

/**
 * Compress only when it pays: the compressed payload must be at least 3 % and 64 bytes
 * smaller than the original (META2 costs ~5 extra bytes; savings must cover framing
 * granularity too). Already-compressed formats simply fail this test after one pass.
 */
export async function chooseCompression(original: Uint8Array, mode: 'auto' | 'off'): Promise<CompressionDecision> {
  const t0 = performance.now();
  const none = (reason: string): CompressionDecision => ({ method: Compression.None, payload: original, ms: performance.now() - t0, reason });
  if (mode === 'off') return none('disabled');
  if (original.length < 128) return none('too small to benefit');
  if (!compressionAvailable()) return none('not supported by this browser');
  const fmt = compressedFormat(original);
  if (fmt) return none(`already compressed (${fmt} signature)`);
  // Large inputs: judge on a bounded sample before spending time on the whole file.
  if (original.length > 256 * 1024) {
    const sample = await deflateRaw(original.subarray(0, 64 * 1024));
    if (sample.length > 64 * 1024 * 0.95) return none('sample of the first 64 KiB did not compress');
  }
  const c = await deflateRaw(original);
  const ms = performance.now() - t0;
  if (c.length <= original.length * 0.97 && original.length - c.length >= 64) return { method: Compression.DeflateRaw, payload: c, ms, reason: `DEFLATE saves ${Math.round((1 - c.length / original.length) * 100)}%` };
  return { method: Compression.None, payload: original, ms, reason: 'compressed size not meaningfully smaller' };
}

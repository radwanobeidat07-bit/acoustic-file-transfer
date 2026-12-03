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
}

/**
 * Compress only when it pays: the compressed payload must be at least 3 % and 64 bytes
 * smaller than the original (META2 costs ~5 extra bytes; savings must cover framing
 * granularity too). Already-compressed formats simply fail this test after one pass.
 */
export async function chooseCompression(original: Uint8Array, mode: 'auto' | 'off'): Promise<CompressionDecision> {
  const t0 = performance.now();
  if (mode === 'off' || original.length < 128 || !compressionAvailable()) return { method: Compression.None, payload: original, ms: 0 };
  const c = await deflateRaw(original);
  const ms = performance.now() - t0;
  if (c.length <= original.length * 0.97 && original.length - c.length >= 64) return { method: Compression.DeflateRaw, payload: c, ms };
  return { method: Compression.None, payload: original, ms };
}

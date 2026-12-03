/** SHA-256 via Web Crypto (available in browsers' secure contexts, workers and Node >= 19). */
export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto (crypto.subtle) is unavailable. Open the app over HTTPS or on localhost.');
  }
  // Copy into a fresh ArrayBuffer so views over shared/offset buffers are handled uniformly.
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const digest = await subtle.digest('SHA-256', copy.buffer);
  return new Uint8Array(digest);
}

/** Cryptographically random 32-bit transfer identifier (never 0). */
export function randomTransferId(): number {
  const a = new Uint32Array(1);
  do globalThis.crypto.getRandomValues(a);
  while (a[0] === 0);
  return a[0];
}

/** Deterministic PRNG (mulberry32) for tests and reproducible signals. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

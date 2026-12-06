/**
 * V19 delta synchronisation (rsync principle, A. Tridgell & P. Mackerras, "The rsync
 * algorithm", 1996): the device holding the OLD version sends a compact manifest of block
 * signatures; the device holding the NEW version answers with a delta made of
 * "copy block i of your file" and literal bytes; the old-version device rebuilds the new file
 * and verifies its SHA-256. If the delta is not smaller than the plain file, the normal
 * transfer is used instead.
 *
 * Manifest (application/x-aft-manifest):
 *   "AFTM" · v1 · blockSize u32 · baseSize u32 · base SHA-256 (32) · count u32 ·
 *   per block: weak u32 (Adler-32-style rolling checksum) · strong (8 bytes of SHA-256)
 *
 * Delta (application/x-aft-delta):
 *   "AFTD" · v1 · blockSize u32 · base SHA-256 (32) · target size u32 · target SHA-256 (32) ·
 *   ops: 0x01 copy (start u32, count u16)  |  0x02 literal (len u32, bytes)
 *
 * The base hash binds a delta to one exact base file: applying it to a different file fails
 * before anything is written, and the final SHA-256 must match the target hash.
 */
import { sha256 } from '@noble/hashes/sha2.js';

export const MANIFEST_MIME = 'application/x-aft-manifest';
export const DELTA_MIME = 'application/x-aft-delta';
const M_MAGIC = [0x41, 0x46, 0x54, 0x4d];
const D_MAGIC = [0x41, 0x46, 0x54, 0x44];
const STRONG = 8;
const MOD = 65521;

export function chooseBlockSize(size: number): number {
  // ~ sqrt(size) bounded to [128, 4096], power of two.
  const target = Math.max(128, Math.min(4096, Math.sqrt(size)));
  let b = 128;
  while (b * 2 <= target) b *= 2;
  return b;
}

function weak(data: Uint8Array, start: number, len: number): { a: number; b: number } {
  let a = 1, b = 0;
  for (let i = 0; i < len; i++) {
    a = (a + data[start + i]) % MOD;
    b = (b + a) % MOD;
  }
  return { a, b };
}
const pack = (a: number, b: number) => ((b << 16) | a) >>> 0;

function strong(data: Uint8Array, start: number, len: number): Uint8Array {
  return sha256(data.subarray(start, start + len)).slice(0, STRONG);
}

export interface Manifest {
  blockSize: number;
  baseSize: number;
  baseHash: Uint8Array;
  blocks: Array<{ weak: number; strong: Uint8Array }>;
}

export function buildManifest(base: Uint8Array, blockSize = chooseBlockSize(base.length)): Manifest {
  const blocks: Manifest['blocks'] = [];
  for (let o = 0; o < base.length; o += blockSize) {
    const len = Math.min(blockSize, base.length - o);
    const w = weak(base, o, len);
    blocks.push({ weak: pack(w.a, w.b), strong: strong(base, o, len) });
  }
  return { blockSize, baseSize: base.length, baseHash: sha256(base), blocks };
}

class W {
  b: number[] = [];
  u8(v: number) { this.b.push(v & 255); }
  u16(v: number) { this.b.push((v >> 8) & 255, v & 255); }
  u32(v: number) { this.u16((v >>> 16) & 0xffff); this.u16(v & 0xffff); }
  bytes(a: Uint8Array) { for (const x of a) this.b.push(x); }
  done() { return new Uint8Array(this.b); }
}

function reader(b: Uint8Array) {
  let o = 0;
  const need = (n: number) => { if (o + n > b.length) throw new Error('truncated'); };
  return {
    u8: () => { need(1); return b[o++]; },
    u16: () => { need(2); const v = (b[o] << 8) | b[o + 1]; o += 2; return v; },
    u32: () => { need(4); const v = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; o += 4; return v; },
    bytes: (n: number) => { need(n); const v = b.subarray(o, o + n); o += n; return v; },
    get end() { return o >= b.length; },
  };
}

export function encodeManifest(m: Manifest): Uint8Array {
  const w = new W();
  w.bytes(new Uint8Array(M_MAGIC)); w.u8(1); w.u32(m.blockSize); w.u32(m.baseSize); w.bytes(m.baseHash); w.u32(m.blocks.length);
  for (const b of m.blocks) { w.u32(b.weak); w.bytes(b.strong); }
  return w.done();
}

export function decodeManifest(b: Uint8Array): Manifest | null {
  try {
    if (!M_MAGIC.every((x, i) => b[i] === x) || b[4] !== 1) return null;
    const r = reader(b.subarray(5));
    const blockSize = r.u32(), baseSize = r.u32(), baseHash = r.bytes(32).slice(), count = r.u32();
    if (blockSize < 16 || blockSize > 1 << 20 || count !== Math.ceil(baseSize / blockSize) || count > 1 << 20) return null;
    const blocks: Manifest['blocks'] = [];
    for (let i = 0; i < count; i++) blocks.push({ weak: r.u32(), strong: r.bytes(STRONG).slice() });
    return r.end ? { blockSize, baseSize, baseHash, blocks } : null;
  } catch {
    return null;
  }
}

export function isManifest(b: Uint8Array): boolean {
  return M_MAGIC.every((x, i) => b[i] === x);
}
export function isDelta(b: Uint8Array): boolean {
  return D_MAGIC.every((x, i) => b[i] === x);
}

/** Compute the delta that turns the manifest's base into `target`. */
export function buildDelta(m: Manifest, target: Uint8Array): Uint8Array {
  const bs = m.blockSize;
  const byWeak = new Map<number, number[]>();
  m.blocks.forEach((b, i) => {
    // Only full-size blocks participate in rolling matches (the short tail block is matched exactly below).
    const len = Math.min(bs, m.baseSize - i * bs);
    if (len !== bs) return;
    const l = byWeak.get(b.weak);
    if (l) l.push(i); else byWeak.set(b.weak, [i]);
  });
  const w = new W();
  w.bytes(new Uint8Array(D_MAGIC)); w.u8(1); w.u32(bs); w.bytes(m.baseHash); w.u32(target.length); w.bytes(sha256(target));
  const ops: Array<{ copy: number } | { lit: [number, number] }> = [];
  let litStart = 0;
  let i = 0;
  let a = 0, b = 0;
  const fresh = (pos: number) => { const r = weak(target, pos, bs); a = r.a; b = r.b; };
  if (target.length >= bs) fresh(0);
  while (i + bs <= target.length) {
    const cands = byWeak.get(pack(a, b));
    let hit = -1;
    if (cands) {
      const s = strong(target, i, bs);
      for (const c of cands) if (equal(m.blocks[c].strong, s)) { hit = c; break; }
    }
    if (hit >= 0) {
      if (litStart < i) ops.push({ lit: [litStart, i] });
      ops.push({ copy: hit });
      i += bs;
      litStart = i;
      if (i + bs <= target.length) fresh(i);
      continue;
    }
    // Roll one byte.
    const out = target[i], inn = target[i + bs];
    i++;
    if (i + bs > target.length) break;
    a = (a - out + inn + MOD * 2) % MOD;
    b = (b - bs * out + a - 1 + MOD * bs * 2) % MOD;
  }
  // Tail: exact match against the base's short last block, else literal.
  const tailBlock = m.blocks.length - 1;
  const tailLen = m.baseSize - tailBlock * bs;
  if (tailBlock >= 0 && tailLen > 0 && tailLen < bs && target.length - litStart >= tailLen) {
    const end = target.length;
    const s = strong(target, end - tailLen, tailLen);
    if (equal(m.blocks[tailBlock].strong, s) && end - tailLen >= litStart) {
      if (litStart < end - tailLen) ops.push({ lit: [litStart, end - tailLen] });
      ops.push({ copy: tailBlock });
      litStart = end;
    }
  }
  if (litStart < target.length) ops.push({ lit: [litStart, target.length] });
  // Encode, merging consecutive copies into runs.
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if ('copy' in op) {
      let run = 1;
      while (k + run < ops.length && 'copy' in ops[k + run] && (ops[k + run] as { copy: number }).copy === op.copy + run && run < 0xffff) run++;
      w.u8(1); w.u32(op.copy); w.u16(run);
      k += run - 1;
    } else {
      const [s, e] = op.lit;
      w.u8(2); w.u32(e - s); w.bytes(target.subarray(s, e));
    }
  }
  return w.done();
}

export class DeltaError extends Error {}

/** Apply a delta to `base`; throws unless the base hash and the final SHA-256 both match. */
export function applyDelta(base: Uint8Array, delta: Uint8Array, maxSize = 64 << 20): Uint8Array {
  if (!isDelta(delta) || delta[4] !== 1) throw new DeltaError('not a delta');
  const r = reader(delta.subarray(5));
  const bs = r.u32();
  const baseHash = r.bytes(32);
  if (!equal(baseHash, sha256(base))) throw new DeltaError('this delta was made for a different version of the file');
  const size = r.u32();
  const targetHash = r.bytes(32).slice();
  if (size > maxSize) throw new DeltaError('target too large');
  const out = new Uint8Array(size);
  let o = 0;
  try {
    while (!r.end) {
      const op = r.u8();
      if (op === 1) {
        const start = r.u32(), count = r.u16();
        const from = start * bs, to = Math.min(base.length, (start + count) * bs);
        if (from >= base.length || o + (to - from) > size) throw new DeltaError('copy out of range');
        out.set(base.subarray(from, to), o);
        o += to - from;
      } else if (op === 2) {
        const len = r.u32();
        if (o + len > size) throw new DeltaError('literal out of range');
        out.set(r.bytes(len), o);
        o += len;
      } else throw new DeltaError('unknown delta operation');
    }
  } catch (e) {
    throw e instanceof DeltaError ? e : new DeltaError('truncated delta');
  }
  if (o !== size || !equal(sha256(out), targetHash)) throw new DeltaError('rebuilt file does not match the target SHA-256');
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

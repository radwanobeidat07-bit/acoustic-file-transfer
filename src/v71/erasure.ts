/**
 * V7.1 packet-level erasure code: systematic Cauchy Reed–Solomon over GF(2^8).
 *
 * A file's N source packets (each padded with zeros to the packet size L) are split
 * into G interleaved groups: packet p belongs to group p mod G at position ⌊p / G⌋, so
 * a run of consecutive lost packets is spread over several groups. Group g has
 * K_g = ⌈(N − g) / G⌉ source packets.
 *
 * Repair packet r of a group is the GF(2^8) linear combination
 *
 *     R_r = Σ_j  C[r][j] · S_j        with  C[r][j] = 1 / (x_r ⊕ y_j),
 *     x_r = 128 + r,  y_j = j   (so x_r ≠ y_j for every r < 128, j < 128).
 *
 * Every square submatrix of a Cauchy matrix is non-singular, so the code is MDS:
 * **any K_g distinct packets of a group (source or repair, in any mix) rebuild all K_g
 * source packets**. m missing source packets need exactly m repair packets — no more,
 * and fewer can never be enough. Repair indices are unbounded in use (a sender can always
 * produce a repair packet that was never sent before) up to MAX_REPAIR per group.
 *
 * Pure, deterministic, allocation-light; no dependency on the modem.
 */

/** Largest group (source packets) and number of distinct repair rows per group. */
export const MAX_GROUP = 128;
export const MAX_REPAIR = 128;

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

export function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

export function gfInv(a: number): number {
  if (a === 0) throw new Error('GF(256): inverse of 0');
  return EXP[255 - LOG[a]];
}

/** Row of the multiplication table for a constant (dst ^= c · src is then a lookup). */
const MUL_ROWS: Uint8Array[] = [];
function mulRow(c: number): Uint8Array {
  let row = MUL_ROWS[c];
  if (!row) {
    row = new Uint8Array(256);
    for (let v = 0; v < 256; v++) row[v] = gfMul(c, v);
    MUL_ROWS[c] = row;
  }
  return row;
}

/** dst ^= c · src (src may be shorter than dst: missing bytes are zero padding). */
function addScaled(dst: Uint8Array, src: Uint8Array, c: number): void {
  if (c === 0) return;
  const n = Math.min(dst.length, src.length);
  if (c === 1) {
    for (let i = 0; i < n; i++) dst[i] ^= src[i];
    return;
  }
  const row = mulRow(c);
  for (let i = 0; i < n; i++) dst[i] ^= row[src[i]];
}

function scaleInPlace(v: Uint8Array, c: number): void {
  if (c === 1) return;
  const row = mulRow(c);
  for (let i = 0; i < v.length; i++) v[i] = row[v[i]];
}

/** Cauchy coefficient of source position j in repair row r. */
export function coefficient(r: number, j: number): number {
  if (!(r >= 0 && r < MAX_REPAIR && j >= 0 && j < MAX_GROUP)) throw new RangeError(`coefficient(${r}, ${j}) out of range`);
  return gfInv((128 + r) ^ j);
}

// ------------------------------------------------------------------ layout

export interface GroupLayout {
  /** Source packets of the file. */
  n: number;
  /** Interleaved groups. */
  G: number;
}

/** Groups needed so that no group exceeds `maxK` source packets. */
export function layoutFor(n: number, maxK: number): GroupLayout {
  if (!(n >= 1)) throw new RangeError('layout needs at least one source packet');
  const k = Math.max(1, Math.min(MAX_GROUP, Math.floor(maxK)));
  return { n, G: Math.min(n, Math.ceil(n / k)) };
}

export function groupSize(l: GroupLayout, g: number): number {
  return g < 0 || g >= l.G ? 0 : Math.ceil((l.n - g) / l.G);
}

/** Packet index of position j of group g. */
export function member(l: GroupLayout, g: number, j: number): number {
  return g + j * l.G;
}

export function groupOf(l: GroupLayout, p: number): { g: number; j: number } {
  return { g: p % l.G, j: Math.floor(p / l.G) };
}

/** A layout received from the air is usable (bounded, consistent). */
export function validLayout(l: GroupLayout): boolean {
  return Number.isInteger(l.n) && Number.isInteger(l.G) && l.n >= 1 && l.G >= 1 && l.G <= l.n && l.G <= 255 && groupSize(l, 0) <= MAX_GROUP;
}

// ------------------------------------------------------------------ encode / decode

/**
 * Repair packet r of a group. `sources[j]` is source position j (shorter packets are
 * zero-padded to `length`, which is the packet size).
 */
export function encodeRepair(sources: Uint8Array[], r: number, length: number): Uint8Array {
  if (sources.length < 1 || sources.length > MAX_GROUP) throw new RangeError(`group of ${sources.length} packets`);
  const out = new Uint8Array(length);
  for (let j = 0; j < sources.length; j++) addScaled(out, sources[j], coefficient(r, j));
  return out;
}

/**
 * Rebuild the missing source packets of one group of K packets of length L.
 *
 * `have` maps source position → payload (possibly shorter than L: zero padding);
 * `repairs` maps repair index → payload (length L). Returns the rebuilt positions
 * (each of length L, padding included), an empty map if nothing is missing, or null
 * when the information held is insufficient (fewer repair packets than missing sources).
 * Never guesses: the result is the unique solution of a non-singular system.
 */
export function recoverGroup(K: number, L: number, have: Map<number, Uint8Array>, repairs: Map<number, Uint8Array>): Map<number, Uint8Array> | null {
  const missing: number[] = [];
  for (let j = 0; j < K; j++) if (!have.has(j)) missing.push(j);
  const out = new Map<number, Uint8Array>();
  if (!missing.length) return out;
  const rows = [...repairs.keys()].filter((r) => r >= 0 && r < MAX_REPAIR).sort((a, b) => a - b).slice(0, missing.length);
  if (rows.length < missing.length) return null;
  const m = missing.length;
  // Right-hand sides: repair minus the contribution of the known sources.
  const rhs: Uint8Array[] = rows.map((r) => {
    const v = new Uint8Array(L);
    v.set(repairs.get(r)!.subarray(0, L));
    for (const [j, s] of have) if (j < K) addScaled(v, s, coefficient(r, j));
    return v;
  });
  const A: number[][] = rows.map((r) => missing.map((j) => coefficient(r, j)));
  // Gauss–Jordan elimination over GF(256) (A is a Cauchy submatrix: always invertible).
  for (let col = 0; col < m; col++) {
    let piv = col;
    while (piv < m && A[piv][col] === 0) piv++;
    if (piv === m) return null; // cannot happen for a Cauchy matrix; defensive
    if (piv !== col) {
      [A[piv], A[col]] = [A[col], A[piv]];
      [rhs[piv], rhs[col]] = [rhs[col], rhs[piv]];
    }
    const inv = gfInv(A[col][col]);
    for (let k = 0; k < m; k++) A[col][k] = gfMul(A[col][k], inv);
    scaleInPlace(rhs[col], inv);
    for (let row = 0; row < m; row++) {
      if (row === col || A[row][col] === 0) continue;
      const f = A[row][col];
      for (let k = 0; k < m; k++) A[row][k] ^= gfMul(f, A[col][k]);
      addScaled(rhs[row], rhs[col], f);
    }
  }
  missing.forEach((j, i) => out.set(j, rhs[i]));
  return out;
}

/** Additional packets a group still needs (0 = complete or rebuildable now). */
export function groupNeed(K: number, haveCount: number, repairCount: number): number {
  return Math.max(0, K - haveCount - repairCount);
}

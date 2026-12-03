/**
 * Reed–Solomon codec over GF(2^8), primitive polynomial 0x11D, generator α = 2,
 * first consecutive root α^0 (fcr = 0). Systematic: codeword = message || parity.
 *
 * Supports shortened codes (any total length <= 255). Corrects up to floor(nsym/2)
 * byte errors. Polynomials are stored highest-degree coefficient first.
 *
 * This is intentionally a small, dependency-free implementation; frame CRCs are
 * still checked after correction to catch the (rare) miscorrection case.
 */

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

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error('GF division by zero');
  if (a === 0) return 0;
  return EXP[(LOG[a] + 255 - LOG[b]) % 255];
}

function gfPow(x: number, power: number): number {
  if (x === 0) return 0;
  const e = (((LOG[x] * power) % 255) + 255) % 255;
  return EXP[e];
}

function gfInverse(x: number): number {
  return EXP[255 - LOG[x]];
}

function polyScale(p: number[], x: number): number[] {
  return p.map((c) => gfMul(c, x));
}

function polyAdd(p: number[], q: number[]): number[] {
  const n = Math.max(p.length, q.length);
  const r = new Array<number>(n).fill(0);
  for (let i = 0; i < p.length; i++) r[i + n - p.length] = p[i];
  for (let i = 0; i < q.length; i++) r[i + n - q.length] ^= q[i];
  return r;
}

function polyMul(p: number[], q: number[]): number[] {
  const r = new Array<number>(p.length + q.length - 1).fill(0);
  for (let j = 0; j < q.length; j++) {
    for (let i = 0; i < p.length; i++) r[i + j] ^= gfMul(p[i], q[j]);
  }
  return r;
}

function polyEval(p: ArrayLike<number>, x: number): number {
  let y = p[0];
  for (let i = 1; i < p.length; i++) y = gfMul(y, x) ^ p[i];
  return y;
}

const generatorCache = new Map<number, number[]>();
function generatorPoly(nsym: number): number[] {
  let g = generatorCache.get(nsym);
  if (!g) {
    g = [1];
    for (let i = 0; i < nsym; i++) g = polyMul(g, [1, gfPow(2, i)]);
    generatorCache.set(nsym, g);
  }
  return g;
}

/** Encode: returns message followed by nsym parity bytes. */
export function rsEncode(msg: Uint8Array, nsym: number): Uint8Array {
  if (nsym === 0) return msg.slice();
  if (msg.length + nsym > 255) throw new Error(`RS codeword too long: ${msg.length}+${nsym}`);
  const gen = generatorPoly(nsym);
  const out = new Uint8Array(msg.length + nsym);
  out.set(msg);
  for (let i = 0; i < msg.length; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) out[i + j] ^= gfMul(gen[j], coef);
    }
  }
  out.set(msg);
  return out;
}

function syndromes(cw: Uint8Array, nsym: number): number[] {
  // Index 0 is a padding zero so that synd[1..nsym] align with the reference algorithm.
  const s = new Array<number>(nsym + 1).fill(0);
  for (let i = 0; i < nsym; i++) s[i + 1] = polyEval(cw, gfPow(2, i));
  return s;
}

function findErrorLocator(synd: number[], nsym: number): number[] | null {
  let errLoc = [1];
  let oldLoc = [1];
  const shift = synd.length - nsym;
  for (let i = 0; i < nsym; i++) {
    const k = i + shift;
    let delta = synd[k];
    for (let j = 1; j < errLoc.length; j++) delta ^= gfMul(errLoc[errLoc.length - 1 - j], synd[k - j]);
    oldLoc = [...oldLoc, 0];
    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = polyScale(oldLoc, delta);
        oldLoc = polyScale(errLoc, gfInverse(delta));
        errLoc = newLoc;
      }
      errLoc = polyAdd(errLoc, polyScale(oldLoc, delta));
    }
  }
  while (errLoc.length && errLoc[0] === 0) errLoc.shift();
  const errs = errLoc.length - 1;
  if (errs * 2 > nsym) return null;
  return errLoc;
}

function findErrorPositions(errLocReversed: number[], n: number): number[] | null {
  const errs = errLocReversed.length - 1;
  const pos: number[] = [];
  for (let i = 0; i < n; i++) {
    if (polyEval(errLocReversed, gfPow(2, i)) === 0) pos.push(n - 1 - i);
  }
  if (pos.length !== errs) return null;
  return pos;
}

function correctErrata(cw: Uint8Array, synd: number[], errPos: number[]): boolean {
  const coefPos = errPos.map((p) => cw.length - 1 - p);
  // Errata locator.
  let errLoc = [1];
  for (const i of coefPos) errLoc = polyMul(errLoc, polyAdd([1], [gfPow(2, i), 0]));
  // Error evaluator: (S(x) * Λ(x)) mod x^(nsym+1), using reversed syndromes.
  const nsymLoc = errLoc.length - 1;
  const product = polyMul([...synd].reverse(), errLoc);
  const evalPoly = product.slice(product.length - (nsymLoc + 1)).reverse();

  const X = coefPos.map((p) => gfPow(2, p));
  for (let i = 0; i < X.length; i++) {
    const xiInv = gfInverse(X[i]);
    let locPrime = 1;
    for (let j = 0; j < X.length; j++) {
      if (j !== i) locPrime = gfMul(locPrime, 1 ^ gfMul(xiInv, X[j]));
    }
    if (locPrime === 0) return false;
    const y = gfMul(X[i], polyEval([...evalPoly].reverse(), xiInv));
    cw[errPos[i]] ^= gfDiv(y, locPrime);
  }
  return true;
}

export interface RsDecodeResult {
  ok: boolean;
  /** Corrected message (without parity) when ok. */
  data: Uint8Array;
  /** Number of byte errors corrected. */
  corrected: number;
}

/** Decode a codeword (message || parity). Never throws on corrupt input. */
export function rsDecode(codeword: Uint8Array, nsym: number): RsDecodeResult {
  const msgLen = codeword.length - nsym;
  if (nsym === 0) return { ok: true, data: codeword.slice(), corrected: 0 };
  if (msgLen < 0 || codeword.length > 255) return { ok: false, data: new Uint8Array(0), corrected: 0 };
  const cw = codeword.slice();
  const synd = syndromes(cw, nsym);
  if (synd.every((v) => v === 0)) return { ok: true, data: cw.subarray(0, msgLen).slice(), corrected: 0 };
  const errLoc = findErrorLocator(synd, nsym);
  if (!errLoc) return { ok: false, data: new Uint8Array(0), corrected: 0 };
  const errPos = findErrorPositions([...errLoc].reverse(), cw.length);
  if (!errPos) return { ok: false, data: new Uint8Array(0), corrected: 0 };
  if (!correctErrata(cw, synd, errPos)) return { ok: false, data: new Uint8Array(0), corrected: 0 };
  const check = syndromes(cw, nsym);
  if (!check.every((v) => v === 0)) return { ok: false, data: new Uint8Array(0), corrected: 0 };
  return { ok: true, data: cw.subarray(0, msgLen).slice(), corrected: errPos.length };
}

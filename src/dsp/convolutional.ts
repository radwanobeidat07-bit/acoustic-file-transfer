/**
 * Rate-1/2, constraint-length-7 convolutional code (generators 133, 171 octal — the
 * industry-standard code used by IEEE 802.11a/g, DVB and NASA), with optional
 * puncturing to rate 2/3, 3/4 or 5/6 (802.11a/n patterns) and a soft-decision Viterbi decoder.
 *
 * Soft inputs are log-likelihood ratios: LLR > 0 means "bit is probably 0", and the
 * magnitude is the confidence (the demodulator scales it by the carrier's SNR, so bits
 * from faded subcarriers barely influence the decision). Six zero tail bits terminate
 * the trellis in state 0.
 */

export type CodeRate = 0 | 1 | 2 | 3 | 4; // 0 = uncoded, 1 = 1/2, 2 = 2/3, 3 = 3/4, 4 = 5/6 (V3)

export function codeRateName(r: CodeRate): string {
  return ['uncoded', '1/2', '2/3', '3/4', '5/6'][r];
}

export function codeRateValue(r: CodeRate): number {
  return [1, 1 / 2, 2 / 3, 3 / 4, 5 / 6][r];
}

const K = 7;
const STATES = 1 << (K - 1);
const G0 = 0o133;
const G1 = 0o171;
const TAIL = K - 1;

/** Puncturing masks over pairs (c0,c1), period-wise: 1 = transmit. */
const PUNCTURE: Record<1 | 2 | 3 | 4, number[]> = {
  1: [1, 1],
  2: [1, 1, 1, 0],
  3: [1, 1, 1, 0, 0, 1],
  4: [1, 1, 1, 0, 0, 1, 1, 0, 0, 1],
};

const parity = (x: number) => {
  x ^= x >> 4;
  x ^= x >> 2;
  x ^= x >> 1;
  return x & 1;
};
const OUT0 = new Uint8Array(128);
const OUT1 = new Uint8Array(128);
for (let r = 0; r < 128; r++) {
  OUT0[r] = parity(r & G0);
  OUT1[r] = parity(r & G1);
}

/** Number of transmitted coded bits for `dataBits` information bits. */
export function codedLength(dataBits: number, rate: Exclude<CodeRate, 0>): number {
  const mother = 2 * (dataBits + TAIL);
  const mask = PUNCTURE[rate];
  const ones = mask.reduce((a, b) => a + b, 0);
  const full = Math.floor(mother / mask.length) * ones;
  let rem = 0;
  for (let i = 0; i < mother % mask.length; i++) rem += mask[i];
  return full + rem;
}

/** Encode bytes (MSB first) into punctured coded bits (one bit per array element). */
export function convEncode(data: Uint8Array, rate: Exclude<CodeRate, 0>): Uint8Array {
  const nBits = data.length * 8;
  const mask = PUNCTURE[rate];
  const out = new Uint8Array(codedLength(nBits, rate));
  let state = 0;
  let o = 0;
  let m = 0;
  for (let i = 0; i < nBits + TAIL; i++) {
    const bit = i < nBits ? (data[i >> 3] >> (7 - (i & 7))) & 1 : 0;
    const reg = (bit << 6) | state;
    if (mask[m]) out[o++] = OUT0[reg];
    m = (m + 1) % mask.length;
    if (mask[m]) out[o++] = OUT1[reg];
    m = (m + 1) % mask.length;
    state = reg >> 1;
  }
  return out;
}

/** Soft-decision Viterbi decoding of punctured LLRs into `byteCount` bytes. */
export function viterbiDecode(llr: Float32Array, byteCount: number, rate: Exclude<CodeRate, 0>): Uint8Array {
  const nBits = byteCount * 8;
  const steps = nBits + TAIL;
  const mask = PUNCTURE[rate];
  // Depuncture into mother-code LLR pairs.
  const l0 = new Float32Array(steps);
  const l1 = new Float32Array(steps);
  let li = 0;
  let m = 0;
  for (let t = 0; t < steps; t++) {
    if (mask[m]) l0[t] = li < llr.length ? llr[li++] : 0;
    m = (m + 1) % mask.length;
    if (mask[m]) l1[t] = li < llr.length ? llr[li++] : 0;
    m = (m + 1) % mask.length;
  }
  let pm = new Float64Array(STATES).fill(-1e30);
  let next = new Float64Array(STATES);
  pm[0] = 0;
  // Decisions packed 2 × 32 bits per step (which predecessor won, per next-state).
  const dec = new Uint32Array(steps * 2);
  for (let t = 0; t < steps; t++) {
    const a = l0[t];
    const b = l1[t];
    let w0 = 0;
    let w1 = 0;
    for (let ns = 0; ns < STATES; ns++) {
      const input = ns >> 5;
      const hi = (ns & 31) << 1;
      // predecessor with lsb 0
      const r0 = (input << 6) | hi;
      const m0 = pm[hi] + (OUT0[r0] ? -a : a) + (OUT1[r0] ? -b : b);
      const r1 = r0 | 1;
      const m1 = pm[hi | 1] + (OUT0[r1] ? -a : a) + (OUT1[r1] ? -b : b);
      if (m1 > m0) {
        next[ns] = m1;
        if (ns < 32) w0 |= 1 << ns;
        else w1 |= 1 << (ns - 32);
      } else next[ns] = m0;
    }
    dec[2 * t] = w0;
    dec[2 * t + 1] = w1;
    const tmp = pm;
    pm = next;
    next = tmp;
    // Renormalise to keep magnitudes bounded.
    let mx = -Infinity;
    for (let s = 0; s < STATES; s++) if (pm[s] > mx) mx = pm[s];
    for (let s = 0; s < STATES; s++) pm[s] -= mx;
  }
  // Traceback from state 0 (trellis terminated by the tail).
  const out = new Uint8Array(byteCount);
  let ns = 0;
  for (let t = steps - 1; t >= 0; t--) {
    const input = ns >> 5;
    if (t < nBits && input) out[t >> 3] |= 1 << (7 - (t & 7));
    const word = ns < 32 ? dec[2 * t] : dec[2 * t + 1];
    const d = (word >>> (ns & 31)) & 1;
    ns = ((ns & 31) << 1) | d;
  }
  return out;
}

/**
 * V6 quiet modem receiver (one band). Input: complex baseband at FB from QuietFrontEnd.
 *
 *   1. Acquisition: matched filter against the known 64-sample preamble block, normalised
 *      by the energy of the same baseband window: ρ(t) = |Σ r·b*|² / (Σ|r|²·Σ|b|²). Four
 *      repetitions are combined non-coherently, M(t) = mean ρ(t − 64i), which tolerates
 *      the frequency offset of mismatched sample clocks (±10 Hz at 500 ppm). M is
 *      amplitude-independent and only sees the band (the front end removed everything
 *      else), so loud speech does not raise any threshold. Noise scores ≈ 0.02–0.05; a
 *      clean preamble ≈ 1; the threshold defaults to 0.2.
 *   2. Timing: arg max of M within 200 samples of the first crossing. Frequency offset:
 *      phase of the lag-64 autocorrelation over the last three preamble blocks.
 *   3. Channel and noise: the four preamble blocks give per-carrier channel power and a
 *      per-carrier noise estimate at burst time, combined with a background noise
 *      estimate (median of recent signal-free blocks, frozen while a signal is present).
 *   4. Demodulation: differential detection per carrier (no equaliser needed: the
 *      differential reference absorbs each carrier's gain and phase, the cyclic prefix
 *      absorbs echoes up to ~3 ms), common-phase tracking, and soft bits weighted by
 *      each carrier's noise. A symbol/carrier cell carrying much more power than
 *      expected (a click, a clap, a burst of interference) gets its noise estimate raised
 *      by the excess, so it barely influences the decoder instead of corrupting it.
 *   5. Header (DBPSK, rate 1/2, CRC-8) gives mode and length; body → Viterbi → descramble.
 *   6. (V7.1) Acquisition continues while a body is still arriving. A body never contains
 *      a preamble, so a confirmed preamble with a valid header inside the claimed body
 *      means that body was bogus (a CRC-8 false accept with a wrong length) or cut short
 *      (the sender stopped): it is abandoned ('superseded') and the new burst is decoded.
 *      Before V7.1 a header claiming up to 2047 bytes kept the receiver deaf for up to
 *      ~27 s, losing every burst sent meanwhile.
 */
import { codedLength, convEncode, viterbiDecode } from '../../dsp/convolutional';
import { getFFT } from '../../dsp/fft';
import { permutation, scramble } from '../../dsp/interleaver';
import { SOFT_MAX_BODY } from './combine';
import {
  bodySymbols, carrierCount, CARRIER_HZ, decodeBurstHeader, FB, FFT_OFFSET, HEADER_BYTES, HEADER_CODED_BITS, headerSymbols, NFFT, PRE_BLOCKS, preambleValues,
  SCRAMBLE_Q6, SYM, type Q6Band, type Q6Mode,
} from './params';

export interface Q6BurstInfo {
  /** Baseband sample index of the preamble start and of the burst end. */
  startSample: number;
  endSample: number;
  score: number;
  cfoHz: number;
  /** Median per-carrier SNR from the preamble (dB, digital). */
  snrDb: number;
  /** Error-vector magnitude of the differential symbols after decisions (dB). */
  evmDb: number;
  mode: Q6Mode;
  bodyBytes: number;
  symbols: number;
  /** Symbol/carrier cells flagged as hit by impulsive interference. */
  impulseCells: number;
  /** Carriers whose SNR is more than 10 dB below the median (notch or tonal interference). */
  weakCarriers: number;
  /** Hard bit decisions that the Viterbi decoder corrected (re-encoded comparison). */
  correctedBits: number;
  /** (V7.1) Received in-band signal level from the preamble (dBFS, passband RMS equivalent). */
  levelDb: number;
  /** (V8.1) Deinterleaved soft bits before Viterbi decoding, for small bodies (≤ SOFT_MAX_BODY): copy combining. */
  soft?: Float32Array;
}

export interface Q6Sink {
  burst(body: Uint8Array, info: Q6BurstInfo): void;
  locked?(info: { sample: number; score: number }): void;
  rejected?(info: { sample: number; score: number; reason: string }): void;
  /** (V7.1) A pending body was abandoned because a new burst started inside it. */
  superseded?(info: { sample: number; score: number; bodyBytes: number; bySample: number }): void;
}

export interface Q6DemodOptions {
  threshold?: number;
  /** Impulse blanking (default on). */
  blanking?: boolean;
  /** Adaptive notch filters for persistent in-band tones (default on). */
  notch?: boolean;
  /** Second-pass body refinement: differential bias removal and decision-based noise weighting (default on). */
  refine?: boolean;
  /** (V7.1) Keep acquiring while a body arrives; a new burst supersedes a bogus body (default on). */
  lookahead?: boolean;
}

export interface Q6DemodStatus {
  state: 'search' | 'peak' | 'header' | 'body';
  /** Highest acquisition score since the last read. */
  recentPeak: number;
  detections: number;
  headerFailures: number;
  bursts: number;
  /** (V7.1) Pending bodies abandoned because a new burst started inside them. */
  superseded: number;
  /** In-band background noise (passband RMS equivalent, dBFS). */
  noiseFloorDb: number | null;
  /** Persistent in-band tones currently removed by adaptive notch filters (Hz). */
  tonalHz: number[];
  lastBurst: Q6BurstInfo | null;
}

const RING = 1 << 17;
/** Tone analysis: 256-point FFT (11.7 Hz bins) of signal-free baseband. */
const TONE_N = 256;
const NOTCH_R = 0.97;
const MAX_NOTCHES = 3;

/** Impulse blanking: sub-blocks of this many samples, compared with the median of BL_SPAN centred neighbours. */
const BL = 8;
const BL_SPAN = 11;
const BL_RATIO = 6;

interface Notch { hz: number; er: number; ei: number; xr: number; xi: number; yr: number; yi: number; miss: number }
const MASK = RING - 1;
const BG_BLOCKS = 24;
const SILENCE = 1e-14;

export class Q6Demodulator {
  readonly C: number;
  readonly H: number;
  private readonly binOf: Int32Array;
  private readonly bRe: Float64Array;
  private readonly bIm: Float64Array;
  private readonly eb: number;
  private readonly threshold: number;
  // Sample ring.
  private readonly re = new Float32Array(RING);
  private readonly im = new Float32Array(RING);
  /** Input before the notch filters (tone analysis must still see a notched tone). */
  private readonly rawRe = new Float32Array(RING);
  private readonly rawIm = new Float32Array(RING);
  private notches: Notch[] = [];
  /** Write counter of the raw ring (ahead of `written` by the blanker delay). */
  private rawWritten = 0;
  private toneSpec = new Float64Array(TONE_N);
  private toneSeen = new Map<number, number>();
  private toneBlockMax = 0;
  // Impulse blanker: notched samples wait here (BL_SPAN sub-blocks) before entering the ring.
  private readonly blRe = new Float32Array(BL * BL_SPAN);
  private readonly blIm = new Float32Array(BL * BL_SPAN);
  private readonly blPow = new Float64Array(BL_SPAN);
  private blFill = 0;
  /** Sub-blocks zeroed by the impulse blanker (diagnostics). */
  blanked = 0;
  readonly blanking: boolean;
  private readonly notchOn: boolean;
  private readonly refineOn: boolean;
  private readonly lookOn: boolean;
  // V7.1 lookahead acquisition during a body.
  private look = 0;
  private lookPhase: 'scan' | 'peak' = 'scan';
  private lookCand = 0;
  private supersededCount = 0;
  private readonly rho = new Float32Array(RING);
  private written = 0;
  private energy = 0;
  private computed = 0; // ρ computed for indices < computed
  // State.
  private st: Q6DemodStatus['state'] = 'search';
  private cursor = 0;
  private cand = 0;
  private tPeak = 0;
  private score = 0;
  private cfo = 0;
  private mode: Q6Mode | null = null;
  private bodyLen = 0;
  // Background noise per carrier.
  private readonly bg: Float64Array;
  private bgFill = 0;
  private bgPos = 0;
  private bgNext = 0;
  private readonly bgEst: Float64Array;
  private bgValid = false;
  private bgGated = 0;
  // Burst context (filled during header).
  private sig2 = new Float64Array(0);
  private h2 = new Float64Array(0);
  private theta = 0;
  // Stats.
  private recentPeak = 0;
  private detections = 0;
  private headerFailures = 0;
  private bursts = 0;
  private lastBurst: Q6BurstInfo | null = null;
  // FFT scratch.
  private readonly fre = new Float64Array(NFFT);
  private readonly fim = new Float64Array(NFFT);

  constructor(
    readonly band: Q6Band,
    private readonly sink: Q6Sink,
    opts: Q6DemodOptions = {},
  ) {
    this.C = carrierCount(band);
    this.H = headerSymbols(band);
    this.threshold = opts.threshold ?? 0.2;
    this.blanking = opts.blanking ?? true;
    this.notchOn = opts.notch ?? true;
    this.refineOn = opts.refine ?? true;
    this.lookOn = opts.lookahead ?? true;
    this.binOf = new Int32Array(this.C);
    for (let c = 0; c < this.C; c++) this.binOf[c] = (band.loK + c + NFFT) % NFFT;
    const pre = preambleValues(band);
    // Time-domain template b[n] = Σ_c X_c e^{j2π k n / N}.
    this.bRe = new Float64Array(NFFT);
    this.bIm = new Float64Array(NFFT);
    let eb = 0;
    for (let n = 0; n < NFFT; n++) {
      let r = 0, i = 0;
      for (let c = 0; c < this.C; c++) {
        const ph = (2 * Math.PI * (band.loK + c) * n) / NFFT;
        r += pre.re[c] * Math.cos(ph) - pre.im[c] * Math.sin(ph);
        i += pre.re[c] * Math.sin(ph) + pre.im[c] * Math.cos(ph);
      }
      this.bRe[n] = r;
      this.bIm[n] = i;
      eb += r * r + i * i;
    }
    this.eb = eb;
    this.bg = new Float64Array(BG_BLOCKS * this.C);
    this.bgEst = new Float64Array(this.C);
  }

  push(re: Float32Array, im: Float32Array, count: number): void {
    const notches = this.notches;
    for (let i = 0; i < count; i++) {
      const w = this.rawWritten++ & MASK;
      let yr = re[i], yi = im[i];
      this.rawRe[w] = yr;
      this.rawIm[w] = yi;
      for (const n of notches) {
        // First-order complex notch at e^{jω}: H(z) = (1 − e^{jω}z⁻¹)/(1 − r·e^{jω}z⁻¹).
        const or = yr - (n.er * n.xr - n.ei * n.xi) + NOTCH_R * (n.er * n.yr - n.ei * n.yi);
        const oi = yi - (n.er * n.xi + n.ei * n.xr) + NOTCH_R * (n.er * n.yi + n.ei * n.yr);
        n.xr = yr; n.xi = yi; n.yr = or; n.yi = oi;
        yr = or; yi = oi;
      }
      if (this.blanking) this.blank(yr, yi);
      else this.store(yr, yi);
    }
    this.computeRho();
    this.run();
  }

  private store(r: number, i: number): void {
    const w = this.written & MASK;
    this.re[w] = r;
    this.im[w] = i;
    this.written++;
  }

  /**
   * Bounded impulse blanking. Samples are grouped in 8-sample sub-blocks; when the
   * window of 11 sub-blocks is full, the centre one is zeroed if its power exceeds 6×
   * the window median (a click, knock or clap is short; the modem signal is not), then
   * the oldest sub-block is released into the ring. A burst's own onset or end never
   * triggers it: at an edge at least 6 of the 11 sub-blocks are signal, so the median is
   * the signal level. Impulses up to ~5 sub-blocks (13 ms) are caught. Adds
   * BL·(BL_SPAN − 1) samples (27 ms) of latency.
   */
  private blank(r: number, i: number): void {
    const pos = this.blFill;
    this.blRe[pos] = r;
    this.blIm[pos] = i;
    this.blFill++;
    if (this.blFill % BL !== 0) return;
    const sb = this.blFill / BL - 1;
    let p = 0;
    for (let k = sb * BL; k < (sb + 1) * BL; k++) p += this.blRe[k] ** 2 + this.blIm[k] ** 2;
    this.blPow[sb] = p;
    if (sb < BL_SPAN - 1) return;
    const mid = (BL_SPAN - 1) >> 1;
    const sorted = Array.from(this.blPow).sort((a, b) => a - b);
    const med = sorted[mid];
    if (med > SILENCE && this.blPow[mid] > BL_RATIO * med) {
      for (let k = mid * BL; k < (mid + 1) * BL; k++) { this.blRe[k] = 0; this.blIm[k] = 0; }
      this.blPow[mid] = 0;
      this.blanked++;
    }
    for (let k = 0; k < BL; k++) this.store(this.blRe[k], this.blIm[k]);
    this.blRe.copyWithin(0, BL);
    this.blIm.copyWithin(0, BL);
    this.blPow.copyWithin(0, 1);
    this.blFill -= BL;
  }

  status(): Q6DemodStatus {
    const peak = this.recentPeak;
    this.recentPeak = 0;
    let noise: number | null = null;
    const tonal: number[] = [];
    if (this.bgValid) {
      let sum = 0;
      for (let c = 0; c < this.C; c++) sum += this.bgEst[c];
      // FFT bin power of a passband tone of amplitude A is (32A)², its power A²/2.
      noise = 10 * Math.log10(sum / 2048 + 1e-20);
      const med = median(this.bgEst);
      for (let c = 0; c < this.C; c++) if (this.bgEst[c] > med * 8) tonal.push(this.band.centerHz + (this.band.loK + c) * CARRIER_HZ);
    }
    void tonal;
    return { state: this.st, recentPeak: peak, detections: this.detections, headerFailures: this.headerFailures, bursts: this.bursts, superseded: this.supersededCount, noiseFloorDb: noise, tonalHz: this.notches.map((n) => Math.round(this.band.centerHz + n.hz)), lastBurst: this.lastBurst };
  }

  // ----------------------------------------------------------------- acquisition
  private computeRho(): void {
    const { re, im, bRe, bIm, rho } = this;
    for (let t = this.computed; t < this.written; t++) {
      const w = t & MASK;
      this.energy += re[w] * re[w] + im[w] * im[w];
      if (t >= NFFT) {
        const o = (t - NFFT) & MASK;
        this.energy -= re[o] * re[o] + im[o] * im[o];
      }
      if (t < NFFT - 1) {
        rho[w] = 0;
        continue;
      }
      let cr = 0, ci = 0;
      const s = t - (NFFT - 1);
      for (let n = 0; n < NFFT; n++) {
        const k = (s + n) & MASK;
        // r · conj(b)
        cr += re[k] * bRe[n] + im[k] * bIm[n];
        ci += im[k] * bRe[n] - re[k] * bIm[n];
      }
      const e = Math.max(this.energy, 0);
      rho[w] = e > SILENCE ? (cr * cr + ci * ci) / (e * this.eb) : 0;
    }
    this.computed = this.written;
  }

  private metric(t: number): number {
    if (t < (PRE_BLOCKS - 1) * NFFT + NFFT - 1) return 0;
    let s = 0;
    for (let i = 0; i < PRE_BLOCKS; i++) s += this.rho[(t - i * NFFT) & MASK];
    return s / PRE_BLOCKS;
  }

  private run(): void {
    for (;;) {
      const avail = this.written;
      if (this.st === 'search') {
        if (this.cursor < avail - RING / 2) this.cursor = avail - RING / 2;
        let found = false;
        while (this.cursor < avail) {
          const t = this.cursor;
          const m = this.metric(t);
          if (m > this.recentPeak) this.recentPeak = m;
          this.background(t, m);
          if (m > this.toneBlockMax) this.toneBlockMax = m;
          if ((t + 1) % TONE_N === 0) {
            if (this.notchOn && this.toneBlockMax < 0.08 && t >= TONE_N) this.analyzeTones(t);
            this.toneBlockMax = 0;
          }
          if (m >= this.threshold) {
            this.st = 'peak';
            this.cand = t;
            found = true;
            break;
          }
          this.cursor++;
        }
        if (!found) return;
      }
      if (this.st === 'peak') {
        const end = this.cand + 200;
        if (avail <= end) return;
        this.acquirePeak(this.cand);
        this.detections++;
        this.sink.locked?.({ sample: this.tPeak - (PRE_BLOCKS * NFFT + 15), score: this.score });
        this.st = 'header';
      }
      if (this.st === 'header') {
        const need = this.tPeak + 1 + this.H * SYM;
        if (avail <= need) return;
        const h = this.decodeHeader();
        if (!h.ok) {
          this.headerFailures++;
          this.sink.rejected?.({ sample: this.tPeak, score: this.score, reason: h.reason });
          this.st = 'search';
          this.cursor = this.tPeak + 1;
          continue;
        }
        this.mode = h.mode;
        this.bodyLen = h.bodyLen;
        this.st = 'body';
      }
      if (this.st === 'body') {
        const S = bodySymbols(this.band, this.mode!, this.bodyLen);
        const end = this.tPeak + 1 + (this.H + S) * SYM;
        if (avail <= end) {
          if (this.lookOn && this.lookahead(avail)) continue;
          return;
        }
        this.decodeBody(S);
        this.st = 'search';
        // A lookahead candidate that began inside this body is re-acquired by the search.
        this.cursor = this.lookOn && this.lookPhase === 'peak' && this.lookCand < end ? this.lookCand : end;
        this.lookPhase = 'scan';
      }
    }
  }

  /** Fine timing (arg max of the metric within 200 samples) and frequency offset. */
  private acquirePeak(cand: number): void {
    const end = cand + 200;
    let best = 0, bt = cand;
    for (let t = cand; t <= end; t++) {
      const m = this.metric(t);
      if (m > best) { best = m; bt = t; }
    }
    if (best > this.recentPeak) this.recentPeak = best;
    this.tPeak = bt;
    this.score = best;
    // Frequency offset from the lag-NFFT autocorrelation over the last three blocks.
    let ar = 0, ai = 0;
    for (let n = bt - 3 * NFFT + 1; n <= bt; n++) {
      const a = n & MASK, b = (n - NFFT) & MASK;
      ar += this.re[a] * this.re[b] + this.im[a] * this.im[b];
      ai += this.im[a] * this.re[b] - this.re[a] * this.im[b];
    }
    this.cfo = (Math.atan2(ai, ar) * FB) / (2 * Math.PI * NFFT);
  }

  /**
   * V7.1: scan the samples of a body that is still arriving for a new preamble. Returns
   * true when the pending body was superseded by a new burst (state is then 'body' of the
   * new burst). The pending burst's state is saved and restored if the candidate's header
   * fails, so a false candidate never disturbs it. Background-noise and tone analysis are
   * not run here (as before V7.1, they only see signal-free search samples).
   */
  private lookahead(avail: number): boolean {
    const headerEnd = this.tPeak + 1 + this.H * SYM;
    if (this.look < headerEnd) { this.look = headerEnd; this.lookPhase = 'scan'; }
    const thr = Math.max(this.threshold, 0.3);
    for (;;) {
      if (this.lookPhase === 'scan') {
        let found = false;
        while (this.look < avail) {
          const m = this.metric(this.look);
          if (m > this.recentPeak) this.recentPeak = m;
          if (m >= thr) { found = true; break; }
          this.look++;
        }
        if (!found) return false;
        this.lookCand = this.look;
        this.lookPhase = 'peak';
      }
      // Peak search and header need samples beyond the candidate.
      if (avail <= this.lookCand + 200 + 1 + this.H * SYM + 200) return false;
      const saved = { tPeak: this.tPeak, score: this.score, cfo: this.cfo, mode: this.mode, bodyLen: this.bodyLen, sig2: this.sig2, h2: this.h2, theta: this.theta, prev: this.prevAfterHeader };
      this.acquirePeak(this.lookCand);
      const h = this.decodeHeader();
      if (h.ok) {
        this.detections++;
        this.supersededCount++;
        this.sink.superseded?.({ sample: saved.tPeak - (PRE_BLOCKS * NFFT + 15), score: saved.score, bodyBytes: saved.bodyLen, bySample: this.tPeak - (PRE_BLOCKS * NFFT + 15) });
        this.sink.locked?.({ sample: this.tPeak - (PRE_BLOCKS * NFFT + 15), score: this.score });
        this.mode = h.mode;
        this.bodyLen = h.bodyLen;
        this.lookPhase = 'scan';
        this.look = 0;
        return true;
      }
      // Not a burst: restore the pending one and keep scanning after the candidate.
      const candPeak = this.tPeak;
      Object.assign(this, { tPeak: saved.tPeak, score: saved.score, cfo: saved.cfo, mode: saved.mode, bodyLen: saved.bodyLen, sig2: saved.sig2, h2: saved.h2, theta: saved.theta, prevAfterHeader: saved.prev });
      this.look = Math.max(this.lookCand, candPeak) + 1;
      this.lookPhase = 'scan';
    }
  }

  /**
   * Adaptive notch management (signal-free blocks only): a smoothed 256-point spectrum of
   * the un-notched input; an isolated bin ≥ 16 dB above the in-band median that is a
   * local maximum in 3 consecutive analyses (≈ 0.26 s) gets a notch (≤ 3), removed after
   * 6 analyses without it.
   * A notch is a fixed filter during a burst, so differential detection absorbs its
   * effect on the neighbouring carriers.
   */
  private analyzeTones(t: number): void {
    const N = TONE_N;
    const re = new Float64Array(N), im = new Float64Array(N);
    // Raw sample j and processed sample j are the same instant (raw is merely available earlier).
    for (let n = 0; n < N; n++) {
      const k = (t - N + 1 + n) & MASK;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
      re[n] = this.rawRe[k] * w;
      im[n] = this.rawIm[k] * w;
    }
    getFFT(N).forward(re, im);
    const lo = Math.ceil((this.band.loK - 0.5) * (N / NFFT)), hi = Math.floor((this.band.hiK + 0.5) * (N / NFFT));
    // Instantaneous spectrum: a short sound (e.g. a sender's 84 ms wake-up pilot) must
    // not linger into the persistence test.
    const spec = this.toneSpec;
    const vals: number[] = [];
    for (let b = lo; b <= hi; b++) {
      const i = (b + N) % N;
      spec[i] = re[i] * re[i] + im[i] * im[i];
      vals.push(spec[i]);
    }
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1] || 1e-30;
    const seen = new Map<number, number>();
    for (let b = lo + 1; b < hi; b++) {
      const i = (b + N) % N;
      const p = spec[i];
      // Isolated: also ≥ 10 dB above the bins one carrier spacing away (OFDM data is not).
      const iso = p > 10 * Math.max(spec[(b - 4 + N) % N], spec[(b + 4 + N) % N]);
      if (iso && p > 40 * med && p >= spec[(b - 1 + N) % N] && p >= spec[(b + 1 + N) % N]) seen.set(b, (this.toneSeen.get(b) ?? this.toneSeen.get(b - 1) ?? this.toneSeen.get(b + 1) ?? 0) + 1);
    }
    this.toneSeen = seen;
    const binHz = FB / N;
    for (const n of this.notches) {
      const b = Math.round(n.hz / binHz);
      n.miss = spec[(b + N) % N] > 6 * med ? 0 : n.miss + 1;
    }
    this.notches = this.notches.filter((n) => n.miss < 6);
    for (const [b, count] of seen) {
      if (count < 3 || this.notches.length >= MAX_NOTCHES) continue;
      if (this.notches.some((n) => Math.abs(n.hz / binHz - b) < 2)) continue;
      // Parabolic interpolation of the peak.
      const a = Math.log(spec[(b - 1 + N) % N] + 1e-30), c0 = Math.log(spec[(b + N) % N] + 1e-30), d = Math.log(spec[(b + 1 + N) % N] + 1e-30);
      const off = Math.max(-0.5, Math.min(0.5, (0.5 * (a - d)) / (a - 2 * c0 + d || 1e-12)));
      const hz = (b + off) * binHz;
      const w = (2 * Math.PI * hz) / FB;
      this.notches.push({ hz, er: Math.cos(w), ei: Math.sin(w), xr: 0, xi: 0, yr: 0, yi: 0, miss: 0 });
    }
  }

  /** Update the per-carrier background noise from signal-free 64-sample blocks. */
  private background(t: number, m: number): void {
    if (m > 0.08) this.bgNext = t + NFFT; // signal present: skip this and the next block
    if (t < this.bgNext || t < NFFT || (t + 1) % NFFT !== 0) return;
    this.fft(t - NFFT + 1, 0);
    let pw = 0, bgSum = 0;
    for (let c = 0; c < this.C; c++) {
      const b = this.binOf[c];
      pw += this.fre[b] * this.fre[b] + this.fim[b] * this.fim[b];
      bgSum += this.bgEst[c];
    }
    // Gate: a block ≥ 6 dB above the current estimate is probably signal (e.g. the body of
    // a burst re-scanned after a rejected header) — unless that lasts > 3 s (the noise rose).
    if (this.bgValid && pw > 4 * bgSum && this.bgGated < 140) {
      this.bgGated++;
      return;
    }
    this.bgGated = 0;
    const o = this.bgPos * this.C;
    for (let c = 0; c < this.C; c++) {
      const b = this.binOf[c];
      this.bg[o + c] = this.fre[b] * this.fre[b] + this.fim[b] * this.fim[b];
    }
    this.bgPos = (this.bgPos + 1) % BG_BLOCKS;
    this.bgFill = Math.min(BG_BLOCKS, this.bgFill + 1);
    if (this.bgFill >= 6) {
      const col = new Float64Array(this.bgFill);
      for (let c = 0; c < this.C; c++) {
        for (let i = 0; i < this.bgFill; i++) col[i] = this.bg[i * this.C + c];
        // Median of exponentially distributed power = mean · ln 2.
        this.bgEst[c] = median(col) / Math.LN2;
      }
      this.bgValid = true;
    }
  }

  /** FFT of 64 samples starting at absolute index `s`, with frequency-offset correction `cfo` (Hz). */
  private fft(s: number, cfo: number): void {
    const { fre, fim } = this;
    const w = (-2 * Math.PI * cfo) / FB;
    for (let n = 0; n < NFFT; n++) {
      const k = (s + n) & MASK;
      const r = this.re[k], i = this.im[k];
      if (cfo) {
        const ph = w * (s + n);
        const c = Math.cos(ph), sn = Math.sin(ph);
        fre[n] = r * c - i * sn;
        fim[n] = r * sn + i * c;
      } else {
        fre[n] = r;
        fim[n] = i;
      }
    }
    getFFT(NFFT).forward(fre, fim);
  }

  private symbolStart(m: number): number {
    return this.tPeak + 1 + m * SYM + FFT_OFFSET;
  }

  private carriers(s: number): { re: Float64Array; im: Float64Array } {
    this.fft(s, this.cfo);
    const re = new Float64Array(this.C), im = new Float64Array(this.C);
    for (let c = 0; c < this.C; c++) {
      re[c] = this.fre[this.binOf[c]];
      im[c] = this.fim[this.binOf[c]];
    }
    return { re, im };
  }

  private decodeHeader(): { ok: true; mode: Q6Mode; bodyLen: number } | { ok: false; reason: string } {
    const C = this.C;
    // Preamble blocks (same early offset as the data windows).
    const blocks: Array<{ re: Float64Array; im: Float64Array }> = [];
    for (let j = 0; j < PRE_BLOCKS; j++) blocks.push(this.carriers(this.tPeak + 1 - PRE_BLOCKS * NFFT + j * NFFT - (SYM - NFFT - FFT_OFFSET)));
    // A block hit by a click/knock (power > 2× the median block) is left out of the estimates.
    const bp = blocks.map((b) => { let p = 0; for (let c = 0; c < C; c++) p += b.re[c] ** 2 + b.im[c] ** 2; return p; });
    const bpMed = median(bp.slice().sort((a, b) => a - b).slice(0, 3));
    let use = blocks.filter((_, j) => bp[j] <= 2 * bpMed);
    if (use.length < 2) use = blocks;
    const nb = use.length;
    const refRe = new Float64Array(C), refIm = new Float64Array(C), v = new Float64Array(C), h2 = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      let r = 0, i = 0;
      for (const b of use) { r += b.re[c]; i += b.im[c]; }
      r /= nb; i /= nb;
      let d = 0;
      for (const b of use) d += (b.re[c] - r) ** 2 + (b.im[c] - i) ** 2;
      v[c] = d / (nb - 1);
      refRe[c] = r;
      refIm[c] = i;
      h2[c] = Math.max(0, r * r + i * i - v[c] / nb);
    }
    // Noise per carrier: preamble estimate (3 dof) combined with the background (more dof, maybe stale).
    const sig2 = new Float64Array(C);
    for (let c = 0; c < C; c++) sig2[c] = this.bgValid ? ((nb - 1) * v[c] + 12 * this.bgEst[c]) / (nb + 11) : v[c];
    const med = median(sig2);
    const h2med = median(h2);
    for (let c = 0; c < C; c++) sig2[c] = Math.max(sig2[c], med * 0.25, h2med * 1e-4, 1e-12);
    this.sig2 = sig2;
    this.h2 = h2;
    // The reference for the first differential symbol is the averaged preamble (4× less noise).
    this.theta = 0;
    const H = this.H;
    const llr = new Float32Array(H * C);
    const prev = { re: refRe, im: refIm, s2: sig2.slice() };
    for (let c = 0; c < C; c++) prev.s2[c] = sig2[c] / nb;
    for (let m = 0; m < H; m++) {
      const cur = this.carriers(this.symbolStart(m));
      const out = this.differential(cur, prev, 1);
      llr.set(out.llr, m * C);
    }
    this.prevAfterHeader = prev;
    // Deinterleave and soft-combine the repetition fill.
    const perm = permutation(H * C);
    const comb = new Float32Array(HEADER_CODED_BITS);
    for (let i = 0; i < H * C; i++) comb[perm[i] % HEADER_CODED_BITS] += llr[i];
    const bytes = viterbiDecode(comb, HEADER_BYTES, 1);
    const r = decodeBurstHeader(bytes);
    if (!r.ok) return r;
    return r;
  }

  private prevAfterHeader: { re: Float64Array; im: Float64Array; s2: Float64Array } | null = null;
  private evmNum = 0;
  private evmDen = 0;
  private impulseCells = 0;

  /**
   * Differential detection of one symbol against `prev` (updated in place to `cur`).
   * Returns per-bit LLRs (bits per carrier: 1 = DBPSK, 2 = DQPSK).
   */
  private differential(cur: { re: Float64Array; im: Float64Array }, prev: { re: Float64Array; im: Float64Array; s2: Float64Array }, bits: 1 | 2): { llr: Float32Array; ar: Float64Array; ai: Float64Array; w: Float64Array } {
    const { C, sig2, h2 } = this;
    const dr = new Float64Array(C), di = new Float64Array(C), s2 = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      // Noise of this cell: carrier noise, raised by any excess power (impulse / burst interference).
      const p = cur.re[c] ** 2 + cur.im[c] ** 2;
      const expected = h2[c] + sig2[c];
      const excess = p - 3 * expected;
      if (excess > 0) this.impulseCells++;
      s2[c] = sig2[c] + Math.max(0, excess);
      dr[c] = cur.re[c] * prev.re[c] + cur.im[c] * prev.im[c];
      di[c] = cur.im[c] * prev.re[c] - cur.re[c] * prev.im[c];
    }
    // Common phase (residual frequency offset): M-th power, weighted by reliability.
    let ar = 0, ai = 0;
    for (let c = 0; c < C; c++) {
      const w = 1 / (s2[c] + prev.s2[c]);
      let r = dr[c], i = di[c];
      const mag = Math.hypot(r, i) + 1e-30;
      r /= mag; i /= mag;
      // square (DBPSK) or fourth power (DQPSK, constellation at odd multiples of π/4 → −1)
      let pr = r * r - i * i, pi = 2 * r * i;
      if (bits === 2) { const qr = pr * pr - pi * pi, qi = 2 * pr * pi; pr = -qr; pi = -qi; }
      ar += w * mag * pr;
      ai += w * mag * pi;
    }
    const est = Math.atan2(ai, ar) / (bits === 2 ? 4 : 2);
    // Smooth against the previous estimate (unwrapped within the ambiguity).
    const amb = bits === 2 ? Math.PI / 2 : Math.PI;
    let delta = est - this.theta;
    delta -= amb * Math.round(delta / amb);
    this.theta += 0.6 * delta;
    const cs = Math.cos(-this.theta), sn = Math.sin(-this.theta);
    const llr = new Float32Array(C * bits);
    const alr = new Float64Array(C), ali = new Float64Array(C), wc = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      const r = dr[c] * cs - di[c] * sn;
      const i = dr[c] * sn + di[c] * cs;
      const k = 1 / (s2[c] + prev.s2[c]);
      alr[c] = r;
      ali[c] = i;
      wc[c] = k;
      if (bits === 1) {
        llr[c] = r * k;
        const ideal = r >= 0 ? 1 : -1;
        const scale = Math.max(Math.sqrt(h2[c] * h2[c]), 1e-30);
        this.evmNum += (r / scale - ideal) ** 2 + (i / scale) ** 2;
        this.evmDen += 1;
      } else {
        llr[c * 2] = r * k;
        llr[c * 2 + 1] = i * k;
        const scale = Math.max(h2[c], 1e-30);
        const ir = r >= 0 ? Math.SQRT1_2 : -Math.SQRT1_2, ii = i >= 0 ? Math.SQRT1_2 : -Math.SQRT1_2;
        this.evmNum += (r / scale - ir) ** 2 + (i / scale - ii) ** 2;
        this.evmDen += 1;
      }
    }
    prev.re = cur.re;
    prev.im = cur.im;
    prev.s2 = s2;
    return { llr, ar: alr, ai: ali, w: wc };
  }

  /**
   * Second pass over a whole body (enough symbols for statistics):
   *  - remove each carrier's constant differential bias. With echoes longer than the
   *    cyclic prefix, Y_m = H0·X_m + H1·X_{m−1} + …, so Y_m·Y*_{m−1} contains H1·H0*
   *    regardless of the data, while the data term averages to zero (scrambled data);
   *  - estimate each carrier's amplitude and noise from the decisions (median-based, so a
   *    few impulse-hit cells do not inflate it), which also captures residual
   *    inter-symbol interference that the preamble cannot reveal;
   *  - keep the per-cell impulse down-weighting from the first pass.
   */
  private refineBody(S: number, bits: 1 | 2, AR: Float64Array, AI: Float64Array, P: Float64Array, llr: Float32Array): void {
    const C = this.C;
    const e = new Float64Array(S);
    const proj = new Float64Array(S);
    const pcol = new Float64Array(S);
    const ex = new Float64Array(S);
    this.evmNum = 0;
    this.evmDen = 0;
    this.impulseCells = 0;
    for (let c = 0; c < C; c++) {
      let br = 0, bi = 0;
      for (let m = 0; m < S; m++) { br += AR[m * C + c]; bi += AI[m * C + c]; }
      br /= S; bi /= S;
      // Amplitude along the decided constellation point.
      let A = 0;
      const dec = (r: number, i: number): [number, number] => (bits === 1 ? [r >= 0 ? 1 : -1, 0] : [r >= 0 ? Math.SQRT1_2 : -Math.SQRT1_2, i >= 0 ? Math.SQRT1_2 : -Math.SQRT1_2]);
      for (let m = 0; m < S; m++) {
        const r = AR[m * C + c] - br, i = AI[m * C + c] - bi;
        const [qr, qi] = dec(r, i);
        proj[m] = r * qr + i * qi;
      }
      A = Math.max(median(proj), 1e-30);
      // Cells with much more power than this carrier usually carries: impulsive interference.
      for (let m = 0; m < S; m++) pcol[m] = P[m * C + c];
      const pMed = median(pcol);
      for (let m = 0; m < S; m++) {
        ex[m] = Math.max(0, pcol[m] - 1.5 * pMed);
        if (ex[m] > 0) this.impulseCells++;
      }
      for (let m = 0; m < S; m++) {
        const r = AR[m * C + c] - br, i = AI[m * C + c] - bi;
        const [qr, qi] = dec(r, i);
        e[m] = (r - A * qr) ** 2 + (i - A * qi) ** 2;
        this.evmNum += e[m] / (A * A);
        this.evmDen++;
      }
      const sig = Math.max(median(e) / Math.LN2, A * A * 1e-4);
      // Per-cell noise in the Y domain ≈ sig / (2A); raise it by the excess power of both cells of the product.
      const nu = sig / (2 * A);
      for (let m = 0; m < S; m++) {
        const f = (2 * nu) / (2 * nu + ex[m] + (m ? ex[m - 1] : 0));
        const k = (A / sig) * f;
        const r = AR[m * C + c] - br, i = AI[m * C + c] - bi;
        if (bits === 1) llr[m * C + c] = r * k;
        else {
          llr[(m * C + c) * 2] = r * k;
          llr[(m * C + c) * 2 + 1] = i * k;
        }
      }
    }
  }

  private decodeBody(S: number): void {
    const { C, H } = this;
    const mode = this.mode!;
    const prev = this.prevAfterHeader!;
    this.evmNum = 0;
    this.evmDen = 0;
    this.impulseCells = 0;
    const total = S * C * mode.bits;
    const llr = new Float32Array(total);
    const AR = new Float64Array(S * C), AI = new Float64Array(S * C), Wt = new Float64Array(S * C), P = new Float64Array(S * C);
    for (let m = 0; m < S; m++) {
      const cur = this.carriers(this.symbolStart(H + m));
      for (let c = 0; c < C; c++) P[m * C + c] = cur.re[c] ** 2 + cur.im[c] ** 2;
      const d = this.differential(cur, prev, mode.bits);
      llr.set(d.llr, m * C * mode.bits);
      AR.set(d.ar, m * C);
      AI.set(d.ai, m * C);
      Wt.set(d.w, m * C);
    }
    if (this.refineOn && S >= 6) this.refineBody(S, mode.bits, AR, AI, P, llr);
    void Wt;
    const coded = codedLen(this.bodyLen, mode);
    const perm = permutation(total);
    const comb = new Float32Array(coded);
    for (let i = 0; i < total; i++) comb[perm[i] % coded] += llr[i];
    const scrambled = viterbiDecode(comb, this.bodyLen, mode.rate);
    const body = scramble(scrambled, SCRAMBLE_Q6);
    // Corrected bits: compare hard decisions with the re-encoded decision.
    const re = reencode(scrambled, mode);
    let corrected = 0;
    for (let i = 0; i < coded; i++) if ((comb[i] < 0 ? 1 : 0) !== re[i] && comb[i] !== 0) corrected++;
    const snr = new Float64Array(C);
    for (let c = 0; c < C; c++) snr[c] = this.h2[c] / this.sig2[c];
    const medSnr = median(snr);
    let weak = 0;
    for (let c = 0; c < C; c++) if (snr[c] < medSnr / 10) weak++;
    const info: Q6BurstInfo = {
      startSample: this.tPeak - (PRE_BLOCKS * NFFT + 15),
      endSample: this.tPeak + 1 + (H + S) * SYM,
      score: this.score,
      cfoHz: this.cfo,
      snrDb: 10 * Math.log10(medSnr + 1e-12),
      evmDb: 10 * Math.log10(this.evmNum / Math.max(1, this.evmDen) + 1e-12),
      mode,
      bodyBytes: this.bodyLen,
      symbols: H + S,
      impulseCells: this.impulseCells,
      weakCarriers: weak,
      correctedBits: corrected,
      levelDb: 10 * Math.log10(this.h2.reduce((a, b) => a + b, 0) / 2048 + 1e-20),
      soft: this.bodyLen <= SOFT_MAX_BODY ? comb : undefined,
    };
    this.bursts++;
    this.lastBurst = info;
    this.sink.burst(body, info);
  }
}


function codedLen(bodyLen: number, mode: Q6Mode): number {
  return codedLength(bodyLen * 8, mode.rate);
}

function reencode(bytes: Uint8Array, mode: Q6Mode): Uint8Array {
  return convEncode(bytes, mode.rate);
}

function median(a: ArrayLike<number>): number {
  const s = Array.from(a).sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : 0;
}

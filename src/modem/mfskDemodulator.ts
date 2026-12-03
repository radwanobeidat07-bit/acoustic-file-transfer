import type { MfskParams } from './profiles';
import type { Demodulator, DemodulatorState, DemodulatorStatus, FrameSink } from './types';

export interface DemodulatorOptions {
  /** Preamble correlation (0..1, within-set) needed to declare acquisition. Random noise scores ≈ 1/M. */
  detectionThreshold?: number;
  /** Abandon any frame longer than this many bytes. */
  maxFrameBytes?: number;
  /** Early/late timing loop gain (fraction of measured error corrected per symbol). */
  timingGain?: number;
  /**
   * Per-tone channel equalisation exponent (0 = off, 1 = full; default 0.5, which
   * measured best under reverberation without hurting noise performance). Tone gains
   * are estimated from the preamble of each frame; decisions compare E_k / g_k^beta.
   */
  equalization?: number;
}

const EPS = 1e-20;
/** Total tone energy below this (amplitude^2) is treated as digital silence. */
const SILENCE = 1e-12;
/** Largest number of samples processed between state-machine runs (keeps history valid for any chunk size). */
const MAX_SUBCHUNK = 4096;

/**
 * Streaming tone-hopping MFSK demodulator.
 *
 * Signal path, per input sample:
 *   1. A bank of sliding single-bin DFTs (complex mixer + moving sum over W samples,
 *      i.e. a sliding Goertzel) gives the energy of every tone over the window ending
 *      at that sample. Energies are stored in a ring buffer, so decisions can be made
 *      at arbitrary (fractional-symbol) positions independent of input chunking.
 *   2. SEARCH: at every sample t, the preamble correlation is computed: the mean, over
 *      all preamble symbols, of (energy of the expected tone / energy of all tones in
 *      that symbol's set) at the position that symbol would occupy if the preamble
 *      ended at t. It is amplitude-independent and ignores echo energy that lands in
 *      other sets; noise scores ≈ 1/M, a clean preamble ≈ 1. A second, all-tone
 *      correlation must also exceed 2/K, which rejects steady interfering tones.
 *   3. ACQUIRE: after the threshold is crossed, the correlation is recorded for 1.5
 *      symbols and the centre of its plateau gives precise symbol timing. The
 *      received energy of each tone during the preamble gives a per-tone channel
 *      gain estimate (speaker/mic response, comb-filter notches from reflections).
 *   4. DATA: each symbol is decided by the strongest (equalised) tone of the active
 *      set at the symbol's window position. An early/late gate on the winning tone's energy
 *      tracks timing drift (sample-rate offset between devices). Bytes are assembled
 *      and the FrameSink is asked for the frame length once the header has arrived.
 */
export class MfskDemodulator implements Demodulator {
  private readonly K: number;
  private readonly M: number;
  /** Number of rotating tone sets. */
  private readonly S: number;
  private readonly P: number;
  private readonly L: number;
  private readonly W: number;
  private readonly H: number;
  private readonly mask: number;
  private readonly bits: number;
  private readonly threshold: number;
  private readonly maxFrameBytes: number;
  private readonly timingGain: number;
  private readonly delta: number;
  private readonly normalize: number;
  private readonly allGate: number;
  private readonly eqBeta: number;
  private readonly invGain: Float64Array;

  // Tone filter bank state.
  private readonly stepRe: Float64Array;
  private readonly stepIm: Float64Array;
  private readonly phRe: Float64Array;
  private readonly phIm: Float64Array;
  private readonly ringRe: Float64Array;
  private readonly ringIm: Float64Array;
  private readonly sumRe: Float64Array;
  private readonly sumIm: Float64Array;
  private ringPos = 0;
  private sinceRenorm = 0;

  // History (ring buffers indexed by absolute sample & mask).
  private readonly energy: Float32Array;
  private readonly total: Float32Array;
  /** Per-set total energy, [sample * S + set]. */
  private readonly setTotal: Float32Array;
  private written = 0;

  // Preamble template.
  private readonly preOffsets: Int32Array;
  private readonly preTones: Int32Array;
  private readonly preSets: Int32Array;
  private readonly historyGuard: number;

  // State machine.
  private st: DemodulatorState = 'search';
  private cursor = 0;
  private acqStart = 0;
  private acqCount = 0;
  private readonly acqVals: Float32Array;
  private anchor = 0;
  private tau = 0;
  private sym = 0;
  private preambleScore = 0;
  private readonly frameBuf: Uint8Array;
  private byteCount = 0;
  private bitAcc = 0;
  private bitCount = 0;
  private expected = 0;
  private contrastSum = 0;
  private confSum = 0;
  private weak = 0;

  // Stats.
  private recentPeak = 0;
  private framesCompleted = 0;
  private framesAbandoned = 0;
  private preamblesDetected = 0;

  constructor(
    readonly params: MfskParams,
    readonly sampleRate: number,
    private readonly sink: FrameSink,
    opts: DemodulatorOptions = {},
  ) {
    this.M = 1 << params.bitsPerSymbol;
    this.S = params.toneSets.length;
    this.K = this.S * this.M;
    this.bits = params.bitsPerSymbol;
    this.P = params.preamble.length;
    this.L = sampleRate / params.baud;
    this.W = Math.max(8, Math.round(params.windowFraction * this.L));
    this.threshold = opts.detectionThreshold ?? 0.5;
    this.maxFrameBytes = opts.maxFrameBytes ?? 4096;
    this.timingGain = opts.timingGain ?? 0.15;
    this.delta = (this.L - this.W) / 2 + this.W / 4;
    this.normalize = 4 / (this.W * this.W);
    this.allGate = 2 / this.K;
    this.eqBeta = opts.equalization ?? 0.5;
    this.invGain = new Float64Array(this.K).fill(1);

    const freqs = params.toneSets.flat();
    this.stepRe = new Float64Array(this.K);
    this.stepIm = new Float64Array(this.K);
    this.phRe = new Float64Array(this.K).fill(1);
    this.phIm = new Float64Array(this.K);
    for (let k = 0; k < this.K; k++) {
      const w = (2 * Math.PI * freqs[k]) / sampleRate;
      this.stepRe[k] = Math.cos(w);
      this.stepIm[k] = -Math.sin(w);
    }
    this.ringRe = new Float64Array(this.K * this.W);
    this.ringIm = new Float64Array(this.K * this.W);
    this.sumRe = new Float64Array(this.K);
    this.sumIm = new Float64Array(this.K);

    this.preOffsets = new Int32Array(this.P);
    this.preTones = new Int32Array(this.P);
    this.preSets = new Int32Array(this.P);
    for (let i = 0; i < this.P; i++) {
      this.preOffsets[i] = Math.round((this.P - 1 - i) * this.L);
      this.preSets[i] = i % this.S;
      this.preTones[i] = (i % this.S) * this.M + params.preamble[i];
    }
    // History must cover: preamble span + header-sized rewind span + a sub-chunk + margins.
    const needed = Math.ceil(this.L * (this.P + 200)) + 2 * MAX_SUBCHUNK + 4 * this.W;
    let H = 1;
    while (H < needed) H <<= 1;
    this.H = H;
    this.mask = H - 1;
    this.energy = new Float32Array(H * this.K);
    this.total = new Float32Array(H);
    this.setTotal = new Float32Array(H * this.S);
    this.historyGuard = this.preOffsets[0] + Math.ceil(this.delta) + 4;
    this.acqVals = new Float32Array(Math.ceil(1.5 * this.L));
    this.frameBuf = new Uint8Array(this.maxFrameBytes);
  }

  get symbolLength(): number {
    return this.L;
  }

  reset(): void {
    this.phRe.fill(1);
    this.phIm.fill(0);
    this.ringRe.fill(0);
    this.ringIm.fill(0);
    this.sumRe.fill(0);
    this.sumIm.fill(0);
    this.energy.fill(0);
    this.total.fill(0);
    this.setTotal.fill(0);
    this.invGain.fill(1);
    this.ringPos = 0;
    this.sinceRenorm = 0;
    this.written = 0;
    this.st = 'search';
    this.cursor = 0;
    this.recentPeak = 0;
    this.framesCompleted = 0;
    this.framesAbandoned = 0;
    this.preamblesDetected = 0;
  }

  push(samples: Float32Array): void {
    for (let off = 0; off < samples.length; off += MAX_SUBCHUNK) {
      this.filter(samples, off, Math.min(samples.length, off + MAX_SUBCHUNK));
      this.run();
    }
  }

  status(): DemodulatorStatus {
    const tones: number[] = new Array(this.K).fill(0);
    const n = Math.min(this.written, 1024);
    let count = 0;
    for (let s = this.written - n; s < this.written; s += 32) {
      const base = (s & this.mask) * this.K;
      for (let k = 0; k < this.K; k++) tones[k] += this.energy[base + k];
      count++;
    }
    if (count) for (let k = 0; k < this.K; k++) tones[k] /= count;
    const peak = this.recentPeak;
    this.recentPeak = 0;
    return {
      state: this.st,
      samplesProcessed: this.written,
      recentPeakScore: this.st === 'search' ? peak : Math.max(peak, this.preambleScore),
      toneEnergies: tones,
      frameBytes: this.st === 'data' ? this.byteCount : 0,
      framesCompleted: this.framesCompleted,
      framesAbandoned: this.framesAbandoned,
      preamblesDetected: this.preamblesDetected,
    };
  }

  /** Sliding single-bin DFT for every tone; writes energies for samples [written, written + (end-start)). */
  private filter(x: Float32Array, start: number, end: number): void {
    const { K, M, S, W, mask, stepRe, stepIm, phRe, phIm, ringRe, ringIm, sumRe, sumIm, energy, total, setTotal, normalize } = this;
    let pos = this.ringPos;
    let abs = this.written;
    for (let n = start; n < end; n++) {
      const v = x[n];
      const idx = abs & mask;
      const base = idx * K;
      const sbase = idx * S;
      let tot = 0;
      let setAcc = 0;
      for (let k = 0; k < K; k++) {
        const pr = phRe[k];
        const pi = phIm[k];
        const re = v * pr;
        const im = v * pi;
        const ri = k * W + pos;
        const sr = sumRe[k] + re - ringRe[ri];
        const si = sumIm[k] + im - ringIm[ri];
        ringRe[ri] = re;
        ringIm[ri] = im;
        sumRe[k] = sr;
        sumIm[k] = si;
        phRe[k] = pr * stepRe[k] - pi * stepIm[k];
        phIm[k] = pr * stepIm[k] + pi * stepRe[k];
        const e = (sr * sr + si * si) * normalize;
        energy[base + k] = e;
        tot += e;
        setAcc += e;
        if ((k + 1) % M === 0) {
          setTotal[sbase + (k + 1) / M - 1] = setAcc;
          setAcc = 0;
        }
      }
      total[idx] = tot;
      if (++pos === W) pos = 0;
      abs++;
    }
    this.ringPos = pos;
    this.written = abs;
    this.sinceRenorm += end - start;
    if (this.sinceRenorm >= 1024) {
      this.sinceRenorm = 0;
      for (let k = 0; k < K; k++) {
        const m = Math.hypot(phRe[k], phIm[k]);
        phRe[k] /= m;
        phIm[k] /= m;
      }
    }
  }

  /** Within-set preamble correlation for a preamble whose last symbol window ends at sample t. */
  private metric(t: number): number {
    const { P, K, S, mask, energy, setTotal, preOffsets, preTones, preSets } = this;
    let acc = 0;
    for (let i = 0; i < P; i++) {
      const s = t - preOffsets[i];
      if (s < 0) continue;
      const idx = s & mask;
      const tot = setTotal[idx * S + preSets[i]];
      if (tot > SILENCE) acc += energy[idx * K + preTones[i]] / tot;
    }
    return acc / P;
  }

  /** All-tone preamble correlation (expected tone's share of the energy of every tone). */
  private metricAll(t: number): number {
    const { P, K, mask, energy, total, preOffsets, preTones } = this;
    let acc = 0;
    for (let i = 0; i < P; i++) {
      const s = t - preOffsets[i];
      if (s < 0) continue;
      const idx = s & mask;
      const tot = total[idx];
      if (tot > SILENCE) acc += energy[idx * K + preTones[i]] / tot;
    }
    return acc / P;
  }

  private run(): void {
    const avail = this.written;
    for (;;) {
      if (this.st === 'search') {
        const minCursor = avail - this.H + this.historyGuard;
        if (this.cursor < minCursor) this.cursor = minCursor;
        let found = false;
        while (this.cursor < avail) {
          const m = this.metric(this.cursor);
          if (m > this.recentPeak) this.recentPeak = m;
          if (m >= this.threshold && this.metricAll(this.cursor) >= this.allGate) {
            this.st = 'acquire';
            this.acqStart = this.cursor;
            this.acqCount = 0;
            found = true;
            break;
          }
          this.cursor++;
        }
        if (!found) return;
      }

      if (this.st === 'acquire') {
        const len = this.acqVals.length;
        while (this.acqCount < len && this.acqStart + this.acqCount < avail) {
          this.acqVals[this.acqCount] = this.metric(this.acqStart + this.acqCount);
          this.acqCount++;
        }
        if (this.acqCount < len) return;
        let best = 0;
        let bi = 0;
        for (let i = 0; i < len; i++) {
          if (this.acqVals[i] > best) {
            best = this.acqVals[i];
            bi = i;
          }
        }
        const level = 0.9 * best;
        let lo = bi;
        let hi = bi;
        while (lo > 0 && this.acqVals[lo - 1] >= level) lo--;
        while (hi < len - 1 && this.acqVals[hi + 1] >= level) hi++;
        if (best > this.recentPeak) this.recentPeak = best;
        this.anchor = this.acqStart + (lo + hi) / 2;
        this.preambleScore = best;
        this.beginFrame();
      }

      if (this.st === 'data') {
        if (!this.demodSymbols(avail)) return;
      }
    }
  }

  private beginFrame(): void {
    this.st = 'data';
    this.tau = 0;
    this.sym = 0;
    this.byteCount = 0;
    this.bitAcc = 0;
    this.bitCount = 0;
    this.expected = 0;
    this.contrastSum = 0;
    this.confSum = 0;
    this.weak = 0;
    this.estimateGains();
    this.preamblesDetected++;
    this.sink.locked?.({ startSample: this.frameStartSample(), preambleScore: this.preambleScore });
  }

  /** Per-tone channel gain from the preamble symbols just acquired. */
  private estimateGains(): void {
    const { K, P, L, W, mask, energy, invGain } = this;
    if (this.eqBeta <= 0) {
      invGain.fill(1);
      return;
    }
    const sum = new Float64Array(K);
    const cnt = new Uint16Array(K);
    const halfFlat = (L - W) / 2;
    for (let i = 0; i < P; i++) {
      const d = Math.round(this.anchor - (P - 1 - i) * L + halfFlat);
      if (d < 0 || d < this.written - this.H) continue;
      const k = this.preTones[i];
      sum[k] += energy[(d & mask) * K + k];
      cnt[k]++;
    }
    let mean = 0;
    let n = 0;
    for (let k = 0; k < K; k++) {
      if (cnt[k]) {
        sum[k] /= cnt[k];
        mean += sum[k];
        n++;
      }
    }
    mean = n ? mean / n : 0;
    if (!(mean > SILENCE)) {
      invGain.fill(1);
      return;
    }
    for (let k = 0; k < K; k++) {
      const g = cnt[k] ? Math.max(sum[k] / mean, 0.03) : 1;
      invGain[k] = Math.pow(g, -this.eqBeta);
    }
  }

  private frameStartSample(): number {
    return Math.round(this.anchor + (this.L - this.W) / 2 - this.P * this.L + 1);
  }

  /** Returns true if the state changed (frame finished/abandoned) and the caller should loop. */
  private demodSymbols(avail: number): boolean {
    const { L, W, M, K, mask, energy, delta } = this;
    const halfFlat = (L - W) / 2;
    for (;;) {
      const c = this.anchor + (this.sym + 1) * L + this.tau;
      const late = Math.round(c + delta);
      if (late >= avail) return false;
      const d = Math.round(c + halfFlat);
      const early = Math.round(c - delta);
      const base = ((this.P + this.sym) % this.S) * M;

      const di = (d & mask) * K + base;
      const invGain = this.invGain;
      let best = -1;
      let bv = 0;
      let sum = 0;
      for (let v = 0; v < M; v++) {
        const e = energy[di + v] * invGain[base + v];
        sum += e;
        if (e > best) {
          best = e;
          bv = v;
        }
      }
      const others = (sum - best) / (M - 1);
      this.contrastSum += 10 * Math.log10((best + EPS) / (others + EPS));
      const conf = best / (sum + EPS);
      this.confSum += conf;
      if (conf < 0.6) this.weak++;

      const eE = energy[(early & mask) * K + base + bv];
      const eL = energy[(late & mask) * K + base + bv];
      const err = (eL - eE) / (eL + eE + EPS);
      this.tau += this.timingGain * err * (W / 4);

      this.sym++;
      this.bitAcc = (this.bitAcc << this.bits) | bv;
      this.bitCount += this.bits;
      if (this.bitCount >= 8) {
        this.bitCount -= 8;
        this.frameBuf[this.byteCount++] = (this.bitAcc >> this.bitCount) & 0xff;
        this.bitAcc &= (1 << this.bitCount) - 1;

        if (this.expected === 0) {
          const r = this.sink.frameLength(this.frameBuf, this.byteCount);
          if (r < 0 || r > this.maxFrameBytes || (r === 0 && this.byteCount >= this.maxFrameBytes)) {
            this.abandon();
            return true;
          }
          if (r > 0) this.expected = r;
        }
        if (this.expected > 0 && this.byteCount >= this.expected) {
          const endSample = Math.round(c + halfFlat);
          const n = this.sym;
          this.framesCompleted++;
          this.st = 'search';
          this.cursor = endSample + 1;
          this.sink.frame(this.frameBuf.slice(0, this.expected), {
            startSample: this.frameStartSample(),
            endSample,
            contrastDb: this.contrastSum / n,
            meanConfidence: this.confSum / n,
            weakSymbols: this.weak,
            timingCorrection: this.tau,
            preambleScore: this.preambleScore,
          });
          return true;
        }
      }
    }
  }

  private abandon(): void {
    this.framesAbandoned++;
    this.sink.abandoned?.({
      startSample: this.frameStartSample(),
      bytesReceived: this.byteCount,
      preambleScore: this.preambleScore,
    });
    // Rewind: resume searching just after the (possibly false) preamble, so a genuine
    // preamble that overlapped the false lock is not missed.
    this.st = 'search';
    this.cursor = Math.round(this.anchor + this.L / 2);
  }
}

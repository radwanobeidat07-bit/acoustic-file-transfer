import { demapSymbol, mapSymbol, writeLlrsGeneric, type BitsPerCarrier } from '../../dsp/constellation';
import { getFFT } from '../../dsp/fft';
import { codedLength, viterbiDecode, type CodeRate } from '../../dsp/convolutional';
import { deinterleave, permutation, scramble, SCRAMBLE_HEADER, SCRAMBLE_PAYLOAD } from '../../dsp/interleaver';
import { payloadSymbolCount } from './ofdmModulator';
import { burstPayloadBytes, decodeBurstHeader, decodeBurstHeaderV3, type BurstHeader } from './burstHeader';
import {
  BOOT_CP,
  BOOT_FFT,
  BOOT_HEADER_SYMBOLS,
  BOOT_HEADER_SYMBOLS_V3,
  BURST_HEADER_BYTES_V3,
  bootSymbols,
  BOOT_PLAN,
  BOOT_SYMBOL,
  BURST_HEADER_BYTES,
  BURST_HEADER_PARITY,
  PAYLOAD_TRAINING,
  planFromBins,
  type CarrierPlan,
} from './params';
import { bootTrainingBody, SALT_BOOT_TRAIN, SALT_PAYLOAD_TRAIN, trainingSpectrum } from './symbols';

export type OfdmState = 'search' | 'acquire' | 'header' | 'payload';

export interface OfdmBurstInfo {
  startSample: number;
  endSample: number;
  header: BurstHeader;
  /** Schmidl–Cox plateau correlation (0..1). */
  syncScore: number;
  /** Normalised matched-filter peak on the bootstrap training symbol (0..1). */
  timingScore: number;
  /** Mean per-carrier SNR from the payload training pair, dB. */
  snrDb: number;
  /** RMS error vector magnitude of payload data carriers, dB (20·log10). */
  evmDb: number;
  carrierBins: Int32Array;
  carrierSnrDb: Float32Array;
  /**
   * Per active carrier quality, dB: decision-directed SNR (1 / mean squared error of
   * equalised data points, i.e. includes ISI and distortion) for data carriers, and the
   * training-pair SNR for pilots and disabled carriers.
   */
  carrierQualityDb: Float32Array;
  /** Bits carried by each active carrier in this burst (0 for pilots and disabled carriers). */
  carrierBits: Uint8Array;
  channelDb: Float32Array;
  pilotMask: Uint8Array;
  /** Sample of equalised data-carrier points (interleaved re, im). */
  constellation: Float32Array;
  /** Estimated sampling clock offset between devices, ppm (from timing drift). */
  clockPpm: number;
  /** Total FFT-window re-alignment applied during the burst, samples. */
  windowShift: number;
  symbols: number;
}

export interface OfdmSink {
  burst(payload: Uint8Array, header: BurstHeader, info: OfdmBurstInfo): void;
  locked?(info: { startSample: number; syncScore: number; timingScore: number }): void;
  abandoned?(info: { startSample: number; reason: string; syncScore: number }): void;
}

export interface OfdmDemodOptions {
  /** Schmidl–Cox correlation needed to start acquisition. */
  syncThreshold?: number;
  /** Minimum normalised matched-filter peak to accept fine timing. */
  timingThreshold?: number;
  /** Pilot-based channel tracking gain per symbol (0 disables). */
  trackingGain?: number;
}

export interface OfdmStatus {
  state: OfdmState;
  samplesProcessed: number;
  recentSyncScore: number;
  bursts: number;
  headerFailures: number;
  timingFailures: number;
  lastBurst: OfdmBurstInfo | null;
}

const RING = 1 << 17;
const MASK = RING - 1;
const L = BOOT_FFT / 2;
const MAX_SUBCHUNK = 4096;

/** RBJ biquad, direct form I. */
class Biquad {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  constructor(
    private b0: number,
    private b1: number,
    private b2: number,
    private a1: number,
    private a2: number,
  ) {}
  static make(type: 'hp' | 'lp', f: number, q: number, fs: number): Biquad {
    const w = (2 * Math.PI * f) / fs;
    const cs = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    if (type === 'lp') return new Biquad((1 - cs) / 2 / a0, (1 - cs) / a0, (1 - cs) / 2 / a0, (-2 * cs) / a0, (1 - alpha) / a0);
    return new Biquad((1 + cs) / 2 / a0, -(1 + cs) / a0, (1 + cs) / 2 / a0, (-2 * cs) / a0, (1 - alpha) / a0);
  }
  step(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/**
 * Streaming OFDM burst receiver operating at OFDM_RATE (48 kHz). Feed it samples of
 * any chunk size; it finds bursts in continuous audio, decodes their bootstrap header,
 * and demodulates the payload with the configuration the header announces.
 */
export class OfdmDemodulator {
  private readonly ring = new Float32Array(RING);
  private readonly filt = new Float32Array(RING);
  private readonly bp: Biquad[];
  private written = 0;
  private st: OfdmState = 'search';
  private cursor = 0;
  private readonly syncThr: number;
  private readonly timingThr: number;
  private readonly trackGain: number;

  // Schmidl–Cox running sums at position scD.
  private scD = -1;
  private scP = 0;
  private scE1 = 0;
  private scE2 = 0;
  private scSteps = 0;

  // Acquisition.
  private acqStart = 0;
  private readonly acqVals = new Float32Array(3 * L);
  private acqCount = 0;
  private syncScore = 0;
  private timingScore = 0;
  /** Start of the burst (first sample of the preamble's cyclic prefix). */
  private burstStart = 0;
  private resumeAt = 0;

  // Bootstrap / header.
  private bootH: Float64Array[] = [new Float64Array(0), new Float64Array(0)];
  private hdrSym = 0;
  /** Equalised header data-carrier values (re, im) for all header symbols. */
  private hdrZ = new Float64Array(0);
  private v2Tried = false;
  private v2Reason = '';
  private headerVersion: 2 | 3 = 2;
  private bootW = new Float64Array(0);

  // Payload.
  private header: BurstHeader | null = null;
  private plan: CarrierPlan | null = null;
  private sym = 0;
  private nPaySym = 0;
  private payH: Float64Array[] = [new Float64Array(0), new Float64Array(0)];
  private trainY: Float64Array[] = [];
  private noise = new Float64Array(0);
  private snrLin = new Float64Array(0);
  /** Hard-decision bit stream (uncoded bursts). */
  private hardBits = new Uint8Array(0);
  private bitPos = 0;
  /** Decision-directed squared error per data carrier. */
  private ddErr = new Float64Array(0);
  private ddCnt = new Uint32Array(0);
  private llr = new Float32Array(0);
  private li = 0;
  /** Per-carrier noise variance in the equalised domain (tracked from decision errors). */
  private nvar = new Float64Array(0);
  private shift = 0;
  private driftPts: Array<[number, number]> = [];
  private evmSum = 0;
  private evmCount = 0;
  private constel: number[] = [];

  // Stats.
  private recentSync = 0;
  private bursts = 0;
  private headerFailures = 0;
  private timingFailures = 0;
  private lastBurst: OfdmBurstInfo | null = null;

  // Scratch FFT buffers.
  private fre = new Float64Array(2048);
  private fim = new Float64Array(2048);

  constructor(
    private readonly sink: OfdmSink,
    opts: OfdmDemodOptions = {},
  ) {
    this.syncThr = opts.syncThreshold ?? 0.55;
    this.timingThr = opts.timingThreshold ?? 0.15;
    this.trackGain = opts.trackingGain ?? 0.15;
    // Band-pass (≈1.3–6.3 kHz, 4th-order Butterworth each side) for detection only.
    this.bp = [
      Biquad.make('hp', 1300, 0.5412, 48000),
      Biquad.make('hp', 1300, 1.3066, 48000),
      Biquad.make('lp', 6300, 0.5412, 48000),
      Biquad.make('lp', 6300, 1.3066, 48000),
    ];
  }

  status(): OfdmStatus {
    const s = this.recentSync;
    this.recentSync = 0;
    return {
      state: this.st,
      samplesProcessed: this.written,
      recentSyncScore: this.st === 'search' ? s : Math.max(s, this.syncScore),
      bursts: this.bursts,
      headerFailures: this.headerFailures,
      timingFailures: this.timingFailures,
      lastBurst: this.lastBurst,
    };
  }

  push(x: Float32Array): void {
    for (let off = 0; off < x.length; off += MAX_SUBCHUNK) {
      const end = Math.min(x.length, off + MAX_SUBCHUNK);
      for (let i = off; i < end; i++) {
        const v = x[i];
        let f = v;
        for (const b of this.bp) f = b.step(f);
        const idx = this.written & MASK;
        this.ring[idx] = v;
        this.filt[idx] = f;
        this.written++;
      }
      this.run();
    }
  }

  // ------------------------------------------------------------------ search
  private scReset(d: number): void {
    let p = 0;
    let e1 = 0;
    let e2 = 0;
    const f = this.filt;
    for (let m = 0; m < L; m++) {
      const a = f[(d + m) & MASK];
      const b = f[(d + m + L) & MASK];
      p += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    this.scD = d;
    this.scP = p;
    this.scE1 = e1;
    this.scE2 = e2;
    this.scSteps = 0;
  }

  /** Schmidl–Cox normalised correlation between the windows [d, d+L) and [d+L, d+2L). */
  private scMetric(d: number): number {
    if (d !== this.scD + 1 || this.scSteps > 2048) this.scReset(d);
    else {
      const f = this.filt;
      const a0 = f[(d - 1) & MASK];
      const b0 = f[(d - 1 + L) & MASK];
      const c0 = f[(d - 1 + 2 * L) & MASK];
      this.scP += b0 * c0 - a0 * b0;
      this.scE1 += b0 * b0 - a0 * a0;
      this.scE2 += c0 * c0 - b0 * b0;
      this.scD = d;
      this.scSteps++;
    }
    const den = Math.sqrt(Math.max(this.scE1, 0) * Math.max(this.scE2, 0));
    if (den < L * 1e-9) return 0;
    return this.scP / den;
  }

  private run(): void {
    for (;;) {
      if (this.st === 'search') {
        const minCursor = this.written - RING + 8 * BOOT_SYMBOL;
        if (this.cursor < minCursor) this.cursor = minCursor;
        if (this.cursor < 0) this.cursor = 0;
        let found = false;
        while (this.cursor + 2 * L <= this.written) {
          const c = this.scMetric(this.cursor);
          if (c > this.recentSync) this.recentSync = c;
          if (c >= this.syncThr) {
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
        if (!this.acquire()) return;
        continue;
      }
      if (this.st === 'header') {
        if (!this.decodeHeader()) return;
        continue;
      }
      if (this.st === 'payload') {
        if (!this.decodePayload()) return;
        continue;
      }
    }
  }

  // ------------------------------------------------------------------ acquire
  private acquire(): boolean {
    const len = this.acqVals.length;
    while (this.acqCount < len && this.acqStart + this.acqCount + 2 * L <= this.written) {
      this.acqVals[this.acqCount] = this.scMetric(this.acqStart + this.acqCount);
      this.acqCount++;
    }
    if (this.acqCount < len) return false;
    let best = 0;
    let bi = 0;
    for (let i = 0; i < len; i++) {
      if (this.acqVals[i] > best) {
        best = this.acqVals[i];
        bi = i;
      }
    }
    let hi = bi;
    while (hi < len - 1 && this.acqVals[hi + 1] >= 0.9 * best) hi++;
    this.syncScore = best;
    if (best > this.recentSync) this.recentSync = best;
    // The plateau ends where the preamble body starts (CP == L makes CP|A|A periodic).
    const s0 = this.acqStart + hi;
    const expectTrain = s0 + 2 * L + BOOT_CP; // body of the bootstrap training symbol
    const need = expectTrain + 160 + BOOT_FFT;
    if (need > this.written) return false; // wait for more samples (acqVals kept)

    // Fine timing: normalised cross-correlation with the training symbol body.
    const tmpl = bootTrainingBody();
    let tE = 0;
    for (let t = 0; t < BOOT_FFT; t++) tE += tmpl[t] * tmpl[t];
    let bestC = 0;
    let bestTau = 0;
    for (let tau = -160; tau <= 160; tau++) {
      const base = expectTrain + tau;
      let acc = 0;
      let e = 0;
      for (let t = 0; t < BOOT_FFT; t++) {
        const v = this.ring[(base + t) & MASK];
        acc += v * tmpl[t];
        e += v * v;
      }
      const c = Math.abs(acc) / Math.sqrt(e * tE + 1e-30);
      if (c > bestC) {
        bestC = c;
        bestTau = tau;
      }
    }
    this.timingScore = bestC;
    this.resumeAt = this.acqStart + hi + 1;
    if (bestC < this.timingThr) {
      this.timingFailures++;
      this.sink.abandoned?.({ startSample: s0, reason: `fine timing failed (peak ${bestC.toFixed(2)})`, syncScore: best });
      this.st = 'search';
      this.cursor = this.resumeAt;
      return true;
    }
    this.burstStart = expectTrain + bestTau - BOOT_FFT - 2 * BOOT_CP;
    this.sink.locked?.({ startSample: this.burstStart, syncScore: best, timingScore: bestC });
    this.st = 'header';
    this.hdrSym = 0;
    this.hdrZ = new Float64Array(2 * BOOT_HEADER_SYMBOLS_V3 * BOOT_PLAN.data.length);
    this.v2Tried = false;
    return true;
  }

  // ------------------------------------------------------------------ FFT helpers
  /** FFT of the window starting at absolute sample `start`; returns values on `bins`. */
  private fftAt(start: number, n: number, bins: Int32Array, outRe: Float64Array, outIm: Float64Array): void {
    const re = this.fre.subarray(0, n);
    const im = this.fim.subarray(0, n);
    for (let t = 0; t < n; t++) {
      re[t] = this.ring[(start + t) & MASK];
      im[t] = 0;
    }
    getFFT(n).forward(re, im);
    for (let i = 0; i < bins.length; i++) {
      outRe[i] = re[bins[i]];
      outIm[i] = im[bins[i]];
    }
  }

  private static backoff(cp: number): number {
    return Math.min(8, cp >> 3);
  }

  /**
   * Equalise one symbol: Y/H, then remove timing slope, common phase and gain measured
   * on pilots. Returns the measured residual delay (samples). Writes equalised values
   * in place into (yr, yi).
   */
  private equalize(plan: CarrierPlan, yr: Float64Array, yi: Float64Array, H: Float64Array[], weight: Float64Array, track: boolean): number {
    const { active, pilots, pilotValues, pilotSpacing, fftSize } = plan;
    const [hr, hiArr] = H;
    // Pilot index positions within active.
    const lo = plan.loBin;
    const pr = new Float64Array(pilots.length);
    const pim = new Float64Array(pilots.length);
    const pw = new Float64Array(pilots.length);
    for (let j = 0; j < pilots.length; j++) {
      const i = pilots[j] - lo;
      const d = hr[i] * hr[i] + hiArr[i] * hiArr[i] + 1e-30;
      // p = Y / (H * X), X = ±1
      const zr = (yr[i] * hr[i] + yi[i] * hiArr[i]) / d;
      const zi = (yi[i] * hr[i] - yr[i] * hiArr[i]) / d;
      pr[j] = zr * pilotValues[j];
      pim[j] = zi * pilotValues[j];
      pw[j] = weight[i];
    }
    // Timing slope from consecutive equally spaced pilots.
    let sr = 0;
    let si = 0;
    for (let j = 0; j + 1 < pilots.length; j++) {
      if (pilots[j + 1] - pilots[j] !== pilotSpacing) continue;
      const w = Math.min(pw[j], pw[j + 1]);
      sr += w * (pr[j + 1] * pr[j] + pim[j + 1] * pim[j]);
      si += w * (pim[j + 1] * pr[j] - pr[j + 1] * pim[j]);
    }
    const delay = -(Math.atan2(si, sr) * fftSize) / (2 * Math.PI * pilotSpacing);
    // Common phase and gain after removing the slope.
    let cr = 0;
    let ci = 0;
    let gSum = 0;
    let wSum = 0;
    for (let j = 0; j < pilots.length; j++) {
      const a = (2 * Math.PI * pilots[j] * delay) / fftSize;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const r = pr[j] * c - pim[j] * s;
      const i = pr[j] * s + pim[j] * c;
      pr[j] = r;
      pim[j] = i;
      cr += pw[j] * r;
      ci += pw[j] * i;
      gSum += pw[j] * Math.hypot(r, i);
      wSum += pw[j];
    }
    const phi = Math.atan2(ci, cr);
    const gain = wSum > 0 ? gSum / wSum : 1;
    const cphi = Math.cos(-phi) / (gain || 1);
    const sphi = Math.sin(-phi) / (gain || 1);
    // Equalise every active carrier.
    for (let i = 0; i < active.length; i++) {
      const k = active[i];
      const d = hr[i] * hr[i] + hiArr[i] * hiArr[i];
      if (d < 1e-24) {
        yr[i] = 0;
        yi[i] = 0;
        continue;
      }
      let zr = (yr[i] * hr[i] + yi[i] * hiArr[i]) / d;
      let zi = (yi[i] * hr[i] - yr[i] * hiArr[i]) / d;
      const a = (2 * Math.PI * k * delay) / fftSize;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const r1 = zr * c - zi * s;
      const i1 = zr * s + zi * c;
      zr = r1 * cphi - i1 * sphi;
      zi = r1 * sphi + i1 * cphi;
      yr[i] = zr;
      yi[i] = zi;
    }
    // Slow pilot-based channel tracking: fold residual pilot errors (interpolated
    // across frequency) back into H.
    if (track && this.trackGain > 0 && pilots.length >= 2) {
      const g = this.trackGain;
      let j = 0;
      for (let i = 0; i < active.length; i++) {
        const k = active[i];
        while (j + 1 < pilots.length - 1 && pilots[j + 1] <= k) j++;
        const k0 = pilots[j];
        const k1 = pilots[Math.min(j + 1, pilots.length - 1)];
        const t = k1 === k0 ? 0 : Math.min(1, Math.max(0, (k - k0) / (k1 - k0)));
        const j1 = Math.min(j + 1, pilots.length - 1);
        // Residual (after common corrections) at the two pilots.
        const er0 = (pr[j] * cphi - pim[j] * sphi) * (gain || 1);
        const ei0 = (pr[j] * sphi + pim[j] * cphi) * (gain || 1);
        const er1 = (pr[j1] * cphi - pim[j1] * sphi) * (gain || 1);
        const ei1 = (pr[j1] * sphi + pim[j1] * cphi) * (gain || 1);
        const er = (er0 * (1 - t) + er1 * t) / (gain || 1);
        const ei = (ei0 * (1 - t) + ei1 * t) / (gain || 1);
        // H <- H * (1 + g*(e - 1))
        const fr = 1 + g * (er - 1);
        const fi = g * ei;
        const nr = hr[i] * fr - hiArr[i] * fi;
        const ni = hr[i] * fi + hiArr[i] * fr;
        hr[i] = nr;
        hiArr[i] = ni;
      }
    }
    return delay;
  }

  // ------------------------------------------------------------------ header
  private decodeHeader(): boolean {
    const plan = BOOT_PLAN;
    const nb = plan.active.length;
    const bo = OfdmDemodulator.backoff(BOOT_CP);
    // Bootstrap training (symbol 1).
    if (this.hdrSym === 0) {
      const w = this.burstStart + BOOT_SYMBOL + BOOT_CP - bo;
      if (w + BOOT_FFT > this.written) return false;
      const yr = new Float64Array(nb);
      const yi = new Float64Array(nb);
      this.fftAt(w, BOOT_FFT, plan.active, yr, yi);
      const t = trainingSpectrum(plan.active, SALT_BOOT_TRAIN);
      const hr = new Float64Array(nb);
      const hiA = new Float64Array(nb);
      for (let i = 0; i < nb; i++) {
        // H = Y / X, |X| = 1
        hr[i] = yr[i] * t.re[i] + yi[i] * t.im[i];
        hiA[i] = yi[i] * t.re[i] - yr[i] * t.im[i];
      }
      this.bootH = [hr, hiA];
      this.bootW = new Float64Array(nb);
      for (let i = 0; i < nb; i++) this.bootW[i] = hr[i] * hr[i] + hiA[i] * hiA[i];
      this.hdrSym = 1;
    }
    while (this.hdrSym <= BOOT_HEADER_SYMBOLS_V3) {
      // After the V2 header length, try a V2 header first (backward compatibility).
      if (this.hdrSym - 1 === BOOT_HEADER_SYMBOLS && !this.v2Tried) {
        this.v2Tried = true;
        const r2 = decodeBurstHeader(this.softHeader(BOOT_HEADER_SYMBOLS, BURST_HEADER_BYTES + BURST_HEADER_PARITY));
        if (r2.ok) {
          this.headerVersion = 2;
          this.beginPayload(r2.header);
          return true;
        }
        this.v2Reason = r2.reason;
      }
      const w = this.burstStart + (1 + this.hdrSym) * BOOT_SYMBOL + BOOT_CP - bo;
      if (w + BOOT_FFT > this.written) return false;
      const yr = new Float64Array(nb);
      const yi = new Float64Array(nb);
      this.fftAt(w, BOOT_FFT, plan.active, yr, yi);
      this.equalize(plan, yr, yi, this.bootH, this.bootW, false);
      const base = (this.hdrSym - 1) * plan.data.length;
      for (let j = 0; j < plan.data.length; j++) {
        const i = plan.data[j] - plan.loBin;
        this.hdrZ[2 * (base + j)] = yr[i];
        this.hdrZ[2 * (base + j) + 1] = yi[i];
      }
      this.hdrSym++;
    }
    const r = decodeBurstHeaderV3(this.softHeader(BOOT_HEADER_SYMBOLS_V3, BURST_HEADER_BYTES_V3 + BURST_HEADER_PARITY));
    if (!r.ok) {
      this.headerFailures++;
      this.sink.abandoned?.({ startSample: this.burstStart, reason: this.v2Reason || r.reason, syncScore: this.syncScore });
      this.st = 'search';
      this.cursor = this.resumeAt;
      return true;
    }
    this.headerVersion = 3;
    this.beginPayload(r.header);
    return true;
  }

  /**
   * Soft-decode the first `nSym` header symbols into `bytes` coded header bytes.
   * Decision-directed reliability: per-carrier BPSK error variance over those symbols
   * (captures noise *and* beyond-CP echo interference on each carrier).
   */
  private softHeader(nSym: number, bytes: number): Uint8Array {
    const nd = BOOT_PLAN.data.length;
    const varK = new Float64Array(nd);
    for (let s = 0; s < nSym; s++) {
      for (let j = 0; j < nd; j++) {
        const re = this.hdrZ[2 * (s * nd + j)];
        const im = this.hdrZ[2 * (s * nd + j) + 1];
        varK[j] += (re - (re < 0 ? -1 : 1)) ** 2 + im * im;
      }
    }
    const llr = new Float32Array(nSym * nd);
    for (let s = 0; s < nSym; s++) {
      for (let j = 0; j < nd; j++) llr[s * nd + j] = this.hdrZ[2 * (s * nd + j)] / Math.max(varK[j] / nSym, 1e-3);
    }
    return softDecode(llr, bytes, 1, SCRAMBLE_HEADER);
  }

  // ------------------------------------------------------------------ payload
  private beginPayload(h: BurstHeader): void {
    const plan = planFromBins(h.fftSize, h.cpLength, h.loBin, h.hiBin, h.pilotSpacing, h.bitsPerCarrier, h.bitMap ?? null);
    this.header = h;
    this.plan = plan;
    const bytes = burstPayloadBytes(h);
    this.nPaySym = payloadSymbolCount(plan, bytes, h.codeRate);
    this.hardBits = new Uint8Array(Math.ceil((this.nPaySym * plan.bitsPerSymbol) / 8));
    this.bitPos = 0;
    this.ddErr = new Float64Array(plan.data.length);
    this.ddCnt = new Uint32Array(plan.data.length);
    this.llr = h.codeRate ? new Float32Array(this.nPaySym * plan.bitsPerSymbol) : new Float32Array(0);
    this.li = 0;
    this.sym = 0;
    this.shift = 0;
    this.trainY = [];
    this.driftPts = [];
    this.evmSum = 0;
    this.evmCount = 0;
    this.constel = [];
    this.st = 'payload';
  }

  private symbolWindow(i: number): number {
    const plan = this.plan!;
    const base = this.burstStart + bootSymbols(this.headerVersion) * BOOT_SYMBOL;
    return base + i * plan.symbolSamples + plan.cpLength - OfdmDemodulator.backoff(plan.cpLength) + this.shift;
  }

  private decodePayload(): boolean {
    const plan = this.plan!;
    const nb = plan.active.length;
    const N = plan.fftSize;
    const total = PAYLOAD_TRAINING + this.nPaySym;
    while (this.sym < total) {
      const w = this.symbolWindow(this.sym);
      if (w + N > this.written) return false;
      const yr = new Float64Array(nb);
      const yi = new Float64Array(nb);
      this.fftAt(w, N, plan.active, yr, yi);
      if (this.sym < PAYLOAD_TRAINING) {
        this.trainY.push(yr, yi);
        this.sym++;
        if (this.sym === PAYLOAD_TRAINING) this.estimateChannel();
        continue;
      }
      const delay = this.equalize(plan, yr, yi, this.payH, this.snrLin, true);
      this.driftPts.push([this.sym, this.shift + delay]);
      // Re-align the FFT window when accumulated drift exceeds 2 samples.
      if (Math.abs(delay) > 2) this.shift += Math.round(delay);
      const coded = this.header!.codeRate !== 0;
      for (let j = 0; j < plan.data.length; j++) {
        const nb = plan.carrierBits[j];
        if (nb === 0) continue;
        const bits = nb as BitsPerCarrier;
        const i = plan.data[j] - plan.loBin;
        const v = demapSymbol(yr[i], yi[i], bits);
        const [cr, ci] = mapSymbol(v, bits);
        const e2 = (yr[i] - cr) ** 2 + (yi[i] - ci) ** 2;
        this.evmSum += e2;
        this.evmCount++;
        this.ddErr[j] += e2;
        this.ddCnt[j]++;
        if (coded) {
          // Soft bits weighted by this carrier's reliability (1 / noise variance).
          const w = 1 / this.nvar[i];
          this.li = writeLlrsGeneric(this.llr, this.li, yr[i], yi[i], bits, w);
          this.nvar[i] = 0.95 * this.nvar[i] + 0.05 * Math.max(e2, 1e-4);
        } else {
          for (let b = bits - 1; b >= 0; b--, this.bitPos++) if ((v >> b) & 1) this.hardBits[this.bitPos >> 3] |= 1 << (7 - (this.bitPos & 7));
        }
        if (this.constel.length < 1600 && (j * 7 + this.sym) % 3 === 0) this.constel.push(yr[i], yi[i]);
      }
      this.sym++;
    }
    this.finishBurst();
    return true;
  }

  private estimateChannel(): void {
    const plan = this.plan!;
    const nb = plan.active.length;
    const [y1r, y1i, y2r, y2i] = this.trainY;
    const t = trainingSpectrum(plan.active, SALT_PAYLOAD_TRAIN);
    const hr = new Float64Array(nb);
    const hi = new Float64Array(nb);
    const nraw = new Float64Array(nb);
    for (let i = 0; i < nb; i++) {
      const ar = (y1r[i] + y2r[i]) / 2;
      const ai = (y1i[i] + y2i[i]) / 2;
      hr[i] = ar * t.re[i] + ai * t.im[i];
      hi[i] = ai * t.re[i] - ar * t.im[i];
      nraw[i] = ((y1r[i] - y2r[i]) ** 2 + (y1i[i] - y2i[i]) ** 2) / 2;
    }
    // Smooth the (very noisy) single-sample noise estimate over ±3 carriers.
    this.noise = new Float64Array(nb);
    this.snrLin = new Float64Array(nb);
    let meanH = 0;
    for (let i = 0; i < nb; i++) meanH += hr[i] * hr[i] + hi[i] * hi[i];
    meanH /= nb;
    for (let i = 0; i < nb; i++) {
      let s = 0;
      let c = 0;
      for (let j = Math.max(0, i - 3); j <= Math.min(nb - 1, i + 3); j++) {
        s += nraw[j];
        c++;
      }
      this.noise[i] = Math.max(s / c, meanH * 1e-6);
      this.snrLin[i] = (hr[i] * hr[i] + hi[i] * hi[i]) / this.noise[i];
    }
    this.nvar = new Float64Array(nb);
    for (let i = 0; i < nb; i++) this.nvar[i] = Math.min(4, Math.max(1e-4, 1 / this.snrLin[i]));
    this.payH = [hr, hi];
  }

  private finishBurst(): void {
    const plan = this.plan!;
    const h = this.header!;
    const bytes = burstPayloadBytes(h);
    const filledLen = Math.ceil((this.nPaySym * plan.bitsPerSymbol) / 8);
    let payload: Uint8Array;
    if (!h.codeRate) {
      payload = scramble(this.hardBits.subarray(0, filledLen), SCRAMBLE_PAYLOAD).subarray(0, bytes);
    } else {
      payload = softDecode(this.llr, bytes, h.codeRate as Exclude<CodeRate, 0>, SCRAMBLE_PAYLOAD);
    }
    if (h.interleaved) payload = deinterleave(payload);
    // Clock drift: slope of total delay vs symbol index.
    let ppm = 0;
    const n = this.driftPts.length;
    if (n >= 4) {
      let sx = 0;
      let sy = 0;
      let sxx = 0;
      let sxy = 0;
      for (const [x, y] of this.driftPts) {
        sx += x;
        sy += y;
        sxx += x * x;
        sxy += x * y;
      }
      const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1);
      ppm = (slope / plan.symbolSamples) * 1e6;
    }
    const nb = plan.active.length;
    const carrierSnrDb = new Float32Array(nb);
    const carrierQualityDb = new Float32Array(nb);
    const carrierBitsActive = new Uint8Array(nb);
    const dataIdx = new Map(Array.from(plan.data, (k, j) => [k, j]));
    const channelDb = new Float32Array(nb);
    const pilotMask = new Uint8Array(nb);
    const pset = new Set(plan.pilots);
    let snrSum = 0;
    const [hr, hi] = this.payH;
    for (let i = 0; i < nb; i++) {
      carrierSnrDb[i] = 10 * Math.log10(this.snrLin[i] + 1e-12);
      const j = dataIdx.get(plan.active[i]);
      carrierQualityDb[i] = j !== undefined && this.ddCnt[j] > 0 ? 10 * Math.log10(this.ddCnt[j] / Math.max(this.ddErr[j], 1e-9)) : carrierSnrDb[i];
      carrierBitsActive[i] = j !== undefined ? plan.carrierBits[j] : 0;
      channelDb[i] = 10 * Math.log10(hr[i] * hr[i] + hi[i] * hi[i] + 1e-30);
      pilotMask[i] = pset.has(plan.active[i]) ? 1 : 0;
      snrSum += this.snrLin[i];
    }
    const endSample = this.symbolWindow(PAYLOAD_TRAINING + this.nPaySym) + 64;
    const info: OfdmBurstInfo = {
      startSample: this.burstStart,
      endSample,
      header: h,
      syncScore: this.syncScore,
      timingScore: this.timingScore,
      snrDb: 10 * Math.log10(snrSum / nb + 1e-12),
      evmDb: 10 * Math.log10(this.evmSum / Math.max(1, this.evmCount) + 1e-12),
      carrierBins: plan.active,
      carrierSnrDb,
      carrierQualityDb,
      carrierBits: carrierBitsActive,
      channelDb,
      pilotMask,
      constellation: Float32Array.from(this.constel),
      clockPpm: ppm,
      windowShift: this.shift,
      symbols: bootSymbols(this.headerVersion) + PAYLOAD_TRAINING + this.nPaySym,
    };
    this.bursts++;
    this.lastBurst = info;
    this.st = 'search';
    this.cursor = endSample;
    this.sink.burst(payload, h, info);
  }
}

/** Descramble, bit-deinterleave and Viterbi-decode a soft bit stream (inverse of payloadValues). */
function softDecode(llr: Float32Array, bytes: number, rate: Exclude<CodeRate, 0>, seed: number): Uint8Array {
  const pn = scramble(new Uint8Array(Math.ceil(llr.length / 8)), seed);
  const n = codedLength(bytes * 8, rate);
  const perm = permutation(n);
  const deint = new Float32Array(n);
  for (let i = 0; i < n && i < llr.length; i++) {
    const flip = (pn[i >> 3] >> (7 - (i & 7))) & 1;
    deint[perm[i]] = flip ? -llr[i] : llr[i];
  }
  return viterbiDecode(deint, bytes, rate);
}

/**
 * V6 quiet modem transmitter: one burst (preamble + header + body) per call.
 *
 * Synthesis is direct: every output sample at the device rate is the sum of the active
 * carriers, Re{Σ X_k·e^{j2π(fc + kΔf)t}}, with raised-cosine overlap windows at symbol
 * boundaries. Nothing is interpolated, so there are no resampling images, and the
 * waveform is band-limited by construction apart from the window transitions.
 *
 * Crest factor: each data symbol is clipped and filtered at 4× oversampled baseband
 * (2 iterations), which lowers the peak-to-average ratio so that, for the same peak
 * amplitude, more power is in the band. The clipping distortion stays in band (it is
 * filtered back onto the carriers) and costs a little EVM; the differential chain uses
 * the undistorted values.
 */
import { convEncode } from '../../dsp/convolutional';
import { getFFT } from '../../dsp/fft';
import { permutation, scramble } from '../../dsp/interleaver';
import {
  bodySymbols, burstBasebandLength, carrierCount, CP, EDGE_IN_S, EDGE_OUT_S, encodeBurstHeader, FB, headerSymbols, HEADER_CODED_BITS, NFFT, PRE_CP,
  PRE_LEN, preambleValues, SCRAMBLE_Q6, SYM, TAPER, CARRIER_HZ, type Q6Band, type Q6Mode,
} from './params';

const TAU = 2 * Math.PI;
/** Clip level relative to the RMS of the complex envelope. */
const CLIP = 1.9;
const OVERSAMPLE = 4;

export interface Q6RenderStats {
  symbols: number;
  /** Peak/RMS of the complex envelope of the data symbols after crest-factor reduction (dB). */
  crestDb: number;
  /** Error vector of the clipped carriers relative to the ideal values (dB). */
  clipEvmDb: number;
  /** Whole-burst scaling applied to respect the peak limit (1 = none). */
  peakScale?: number;
}

/** Fill `n` coded positions from `coded`, repeating it cyclically (receivers soft-combine the repeats). */
function fillRepeat(coded: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = coded[i % coded.length];
  return out;
}

/** Map interleaved bits to per-symbol differential increments (re, im per carrier). */
function increments(bits: Uint8Array, C: number, bitsPer: 1 | 2, symbols: number): Float64Array {
  const out = new Float64Array(symbols * C * 2);
  const s = Math.SQRT1_2;
  for (let m = 0; m < symbols; m++) {
    for (let c = 0; c < C; c++) {
      const o = (m * C + c) * 2;
      if (bitsPer === 1) {
        out[o] = bits[m * C + c] ? -1 : 1;
        out[o + 1] = 0;
      } else {
        const b = (m * C + c) * 2;
        out[o] = bits[b] ? -s : s;
        out[o + 1] = bits[b + 1] ? -s : s;
      }
    }
  }
  return out;
}

export class Q6Modulator {
  readonly C: number;
  /** Device samples per baseband sample. */
  private readonly ratio: number;
  lastStats: Q6RenderStats | null = null;

  constructor(
    readonly band: Q6Band,
    readonly sampleRate: number,
    readonly amplitude: number,
  ) {
    this.C = carrierCount(band);
    this.ratio = sampleRate / FB;
  }

  /** Device samples of a burst carrying `bodyBytes` bytes. */
  burstSamples(mode: Q6Mode, bodyBytes: number): number {
    return Math.ceil((burstBasebandLength(this.band, mode, bodyBytes) / FB + EDGE_OUT_S) * this.sampleRate);
  }

  render(body: Uint8Array, mode: Q6Mode): Float32Array {
    const { C, band } = this;
    const H = headerSymbols(band);
    const S = bodySymbols(band, mode, body.length);
    // Header bits: DBPSK, rate 1/2, filled to H·C by repetition, interleaved.
    const hdrCoded = convEncode(encodeBurstHeader(mode.id, body.length), 1);
    const hdrBits = new Uint8Array(H * C);
    const hp = permutation(H * C);
    const hdrFill = fillRepeat(hdrCoded.subarray(0, HEADER_CODED_BITS), H * C);
    for (let i = 0; i < hdrBits.length; i++) hdrBits[i] = hdrFill[hp[i]];
    // Body bits.
    const coded = convEncode(scramble(body, SCRAMBLE_Q6), mode.rate);
    const total = S * C * mode.bits;
    const fill = fillRepeat(coded, total);
    const bp = permutation(total);
    const bodyBits = new Uint8Array(total);
    for (let i = 0; i < total; i++) bodyBits[i] = fill[bp[i]];

    const incH = increments(hdrBits, C, 1, H);
    const incB = increments(bodyBits, C, mode.bits, S);
    const pre = preambleValues(band);
    // Differential chain (ideal values) and transmitted (crest-reduced) values per symbol.
    const nSym = H + S;
    const tx = new Float64Array(nSym * C * 2);
    let pr = Float64Array.from(pre.re), pi = Float64Array.from(pre.im);
    let crestMax = 0, evmNum = 0, evmDen = 0;
    for (let m = 0; m < nSym; m++) {
      const inc = m < H ? incH : incB;
      const mm = m < H ? m : m - H;
      const xr = new Float64Array(C), xi = new Float64Array(C);
      for (let c = 0; c < C; c++) {
        const o = (mm * C + c) * 2;
        xr[c] = pr[c] * inc[o] - pi[c] * inc[o + 1];
        xi[c] = pr[c] * inc[o + 1] + pi[c] * inc[o];
      }
      const t = this.reduceCrest(xr, xi);
      crestMax = Math.max(crestMax, t.crest);
      for (let c = 0; c < C; c++) {
        tx[(m * C + c) * 2] = t.re[c];
        tx[(m * C + c) * 2 + 1] = t.im[c];
        evmNum += (t.re[c] - xr[c]) ** 2 + (t.im[c] - xi[c]) ** 2;
        evmDen += xr[c] ** 2 + xi[c] ** 2;
      }
      pr = xr;
      pi = xi;
    }
    this.lastStats = { symbols: nSym, crestDb: 20 * Math.log10(crestMax), clipEvmDb: 10 * Math.log10(evmNum / evmDen + 1e-12) };

    // Synthesis.
    const L = burstBasebandLength(band, mode, body.length);
    const out = new Float32Array(this.burstSamples(mode, body.length));
    const gain = this.amplitude / (CLIP * Math.sqrt(C));
    // Preamble: periodic block from 0 to PRE_LEN (+ taper), useful part starts at PRE_CP.
    this.addSegment(out, pre.re, pre.im, 0, PRE_LEN, PRE_CP, gain, EDGE_IN_S * FB, nSym ? TAPER : EDGE_OUT_S * FB);
    for (let m = 0; m < nSym; m++) {
      const start = PRE_LEN + m * SYM;
      const last = m === nSym - 1;
      this.addSegment(out, tx.subarray(m * C * 2, (m + 1) * C * 2), null, start, start + SYM, start + CP, gain, TAPER, last ? EDGE_OUT_S * FB : TAPER);
    }
    void L;
    // Never exceed the requested peak — by scaling the whole burst, not by clipping
    // samples (clipping would splatter energy into the audible range).
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    if (peak > this.amplitude) {
      const g = this.amplitude / peak;
      for (let i = 0; i < out.length; i++) out[i] *= g;
    }
    this.lastStats.peakScale = peak > this.amplitude ? this.amplitude / peak : 1;
    return out;
  }

  /**
   * Add one periodic segment: carriers X (interleaved re/im if `im` is null) whose useful
   * period starts at baseband time `u0`, spanning [b0, b1) baseband samples, with a
   * raised-cosine rise of `rise` samples centred on b0 (or starting at b0 if b0 = 0)
   * and a fall of `fall` samples centred on b1 (or ending after b1 for the last one).
   */
  private addSegment(out: Float32Array, re: Float64Array, im: Float64Array | null, b0: number, b1: number, u0: number, gain: number, rise: number, fall: number): void {
    const { C, band, ratio, sampleRate } = this;
    const startB = b0 === 0 ? 0 : b0 - rise / 2;
    const isLastEdge = fall > TAPER;
    const endB = isLastEdge ? b1 + fall : b1 + fall / 2;
    const n0 = Math.max(0, Math.ceil(startB * ratio));
    const n1 = Math.min(out.length, Math.ceil(endB * ratio));
    if (n1 <= n0) return;
    // Per-carrier phasors at n0 and per-sample steps.
    const cr = new Float64Array(C), ci = new Float64Array(C), sr = new Float64Array(C), si = new Float64Array(C);
    const t0 = n0 / sampleRate;
    const tu = u0 / FB;
    for (let c = 0; c < C; c++) {
      const k = band.loK + c;
      const f = band.centerHz + k * CARRIER_HZ;
      const ph = TAU * f * t0 - TAU * k * CARRIER_HZ * tu;
      const xr = im ? re[c] : re[c * 2];
      const xi = im ? im[c] : re[c * 2 + 1];
      const pc = Math.cos(ph), ps = Math.sin(ph);
      cr[c] = (xr * pc - xi * ps) * gain;
      ci[c] = (xr * ps + xi * pc) * gain;
      const w = (TAU * f) / sampleRate;
      sr[c] = Math.cos(w);
      si[c] = Math.sin(w);
    }
    const riseStart = startB, riseEnd = b0 === 0 ? rise : b0 + rise / 2;
    const fallStart = isLastEdge ? b1 : b1 - fall / 2;
    for (let n = n0; n < n1; n++) {
      const tb = n / ratio;
      let w = 1;
      if (tb < riseEnd) w = 0.5 - 0.5 * Math.cos((Math.PI * (tb - riseStart)) / (riseEnd - riseStart));
      else if (tb > fallStart) w = 0.5 + 0.5 * Math.cos((Math.PI * (tb - fallStart)) / (endB - fallStart));
      let v = 0;
      for (let c = 0; c < C; c++) {
        v += cr[c];
        const r = cr[c] * sr[c] - ci[c] * si[c];
        ci[c] = cr[c] * si[c] + ci[c] * sr[c];
        cr[c] = r;
      }
      out[n] += w * v;
    }
  }

  /** Clip-and-filter at 4× oversampled baseband; returns transmitted carrier values and the final crest factor. */
  private reduceCrest(xr: Float64Array, xi: Float64Array): { re: Float64Array; im: Float64Array; crest: number } {
    const { C, band } = this;
    const N = NFFT * OVERSAMPLE;
    const fft = getFFT(N);
    const re = new Float64Array(N), im = new Float64Array(N);
    let cr = Float64Array.from(xr), ci = Float64Array.from(xi);
    const level = CLIP * Math.sqrt(C);
    let crest = 0;
    for (let it = 0; it <= 2; it++) {
      re.fill(0);
      im.fill(0);
      for (let c = 0; c < C; c++) {
        const bin = (band.loK + c + N) % N;
        re[bin] = cr[c];
        im[bin] = ci[c];
      }
      // Inverse transform via conjugation (forward FFT of the conjugate, conjugated), unscaled.
      for (let i = 0; i < N; i++) im[i] = -im[i];
      fft.forward(re, im);
      for (let i = 0; i < N; i++) im[i] = -im[i];
      let peak = 0, pow = 0;
      for (let i = 0; i < N; i++) {
        const m2 = re[i] * re[i] + im[i] * im[i];
        pow += m2;
        if (m2 > peak) peak = m2;
      }
      crest = Math.sqrt(peak / (pow / N));
      if (it === 2) break;
      for (let i = 0; i < N; i++) {
        const m = Math.hypot(re[i], im[i]);
        if (m > level) {
          re[i] *= level / m;
          im[i] *= level / m;
        }
      }
      fft.forward(re, im);
      const nr = new Float64Array(C), ni = new Float64Array(C);
      for (let c = 0; c < C; c++) {
        const bin = (band.loK + c + N) % N;
        nr[c] = re[bin] / N;
        ni[c] = im[bin] / N;
      }
      cr = nr;
      ci = ni;
    }
    return { re: cr, im: ci, crest };
  }
}

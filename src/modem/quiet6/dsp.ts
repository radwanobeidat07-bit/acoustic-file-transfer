/**
 * V6 receiver front end: transmission-band isolation for quiet (17.5–21 kHz) signals.
 *
 *   real microphone samples (fs, any rate ≥ ~2·(band top + 1 kHz))
 *     → complex mixer  e^{−j2π·fc·n/fs}          (band centre moved to 0 Hz)
 *     → Kaiser FIR low-pass + integer decimation  (fs → f1 ≈ 5–6 kHz, ≥ 70 dB stopband)
 *     → Kaiser windowed-sinc fractional resampler (f1 → FB = 3000 Hz complex, ≥ 60 dB)
 *
 * The output is the complex baseband of fc ± ~800 Hz at a fixed rate that does not
 * depend on the device's sample rate, so the V6 modem's timing is the same on 44.1 kHz
 * and 48 kHz devices. Everything outside the band (speech, music, fans, traffic: almost
 * all below 8 kHz) is attenuated by at least the stage-1 stopband before it can reach
 * the detector. State is preserved across arbitrary input chunk boundaries.
 *
 * Also here: a streaming 8th-order Butterworth high-pass used as a prefilter for the V5
 * MFSK demodulators in the V6 receiver.
 */

const TAU = 2 * Math.PI;

/** Zeroth-order modified Bessel function (series), for Kaiser windows. */
function besselI0(x: number): number {
  let sum = 1, term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/** Kaiser β for a stopband attenuation in dB. */
export function kaiserBeta(attDb: number): number {
  if (attDb > 50) return 0.1102 * (attDb - 8.7);
  if (attDb >= 21) return 0.5842 * Math.pow(attDb - 21, 0.4) + 0.07886 * (attDb - 21);
  return 0;
}

/** Windowed-sinc low-pass FIR taps (odd length), cutoff (Hz, −6 dB point) at rate sr, unity DC gain. */
export function designLowpass(cutoffHz: number, transitionHz: number, attDb: number, sr: number): Float64Array {
  const beta = kaiserBeta(attDb);
  let n = Math.ceil((attDb - 8) / (2.285 * ((TAU * transitionHz) / sr))) + 1;
  if (n % 2 === 0) n++;
  const h = new Float64Array(n);
  const m = (n - 1) / 2;
  const fc = cutoffHz / sr;
  const i0b = besselI0(beta);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = i - m;
    const sinc = t === 0 ? 2 * fc : Math.sin(TAU * fc * t) / (Math.PI * t);
    const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - (t / m) ** 2))) / i0b;
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < n; i++) h[i] /= sum;
  return h;
}

export interface FrontEndConfig {
  /** Input (microphone) sample rate. */
  sampleRate: number;
  /** Band centre (Hz): the complex baseband is centred here. */
  centerHz: number;
  /** Output complex rate (default 3000 Hz). */
  outRate?: number;
  /** One-sided passband (Hz) kept around the centre (default 800). */
  passHz?: number;
}

export interface FrontEndStats {
  /** Input samples processed. */
  samples: number;
  /** Full-band input energy (sum of x²) since the last read. */
  rawEnergy: number;
  rawCount: number;
  rawPeak: number;
  /** Input samples at or above 0.99 full scale since the last read. */
  clipped: number;
  /** Baseband (in-band) energy, scaled to the equivalent real passband power, since the last read. */
  bandEnergy: number;
  bandCount: number;
}

/**
 * Streaming band isolator: real samples at fs in, complex baseband at outRate out.
 * Output sample j corresponds to input time j·fs/outRate + groupDelay (constant).
 */
export class QuietFrontEnd {
  readonly sampleRate: number;
  readonly centerHz: number;
  readonly outRate: number;
  readonly decim: number;
  readonly midRate: number;
  /** Total group delay in output samples (stage 1 + stage 2). */
  readonly delayOut: number;
  private readonly h1: Float64Array;
  private readonly n1: number;
  private readonly ring1Re: Float64Array;
  private readonly ring1Im: Float64Array;
  private pos1 = 0;
  private phase1 = 0;
  // Mixer phasor.
  private mr = 1;
  private mi = 0;
  private readonly sr: number;
  private readonly si: number;
  private renorm = 0;
  // Stage 2: fractional resampler.
  private readonly table: Float64Array;
  private readonly phases = 512;
  private readonly half2: number;
  private readonly ring2Re: Float64Array;
  private readonly ring2Im: Float64Array;
  private readonly mask2: number;
  private midCount = 0;
  /** Next output time, in stage-1 output samples. */
  private nextT: number;
  private readonly step: number;
  private outRe: Float32Array = new Float32Array(0);
  private outIm: Float32Array = new Float32Array(0);
  readonly stats: FrontEndStats = { samples: 0, rawEnergy: 0, rawCount: 0, rawPeak: 0, clipped: 0, bandEnergy: 0, bandCount: 0 };

  constructor(cfg: FrontEndConfig) {
    const fs = cfg.sampleRate;
    this.sampleRate = fs;
    this.centerHz = cfg.centerHz;
    this.outRate = cfg.outRate ?? 3000;
    const pass = cfg.passHz ?? 800;
    if (cfg.centerHz + pass >= fs / 2) throw new Error(`band ${cfg.centerHz} ± ${pass} Hz is above Nyquist at ${fs} Hz`);
    this.decim = Math.max(1, Math.floor(fs / 5200));
    this.midRate = fs / this.decim;
    // Stage 1: everything that would alias into ±pass after decimation must be ≥ 70 dB down.
    const stop1 = this.midRate - pass - 300;
    this.h1 = designLowpass((pass + stop1) / 2, stop1 - pass, 72, fs);
    this.n1 = this.h1.length;
    this.ring1Re = new Float64Array(this.n1 * 2);
    this.ring1Im = new Float64Array(this.n1 * 2);
    const w = (TAU * cfg.centerHz) / fs;
    this.sr = Math.cos(w);
    this.si = -Math.sin(w);
    // Stage 2: windowed-sinc interpolation f1 → outRate, cutoff between pass and the
    // edge that would fold back into ±pass at the output rate.
    // (Anything above outRate − pass would fold into the band; stopping at pass + 500 also
    // keeps noise outside the occupied band out of the detector's energy normalisation.)
    const stop2 = Math.min(pass + 500, this.outRate - pass - 100);
    const cutoff = (pass + stop2) / 2;
    const trans = stop2 - pass;
    const beta = kaiserBeta(64);
    let taps = Math.ceil((64 - 8) / (2.285 * ((TAU * trans) / this.midRate))) + 1;
    taps += taps % 2;
    this.half2 = taps / 2;
    // Table of the continuous kernel h(t) for t ∈ [−half2, half2] in stage-1 samples.
    const P = this.phases;
    this.table = new Float64Array(taps * P + 1);
    const fc = cutoff / this.midRate;
    const i0b = besselI0(beta);
    for (let i = 0; i <= taps * P; i++) {
      const t = i / P - this.half2;
      const sinc = Math.abs(t) < 1e-12 ? 2 * fc : Math.sin(TAU * fc * t) / (Math.PI * t);
      const r = t / this.half2;
      const win = Math.abs(r) <= 1 ? besselI0(beta * Math.sqrt(1 - r * r)) / i0b : 0;
      this.table[i] = sinc * win;
    }
    let H = 1;
    while (H < taps * 4 + 64) H <<= 1;
    this.ring2Re = new Float64Array(H);
    this.ring2Im = new Float64Array(H);
    this.mask2 = H - 1;
    this.step = this.midRate / this.outRate;
    this.nextT = this.half2; // first output once the kernel is fully inside the data
    this.delayOut = ((this.n1 - 1) / 2 / fs + this.half2 / this.midRate) * this.outRate;
  }

  /**
   * Process input; returns the complex baseband produced (views valid until the next call).
   * Baseband scaling: a passband tone of amplitude A at fc+f (|f| < pass) yields |z| = A/2.
   */
  push(x: Float32Array): { re: Float32Array; im: Float32Array; count: number } {
    const maxOut = Math.ceil(x.length / this.decim / this.step) + 4;
    if (this.outRe.length < maxOut) {
      this.outRe = new Float32Array(maxOut * 2);
      this.outIm = new Float32Array(maxOut * 2);
    }
    const { h1, n1, ring1Re, ring1Im, decim, sr, si, ring2Re, ring2Im, mask2, table, phases, half2 } = this;
    const st = this.stats;
    let mr = this.mr, mi = this.mi;
    let pos1 = this.pos1, phase1 = this.phase1;
    let count = 0;
    let rawE = 0, peak = st.rawPeak, clipped = 0;
    for (let n = 0; n < x.length; n++) {
      const v = x[n];
      rawE += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      if (a >= 0.99) clipped++;
      // Mix down.
      const re = v * mr, im = v * mi;
      const nr = mr * sr - mi * si;
      mi = mr * si + mi * sr;
      mr = nr;
      // Stage-1 ring (duplicated so the FIR reads a contiguous window).
      ring1Re[pos1] = re; ring1Re[pos1 + n1] = re;
      ring1Im[pos1] = im; ring1Im[pos1 + n1] = im;
      if (++pos1 === n1) pos1 = 0;
      if (++phase1 < decim) continue;
      phase1 = 0;
      let ar = 0, ai = 0;
      // Oldest sample at pos1 (after increment), newest at pos1 + n1 − 1.
      for (let k = 0; k < n1; k++) {
        const hk = h1[k];
        ar += hk * ring1Re[pos1 + k];
        ai += hk * ring1Im[pos1 + k];
      }
      const mc = this.midCount++;
      ring2Re[mc & mask2] = ar;
      ring2Im[mc & mask2] = ai;
      // Stage 2: produce every output whose kernel support is now available.
      while (this.nextT + half2 <= mc) {
        const t = this.nextT;
        const i0 = Math.ceil(t - half2);
        let br = 0, bi = 0;
        for (let i = i0; i <= t + half2 && i <= mc; i++) {
          const u = (i - t + half2) * phases;
          const iu = Math.floor(u);
          const fr = u - iu;
          const hv = table[iu] + (iu + 1 < table.length ? (table[iu + 1] - table[iu]) * fr : 0);
          br += hv * ring2Re[i & mask2];
          bi += hv * ring2Im[i & mask2];
        }
        this.outRe[count] = br;
        this.outIm[count] = bi;
        count++;
        this.nextT += this.step;
      }
    }
    if (++this.renorm > 4) {
      this.renorm = 0;
      const m = Math.hypot(mr, mi);
      mr /= m;
      mi /= m;
    }
    this.mr = mr; this.mi = mi;
    this.pos1 = pos1; this.phase1 = phase1;
    st.samples += x.length;
    st.rawEnergy += rawE;
    st.rawCount += x.length;
    st.rawPeak = peak;
    st.clipped += clipped;
    for (let j = 0; j < count; j++) st.bandEnergy += 2 * (this.outRe[j] * this.outRe[j] + this.outIm[j] * this.outIm[j]);
    st.bandCount += count;
    return { re: this.outRe, im: this.outIm, count };
  }

  /** Read and clear the level statistics. */
  takeStats(): { rawRms: number; rawPeak: number; clipped: number; bandRms: number } {
    const s = this.stats;
    const out = {
      rawRms: s.rawCount ? Math.sqrt(s.rawEnergy / s.rawCount) : 0,
      rawPeak: s.rawPeak,
      clipped: s.clipped,
      bandRms: s.bandCount ? Math.sqrt(s.bandEnergy / s.bandCount) : 0,
    };
    s.rawEnergy = 0; s.rawCount = 0; s.rawPeak = 0; s.clipped = 0; s.bandEnergy = 0; s.bandCount = 0;
    return out;
  }
}

/** Streaming biquad cascade (Direct Form I), state preserved across chunks. */
export class BiquadCascade {
  private readonly coef: Float64Array; // per section: b0 b1 b2 a1 a2
  private readonly state: Float64Array; // per section: x1 x2 y1 y2
  private out = new Float32Array(0);
  constructor(sections: Array<[number, number, number, number, number]>) {
    this.coef = new Float64Array(sections.flat());
    this.state = new Float64Array(sections.length * 4);
  }

  /** 2N-th order Butterworth high-pass at `hz` (bilinear transform, RBJ sections). */
  static butterworthHighpass(hz: number, sr: number, order = 8): BiquadCascade {
    const secs: Array<[number, number, number, number, number]> = [];
    const n = order / 2;
    const w = (TAU * hz) / sr;
    const c = Math.cos(w), s = Math.sin(w);
    for (let k = 0; k < n; k++) {
      const q = 1 / (2 * Math.cos((Math.PI * (2 * k + 1)) / (2 * order)));
      const al = s / (2 * q);
      const a0 = 1 + al;
      secs.push([(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - al) / a0]);
    }
    return new BiquadCascade(secs);
  }

  process(x: Float32Array): Float32Array {
    if (this.out.length < x.length) this.out = new Float32Array(x.length);
    const y = this.out;
    const c = this.coef, st = this.state;
    const ns = st.length / 4;
    for (let i = 0; i < x.length; i++) {
      let v = x[i];
      for (let s = 0; s < ns; s++) {
        const o = s * 5, p = s * 4;
        const out = c[o] * v + c[o + 1] * st[p] + c[o + 2] * st[p + 1] - c[o + 3] * st[p + 2] - c[o + 4] * st[p + 3];
        st[p + 1] = st[p]; st[p] = v; st[p + 3] = st[p + 2]; st[p + 2] = out;
        v = out;
      }
      y[i] = v;
    }
    return y.subarray(0, x.length);
  }

  /** Magnitude response (dB) at `hz`. */
  responseDb(hz: number, sr: number): number {
    const w = (TAU * hz) / sr;
    const c = this.coef;
    let mag = 1;
    for (let o = 0; o < c.length; o += 5) {
      // H(e^{jw}) = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2)
      const nr = c[o] + c[o + 1] * Math.cos(w) + c[o + 2] * Math.cos(2 * w);
      const ni = -(c[o + 1] * Math.sin(w) + c[o + 2] * Math.sin(2 * w));
      const dr = 1 + c[o + 3] * Math.cos(w) + c[o + 4] * Math.cos(2 * w);
      const di = -(c[o + 3] * Math.sin(w) + c[o + 4] * Math.sin(2 * w));
      mag *= Math.hypot(nr, ni) / Math.hypot(dr, di);
    }
    return 20 * Math.log10(Math.max(mag, 1e-30));
  }
}

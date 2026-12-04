/**
 * V7 automatic receiver: activity gate for the audible decoders (V1 MFSK, V2/V3 OFDM).
 *
 * The quiet decoders (V6, and V5 behind its band filter) always see every sample. The
 * audible decoders are the expensive ones (each V1 MFSK detector costs several times the
 * V6 receiver), and in a quiet room they would run on nothing. This gate measures the
 * energy below 12 kHz (8th-order low-pass, so a V6/V5 quiet transmission does not open
 * it) in 1024-sample blocks against a tracked noise floor. When a block rises 6 dB above
 * the floor the gate opens and hands back the last PRE_ROLL seconds of raw audio, so the
 * audible decoders start from before the preamble — nothing at the start of a
 * transmission is lost. The engine closes the gate only after HOLD seconds below the
 * threshold *and* when no audible decoder is in the middle of a frame.
 *
 * Speech, music and other everyday sound open the gate too: then the audible decoders
 * simply run (as in V3–V6). The gate saves processing; it never decides what is decoded.
 */
const TAU = 2 * Math.PI;

export interface AudibleGateOptions {
  sampleRate: number;
  /** Raw audio kept for the decoders when the gate opens (s). */
  preRollSec?: number;
  /** Quiet time before the gate may close (s). */
  holdSec?: number;
  /** Opening threshold above the tracked floor (dB). */
  thresholdDb?: number;
  /** Absolute minimum level that can open the gate (dBFS, mean-square). */
  minDbfs?: number;
  /** Low-pass corner (Hz). */
  cutoffHz?: number;
}

export interface GateStats {
  open: boolean;
  opens: number;
  /** Audio seconds processed with the gate open / in total. */
  openSeconds: number;
  totalSeconds: number;
  floorDb: number;
  levelDb: number;
}

/** 8th-order Butterworth low-pass as 4 biquads (Direct Form I). */
class Lowpass {
  private readonly c: Float64Array;
  private readonly st: Float64Array;
  constructor(hz: number, sr: number, order = 8) {
    const n = order / 2;
    const w = (TAU * hz) / sr;
    const cs = Math.cos(w), sn = Math.sin(w);
    const secs: number[] = [];
    for (let k = 0; k < n; k++) {
      const q = 1 / (2 * Math.cos((Math.PI * (2 * k + 1)) / (2 * order)));
      const al = sn / (2 * q);
      const a0 = 1 + al;
      secs.push((1 - cs) / 2 / a0, (1 - cs) / a0, (1 - cs) / 2 / a0, (-2 * cs) / a0, (1 - al) / a0);
    }
    this.c = new Float64Array(secs);
    this.st = new Float64Array(n * 4);
  }
  /** Mean square of the filtered block. */
  energy(x: Float32Array, a: number, b: number): number {
    const c = this.c, st = this.st, ns = st.length / 4;
    let e = 0;
    for (let i = a; i < b; i++) {
      let v = x[i];
      for (let s = 0; s < ns; s++) {
        const o = s * 5, p = s * 4;
        const y = c[o] * v + c[o + 1] * st[p] + c[o + 2] * st[p + 1] - c[o + 3] * st[p + 2] - c[o + 4] * st[p + 3];
        st[p + 1] = st[p]; st[p] = v; st[p + 3] = st[p + 2]; st[p + 2] = y;
        v = y;
      }
      e += v * v;
    }
    return e / Math.max(1, b - a);
  }
}

export class AudibleGate {
  static readonly BLOCK = 1024;
  private readonly lp: Lowpass;
  private readonly ring: Float32Array;
  private pos = 0;
  private filled = 0;
  private acc = 0;
  private accN = 0;
  private floor = Infinity;
  private lastE = 0;
  private quietBlocks = 0;
  private readonly holdBlocks: number;
  private readonly thr: number;
  private readonly minE: number;
  open = false;
  private opens = 0;
  private openSamples = 0;
  private totalSamples = 0;

  constructor(private readonly o: AudibleGateOptions) {
    this.lp = new Lowpass(o.cutoffHz ?? 12000, o.sampleRate);
    this.ring = new Float32Array(Math.round((o.preRollSec ?? 1.5) * o.sampleRate));
    this.holdBlocks = Math.ceil(((o.holdSec ?? 3) * o.sampleRate) / AudibleGate.BLOCK);
    this.thr = 10 ** ((o.thresholdDb ?? 6) / 10);
    this.minE = 10 ** ((o.minDbfs ?? -90) / 10);
  }

  /**
   * Feed raw samples. Returns the samples the audible decoders must process now: the
   * pre-roll plus this chunk when the gate just opened, this chunk while open, or null.
   * `decodersIdle` tells whether the gate may close (no audible decoder mid-frame).
   */
  push(x: Float32Array, decodersIdle: boolean): Float32Array | null {
    this.totalSamples += x.length;
    const wasOpen = this.open;
    let openedAt = -1;
    for (let i = 0; i < x.length; ) {
      const n = Math.min(x.length - i, AudibleGate.BLOCK - this.accN);
      this.acc += this.lp.energy(x, i, i + n) * n;
      this.accN += n;
      i += n;
      if (this.accN < AudibleGate.BLOCK) continue;
      const e = this.acc / this.accN;
      this.acc = 0;
      this.accN = 0;
      this.lastE = e;
      const loud = e > this.floor * this.thr && e > this.minE;
      // Floor: follows drops at once, rises slowly (~2 dB/s), not while the gate is open on a signal.
      if (e < this.floor) this.floor = e;
      else if (!loud) this.floor *= 1.01;
      if (this.floor === Infinity || this.floor < 1e-14) this.floor = Math.max(e, 1e-14);
      if (loud) {
        this.quietBlocks = 0;
        if (!this.open) {
          this.open = true;
          this.opens++;
          if (openedAt < 0) openedAt = i;
        }
      } else if (this.open && ++this.quietBlocks >= this.holdBlocks && decodersIdle) {
        this.open = false;
      }
    }
    let out: Float32Array | null = null;
    if (!wasOpen && openedAt >= 0) {
      // Just opened: pre-roll (audio before this chunk) + the whole chunk.
      const pre = Math.min(this.filled, this.ring.length);
      out = new Float32Array(pre + x.length);
      for (let k = 0; k < pre; k++) out[k] = this.ring[(this.pos - pre + k + this.ring.length * 2) % this.ring.length];
      out.set(x, pre);
    } else if (wasOpen) out = x;
    if (out) this.openSamples += x.length;
    // Keep the ring current.
    for (let k = 0; k < x.length; k++) {
      this.ring[this.pos] = x[k];
      this.pos = (this.pos + 1) % this.ring.length;
    }
    this.filled = Math.min(this.ring.length, this.filled + x.length);
    return out;
  }

  /** Length of the pre-roll handed over at the last opening (for stream-time bookkeeping). */
  get preRollCapacity(): number {
    return this.ring.length;
  }

  stats(): GateStats {
    return {
      open: this.open,
      opens: this.opens,
      openSeconds: this.openSamples / this.o.sampleRate,
      totalSeconds: this.totalSamples / this.o.sampleRate,
      floorDb: 10 * Math.log10(Math.max(this.floor === Infinity ? 1e-14 : this.floor, 1e-14)),
      levelDb: 10 * Math.log10(Math.max(this.lastE, 1e-14)),
    };
  }
}

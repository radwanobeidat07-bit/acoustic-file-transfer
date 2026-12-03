import { mapSymbol, type BitsPerCarrier } from '../../dsp/constellation';
import { codedLength, convEncode } from '../../dsp/convolutional';
import { interleave, permutation, scramble, SCRAMBLE_HEADER, SCRAMBLE_PAYLOAD } from '../../dsp/interleaver';
import type { FecConfig } from '../../protocol/frameCodec';
import { encodeBurstHeader, MAX_BURST_PAYLOAD, needsV3, type BurstHeader } from './burstHeader';
import {
  BOOT_CP,
  BOOT_FFT,
  BOOT_HEADER_SYMBOLS,
  BOOT_HEADER_SYMBOLS_V3,
  BOOT_PLAN,
  BOOT_SYMBOL,
  bootSymbols,
  OFDM_RATE,
  PAYLOAD_TRAINING,
  planCarriers,
  type CarrierPlan,
  type OfdmParams,
} from './params';
import { preambleSpectrum, SALT_BOOT_TRAIN, SALT_PAYLOAD_TRAIN, trainingSpectrum, writeSymbol } from './symbols';

export interface OfdmRenderStats {
  rms: number;
  peak: number;
  /** Fraction of samples limited by the clipper (PAPR control). */
  clippedFraction: number;
  /** Peak-to-average power ratio of the unclipped burst, dB. */
  paprDb: number;
  symbols: number;
}

export interface OfdmModulatorOptions {
  /** Output peak amplitude (0..1]. */
  amplitude?: number;
  /**
   * Peak-to-RMS ratio the burst is scaled for. Samples beyond the peak are clipped.
   * 3.2 (~10 dB) clips ~0.1 % of samples of a Gaussian-like OFDM signal with negligible EVM cost.
   */
  crestFactor?: number;
}

/**
 * OFDM burst modulator at the fixed internal rate (48 kHz).
 *
 *   [bootstrap preamble][bootstrap training][header × BOOT_HEADER_SYMBOLS]   (fixed config)
 *   [payload training × 2][payload symbols …]                                 (burst config)
 *   [64-sample cyclic postfix, tapered]
 *
 * The whole burst is normalised with a single gain (never per symbol, which would
 * break the channel estimate), then soft-limited to the requested peak.
 */
export class OfdmModulator {
  readonly plan: CarrierPlan;
  readonly sampleRate = OFDM_RATE;
  private readonly amplitude: number;
  private readonly crest: number;
  /** Header format this modulator emits: V2 for uniform legacy configurations, V3 otherwise. */
  readonly headerVersion: 2 | 3;

  constructor(
    readonly params: OfdmParams,
    opts: OfdmModulatorOptions = {},
  ) {
    this.plan = planCarriers(params);
    this.amplitude = opts.amplitude ?? 0.7;
    this.crest = opts.crestFactor ?? 3.2;
    if (!(this.amplitude > 0 && this.amplitude <= 1)) throw new Error('amplitude must be in (0, 1]');
    this.headerVersion =
      params.bitMap || params.codeRate === 4 || params.epoch !== undefined || params.bitsPerCarrier > 4 ? 3 : 2;
  }

  get rawBitrate(): number {
    return this.plan.rawBitrate;
  }

  payloadSymbols(payloadBytes: number): number {
    return payloadSymbolCount(this.plan, payloadBytes, this.params.codeRate ?? 0);
  }

  burstSampleCount(payloadBytes: number): number {
    return bootSymbols(this.headerVersion) * BOOT_SYMBOL + (PAYLOAD_TRAINING + this.payloadSymbols(payloadBytes)) * this.plan.symbolSamples + 64;
  }

  /** Build the header describing a burst that carries `frames` (already frame-codec encoded). */
  header(frames: Uint8Array[], fec: FecConfig, interleaved = true): BurstHeader {
    const slotSize = Math.max(16, ...frames.map((f) => f.length));
    return {
      bitsPerCarrier: this.plan.bitsPerCarrier,
      fftSize: this.plan.fftSize,
      cpLength: this.plan.cpLength,
      loBin: this.plan.loBin,
      hiBin: this.plan.hiBin,
      pilotSpacing: this.plan.pilotSpacing,
      headerParity: fec.headerParity,
      bodyParity: fec.bodyParity,
      frameCount: frames.length,
      slotSize,
      interleaved,
      codeRate: this.params.codeRate ?? 0,
      ...(this.headerVersion === 3
        ? {
            version: 3 as const,
            epoch: this.params.epoch ?? 0,
            bitMap: this.params.bitMap ?? new Array<number>(16).fill(this.plan.bitsPerCarrier),
            bitsPerCarrier: (this.params.bitMap ? Math.max(...this.params.bitMap) : this.plan.bitsPerCarrier) as BitsPerCarrier,
          }
        : {}),
    };
  }

  /** Concatenate frames into fixed-size slots (zero padded) and interleave. */
  static payload(frames: Uint8Array[], h: BurstHeader): Uint8Array {
    const out = new Uint8Array(h.frameCount * h.slotSize);
    frames.forEach((f, i) => out.set(f, i * h.slotSize));
    return h.interleaved ? interleave(out) : out;
  }

  renderBurst(frames: Uint8Array[], fec: FecConfig, stats?: OfdmRenderStats): Float32Array {
    if (!frames.length || frames.length > 64) throw new Error('a burst carries 1–64 frames');
    const h = this.header(frames, fec);
    const payload = OfdmModulator.payload(frames, h);
    if (payload.length > MAX_BURST_PAYLOAD) throw new Error('burst payload too large');
    return this.renderPayload(h, payload, stats);
  }

  /** Render a burst for an explicit header and (already slotted/interleaved) payload. */
  renderPayload(h: BurstHeader, payload: Uint8Array, stats?: OfdmRenderStats): Float32Array {
    const plan = this.plan;
    const nPay = this.payloadSymbols(payload.length);
    const total = this.burstSampleCount(payload.length);
    const x = new Float64Array(total);
    let o = 0;

    // Bootstrap preamble and training.
    const pre = preambleSpectrum();
    o += writeSymbol(BOOT_FFT, BOOT_CP, pre.bins, pre.re, pre.im, x, o);
    const bt = trainingSpectrum(BOOT_PLAN.active, SALT_BOOT_TRAIN);
    o += writeSymbol(BOOT_FFT, BOOT_CP, BOOT_PLAN.active, bt.re, bt.im, x, o);

    // Header: BPSK on bootstrap data bins, pilots on bootstrap pilot bins.
    const hdrSyms = needsV3(h) ? BOOT_HEADER_SYMBOLS_V3 : BOOT_HEADER_SYMBOLS;
    o = this.writeDataSymbols(BOOT_PLAN, payloadBits(BOOT_PLAN, encodeBurstHeader(h), 1, hdrSyms, SCRAMBLE_HEADER), hdrSyms, x, o);

    // Payload training (identical symbols).
    const pt = trainingSpectrum(plan.active, SALT_PAYLOAD_TRAIN);
    for (let i = 0; i < PAYLOAD_TRAINING; i++) o += writeSymbol(plan.fftSize, plan.cpLength, plan.active, pt.re, pt.im, x, o);

    // Payload.
    o = this.writeDataSymbols(plan, payloadBits(plan, payload, h.codeRate, nPay), nPay, x, o);

    // Cyclic postfix: continue the last symbol periodically, then taper it to silence.
    const lastBody = o - plan.fftSize;
    for (let t = 0; t < 64; t++) x[o + t] = x[lastBody + t] * (0.5 + 0.5 * Math.cos((Math.PI * (t + 1)) / 65));
    // Fade in over the first 64 samples of the preamble's cyclic prefix.
    for (let t = 0; t < 64; t++) x[t] *= 0.5 - 0.5 * Math.cos((Math.PI * t) / 64);

    // Single burst-wide gain + peak limiting.
    let sumSq = 0;
    let rawPeak = 0;
    for (let i = 0; i < total; i++) {
      sumSq += x[i] * x[i];
      rawPeak = Math.max(rawPeak, Math.abs(x[i]));
    }
    const rms = Math.sqrt(sumSq / total) || 1;
    const gain = this.amplitude / (this.crest * rms);
    const out = new Float32Array(total);
    let clipped = 0;
    let peak = 0;
    let outSq = 0;
    for (let i = 0; i < total; i++) {
      let v = x[i] * gain;
      if (v > this.amplitude) {
        v = this.amplitude;
        clipped++;
      } else if (v < -this.amplitude) {
        v = -this.amplitude;
        clipped++;
      }
      out[i] = v;
      outSq += v * v;
      peak = Math.max(peak, Math.abs(v));
    }
    if (stats) {
      stats.rms = Math.sqrt(outSq / total);
      stats.peak = peak;
      stats.clippedFraction = clipped / total;
      stats.paprDb = 20 * Math.log10(rawPeak / rms);
      stats.symbols = bootSymbols(needsV3(h) ? 3 : 2) + PAYLOAD_TRAINING + nPay;
    }
    return out;
  }

  /** Map a scrambled bit stream onto data carriers, carrier by carrier, each taking its own bit count. */
  private writeDataSymbols(plan: CarrierPlan, bits: Uint8Array, nSym: number, x: Float64Array, o: number): number {
    const nb = plan.active.length;
    const re = new Float64Array(nb);
    const im = new Float64Array(nb);
    const isPilot = new Map(Array.from(plan.pilots, (k, i) => [k, plan.pilotValues[i]]));
    const dataIndex = new Map(Array.from(plan.data, (k, j) => [k, j]));
    let bitPos = 0;
    const read = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++, bitPos++) v = (v << 1) | ((bits[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
      return v;
    };
    for (let s = 0; s < nSym; s++) {
      for (let i = 0; i < nb; i++) {
        const k = plan.active[i];
        const pv = isPilot.get(k);
        if (pv !== undefined) {
          re[i] = pv;
          im[i] = 0;
          continue;
        }
        const b = plan.carrierBits[dataIndex.get(k)!];
        if (b === 0) {
          re[i] = 0;
          im[i] = 0;
        } else {
          [re[i], im[i]] = mapSymbol(read(b), b as BitsPerCarrier);
        }
      }
      o += writeSymbol(plan.fftSize, plan.cpLength, plan.active, re, im, x, o);
    }
    return o;
  }
}

/** OFDM data symbols needed for a payload of `bytes` at the given inner code rate. */
export function payloadSymbolCount(plan: CarrierPlan, bytes: number, codeRate: number): number {
  const bits = codeRate ? codedLength(bytes * 8, codeRate as 1 | 2 | 3 | 4) : bytes * 8;
  return Math.ceil(bits / plan.bitsPerSymbol);
}

/**
 * Build the scrambled bit stream that fills `nPay` symbols (MSB first).
 *  uncoded: bytes -> scramble
 *  coded:   bytes -> K=7 convolutional code (punctured) -> bit interleaver -> scramble
 * Scrambling covers the padding of the final symbol too, so no run of identical
 * values can build a coherent time-domain peak. Carriers consume the stream in order,
 * each taking its own number of bits (uniform for V2, bit-loaded for V3).
 */
export function payloadBits(plan: CarrierPlan, payload: Uint8Array, codeRate: number, nPay: number, seed = SCRAMBLE_PAYLOAD): Uint8Array {
  const totalBits = nPay * plan.bitsPerSymbol;
  const filled = new Uint8Array(Math.ceil(totalBits / 8));
  if (!codeRate) {
    filled.set(payload);
  } else {
    const coded = convEncode(payload, codeRate as 1 | 2 | 3 | 4);
    const p = permutation(coded.length);
    for (let i = 0; i < coded.length; i++) if (coded[p[i]]) filled[i >> 3] |= 1 << (7 - (i & 7));
  }
  return scramble(filled, seed);
}

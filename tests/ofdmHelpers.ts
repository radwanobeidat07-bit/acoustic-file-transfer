import { OfdmDemodulator, type OfdmBurstInfo, type OfdmDemodOptions } from '../src/modem/ofdm/ofdmDemodulator';
import { OfdmModulator } from '../src/modem/ofdm/ofdmModulator';
import type { OfdmParams } from '../src/modem/ofdm/params';
import type { BurstHeader } from '../src/modem/ofdm/burstHeader';
import { concatF32, pushChunked, randomBytes, silence } from './helpers';

export const BALANCED: OfdmParams = { fftSize: 512, cpLength: 128, loHz: 1500, hiHz: 12000, pilotSpacing: 8, bitsPerCarrier: 2 };
export const FEC = { headerParity: 8, bodyParity: 16 };

export interface RawResult {
  sent: Uint8Array[][];
  got: Array<{ payload: Uint8Array; header: BurstHeader; info: OfdmBurstInfo }>;
  /** Byte errors per received burst vs the matching sent burst (after deinterleaving, before RS). */
  byteErrors: number[];
  abandoned: string[];
}

/** Raw OFDM burst round trip (no protocol): each burst carries `framesPerBurst` random "frames". */
export function rawOfdmRoundTrip(
  params: OfdmParams,
  bursts: number,
  channel: (x: Float32Array) => Float32Array,
  opts: { frameBytes?: number; framesPerBurst?: number; seed?: number; gapSec?: number; chunkSeed?: number; amplitude?: number; demod?: OfdmDemodOptions } = {},
): RawResult {
  const mod = new OfdmModulator(params, { amplitude: opts.amplitude ?? 0.7 });
  const fb = opts.frameBytes ?? 200;
  const fpb = opts.framesPerBurst ?? 3;
  const sent: Uint8Array[][] = [];
  const parts: Float32Array[] = [silence(0.25, 48000)];
  for (let b = 0; b < bursts; b++) {
    const frames = Array.from({ length: fpb }, (_, i) => randomBytes(fb, (opts.seed ?? 1) * 1000 + b * 10 + i));
    sent.push(frames);
    parts.push(mod.renderBurst(frames, FEC), silence(opts.gapSec ?? 0.03, 48000));
  }
  parts.push(silence(0.3, 48000));
  const signal = channel(concatF32(parts));
  const got: RawResult['got'] = [];
  const abandoned: string[] = [];
  const demod = new OfdmDemodulator({
    burst: (payload, header, info) => got.push({ payload, header, info }),
    abandoned: (i) => abandoned.push(i.reason),
  }, opts.demod);
  pushChunked((c) => demod.push(c), signal, opts.chunkSeed ?? 3, 4096);
  const byteErrors = got.map((g) => {
    let best = Infinity;
    for (const frames of sent) {
      let e = 0;
      frames.forEach((f, i) => {
        for (let j = 0; j < fb; j++) if (g.payload[i * g.header.slotSize + j] !== f[j]) e++;
      });
      best = Math.min(best, e);
    }
    return best;
  });
  return { sent, got, byteErrors, abandoned };
}

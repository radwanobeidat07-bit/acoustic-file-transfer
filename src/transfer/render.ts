import type { Modulator } from '../modem/types';
import type { PlannedFrame, TransmissionPlan } from './sender';

export interface RenderOptions {
  /** Lead-in before the first frame: a quiet low pilot tone that wakes power-saving speaker amplifiers, then silence. */
  leadInMs: number;
  /** Silence after each frame (lets room echo decay before the next preamble). */
  gapMs: number;
}

export const DEFAULT_RENDER: RenderOptions = { leadInMs: 400, gapMs: 30 };

export interface AudioChunk {
  samples: Float32Array;
  /** Index into the frame sequence, or -1 for the lead-in. */
  index: number;
  frame?: PlannedFrame;
}

export function renderLeadIn(sampleRate: number, leadInMs: number): Float32Array {
  const n = Math.round((leadInMs / 1000) * sampleRate);
  const out = new Float32Array(n);
  const pilot = Math.round(n * 0.75);
  const f = 500;
  for (let i = 0; i < pilot; i++) {
    const env = Math.sin((Math.PI * i) / pilot);
    out[i] = 0.05 * env * Math.sin((2 * Math.PI * f * i) / sampleRate);
  }
  return out;
}

/** Lazily render a frame sequence; each chunk is one frame followed by its gap. Memory is bounded by one frame. */
export function* renderTransmission(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  modulator: Modulator,
  opts: RenderOptions = DEFAULT_RENDER,
): Generator<AudioChunk> {
  if (opts.leadInMs > 0) yield { samples: renderLeadIn(modulator.sampleRate, opts.leadInMs), index: -1 };
  const gap = Math.round((opts.gapMs / 1000) * modulator.sampleRate);
  for (let i = 0; i < sequence.length; i++) {
    const frame = modulator.renderFrame(plan.encode(sequence[i]));
    const samples = new Float32Array(frame.length + gap);
    samples.set(frame);
    yield { samples, index: i, frame: sequence[i] };
  }
}

export function transmissionSampleCount(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  modulator: Modulator,
  opts: RenderOptions = DEFAULT_RENDER,
): number {
  let n = Math.round((opts.leadInMs / 1000) * modulator.sampleRate);
  const gap = Math.round((opts.gapMs / 1000) * modulator.sampleRate);
  for (const pf of sequence) n += modulator.frameSampleCount(plan.frameBytes(pf)) + gap;
  return n;
}

/** Render an entire transmission into one buffer (tests / small exports only). */
export function renderToSamples(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  modulator: Modulator,
  opts: RenderOptions = DEFAULT_RENDER,
): Float32Array {
  const out = new Float32Array(transmissionSampleCount(plan, sequence, modulator, opts));
  let o = 0;
  for (const chunk of renderTransmission(plan, sequence, modulator, opts)) {
    out.set(chunk.samples, o);
    o += chunk.samples.length;
  }
  return out;
}

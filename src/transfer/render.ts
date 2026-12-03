import type { Transmitter } from '../modem/transmitter';
import type { PlannedFrame, TransmissionPlan } from './sender';

export interface RenderOptions {
  /** Lead-in before the first unit: a quiet low pilot tone that wakes power-saving speaker amplifiers, then silence. */
  leadInMs: number;
  /** Silence after each unit (lets room echo decay before the next preamble). */
  gapMs: number;
  /** Lead-in pilot frequency (default 500 Hz). V5 quiet transfers put it inside the quiet band. */
  pilotHz?: number;
  /** Lead-in pilot peak amplitude (default 0.05). */
  pilotAmplitude?: number;
}

export const DEFAULT_RENDER: RenderOptions = { leadInMs: 400, gapMs: 30 };

export interface AudioChunk {
  samples: Float32Array;
  /** Index (into the frame sequence) of the first frame in this chunk, or -1 for the lead-in. */
  index: number;
  /** First frame of the unit (kept for progress display). */
  frame?: PlannedFrame;
  /** All frames carried by this chunk. */
  frames: PlannedFrame[];
}

export function renderLeadIn(sampleRate: number, leadInMs: number, pilotHz = 500, pilotAmplitude = 0.05): Float32Array {
  const n = Math.round((leadInMs / 1000) * sampleRate);
  const out = new Float32Array(n);
  const pilot = Math.round(n * 0.75);
  const f = pilotHz;
  for (let i = 0; i < pilot; i++) {
    const env = Math.sin((Math.PI * i) / pilot);
    out[i] = pilotAmplitude * env * Math.sin((2 * Math.PI * f * i) / sampleRate);
  }
  return out;
}

/** Lazily render a frame sequence, one physical-layer unit (frame or burst) at a time. Memory is bounded by one unit. */
export function* renderTransmission(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  tx: Transmitter,
  opts: RenderOptions = DEFAULT_RENDER,
): Generator<AudioChunk> {
  if (opts.leadInMs > 0) yield { samples: renderLeadIn(tx.sampleRate, opts.leadInMs, opts.pilotHz, opts.pilotAmplitude), index: -1, frames: [] };
  const gap = Math.round((opts.gapMs / 1000) * tx.sampleRate);
  let index = 0;
  for (const unit of tx.units(plan, sequence)) {
    const audio = tx.render(plan, unit);
    const samples = new Float32Array(audio.length + gap);
    samples.set(audio);
    yield { samples, index, frame: unit[0], frames: unit };
    index += unit.length;
  }
}

export function transmissionSampleCount(plan: TransmissionPlan, sequence: PlannedFrame[], tx: Transmitter, opts: RenderOptions = DEFAULT_RENDER): number {
  let n = Math.round((opts.leadInMs / 1000) * tx.sampleRate);
  const gap = Math.round((opts.gapMs / 1000) * tx.sampleRate);
  for (const unit of tx.units(plan, sequence)) n += tx.unitSamples(plan, unit) + gap;
  return n;
}

/** Render an entire transmission into one buffer (tests / small exports only). */
export function renderToSamples(plan: TransmissionPlan, sequence: PlannedFrame[], tx: Transmitter, opts: RenderOptions = DEFAULT_RENDER): Float32Array {
  const out = new Float32Array(transmissionSampleCount(plan, sequence, tx, opts));
  let o = 0;
  for (const chunk of renderTransmission(plan, sequence, tx, opts)) {
    out.set(chunk.samples, o);
    o += chunk.samples.length;
  }
  return out;
}

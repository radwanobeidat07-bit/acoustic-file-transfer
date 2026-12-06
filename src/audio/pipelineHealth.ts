/**
 * V9.2: is the DECODER really processing the microphone audio?
 *
 * Up to V9.1 "Ready to receive" meant only that the capture worklet received samples. A decoder
 * worker that never started (for example a page left open across an update, whose worker file the
 * new deployment no longer serves) or that fell far behind the microphone still showed "Ready",
 * and the frame counters stayed at zero with no explanation.
 *
 * Inputs are measurements: frames counted by the capture worklet, samples the decoder reports
 * having processed (snapshot.streamSeconds), time since the decoder's last snapshot, and any
 * worker error. Nothing is estimated beyond their difference.
 */

export type DecoderStateKind = 'starting' | 'running' | 'behind' | 'stalled' | 'failed';

export interface DecoderState {
  state: DecoderStateKind;
  /** Seconds of microphone audio captured but not yet processed (null = unknown). */
  backlogSec: number | null;
  /** One sentence for the user. */
  detail: string;
}

export interface PipelineInputs {
  /** Time since this listening session started (ms). */
  sinceStartMs: number;
  /** Frames the capture worklet has received (reported about twice a second). */
  micFrames: number;
  sampleRate: number;
  /** Samples the decoder reports having processed; null before its first snapshot. */
  decoderSamples: number | null;
  /** Time since the decoder's last snapshot (ms); null before the first. */
  msSinceSnapshot: number | null;
  /** Error reported by the decoder worker, if any. */
  workerError: string | null;
}

/** The decoder must report within this time after listening starts. */
export const DECODER_START_MS = 5000;
/** Snapshots arrive several times a second; this long without one means the decoder is stuck. */
export const DECODER_STALL_MS = 5000;
/** Backlog above which reception is visibly delayed (the worklet reports every 0.5 s, so ≥ 1 s). */
export const BEHIND_SEC = 3;

export function decoderHealth(i: PipelineInputs): DecoderState {
  if (i.workerError) {
    return { state: 'failed', backlogSec: null, detail: `The decoder could not run (${i.workerError}). Reload the app: if this page was open during an update, reloading loads matching files.` };
  }
  if (i.decoderSamples === null || i.msSinceSnapshot === null) {
    if (i.sinceStartMs < DECODER_START_MS) return { state: 'starting', backlogSec: null, detail: 'Starting the decoder…' };
    return { state: 'failed', backlogSec: null, detail: 'The decoder did not start. Reload the app (if it was open during an update, reloading loads matching files).' };
  }
  if (i.msSinceSnapshot > DECODER_STALL_MS) {
    return { state: 'stalled', backlogSec: null, detail: `The decoder has not reported for ${Math.round(i.msSinceSnapshot / 1000)} s. Press Stop, then Start listening; if it repeats, reload the app.` };
  }
  const backlogSec = Math.max(0, (i.micFrames - i.decoderSamples) / i.sampleRate);
  if (i.micFrames > 0 && backlogSec > BEHIND_SEC) {
    return { state: 'behind', backlogSec, detail: `The decoder is ${backlogSec.toFixed(0)} s behind the microphone: this device cannot process every signal type in real time. Incoming sounds are decoded late.` };
  }
  if (i.decoderSamples <= 0) return { state: 'starting', backlogSec, detail: 'Waiting for the first audio at the decoder…' };
  return { state: 'running', backlogSec, detail: 'The decoder is processing microphone audio in real time.' };
}

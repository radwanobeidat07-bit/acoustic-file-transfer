import { MfskModulator } from '../modem/mfskModulator';
import { renderTransmission, transmissionSampleCount, type RenderOptions } from '../transfer/render';
import type { PlannedFrame, TransmissionPlan } from '../transfer/sender';
import { acquireWakeLock, createAudioContext, preferPlaybackSession } from './environment';
import { encodeWav, floatToPcm16, wavHeader } from './wav';

export interface PlaybackProgress {
  /** Index of the frame now playing (-1 during lead-in). */
  index: number;
  total: number;
  frame: PlannedFrame | null;
  elapsed: number;
  duration: number;
  sampleRate: number;
}

interface Scheduled {
  start: number;
  end: number;
  index: number;
  frame: PlannedFrame | null;
  source: AudioBufferSourceNode;
}

/** Seconds of audio kept scheduled ahead of the playback position. */
const LOOKAHEAD = 6;

/**
 * Plays a transmission through the default audio output. Frames are synthesised
 * lazily and scheduled back-to-back with sample-accurate AudioBufferSourceNode
 * start times, keeping only a few seconds of audio in memory.
 */
export class AcousticPlayer {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private scheduled: Scheduled[] = [];
  private wakeLock: { release(): Promise<void> } | null = null;

  get playing(): boolean {
    return this.timer !== null;
  }

  /** Must be called from a user gesture (click) so the browser allows audio playback. */
  async play(opts: {
    plan: TransmissionPlan;
    sequence: PlannedFrame[];
    amplitude: number;
    render: RenderOptions;
    onProgress: (p: PlaybackProgress) => void;
    onEnded: (completed: boolean) => void;
  }): Promise<void> {
    this.stop(false);
    preferPlaybackSession();
    if (!this.ctx || this.ctx.state === 'closed') this.ctx = createAudioContext({ latencyHint: 'playback' });
    const ctx = this.ctx;
    await ctx.resume();
    const sr = ctx.sampleRate;
    const modulator = new MfskModulator(opts.plan.options.profile.modem, sr, opts.amplitude);
    const duration = transmissionSampleCount(opts.plan, opts.sequence, modulator, opts.render) / sr;
    const gen = renderTransmission(opts.plan, opts.sequence, modulator, opts.render);
    const t0 = ctx.currentTime + 0.15;
    let next = t0;
    let exhausted = false;
    this.wakeLock = await acquireWakeLock();

    const tick = () => {
      const now = ctx.currentTime;
      while (!exhausted && next - now < LOOKAHEAD) {
        const r = gen.next();
        if (r.done) {
          exhausted = true;
          break;
        }
        const chunk = r.value;
        const buf = ctx.createBuffer(1, chunk.samples.length, sr);
        buf.getChannelData(0).set(chunk.samples);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(next);
        const end = next + chunk.samples.length / sr;
        this.scheduled.push({ start: next, end, index: chunk.index, frame: chunk.frame ?? null, source: src });
        next = end;
      }
      this.scheduled = this.scheduled.filter((s) => s.end > now - 1);
      const cur = this.scheduled.find((s) => s.start <= now && now < s.end);
      opts.onProgress({
        index: cur ? cur.index : now < t0 ? -1 : opts.sequence.length,
        total: opts.sequence.length,
        frame: cur?.frame ?? null,
        elapsed: Math.max(0, now - t0),
        duration,
        sampleRate: sr,
      });
      if (exhausted && now >= next) {
        this.stop(false);
        opts.onEnded(true);
      }
    };
    this.timer = setInterval(tick, 100);
    tick();
  }

  stop(closeContext = true): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.scheduled) {
      try {
        s.source.stop();
      } catch {
        /* already stopped */
      }
    }
    this.scheduled = [];
    void this.wakeLock?.release();
    this.wakeLock = null;
    if (closeContext && this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}

/**
 * Render a transmission to a 16-bit mono WAV Blob, one frame at a time (bounded
 * working memory; the Blob parts are held by the browser).
 */
export async function exportWav(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  amplitude: number,
  render: RenderOptions,
  sampleRate = 48000,
  onProgress?: (fraction: number) => void,
): Promise<Blob> {
  const modulator = new MfskModulator(plan.options.profile.modem, sampleRate, amplitude);
  const total = transmissionSampleCount(plan, sequence, modulator, render);
  if (total < 1e6) {
    // Small enough to build in one go.
    const parts: Float32Array[] = [];
    for (const c of renderTransmission(plan, sequence, modulator, render)) parts.push(c.samples);
    const all = new Float32Array(total);
    let o = 0;
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    const wav = encodeWav(all, sampleRate);
    return new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
  }
  const parts: BlobPart[] = [wavHeader(total, sampleRate).buffer as ArrayBuffer];
  let i = 0;
  for (const c of renderTransmission(plan, sequence, modulator, render)) {
    parts.push(floatToPcm16(c.samples).buffer as ArrayBuffer);
    if (++i % 8 === 0) {
      onProgress?.(c.index / sequence.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return new Blob(parts, { type: 'audio/wav' });
}

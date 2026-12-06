import { Resampler } from '../dsp/resampler';
import { audioSession } from './audioSession';
import { createAudioContext } from './environment';

/**
 * Plays 48 kHz waveforms produced by the V3 session (control replies, data windows)
 * one after another and reports when each has finished. Uses a 48 kHz AudioContext
 * when the browser allows it, otherwise resamples to the device rate.
 * Must be constructed from a user gesture.
 */
/** V9.2: longest wait for the browser to resume a paused output context. */
export const RESUME_TIMEOUT_MS = 1500;

export class WaveformPlayer {
  private readonly ctx: AudioContext;
  private queueEnd = 0;
  private closed = false;
  private sources = new Set<AudioBufferSourceNode>();
  private readonly releaseSession: () => void;

  /** V8: a player used next to a live microphone takes no session action of its own (the capture hold decides). */
  constructor() {
    this.releaseSession = audioSession.acquire('playback', 'reply player');
    let ctx: AudioContext;
    try {
      ctx = createAudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    } catch {
      ctx = createAudioContext({ latencyHint: 'interactive' });
    }
    this.ctx = ctx;
    void ctx.resume().catch(() => undefined);
  }

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }

  /** Schedule samples (48 kHz) after anything already queued; resolves when they have played. */
  async play(samples48k: Float32Array, finishBy?: number, rate = 48000): Promise<{ start: number; end: number }> {
    if (finishBy !== undefined && this.ctx.state !== 'running') throw new Error('Reply audio context is paused');
    if (this.ctx.state !== 'running') {
      // V9.2: resume() stays pending forever when the browser requires a tap first (an audio context
      // created outside a user gesture, or after backgrounding). Never wait for it unboundedly.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.ctx.resume(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The browser kept the speaker paused: tap the screen (for example Start listening or Announce) so it allows sound, then try again.')), RESUME_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
    }
    if (this.closed) throw new Error('Reply player was closed');
    let samples = samples48k;
    if (rate !== this.ctx.sampleRate && rate !== 48000) throw new Error(`cannot play ${rate} Hz audio on a ${this.ctx.sampleRate} Hz context`);
    if (this.ctx.sampleRate !== rate) {
      const r = new Resampler(48000, this.ctx.sampleRate);
      const a = r.push(samples48k);
      const tail = r.push(new Float32Array(64));
      samples = new Float32Array(a.length + tail.length);
      samples.set(a);
      samples.set(tail, a.length);
    }
    const buf = this.ctx.createBuffer(1, samples.length, this.ctx.sampleRate);
    buf.getChannelData(0).set(samples);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    const start = Math.max(this.ctx.currentTime + 0.02, this.sources.size ? this.queueEnd : 0);
    const end = start + buf.duration;
    const stamp = this.ctx.getOutputTimestamp?.();
    const outStart = performance.timeOrigin + (stamp?.performanceTime && stamp.contextTime !== undefined
      ? stamp.performanceTime + 1000 * (start - stamp.contextTime)
      : performance.now() + 1000 * (start - this.ctx.currentTime));
    const outEnd = outStart + buf.duration * 1000;
    if (finishBy !== undefined && outEnd > finishBy) {
      src.disconnect();
      throw new Error('Reply no longer fits the listening window');
    }
    this.queueEnd = end;
    this.sources.add(src);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.sources.delete(src);
        this.ctx.removeEventListener('statechange', onState);
        src.disconnect();
      };
      const onState = () => {
        if (this.ctx.state === 'running') return;
        cleanup();
        try { src.stop(); } catch { /* already stopped */ }
        reject(new Error('Reply playback was interrupted'));
      };
      src.onended = () => {
        cleanup();
        if (this.closed || this.ctx.currentTime + 0.003 < end) reject(new Error('Reply playback was cancelled'));
        else resolve({ start: outStart, end: outEnd });
      };
      this.ctx.addEventListener('statechange', onState);
      src.start(start);
    });
  }

  /** V9: play audio synthesised at this context's own rate (no resampling of the quiet band). */
  playNative(samples: Float32Array): Promise<{ start: number; end: number }> {
    return this.play(samples, undefined, this.ctx.sampleRate);
  }

  get running(): boolean {
    return !this.closed && this.ctx.state === 'running';
  }

  close(): void {
    this.closed = true;
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    void this.ctx.close();
    this.releaseSession();
  }
}

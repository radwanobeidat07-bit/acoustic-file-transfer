import { Resampler } from '../dsp/resampler';
import { audioSession } from './audioSession';
import { createAudioContext } from './environment';

/**
 * Plays 48 kHz waveforms produced by the V3 session (control replies, data windows)
 * one after another and reports when each has finished. Uses a 48 kHz AudioContext
 * when the browser allows it, otherwise resamples to the device rate.
 * Must be constructed from a user gesture.
 */
export class WaveformPlayer {
  private readonly ctx: AudioContext;
  private queueEnd = 0;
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
    void ctx.resume();
  }

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }

  /** Schedule samples (48 kHz) after anything already queued; resolves when they have played. */
  async play(samples48k: Float32Array): Promise<void> {
    await this.ctx.resume();
    let samples = samples48k;
    if (this.ctx.sampleRate !== 48000) {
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
    const start = Math.max(this.ctx.currentTime + 0.02, this.queueEnd);
    this.queueEnd = start + buf.duration;
    this.sources.add(src);
    await new Promise<void>((resolve) => {
      src.onended = () => {
        this.sources.delete(src);
        resolve();
      };
      src.start(start);
    });
  }

  close(): void {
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

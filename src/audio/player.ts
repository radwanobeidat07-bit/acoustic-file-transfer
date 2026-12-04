import { Resampler } from '../dsp/resampler';
import type { LinkProfile } from '../modem/profiles';
import { createTransmitter, type Transmitter } from '../modem/transmitter';
import { renderTransmission, transmissionSampleCount, type RenderOptions } from '../transfer/render';
import type { PlannedFrame, TransmissionPlan } from '../transfer/sender';
import { audioSession } from './audioSession';
import { acquireWakeLock, createAudioContext } from './environment';
import { encodeWav, floatToPcm16, wavHeader } from './wav';

export interface PlaybackProgress {
  /** Index of the first frame of the unit now playing (-1 during lead-in). */
  index: number;
  total: number;
  frame: PlannedFrame | null;
  elapsed: number;
  duration: number;
  sampleRate: number;
  /** Signal rate the transmitter synthesises at (differs from sampleRate if resampled). */
  signalRate: number;
  /** Measured peak / RMS of the most recently scheduled audio unit. */
  peak: number;
  rms: number;
  /** OFDM only: fraction of samples limited by the PAPR clipper in the last unit. */
  clipped: number | null;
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

function contextFor(tx: Transmitter): AudioContext {
  if (tx.fixedRate) {
    try {
      return createAudioContext({ latencyHint: 'playback', sampleRate: tx.sampleRate });
    } catch {
      /* fall through: resample instead */
    }
  }
  return createAudioContext({ latencyHint: 'playback' });
}

/**
 * Plays a transmission through the default audio output. Units (MFSK frames or OFDM
 * bursts) are synthesised lazily and scheduled back-to-back with sample-accurate
 * AudioBufferSourceNode start times, keeping only a few seconds of audio in memory.
 */
export class AcousticPlayer {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private scheduled: Scheduled[] = [];
  private wakeLock: { release(): Promise<void> } | null = null;
  /** V7.1: units that had to start later than scheduled (playStream; diagnostics). */
  slips = 0;
  /** V8: playback hold on the page's audio session (released by stop()). */
  private releaseSession: (() => void) | null = null;

  private holdSession(): void {
    this.releaseSession ??= audioSession.acquire('playback', 'acoustic player');
  }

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
    this.stop();
    this.holdSession();
    const profile: LinkProfile = opts.plan.options.profile;
    // MFSK synthesises at whatever rate the device uses; OFDM needs its own rate.
    let tx = createTransmitter(profile, 48000, opts.amplitude);
    const ctx = contextFor(tx);
    this.ctx = ctx;
    await ctx.resume();
    const sr = ctx.sampleRate;
    if (!tx.fixedRate) tx = createTransmitter(profile, sr, opts.amplitude);
    const resampler = tx.sampleRate !== sr ? new Resampler(tx.sampleRate, sr) : null;
    const duration = transmissionSampleCount(opts.plan, opts.sequence, tx, opts.render) / tx.sampleRate;
    const gen = renderTransmission(opts.plan, opts.sequence, tx, opts.render);
    const t0 = ctx.currentTime + 0.15;
    let next = t0;
    let exhausted = false;
    let peak = 0;
    let rms = 0;
    this.wakeLock = await acquireWakeLock();

    const tick = () => {
      const now = ctx.currentTime;
      while (!exhausted && next - now < LOOKAHEAD) {
        const r = gen.next();
        let samples: Float32Array;
        if (r.done) {
          exhausted = true;
          if (!resampler) break;
          samples = resampler.push(new Float32Array(64)); // flush resampler tail
          if (!samples.length) break;
        } else samples = resampler ? resampler.push(r.value.samples) : r.value.samples;
        if (!samples.length) continue;
        let pk = 0;
        let sq = 0;
        for (let i = 0; i < samples.length; i++) {
          const a = Math.abs(samples[i]);
          if (a > pk) pk = a;
          sq += samples[i] * samples[i];
        }
        if (!r.done && r.value.index >= 0) {
          peak = pk;
          rms = Math.sqrt(sq / samples.length);
        }
        const buf = ctx.createBuffer(1, samples.length, sr);
        buf.getChannelData(0).set(samples);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(next);
        const end = next + samples.length / sr;
        this.scheduled.push({ start: next, end, index: r.done ? -2 : r.value.index, frame: r.done ? null : (r.value.frame ?? null), source: src });
        next = end;
      }
      this.scheduled = this.scheduled.filter((s) => s.end > now - 1);
      const cur = this.scheduled.find((s) => s.start <= now && now < s.end && s.index !== -2);
      opts.onProgress({
        index: cur ? cur.index : now < t0 ? -1 : opts.sequence.length,
        total: opts.sequence.length,
        frame: cur?.frame ?? null,
        elapsed: Math.max(0, now - t0),
        duration,
        sampleRate: sr,
        signalRate: tx.sampleRate,
        peak,
        rms,
        clipped: tx.lastStats ? tx.lastStats.clippedFraction : null,
      });
      if (exhausted && now >= next) {
        this.stopTimer();
        opts.onEnded(true);
      }
    };
    this.timer = setInterval(tick, 100);
    tick();
  }

  /**
   * Play units synthesised directly at the output rate (V6: rate-independent modem, no
   * resampling). `prepare` receives the context's real sample rate and may throw (e.g. a
   * band the output cannot reproduce): nothing is played then.
   */
  async playStream(opts: {
    prepare: (sampleRate: number) => { units: Iterator<{ samples: Float32Array; index: number }>; duration: number; total: number };
    onProgress: (p: PlaybackProgress) => void;
    onEnded: (completed: boolean) => void;
    /** V7.1: keep the AudioContext of a previous playStream (repair passes after the user's click). */
    keepContext?: boolean;
  }): Promise<void> {
    let ctx: AudioContext;
    if (opts.keepContext && this.ctx && this.ctx.state !== 'closed') {
      this.stopTimer();
      for (const s of this.scheduled) { try { s.source.stop(); } catch { /* already stopped */ } }
      this.scheduled = [];
      ctx = this.ctx;
    } else {
      this.stop();
      this.holdSession();
      ctx = createAudioContext({ latencyHint: 'playback' });
      this.ctx = ctx;
    }
    await ctx.resume();
    const sr = ctx.sampleRate;
    let prepared;
    try {
      prepared = opts.prepare(sr);
    } catch (e) {
      this.stop();
      throw e;
    }
    const { units, duration, total } = prepared;
    const t0 = ctx.currentTime + 0.15;
    this.slips = 0;
    let next = t0;
    let exhausted = false;
    let peak = 0, rms = 0;
    this.wakeLock = await acquireWakeLock();
    const tick = () => {
      const now = ctx.currentTime;
      while (!exhausted && next - now < LOOKAHEAD) {
        const r = units.next();
        if (r.done) { exhausted = true; break; }
        const samples = r.value.samples;
        if (!samples.length) continue;
        let pk = 0, sq = 0;
        for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > pk) pk = a; sq += samples[i] * samples[i]; }
        if (r.value.index >= 0) { peak = pk; rms = Math.sqrt(sq / samples.length); }
        const buf = ctx.createBuffer(1, samples.length, sr);
        buf.getChannelData(0).set(samples);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        // V7.1: a unit scheduled in the past would start "now" and overlap the next unit
        // (scheduled from the original timeline): shift the timeline instead.
        const at = Math.max(next, ctx.currentTime + 0.01);
        if (at > next + 1e-6) this.slips++;
        src.start(at);
        const end = at + samples.length / sr;
        this.scheduled.push({ start: at, end, index: r.value.index, frame: null, source: src });
        next = end;
      }
      this.scheduled = this.scheduled.filter((x) => x.end > now - 1);
      const cur = this.scheduled.find((x) => x.start <= now && now < x.end);
      opts.onProgress({ index: cur ? cur.index : now < t0 ? -1 : total, total, frame: null, elapsed: Math.max(0, now - t0), duration, sampleRate: sr, signalRate: sr, peak, rms, clipped: null });
      if (exhausted && now >= next) {
        this.stopTimer();
        opts.onEnded(true);
      }
    };
    this.timer = setInterval(tick, 100);
    tick();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
  }

  stop(): void {
    this.stopTimer();
    for (const s of this.scheduled) {
      try {
        s.source.stop();
      } catch {
        /* already stopped */
      }
    }
    this.scheduled = [];
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.releaseSession?.();
    this.releaseSession = null;
  }
}

/** The transmitter used for WAV export (OFDM: its own 48 kHz; MFSK: 48 kHz). */
export function exportTransmitter(profile: LinkProfile, amplitude: number): Transmitter {
  return createTransmitter(profile, 48000, amplitude);
}

/**
 * Render a transmission to a 16-bit mono WAV Blob, one unit at a time (bounded
 * working memory; the Blob parts are held by the browser).
 */
export async function exportWav(
  plan: TransmissionPlan,
  sequence: PlannedFrame[],
  amplitude: number,
  render: RenderOptions,
  onProgress?: (fraction: number) => void,
): Promise<Blob> {
  const tx = exportTransmitter(plan.options.profile, amplitude);
  const sampleRate = tx.sampleRate;
  const total = transmissionSampleCount(plan, sequence, tx, render);
  if (total < 2e6) {
    const all = new Float32Array(total);
    let o = 0;
    for (const c of renderTransmission(plan, sequence, tx, render)) {
      all.set(c.samples, o);
      o += c.samples.length;
    }
    const wav = encodeWav(all, sampleRate);
    return new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
  }
  const parts: BlobPart[] = [wavHeader(total, sampleRate).buffer as ArrayBuffer];
  let i = 0;
  for (const c of renderTransmission(plan, sequence, tx, render)) {
    parts.push(floatToPcm16(c.samples).buffer as ArrayBuffer);
    if (++i % 4 === 0) {
      onProgress?.(c.index / sequence.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return new Blob(parts, { type: 'audio/wav' });
}

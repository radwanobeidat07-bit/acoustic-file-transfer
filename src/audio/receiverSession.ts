import type { LinkProfile } from '../modem/profiles';
import type { Q6Band } from '../modem/quiet6/params';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';
import type { FromWorker, LinkCommand, RepairAnswerConfig, SessionInit, SpectrumRequest, ToWorker } from '../workers/messages';
import { WaveformPlayer } from './waveformPlayer';
import { audioSession } from './audioSession';
import { decoderHealth, type DecoderState } from './pipelineHealth';
import { acquireWakeLock, createAudioContext } from './environment';
import { describeTrack, emptyDiagnostics, MicError, micErrorMessage, microphonePermission, openMicrophone, type MicDiagnostics } from './microphone';
import { decodeWav } from './wav';

export type ReceivedFile = Omit<Extract<FromWorker, { type: 'file' }>, 'type'>;

export interface SessionCallbacks {
  onSnapshot(s: EngineSnapshot): void;
  onLogs(entries: LogEntry[]): void;
  onFile(f: ReceivedFile, acceptSecure?: () => void): void;
  onError(message: string): void;
  /** V3 session snapshots (sender or receiver role). */
  onSession?(m: Extract<FromWorker, { type: 'session' }>): void;
  /** The session asked to play something (instrumentation: start-up latency). */
  onTransmit?(): void;
  /** V4 link-layer snapshots. */
  onLink?(m: Extract<FromWorker, { type: 'link' }>): void;
  /** V5 quiet receive: input spectrum and test-tone reports. */
  onSpectrum?(m: Extract<FromWorker, { type: 'spectrum' }>): void;
  /** V7.1: a quiet repair-feedback message (NEED / DONE) was decoded. */
  onQ6Control?(transferId: number, payload: Uint8Array, seq: number): void;
  /** V7.2: a quiet burst was acquired but not decoded. */
  onQ6Undecoded?(stage: 'header-rejected' | 'crc-failed'): void;
  /** V8.1: a quiet preamble was acquired (sender microphones only). */
  onQ6Sync?(): void;
  /** V8: the live microphone pipeline changed health (interruption, mute, end, recovery). */
  onAudioState?(h: AudioHealth): void;
  /** V9: an APP frame (messaging, presence, games, ranging…) was decoded. V9.4: with its level, mode and stream time. */
  onApp?(data: Uint8Array, snrDb: number, band: string, extra?: { levelDb?: number; modeId?: number; t: number }): void;
  /** V9.4: structured tone measurement (receivers started with diagTones). */
  onDiag?(m: Extract<FromWorker, { type: 'diag' }>): void;
  /** V9.2: the decoder worker itself failed (script not loadable, uncaught error). */
  onWorkerFailed?(message: string): void;
}

/**
 * V8: health of the live capture pipeline. "running" only once microphone samples
 * actually reach the decoder.
 */
export interface AudioHealth {
  state: 'starting' | 'running' | 'no-samples' | 'interrupted' | 'muted' | 'ended' | 'stopped';
  detail: string;
  /** The user must press a button to resume (the browser needs a gesture or a new stream). */
  needsUser: boolean;
}

export interface MicInfo {
  sampleRate: number;
  label: string;
  /** Settings actually applied by the browser (may ignore our requests). */
  applied: { echoCancellation?: boolean | string; noiseSuppression?: boolean; autoGainControl?: boolean; sampleRate?: number; channelCount?: number };
  supported: { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean };
  /** V8: full initialisation report (copyable). */
  diagnostics: MicDiagnostics;
}

/** ms to wait for the first microphone samples before reporting "no samples". */
export const FIRST_SAMPLES_TIMEOUT_MS = 2500;
/** V9.4: pause between releasing the microphone and playing (the output route needs time to change). */
export const RELEASE_SETTLE_MS = 250;

/** V9.4: options of one start. */
export interface MicStartOptions {
  /** Capture from this input (MediaDeviceInfo.deviceId); null or absent: the system default. */
  deviceId?: string | null;
}

/** V9.4: what the live input actually is (shown before anything is called "Listening"). */
export interface InputFacts {
  label: string;
  deviceId: string | null;
  /** The selected input was not available and the default was opened. */
  fallback: boolean;
  trackRate: number | null;
  contextRate: number;
  contextState: string;
  channelCount: number | null;
  echoCancellation: unknown;
  noiseSuppression: unknown;
  autoGainControl: unknown;
  released: boolean;
  /**
   * V9.4: audio the system captured for this track but did not deliver to the page (frames, and
   * their duration in ms), as the browser counts it (MediaStreamTrack.stats). A dropout breaks the
   * frame it falls in. null: this browser does not report it. Counted from the start of the track.
   */
  dropped: { frames: number; ms: number } | null;
}

interface TrackAudioStats { deliveredFrames?: number; totalFrames?: number; deliveredFramesDuration?: number; totalFramesDuration?: number }

function droppedOf(tr: MediaStreamTrack | undefined): { frames: number; ms: number } | null {
  try {
    const st = (tr as (MediaStreamTrack & { stats?: TrackAudioStats | null }) | undefined)?.stats;
    if (!st || typeof st.totalFrames !== 'number' || typeof st.deliveredFrames !== 'number') return null;
    const ms = typeof st.totalFramesDuration === 'number' && typeof st.deliveredFramesDuration === 'number' ? st.totalFramesDuration - st.deliveredFramesDuration : 0;
    return { frames: Math.max(0, st.totalFrames - st.deliveredFrames), ms: Math.max(0, Math.round(ms)) };
  } catch {
    return null;
  }
}

export interface DecoderConfig {
  /** Physical layers to listen for (all of them in "auto" mode). */
  profiles: LinkProfile[];
  maxFileSize: number;
  detectionThreshold: number;
  /** False on a V3 sender: decode only control frames. */
  acceptData?: boolean;
  /** V5 quiet receive: report the input spectrum (and test tones). */
  spectrum?: SpectrumRequest;
  /** V6 quiet receive: bands for the V6 demodulators. */
  quiet6?: Q6Band[];
  /** V6 receiver: high-pass prefilter for the V5 MFSK demodulators (Hz), null = off. */
  mfskPrefilterHz?: number | null;
  q6Threshold?: number;
  q6Stages?: { blanking?: boolean; notch?: boolean; refine?: boolean };
  /** V7 automatic receiver: activity gate for the audible decoders. */
  audibleGate?: { preRollSec?: number; holdSec?: number; thresholdDb?: number };
  /** V7.1: answer quiet senders that listen for repair requests (needs the speaker). */
  repairAnswers?: RepairAnswerConfig;
  /** V9.4: run the structured tone measurement (src/diag/toneSweep.ts). */
  diagTones?: boolean;
  /** V24: keep recent input for ranging captures. */
  ranging?: boolean;
  /** V9: report quiet preambles (carrier sense for the platform's listen-before-talk). */
  platform?: boolean;
}

function spawnWorker(cb: SessionCallbacks, onTransmit?: (id: number, samples: Float32Array, finishBy?: number) => void, onRanging?: (r: Extract<FromWorker, { type: 'ranging' }>['result']) => void): Worker {
  const worker = new Worker(new URL('../workers/decoder.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<FromWorker>) => {
    const m = ev.data;
    if (m.type === 'transmit') {
      cb.onTransmit?.();
      onTransmit?.(m.id, m.samples, m.finishBy);
    }
    else if (m.type === 'session') cb.onSession?.(m);
    else if (m.type === 'link') cb.onLink?.(m);
    else if (m.type === 'spectrum') cb.onSpectrum?.(m);
    else if (m.type === 'q6control') cb.onQ6Control?.(m.transferId, m.payload, m.seq);
    else if (m.type === 'q6undecoded') cb.onQ6Undecoded?.(m.stage);
    else if (m.type === 'q6sync') cb.onQ6Sync?.();
    else if (m.type === 'app') cb.onApp?.(m.data, m.snrDb, m.band, { levelDb: m.levelDb, modeId: m.modeId, t: m.t });
    else if (m.type === 'diag') cb.onDiag?.(m);
    else if (m.type === 'ranging') onRanging?.(m.result);
    else if (m.type === 'snapshot') cb.onSnapshot(m.snapshot);
    else if (m.type === 'logs') cb.onLogs(m.entries);
    else if (m.type === 'file') cb.onFile(m, () => send(worker, { type: 'secure-verified', transferId: m.transferId, envelopeHash: m.sha256 }));
    else if (m.type === 'error') cb.onError(m.message);
  };
  worker.onerror = (e) => {
    // V9.2: a worker whose script cannot be fetched reports no message; say what that means.
    const msg = `Decoder worker failed: ${e.message || 'its program file could not be loaded'}`;
    cb.onWorkerFailed?.(msg);
    cb.onError(msg);
  };
  return worker;
}

function send(worker: Worker, msg: ToWorker, transfer: Transferable[] = []): void {
  worker.postMessage(msg, transfer);
}

/**
 * Live microphone receive session. The capture AudioWorklet posts raw sample blocks
 * straight to the decoder worker over a MessageChannel; the main thread only renders UI.
 * The worker (and therefore every packet received so far) survives stop/start of the
 * microphone, so a sender can repeat the transmission and the receiver accumulates.
 */
export class MicReceiver {
  private worker: Worker | null = null;
  private workerKey = '';
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;
  private player: WaveformPlayer | null = null;
  analyser: AnalyserNode | null = null;
  private starting = false;
  private startToken = 0;
  private diag: MicDiagnostics | null = null;
  private releaseSession: (() => void) | null = null;
  private unwatch: (() => void) | null = null;
  private healthState: AudioHealth['state'] = 'stopped';
  private controlKeys: Record<string, Uint8Array> = {};
  // V9.4
  private source: MediaStreamAudioSourceNode | null = null;
  private deviceId: string | null = null;
  private bindTrack: ((t: MediaStreamTrack) => void) | null = null;
  private releaseDepth = 0;
  private releaseGate: Promise<void> = Promise.resolve();
  private isReleased = false;
  private muted = false;
  private releaseForTx = false;
  private levelBuf: Float32Array<ArrayBuffer> | null = null;

  /** V9.4 receive-only mode: nothing this receiver's worker decides to send is played. */
  setMuted(on: boolean): void {
    this.muted = on;
    if (this.worker) send(this.worker, { type: 'mute', on });
  }

  /** V9.4: start the structured tone measurement again from now. */
  resetDiag(): void {
    if (this.worker) send(this.worker, { type: 'diag-reset' });
  }

  /** V9.4: the microphone track is released for a transmission right now. */
  get released(): boolean {
    return this.isReleased;
  }

  /**
   * V9.4: full-band level of the live input over the last ~85 ms (dBFS), straight from the capture
   * graph. null when not listening or while the microphone is released.
   */
  inputLevel(): { rmsDb: number; peakDb: number } | null {
    const a = this.analyser;
    if (!a || this.isReleased) return null;
    const buf = (this.levelBuf ??= new Float32Array(a.fftSize));
    a.getFloatTimeDomainData(buf);
    let sq = 0, pk = 0;
    for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > pk) pk = v; sq += buf[i] * buf[i]; }
    return { rmsDb: 20 * Math.log10(Math.max(Math.sqrt(sq / buf.length), 1e-7)), peakDb: 20 * Math.log10(Math.max(pk, 1e-7)) };
  }

  /** V9.4: the live input as the browser reports it (null when not listening). */
  inputFacts(): InputFacts | null {
    if (!this.ctx) return null;
    const tr = this.stream?.getAudioTracks()[0];
    const st = (tr?.getSettings?.() ?? {}) as MediaTrackSettings;
    return {
      label: tr?.label || (this.isReleased ? 'released for a transmission' : 'default microphone'),
      deviceId: st.deviceId ?? null,
      fallback: !!this.diag?.deviceFallback,
      trackRate: typeof st.sampleRate === 'number' ? st.sampleRate : null,
      contextRate: this.ctx.sampleRate,
      contextState: this.ctx.state,
      channelCount: typeof st.channelCount === 'number' ? st.channelCount : null,
      echoCancellation: st.echoCancellation,
      noiseSuppression: st.noiseSuppression,
      autoGainControl: st.autoGainControl,
      released: this.isReleased,
      dropped: droppedOf(tr),
    };
  }

  /**
   * V9.4: run `fn` (a playback) with the microphone track released, then reopen it. The capture
   * context, the worklet and the decoder (with every packet it holds) stay; only the input stream
   * is closed, which is what makes some phones leave their "call" audio route. Nested calls share
   * one release. This device hears nothing from the release until the reopen.
   */
  async withRelease<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.ctx) return fn();
    if (this.releaseDepth++ === 0) {
      this.releaseGate = this.releaseGate.catch(() => undefined).then(() => this.releaseTrack()).then(() => new Promise<void>((r) => setTimeout(r, RELEASE_SETTLE_MS)));
    }
    await this.releaseGate.catch(() => undefined);
    try {
      return await fn();
    } finally {
      if (--this.releaseDepth === 0) this.releaseGate = this.releaseGate.catch(() => undefined).then(() => this.reacquireTrack()).catch(() => undefined);
    }
  }

  /** Resolves once a pending release/reopen has finished. */
  settled(): Promise<void> {
    return this.releaseGate.catch(() => undefined);
  }

  private async releaseTrack(): Promise<void> {
    if (!this.ctx || !this.stream || this.isReleased) return;
    this.isReleased = true;
    if (this.diag) this.diag.releases++;
    try { this.source?.disconnect(); } catch { /* already disconnected */ }
    this.source = null;
    this.stream.getTracks().forEach((t) => t.stop());
  }

  private async reacquireTrack(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.isReleased) return;
    const token = this.startToken;
    try {
      const scratch = emptyDiagnostics();
      const stream = await openMicrophone(scratch, { deviceId: this.deviceId });
      if (token !== this.startToken || this.ctx !== ctx) { stream.getTracks().forEach((t) => t.stop()); return; }
      const source = ctx.createMediaStreamSource(stream);
      if (this.node) source.connect(this.node);
      if (this.analyser) source.connect(this.analyser);
      this.stream = stream;
      this.source = source;
      this.isReleased = false;
      this.bindTrack?.(stream.getAudioTracks()[0]);
      if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
    } catch (e) {
      if (token !== this.startToken) return;
      if (this.diag) this.diag.reopenFailures++;
      this.setHealth('ended', `The microphone could not be reopened after transmitting (${(e as Error).message}). Packets received so far are kept: press Resume listening.`, true);
    }
  }

  /** V8: keys used to authenticate repair replies to paired senders (kept across restarts). */
  setControlKeys(keys: Record<string, Uint8Array>): void {
    this.controlKeys = keys;
    if (this.worker) send(this.worker, { type: 'control-keys', keys });
  }

  constructor(private readonly cb: SessionCallbacks) {}

  /** V9.2: decoder liveness for pipeline(): baseline and latest processed sample counts. */
  private pipe: { startedAt: number; base: number; decoderSamples: number | null; lastSnapAt: number | null; workerError: string | null } = { startedAt: 0, base: 0, decoderSamples: null, lastSnapAt: null, workerError: null };

  /**
   * V9.2: whether the decoder really processes the microphone audio (null when not listening).
   * Readiness must come from here, not from getUserMedia or the capture worklet alone.
   */
  pipeline(): (DecoderState & { micFrames: number; decoderSamples: number | null; sampleRate: number }) | null {
    if (!this.ctx) return null;
    const now = performance.now();
    const micFrames = this.diag?.samplesReceived ?? 0;
    const decoderSamples = this.pipe.lastSnapAt === null || this.pipe.decoderSamples === null ? null : Math.max(0, this.pipe.decoderSamples - this.pipe.base);
    const h = decoderHealth({
      sinceStartMs: now - this.pipe.startedAt,
      micFrames,
      sampleRate: this.ctx.sampleRate,
      decoderSamples,
      msSinceSnapshot: this.pipe.lastSnapAt === null ? null : now - this.pipe.lastSnapAt,
      workerError: this.pipe.workerError,
    });
    return { ...h, micFrames, decoderSamples, sampleRate: this.ctx.sampleRate };
  }

  private rangingWaiters = new Map<number, (r: Extract<FromWorker, { type: 'ranging' }>['result']) => void>();

  /** V24: record and analyse (see src/platform/ranging.ts). Needs a running worker started with ranging. */
  armRanging(id: number, role: 'initiator' | 'responder', futureSec: number, pastSec: number): Promise<Extract<FromWorker, { type: 'ranging' }>['result']> {
    const w = this.worker;
    if (!w || !this.ctx) return Promise.reject(new Error('microphone is not listening'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rangingWaiters.delete(id);
        reject(new Error('ranging capture timed out'));
      }, (futureSec + 5) * 1000);
      this.rangingWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      send(w, { type: 'ranging-arm', id, futureSec, pastSec, role });
    });
  }

  /** V9.2: the selected audio input as the browser names it (null when not listening). */
  get inputLabel(): string | null {
    return this.stream?.getAudioTracks()[0]?.label || null;
  }

  /** Sample rate of the live capture context (null when not listening). */
  get captureRate(): number | null {
    return this.ctx?.sampleRate ?? null;
  }

  get listening(): boolean {
    return !!this.ctx;
  }

  /**
   * Start the microphone. With `session`, also start a V3 bidirectional session: this
   * device then plays the session's transmissions through its speaker as well.
   *
   * V8 order (everything before the first await runs inside the user's tap):
   *   1. capture hold on the page audio session → "play-and-record" where the API exists
   *   2. reply player (if this receiver answers) — no longer forces "playback"
   *   3. AudioContext created and resume() requested
   *   4. getUserMedia with the bounded fallback ladder (src/audio/microphone.ts)
   *   5. capture worklet; resolves once the context runs. `diagnostics.timing.firstSamples`
   *      and onAudioState('running') follow when samples actually arrive.
   */
  async start(cfg: DecoderConfig, session?: SessionInit, opts: MicStartOptions = {}): Promise<MicInfo> {
    if (this.ctx || this.starting) throw new Error('already listening');
    const token = ++this.startToken;
    this.starting = true;
    this.deviceId = opts.deviceId ?? null;
    this.releaseForTx = !!cfg.repairAnswers?.micRelease;
    this.releaseDepth = 0;
    this.releaseGate = Promise.resolve();
    this.isReleased = false;
    const cancelled = () => token !== this.startToken;
    const t0 = performance.now();
    const diag = emptyDiagnostics();
    this.diag = diag;
    this.releaseSession?.();
    this.releaseSession = audioSession.acquire('capture', 'microphone');
    const playerMode = cfg.repairAnswers?.direct ? 'playback' : 'interactive';
    if (this.player && this.player.mode !== playerMode) { this.player.close(); this.player = null; }
    if ((session || cfg.repairAnswers) && !this.player) this.player = new WaveformPlayer(playerMode); // inside the user gesture
    const permission = microphonePermission();
    let ctx: AudioContext | null = null;
    let stream: MediaStream | null = null;
    const fail = (e: unknown): never => {
      stream?.getTracks().forEach((t) => t.stop());
      if (ctx) void ctx.close();
      if (token === this.startToken) {
        this.starting = false;
        this.releaseSession?.();
        this.releaseSession = null;
      }
      diag.sessionEvents = audioSession.status().events.map((e) => `${e.t} ${e.what}`);
      throw e instanceof MicError ? e : new MicError('unknown', micErrorMessage('unknown', (e as Error)?.message), null, null, diag);
    };
    try {
      ctx = createAudioContext({ latencyHint: 'interactive' });
      void ctx.resume().catch(() => undefined);
    } catch (e) {
      return fail(new MicError('worklet-failed', micErrorMessage('worklet-failed', (e as Error).message), null, null, diag));
    }
    try {
      stream = await openMicrophone(diag, { cancelled, deviceId: this.deviceId });
    } catch (e) {
      diag.permission = await permission;
      return fail(e);
    }
    diag.permission = await permission;
    diag.timing.stream = Math.round(performance.now() - t0);
    if (cancelled()) return fail(new MicError('cancelled', micErrorMessage('cancelled'), null, null, diag));
    const track = stream.getAudioTracks()[0];
    describeTrack(track, diag.requested, diag);
    const settings = track.getSettings();
    let source: MediaStreamAudioSourceNode;
    try {
      source = ctx.createMediaStreamSource(stream);
    } catch {
      // Firefox requires the context rate to match the device rate.
      void ctx.close();
      ctx = createAudioContext({ sampleRate: settings.sampleRate });
      source = ctx.createMediaStreamSource(stream);
    }
    try {
      await ctx.resume();
    } catch (e) {
      return fail(new MicError('context-suspended', micErrorMessage('context-suspended'), (e as Error).name, (e as Error).message, diag));
    }
    if (ctx.state !== 'running') return fail(new MicError('context-suspended', micErrorMessage('context-suspended'), null, `AudioContext state ${ctx.state}`, diag));
    diag.timing.context = Math.round(performance.now() - t0);
    diag.contextState = ctx.state;
    diag.contextRate = ctx.sampleRate;
    try {
      await ctx.audioWorklet.addModule(new URL('capture-worklet.js', document.baseURI).href);
      diag.worklet = 'ok';
    } catch (e) {
      diag.worklet = 'failed';
      return fail(new MicError('worklet-failed', micErrorMessage('worklet-failed', (e as Error).message), (e as Error).name, (e as Error).message, diag));
    }
    if (cancelled()) return fail(new MicError('cancelled', micErrorMessage('cancelled'), null, null, diag));

    const key = `${JSON.stringify(cfg)}@${ctx.sampleRate}`;
    // Reuse the worker (and every packet it holds) unless the decoder configuration
    // changed — this is what makes Stop/Start listening resumable.
    const reuse = !!this.worker && key === this.workerKey;
    this.pipe = { startedAt: performance.now(), base: reuse ? this.pipe.decoderSamples ?? 0 : 0, decoderSamples: reuse ? this.pipe.decoderSamples : null, lastSnapAt: null, workerError: reuse ? this.pipe.workerError : null };
    if (!this.worker || key !== this.workerKey) {
      this.worker?.terminate();
      const cb: SessionCallbacks = {
        ...this.cb,
        onSnapshot: (s) => {
          this.pipe.decoderSamples = s.streamSeconds * s.sampleRate;
          this.pipe.lastSnapAt = performance.now();
          this.cb.onSnapshot(s);
        },
        onWorkerFailed: (m) => {
          this.pipe.workerError = m;
          this.cb.onWorkerFailed?.(m);
        },
      };
      this.worker = spawnWorker(cb, (id, samples, finishBy) => {
        const w = this.worker;
        if (!w) return;
        if (!this.player) { send(w, { type: 'tx-done', id, error: 'Speaker unavailable' }); return; }
        if (this.muted) { send(w, { type: 'tx-done', id, error: 'receive-only mode: nothing is played' }); return; }
        const player = this.player;
        // V9.4: answers use the return profile validated for this device (microphone released while they play).
        void (this.releaseForTx ? this.withRelease(() => player.play(samples, finishBy)) : player.play(samples, finishBy)).then(
          (playback) => send(w, { type: 'tx-done', id, playback }),
          (e) => {
            send(w, { type: 'tx-done', id, error: (e as Error).message });
            if (finishBy === undefined) this.cb.onError((e as Error).message);
          },
        );
      }, (r) => {
        const w = this.rangingWaiters.get(r.id);
        this.rangingWaiters.delete(r.id);
        w?.(r);
      });
      this.workerKey = key;
      send(this.worker, { type: 'init', ...cfg, sampleRate: ctx.sampleRate });
      send(this.worker, { type: 'control-keys', keys: this.controlKeys });
      if (this.muted) send(this.worker, { type: 'mute', on: true });
    }
    if (session) {
      const transfer: Transferable[] = session.role === 'sender' ? [session.bytes.buffer] : [];
      send(this.worker, { type: 'session-init', init: session }, transfer);
    }

    const node = new AudioWorkletNode(ctx, 'afx-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    const channel = new MessageChannel();
    node.port.postMessage({ type: 'port', port: channel.port1 }, [channel.port1]);
    send(this.worker, { type: 'port', port: channel.port2 }, [channel.port2]);
    source.connect(node);
    // Keep the worklet pulled by the graph without making any sound.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.5;
    source.connect(analyser);

    this.ctx = ctx;
    this.stream = stream;
    this.source = source;
    this.node = node;
    this.analyser = analyser;
    this.starting = false;
    this.watch(ctx, track, node, diag, t0);
    this.wakeLock = await acquireWakeLock();

    const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities;
    const capBool = (v: unknown) => (Array.isArray(v) ? v.includes(false) : undefined);
    return {
      sampleRate: ctx.sampleRate,
      label: track.label || 'default microphone',
      applied: {
        echoCancellation: settings.echoCancellation,
        noiseSuppression: settings.noiseSuppression,
        autoGainControl: settings.autoGainControl,
        sampleRate: settings.sampleRate,
        channelCount: settings.channelCount,
      },
      supported: {
        echoCancellation: capBool(caps.echoCancellation),
        noiseSuppression: capBool(caps.noiseSuppression),
        autoGainControl: capBool(caps.autoGainControl),
      },
      diagnostics: diag,
    };
  }

  /** The latest initialisation / health report (also after a failed start). */
  get diagnostics(): MicDiagnostics | null {
    if (this.diag) {
      this.diag.sessionEvents = audioSession.status().events.map((e) => `${e.t} ${e.what}`);
      this.diag.sessionState = audioSession.state;
      this.diag.sessionTypeAfter = audioSession.type;
      if (this.ctx) this.diag.contextState = this.ctx.state;
      const tr = this.stream?.getAudioTracks()[0];
      if (tr) { this.diag.trackState = tr.readyState; this.diag.trackMuted = tr.muted; }
    }
    return this.diag;
  }

  get health(): AudioHealth['state'] {
    return this.healthState;
  }

  private setHealth(state: AudioHealth['state'], detail: string, needsUser = false): void {
    if (state === this.healthState && state !== 'interrupted') return;
    this.healthState = state;
    this.cb.onAudioState?.({ state, detail, needsUser });
  }

  /** V8: lifecycle observers for one started pipeline (removed by stop()). */
  private watch(ctx: AudioContext, track: MediaStreamTrack, node: AudioWorkletNode, diag: MicDiagnostics, t0: number): void {
    const offs: Array<() => void> = [];
    const on = <T extends EventTarget>(target: T, ev: string, fn: () => void) => {
      target.addEventListener(ev, fn);
      offs.push(() => target.removeEventListener(ev, fn));
    };
    this.setHealth('starting', 'Microphone opened — waiting for audio samples');
    let lastFrames = 0;
    node.port.onmessage = (e: MessageEvent<{ type: string; frames: number }>) => {
      if (e.data?.type !== 'stats') return;
      diag.samplesReceived = e.data.frames;
      if (diag.timing.firstSamples === null) diag.timing.firstSamples = Math.round(performance.now() - t0);
      if (e.data.frames > lastFrames && this.healthState !== 'running' && this.healthState !== 'muted') this.setHealth('running', 'Receiving microphone audio');
      lastFrames = e.data.frames;
    };
    const firstTimer = window.setTimeout(() => {
      if (diag.timing.firstSamples === null) this.setHealth('no-samples', 'The microphone opened but delivers no audio. Another app may hold it, or the browser paused it. Press Stop, then Start listening.', true);
    }, FIRST_SAMPLES_TIMEOUT_MS);
    offs.push(() => window.clearTimeout(firstTimer));
    // V9.4: the track is replaced when the microphone is released around a transmission.
    const bind = (tr: MediaStreamTrack) => {
      track = tr;
      on(tr, 'mute', () => { if (tr !== track) return; diag.interruptions++; this.setHealth('muted', 'The system muted the microphone (another app, a call or Siri may be using it). Reception resumes automatically when it is released.'); });
      on(tr, 'unmute', () => { if (tr === track) this.setHealth('running', 'Microphone audio resumed'); });
      on(tr, 'ended', () => { if (tr !== track || this.isReleased) return; diag.interruptions++; this.setHealth('ended', 'The microphone stopped (disconnected, permission revoked or taken by the system). Packets received so far are kept: press Resume listening.', true); });
    };
    bind(track);
    this.bindTrack = bind;
    const onCtx = () => {
      const st = ctx.state as string;
      diag.contextState = st;
      if (st === 'running') {
        if (track.readyState === 'live' && !track.muted) this.setHealth('running', 'Audio processing resumed');
      } else if (st === 'suspended' || st === 'interrupted') {
        diag.interruptions++;
        this.setHealth('interrupted', st === 'interrupted' ? 'Audio was interrupted by the system (a call, Siri or another app). Trying to resume…' : 'Audio processing was suspended by the browser.', false);
        void ctx.resume().catch(() => this.setHealth('interrupted', 'Audio processing is paused: press Resume listening.', true));
      }
    };
    on(ctx, 'statechange', onCtx);
    offs.push(audioSession.onStateChange((st) => {
      if (st === 'interrupted') { diag.interruptions++; this.setHealth('interrupted', 'The audio session was interrupted (a call, Siri or another app). Trying to resume when it ends…'); }
      else if (st === 'active' && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
    }));
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (ctx.state !== 'running') void ctx.resume().catch(() => this.setHealth('interrupted', 'Audio processing is paused: press Resume listening.', true));
      if (track.readyState === 'ended' && !this.isReleased) this.setHealth('ended', 'The microphone stopped while the page was in the background. Packets received so far are kept: press Resume listening.', true);
    };
    on(document, 'visibilitychange', onVisible);
    on(window, 'pageshow', onVisible);
    this.unwatch = () => offs.forEach((f) => f());
  }

  /** V4 link-layer command (Nearby devices mode). */
  linkCommand(command: LinkCommand): void {
    if (!this.worker) return;
    const transfer: Transferable[] = command.cmd === 'enqueue' ? command.files.map((f) => f.bytes.buffer) : [];
    send(this.worker, { type: 'link-cmd', command }, transfer);
  }

  /** V5: clear the test-tone maxima collected by the worker. */
  resetSpectrum(): void {
    if (this.worker) send(this.worker, { type: 'spectrum-reset' });
  }

  /** V3 session control (sender role). */
  sessionCommand(cmd: 'pause' | 'resume' | 'cancel'): void {
    if (this.worker) send(this.worker, { type: 'session-cmd', cmd });
  }

  stop(): void {
    this.startToken++; // cancels a start still in progress
    this.starting = false;
    this.unwatch?.();
    this.unwatch = null;
    this.player?.close();
    this.player = null;
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    void this.wakeLock?.release();
    this.node = null;
    this.source = null;
    this.bindTrack = null;
    this.isReleased = false;
    this.releaseDepth = 0;
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
    this.wakeLock = null;
    this.releaseSession?.();
    this.releaseSession = null;
    if (this.healthState !== 'stopped') this.setHealth('stopped', 'Not listening');
  }

  /** Discard all received state. */
  reset(): void {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    this.workerKey = '';
  }
}

/** Decode a recorded WAV (or any format the browser can decode) offline in a dedicated worker. */
export async function decodeRecording(file: File, cfg: DecoderConfig, cb: SessionCallbacks): Promise<void> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let samples: Float32Array;
  let sampleRate: number;
  try {
    const wav = decodeWav(bytes);
    samples = wav.samples;
    sampleRate = wav.sampleRate;
  } catch (wavErr) {
    // Not a PCM WAV we understand: let the browser decode it (e.g. .m4a from a phone recorder).
    try {
      const ctx = createAudioContext();
      const buf = await ctx.decodeAudioData(bytes.buffer.slice(0));
      void ctx.close();
      sampleRate = buf.sampleRate;
      samples = new Float32Array(buf.length);
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const ch = buf.getChannelData(c);
        for (let i = 0; i < ch.length; i++) samples[i] += ch[i] / buf.numberOfChannels;
      }
    } catch {
      throw new Error(`Could not read recording: ${(wavErr as Error).message}`);
    }
  }
  const worker = spawnWorker(cb);
  await new Promise<void>((resolve) => {
    const prev = worker.onmessage;
    worker.onmessage = (ev: MessageEvent<FromWorker>) => {
      prev?.call(worker, ev);
      if (ev.data.type === 'flushed') resolve();
    };
    send(worker, { type: 'init', ...cfg, sampleRate });
    const block = 1 << 16;
    for (let o = 0; o < samples.length; o += block) {
      const chunk = samples.slice(o, o + block);
      send(worker, { type: 'samples', samples: chunk }, [chunk.buffer]);
    }
    send(worker, { type: 'flush' });
  });
  worker.terminate();
}

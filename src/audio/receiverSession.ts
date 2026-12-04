import type { LinkProfile } from '../modem/profiles';
import type { Q6Band } from '../modem/quiet6/params';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';
import type { FromWorker, LinkCommand, RepairAnswerConfig, SessionInit, SpectrumRequest, ToWorker } from '../workers/messages';
import { WaveformPlayer } from './waveformPlayer';
import { acquireWakeLock, createAudioContext, describeMediaError } from './environment';
import { decodeWav } from './wav';

export type ReceivedFile = Omit<Extract<FromWorker, { type: 'file' }>, 'type'>;

export interface SessionCallbacks {
  onSnapshot(s: EngineSnapshot): void;
  onLogs(entries: LogEntry[]): void;
  onFile(f: ReceivedFile): void;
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
}

export interface MicInfo {
  sampleRate: number;
  label: string;
  /** Settings actually applied by the browser (may ignore our requests). */
  applied: { echoCancellation?: boolean | string; noiseSuppression?: boolean; autoGainControl?: boolean; sampleRate?: number; channelCount?: number };
  supported: { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean };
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
}

function spawnWorker(cb: SessionCallbacks, onTransmit?: (id: number, samples: Float32Array) => void): Worker {
  const worker = new Worker(new URL('../workers/decoder.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<FromWorker>) => {
    const m = ev.data;
    if (m.type === 'transmit') {
      cb.onTransmit?.();
      onTransmit?.(m.id, m.samples);
    }
    else if (m.type === 'session') cb.onSession?.(m);
    else if (m.type === 'link') cb.onLink?.(m);
    else if (m.type === 'spectrum') cb.onSpectrum?.(m);
    else if (m.type === 'q6control') cb.onQ6Control?.(m.transferId, m.payload, m.seq);
    else if (m.type === 'q6undecoded') cb.onQ6Undecoded?.(m.stage);
    else if (m.type === 'snapshot') cb.onSnapshot(m.snapshot);
    else if (m.type === 'logs') cb.onLogs(m.entries);
    else if (m.type === 'file') cb.onFile(m);
    else if (m.type === 'error') cb.onError(m.message);
  };
  worker.onerror = (e) => cb.onError(`Decoder worker failed: ${e.message}`);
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

  constructor(private readonly cb: SessionCallbacks) {}

  get listening(): boolean {
    return !!this.ctx;
  }

  /**
   * Start the microphone. With `session`, also start a V3 bidirectional session: this
   * device then plays the session's transmissions through its speaker as well.
   */
  async start(cfg: DecoderConfig, session?: SessionInit): Promise<MicInfo> {
    if ((session || cfg.repairAnswers) && !this.player) this.player = new WaveformPlayer(); // inside the user gesture
    if (this.ctx) throw new Error('already listening');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        video: false,
      });
    } catch (e) {
      throw new Error(describeMediaError(e));
    }
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();
    let ctx: AudioContext;
    let source: MediaStreamAudioSourceNode;
    try {
      ctx = createAudioContext({ latencyHint: 'interactive' });
      source = ctx.createMediaStreamSource(stream);
    } catch {
      // Firefox requires the context rate to match the device rate.
      ctx = createAudioContext({ sampleRate: settings.sampleRate });
      source = ctx.createMediaStreamSource(stream);
    }
    try {
      await ctx.resume();
      await ctx.audioWorklet.addModule(new URL('capture-worklet.js', document.baseURI).href);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
      throw new Error(`Could not start audio processing: ${(e as Error).message}`);
    }

    const key = `${JSON.stringify(cfg)}@${ctx.sampleRate}`;
    // Reuse the worker (and every packet it holds) unless the decoder configuration
    // changed — this is what makes Stop/Start listening resumable.
    if (!this.worker || key !== this.workerKey) {
      this.worker?.terminate();
      this.worker = spawnWorker(this.cb, (id, samples) => {
        const w = this.worker;
        if (!this.player || !w) return;
        void this.player.play(samples).then(() => send(w, { type: 'tx-done', id }));
      });
      this.workerKey = key;
      send(this.worker, { type: 'init', ...cfg, sampleRate: ctx.sampleRate });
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
    this.node = node;
    this.analyser = analyser;
    this.wakeLock = await acquireWakeLock();
    track.addEventListener('ended', () => this.cb.onError('The microphone was disconnected.'));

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
    };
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
    this.player?.close();
    this.player = null;
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    void this.wakeLock?.release();
    this.node = null;
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
    this.wakeLock = null;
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

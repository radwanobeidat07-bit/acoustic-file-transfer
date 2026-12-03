import { MfskDemodulator } from '../modem/mfskDemodulator';
import { rawBitrate, type LinkProfile } from '../modem/profiles';
import type { DemodulatorStatus, FrameInfo } from '../modem/types';
import { frameTypeName } from '../protocol/frame';
import { FrameCodec } from '../protocol/frameCodec';
import { formatBytes } from '../utils/bytes';
import { TransferReceiver, type ReceiverEvent, type TransferSnapshot } from './receiver';

export interface EngineOptions {
  profile: LinkProfile;
  sampleRate: number;
  maxFileSize: number;
  detectionThreshold?: number;
}

export type LogLevel = 'info' | 'ok' | 'warn' | 'error';

export interface LogEntry {
  /** Stream time in seconds. */
  t: number;
  level: LogLevel;
  message: string;
}

export interface FrameStats {
  preambles: number;
  valid: number;
  corrupt: number;
  abandoned: number;
  correctedBytes: number;
}

export interface EngineSnapshot {
  sampleRate: number;
  streamSeconds: number;
  demod: DemodulatorStatus;
  toneFrequencies: number[];
  frames: FrameStats;
  lastFrame: (FrameInfo & { ok: boolean; type: string; corrected: number }) | null;
  inputRmsDb: number;
  inputPeakDb: number;
  rawBitrate: number;
  transfers: TransferSnapshot[];
}

export type EngineEvent = { kind: 'log'; entry: LogEntry } | { kind: 'receiver'; event: ReceiverEvent };

/**
 * Complete receive pipeline, independent of any browser API except Web Crypto:
 * audio samples -> MFSK demodulator -> frame codec (RS + CRC) -> transfer receiver.
 * Used by the decoder Web Worker, by WAV import, and directly by the test-suite.
 */
export class ReceiverEngine {
  readonly codec: FrameCodec;
  readonly receiver: TransferReceiver;
  readonly demod: MfskDemodulator;
  private stats: FrameStats = { preambles: 0, valid: 0, corrupt: 0, abandoned: 0, correctedBytes: 0 };
  private lastFrame: EngineSnapshot['lastFrame'] = null;
  private sumSq = 0;
  private count = 0;
  private peak = 0;
  private samples = 0;

  constructor(
    readonly options: EngineOptions,
    private readonly onEvent: (e: EngineEvent) => void = () => {},
  ) {
    this.codec = new FrameCodec(options.profile.fec);
    this.receiver = new TransferReceiver({ maxFileSize: options.maxFileSize }, (e) => this.onReceiverEvent(e));
    this.demod = new MfskDemodulator(
      options.profile.modem,
      options.sampleRate,
      {
        frameLength: (bytes, count) => this.codec.expectedLength(bytes, count),
        frame: (bytes, info) => this.onFrame(bytes, info),
        locked: () => {
          this.stats.preambles++;
        },
        abandoned: (info) => {
          this.stats.abandoned++;
          if (info.preambleScore > 0.7) {
            this.log('warn', `Preamble (score ${info.preambleScore.toFixed(2)}) but header failed — signal too weak or distorted?`);
          }
        },
      },
      { detectionThreshold: options.detectionThreshold, maxFrameBytes: this.codec.frameSize(1024) },
    );
  }

  private time(sample: number): number {
    return sample / this.options.sampleRate;
  }

  private log(level: LogLevel, message: string, t = this.time(this.samples)): void {
    this.onEvent({ kind: 'log', entry: { t, level, message } });
  }

  push(x: Float32Array): void {
    let s = 0;
    let pk = this.peak;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      s += v * v;
      const a = v < 0 ? -v : v;
      if (a > pk) pk = a;
    }
    this.sumSq += s;
    this.count += x.length;
    this.peak = pk;
    this.samples += x.length;
    this.demod.push(x);
  }

  private onFrame(bytes: Uint8Array, info: FrameInfo): void {
    const r = this.codec.decode(bytes);
    const t0 = this.time(info.startSample);
    const t1 = this.time(info.endSample);
    this.stats.correctedBytes += r.correctedBytes;
    const quality = `contrast ${info.contrastDb.toFixed(1)} dB, conf ${(info.meanConfidence * 100).toFixed(0)}%, weak ${info.weakSymbols}, RS fixed ${r.correctedBytes}`;
    if (r.ok) {
      this.stats.valid++;
      this.lastFrame = { ...info, ok: true, type: frameTypeName(r.frame.type), corrected: r.correctedBytes };
      const what = r.frame.type === 2 ? `DATA #${r.frame.seq} (${r.frame.payloadLength} B)` : frameTypeName(r.frame.type);
      this.log('info', `${what} ok — ${quality}`, t1);
      this.receiver.acceptFrame(r.frame, t0, t1);
    } else {
      this.stats.corrupt++;
      this.lastFrame = { ...info, ok: false, type: r.header ? frameTypeName(r.header.type) : '?', corrected: r.correctedBytes };
      const what = r.header ? `${frameTypeName(r.header.type)} #${r.header.seq}` : 'frame';
      this.log('warn', `${what} rejected: ${r.reason} — ${quality}`, t1);
      this.receiver.noteCorrupt(r.header, r.reason, t1);
    }
  }

  private onReceiverEvent(e: ReceiverEvent): void {
    this.onEvent({ kind: 'receiver', event: e });
    const t = this.time(this.samples);
    switch (e.kind) {
      case 'meta':
        if (e.meta.profileId !== this.options.profile.id) {
          this.log('warn', `Sender profile id ${e.meta.profileId} differs from receiver profile ${this.options.profile.id}`, t);
        }
        this.log('ok', `Metadata: "${e.meta.name}", ${formatBytes(e.meta.fileSize)}, ${e.meta.packetCount} packets`, t);
        break;
      case 'end':
        this.log('info', `END marker received; ${e.missing === null ? 'metadata not yet received' : `${e.missing} packet(s) still missing`}`, t);
        break;
      case 'rejected':
        this.log('warn', `Rejected: ${e.reason}`, t);
        break;
      case 'verified':
        this.log('ok', `File verified: SHA-256 matches (${formatBytes(e.meta.fileSize)})`, t);
        break;
      case 'failed':
        this.log('error', `Verification FAILED: ${e.reason}. Packets discarded; repeat the transmission.`, t);
        break;
      default:
        break;
    }
  }

  snapshot(): EngineSnapshot {
    const rms = this.count ? Math.sqrt(this.sumSq / this.count) : 0;
    const snap: EngineSnapshot = {
      sampleRate: this.options.sampleRate,
      streamSeconds: this.time(this.samples),
      demod: this.demod.status(),
      toneFrequencies: this.options.profile.modem.toneSets.flat(),
      frames: { ...this.stats },
      lastFrame: this.lastFrame,
      inputRmsDb: 20 * Math.log10(Math.max(rms, 1e-10)),
      inputPeakDb: 20 * Math.log10(Math.max(this.peak, 1e-10)),
      rawBitrate: rawBitrate(this.options.profile.modem),
      transfers: this.receiver.snapshots(),
    };
    this.sumSq = 0;
    this.count = 0;
    this.peak = 0;
    return snap;
  }

  idle(): Promise<void> {
    return this.receiver.idle();
  }
}

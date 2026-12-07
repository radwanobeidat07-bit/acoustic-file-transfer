import { Resampler } from '../dsp/resampler';
import { modulationName } from '../dsp/constellation';
import { codeRateName } from '../dsp/convolutional';
import { MfskDemodulator } from '../modem/mfskDemodulator';
import type { BurstHeader } from '../modem/ofdm/burstHeader';
import { OfdmDemodulator, type OfdmBurstInfo, type OfdmState } from '../modem/ofdm/ofdmDemodulator';
import { OFDM_RATE } from '../modem/ofdm/params';
import { PROFILES, rawBitrate, type LinkProfile, type MfskLinkProfile } from '../modem/profiles';
import type { DemodulatorStatus, FrameInfo } from '../modem/types';
import { frameTypeName, FrameType, type Frame } from '../protocol/frame';
import { FrameCodec, type FrameDecodeResult } from '../protocol/frameCodec';
import { formatBytes } from '../utils/bytes';
import { BiquadCascade, QuietFrontEnd } from '../modem/quiet6/dsp';
import { Q6Demodulator, type Q6BurstInfo, type Q6DemodStatus } from '../modem/quiet6/demodulator';
import { decodeQ6Frame, toV1Frames } from '../modem/quiet6/frames';
import { combineControlCopies, type SoftBurst } from '../modem/quiet6/combine';
import { FB as Q6_FB, Q6_PROFILES, rawBitrate as q6RawBitrate, validateBand, type Q6Band } from '../modem/quiet6/params';
import { TransferReceiver, type ReceiverEvent, type TransferSnapshot } from './receiver';
import { AudibleGate, type GateStats } from '../v7/audibleGate';
import type { RepairRequestLog, TrailerLog } from '../v71/repairRequester';

export interface EngineOptions {
  /**
   * Physical layers to listen for. Every MFSK profile gets its own demodulator; if any
   * OFDM profile is listed the OFDM receiver runs too (it reads each burst's
   * configuration from the burst header, so one receiver covers every OFDM profile).
   * Default: all built-in profiles ("auto").
   */
  profiles?: LinkProfile[];
  /** Back-compatible single-profile form. */
  profile?: LinkProfile;
  sampleRate: number;
  maxFileSize: number;
  /** MFSK preamble detection threshold. */
  detectionThreshold?: number;
  /**
   * Feed DATA/META/END frames to the transfer receiver (default true). A V3 sender sets
   * false: it only needs CONTROL frames and must not reassemble its own playback.
   */
  acceptData?: boolean;
  /** V8.1: decode two failed copies of a CONTROL reply from their combined soft bits (default true; false = V8). */
  combineCopies?: boolean;
  /** V6 quiet receive: bands to listen on (each gets a band-isolating front end and a V6 demodulator). */
  quiet6?: Q6Band[];
  /** V6 receiver: high-pass the input of the V5 MFSK demodulators at this frequency (null/undefined = off, the V5 behaviour). */
  mfskPrefilterHz?: number | null;
  /** V6 acquisition threshold (0..1, default 0.2). */
  q6Threshold?: number;
  /** V6 receiver stages (engineering / ablation; all default on). */
  q6Stages?: { blanking?: boolean; notch?: boolean; refine?: boolean };
  /**
   * V7 automatic receiver: run the audible decoders (V1 MFSK profiles below 15 kHz and
   * the V2/V3 OFDM receiver) only while an activity gate sees sound below 12 kHz; on
   * opening they first process the gate's pre-roll. The quiet decoders (V6, V5) are
   * never gated. Off (undefined) = every decoder always runs, as in V1–V6.
   */
  audibleGate?: { preRollSec?: number; holdSec?: number; thresholdDb?: number };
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

export interface DetectedLink {
  kind: 'mfsk' | 'ofdm' | 'q6';
  /** Physical-layer generation of the detected signal. */
  generation: 'V1' | 'V2' | 'V6';
  profileName: string;
  modulation: string;
  /** Stream time of the last frame decoded on this link. */
  t: number;
}

export interface OfdmSnapshot {
  state: OfdmState;
  recentSyncScore: number;
  bursts: number;
  headerFailures: number;
  timingFailures: number;
  lastBurst: (OfdmBurstInfo & { framesOk: number; framesBad: number; modulation: string; codeRate: string; rawBitrate: number }) | null;
}

export type SyncState = 'searching' | 'signal detected' | 'acquiring sync' | 'decoding header' | 'receiving payload';

export interface Q6BandSnapshot extends Q6DemodStatus {
  key: string;
  label: string;
  /** In-band (filtered) input level, passband RMS equivalent (dBFS). */
  bandRmsDb: number;
  /** V9.4 (diagnostics): frames on this band with a valid CRC-32, with a failed one, and valid APP frames. */
  framesOk: number;
  crcFailed: number;
  appFrames: number;
}

/**
 * V7.1 per-burst journal entry: what happened to each V6 burst the receiver acquired.
 * Bursts that were never acquired cannot appear here; they show as missing packets
 * (inferred) in the transfer snapshot.
 */
export interface Q6JournalEntry {
  /** Stream time of the burst start (s). */
  t: number;
  band: string;
  /** V9.4: band key (the label above is for display). */
  bandKey?: string;
  /** header-rejected: preamble found, header CRC-8 failed. crc-failed: header OK, frame CRC-32 or parse failed.
   *  decoded: valid frame. superseded: a pending body abandoned because a new burst started inside it. */
  stage: 'header-rejected' | 'crc-failed' | 'decoded' | 'superseded';
  score: number;
  snrDb?: number;
  levelDb?: number;
  cfoHz?: number;
  evmDb?: number;
  correctedBits?: number;
  impulseCells?: number;
  /** Decoded frame, e.g. "DATA #3", "REPAIR 0/1", "META", "TRAILER". */
  frame?: string;
  /** For decoded frames of a file transfer: new, duplicate (already held) or rejected by the receiver. */
  /** control = a protocol message (CONTROL / TRAILER), handled outside the file reassembly. */
  outcome?: 'new' | 'duplicate' | 'rejected' | 'ignored' | 'control';
  reason?: string;
}

export interface Q6Snapshot {
  bands: Q6BandSnapshot[];
  /** V7.1: most recent acquired bursts (bounded) and stage counters since start. */
  journal: Q6JournalEntry[];
  stageCounts: { headerRejected: number; crcFailed: number; decoded: number; superseded: number };
  /** Full-band microphone level (dBFS) and clipping since the previous snapshot. */
  rawRmsDb: number;
  rawPeakDb: number;
  clippedSamples: number;
  /** Bursts whose header was valid but whose frame failed CRC-32 or parsing. */
  corruptBursts: number;
  /** Most recent rejected acquisition candidates (stage and reason). */
  rejections: Array<{ t: number; band: string; score: number; reason: string }>;
  /** V5 MFSK prefilter in use (Hz) or null. */
  mfskPrefilterHz: number | null;
  /** Bursts decoded with a valid frame (all bands). */
  bursts: number;
  /** Impulse-blanker sub-blocks zeroed (all bands). */
  blanked: number;
  /** Most recent successfully demodulated burst (any band). */
  lastBurst: (Q6BurstInfo & { band: string; modeLabel: string }) | null;
}

export interface EngineSnapshot {
  sampleRate: number;
  streamSeconds: number;
  listeningFor: string[];
  sync: SyncState;
  /** Status of the most active MFSK demodulator (null if none is running). */
  demod: DemodulatorStatus | null;
  toneFrequencies: number[];
  ofdm: OfdmSnapshot | null;
  frames: FrameStats;
  lastFrame: (FrameInfo & { ok: boolean; type: string; corrected: number }) | null;
  detected: DetectedLink | null;
  inputRmsDb: number;
  inputPeakDb: number;
  /** Raw modulation bitrate of the detected (or primary) link. */
  rawBitrate: number;
  /** Decoder CPU time / audio time since the previous snapshot (100 % = just keeping up). */
  processingLoad: number;
  transfers: TransferSnapshot[];
  /** V6 quiet receiver state (null when not listening for V6). */
  quiet6: Q6Snapshot | null;
  /** V7 automatic receiver: activity gate of the audible decoders (null when not gated). */
  gate: GateStats | null;
  /** V7.1: gaps detected in the captured audio (samples the browser dropped before the decoder). */
  input: { gaps: number; lostSamples: number };
  /** V7.1: replies sent to quiet senders (set by the decoder worker; null = not answering). */
  repairReplies?: RepairRequestLog[] | null;
  /** V7.2: TRAILERs heard by the repair requester. */
  repairTrailers?: TrailerLog[] | null;
}

/** Physical-layer context of a decoded frame (for V3 sessions: reply in kind, measure the link). */
export interface FrameOrigin {
  /** 'q6' (V7): a quiet control burst; `q6` then carries its measurement. */
  kind: 'mfsk' | 'ofdm' | 'q6';
  /** Stream time (s) when the frame ended. */
  t: number;
  /** MFSK: profile id; OFDM: undefined. */
  profileId?: number;
  /** OFDM: measurement of the burst that carried the frame. */
  burst?: OfdmBurstInfo;
  /** Quiet control burst measurement. */
  q6?: { snrDb: number; score: number };
}

export type EngineEvent =
  | { kind: 'log'; entry: LogEntry }
  | { kind: 'receiver'; event: ReceiverEvent }
  /** A CONTROL frame (V3 session message) decoded and integrity-checked. */
  | { kind: 'control'; frame: Frame; origin: FrameOrigin }
  /** A preamble was detected and the decoder is acquiring a frame/burst (something is arriving). */
  | { kind: 'sync'; link: 'ofdm' | 'mfsk' | 'q6' }
  /** An OFDM burst was demodulated (whatever its frames' fate) — link measurement. */
  | { kind: 'burst'; info: OfdmBurstInfo; header: BurstHeader; framesOk: number; framesBad: number; transferIds: number[] }
  /** V7.1: a TRAILER ended a pass of a V6 transfer (the sender may now listen for a repair request). */
  | { kind: 'trailer'; transferId: number; listening: boolean; pass: number; listenMs: number; scope?: import('../modem/quiet6/frames').Q6FeedbackScope; t: number }
  /** V7.1: any V6 burst finished (decoded or not) — lets a repair requester see that the channel is busy. */
  | { kind: 'q6activity'; t: number }
  /** V7.2: a V6 burst was acquired but not decoded (header CRC-8 or frame CRC-32 failed): lets a repair sender tell "an answer arrived but was unreadable" from silence. */
  | { kind: 'q6undecoded'; t: number; stage: 'header-rejected' | 'crc-failed' }
  /** V9: an APP frame (messaging, presence, receipts, games, ranging) — never enters file reassembly. */
  | { kind: 'app'; data: Uint8Array; t: number; band: Q6Band['key']; snrDb: number; startSample: number; t0: number; modeId: number; levelDb: number };

interface MfskChannel {
  profile: MfskLinkProfile;
  demod: MfskDemodulator;
  codec: FrameCodec;
  /** V7: audible channel behind the activity gate (quiet V5 channels are never gated). */
  gated: boolean;
  /** Its input is high-passed (V6 receiver: quiet V5 channels only). */
  prefiltered: boolean;
  /** Engine sample index where this demodulator's stream started (gated channels restart). */
  offset: number;
}

/**
 * Complete receive pipeline, independent of browser APIs except Web Crypto and
 * CompressionStream: audio -> {MFSK demodulators, resampler -> OFDM demodulator} ->
 * frame codec (RS + CRC) -> transfer receiver (reassembly, decompression, SHA-256).
 * Used by the decoder Web Worker, by WAV import, and directly by the test-suite.
 */
export class ReceiverEngine {
  readonly receiver: TransferReceiver;
  private readonly mfsk: MfskChannel[] = [];
  private ofdm: { demod: OfdmDemodulator; resampler: Resampler; offset: number } | null = null;
  private readonly gate: AudibleGate | null = null;
  private readonly codecs = new Map<string, FrameCodec>();
  private stats: FrameStats = { preambles: 0, valid: 0, corrupt: 0, abandoned: 0, correctedBytes: 0 };
  private lastFrame: EngineSnapshot['lastFrame'] = null;
  private lastBurst: OfdmSnapshot['lastBurst'] = null;
  private detected: DetectedLink | null = null;
  private sumSq = 0;
  private count = 0;
  private peak = 0;
  private samples = 0;
  private cpuMs = 0;
  private cpuSamples = 0;
  private mfskOn = true;
  readonly listeningFor: string[];
  private readonly prefilter: BiquadCascade | null = null;
  private readonly q6: Array<{ band: Q6Band; fe: QuietFrontEnd; demod: Q6Demodulator; bandE: number; bandN: number; ok: number; crc: number; app: number }> = [];
  private q6Rejections: Q6Snapshot['rejections'] = [];
  private q6Corrupt = 0;
  private q6Journal: Q6JournalEntry[] = [];
  private q6Stages: { headerRejected: number; crcFailed: number; decoded: number; superseded: number; combined?: number } = { headerRejected: 0, crcFailed: 0, decoded: 0, superseded: 0 };
  /** V8.1: the last small burst per band whose body failed (copy combining). */
  private q6Failed = new Map<string, SoftBurst>();
  private inputGaps = 0;
  private inputLost = 0;

  constructor(
    readonly options: EngineOptions,
    private readonly onEvent: (e: EngineEvent) => void = () => {},
  ) {
    const profiles = options.profiles ?? (options.profile ? [options.profile] : PROFILES);
    this.receiver = new TransferReceiver({ maxFileSize: options.maxFileSize }, (e) => this.onReceiverEvent(e));
    const pf = options.mfskPrefilterHz ?? 0;
    for (const p of profiles) {
      if (p.kind !== 'mfsk') continue;
      const codec = new FrameCodec(p.fec);
      const tones = p.modem.toneSets.flat();
      const ch: MfskChannel = {
        profile: p,
        codec,
        demod: null as unknown as MfskDemodulator,
        gated: !!options.audibleGate && Math.max(...tones) < 15000,
        // The prefilter only ever applies to channels entirely above it (the V5 quiet profiles).
        prefiltered: pf > 0 && Math.min(...tones) >= pf,
        offset: 0,
      };
      ch.demod = this.makeMfskDemod(ch);
      this.mfsk.push(ch);
    }
    if (profiles.some((p) => p.kind === 'ofdm')) this.ofdm = this.makeOfdm(0);
    if (pf && this.mfsk.some((c) => c.prefiltered)) this.prefilter = BiquadCascade.butterworthHighpass(pf, options.sampleRate, 8);
    if (options.audibleGate && (this.ofdm || this.mfsk.some((c) => c.gated))) this.gate = new AudibleGate({ sampleRate: options.sampleRate, ...options.audibleGate });
    for (const band of options.quiet6 ?? []) {
      if (validateBand(band, options.sampleRate).length) continue;
      const fe = new QuietFrontEnd({ sampleRate: options.sampleRate, centerHz: band.centerHz });
      const entry = { band, fe, demod: null as unknown as Q6Demodulator, bandE: 0, bandN: 0, ok: 0, crc: 0, app: 0 };
      entry.demod = new Q6Demodulator(
        band,
        {
          burst: (body, info) => this.onQ6Burst(band, body, info),
          locked: () => {
            this.stats.preambles++;
            this.onEvent({ kind: 'sync', link: 'q6' });
          },
          rejected: (r) => {
            this.stats.abandoned++;
            this.noteQ6Rejection(band, r.sample / Q6_FB, r.score, `header: ${r.reason}`);
            this.q6Stages.headerRejected++;
            this.journal({ t: (r.sample - 271) / Q6_FB, band: band.label, bandKey: band.key, stage: 'header-rejected', score: r.score, reason: r.reason });
            this.onEvent({ kind: 'q6activity', t: r.sample / Q6_FB });
            this.onEvent({ kind: 'q6undecoded', t: r.sample / Q6_FB, stage: 'header-rejected' });
          },
          superseded: (r) => {
            this.q6Stages.superseded++;
            this.journal({ t: r.sample / Q6_FB, band: band.label, bandKey: band.key, stage: 'superseded', score: r.score, reason: `header claimed ${r.bodyBytes} B; a new burst started at ${(r.bySample / Q6_FB).toFixed(2)} s` });
            this.log('warn', `V6 (${band.label}): pending ${r.bodyBytes}-byte body abandoned — a new burst started inside it (bogus or interrupted burst)`, r.bySample / Q6_FB);
          },
        },
        { threshold: options.q6Threshold, ...options.q6Stages },
      );
      this.q6.push(entry);
    }
    this.listeningFor = [
      ...this.mfsk.map((c) => `${c.profile.name}${c.prefiltered ? ` (input high-passed at ${(options.mfskPrefilterHz! / 1000).toFixed(1)} kHz)` : ''}${c.gated ? ' (started on audible activity)' : ''}`),
      ...(this.ofdm ? [`V2 · OFDM (any configuration, read from each burst header)${this.gate ? ' (started on audible activity)' : ''}`] : []),
      ...this.q6.map((q) => `V6 · ${q.band.label} (any V6 mode, read from each burst header)`),
    ];
  }

  private makeOfdm(offset: number): { demod: OfdmDemodulator; resampler: Resampler; offset: number } {
    return {
      offset,
      resampler: new Resampler(this.options.sampleRate, OFDM_RATE),
      demod: new OfdmDemodulator({
        burst: (payload, header, info) => this.onOfdmBurst(payload, header, info),
        locked: () => {
          this.stats.preambles++;
          this.onEvent({ kind: 'sync', link: 'ofdm' });
        },
        abandoned: (info) => {
          this.stats.abandoned++;
          if (info.syncScore > 0.8) this.log('warn', `OFDM: sync found (score ${info.syncScore.toFixed(2)}) but ${info.reason}`, this.ofdmTime(info.startSample));
        },
      }),
    };
  }

  /** Stream time (s) of an OFDM-rate sample index of the current OFDM receiver. */
  private ofdmTime(sample: number): number {
    return sample / OFDM_RATE + (this.ofdm?.offset ?? 0) / this.options.sampleRate;
  }

  /** No audible decoder is in the middle of a frame (the gate may close). */
  private audibleIdle(): boolean {
    if (this.ofdm && this.ofdm.demod.status().state !== 'search') return false;
    for (const ch of this.mfsk) if (ch.gated && ch.demod.status().state !== 'search') return false;
    return true;
  }

  private makeMfskDemod(ch: MfskChannel): MfskDemodulator {
    const p = ch.profile;
    const codec = ch.codec;
    return new MfskDemodulator(
      p.modem,
      this.options.sampleRate,
      {
        frameLength: (bytes, count) => codec.expectedLength(bytes, count),
        frame: (bytes, info) => this.onMfskFrame(ch, bytes, info),
        locked: () => {
          this.stats.preambles++;
          this.onEvent({ kind: 'sync', link: 'mfsk' });
        },
        abandoned: (info) => {
          this.stats.abandoned++;
          if (info.preambleScore > 0.7) this.log('warn', `${p.name}: preamble (score ${info.preambleScore.toFixed(2)}) but header failed — weak or distorted signal?`);
        },
      },
      { detectionThreshold: this.options.detectionThreshold, maxFrameBytes: codec.frameSize(1024) },
    );
  }

  /**
   * Enable/disable the MFSK detectors (V3.1 sender: only needed while the session uses
   * an MFSK control link — they dominate decoder CPU). Re-enabling starts them fresh.
   */
  /**
   * V4 connected mode: reassemble only transfers the user accepted (null = all, the
   * default and the behaviour of every direct mode). CONTROL frames are never filtered.
   */
  setTransferFilter(accept: ((transferId: number) => boolean) | null): void {
    this.transferFilter = accept;
  }
  private transferFilter: ((transferId: number) => boolean) | null = null;

  setMfskEnabled(on: boolean): void {
    if (on === this.mfskOn) return;
    this.mfskOn = on;
    if (on) for (const ch of this.mfsk) ch.demod = this.makeMfskDemod(ch);
  }

  get mfskEnabled(): boolean {
    return this.mfskOn;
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
    const t0 = performance.now();
    if (this.gate) {
      // V7 automatic receiver: quiet MFSK channels always; audible decoders while gated open.
      if (this.mfskOn && this.prefilter) {
        const xm = this.prefilter.process(x);
        for (const ch of this.mfsk) if (ch.prefiltered) ch.demod.push(xm);
      }
      for (const ch of this.mfsk) if (this.mfskOn && !ch.gated && !ch.prefiltered) ch.demod.push(x);
      const wasOpen = this.gate.open;
      const xa = this.gate.push(x, this.audibleIdle());
      if (xa) {
        if (!wasOpen) {
          // Fresh audible decoders, starting with the pre-roll (stream time kept exact).
          const start = this.samples + x.length - xa.length;
          for (const ch of this.mfsk) if (ch.gated) { ch.offset = start; ch.demod = this.makeMfskDemod(ch); }
          if (this.ofdm) this.ofdm = this.makeOfdm(start);
        }
        if (this.mfskOn) for (const ch of this.mfsk) if (ch.gated) ch.demod.push(xa);
        if (this.ofdm) this.ofdm.demod.push(this.ofdm.resampler.push(xa));
      }
    } else {
      if (this.mfskOn && this.mfsk.length) {
        const xm = this.prefilter ? this.prefilter.process(x) : x;
        for (const ch of this.mfsk) ch.demod.push(ch.prefiltered || !this.prefilter ? xm : x);
      }
      if (this.ofdm) this.ofdm.demod.push(this.ofdm.resampler.push(x));
    }
    for (const q of this.q6) {
      const r = q.fe.push(x);
      q.demod.push(r.re, r.im, r.count);
    }
    this.cpuMs += performance.now() - t0;
    this.cpuSamples += x.length;
    this.samples += x.length;
  }

  // ------------------------------------------------------------------ frames
  private handleDecoded(r: FrameDecodeResult, t0: number, t1: number, link: DetectedLink, quality: string, origin: FrameOrigin): boolean {
    this.stats.correctedBytes += r.correctedBytes;
    if (r.ok && r.frame.type === FrameType.Control) {
      this.stats.valid++;
      this.onEvent({ kind: 'control', frame: r.frame, origin });
      return true;
    }
    if (r.ok && (this.options.acceptData === false || (this.transferFilter && !this.transferFilter(r.frame.transferId)))) {
      this.stats.valid++;
      return true;
    }
    if (r.ok) {
      this.stats.valid++;
      this.detected = link;
      const what = r.frame.type === FrameType.Data ? `DATA #${r.frame.seq} (${r.frame.payloadLength} B)` : frameTypeName(r.frame.type);
      if (link.kind === 'mfsk') this.log('info', `${what} ok — ${quality}`, t1);
      this.receiver.acceptFrame(r.frame, t0, t1);
      return true;
    }
    this.stats.corrupt++;
    const what = r.header ? `${frameTypeName(r.header.type)} #${r.header.seq}` : 'frame';
    if (link.kind === 'mfsk') this.log('warn', `${what} rejected: ${r.reason} — ${quality}`, t1);
    this.receiver.noteCorrupt(r.header, r.reason, t1);
    return false;
  }

  private onMfskFrame(ch: MfskChannel, bytes: Uint8Array, info: FrameInfo): void {
    const r = ch.codec.decode(bytes);
    const t0 = this.time(info.startSample + ch.offset);
    const t1 = this.time(info.endSample + ch.offset);
    const quality = `contrast ${info.contrastDb.toFixed(1)} dB, conf ${(info.meanConfidence * 100).toFixed(0)}%, weak ${info.weakSymbols}, RS fixed ${r.correctedBytes}`;
    const link: DetectedLink = { kind: 'mfsk', generation: 'V1', profileName: ch.profile.name, modulation: `V1 MFSK ${1 << ch.profile.modem.bitsPerSymbol}-FSK`, t: t1 };
    const ok = this.handleDecoded(r, t0, t1, link, quality, { kind: 'mfsk', t: t1, profileId: ch.profile.id });
    this.lastFrame = { ...info, ok, type: r.ok ? frameTypeName(r.frame.type) : r.header ? frameTypeName(r.header.type) : '?', corrected: r.correctedBytes };
  }

  private codecFor(h: BurstHeader): FrameCodec {
    const key = `${h.headerParity}/${h.bodyParity}`;
    let c = this.codecs.get(key);
    if (!c) {
      c = new FrameCodec({ headerParity: h.headerParity, bodyParity: h.bodyParity });
      this.codecs.set(key, c);
    }
    return c;
  }

  private onOfdmBurst(payload: Uint8Array, h: BurstHeader, info: OfdmBurstInfo): void {
    const codec = this.codecFor(h);
    const t0 = this.ofdmTime(info.startSample);
    const t1 = this.ofdmTime(info.endSample);
    const modulation = `${modulationName(h.bitsPerCarrier)}${h.codeRate ? ` r${codeRateName(h.codeRate)}` : ''}`;
    const link: DetectedLink = { kind: 'ofdm', generation: 'V2', profileName: `V2 · OFDM ${modulation}, FFT ${h.fftSize}, CP ${h.cpLength}`, modulation: `V2 OFDM ${modulation}`, t: t1 };
    let ok = 0;
    let bad = 0;
    const ids = new Set<number>();
    for (let i = 0; i < h.frameCount; i++) {
      const slot = payload.subarray(i * h.slotSize, (i + 1) * h.slotSize);
      const len = codec.expectedLength(slot, slot.length);
      let r: FrameDecodeResult;
      if (len <= 0 || len > slot.length) r = { ok: false, reason: 'frame header uncorrectable', correctedBytes: 0 };
      else r = codec.decode(slot.subarray(0, len));
      if (r.ok) ids.add(r.frame.transferId);
      else if (r.header) ids.add(r.header.transferId);
      if (this.handleDecoded(r, t0, t1, link, '', { kind: 'ofdm', t: t1, burst: info })) ok++;
      else bad++;
    }
    this.onEvent({ kind: 'burst', info, header: h, framesOk: ok, framesBad: bad, transferIds: [...ids] });
    const dataCarriers = info.carrierBins.length - info.pilotMask.reduce((a, b) => a + b, 0);
    const symRate = OFDM_RATE / (h.fftSize + h.cpLength);
    this.lastBurst = { ...info, framesOk: ok, framesBad: bad, modulation: modulationName(h.bitsPerCarrier), codeRate: codeRateName(h.codeRate), rawBitrate: dataCarriers * h.bitsPerCarrier * symRate };
    this.log(
      bad ? 'warn' : 'info',
      `V2 OFDM burst ${modulation}: ${ok}/${h.frameCount} frames ok — SNR ${info.snrDb.toFixed(1)} dB, EVM ${info.evmDb.toFixed(1)} dB, clock ${info.clockPpm.toFixed(0)} ppm, sync ${info.syncScore.toFixed(2)}`,
      t1,
    );
  }

  private noteQ6Rejection(band: Q6Band, t: number, score: number, reason: string): void {
    this.q6Rejections.push({ t, band: band.label, score, reason });
    if (this.q6Rejections.length > 12) this.q6Rejections.shift();
  }

  /** V7.1: the capture path reported a discontinuity (browser dropped input frames). */
  noteInputGap(lostSamples: number): void {
    if (lostSamples <= 0) return;
    this.inputGaps++;
    this.inputLost += lostSamples;
    this.log('warn', `Audio input gap: ${lostSamples} samples (${((lostSamples / this.options.sampleRate) * 1000).toFixed(0)} ms) were dropped before reaching the decoder`);
  }

  private journal(e: Q6JournalEntry): void {
    this.q6Journal.push(e);
    if (this.q6Journal.length > 64) this.q6Journal.shift();
  }

  private onQ6Burst(band: Q6Band, body: Uint8Array, info: Q6BurstInfo): void {
    const t0 = info.startSample / Q6_FB;
    const t1 = info.endSample / Q6_FB;
    this.onEvent({ kind: 'q6activity', t: t1 });
    const counters = this.q6.find((q) => q.band.key === band.key);
    const entry: Q6JournalEntry = { t: t0, band: band.label, bandKey: band.key, stage: 'decoded', score: info.score, snrDb: info.snrDb, levelDb: info.levelDb, cfoHz: info.cfoHz, evmDb: info.evmDb, correctedBits: info.correctedBits, impulseCells: info.impulseCells };
    const quality = `${info.mode.label}, SNR ${info.snrDb.toFixed(1)} dB, EVM ${info.evmDb.toFixed(1)} dB, offset ${info.cfoHz.toFixed(1)} Hz, sync ${info.score.toFixed(2)}, bits corrected ${info.correctedBits}${info.impulseCells ? `, impulse cells ${info.impulseCells}` : ''}${info.weakCarriers ? `, weak carriers ${info.weakCarriers}` : ''}`;
    let r = decodeQ6Frame(body, this.options.maxFileSize);
    let combinedCopy = false;
    // V8.1: two back-to-back reply copies that both failed: decode their combined soft bits.
    const prev = this.q6Failed.get(band.key);
    this.q6Failed.delete(band.key);
    if (!r.ok && info.soft && this.options.combineCopies !== false) {
      const cur: SoftBurst = { soft: info.soft, bodyLen: info.bodyBytes, mode: info.mode, startSample: info.startSample, endSample: info.endSample };
      const combined = prev ? combineControlCopies(prev, cur) : null;
      const rc = combined ? decodeQ6Frame(combined, this.options.maxFileSize) : null;
      if (rc?.ok && rc.frame.type === 'control') {
        this.q6Stages.combined = (this.q6Stages.combined ?? 0) + 1;
        this.log('info', `V6 CONTROL recovered by combining two failed copies — ${quality}`, t1);
        r = rc;
        combinedCopy = true;
      } else this.q6Failed.set(band.key, cur);
    }
    if (counters) { if (r.ok) counters.ok++; else counters.crc++; }
    if (r.ok && r.frame.type === 'control') {
      // V7 quiet control message (connected workflow): routed like any CONTROL frame.
      this.stats.valid++;
      this.q6Stages.decoded++;
      this.journal({ ...entry, frame: 'CONTROL', outcome: 'control', ...(combinedCopy ? { reason: 'combined from two copies' } : {}) });
      this.onEvent({ kind: 'control', frame: toV1Frames(r.frame, 0)[0], origin: { kind: 'q6', t: t1, q6: { snrDb: info.snrDb, score: info.score } } });
      return;
    }
    if (r.ok && r.frame.type === 'app') {
      this.stats.valid++;
      this.q6Stages.decoded++;
      if (counters) counters.app++;
      this.journal({ ...entry, frame: 'APP', outcome: 'control' });
      this.onEvent({ kind: 'app', data: r.frame.data, t: t1, band: band.key, snrDb: info.snrDb, startSample: info.startSample, t0, modeId: info.mode.id, levelDb: info.levelDb });
      return;
    }
    if (!r.ok) {
      this.stats.corrupt++;
      this.q6Corrupt++;
      this.noteQ6Rejection(band, t1, info.score, `frame: ${r.reason}`);
      this.log('warn', `V6 burst (${band.label}) rejected: ${r.reason} — ${quality}`, t1);
      this.receiver.noteCorrupt(undefined, r.reason, t1);
      this.q6Stages.crcFailed++;
      this.journal({ ...entry, stage: 'crc-failed', reason: r.reason });
      this.onEvent({ kind: 'q6undecoded', t: t1, stage: 'crc-failed' });
      return;
    }
    this.q6Stages.decoded++;
    // The burst header carries band-independent mode only; report the first profile of this band using it.
    const profile = Q6_PROFILES.find((p) => p.band.key === band.key && p.mode.id === info.mode.id) ?? Q6_PROFILES.find((p) => p.band.key === band.key) ??
      // V21: bands without a registered quiet profile (the audible speaker-compatible band).
      { id: 69, name: `V21 · ${band.label}` };
    this.stats.valid++;
    const f = r.frame;
    if (f.type === 'control' || f.type === 'app') return;
    const frameName = f.type === 'data' ? `DATA #${f.seq}` : f.type === 'repair' ? `REPAIR ${f.g}/${f.r}` : f.type === 'file' ? 'FILE' : f.type === 'trailer' ? `TRAILER (pass ${f.pass})` : 'META';
    const tid = (f.type === 'file' || f.type === 'meta' ? f.info.tid : f.tid) | 0x51600000;
    if (f.type === 'trailer') {
      this.journal({ ...entry, frame: frameName, outcome: 'control' });
      this.log('info', `V6 TRAILER (pass ${f.pass}${f.listening ? `, sender listening ${(f.listenMs / 1000).toFixed(1)} s` : ''}) — ${quality}`, t1);
      if (f.G) this.receiver.noteLayout(tid >>> 0, f.G);
      this.onEvent({ kind: 'trailer', transferId: tid >>> 0, listening: f.listening, pass: f.pass, listenMs: f.listenMs, scope: f.scope, t: t1 });
      return;
    }
    if (this.options.acceptData === false || (this.transferFilter && !this.transferFilter(tid >>> 0))) {
      this.journal({ ...entry, frame: frameName, outcome: 'ignored' });
      return;
    }
    this.detected = { kind: 'q6', generation: 'V6', profileName: profile.name, modulation: `V6 OFDM ${info.mode.label}`, t: t1 };
    this.lastQ6Bitrate = q6RawBitrate(band, info.mode);
    const before = this.receiver.snapshots().find((x) => x.transferId === tid >>> 0);
    const rejectedBefore = before?.rejected ?? 0;
    const held = f.type === 'data' ? this.receiver.hasPacket(tid >>> 0, f.seq) : before?.status === 'verified';
    const what = f.type === 'data' ? `DATA #${f.seq} (${f.data.length} B)` : f.type === 'file' ? `FILE (metadata + ${f.data.length} B)` : f.type === 'repair' ? `REPAIR group ${f.g} #${f.r} (${f.data.length} B)` : 'META';
    this.log('info', `V6 ${what} ok — ${quality}`, t1);
    if (f.type === 'repair') this.receiver.acceptRepair(tid >>> 0, { n: f.n, G: f.G, g: f.g, r: f.r, payload: f.data }, t0, t1);
    else for (const v1 of toV1Frames(f, profile.id)) this.receiver.acceptFrame(v1, t0, t1);
    const after = this.receiver.snapshots().find((x) => x.transferId === tid >>> 0);
    const outcome = (after?.rejected ?? 0) > rejectedBefore ? 'rejected' : held ? 'duplicate' : 'new';
    this.journal({ ...entry, frame: frameName, outcome });
  }
  private lastQ6Bitrate = 0;

  private onReceiverEvent(e: ReceiverEvent): void {
    this.onEvent({ kind: 'receiver', event: e });
    const t = this.time(this.samples);
    switch (e.kind) {
      case 'meta':
        this.log(
          'ok',
          `Metadata: "${e.meta.name}", ${formatBytes(e.meta.originalSize)}${e.meta.compression ? ` (sent compressed: ${formatBytes(e.meta.fileSize)})` : ''}, ${e.meta.packetCount} packets`,
          t,
        );
        break;
      case 'end':
        this.log('info', `END marker received; ${e.missing === null ? 'metadata not yet received' : `${e.missing} packet(s) still missing`}`, t);
        break;
      case 'rejected':
        this.log('warn', `Rejected: ${e.reason}`, t);
        break;
      case 'verified':
        this.log('ok', `File verified: SHA-256 matches (${formatBytes(e.meta.originalSize)})`, t);
        break;
      case 'failed':
        this.log('error', `Verification FAILED: ${e.reason}. Packets discarded; repeat the transmission.`, t);
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ snapshot
  snapshot(): EngineSnapshot {
    const rms = this.count ? Math.sqrt(this.sumSq / this.count) : 0;
    let primary: { ch: MfskChannel; st: DemodulatorStatus; score: number } | null = null;
    for (const ch of this.mfsk) {
      const st = ch.demod.status();
      const score = st.state !== 'search' ? 2 : st.recentPeakScore;
      if (!primary || score > primary.score) primary = { ch, st, score };
    }
    const os = this.ofdm?.demod.status() ?? null;
    let q6snap: Q6Snapshot | null = null;
    let q6State = 'search' as Q6DemodStatus['state'];
    let q6Peak = 0;
    if (this.q6.length) {
      const raw = this.q6[0].fe.takeStats();
      const bands: Q6BandSnapshot[] = this.q6.map((q, i) => {
        const st = q.demod.status();
        const lv = i === 0 ? raw : q.fe.takeStats();
        if (st.state !== 'search') q6State = st.state;
        q6Peak = Math.max(q6Peak, st.recentPeak);
        return { ...st, key: q.band.key, label: q.band.label, bandRmsDb: 20 * Math.log10(Math.max(lv.bandRms, 1e-10)), framesOk: q.ok, crcFailed: q.crc, appFrames: q.app };
      });
      q6snap = {
        bands,
        rawRmsDb: 20 * Math.log10(Math.max(raw.rawRms, 1e-10)),
        rawPeakDb: 20 * Math.log10(Math.max(raw.rawPeak, 1e-10)),
        clippedSamples: raw.clipped,
        corruptBursts: this.q6Corrupt,
        rejections: [...this.q6Rejections],
        journal: [...this.q6Journal],
        stageCounts: { ...this.q6Stages },
        mfskPrefilterHz: this.options.mfskPrefilterHz ?? null,
        bursts: bands.reduce((a, b) => a + b.bursts, 0),
        blanked: this.q6.reduce((a, q) => a + q.demod.blanked, 0),
        lastBurst: (() => {
          let best: (Q6BurstInfo & { band: string; modeLabel: string }) | null = null;
          for (const b of bands) if (b.lastBurst && (!best || b.lastBurst.endSample > best.endSample)) best = { ...b.lastBurst, band: b.label, modeLabel: b.lastBurst.mode.label };
          return best;
        })(),
      };
    }
    let sync: SyncState = 'searching';
    if (os && os.state === 'payload') sync = 'receiving payload';
    else if (os && os.state === 'header') sync = 'decoding header';
    else if (os && os.state === 'acquire') sync = 'acquiring sync';
    else if (q6State === 'body') sync = 'receiving payload';
    else if (q6State === 'header') sync = 'decoding header';
    else if (q6State === 'peak') sync = 'acquiring sync';
    else if (primary?.st.state === 'data') sync = 'receiving payload';
    else if (primary?.st.state === 'acquire') sync = 'acquiring sync';
    else if ((primary?.st.recentPeakScore ?? 0) > 0.35 || (os?.recentSyncScore ?? 0) > 0.4 || q6Peak > 0.12) sync = 'signal detected';

    const detectedOfdm = this.detected?.kind === 'ofdm';
    const audioMs = (this.cpuSamples / this.options.sampleRate) * 1000;
    const snap: EngineSnapshot = {
      sampleRate: this.options.sampleRate,
      streamSeconds: this.time(this.samples),
      listeningFor: this.listeningFor,
      sync,
      demod: primary?.st ?? null,
      toneFrequencies: primary ? primary.ch.profile.modem.toneSets.flat() : [],
      ofdm: os
        ? { state: os.state, recentSyncScore: os.recentSyncScore, bursts: os.bursts, headerFailures: os.headerFailures, timingFailures: os.timingFailures, lastBurst: this.lastBurst }
        : null,
      frames: { ...this.stats },
      lastFrame: this.lastFrame,
      detected: this.detected,
      inputRmsDb: 20 * Math.log10(Math.max(rms, 1e-10)),
      inputPeakDb: 20 * Math.log10(Math.max(this.peak, 1e-10)),
      rawBitrate: this.detected?.kind === 'q6' ? this.lastQ6Bitrate : detectedOfdm && this.lastBurst ? this.lastBurst.rawBitrate : primary ? rawBitrate(primary.ch.profile.modem) : 0,
      processingLoad: audioMs > 0 ? (this.cpuMs / audioMs) * 100 : 0,
      transfers: this.receiver.snapshots(),
      quiet6: q6snap,
      gate: this.gate?.stats() ?? null,
      input: { gaps: this.inputGaps, lostSamples: this.inputLost },
    };
    this.sumSq = 0;
    this.count = 0;
    this.peak = 0;
    this.cpuMs = 0;
    this.cpuSamples = 0;
    return snap;
  }

  idle(): Promise<void> {
    return this.receiver.idle();
  }
}

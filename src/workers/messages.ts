import type { WaveformAnalysis } from '../modem/quiet/spectrum';
import type { LinkProfile } from '../modem/profiles';
import type { Q6Band } from '../modem/quiet6/params';
import type { Preference, TxConfig } from '../protocol/adaptive/linkController';
import type { LinkCache, StrategyChoice } from '../protocol/adaptive/strategy';
import type { LinkSnapshot } from '../protocol/link/node';
import type { ReceiverSessionSnapshot } from '../protocol/session/receiverSession';
import type { SenderStats } from '../protocol/session/senderSession';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';

/** Start a V3 bidirectional session on this device (after 'init'). */
export type SessionInit =
  | {
      role: 'sender';
      name: string;
      mime: string;
      bytes: Uint8Array;
      preference: Preference;
      compression: 'auto' | 'off';
      maxFileSize: number;
      amplitude: number;
      turnaroundMs: number;
      fixed?: TxConfig;
      adaptive: boolean;
      experimental256: boolean;
      probe: 'auto' | 'always' | 'never';
      strategy: StrategyChoice;
      timing: 'v3.0' | 'v3.1' | 'v3.2';
      cache: LinkCache | null;
    }
  | { role: 'receiver'; maxFileSize: number; amplitude: number; turnaroundMs: number; timing: 'v3.0' | 'v3.1' | 'v3.2' }
  /** V4: discovery / connections / sessions (an optional layer around the V3 transfer engine). */
  | {
      role: 'link';
      name: string;
      discoverable: boolean;
      maxFileSize: number;
      amplitude: number;
      preference: Preference;
      compression: 'auto' | 'off';
      turnaroundMs: number;
      timing: 'v3.0' | 'v3.1' | 'v3.2';
      reuseSession: boolean;
      /** V7: quiet session (all link messages and files in the quiet band, V6 modem). */
      quiet?: boolean;
      quietManualProfile?: string | null;
    };

/** V4 link-layer commands from the UI. */
export type LinkCommand =
  | { cmd: 'setName'; name: string }
  | { cmd: 'setDiscoverable'; on: boolean }
  | { cmd: 'preference'; value: Preference }
  | { cmd: 'scan' }
  | { cmd: 'stopScan' }
  | { cmd: 'connect'; id: number }
  | { cmd: 'cancelConnect' }
  | { cmd: 'accept' }
  | { cmd: 'decline' }
  | { cmd: 'disconnect' }
  | { cmd: 'enqueue'; files: Array<{ name: string; mime: string; bytes: Uint8Array }> }
  | { cmd: 'remove'; qid: number }
  | { cmd: 'retry'; qid: number }
  | { cmd: 'cancelActive' }
  | { cmd: 'cancelQueue' }
  | { cmd: 'acceptOffer' }
  | { cmd: 'declineOffer' }
  | { cmd: 'check' }
  | { cmd: 'retryRecovery' }
  | { cmd: 'cancelRecovery' }
  | { cmd: 'announce' };

export type ToWorker =
  | { type: 'init'; profiles: LinkProfile[]; sampleRate: number; maxFileSize: number; detectionThreshold: number; acceptData?: boolean; spectrum?: SpectrumRequest; quiet6?: Q6Band[]; mfskPrefilterHz?: number | null; q6Threshold?: number; q6Stages?: { blanking?: boolean; notch?: boolean; refine?: boolean }; audibleGate?: { preRollSec?: number; holdSec?: number; thresholdDb?: number }; repairAnswers?: RepairAnswerConfig; ranging?: boolean; platform?: boolean; diagTones?: boolean }
  /** V5: clear the test-tone maxima collected so far. */
  | { type: 'spectrum-reset' }
  /** V9.4: start the structured tone measurement again from now. */
  | { type: 'diag-reset' }
  /** V9.4 receive-only mode: play nothing (file-completion answers, session replies). */
  | { type: 'mute'; on: boolean }
  /** A MessagePort on which raw Float32Array sample blocks arrive (from the capture AudioWorklet). */
  | { type: 'port'; port: MessagePort }
  | { type: 'samples'; samples: Float32Array }
  /** V8: control keys of trusted senders (device id → per-pair key). */
  | { type: 'control-keys'; keys: Record<string, Uint8Array> }
  /** Wait for pending verification, then reply 'flushed' with a final snapshot. */
  | { type: 'flush' }
  | { type: 'session-init'; init: SessionInit }
  | { type: 'session-cmd'; cmd: 'pause' | 'resume' | 'cancel' }
  /** The main thread finished playing transmission `id`. */
  | { type: 'tx-done'; id: number; playback?: { start: number; end: number }; error?: string }
  | { type: 'secure-verified'; transferId: number; envelopeHash: string }
  | { type: 'link-cmd'; command: LinkCommand }
  /** V24: record the next `seconds` of input and locate both ranging chirps in it. */
  | { type: 'ranging-arm'; id: number; futureSec: number; pastSec: number; role: 'initiator' | 'responder' };

/** V7.1: answer quiet senders that listen for repair requests (this device then transmits short quiet replies). */
export interface RepairAnswerConfig {
  amplitude: number;
  turnaroundMs: number;
  /** V9.4: band of the answers (key of a V6 band); absent = the main quiet band. */
  band?: string;
  /** V9.4: wake-up pilot of the answers (ms); absent = 80. */
  leadMs?: number;
  /** V9.4: the microphone is released around each answer (the page does it; the worker allows for the delay). */
  micRelease?: boolean;
  /** V9.4: answers are played through a "playback"-class output (the page does it). */
  direct?: boolean;
}

/** V5 quiet receive: analyse the input spectrum (and optional test tones) about once a second. */
export interface SpectrumRequest {
  loHz: number;
  hiHz: number;
  testTones?: number[];
  /** Also report the spectrum after the receiver's band filter (high-pass at this frequency), for a raw-vs-filtered comparison. */
  filteredHz?: number;
}

/** Best measurement of a test tone since the last reset (digital levels, not sound pressure). */
export interface ToneReport {
  hz: number;
  detected: boolean;
  snrDb: number;
  levelDb: number;
  noiseDb: number;
  detectedHz: number;
}

export type FromWorker =
  | { type: 'spectrum'; analysis: WaveformAnalysis; filtered?: WaveformAnalysis; tones: ToneReport[] }
  | { type: 'snapshot'; snapshot: EngineSnapshot }
  | { type: 'logs'; entries: LogEntry[] }
  | {
      type: 'file';
      transferId: number;
      name: string;
      mime: string;
      sha256: string;
      bytes: Uint8Array;
      /** Transmitted (possibly compressed) payload size and method. */
      payloadSize: number;
      compression: number;
      /** Stream time from the first frame of the transfer to verification. */
      firstTime: number;
      receptionMs?: number;
      verificationAt?: number;
      lastTime: number;
      packetCount: number;
      profileId: number;
    }
  | { type: 'flushed' }
  | { type: 'error'; message: string }
  /** V3: play these 48 kHz samples through the speaker, then answer with 'tx-done'. */
  | { type: 'transmit'; id: number; samples: Float32Array; finishBy?: number }
  /** V7.1: a quiet repair-feedback message (NEED / DONE) was decoded. */
  | { type: 'q6control'; transferId: number; payload: Uint8Array; seq: number; t: number }
  /** V7.2: a quiet burst was acquired but could not be decoded (stream time t, seconds). */
  | { type: 'q6undecoded'; stage: 'header-rejected' | 'crc-failed'; t: number }
  /** V8.1: a quiet preamble was acquired (an answer may be arriving). */
  | { type: 'q6sync' }
  /** V9: an APP frame was decoded (stream time t, seconds). */
  | { type: 'app'; data: Uint8Array; t: number; band: string; snrDb: number; levelDb?: number; modeId?: number }
  /** V9.4: structured tone measurement (two tone sets: A = sender's microphone off, B = sender's microphone on). */
  | { type: 'diag'; seconds: number; a: import('../diag/toneSweep').ToneResult[]; b: import('../diag/toneSweep').ToneResult[] }
  /** V24: ranging capture result (chirp arrival times in this device's sample clock). */
  | { type: 'ranging'; result: import('../platform/ranging').RangingCapture }
  /** V4 link-layer state (discovery, connection, session, queue). */
  | { type: 'link'; link: LinkSnapshot; error?: string }
  | { type: 'session'; sender: SenderStats | null; receiver: ReceiverSessionSnapshot | null; planInfo: { originalSize: number; payloadSize: number; compression: number; name: string; sha256: string; prepMs: number } | null };

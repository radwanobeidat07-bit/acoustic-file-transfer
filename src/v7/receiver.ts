/**
 * V7 automatic receiver configuration: one microphone stream, one ReceiverEngine, every
 * supported one-way signal recognised without the user choosing a mode.
 *
 *  - V6 quiet: every V6 band, the unchanged V6 front end and demodulator (always on).
 *  - V5 quiet: the V5 MFSK profiles behind the V6 receiver's 16 kHz band filter (always on).
 *  - V1 MFSK and V2 OFDM audible (also V3/V4 data frames, decoded passively): started by
 *    the activity gate when there is sound below 12 kHz (see v7/audibleGate.ts).
 *
 * Routing is by signature: each decoder correlates its own preamble (V6 chirp per band,
 * V5/V1 MFSK sync patterns, V2 OFDM Schmidl–Cox preamble), each frame carries its own
 * integrity check (CRC-32 / RS + CRC), and the transfer receiver reassembles by transfer
 * id — so decoders never compete for a signal and a false lock on one cannot corrupt
 * another. The V6 decoders receive exactly the samples a V6-only receiver receives.
 *
 * The automatic receiver never transmits: it does not answer V3 sessions (a V3 sender
 * gets no acknowledgement and reports that it could not confirm delivery).
 */
import { PROFILES, type LinkProfile } from '../modem/profiles';
import { Q6_BANDS } from '../modem/quiet6/params';
import type { EngineOptions } from '../transfer/engine';

export interface AutoReceiverInput {
  sampleRate: number;
  maxFileSize: number;
  /** V5 quiet profiles to listen for (empty = none). */
  v5Profiles: LinkProfile[];
  /** Also decode audible V1/V2 signals (gated). False = quiet signals only. */
  audible: boolean;
  v5Prefilter?: boolean;
  q6Threshold?: number;
  q6Stages?: EngineOptions['q6Stages'];
  detectionThreshold?: number;
}

export function automaticReceiverOptions(i: AutoReceiverInput): EngineOptions {
  return {
    profiles: [...(i.audible ? PROFILES : []), ...i.v5Profiles],
    sampleRate: i.sampleRate,
    maxFileSize: i.maxFileSize,
    detectionThreshold: i.detectionThreshold,
    quiet6: Q6_BANDS,
    mfskPrefilterHz: i.v5Prefilter === false ? null : 16000,
    q6Threshold: i.q6Threshold,
    q6Stages: i.q6Stages,
    audibleGate: i.audible ? {} : undefined,
  };
}

/** The preserved V6 receiver configuration (V6-only manual option and benchmark reference). */
export function v6ReceiverOptions(i: Omit<AutoReceiverInput, 'audible'>): EngineOptions {
  return {
    profiles: i.v5Profiles,
    sampleRate: i.sampleRate,
    maxFileSize: i.maxFileSize,
    detectionThreshold: i.detectionThreshold,
    quiet6: Q6_BANDS,
    mfskPrefilterHz: i.v5Prefilter === false ? null : 16000,
    q6Threshold: i.q6Threshold,
    q6Stages: i.q6Stages,
  };
}

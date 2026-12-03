/**
 * Modem abstraction. The rest of the application depends only on these interfaces,
 * so other modulation schemes (OFDM, PSK/QAM, a WASM-accelerated MFSK, ...) can be
 * added later as alternative implementations.
 *
 * A modem moves *frames* (opaque byte strings) over audio. It knows nothing about
 * the protocol except through FrameSink.frameLength(), which tells the demodulator
 * how many bytes the frame it is currently receiving contains.
 */

export interface Modulator {
  readonly sampleRate: number;
  /** Number of audio samples needed to transmit a frame of `byteLength` bytes. */
  frameSampleCount(byteLength: number): number;
  /** Render one complete frame (acquisition preamble + data) to audio samples in [-1, 1]. */
  renderFrame(bytes: Uint8Array): Float32Array;
  /** Raw modulation bit rate in bits per second. */
  readonly rawBitrate: number;
}

export interface FrameInfo {
  /** Absolute sample index (in the demodulator's input stream) where the frame preamble began. */
  startSample: number;
  /** Absolute sample index of the end of the last data symbol. */
  endSample: number;
  /** Mean ratio of winning-tone energy to the mean of the other tones in its set, in dB. */
  contrastDb: number;
  /** Mean per-symbol confidence: winning-tone energy / total set energy (0.25..1 for 4-FSK). */
  meanConfidence: number;
  /** Symbols whose confidence fell below 0.6 (likely errors). */
  weakSymbols: number;
  /** Total timing correction applied during the frame, in samples (indicates clock offset). */
  timingCorrection: number;
  /** Preamble correlation score at lock (0..1). */
  preambleScore: number;
}

export interface FrameSink {
  /**
   * Given the first `count` received bytes of the current frame, return the total frame
   * length in bytes, 0 if more bytes are needed to tell, or -1 if the frame is invalid
   * and reception should be abandoned.
   */
  frameLength(bytes: Uint8Array, count: number): number;
  /** A complete frame's bytes (not yet validated beyond the header). */
  frame(bytes: Uint8Array, info: FrameInfo): void;
  /** Reception was abandoned after a preamble lock (e.g. header failed validation). */
  abandoned?(info: { startSample: number; bytesReceived: number; preambleScore: number }): void;
  /** A preamble was detected and the demodulator locked on. */
  locked?(info: { startSample: number; preambleScore: number }): void;
}

export type DemodulatorState = 'search' | 'acquire' | 'data';

export interface DemodulatorStatus {
  state: DemodulatorState;
  samplesProcessed: number;
  /** Highest preamble correlation seen since the last status read (0..1). */
  recentPeakScore: number;
  /** Current per-tone energies (linear amplitude^2), in profile tone order. */
  toneEnergies: number[];
  /** Bytes received in the frame currently being demodulated. */
  frameBytes: number;
  framesCompleted: number;
  framesAbandoned: number;
  preamblesDetected: number;
}

export interface Demodulator {
  readonly sampleRate: number;
  /** Feed audio samples of any length; state is preserved across calls. */
  push(samples: Float32Array): void;
  status(): DemodulatorStatus;
  reset(): void;
}

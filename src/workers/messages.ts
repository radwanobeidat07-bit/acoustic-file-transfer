import type { LinkProfile } from '../modem/profiles';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';

export type ToWorker =
  | { type: 'init'; profile: LinkProfile; sampleRate: number; maxFileSize: number; detectionThreshold: number }
  /** A MessagePort on which raw Float32Array sample blocks arrive (from the capture AudioWorklet). */
  | { type: 'port'; port: MessagePort }
  | { type: 'samples'; samples: Float32Array }
  /** Wait for pending verification, then reply 'flushed' with a final snapshot. */
  | { type: 'flush' };

export type FromWorker =
  | { type: 'snapshot'; snapshot: EngineSnapshot }
  | { type: 'logs'; entries: LogEntry[] }
  | { type: 'file'; transferId: number; name: string; mime: string; sha256: string; bytes: Uint8Array }
  | { type: 'flushed' }
  | { type: 'error'; message: string };

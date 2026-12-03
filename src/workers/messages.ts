import type { LinkProfile } from '../modem/profiles';
import type { Preference, TxConfig } from '../protocol/adaptive/linkController';
import type { LinkCache, StrategyChoice } from '../protocol/adaptive/strategy';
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
  | { role: 'receiver'; maxFileSize: number; amplitude: number; turnaroundMs: number; timing: 'v3.0' | 'v3.1' | 'v3.2' };

export type ToWorker =
  | { type: 'init'; profiles: LinkProfile[]; sampleRate: number; maxFileSize: number; detectionThreshold: number; acceptData?: boolean }
  /** A MessagePort on which raw Float32Array sample blocks arrive (from the capture AudioWorklet). */
  | { type: 'port'; port: MessagePort }
  | { type: 'samples'; samples: Float32Array }
  /** Wait for pending verification, then reply 'flushed' with a final snapshot. */
  | { type: 'flush' }
  | { type: 'session-init'; init: SessionInit }
  | { type: 'session-cmd'; cmd: 'pause' | 'resume' | 'cancel' }
  /** The main thread finished playing transmission `id`. */
  | { type: 'tx-done'; id: number };

export type FromWorker =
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
      lastTime: number;
      packetCount: number;
      profileId: number;
    }
  | { type: 'flushed' }
  | { type: 'error'; message: string }
  /** V3: play these 48 kHz samples through the speaker, then answer with 'tx-done'. */
  | { type: 'transmit'; id: number; samples: Float32Array }
  | { type: 'session'; sender: SenderStats | null; receiver: ReceiverSessionSnapshot | null; planInfo: { originalSize: number; payloadSize: number; compression: number; name: string; sha256: string; prepMs: number } | null };

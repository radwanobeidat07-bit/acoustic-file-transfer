/**
 * Decoder Web Worker: runs the complete receive pipeline (DSP, FEC, reassembly,
 * SHA-256) off the main thread. Audio arrives either on a MessagePort fed directly
 * by the capture AudioWorklet (live microphone) or as 'samples' messages (WAV import).
 */
import { ReceiverEngine, type LogEntry } from '../transfer/engine';
import { toHex } from '../utils/bytes';
import type { FromWorker, ToWorker } from './messages';

interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

let engine: ReceiverEngine | null = null;
let pendingLogs: LogEntry[] = [];
let timer: ReturnType<typeof setInterval> | null = null;

function post(msg: FromWorker, transfer?: Transferable[]): void {
  scope.postMessage(msg, transfer);
}

function flushUi(): void {
  if (!engine) return;
  if (pendingLogs.length) {
    post({ type: 'logs', entries: pendingLogs });
    pendingLogs = [];
  }
  post({ type: 'snapshot', snapshot: engine.snapshot() });
}

function feed(samples: Float32Array): void {
  if (!engine) return;
  try {
    engine.push(samples);
  } catch (e) {
    post({ type: 'error', message: `decoder error: ${(e as Error).message}` });
  }
}

scope.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'init': {
      engine = new ReceiverEngine(
        { profiles: msg.profiles, sampleRate: msg.sampleRate, maxFileSize: msg.maxFileSize, detectionThreshold: msg.detectionThreshold },
        (e) => {
          if (e.kind === 'log') {
            pendingLogs.push(e.entry);
            if (pendingLogs.length > 500) pendingLogs.splice(0, pendingLogs.length - 500);
          } else if (e.kind === 'receiver' && e.event.kind === 'verified') {
            const { meta, file, transferId } = e.event;
            const copy = file.slice();
            const snap = engine?.receiver.snapshots().find((t) => t.transferId === transferId);
            post(
              {
                type: 'file',
                transferId,
                name: meta.name,
                mime: meta.mime,
                sha256: toHex(meta.sha256),
                bytes: copy,
                payloadSize: meta.fileSize,
                compression: meta.compression,
                firstTime: snap?.firstTime ?? 0,
                lastTime: snap?.lastTime ?? 0,
                packetCount: meta.packetCount,
                profileId: meta.profileId,
              },
              [copy.buffer],
            );
          }
        },
      );
      if (timer) clearInterval(timer);
      timer = setInterval(flushUi, 250);
      break;
    }
    case 'port':
      msg.port.onmessage = (e: MessageEvent<Float32Array>) => feed(e.data);
      msg.port.start();
      break;
    case 'samples':
      feed(msg.samples);
      break;
    case 'flush':
      void (engine?.idle() ?? Promise.resolve()).then(() => {
        flushUi();
        post({ type: 'flushed' });
      });
      break;
  }
};

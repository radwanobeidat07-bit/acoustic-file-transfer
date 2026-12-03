/**
 * Decoder Web Worker: runs the complete receive pipeline (DSP, FEC, reassembly,
 * SHA-256) off the main thread. Audio arrives either on a MessagePort fed directly
 * by the capture AudioWorklet (live microphone) or as 'samples' messages (WAV import).
 */
import type { SessionIO } from '../protocol/session/air';
import { localCapabilities, V3_PROFILE } from '../protocol/session/links';
import { ReceiverSession } from '../protocol/session/receiverSession';
import { SenderSession } from '../protocol/session/senderSession';
import { ReceiverEngine, type LogEntry } from '../transfer/engine';
import { TransmissionPlan } from '../transfer/sender';
import { toHex } from '../utils/bytes';
import { compressionAvailable } from '../utils/compression';
import type { FromWorker, SessionInit, ToWorker } from './messages';

interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

let engine: ReceiverEngine | null = null;
let engineRate = 48000;
let sender: SenderSession | null = null;
let rxSession: ReceiverSession | null = null;
let planInfo: Extract<FromWorker, { type: 'session' }>['planInfo'] = null;
let txSeq = 0;
const txPending = new Map<number, () => void>();

/** Session I/O backed by the main thread's speaker and this worker's timers. */
const io: SessionIO = {
  now: () => performance.now(),
  setTimer: (ms, cb) => setTimeout(cb, ms) as unknown as number,
  clearTimer: (id) => clearTimeout(id),
  transmit: (samples) =>
    new Promise<void>((resolve) => {
      const id = ++txSeq;
      txPending.set(id, resolve);
      const copy = samples.slice();
      post({ type: 'transmit', id, samples: copy }, [copy.buffer]);
    }),
};

async function startSession(init: SessionInit): Promise<void> {
  const caps = localCapabilities(engineRate, init.maxFileSize, compressionAvailable());
  sender?.dispose();
  sender = null;
  rxSession = null;
  planInfo = null;
  if (init.role === 'receiver') {
    rxSession = new ReceiverSession({ io, receiver: engine!.receiver, caps, turnaroundMs: init.turnaroundMs, amplitude: init.amplitude, timing: init.timing });
    engine!.setMfskEnabled(true);
    return;
  }
  const t0 = performance.now();
  const plan = await TransmissionPlan.create(
    { name: init.name, mime: init.mime, bytes: init.bytes },
    { profile: V3_PROFILE, packetSize: V3_PROFILE.packetSize, metaInterval: 1 << 30, maxFileSize: init.maxFileSize, compression: init.compression },
  );
  planInfo = { originalSize: plan.meta.originalSize, payloadSize: plan.meta.fileSize, compression: plan.meta.compression, name: plan.meta.name, sha256: toHex(plan.meta.sha256), prepMs: performance.now() - t0 };
  sender = new SenderSession({
    io,
    plan,
    preference: init.preference,
    caps,
    turnaroundMs: init.turnaroundMs,
    amplitude: init.amplitude,
    fixed: init.fixed,
    adaptive: init.adaptive,
    experimental256: init.experimental256,
    probe: init.probe,
    strategy: init.strategy,
    timing: init.timing,
    cache: init.cache,
    // Decode MFSK only while the session may receive on an MFSK control link: the three
    // MFSK detectors cost ~4× the CPU of the OFDM decoder, and a phone that falls behind
    // real time decodes the receiver's replies late (→ timeouts, retries).
    onUpdate: () => engine?.setMfskEnabled(sender?.listensForMfsk ?? true),
  });
  engine?.setMfskEnabled(sender.listensForMfsk);
  sender.start();
}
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
  if (sender || rxSession) post({ type: 'session', sender: sender?.snapshot() ?? null, receiver: rxSession?.snapshot() ?? null, planInfo });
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
        { profiles: msg.profiles, sampleRate: msg.sampleRate, maxFileSize: msg.maxFileSize, detectionThreshold: msg.detectionThreshold, acceptData: msg.acceptData },
        (e) => {
          if (e.kind === 'control') {
            sender?.handleControl(e.frame, e.origin);
            rxSession?.handleControl(e.frame, e.origin);
          } else if (e.kind === 'sync') {
            sender?.handleSync(e.link);
          } else if (e.kind === 'burst') {
            rxSession?.handleBurst(e.info, e.transferIds);
          } else if (e.kind === 'receiver') {
            rxSession?.handleReceiverEvent(e.event);
          }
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
      engineRate = msg.sampleRate;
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
    case 'session-init':
      startSession(msg.init).catch((err) => post({ type: 'error', message: `Could not start session: ${(err as Error).message}` }));
      break;
    case 'session-cmd':
      if (msg.cmd === 'pause') sender?.pause();
      else if (msg.cmd === 'resume') sender?.resume();
      else sender?.cancel();
      break;
    case 'tx-done': {
      const done = txPending.get(msg.id);
      txPending.delete(msg.id);
      done?.();
      break;
    }
    case 'flush':
      void (engine?.idle() ?? Promise.resolve()).then(() => {
        flushUi();
        post({ type: 'flushed' });
      });
      break;
  }
};

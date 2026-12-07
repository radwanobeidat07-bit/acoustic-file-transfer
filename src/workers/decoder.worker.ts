/**
 * Decoder Web Worker: runs the complete receive pipeline (DSP, FEC, reassembly,
 * SHA-256) off the main thread. Audio arrives either on a MessagePort fed directly
 * by the capture AudioWorklet (live microphone) or as 'samples' messages (WAV import).
 */
import { analyzeWaveform, measureTone } from '../modem/quiet/spectrum';
import { BiquadCascade } from '../modem/quiet6/dsp';
import { LinkNode } from '../protocol/link/node';
import type { SessionIO } from '../protocol/session/air';
import { localCapabilities, V3_PROFILE } from '../protocol/session/links';
import { ReceiverSession } from '../protocol/session/receiverSession';
import { SenderSession } from '../protocol/session/senderSession';
import { ReceiverEngine, type LogEntry } from '../transfer/engine';
import { TransmissionPlan } from '../transfer/sender';
import { toHex } from '../utils/bytes';
import { compressionAvailable } from '../utils/compression';
import { RepairRequester, type RepairRequesterOptions } from '../v71/repairRequester';
import { isFeedbackPayload } from '../v71/repairMessages';
import type { FromWorker, LinkCommand, SessionInit, SpectrumRequest, ToneReport, ToWorker } from './messages';
import { analyseCapture, RangingRecorder } from '../platform/ranging';
import { q6BandByKey } from '../modem/quiet6/params';
import { DIAG_TONES, DIAG_TONES_B, ToneSweepAnalyzer } from '../diag/toneSweep';

interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

let engine: ReceiverEngine | null = null;
let engineRate = 48000;
let sender: SenderSession | null = null;
let rxSession: ReceiverSession | null = null;
/** V4 link node (only in "Nearby devices" mode; null in every direct mode). */
let link: LinkNode | null = null;
let linkError: string | undefined;
let planInfo: Extract<FromWorker, { type: 'session' }>['planInfo'] = null;
let txSeq = 0;
/** V7.1: answers quiet senders that listen for repair requests (null unless enabled). */
let requester: RepairRequester | null = null;
/** V8: per-pair control keys of trusted senders (authenticated repair replies for encrypted transfers). */
let controlKeys: Record<string, Uint8Array> = {};
/** V8.1: this worker serves a direct quiet sender's microphone (no file data accepted). */
let senderMic = false;
/** V24: recent raw input kept for ranging (only when the receiver was started with ranging). */
let ranging: RangingRecorder | null = null;
let platformMode = false;
/** V9.4 receive-only mode: nothing is handed to the speaker. */
let muted = false;
/** V9.4 structured tone measurement (null unless requested). */
let toneA: ToneSweepAnalyzer | null = null;
let toneB: ToneSweepAnalyzer | null = null;
let diagTick = 0;
const txPending = new Map<number, (msg: Extract<ToWorker, { type: 'tx-done' }>) => void>();

/** Session I/O backed by the main thread's speaker and this worker's timers. */
const replyIO: RepairRequesterOptions['io'] = {
  now: () => performance.now(),
  setTimer: (ms, cb) => setTimeout(cb, ms) as unknown as number,
  clearTimer: (id) => clearTimeout(id),
  transmit: (samples, finishBy) =>
    new Promise((resolve, reject) => {
      if (muted) return reject(new Error('receive-only mode: nothing is played'));
      const id = ++txSeq;
      txPending.set(id, (msg) => {
        if (msg.error && finishBy !== undefined) reject(new Error(msg.error));
        else resolve(msg.playback && { start: msg.playback.start - performance.timeOrigin, end: msg.playback.end - performance.timeOrigin });
      });
      const copy = samples.slice();
      post({ type: 'transmit', id, samples: copy, finishBy: Number.isFinite(finishBy) ? performance.timeOrigin + finishBy! : undefined }, [copy.buffer]);
    }),
};

const io: SessionIO = { ...replyIO, transmit: async (samples) => { await replyIO.transmit(samples); } };

async function startSession(init: SessionInit): Promise<void> {
  const caps = localCapabilities(engineRate, init.maxFileSize, compressionAvailable());
  sender?.dispose();
  sender = null;
  rxSession = null;
  link?.dispose();
  link = null;
  planInfo = null;
  if (init.role === 'link') {
    const node: LinkNode = new LinkNode({
      host: {
        io,
        receiver: engine!.receiver,
        setTransferFilter: (f) => engine?.setTransferFilter(f),
        setMfskEnabled: (on) => engine?.setMfskEnabled(on),
      },
      caps,
      name: init.name,
      amplitude: init.amplitude,
      preference: init.preference,
      compression: init.compression,
      maxFileSize: init.maxFileSize,
      transferTiming: init.timing,
      transferTurnaroundMs: init.turnaroundMs,
      reuseSession: init.reuseSession,
      quiet: init.quiet,
      quietManualProfile: init.quietManualProfile,
      onUpdate: () => engine?.setMfskEnabled(node.listensForMfsk),
    });
    link = node;
    if (init.discoverable) node.setDiscoverable(true);
    return;
  }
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

// ---- V5 quiet receive: input spectrum and test-tone measurement ----
let spectrumReq: SpectrumRequest | null = null;
let specRing: Float32Array | null = null;
let specPos = 0;
let specFilled = 0;
let specTick = 0;
let toneBest: ToneReport[] = [];

function specPush(x: Float32Array): void {
  if (!specRing) return;
  for (let i = 0; i < x.length; i++) {
    specRing[specPos] = x[i];
    specPos = (specPos + 1) % specRing.length;
  }
  specFilled = Math.min(specRing.length, specFilled + x.length);
}

function specRecent(n: number): Float32Array {
  const ring = specRing!;
  const m = Math.min(n, specFilled);
  const out = new Float32Array(m);
  for (let i = 0; i < m; i++) out[i] = ring[(specPos - m + i + ring.length * 2) % ring.length];
  return out;
}

function flushSpectrum(): void {
  if (!spectrumReq || !specRing || specFilled < 4096) return;
  // Test tones: measure the last ~0.17 s every UI tick so a 0.5 s tone is always seen whole.
  if (spectrumReq.testTones?.length) {
    const recent = specRecent(8192);
    toneBest = spectrumReq.testTones.map((hz, i) => {
      const m = measureTone(recent, engineRate, hz, 8192);
      const prev = toneBest[i];
      // Keep the best measurement taken while the tone was actually present (dominant).
      const better = !prev || (m.detected && (!prev.detected || m.snrDb > prev.snrDb)) || (!prev.detected && !m.detected && m.snrDb > prev.snrDb);
      return better ? { hz, detected: m.detected || (prev?.detected ?? false), snrDb: m.snrDb, levelDb: m.levelDb, noiseDb: m.noiseDb, detectedHz: m.detectedHz } : prev;
    });
  }
  if (++specTick % 4 !== 0) return; // full spectrum about once a second
  const recent = specRecent(specRing.length);
  const analysis = analyzeWaveform(recent, engineRate, { loHz: spectrumReq.loHz, hiHz: spectrumReq.hiHz, displayPoints: 192 });
  // Raw vs filtered: the same audio through the receiver's band filter (fresh filter; the
  // first 10 ms of start-up transient are skipped).
  let filtered: ReturnType<typeof analyzeWaveform> | undefined;
  if (spectrumReq.filteredHz) {
    const hp = BiquadCascade.butterworthHighpass(spectrumReq.filteredHz, engineRate, 8);
    const y = hp.process(recent);
    filtered = analyzeWaveform(y.subarray(Math.round(engineRate * 0.01)), engineRate, { loHz: spectrumReq.loHz, hiHz: spectrumReq.hiHz, displayPoints: 192 });
  }
  post({ type: 'spectrum', analysis, filtered, tones: toneBest });
}

function flushUi(): void {
  if (!engine) return;
  flushSpectrum();
  if (toneA && toneB && ++diagTick % 2 === 0) post({ type: 'diag', seconds: toneA.seconds, a: toneA.results(), b: toneB.results() });
  if (pendingLogs.length) {
    post({ type: 'logs', entries: pendingLogs });
    pendingLogs = [];
  }
  post({ type: 'snapshot', snapshot: { ...engine.snapshot(), repairReplies: requester ? requester.log.map((r) => ({ ...r })) : null, repairTrailers: requester ? [...requester.trailers] : null } });
  if (link) {
    post({ type: 'link', link: link.snapshot(), error: linkError });
    linkError = undefined;
  }
  if (sender || rxSession) post({ type: 'session', sender: sender?.snapshot() ?? null, receiver: rxSession?.snapshot() ?? null, planInfo });
}

function feed(samples: Float32Array): void {
  ranging?.push(samples);
  if (!engine) return;
  toneA?.push(samples);
  toneB?.push(samples);
  specPush(samples);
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
      senderMic = msg.acceptData === false;
      engine = new ReceiverEngine(
        {
          profiles: msg.profiles,
          sampleRate: msg.sampleRate,
          maxFileSize: msg.maxFileSize,
          detectionThreshold: msg.detectionThreshold,
          acceptData: msg.acceptData,
          quiet6: msg.quiet6,
          mfskPrefilterHz: msg.mfskPrefilterHz,
          q6Threshold: msg.q6Threshold,
          q6Stages: msg.q6Stages,
          audibleGate: msg.audibleGate,
        },
        (e) => {
          if (link) {
            // V4 mode: the link node owns every session on this device.
            if (e.kind === 'control') link.handleControl(e.frame, e.origin);
            else if (e.kind === 'sync') link.handleSync(e.link);
            else if (e.kind === 'burst') link.handleBurst(e.info, e.transferIds);
            else if (e.kind === 'receiver') link.handleReceiverEvent(e.event);
          } else if (e.kind === 'control') {
            // V7.1 repair feedback (NEED / DONE) goes to the main thread (direct quiet sender).
            if (e.origin.kind === 'q6' && isFeedbackPayload(e.frame.payload)) {
              const payload = e.frame.payload.slice();
              post({ type: 'q6control', transferId: e.frame.transferId, payload, seq: e.frame.seq, t: e.origin.t }, [payload.buffer]);
            }
            sender?.handleControl(e.frame, e.origin);
            rxSession?.handleControl(e.frame, e.origin);
          } else if (e.kind === 'sync' && e.link !== 'q6') {
            sender?.handleSync(e.link);
          } else if (e.kind === 'sync' && e.link === 'q6' && (senderMic || platformMode)) {
            // V8.1: a direct quiet sender's microphone (no data accepted): an answer may be arriving.
            post({ type: 'q6sync' });
          } else if (e.kind === 'burst') {
            rxSession?.handleBurst(e.info, e.transferIds);
          } else if (e.kind === 'receiver') {
            rxSession?.handleReceiverEvent(e.event);
          }
          if (e.kind === 'app') {
            const data = e.data.slice();
            post({ type: 'app', data, t: e.t, band: e.band, snrDb: e.snrDb, levelDb: e.levelDb, modeId: e.modeId }, [data.buffer]);
          }
          if (e.kind === 'trailer') requester?.trailer(e.transferId, e.listening, e.pass, e.listenMs, e.scope);
          else if (e.kind === 'q6activity') requester?.activity();
          else if (e.kind === 'q6undecoded') post({ type: 'q6undecoded', stage: e.stage, t: e.t });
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
                receptionMs: e.event.receptionMs,
                verificationAt: performance.timeOrigin + performance.now(),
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
      ranging = msg.ranging ? new RangingRecorder(msg.sampleRate, 4) : null;
      platformMode = !!msg.platform;
      requester?.dispose();
      requester = msg.repairAnswers ? new RepairRequester({
        io: replyIO, receiver: engine.receiver, amplitude: msg.repairAnswers.amplitude, turnaroundMs: msg.repairAnswers.turnaroundMs, controlKeys: () => controlKeys, requireSecureVerification: true,
        tx: { band: msg.repairAnswers.band ? q6BandByKey(msg.repairAnswers.band) : undefined, leadMs: msg.repairAnswers.leadMs }, muted: () => muted,
        extraLatencyMs: msg.repairAnswers.micRelease ? 500 : 0,
      }) : null;
      toneA = msg.diagTones ? new ToneSweepAnalyzer(msg.sampleRate, DIAG_TONES) : null;
      toneB = msg.diagTones ? new ToneSweepAnalyzer(msg.sampleRate, DIAG_TONES_B) : null;
      spectrumReq = msg.spectrum ?? null;
      specRing = spectrumReq ? new Float32Array(1 << 15) : null;
      specPos = specFilled = specTick = 0;
      toneBest = [];
      if (timer) clearInterval(timer);
      timer = setInterval(flushUi, 250);
      break;
    }
    case 'port':
      msg.port.onmessage = (e: MessageEvent<Float32Array | { gap: number }>) => {
        if (e.data instanceof Float32Array) feed(e.data);
        else if (e.data && typeof e.data.gap === 'number') engine?.noteInputGap(e.data.gap);
      };
      msg.port.start();
      break;
    case 'samples':
      feed(msg.samples);
      break;
    case 'ranging-arm': {
      if (!ranging) { post({ type: 'error', message: 'ranging is not enabled on this receiver' }); break; }
      const role = msg.role;
      ranging.arm(msg.id, msg.futureSec, msg.pastSec, (x, id, start) => post({ type: 'ranging', result: { ...analyseCapture(x, engineRate, id, role), startSec: start / engineRate } }));
      break;
    }
    case 'control-keys':
      controlKeys = msg.keys;
      break;
    case 'spectrum-reset':
      toneBest = [];
      break;
    case 'diag-reset':
      if (toneA && toneB) {
        toneA = new ToneSweepAnalyzer(engineRate, DIAG_TONES);
        toneB = new ToneSweepAnalyzer(engineRate, DIAG_TONES_B);
      }
      break;
    case 'mute':
      muted = msg.on;
      break;
    case 'session-init':
      startSession(msg.init).catch((err) => post({ type: 'error', message: `Could not start session: ${(err as Error).message}` }));
      break;
    case 'session-cmd':
      if (msg.cmd === 'pause') sender?.pause();
      else if (msg.cmd === 'resume') sender?.resume();
      else sender?.cancel();
      break;
    case 'link-cmd':
      if (link) runLinkCommand(link, msg.command);
      break;
    case 'secure-verified':
      requester?.markSecureVerified(msg.transferId, msg.envelopeHash);
      break;
    case 'tx-done': {
      const done = txPending.get(msg.id);
      txPending.delete(msg.id);
      done?.(msg);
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

function runLinkCommand(n: LinkNode, c: LinkCommand): void {
  let err: string | null = null;
  switch (c.cmd) {
    case 'setName':
      n.setName(c.name);
      break;
    case 'setDiscoverable':
      n.setDiscoverable(c.on);
      break;
    case 'preference':
      n.setPreference(c.value);
      break;
    case 'scan':
      err = n.startScan();
      break;
    case 'stopScan':
      n.stopScan();
      break;
    case 'connect':
      err = n.connect(c.id);
      break;
    case 'cancelConnect':
      n.cancelConnect();
      break;
    case 'accept':
      n.acceptIncoming();
      break;
    case 'decline':
      n.declineIncoming();
      break;
    case 'disconnect':
      n.disconnect();
      break;
    case 'enqueue':
      void n.enqueue(c.files);
      break;
    case 'remove':
      n.removeItem(c.qid);
      break;
    case 'retry':
      n.retryItem(c.qid);
      break;
    case 'cancelActive':
      n.cancelActive();
      break;
    case 'cancelQueue':
      n.cancelQueue();
      break;
    case 'acceptOffer':
      n.acceptOffer();
      break;
    case 'declineOffer':
      n.declineOffer();
      break;
    case 'check':
      n.checkConnection();
      break;
    case 'retryRecovery':
      n.retryRecovery();
      break;
    case 'cancelRecovery':
      n.cancelRecovery();
      break;
    case 'announce':
      n.announceOnce();
      break;
  }
  if (err) linkError = err;
  flushUi();
}

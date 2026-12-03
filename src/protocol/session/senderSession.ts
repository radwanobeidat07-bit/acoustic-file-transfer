/**
 * V3 sender-side session state machine (half-duplex driver).
 *
 *   idle ─start─► connecting ──HELLO_ACK──► sending ⇄ awaitingAck ──ACK(Complete)──► complete
 *                   │ (timeouts: retry HELLO, OFDM → MFSK → MFSK Robust; > 6 → failed)
 *   awaitingAck ──timeout──► standalone POLL retries (OFDM, then MFSK control)
 *                   └─ > maxPollRetries ──► interrupted (resumable: state kept)
 *   any ─pause─► paused (after the current window) ─resume─► sending
 *   any ─cancel─► cancelled (CANCEL sent once)
 *
 * Reliability: selective repeat. Each window carries retransmissions of packets the
 * receiver reported missing (bitmap), then new packets, and ends with a POLL; the ACK
 * carries a missing-packet bitmap. Only packets proven received are marked done; the
 * sender reports success ONLY on an ACK with status Complete whose SHA-256 prefix
 * matches the file.
 */
import type { Frame } from '../frame';
import type { FrameOrigin } from '../../transfer/engine';
import type { PlannedFrame, TransmissionPlan } from '../../transfer/sender';
import { bytesEqual } from '../../utils/bytes';
import { LinkController, type AdaptEvent, type Preference, type TxConfig } from '../adaptive/linkController';
import { controlAirtimeMs, renderControl, renderDataWindow, renderProbe, concat, type ControlLink, type SessionIO } from './air';
import { AckStatus, bitmapMissing, ControlType, decodeControl, intersectCaps, type AckBody, type Capabilities, type ChannelReport, type ControlEnvelope } from './control';

export type SenderState = 'idle' | 'connecting' | 'sending' | 'awaitingAck' | 'complete' | 'paused' | 'interrupted' | 'cancelled' | 'failed';

export interface SenderSessionOptions {
  io: SessionIO;
  plan: TransmissionPlan;
  preference: Preference;
  caps: Capabilities;
  turnaroundMs?: number;
  amplitude?: number;
  fixed?: TxConfig;
  adaptive?: boolean;
  experimental256?: boolean;
  /** Calibration probe policy: auto = only when the payload is large enough to benefit. */
  probe?: 'auto' | 'always' | 'never';
  maxPollRetries?: number;
  onUpdate?: () => void;
}

export interface SenderStats {
  state: SenderState;
  statusText: string;
  packetCount: number;
  acked: number;
  ackedBytes: number;
  framesSent: number;
  retransmittedFrames: number;
  windows: number;
  timeouts: number;
  /** Time spent playing data windows / control messages (ms, measured from rendered audio). */
  dataTxMs: number;
  controlTxMs: number;
  /** Connection + calibration time: start → configuration chosen (ms). */
  setupMs: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  elapsedMs: number;
  /** Receiver-confirmed (ACKed) payload bits per second of elapsed session time. */
  ackedGoodputBps: number | null;
  etaMs: number | null;
  config: TxConfig | null;
  controlLink: ControlLink;
  receiverConfirmed: boolean;
  lastLink: ChannelReport | null;
  adaptations: AdaptEvent[];
  log: Array<{ t: number; message: string }>;
}

export class SenderSession {
  state: SenderState = 'idle';
  private readonly io: SessionIO;
  private readonly plan: TransmissionPlan;
  private readonly turnaround: number;
  private readonly amplitude: number;
  private seq = 0;
  private timer: number | null = null;
  private helloAttempts = 0;
  private controlLink: ControlLink = 'ofdm';
  private controller: LinkController | null = null;
  private config: TxConfig | null = null;
  private readonly acked: Uint8Array;
  private nextNew = 0;
  private confirmedMissing: number[] = [];
  private metaAcked = false;
  private lastPollSeq = -1;
  /** Data frames sent since the last processed ACK (the receiver's counters cover the same span). */
  private framesSinceAck = 0;
  private lastWindowHadRetx = false;
  private pollRetries = 0;
  private completionPolls = 0;
  private fullRestarts = 0;
  /** Target air time of the next data window (s): grows while delivery is clean, halves on loss. */
  private windowSec = 4;
  private paused = false;
  private stats = { framesSent: 0, retransmittedFrames: 0, windows: 0, timeouts: 0, dataTxMs: 0, controlTxMs: 0 };
  private startedAt: number | null = null;
  private setupDoneAt: number | null = null;
  private finishedAt: number | null = null;
  private receiverConfirmed = false;
  private lastLink: ChannelReport | null = null;
  private failure = '';
  private recentDownshift = false;
  readonly log: Array<{ t: number; message: string }> = [];

  constructor(private readonly opts: SenderSessionOptions) {
    this.io = opts.io;
    this.plan = opts.plan;
    this.turnaround = opts.turnaroundMs ?? 250;
    this.amplitude = opts.amplitude ?? 0.7;
    this.acked = new Uint8Array(opts.plan.meta.packetCount);
  }

  private note(message: string): void {
    this.log.push({ t: this.io.now(), message });
    if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
    this.opts.onUpdate?.();
  }

  private setTimer(ms: number, cb: () => void): void {
    this.clearTimer();
    this.timer = this.io.setTimer(ms, () => {
      this.timer = null;
      cb();
    });
  }

  private clearTimer(): void {
    if (this.timer !== null) this.io.clearTimer(this.timer);
    this.timer = null;
  }

  private async transmit(samples: Float32Array, kind: 'data' | 'control'): Promise<void> {
    const ms = (samples.length / 48000) * 1000;
    if (kind === 'data') this.stats.dataTxMs += ms;
    else this.stats.controlTxMs += ms;
    await this.io.transmit(samples);
  }

  private replyTimeoutMs(link: ControlLink): number {
    // Receiver turnaround + its reply's air time + decode latency/jitter allowance.
    return this.turnaround + controlAirtimeMs(link, 70) + 1500;
  }

  // ------------------------------------------------------------------ public API
  start(): void {
    if (this.state !== 'idle') return;
    this.startedAt = this.io.now();
    this.state = 'connecting';
    this.note(`Session ${this.plan.transferId.toString(16)}: ${this.plan.meta.packetCount} packets, preference ${this.opts.preference}`);
    void this.sendHello();
  }

  pause(): void {
    if (['complete', 'cancelled', 'failed'].includes(this.state)) return;
    this.paused = true;
    this.note('Pause requested — stopping after the current exchange');
    if (this.state === 'interrupted') this.state = 'paused';
  }

  resume(): void {
    if (this.state !== 'paused' && this.state !== 'interrupted') return;
    this.paused = false;
    this.pollRetries = 0;
    this.note('Resuming: asking the receiver what it already has');
    if (!this.config) {
      this.state = 'connecting';
      this.helloAttempts = 0;
      void this.sendHello();
    } else void this.sendStandalonePoll();
  }

  /** Stop silently (no CANCEL on air): used when a new session replaces this one. */
  dispose(): void {
    this.clearTimer();
    if (!['complete', 'failed', 'cancelled'].includes(this.state)) this.state = 'cancelled';
  }

  cancel(): void {
    if (['complete', 'cancelled', 'failed'].includes(this.state)) return;
    this.clearTimer();
    this.state = 'cancelled';
    this.finishedAt = this.io.now();
    this.note('Cancelled by user');
    const env: ControlEnvelope = { direction: 'toReceiver', epoch: 0, msg: { type: ControlType.Cancel, body: { reason: 1 } } };
    void this.transmit(renderControl(this.controlLink, this.plan.transferId, ++this.seq, env, this.amplitude), 'control');
  }

  // ------------------------------------------------------------------ connection
  private shouldProbe(): boolean {
    const p = this.opts.probe ?? 'auto';
    if (p !== 'auto') return p === 'always';
    // Calibrate only when the transfer is long enough to repay ~1 s of probing:
    // > ~4 s at a conservative 3 kbit/s.
    return this.plan.meta.fileSize > 1500 && !this.opts.fixed;
  }

  private async sendHello(): Promise<void> {
    if (this.state !== 'connecting') return;
    this.helloAttempts++;
    if (this.helloAttempts > 6) {
      this.fail('No answer from a receiver. Check that the other device is in Receive mode and close enough, then try again.');
      return;
    }
    this.controlLink = this.helloAttempts <= 2 ? 'ofdm' : this.helloAttempts <= 4 ? 'mfsk' : 'mfsk-robust';
    const probe = this.controlLink === 'ofdm' && this.shouldProbe();
    const probeAudio = probe ? renderProbe(this.plan.transferId, this.seq + 2, this.opts.caps.maxHz, this.amplitude, 0) : null;
    const env: ControlEnvelope = {
      direction: 'toReceiver',
      epoch: 0,
      msg: {
        type: ControlType.Hello,
        body: {
          caps: this.opts.caps,
          fileSize: this.plan.meta.originalSize,
          payloadSize: this.plan.meta.fileSize,
          packetCount: this.plan.meta.packetCount,
          probeMs: probeAudio ? Math.ceil((probeAudio.length / 48000) * 1000) : 0,
        },
      },
    };
    const hello = renderControl(this.controlLink, this.plan.transferId, ++this.seq, env, this.amplitude);
    if (probeAudio) this.seq++;
    this.note(`→ HELLO #${this.helloAttempts} via ${this.controlLink}${probeAudio ? ' + calibration probe' : ''}`);
    await this.transmit(probeAudio ? concat([hello, probeAudio]) : hello, 'control');
    if (this.state !== 'connecting') return;
    this.setTimer(this.replyTimeoutMs(this.controlLink), () => {
      this.note('No HELLO_ACK — retrying');
      void this.sendHello();
    });
  }

  // ------------------------------------------------------------------ inputs
  handleControl(frame: Frame, _origin: FrameOrigin): void {
    if (frame.transferId !== this.plan.transferId) return;
    const r = decodeControl(frame.payload);
    if (!r.ok || r.env.direction !== 'toSender') return; // malformed, or our own transmission
    const m = r.env.msg;
    if (m.type === ControlType.HelloAck && this.state === 'connecting') {
      this.clearTimer();
      const caps = intersectCaps(this.opts.caps, m.body.caps);
      if (this.plan.meta.originalSize > caps.maxFileSize) {
        this.fail(`The receiver accepts files up to ${caps.maxFileSize} bytes.`);
        return;
      }
      const report = m.body.probeReport ?? m.body.helloReport;
      this.lastLink = report;
      this.controller = new LinkController({
        preference: this.opts.preference,
        caps,
        adaptive: this.opts.adaptive,
        experimental256: this.opts.experimental256,
        fixed: this.opts.fixed,
      });
      // If OFDM HELLOs went unanswered and the handshake only worked over MFSK, that is
      // direct evidence OFDM does not reach the receiver: start data on V1 MFSK too.
      const rung = this.controlLink === 'mfsk' ? 3 : this.controlLink === 'mfsk-robust' ? 4 : 0;
      if (rung) this.note(`Handshake succeeded only over ${this.controlLink} — starting data on the V1 MFSK fallback`);
      this.config = this.controller.initial(report, rung);
      this.setupDoneAt = this.io.now();
      this.note(
        `Connected. ${m.body.probeReport ? 'Calibrated' : 'Using the HELLO measurement'}: ${report ? `${(report.loHz / 1000).toFixed(1)}–${(report.hiHz / 1000).toFixed(1)} kHz, SNR ${report.snrDb.toFixed(1)} dB, clock ${report.clockPpm.toFixed(0)} ppm` : 'no OFDM measurement (MFSK link)'}`,
      );
      if (m.body.received > 0) this.note(`Receiver already holds ${m.body.received} packets of this transfer — resuming`);
      this.state = 'sending';
      if (m.body.received > 0) void this.sendStandalonePoll();
      else this.setTimer(this.turnaround, () => void this.nextWindow());
    } else if (m.type === ControlType.Ack && this.state === 'awaitingAck' && m.body.inReplyTo === (this.lastPollSeq & 0xffff)) {
      this.clearTimer();
      this.pollRetries = 0;
      const cfg = this.config;
      if (cfg && cfg.kind === 'ofdm' && cfg.params.bitMap && r.env.epoch !== (cfg.epoch & 0xff) && m.body.bursts > 0) {
        this.note(`Receiver last decoded configuration epoch ${r.env.epoch} (current ${cfg.epoch & 0xff}) — its bursts are self-describing, so this only means the newest burst was not decoded`);
      }
      this.onAck(m.body);
    }
  }

  // ------------------------------------------------------------------ data
  /**
   * Frames per window, sized by air time rather than count: a faster configuration
   * sends more frames per feedback round trip, so turnaround overhead stays a small,
   * roughly constant fraction instead of eating the speed gain.
   */
  private windowFrames(): number {
    const cfg = this.config!;
    const frameBits = (this.plan.meta.packetSize + 60) * 8;
    const n = Math.floor((this.windowSec * cfg.infoRate) / frameBits);
    if (cfg.kind === 'ofdm') return Math.max(cfg.framesPerBurst, Math.min(64 * cfg.framesPerBurst, Math.round(n / cfg.framesPerBurst) * cfg.framesPerBurst));
    return Math.max(2, Math.min(32, n));
  }

  private async nextWindow(): Promise<void> {
    if (this.state !== 'sending' && this.state !== 'awaitingAck') return;
    if (this.paused) {
      this.state = 'paused';
      this.note('Transfer paused');
      return;
    }
    let cap = this.windowFrames();
    // Absorb a small remainder instead of paying a whole extra round trip for it.
    const outstanding = this.plan.meta.packetCount - this.nextNew + this.confirmedMissing.length + (this.metaAcked ? 0 : 1);
    if (outstanding <= Math.ceil(cap * 1.5)) cap = Math.max(cap, outstanding);
    const frames: PlannedFrame[] = [];
    if (!this.metaAcked) frames.push({ type: 'meta', seq: 0 });
    let retx = 0;
    for (const s of this.confirmedMissing) {
      if (frames.length >= cap) break;
      if (!this.acked[s]) {
        frames.push({ type: 'data', seq: s });
        retx++;
      }
    }
    this.confirmedMissing = this.confirmedMissing.filter((s) => !frames.some((f) => f.type === 'data' && f.seq === s));
    while (frames.length < cap && this.nextNew < this.plan.meta.packetCount) frames.push({ type: 'data', seq: this.nextNew++ });
    this.stats.windows++;
    this.stats.framesSent += frames.length;
    this.stats.retransmittedFrames += retx;
    this.framesSinceAck += frames.length;
    this.lastWindowHadRetx = retx > 0;
    const poll: ControlEnvelope = {
      direction: 'toReceiver',
      epoch: this.config!.epoch & 0xff,
      msg: { type: ControlType.Poll, body: { sentUpTo: this.nextNew, packetCount: this.plan.meta.packetCount, framesSent: frames.length, final: this.nextNew >= this.plan.meta.packetCount } },
    };
    this.lastPollSeq = ++this.seq;
    const audio = renderDataWindow(this.config!, this.plan, frames, poll, this.lastPollSeq, this.amplitude);
    this.state = 'sending';
    this.note(`→ window ${this.stats.windows}: ${frames.length} frames${retx ? ` (${retx} retransmitted)` : ''} + POLL, ${this.config!.label}`);
    await this.transmit(audio, 'data');
    if (this.state !== 'sending') return;
    this.state = 'awaitingAck';
    // The POLL rides in the data configuration; the reply comes on the control link.
    this.setTimer(this.replyTimeoutMs(this.config!.kind === 'mfsk' ? 'mfsk' : 'ofdm'), () => this.onAckTimeout());
  }

  private async sendStandalonePoll(): Promise<void> {
    const link: ControlLink = this.pollRetries <= 2 ? 'ofdm' : 'mfsk';
    this.controlLink = link;
    const poll: ControlEnvelope = {
      direction: 'toReceiver',
      epoch: (this.config?.epoch ?? 0) & 0xff,
      msg: { type: ControlType.Poll, body: { sentUpTo: this.nextNew, packetCount: this.plan.meta.packetCount, framesSent: 0, final: this.nextNew >= this.plan.meta.packetCount } },
    };
    this.lastPollSeq = ++this.seq;
    this.state = 'sending';
    this.note(`→ POLL (status request) via ${link}`);
    await this.transmit(renderControl(link, this.plan.transferId, this.lastPollSeq, poll, this.amplitude), 'control');
    if (this.state !== 'sending') return;
    this.state = 'awaitingAck';
    this.setTimer(this.replyTimeoutMs(link), () => this.onAckTimeout());
  }

  private onAckTimeout(): void {
    if (this.state !== 'awaitingAck') return;
    this.stats.timeouts++;
    this.pollRetries++;
    const max = this.opts.maxPollRetries ?? 6;
    if (this.pollRetries > max) {
      this.state = 'interrupted';
      this.note(`Connection interrupted: no feedback after ${max} attempts. Packets already confirmed are kept; press Resume to continue.`);
      return;
    }
    this.note(`No ACK (attempt ${this.pollRetries}/${max}) — re-sending POLL`);
    void this.sendStandalonePoll();
  }

  private onAck(b: AckBody): void {
    if (b.link) this.lastLink = b.link;
    if (b.status === AckStatus.Complete) {
      if (b.shaPrefix && bytesEqual(b.shaPrefix, this.plan.meta.sha256.subarray(0, 8))) {
        this.acked.fill(1);
        this.state = 'complete';
        this.receiverConfirmed = true;
        this.finishedAt = this.io.now();
        this.note('Receiver confirmed: file reconstructed and SHA-256 verified');
        return;
      }
      this.note('Receiver reported completion with a different SHA-256 prefix — ignoring');
    }
    if (b.status === AckStatus.Failed) {
      this.fullRestarts++;
      if (this.fullRestarts > 2) {
        this.fail('Receiver verification failed repeatedly.');
        return;
      }
      this.note('Receiver discarded the assembled file (verification failed) — resending everything');
      this.acked.fill(0);
      this.nextNew = 0;
      this.confirmedMissing = [];
    }
    this.metaAcked = b.status !== AckStatus.NeedMeta;
    for (let i = 0; i < Math.min(b.base, this.acked.length); i++) this.acked[i] = 1;
    const missing = new Set(bitmapMissing(b.base, b.bitmapBits, b.bitmap));
    for (let i = b.base; i < Math.min(b.base + b.bitmapBits, this.acked.length); i++) this.acked[i] = missing.has(i) ? 0 : 1;
    this.confirmedMissing = [...missing].filter((s) => s < this.nextNew).sort((x, y) => x - y);
    const ackedCount = this.acked.reduce((a, v) => a + v, 0);
    // Link adaptation from this window's delivery statistics.
    if (this.controller && this.framesSinceAck > 0) {
      const before = this.config!;
      const sent = this.framesSinceAck;
      this.config = this.controller.onFeedback({ sent, ok: Math.min(sent, b.framesOk), bad: b.framesBad, link: b.link });
      const loss = 1 - Math.min(sent, b.framesOk) / sent;
      this.recentDownshift = this.config.infoRate < before.infoRate;
      if (loss <= 0) this.windowSec = Math.min(15, this.windowSec * 1.5);
      else if (loss > 0.1) this.windowSec = Math.max(1.5, this.windowSec / 2);
    }
    this.framesSinceAck = 0;
    this.note(`← ACK: ${ackedCount}/${this.acked.length} confirmed, ${missing.size} reported missing, ${b.framesOk} ok / ${b.framesBad} bad frames`);
    if (ackedCount === this.acked.length && this.metaAcked) {
      this.completionPolls++;
      if (this.completionPolls > 5) {
        this.state = 'interrupted';
        this.note('All packets confirmed but the receiver has not reported verification — press Resume to ask again');
        return;
      }
      this.state = 'sending';
      this.setTimer(this.turnaround + 300, () => void this.sendStandalonePoll());
      return;
    }
    this.state = 'sending';
    this.setTimer(this.turnaround, () => void this.nextWindow());
  }

  private fail(reason: string): void {
    this.clearTimer();
    this.state = 'failed';
    this.failure = reason;
    this.finishedAt = this.io.now();
    this.note(`Transfer failed: ${reason}`);
  }

  // ------------------------------------------------------------------ status
  private statusText(): string {
    switch (this.state) {
      case 'idle':
        return 'Ready';
      case 'connecting':
        return this.helloAttempts > 1 ? `Looking for receiver (attempt ${this.helloAttempts})…` : 'Looking for receiver…';
      case 'sending':
      case 'awaitingAck': {
        const all = this.acked.every((v) => v === 1);
        if (all) return 'Receiver is verifying the file…';
        if (this.pollRetries > 0) return 'Connection weak — re-establishing…';
        if (this.recentDownshift) return 'Adjusting transmission speed…';
        if (this.lastWindowHadRetx) return 'Recovering missing data…';
        return this.state === 'awaitingAck' ? 'Waiting for receiver feedback…' : 'Sending file…';
      }
      case 'complete':
        return 'Transfer complete — receiver confirmed the SHA-256 match';
      case 'paused':
        return 'Transfer paused';
      case 'interrupted':
        return 'Connection interrupted — progress kept, press Resume';
      case 'cancelled':
        return 'Transfer cancelled';
      case 'failed':
        return `Transfer failed: ${this.failure}`;
    }
  }

  snapshot(): SenderStats {
    const now = this.io.now();
    const acked = this.acked.reduce((a, v) => a + v, 0);
    const size = this.plan.meta.packetSize;
    const ackedBytes = Math.min(this.plan.meta.fileSize, acked * size);
    const elapsed = this.startedAt === null ? 0 : (this.finishedAt ?? now) - this.startedAt;
    const goodput = elapsed > 1000 && ackedBytes > 0 ? (ackedBytes * 8) / (elapsed / 1000) : null;
    const remainingBytes = this.plan.meta.fileSize - ackedBytes;
    return {
      state: this.state,
      statusText: this.statusText(),
      packetCount: this.acked.length,
      acked,
      ackedBytes,
      ...this.stats,
      setupMs: this.setupDoneAt !== null && this.startedAt !== null ? this.setupDoneAt - this.startedAt : null,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      elapsedMs: elapsed,
      ackedGoodputBps: goodput,
      etaMs: goodput && remainingBytes > 0 && this.state !== 'complete' ? ((remainingBytes * 8) / goodput) * 1000 : null,
      config: this.config,
      controlLink: this.controlLink,
      receiverConfirmed: this.receiverConfirmed,
      lastLink: this.lastLink,
      adaptations: this.controller?.events ?? [],
      log: this.log,
    };
  }
}

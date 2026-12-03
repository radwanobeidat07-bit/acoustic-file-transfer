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
 * V3.1 strategies (src/protocol/adaptive/strategy.ts): 'fast' and 'light' skip the
 * handshake and start with a data window whose POLL makes the receiver join the
 * session; if no answer comes back they escalate to the 'full' handshake above, which
 * resumes from what the receiver already holds.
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
import { selectStrategy, type LinkCache, type Strategy, type StrategyChoice, type StrategyEstimate } from '../adaptive/strategy';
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
  /** V3.1 internal strategy: 'auto' lets the selector decide (default). */
  strategy?: StrategyChoice;
  /** Link knowledge from a recent receiver-confirmed session (fast-path reuse). */
  cache?: LinkCache | null;
  /** Wall clock (ms since epoch) for cache age; defaults to Date.now. */
  wallClock?: () => number;
  /**
   * Protocol timing: 'v3.1' (default) or 'v3.0', which reproduces the original V3
   * behaviour exactly (always the full handshake, 250 ms sender-side waits, 1.5 s reply
   * slack, equal-length burst grouping, full ACK on completion) — kept for regression
   * benchmarking and as a reference.
   */
  timing?: Timing;
  onUpdate?: () => void;
}

/**
 * Protocol behaviour profiles, kept side by side for regression benchmarking:
 *  - 'v3.0' original V3 (always handshake, 250 ms waits, equal-length bursts, full ACK)
 *  - 'v3.1' V3.1 as released (fast/light starts, 120 ms turnaround, no reverse-link recovery)
 *  - 'v3.2' default: V3.1 + reverse-link recovery (robust MFSK replies after an unanswered
 *    request, status query before re-handshaking, sticky control link), 250 ms turnaround,
 *    Speed starts on the V2 High Speed configuration.
 */
export type Timing = 'v3.0' | 'v3.1' | 'v3.2';

/** One timestamped protocol event (monotonic ms of this device; not comparable across devices). */
export interface TimelineEvent {
  t: number;
  side: 'sender' | 'receiver';
  event: string;
  transferId: number;
  strategy?: string | null;
  link?: string;
  /** Acoustic air time of the transmission (ms, from the rendered samples). */
  airMs?: number;
  bytes?: number;
  frames?: number;
  attempt?: number;
  timeoutMs?: number;
  reason?: string;
}

/** Where the time of a session went (ms). The sender's own air time is measured from rendered audio. */
export interface SenderTiming {
  /** Start → first sample handed to the speaker. */
  firstAudioMs: number | null;
  /** Start → configuration chosen (handshake + calibration for 'full'; ~0 for fast/light). */
  setupMs: number | null;
  handshakeTxMs: number;
  probeTxMs: number;
  /** Data-window air time, of which retransmissions. */
  dataTxMs: number;
  retxTxMs: number;
  /** Standalone control messages (HELLO, status POLLs, CANCEL). */
  controlTxMs: number;
  /** Time not spent transmitting: turnarounds, receiver replies, decode latency, timeouts. */
  waitMs: number;
  /** Start → end of the sender's last data-window playback ("sender playback complete"). */
  lastDataEndMs: number | null;
  /** Start → receiver confirmation decoded ("sender-confirmed completion"). */
  confirmedMs: number | null;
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
  strategy: Strategy | null;
  strategyReason: string;
  strategyEstimates: StrategyEstimate[];
  /** True when a handshake-free start had to fall back to the full handshake. */
  escalated: boolean;
  /** The starting configuration came from the link cache (a recent confirmed session). */
  cacheUsed: boolean;
  timing: SenderTiming;
  /** Link knowledge to cache after a receiver-confirmed session (null otherwise). */
  cacheCandidate: LinkCache | null;
  timeline: TimelineEvent[];
  /** V3.2: the receiver was asked to reply on MFSK because an OFDM reply went unheard. */
  robustReplies: boolean;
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
  private tm = { handshakeTxMs: 0, probeTxMs: 0, retxTxMs: 0, firstAudioAt: null as number | null, lastDataEndAt: null as number | null };
  private strategy: Strategy | null = null;
  private strategyReason = '';
  private strategyEstimates: StrategyEstimate[] = [];
  private escalated = false;
  private cacheUsed = false;
  private everAcked = false;
  /** The special-sized first window of a fast/light start has not been acknowledged yet. */
  private firstWindowPending = false;
  /** Seq of the last POLL whose answer has been processed (guards against late playback callbacks). */
  private answeredPoll = -1;
  /** Timeout extensions granted for the current wait because a reply was heard starting. */
  private extensions = 0;
  private readonly legacy: boolean;
  /** V3.2 reverse-link recovery enabled. */
  private readonly v32: boolean;
  /** A request went unanswered: the receiver's (OFDM) replies may not reach us — ask for robust replies. */
  private reverseSuspect = false;
  private statusQueried = false;
  readonly timeline: TimelineEvent[] = [];
  private readonly postReplyGap: number;
  private readonly replySlack: number;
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
    // V3.1: 120 ms (the POLL is the last thing in a window, so the line is already quiet).
    this.turnaround = opts.turnaroundMs ?? (opts.timing === 'v3.1' ? 120 : 250);
    this.amplitude = opts.amplitude ?? 0.7;
    this.acked = new Uint8Array(opts.plan.meta.packetCount);
    this.legacy = opts.timing === 'v3.0';
    this.v32 = !this.legacy && opts.timing !== 'v3.1';
    // V3.0 waited a full turnaround before every transmission that followed a reply. The
    // reply has already ended when we decode it, so V3.1 only leaves a short guard.
    // V3.2: 150 ms — the receiver has just played its reply; give its input path (and any
    // echo suppression the browser applies despite our request) time to settle.
    this.postReplyGap = this.legacy ? this.turnaround : this.v32 ? 150 : 40;
    // 1.0 s: must cover the *start* of the reply under large device latency (the
    // preamble-triggered extension, handleSync, then protects a reply in progress). 0.7 s
    // was tried and failed the 400 ms + 500 ms latency test.
    this.replySlack = this.legacy ? 1500 : 1000;
    // Last session needed robust replies (receiver's OFDM did not reach us): start that way.
    if (this.v32 && opts.cache?.robustReplies && opts.cache.at > (opts.wallClock ?? Date.now)() - 15 * 60 * 1000) this.reverseSuspect = true;
  }

  private note(message: string): void {
    this.log.push({ t: this.io.now(), message });
    if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
    this.opts.onUpdate?.();
  }

  private ev(event: string, f: Partial<TimelineEvent> = {}): void {
    this.timeline.push({ t: this.io.now() - (this.startedAt ?? this.io.now()), side: 'sender', event, transferId: this.plan.transferId, strategy: this.strategy, ...f });
    if (this.timeline.length > 500) this.timeline.splice(0, this.timeline.length - 500);
  }

  private setTimer(ms: number, cb: () => void): void {
    this.clearTimer();
    this.extensions = 0;
    this.timer = this.io.setTimer(ms, () => {
      this.timer = null;
      cb();
    });
  }

  private clearTimer(): void {
    if (this.timer !== null) this.io.clearTimer(this.timer);
    this.timer = null;
  }

  private async transmit(samples: Float32Array, kind: 'data' | 'control' | 'handshake', what: string = kind, link?: string, frames?: number): Promise<void> {
    const ms = (samples.length / 48000) * 1000;
    this.ev('tx-start', { reason: what, link, airMs: ms, frames });
    if (kind === 'data') this.stats.dataTxMs += ms;
    else this.stats.controlTxMs += ms;
    if (kind === 'handshake') this.tm.handshakeTxMs += ms;
    this.tm.firstAudioAt ??= this.io.now();
    await this.io.transmit(samples);
    this.ev('tx-end', { reason: what, link, airMs: ms });
    if (kind === 'data') this.tm.lastDataEndAt = this.io.now();
  }

  private replyTimeoutMs(link: ControlLink): number {
    // Receiver turnaround + its reply's air time + decode latency/jitter allowance. After an
    // unanswered request (V3.2) the receiver answers on V1 MFSK: allow for its air time.
    const replyLink: ControlLink = this.v32 && this.reverseSuspect && link === 'ofdm' ? 'mfsk' : link;
    return this.turnaround + controlAirtimeMs(replyLink, 70) + this.replySlack;
  }

  /** Arm the reply timer and record it. */
  private armReplyTimer(link: ControlLink, waitingFor: string, cb: () => void): void {
    const ms = this.replyTimeoutMs(link);
    this.ev('wait', { reason: waitingFor, link, timeoutMs: ms });
    this.waitHandler = () => {
      this.ev('timeout', { reason: waitingFor });
      if (this.v32 && !this.reverseSuspect) {
        this.reverseSuspect = true;
        this.note('Reply not heard — asking the receiver to answer on the robust V1 MFSK control link from now on');
      }
      cb();
    };
    this.setTimer(ms, this.waitHandler);
  }

  /** Timeout handler of the reply currently awaited (shared by timeout extensions). */
  private waitHandler: (() => void) | null = null;

  /**
   * Whether replies may arrive on a V1 MFSK control link (the host enables its MFSK
   * detectors only then; OFDM is always decoded). V3.0 timing keeps them always on.
   */
  get listensForMfsk(): boolean {
    if (this.legacy) return true;
    return this.controlLink !== 'ofdm' || this.config?.kind === 'mfsk' || this.reverseSuspect;
  }

  // ------------------------------------------------------------------ public API
  start(): void {
    if (this.state !== 'idle') return;
    this.startedAt = this.io.now();
    this.state = 'connecting';
    this.note(`Session ${this.plan.transferId.toString(16)}: ${this.plan.meta.packetCount} packets, preference ${this.opts.preference}`);
    if (this.legacy) {
      this.strategy = 'full';
      this.strategyReason = 'V3.0 timing profile (always the full handshake)';
      void this.sendHello();
      return;
    }
    const d = selectStrategy(
      {
        preference: this.opts.preference,
        payloadBytes: this.plan.meta.fileSize,
        packetCount: this.plan.meta.packetCount,
        packetSize: this.plan.meta.packetSize,
        caps: this.opts.caps,
        cache: this.opts.cache,
        nowMs: (this.opts.wallClock ?? Date.now)(),
        turnaroundMs: this.turnaround,
        fixed: this.opts.fixed,
        speedHighSpeedStart: this.v32,
      },
      this.opts.strategy ?? 'auto',
    );
    this.strategy = d.strategy;
    this.strategyReason = d.reason;
    this.strategyEstimates = d.estimates;
    this.cacheUsed = d.usedCache;
    this.note(`Strategy: ${d.strategy} — ${d.reason}`);
    this.ev('strategy', { reason: d.reason, link: d.start?.label });
    if (d.strategy === 'full' || !d.start) {
      void this.sendHello();
      return;
    }
    // Handshake-free start. Capabilities are assumed to be this build's own (a receiver
    // that answers a V3 POLL is a V3 build); the fixed starting configurations use only
    // V2 features, so even a V2-only receiver decodes the data.
    this.controller = new LinkController({
      preference: this.opts.preference,
      caps: this.opts.caps,
      adaptive: this.opts.adaptive,
      experimental256: this.opts.experimental256,
      fixed: this.opts.fixed,
    });
    this.config = this.controller.startFrom(d.start, d.usedCache ? 'reused from a recent confirmed session' : d.strategy === 'fast' ? 'fast path, predefined configuration' : 'lightweight start, calibrating from the data bursts');
    this.setupDoneAt = this.io.now();
    this.windowSec = d.firstWindowSec;
    this.firstWindowPending = true;
    this.state = 'sending';
    void this.nextWindow();
  }

  /** A handshake-free start got no answer at all: fall back to the full handshake (keeps progress). */
  private escalate(why: string): void {
    this.escalated = true;
    this.note(`${why} — escalating to the full adaptive handshake (the receiver keeps what it already has)`);
    this.ev('escalate', { reason: why });
    this.strategy = 'full';
    this.config = null;
    this.controller = null;
    this.windowSec = 4;
    this.firstWindowPending = false;
    this.framesSinceAck = 0;
    this.metaAcked = false;
    this.state = 'connecting';
    this.helloAttempts = 0;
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
    if (probeAudio) this.tm.probeTxMs += (probeAudio.length / 48000) * 1000;
    await this.transmit(probeAudio ? concat([hello, probeAudio]) : hello, 'handshake', probeAudio ? 'HELLO+probe' : 'HELLO', this.controlLink);
    if (this.state !== 'connecting') return;
    this.armReplyTimer(this.controlLink, 'HELLO_ACK', () => {
      this.note('No HELLO_ACK — retrying');
      void this.sendHello();
    });
  }

  /**
   * The host's decoder detected a preamble. While waiting for an answer this means a
   * reply is (probably) arriving: make sure the timeout leaves room for it to finish and
   * be decoded, instead of retrying over it. This lets the fixed timeout stay short yet
   * tolerate large device latencies (Bluetooth, slow phones). At most 2 extensions per
   * wait, so noise that triggers false detections cannot stall the session.
   */
  handleSync(link: 'ofdm' | 'mfsk'): void {
    if (this.legacy || this.timer === null || this.extensions >= 2) return;
    if (this.state !== 'awaitingAck' && this.state !== 'connecting') return;
    const granted = this.extensions + 1;
    const cb = this.waitHandler;
    if (!cb) return;
    this.ev('wait-extended', { reason: `reply preamble heard (${link})` });
    const replyLink: ControlLink = link === 'ofdm' ? 'ofdm' : this.controlLink === 'mfsk-robust' ? 'mfsk-robust' : 'mfsk';
    this.setTimer(controlAirtimeMs(replyLink, 70) + 800, cb);
    this.extensions = granted;
  }

  // ------------------------------------------------------------------ inputs
  handleControl(frame: Frame, _origin: FrameOrigin): void {
    if (frame.transferId !== this.plan.transferId) return;
    const r = decodeControl(frame.payload);
    if (!r.ok || r.env.direction !== 'toSender') return; // malformed, or our own transmission
    const m = r.env.msg;
    this.ev('rx', { reason: ['', 'HELLO', 'HELLO_ACK', '', 'POLL', 'ACK', 'CANCEL', 'PROBE', 'DONE'][m.type] ?? String(m.type), link: _origin.kind === 'ofdm' ? 'ofdm' : `mfsk(${_origin.profileId})` });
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
      if (this.escalated && rung === 0 && this.windowSec > 4) this.windowSec = 4;
      this.setupDoneAt = this.io.now();
      this.note(
        `Connected. ${m.body.probeReport ? 'Calibrated' : 'Using the HELLO measurement'}: ${report ? `${(report.loHz / 1000).toFixed(1)}–${(report.hiHz / 1000).toFixed(1)} kHz, SNR ${report.snrDb.toFixed(1)} dB, clock ${report.clockPpm.toFixed(0)} ppm` : 'no OFDM measurement (MFSK link)'}`,
      );
      if (m.body.received > 0) this.note(`Receiver already holds ${m.body.received} packets of this transfer — resuming`);
      this.state = 'sending';
      if (m.body.received > 0) void this.sendStandalonePoll();
      else this.setTimer(this.postReplyGap, () => void this.nextWindow());
    } else if (m.type === ControlType.Done && this.pollOutstanding() && m.body.inReplyTo === (this.lastPollSeq & 0xffff)) {
      this.clearTimer();
      this.answeredPoll = this.lastPollSeq;
      if (bytesEqual(m.body.shaPrefix, this.plan.meta.sha256.subarray(0, 8))) this.complete();
      else this.note('Receiver reported completion with a different SHA-256 prefix — ignoring');
    } else if (m.type === ControlType.Ack && this.pollOutstanding() && m.body.inReplyTo === (this.lastPollSeq & 0xffff)) {
      this.clearTimer();
      this.answeredPoll = this.lastPollSeq;
      this.everAcked = true;
      this.pollRetries = 0;
      const cfg = this.config;
      if (cfg && cfg.kind === 'ofdm' && cfg.params.bitMap && r.env.epoch !== (cfg.epoch & 0xff) && m.body.bursts > 0) {
        this.note(`Receiver last decoded configuration epoch ${r.env.epoch} (current ${cfg.epoch & 0xff}) — its bursts are self-describing, so this only means the newest burst was not decoded`);
      }
      this.onAck(m.body);
    }
  }

  /**
   * A POLL is outstanding from the moment it is rendered: with a short receiver
   * turnaround the answer can be decoded before our own playback-ended callback arrives,
   * so answers are accepted in 'sending' as well as 'awaitingAck' (V3.0: awaitingAck only).
   */
  private pollOutstanding(): boolean {
    if (this.lastPollSeq < 0 || this.answeredPoll === this.lastPollSeq) return false;
    return this.state === 'awaitingAck' || (!this.legacy && this.state === 'sending');
  }

  private pollBody(framesSent: number) {
    return {
      sentUpTo: this.nextNew,
      packetCount: this.plan.meta.packetCount,
      framesSent,
      final: this.nextNew >= this.plan.meta.packetCount,
      compactDone: !this.legacy,
      replyRobust: this.v32 && this.reverseSuspect,
    };
  }

  /** After our transmission ended: wait for the answer unless it has already arrived. */
  private afterPollSent(pollSeq: number, link: ControlLink): void {
    if (this.lastPollSeq !== pollSeq || this.answeredPoll === pollSeq) return;
    if (this.state !== 'sending') return;
    this.state = 'awaitingAck';
    this.armReplyTimer(link, 'ACK/DONE', () => this.onAckTimeout());
  }

  private complete(): void {
    this.acked.fill(1);
    this.state = 'complete';
    this.receiverConfirmed = true;
    this.finishedAt = this.io.now();
    this.note('Receiver confirmed: file reconstructed and SHA-256 verified');
    this.ev('complete');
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
    // Lightweight start: a deliberately short first window (it is the calibration).
    if (this.strategy === 'light' && !this.everAcked && !this.escalated) return Math.max(2, Math.min(n, cfg.kind === 'ofdm' ? cfg.framesPerBurst : 32));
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
      msg: { type: ControlType.Poll, body: this.pollBody(frames.length) },
    };
    const pollSeq = (this.lastPollSeq = ++this.seq);
    const audio = renderDataWindow(this.config!, this.plan, frames, poll, pollSeq, this.amplitude, this.legacy ? 'equal' : 'optimal');
    this.state = 'sending';
    this.note(`→ window ${this.stats.windows}: ${frames.length} frames${retx ? ` (${retx} retransmitted)` : ''} + POLL, ${this.config!.label}`);
    if (retx) this.tm.retxTxMs += ((audio.length / 48000) * 1000 * retx) / frames.length;
    const link: ControlLink = this.config!.kind === 'mfsk' ? 'mfsk' : 'ofdm';
    await this.transmit(audio, 'data', `window ${this.stats.windows}`, this.config!.label, frames.length);
    // The POLL rides in the data configuration; the reply comes on the control link.
    this.afterPollSent(pollSeq, link);
  }

  private async sendStandalonePoll(): Promise<void> {
    // V3.2: once the handshake only worked over MFSK, stay on it (V3.1 went back to OFDM
    // for up to three more attempts, ~2.3 s each, on a link already known not to work).
    const sticky = this.v32 && this.controlLink !== 'ofdm';
    const link: ControlLink = sticky ? this.controlLink : this.pollRetries <= 2 ? 'ofdm' : 'mfsk';
    this.controlLink = link;
    const poll: ControlEnvelope = {
      direction: 'toReceiver',
      epoch: (this.config?.epoch ?? 0) & 0xff,
      msg: { type: ControlType.Poll, body: this.pollBody(0) },
    };
    const pollSeq = (this.lastPollSeq = ++this.seq);
    this.state = 'sending';
    this.note(`→ POLL (status request) via ${link}`);
    await this.transmit(renderControl(link, this.plan.transferId, pollSeq, poll, this.amplitude), 'control', 'status POLL', link);
    this.afterPollSent(pollSeq, link);
  }

  private onAckTimeout(): void {
    if (this.state !== 'awaitingAck') return;
    this.stats.timeouts++;
    if (!this.everAcked && (this.strategy === 'fast' || this.strategy === 'light') && !this.escalated) {
      if (this.v32 && !this.statusQueried) {
        // The file has most likely arrived and only the answer was lost: ask for status
        // (short OFDM POLL, robust MFSK reply) instead of restarting with a handshake.
        this.statusQueried = true;
        this.note('No answer to the first window — asking the receiver for its status (robust reply)');
        this.ev('status-query', { reason: 'first window unanswered' });
        void this.sendStandalonePoll();
        return;
      }
      this.escalate('No answer to the first window');
      return;
    }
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
        this.complete();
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
    // The first window of a fast/light start was sized to the whole payload / ~3 s;
    // from here on windows follow the normal air-time schedule.
    if (this.firstWindowPending) {
      this.firstWindowPending = false;
      this.windowSec = 4;
    }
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
      this.setTimer(this.legacy ? this.turnaround + 300 : 300, () => void this.sendStandalonePoll());
      return;
    }
    this.state = 'sending';
    this.setTimer(this.postReplyGap, () => void this.nextWindow());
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
    const rel = (t: number | null) => (t === null || this.startedAt === null ? null : t - this.startedAt);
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
      strategy: this.strategy,
      strategyReason: this.strategyReason,
      strategyEstimates: this.strategyEstimates,
      escalated: this.escalated,
      cacheUsed: this.cacheUsed,
      timing: {
        firstAudioMs: rel(this.tm.firstAudioAt),
        setupMs: rel(this.setupDoneAt),
        handshakeTxMs: this.tm.handshakeTxMs,
        probeTxMs: this.tm.probeTxMs,
        dataTxMs: this.stats.dataTxMs,
        retxTxMs: this.tm.retxTxMs,
        controlTxMs: this.stats.controlTxMs - this.tm.handshakeTxMs,
        waitMs: Math.max(0, elapsed - this.stats.dataTxMs - this.stats.controlTxMs),
        lastDataEndMs: rel(this.tm.lastDataEndAt),
        confirmedMs: this.receiverConfirmed ? rel(this.finishedAt) : null,
      },
      timeline: this.timeline,
      robustReplies: this.reverseSuspect,
      cacheCandidate:
        this.receiverConfirmed && this.config?.kind === 'ofdm' && !this.opts.fixed
          ? { at: (this.opts.wallClock ?? Date.now)(), params: this.config.params, infoRate: this.config.infoRate, report: this.lastLink, robustReplies: this.reverseSuspect }
          : null,
      log: this.log,
    };
  }
}

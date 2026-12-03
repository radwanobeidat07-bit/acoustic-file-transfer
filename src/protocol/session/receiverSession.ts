/**
 * V3 receiver-side session state machine (half-duplex responder).
 *
 * Discipline: the receiver NEVER transmits unsolicited. It answers a HELLO with a
 * HELLO_ACK and each POLL with an ACK, after a turnaround delay, on the same kind of
 * control link the request arrived on ("reply in kind"). Because the sender alone drives
 * the conversation, the two devices cannot deadlock or talk over each other except when
 * a sender timeout coincides with a late reply, which bounded retries absorb.
 *
 *   listening ──HELLO──► connected / measuring(probe) ──reply──► receiving
 *   receiving ──POLL──► (await verification) ──ACK──► receiving | complete
 *   any ──CANCEL──► cancelled
 */
import type { OfdmBurstInfo } from '../../modem/ofdm/ofdmDemodulator';
import type { Frame } from '../frame';
import type { FrameOrigin } from '../../transfer/engine';
import type { ReceiverEvent, TransferReceiver } from '../../transfer/receiver';
import { renderControl, type ControlLink, type SessionIO } from './air';
import { AckStatus, buildBitmap, ControlType, controlTypeName, decodeControl, encodeControl, type Capabilities, type ChannelReport, type ControlEnvelope, type PollBody } from './control';
import { reportFromBurst } from './links';
import type { TimelineEvent, Timing } from './senderSession';

export type ReceiverSessionState = 'listening' | 'connected' | 'measuring' | 'receiving' | 'replying' | 'complete' | 'cancelled';

export interface SessionLogEntry {
  t: number;
  message: string;
}

export interface ReceiverSessionOptions {
  io: SessionIO;
  receiver: TransferReceiver;
  caps: Capabilities;
  turnaroundMs?: number;
  amplitude?: number;
  /** Protocol profile (see Timing in senderSession.ts). */
  timing?: Timing;
  /**
   * V4 connected mode: answer only transfers the user accepted (default: every transfer,
   * as in direct mode). Also keeps a device from answering its own POLLs heard as echo.
   */
  accept?: (transferId: number) => boolean;
  onUpdate?: () => void;
}

/** Statistics gathered for a transfer before its POLL/HELLO made us join it (V3.1 fast/light starts). */
interface PreJoin {
  id: number;
  ok: number;
  bad: number;
  bursts: number;
  link: ChannelReport | null;
  epoch: number;
}

export interface ReceiverSessionSnapshot {
  state: ReceiverSessionState;
  transferId: number | null;
  replyLink: ControlLink;
  repliesSent: number;
  controlTxMs: number;
  lastReport: ChannelReport | null;
  probeMeasured: boolean;
  log: SessionLogEntry[];
  timeline: TimelineEvent[];
  robustReplies: boolean;
}

function linkOf(origin: FrameOrigin): ControlLink {
  if (origin.kind === 'ofdm') return 'ofdm';
  return origin.profileId === 1 ? 'mfsk-robust' : 'mfsk';
}

export class ReceiverSession {
  state: ReceiverSessionState = 'listening';
  transferId: number | null = null;
  private replyLink: ControlLink = 'ofdm';
  private seq = 0;
  private helloReport: ChannelReport | null = null;
  private probeReport: ChannelReport | null = null;
  private probeTimer: number | null = null;
  private okSince = 0;
  private badSince = 0;
  private burstsSince = 0;
  private lastLink: ChannelReport | null = null;
  /** Configuration epoch carried by the last data burst decoded (echoed in ACKs). */
  private lastEpoch = 0;
  private lastAnswered = new Map<string, number>();
  private repliesSent = 0;
  private controlTxMs = 0;
  private busy = false;
  private pre: PreJoin | null = null;
  private readonly legacy: boolean;
  private readonly v32: boolean;
  /** V3.2: our replies evidently do not reach the sender over OFDM — answer on MFSK (sticky per transfer). */
  private robustReplies = false;
  /** Last request answered in this transfer (type + POLL sentUpTo) — a repeat means our answer was not heard. */
  private lastRequest: string | null = null;
  readonly timeline: TimelineEvent[] = [];
  readonly log: SessionLogEntry[] = [];
  private readonly turnaround: number;
  private readonly amplitude: number;

  constructor(private readonly opts: ReceiverSessionOptions) {
    // V3.1: 120 ms (the POLL is the last thing in a window, so the line is already quiet).
    this.turnaround = opts.turnaroundMs ?? (opts.timing === 'v3.1' ? 120 : 250);
    this.amplitude = opts.amplitude ?? 0.7;
    this.legacy = opts.timing === 'v3.0';
    this.v32 = !this.legacy && opts.timing !== 'v3.1';
  }

  private ev(event: string, f: Partial<TimelineEvent> = {}): void {
    this.timeline.push({ t: this.opts.io.now(), side: 'receiver', event, transferId: this.transferId ?? 0, ...f });
    if (this.timeline.length > 500) this.timeline.splice(0, this.timeline.length - 500);
  }

  /**
   * V3.2 reply-link choice: in kind, unless the sender asked for robust replies or repeated
   * a request we already answered (it did not hear us) — then V1 MFSK for the rest of the transfer.
   */
  private chooseReplyLink(origin: FrameOrigin, request: string, robustFlag: boolean): void {
    const inKind = linkOf(origin);
    if (this.v32) {
      if (robustFlag && !this.robustReplies) {
        this.robustReplies = true;
        this.note('Sender did not hear our last reply — answering on V1 MFSK from now on');
      } else if (!this.robustReplies && this.lastRequest === request) {
        this.robustReplies = true;
        this.note('Repeated request — our reply was not heard; answering on V1 MFSK from now on');
      }
      this.lastRequest = request;
    }
    this.replyLink = this.robustReplies && inKind === 'ofdm' ? 'mfsk' : inKind;
  }

  /** Join a transfer: adopt anything measured for it before the joining message arrived. */
  private join(id: number): void {
    this.resetCounters();
    this.transferId = id;
    this.robustReplies = false;
    this.lastRequest = null;
    if (this.pre && this.pre.id === id) {
      this.okSince = this.pre.ok;
      this.badSince = this.pre.bad;
      this.burstsSince = this.pre.bursts;
      this.lastLink = this.pre.link;
      this.lastEpoch = this.pre.epoch;
    }
    this.pre = null;
  }

  private preJoin(id: number): PreJoin {
    if (!this.pre || this.pre.id !== id) this.pre = { id, ok: 0, bad: 0, bursts: 0, link: null, epoch: 0 };
    return this.pre;
  }

  private note(message: string): void {
    this.log.push({ t: this.opts.io.now(), message });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    this.opts.onUpdate?.();
  }

  snapshot(): ReceiverSessionSnapshot {
    return {
      state: this.state,
      transferId: this.transferId,
      replyLink: this.replyLink,
      repliesSent: this.repliesSent,
      controlTxMs: this.controlTxMs,
      lastReport: this.lastLink ?? this.probeReport ?? this.helloReport,
      probeMeasured: !!this.probeReport,
      log: this.log,
      timeline: this.timeline,
      robustReplies: this.robustReplies,
    };
  }

  // ------------------------------------------------------------------ inputs
  handleControl(frame: Frame, origin: FrameOrigin): void {
    const r = decodeControl(frame.payload);
    if (!r.ok) {
      this.note(`Ignored malformed control message: ${r.reason}`);
      return;
    }
    const env = r.env;
    if (env.direction !== 'toReceiver') return; // our own reply heard through the air
    if (this.opts.accept && !this.opts.accept(frame.transferId)) return;
    this.ev('rx', { reason: controlTypeName(env.msg.type), link: origin.kind === 'ofdm' ? 'ofdm' : `mfsk(${origin.profileId})`, transferId: frame.transferId });
    if (this.state === 'cancelled' && frame.transferId === this.transferId) return;
    // Duplicate decodes of the same message (e.g. heard via two paths) are answered once.
    const key = `${frame.transferId}:${frame.seq}`;
    const now = this.opts.io.now();
    if ((this.lastAnswered.get(key) ?? -Infinity) > now - 5000) return;
    switch (env.msg.type) {
      case ControlType.Hello: {
        this.lastAnswered.set(key, now);
        if (this.transferId !== frame.transferId) this.join(frame.transferId);
        this.chooseReplyLink(origin, 'HELLO', false);
        this.helloReport = origin.burst ? reportFromBurst(origin.burst) : null;
        this.probeReport = null;
        const body = env.msg.body;
        this.note(`HELLO from sender (session ${frame.transferId.toString(16)}, ${body.packetCount} packets, via ${this.replyLink})`);
        if (body.probeMs > 0 && origin.kind === 'ofdm') {
          this.state = 'measuring';
          if (this.probeTimer !== null) this.opts.io.clearTimer(this.probeTimer);
          // The probe directly follows the HELLO; allow its air time plus decode latency.
          this.probeTimer = this.opts.io.setTimer(body.probeMs + (this.legacy ? 1500 : 800), () => {
            this.probeTimer = null;
            this.note('Calibration probe not decoded — replying with the HELLO measurement only');
            this.replyHelloAck();
          });
        } else {
          this.state = 'connected';
          this.replyHelloAck();
        }
        break;
      }
      case ControlType.Poll: {
        this.lastAnswered.set(key, now);
        if (this.transferId !== frame.transferId) {
          // We missed the HELLO (or the sender restarted): join the session.
          this.join(frame.transferId);
          this.note(`Joined session ${frame.transferId.toString(16)} from a POLL`);
        }
        this.chooseReplyLink(origin, `POLL:${env.msg.body.sentUpTo}:${env.msg.body.framesSent}`, !!env.msg.body.replyRobust);
        this.replyAck(frame.seq, env.msg.body);
        break;
      }
      case ControlType.Cancel:
        if (frame.transferId === this.transferId) {
          this.state = 'cancelled';
          this.note('Sender cancelled the transfer');
        }
        break;
      default:
        break;
    }
  }

  handleBurst(info: OfdmBurstInfo, transferIds: number[]): void {
    if (this.opts.accept) transferIds = transferIds.filter((id) => this.opts.accept!(id));
    if (!transferIds.length) return;
    if (this.transferId === null || !transferIds.includes(this.transferId)) {
      // Not (yet) our session: a V3.1 sender may be starting without a handshake.
      if (!this.legacy && transferIds.length === 1 && this.state !== 'measuring') {
        const p = this.preJoin(transferIds[0]);
        p.bursts++;
        p.link = reportFromBurst(info);
        if (info.header.epoch !== undefined) p.epoch = info.header.epoch;
      }
      return;
    }
    const report = reportFromBurst(info);
    if (this.state === 'measuring' && info.header.bitsPerCarrier === 1 && info.header.codeRate === 0) {
      this.probeReport = report;
      if (this.probeTimer !== null) {
        this.opts.io.clearTimer(this.probeTimer);
        this.probeTimer = null;
      }
      this.note(`Calibration probe measured: ${(report.loHz / 1000).toFixed(1)}–${(report.hiHz / 1000).toFixed(1)} kHz, mean SNR ${report.snrDb.toFixed(1)} dB, clock ${report.clockPpm.toFixed(0)} ppm`);
      this.replyHelloAck();
      return;
    }
    this.burstsSince++;
    this.lastLink = report;
    if (info.header.epoch !== undefined) this.lastEpoch = info.header.epoch;
  }

  handleReceiverEvent(e: ReceiverEvent): void {
    if (!('transferId' in e)) return;
    if (this.transferId === null || e.transferId !== this.transferId) {
      if (!this.legacy && e.transferId !== null && (e.kind === 'packet' || e.kind === 'meta' || e.kind === 'corrupt')) {
        const p = this.preJoin(e.transferId);
        if (e.kind === 'corrupt') p.bad++;
        else p.ok++;
      }
      return;
    }
    if (e.kind === 'packet' || e.kind === 'meta') this.okSince++;
    else if (e.kind === 'corrupt') this.badSince++;
    else if (e.kind === 'verified') {
      this.state = 'complete';
      this.ev('verified');
      this.note('File verified (SHA-256 match) — will confirm on the next POLL');
    }
  }

  private resetCounters(): void {
    this.okSince = 0;
    this.badSince = 0;
    this.burstsSince = 0;
    this.lastLink = null;
  }

  // ------------------------------------------------------------------ replies
  private send(build: () => Promise<ControlEnvelope>, label: string): void {
    this.ev('reply-scheduled', { reason: label, timeoutMs: this.turnaround });
    this.opts.io.setTimer(this.turnaround, async () => {
      if (this.busy) return;
      this.busy = true;
      const prev = this.state;
      try {
        const env = await build();
        const samples = renderControl(this.replyLink, this.transferId!, ++this.seq, env, this.amplitude);
        this.state = 'replying';
        this.repliesSent++;
        this.controlTxMs += (samples.length / 48000) * 1000;
        this.note(`→ ${label} (${controlTypeName(env.msg.type)} via ${this.replyLink})`);
        await this.opts.io.transmit(samples);
        this.ev('tx', { reason: controlTypeName(env.msg.type), link: this.replyLink, airMs: (samples.length / 48000) * 1000, bytes: encodeControl(env).length });
      } finally {
        this.busy = false;
        if (this.state === 'replying') this.state = prev === 'complete' || this.isComplete() ? 'complete' : 'receiving';
        this.opts.onUpdate?.();
      }
    });
  }

  private isComplete(): boolean {
    return this.transferId !== null && this.opts.receiver.transferInfo(this.transferId)?.status === 'verified';
  }

  private replyHelloAck(): void {
    const id = this.transferId!;
    this.send(async () => {
      const info = this.opts.receiver.transferInfo(id);
      return {
        direction: 'toSender',
        epoch: 0,
        // V3.1: when the probe was measured, its report supersedes the HELLO's (senders use
        // probeReport ?? helloReport), so the HELLO report is omitted: ~17 bytes less air.
        msg: { type: ControlType.HelloAck, body: { caps: this.opts.caps, received: info?.received ?? 0, helloReport: this.probeReport && !this.legacy ? null : this.helloReport, probeReport: this.probeReport } },
      };
    }, 'capabilities + channel report');
  }

  private replyAck(pollSeq: number, poll: PollBody): void {
    const id = this.transferId!;
    this.send(async () => {
      await this.opts.receiver.idle(); // finish any pending SHA-256 verification first
      const rx = this.opts.receiver;
      const info = rx.transferInfo(id);
      if (info?.status === 'verified' && info.meta && poll.compactDone && !this.legacy) {
        // V3.1 compact completion: 14 bytes instead of ~50 (≈0.1 s less air time).
        this.resetCounters();
        return { direction: 'toSender', epoch: this.lastEpoch, msg: { type: ControlType.Done, body: { inReplyTo: pollSeq & 0xffff, shaPrefix: info.meta.sha256.slice(0, 8) } } };
      }
      let status: number = AckStatus.Receiving;
      if (info?.status === 'verified') status = AckStatus.Complete;
      else if (!info?.meta) status = AckStatus.NeedMeta;
      const packetCount = info?.meta?.packetCount ?? poll.packetCount;
      let base = 0;
      while (base < packetCount && rx.hasPacket(id, base)) base++;
      const upTo = Math.min(packetCount, Math.max(poll.sentUpTo, base));
      const bm = buildBitmap((s) => !rx.hasPacket(id, s), base, upTo);
      const env: ControlEnvelope = {
        direction: 'toSender',
        epoch: this.lastEpoch,
        msg: {
          type: ControlType.Ack,
          body: {
            inReplyTo: pollSeq & 0xffff,
            status,
            received: info?.received ?? 0,
            base,
            bitmapBits: bm.bits,
            bitmap: bm.bytes,
            framesOk: this.okSince,
            framesBad: this.badSince,
            bursts: this.burstsSince,
            link: this.lastLink,
            shaPrefix: status === AckStatus.Complete && info?.meta ? info.meta.sha256.slice(0, 8) : null,
          },
        },
      };
      this.resetCounters();
      return env;
    }, `ACK for POLL #${pollSeq}`);
  }
}

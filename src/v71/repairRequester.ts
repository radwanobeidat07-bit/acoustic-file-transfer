/**
 * V7.1 receiver side of the hybrid recovery (runs in the decoder worker).
 *
 * The sender ends each pass of a protected transfer with a TRAILER saying it now listens
 * for a short window. After the TRAILER (and once any pending SHA-256 check finished), the
 * receiver answers exactly once per TRAILER heard:
 *   - DONE if the file is verified (the sender can report a genuine delivery confirmation),
 *     sent twice back to back (the sender is silent after it, so the copy cannot collide);
 *   - NEED with, per interleaved group, how many more packets it needs. The local erasure
 *     decoding has already used every packet held, so only the shortfall is requested.
 * A lost NEED or DONE is recovered by the sender re-sending its TRAILER (a "poll"); a lost
 * repair pass by the next TRAILER. The receiver never transmits without a TRAILER: a plain
 * one-way V6/V7 transmission gets no reply, and nothing is sent while bursts arrive.
 */
import { renderQ6Control } from '../modem/quiet6/control';
import type { SessionIO } from '../protocol/session/air';
import type { TransferReceiver } from '../transfer/receiver';
import { encodeRepairMessage, type RepairMessage } from './repairMessages';

export interface RepairRequesterOptions {
  io: SessionIO;
  receiver: TransferReceiver;
  amplitude: number;
  /** Wait after the TRAILER before replying (the sender's speaker and our input settle). */
  turnaroundMs?: number;
  onUpdate?(): void;
}

export interface RepairRequestLog {
  t: number;
  transferId: number;
  pass: number;
  message: 'need' | 'done';
  needed: number;
  noMeta: boolean;
}

export class RepairRequester {
  private seq = 1;
  private busy = false;
  private pending: { transferId: number; pass: number } | null = null;
  private timer: number | null = null;
  private lastActivity = 0;
  /** Replies sent (diagnostics). */
  readonly log: RepairRequestLog[] = [];

  constructor(private readonly o: RepairRequesterOptions) {}

  /** A V6 burst was acquired (any outcome): the channel is in use. */
  activity(): void {
    this.lastActivity = this.o.io.now();
  }

  /** A TRAILER of a V6 transfer was decoded. */
  trailer(transferId: number, listening: boolean, pass: number): void {
    if (!listening) return;
    this.pending = { transferId, pass };
    this.schedule(this.o.turnaroundMs ?? 250);
  }

  private schedule(ms: number): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = this.o.io.setTimer(ms, () => {
      this.timer = null;
      void this.reply();
    });
  }

  private async reply(): Promise<void> {
    const p = this.pending;
    if (!p) return;
    // Another burst started after the TRAILER (e.g. a repeated pass): answer the latest one later.
    if (this.busy) return this.schedule(200);
    this.pending = null;
    await this.o.receiver.idle();
    const info = this.o.receiver.transferInfo(p.transferId);
    let msg: RepairMessage;
    let needed = 0;
    if (info?.status === 'verified') msg = { type: 'done', pass: p.pass };
    else {
      const needs = this.o.receiver.groupNeeds(p.transferId);
      const noMeta = !info?.meta;
      const list = (needs ?? []).map((need, g) => ({ g, need }));
      needed = list.reduce((a, n) => a + n.need, 0);
      // Held everything yet not verified (verification failed and cleared packets is
      // reported as large needs by groupNeeds): ask for one packet per group as a nudge.
      if (!noMeta && needs && needed === 0) list.forEach((n) => (n.need = 1));
      msg = { type: 'need', pass: p.pass, noMeta, needs: list };
    }
    this.busy = true;
    this.log.push({ t: this.o.io.now(), transferId: p.transferId, pass: p.pass, message: msg.type, needed, noMeta: msg.type === 'need' && msg.noMeta });
    if (this.log.length > 32) this.log.shift();
    this.o.onUpdate?.();
    try {
      const one = renderQ6Control(p.transferId, this.seq++, encodeRepairMessage(msg), this.o.amplitude);
      if (msg.type === 'done') {
        // DONE is sent twice back to back: the sender stops transmitting once it hears
        // it, so the copy cannot collide, and losing both costs the sender its polls and
        // the delivery confirmation (a second chance instead of more amplitude).
        const two = renderQ6Control(p.transferId, this.seq++, encodeRepairMessage(msg), this.o.amplitude);
        const both = new Float32Array(one.length + two.length);
        both.set(one);
        both.set(two, one.length);
        await this.o.io.transmit(both);
      } else await this.o.io.transmit(one);
    } finally {
      this.busy = false;
      this.o.onUpdate?.();
    }
  }

  /** Seconds since the last V6 burst activity (diagnostics). */
  idleMs(): number {
    return this.o.io.now() - this.lastActivity;
  }

  dispose(): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

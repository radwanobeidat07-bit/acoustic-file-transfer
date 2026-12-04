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
 *
 * V7.2: NEED is also sent twice back to back (`copies`, default 2), the first copy with an
 * even CONTROL sequence number and the second with an odd one, so a V7.2 sender that
 * decodes the first copy waits for the second instead of transmitting over it (a V7.1
 * sender answers the first copy it decodes). Every reply is logged with the time it was
 * queued, when playback started and when it completed (local monotonic clock), so a
 * reply that was decided but never played can be told from one that was played.
 */
import { authenticateRepair } from '../security/controlAuth';
import { senderIdFromMetaName } from '../security/names';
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
  /** V7.2: copies of each reply, back to back (default 2; 1 = V7.1 NEED behaviour, DONE stays 2). */
  needCopies?: number;
  /**
   * V8: per-pair control keys of trusted senders (device id → key). A reply about an encrypted
   * transfer from one of them (META name "aft8-<id>.sealed") is authenticated (src/security/controlAuth.ts).
   */
  controlKeys?: () => Record<string, Uint8Array>;
  onUpdate?(): void;
}

export interface RepairRequestLog {
  t: number;
  transferId: number;
  pass: number;
  message: 'need' | 'done';
  needed: number;
  noMeta: boolean;
  /** V7.2: groups listed, copies sent, playback start / completion times (null until reached), reply air time (ms). */
  groups?: number;
  copies?: number;
  playStartT?: number | null;
  playEndT?: number | null;
  airMs?: number;
  /** V8: the reply carried an authentication tag (encrypted transfer from a paired device). */
  authenticated?: boolean;
}

/** V7.2: TRAILERs heard (to tell "no TRAILER heard" from "reply not heard by the sender"). */
export interface TrailerLog {
  t: number;
  transferId: number;
  pass: number;
  listening: boolean;
}

export class RepairRequester {
  /** CONTROL sequence numbers: even for a first copy, odd for the second (V7.2). */
  private seq = 2;
  private busy = false;
  private pending: { transferId: number; pass: number } | null = null;
  private timer: number | null = null;
  private lastActivity = 0;
  /** Replies sent (diagnostics). */
  readonly log: RepairRequestLog[] = [];
  readonly trailers: TrailerLog[] = [];

  constructor(private readonly o: RepairRequesterOptions) {}

  /** A V6 burst was acquired (any outcome): the channel is in use. */
  activity(): void {
    this.lastActivity = this.o.io.now();
  }

  /** A TRAILER of a V6 transfer was decoded. */
  trailer(transferId: number, listening: boolean, pass: number): void {
    this.trailers.push({ t: this.o.io.now(), transferId, pass, listening });
    if (this.trailers.length > 32) this.trailers.shift();
    this.o.onUpdate?.();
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
    const copies = msg.type === 'done' ? 2 : Math.max(1, Math.min(3, this.o.needCopies ?? 2));
    const entry: RepairRequestLog = {
      t: this.o.io.now(), transferId: p.transferId, pass: p.pass, message: msg.type, needed, noMeta: msg.type === 'need' && msg.noMeta,
      groups: msg.type === 'need' ? msg.needs.filter((n) => n.need > 0).length : 0, copies, playStartT: null, playEndT: null,
    };
    this.log.push(entry);
    if (this.log.length > 32) this.log.shift();
    this.o.onUpdate?.();
    try {
      // Copies back to back (one transmission): the sender is silent while they play. The
      // first copy has an even sequence number, the second an odd one.
      if (this.seq % 2) this.seq++;
      const parts: Float32Array[] = [];
      let payload = encodeRepairMessage(msg);
      const sid = senderIdFromMetaName(info?.meta?.name);
      const key = sid ? this.o.controlKeys?.()[sid] : undefined;
      if (key && info?.meta) {
        payload = authenticateRepair(payload, key, p.transferId, info.meta.sha256);
        entry.authenticated = true;
      }
      for (let k = 0; k < copies; k++) parts.push(renderQ6Control(p.transferId, this.seq++, payload, this.o.amplitude));
      if (this.seq % 2) this.seq++;
      const all = new Float32Array(parts.reduce((a, x) => a + x.length, 0));
      let off = 0;
      for (const x of parts) { all.set(x, off); off += x.length; }
      entry.airMs = Math.round((all.length / 48000) * 1000);
      entry.playStartT = this.o.io.now();
      this.o.onUpdate?.();
      await this.o.io.transmit(all);
      entry.playEndT = this.o.io.now();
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

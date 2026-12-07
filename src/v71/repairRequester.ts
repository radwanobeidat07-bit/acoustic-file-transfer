import { type Q6FeedbackScope } from '../modem/quiet6/frames';
import { bytesEqual, toHex } from '../utils/bytes';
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
import { SEALED_MIME, senderIdFromMetaName } from '../security/names';
import { q6ControlAirtimeMs, renderQ6Control, type Q6ControlTx } from '../modem/quiet6/control';
import type { SessionIO } from '../protocol/session/air';
import type { TransferReceiver } from '../transfer/receiver';
import { encodeRepairMessage, MAX_SCOPED_NEED_GROUPS, type RepairMessage } from './repairMessages';

export interface RepairRequesterOptions {
  io: Omit<SessionIO, 'transmit'> & { transmit(samples: Float32Array, finishBy?: number): Promise<void | { start: number; end: number }> };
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
  requireSecureVerification?: boolean;
  /**
   * V9.4: band and wake-up pilot of the answers (the return profile validated for this device).
   * Default: the main quiet band with the 80 ms pilot, exactly as before.
   */
  tx?: Q6ControlTx;
  /** V9.4 receive-only mode: decide answers but never play them. */
  muted?: () => boolean;
  /** V9.4: extra delay between handing an answer to the page and its first sample (microphone release). */
  extraLatencyMs?: number;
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
  plannedAirMs?: number;
  /** V8: the reply carried an authentication tag (encrypted transfer from a paired device). */
  authenticated?: boolean;
  error?: string;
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
  private pending: { transferId: number; pass: number; deadline: number; scope?: Q6FeedbackScope; channelGeneration: number } | null = null;
  private generation = 0;
  private channelGeneration = 0;
  private readonly secureVerified = new Map<number, string>();
  private timer: number | null = null;
  private lastActivity = 0;
  /** Replies sent (diagnostics). */
  readonly log: RepairRequestLog[] = [];
  readonly trailers: TrailerLog[] = [];

  constructor(private readonly o: RepairRequesterOptions) {}

  /** A V6 burst was acquired (any outcome): the channel is in use. */
  activity(): void {
    this.lastActivity = this.o.io.now();
    this.channelGeneration++;
  }

  /** A TRAILER of a V6 transfer was decoded. */
  trailer(transferId: number, listening: boolean, pass: number, listenMs?: number, scope?: Q6FeedbackScope): void {
    this.trailers.push({ t: this.o.io.now(), transferId, pass, listening });
    if (this.trailers.length > 32) this.trailers.shift();
    this.o.onUpdate?.();
    if (!listening) return;
    this.generation++;
    this.pending = { transferId, pass, scope, channelGeneration: this.channelGeneration, deadline: this.o.io.now() + (listenMs ?? Infinity) };
    this.schedule(this.o.turnaroundMs ?? 250);
  }

  markSecureVerified(transferId: number, envelopeHash: string): void {
    this.secureVerified.set(transferId, envelopeHash);
    if (this.secureVerified.size > 64) this.secureVerified.delete(this.secureVerified.keys().next().value!);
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
    if (this.o.io.now() >= p.deadline) { this.pending = null; return; }
    // Another burst started after the TRAILER (e.g. a repeated pass): answer the latest one later.
    if (this.busy) return this.schedule(200);
    this.pending = null;
    const generation = this.generation;
    await this.o.receiver.idle();
    if (generation !== this.generation || this.busy || (p.scope && p.channelGeneration !== this.channelGeneration)) return;
    const info = this.o.receiver.transferInfo(p.transferId);
    if (p.scope && info?.meta && !bytesEqual(p.scope.fileTag, info.meta.sha256.subarray(0, p.scope.fileTag.length))) return;
    let msg: RepairMessage;
    let needed = 0;
    if (info?.status === 'verified') {
      if (info.meta?.mime === SEALED_MIME && this.o.requireSecureVerification &&
          this.secureVerified.get(p.transferId) !== toHex(info.meta.sha256)) return;
      msg = { type: 'done', pass: p.pass };
    }
    else {
      const needs = this.o.receiver.groupNeeds(p.transferId);
      const noMeta = !info?.meta;
      const deficits = (needs ?? []).map((need, g) => ({ g, need })).filter((n) => n.need > 0);
      const list = p.scope ? deficits.slice(0, MAX_SCOPED_NEED_GROUPS) : deficits;
      needed = list.reduce((a, n) => a + n.need, 0);
      if (!noMeta && needed === 0) return;
      msg = { type: 'need', pass: p.pass, noMeta, needs: list };
    }
    if (p.scope) msg.nonce = p.scope.nonce;
    const copies = msg.type === 'done' ? 2 : Math.max(1, Math.min(3, this.o.needCopies ?? 2));
    const sid = senderIdFromMetaName(info?.meta?.name);
    const key = sid ? this.o.controlKeys?.()[sid] : undefined;
    if (info?.meta?.mime === SEALED_MIME && this.o.requireSecureVerification && !key) return;
    let payload = encodeRepairMessage(msg);
    if (key && info?.meta) payload = authenticateRepair(payload, key, p.transferId, info.meta.sha256);
    if (this.o.muted?.()) return;
    // Allow output startup and sender-side capture/decoding before its timer expires.
    if (this.o.io.now() + copies * q6ControlAirtimeMs(payload.length, this.o.tx) + 450 + (this.o.extraLatencyMs ?? 0) > p.deadline) return;
    this.busy = true;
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
      entry.authenticated = !!key;
      for (let k = 0; k < copies; k++) parts.push(renderQ6Control(p.transferId, this.seq++, payload, this.o.amplitude, 48000, this.o.tx));
      if (this.seq % 2) this.seq++;
      const all = new Float32Array(parts.reduce((a, x) => a + x.length, 0));
      let off = 0;
      for (const x of parts) { all.set(x, off); off += x.length; }
      entry.plannedAirMs = Math.round((all.length / 48000) * 1000);
      const played = await this.o.io.transmit(all, p.deadline - 450);
      if (played) {
        entry.playStartT = played.start;
        entry.playEndT = played.end;
        entry.airMs = played.end - played.start;
      }
    } catch (e) {
      entry.error = (e as Error).message;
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
    this.generation++;
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

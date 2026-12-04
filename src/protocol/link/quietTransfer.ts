/**
 * V7 quiet file transfer inside a connected session (optional workflow).
 *
 * The data is the unchanged V6 transmission: the same Q6Plan bursts a direct transfer
 * plays. What the session adds is feedback, only after the data:
 *
 *   sender:   V6 bursts (whole file) ── QUIET_POLL ─────────────▶
 *   receiver:                        ◀── QUIET_ACK (verified | missing ranges | no metadata)
 *   sender:   missing packets only ── QUIET_POLL ── …  (bounded rounds)
 *
 * Nothing precedes the data (no handshake, no calibration): a file that arrives intact
 * costs one POLL and one ACK. The receiver answers "verified" only after its SHA-256
 * check, so the sender's "delivered" is a genuine receiver confirmation.
 */
import { renderQ6, type Q6Plan } from '../../modem/quiet6/plan';
import type { SessionIO } from '../session/air';
import type { TransferReceiver } from '../../transfer/receiver';
import { MAX_ACK_RANGES, QuietAckStatus } from './messages';

export type QuietSendState = 'sending' | 'waiting' | 'complete' | 'failed' | 'cancelled' | 'interrupted';

export interface QuietSenderSnapshot {
  state: QuietSendState;
  profile: string;
  reason: string;
  round: number;
  packetCount: number;
  /** Packets the receiver holds (from its last ACK; all of them once verified). */
  acked: number;
  ackedBytes: number;
  resentPackets: number;
  pollsSent: number;
  statusText: string;
  timing: {
    /** start → end of the first data pass playback (ms). */
    firstPassMs: number | null;
    /** start → receiver's "verified" ACK decoded (ms). */
    confirmedMs: number | null;
    /** Air time of data bursts / of POLLs (ms). */
    dataAirMs: number;
    pollAirMs: number;
  };
}

export interface QuietSenderOptions {
  io: SessionIO;
  plan: Q6Plan;
  amplitude: number;
  reason: string;
  /** Transmit a QUIET_POLL (round); resolves with its air time in ms (0 if dropped). */
  sendPoll(round: number): Promise<number>;
  /** How long to wait for the ACK after the POLL has been played (ms). */
  ackWaitMs: number;
  /**
   * After a data pass, how long to wait for the receiver's unsolicited "verified" ACK
   * before polling (ms). A receiver that verified the file confirms on its own, so an
   * intact file needs no POLL at all; 0 = always poll at once.
   */
  confirmWindowMs?: number;
  maxPolls?: number;
  maxRounds?: number;
  /** Bursts per playback chunk (continuous sound, bounded memory). */
  burstsPerChunk?: number;
  onUpdate(): void;
}

const SR = 48000;

export class QuietFileSender {
  state: QuietSendState = 'sending';
  private round = 0;
  private polls = 0;
  private pollsThisRound = 0;
  private timer: number | null = null;
  private t0 = 0;
  private firstPassMs: number | null = null;
  private confirmedMs: number | null = null;
  private dataAirMs = 0;
  private pollAirMs = 0;
  private resent = 0;
  private acked = 0;
  private status = 'Sending…';
  private epoch = 0;

  constructor(private readonly o: QuietSenderOptions) {}

  get transferId(): number {
    return (0x51600000 | this.o.plan.info.tid) >>> 0;
  }

  start(): void {
    this.t0 = this.o.io.now();
    void this.pass(undefined);
  }

  /** Play a data pass (all packets, or only `packets`), then POLL. */
  private async pass(packets: number[] | undefined): Promise<void> {
    const my = ++this.epoch;
    this.state = 'sending';
    this.round++;
    this.pollsThisRound = 0;
    this.status = packets ? `Sending ${packets.length} missing packet(s) (round ${this.round})` : this.round === 1 ? 'Sending (V6 quiet)…' : `Sending the whole file again (round ${this.round})`;
    if (packets) this.resent += packets.length;
    this.o.onUpdate();
    const plan = this.o.plan;
    const bursts = plan.bursts(packets);
    const per = Math.max(1, this.o.burstsPerChunk ?? 8);
    let chunk: Float32Array[] = [];
    let count = 0;
    const flush = async () => {
      if (!chunk.length) return;
      const n = chunk.reduce((a, c) => a + c.length, 0);
      const out = new Float32Array(n);
      let off = 0;
      for (const c of chunk) { out.set(c, off); off += c.length; }
      chunk = [];
      count = 0;
      this.dataAirMs += (n / SR) * 1000;
      await this.o.io.transmit(out);
    };
    // Every pass starts with V6's short wake-up pilot (a speaker may have gone idle).
    for (const c of renderQ6(plan, bursts, SR, this.o.amplitude)) {
      if (my !== this.epoch || this.done) return;
      chunk.push(c.samples);
      if (c.index >= 0 && ++count >= per) await flush();
    }
    await flush();
    if (my !== this.epoch || this.done) return;
    if (this.firstPassMs === null) this.firstPassMs = this.o.io.now() - this.t0;
    const w = this.o.confirmWindowMs ?? 0;
    if (w <= 0) return void this.poll();
    this.state = 'waiting';
    this.status = "Waiting for the receiver's confirmation";
    this.o.onUpdate();
    this.clearTimer();
    this.timer = this.o.io.setTimer(w, () => {
      this.timer = null;
      if (my === this.epoch && this.state === 'waiting') void this.poll();
    });
  }

  private get done(): boolean {
    return this.state === 'complete' || this.state === 'failed' || this.state === 'cancelled';
  }

  private async poll(): Promise<void> {
    if (this.done) return;
    const maxPolls = this.o.maxPolls ?? 3;
    if (this.pollsThisRound >= maxPolls) {
      this.state = 'interrupted';
      this.status = 'No answer from the receiver';
      this.o.onUpdate();
      return;
    }
    this.pollsThisRound++;
    this.polls++;
    this.state = 'waiting';
    this.status = `Waiting for the receiver's confirmation${this.pollsThisRound > 1 ? ` (asking again, ${this.pollsThisRound}/${maxPolls})` : ''}`;
    this.o.onUpdate();
    const my = this.epoch;
    const air = await this.o.sendPoll(pollRound(this.round));
    this.pollAirMs += air;
    if (my !== this.epoch || this.done) return;
    this.clearTimer();
    this.timer = this.o.io.setTimer(this.o.ackWaitMs, () => {
      this.timer = null;
      if (my === this.epoch && this.state === 'waiting') void this.poll();
    });
  }

  /** QUIET_ACK for this transfer (already validated for session and addressee). */
  handleAck(status: number, ranges: Array<[number, number]>, round: number): void {
    if (this.state !== 'waiting' && this.state !== 'interrupted') return;
    // Round 0 = unsolicited confirmation (sent by the receiver right after verification).
    if (round === 0 ? status !== QuietAckStatus.Verified : round !== pollRound(this.round)) return; // answer to an earlier POLL
    this.clearTimer();
    const plan = this.o.plan;
    if (status === QuietAckStatus.Verified) {
      this.state = 'complete';
      this.acked = plan.packetCount;
      this.confirmedMs = this.o.io.now() - this.t0;
      this.status = `Delivered — the receiver verified the SHA-256 (${(this.confirmedMs / 1000).toFixed(2)} s)`;
      this.o.onUpdate();
      return;
    }
    if (status === QuietAckStatus.NotAccepted) return this.fail('The receiver did not accept this transfer');
    if (this.round >= (this.o.maxRounds ?? 8)) return this.fail(`Still incomplete after ${this.round} rounds`);
    if (status === QuietAckStatus.Missing && ranges.length && !plan.single) {
      const packets: number[] = [];
      for (const [a, n] of ranges) for (let i = a; i < a + n && i < plan.packetCount; i++) packets.push(i);
      this.acked = Math.max(0, plan.packetCount - packets.length);
      if (packets.length) return void this.pass(packets);
    }
    // No metadata, failed verification, or nothing usable listed: send everything again.
    this.acked = 0;
    void this.pass(undefined);
  }

  /** After a successful reconnect: ask again. */
  resume(): void {
    if (this.state !== 'interrupted') return;
    this.pollsThisRound = 0;
    void this.poll();
  }

  cancel(): void {
    if (this.done) return;
    this.epoch++;
    this.clearTimer();
    this.state = 'cancelled';
    this.status = 'Cancelled';
    this.o.onUpdate();
  }

  dispose(): void {
    this.epoch++;
    this.clearTimer();
  }

  private fail(why: string): void {
    this.state = 'failed';
    this.status = why;
    this.o.onUpdate();
  }

  private clearTimer(): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
  }

  snapshot(): QuietSenderSnapshot {
    const plan = this.o.plan;
    return {
      state: this.state,
      profile: plan.profile.name,
      reason: this.o.reason,
      round: this.round,
      packetCount: plan.packetCount,
      acked: this.acked,
      ackedBytes: Math.min(plan.info.payloadSize, this.acked * plan.info.packetSize),
      resentPackets: this.resent,
      pollsSent: this.polls,
      statusText: this.status,
      timing: { firstPassMs: this.firstPassMs, confirmedMs: this.confirmedMs, dataAirMs: this.dataAirMs, pollAirMs: this.pollAirMs },
    };
  }
}

/** Receiver side: what to answer to a QUIET_POLL (after pending SHA-256 checks finished). */
/** Round number for POLLs: 1–255 (0 is reserved for unsolicited confirmations). */
export const pollRound = (round: number) => ((round - 1) % 255) + 1;

export function quietAckFor(receiver: TransferReceiver, transferId: number): { status: number; ranges: Array<[number, number]> } {
  const info = receiver.transferInfo(transferId);
  if (!info || !info.meta) return { status: QuietAckStatus.NoMetadata, ranges: [] };
  if (info.status === 'verified') return { status: QuietAckStatus.Verified, ranges: [] };
  if (info.status === 'failed') return { status: QuietAckStatus.Failed, ranges: [] };
  const ranges: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i <= info.meta.packetCount; i++) {
    const missing = i < info.meta.packetCount && !receiver.hasPacket(transferId, i);
    if (missing && start < 0) start = i;
    if (!missing && start >= 0) {
      if (ranges.length === MAX_ACK_RANGES) break;
      ranges.push([start, Math.min(0xffff, i - start)]);
      start = -1;
    }
  }
  // Everything held but not (yet) verified: report as missing nothing → the sender re-sends.
  return { status: QuietAckStatus.Missing, ranges };
}

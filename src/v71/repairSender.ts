/**
 * V7.1 sender side of the hybrid recovery for direct quiet transfers.
 *
 *   pass 1: META · DATA (all) · REPAIR (proactive) · META · TRAILER(pass 1, listening)
 *   listen ── DONE ──▶ delivered (receiver-confirmed SHA-256)
 *          ── NEED ──▶ pass 2: [META] · NEW repair packets, per group: need + margin · META · TRAILER(2)
 *                      (round 1 in the data mode; rounds 2+ in the metadata mode, DBPSK r½)
 *          ── silence ▶ poll: TRAILER(pass) again (≤ maxPolls), then "not confirmed"
 *
 * Bounded: at most `maxRepairPasses` repair passes and `maxPolls` polls per pass.
 * Cancellable at any time. A sender that hears nothing never claims delivery: the receiver
 * may still have rebuilt the file from the proactive repair packets.
 *
 * The audio side is abstracted (`play`), so the same logic runs in the browser (speaker +
 * microphone worker) and in the bidirectional acoustic simulator.
 */
import type { Q6Burst, Q6Plan } from '../modem/quiet6/plan';
import { groupSize, MAX_REPAIR } from './erasure';
import type { RepairMessage } from './repairMessages';

export type RepairSendState = 'sending' | 'listening' | 'confirmed' | 'unconfirmed' | 'failed' | 'cancelled';

export interface RepairSenderIO {
  now(): number;
  setTimer(ms: number, cb: () => void): number;
  clearTimer(id: number): void;
  /** Play bursts (V6 rendering, wake-up pilot first); resolves when playback has ended. */
  play(bursts: Q6Burst[]): Promise<void>;
}

export interface RepairSenderOptions {
  io: RepairSenderIO;
  plan: Q6Plan;
  /** How long to listen for the receiver's answer after each pass (ms). */
  listenMs?: number;
  maxPolls?: number;
  maxRepairPasses?: number;
  onUpdate?(): void;
}

export interface RepairSenderSnapshot {
  state: RepairSendState;
  pass: number;
  status: string;
  repairPasses: number;
  /** Repair packets sent after the first pass (on request). */
  extraRepairs: number;
  /** Repair rounds sent in the metadata (most robust) mode. */
  robustPasses: number;
  polls: number;
  needsHeard: number;
  lastNeed: number | null;
  timing: { firstPassMs: number | null; confirmedMs: number | null; airMs: number };
}

export const DEFAULT_LISTEN_MS = 4000;

export class RepairSender {
  state: RepairSendState = 'sending';
  private pass = 0;
  private polls = 0;
  private repairPasses = 0;
  private extraRepairs = 0;
  private robustPasses = 0;
  private needsHeard = 0;
  private lastNeed: number | null = null;
  private timer: number | null = null;
  private epoch = 0;
  private t0 = 0;
  private firstPassMs: number | null = null;
  private confirmedMs: number | null = null;
  private airMs = 0;
  private status = 'Sending…';
  private readonly next: number[];

  constructor(private readonly o: RepairSenderOptions) {
    const l = o.plan.layout;
    this.next = l ? Array.from({ length: l.G }, (_, g) => o.plan.firstPassRepairs(g)) : [];
  }

  get listenMs(): number {
    return this.o.listenMs ?? DEFAULT_LISTEN_MS;
  }

  get transferId(): number {
    return (0x51600000 | this.o.plan.info.tid) >>> 0;
  }

  private get done(): boolean {
    return this.state === 'confirmed' || this.state === 'unconfirmed' || this.state === 'failed' || this.state === 'cancelled';
  }

  start(): void {
    this.t0 = this.o.io.now();
    this.pass = 1;
    const bursts = this.o.plan.bursts(undefined, { trailer: { pass: 1, listenMs: this.listenMs } });
    void this.send(bursts, 'Sending (V7.1 quiet, with recovery packets)…');
  }

  private async send(bursts: Q6Burst[], status: string): Promise<void> {
    const my = ++this.epoch;
    this.clearTimer();
    this.state = 'sending';
    this.status = status;
    this.polls = 0;
    this.o.onUpdate?.();
    const t = this.o.io.now();
    await this.o.io.play(bursts);
    this.airMs += this.o.io.now() - t;
    if (my !== this.epoch || this.done) return;
    if (this.firstPassMs === null) this.firstPassMs = this.o.io.now() - this.t0;
    this.listen(my);
  }

  private listen(my: number): void {
    this.state = 'listening';
    this.status = this.polls ? `Waiting for the receiver's answer (asked again, ${this.polls}/${this.o.maxPolls ?? 2})` : "Waiting for the receiver's answer";
    this.o.onUpdate?.();
    this.clearTimer();
    this.timer = this.o.io.setTimer(this.listenMs, () => {
      this.timer = null;
      if (my !== this.epoch || this.state !== 'listening') return;
      if (this.polls >= (this.o.maxPolls ?? 2)) {
        this.state = 'unconfirmed';
        this.status = 'No answer from the receiver: delivery not confirmed (the receiver may still have rebuilt the file from the recovery packets)';
        this.o.onUpdate?.();
        return;
      }
      void this.poll();
    });
  }

  /** Re-send only the TRAILER of the current pass: asks the receiver to answer again. */
  private async poll(): Promise<void> {
    const my = ++this.epoch;
    this.polls++;
    this.state = 'sending';
    this.o.onUpdate?.();
    const t = this.o.io.now();
    await this.o.io.play([this.o.plan.trailerBurst({ pass: this.pass, listenMs: this.listenMs })]);
    this.airMs += this.o.io.now() - t;
    if (my !== this.epoch || this.done) return;
    this.listen(my);
  }

  /** A decoded V7.1 repair message whose CONTROL transferId is this transfer's. */
  handle(m: RepairMessage): void {
    if (this.done) return;
    if ((m.pass & 0xff) !== (this.pass & 0xff)) return; // an answer to an earlier pass
    if (this.state !== 'listening' && !(this.state === 'sending' && this.polls > 0)) return;
    if (m.type === 'done') {
      this.clearTimer();
      this.epoch++;
      this.state = 'confirmed';
      this.confirmedMs = this.o.io.now() - this.t0;
      this.status = `Delivered — the receiver verified the SHA-256 (${(this.confirmedMs / 1000).toFixed(2)} s)`;
      this.o.onUpdate?.();
      return;
    }
    this.needsHeard++;
    const plan = this.o.plan;
    const l = plan.layout;
    if (!l) return this.fail('The receiver asked for recovery data, but this transfer has no recovery layout');
    if (this.repairPasses >= (this.o.maxRepairPasses ?? 4)) return this.fail(`Still incomplete after ${this.repairPasses} recovery rounds`);
    // Requested groups (or, without a list, every group: the receiver knows nothing yet).
    const list = m.needs.length ? m.needs.filter((n) => n.g < l.G && n.need > 0) : Array.from({ length: l.G }, (_, g) => ({ g, need: Math.max(1, plan.firstPassRepairs(g)) }));
    const needs: Array<{ g: number; from: number; count: number }> = [];
    let total = 0;
    for (const { g, need } of list) {
      const K = groupSize(l, g);
      // Margin: the repair pass itself may lose a packet.
      const count = Math.min(Math.min(need, K) + Math.max(1, Math.ceil(need / 4)), MAX_REPAIR - this.next[g]);
      if (count <= 0) return this.fail(`Recovery packets exhausted for group ${g}`);
      needs.push({ g, from: this.next[g], count });
      this.next[g] += count;
      total += count;
    }
    this.lastNeed = list.reduce((a, n) => a + n.need, 0);
    this.repairPasses++;
    // Escalation: the first requested round uses the data mode; if packets are still
    // missing after it, later rounds use the metadata mode (DBPSK r½ in the profiles used
    // here): slower per packet, ≈ 4–7 dB more margin, same band and amplitude.
    const robust = this.repairPasses >= 2 && plan.profile.metaMode.id !== plan.profile.mode.id;
    if (robust) this.robustPasses++;
    this.extraRepairs += total;
    this.pass++;
    const bursts = plan.repairPass(needs, { meta: m.noMeta, robust, trailer: { pass: this.pass, listenMs: this.listenMs } });
    void this.send(bursts, `The receiver needs ${this.lastNeed} more packet(s): sending ${total} recovery packet(s)${m.noMeta ? ' and the file description' : ''} (round ${this.repairPasses}${robust ? ', most robust modulation' : ''})`);
  }

  cancel(): void {
    if (this.done) return;
    this.epoch++;
    this.clearTimer();
    this.state = 'cancelled';
    this.status = 'Cancelled';
    this.o.onUpdate?.();
  }

  private fail(why: string): void {
    this.epoch++;
    this.clearTimer();
    this.state = 'failed';
    this.status = why;
    this.o.onUpdate?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
  }

  snapshot(): RepairSenderSnapshot {
    return {
      state: this.state,
      pass: this.pass,
      status: this.status,
      repairPasses: this.repairPasses,
      extraRepairs: this.extraRepairs,
      robustPasses: this.robustPasses,
      polls: this.polls,
      needsHeard: this.needsHeard,
      lastNeed: this.lastNeed,
      timing: { firstPassMs: this.firstPassMs, confirmedMs: this.confirmedMs, airMs: this.airMs },
    };
  }
}

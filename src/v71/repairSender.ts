/**
 * Sender side of the hybrid recovery for direct quiet transfers (V7.1, extended in V7.2).
 *
 *   pass 1: META · DATA (all) · REPAIR (proactive) · META · TRAILER(pass 1, listening)
 *   listen ── DONE ──▶ delivered (receiver-confirmed SHA-256)
 *          ── NEED ──▶ pass 2: [META] · NEW repair packets, per group: need + margin · META · TRAILER(2)
 *          ── silence ▶ poll: TRAILER(pass) again (≤ maxPolls), then "not confirmed"
 *
 * V7.1 (`adaptive: false`): round 1 in the data mode, rounds 2+ in the metadata mode.
 *
 * V7.2 (`adaptive: true`, default):
 *  - Repair mode chosen from the measured loss, on a ladder in the same band and at the
 *    same amplitude (q6-fast: DQPSK r¾ → DQPSK r½ → DBPSK r½). The loss of the first pass
 *    is (first-pass repairs + still needed) / packets sent; of a repair round, the share of
 *    its packets that did not reduce the receiver's need. > 15 % lost → one step more
 *    robust; a round that made no progress → at least one step.
 *    META and TRAILER of a repair pass use the more robust of that mode and the profile's.
 *  - Margin from the loss estimated at the chosen mode, instead of a fixed 25 %.
 *  - TRAILERs (first pass and polls) in DBPSK r½: a receiver that cannot read the data
 *    mode can still be asked to answer (≈ 0.1 s more air time per TRAILER in Speed).
 *  - The listen window is computed from the reply air time (two copies) and processing
 *    latency instead of a fixed 4 s; an answer that is detected but cannot be decoded
 *    triggers an immediate poll instead of waiting for the window to expire.
 *  - The receiver sends NEED twice (first copy even CONTROL seq, second odd): on the
 *    first copy the sender waits for the second (it would otherwise talk over it).
 *  - If no answer at all is heard after the polls, one bounded "blind" pass of repair
 *    packets in the most robust mode is sent (forward-only recovery), then the polls again.
 *  - A timestamped event log (sender clock) distinguishes queued, playback started and
 *    completed, answer detected / decoded / accepted / ignored (and why), repair scheduled.
 *
 * V8.1 (`v81: true`, default):
 *  - A valid DONE is absorbing: accepted whatever the pass or state (late answer, answer
 *    during a poll or a new pass), cancels timers, the second-copy guard and any queued
 *    pass, and stops playback still in progress (`io.abort`). Nothing is sent afterwards.
 *  - Checkpoint: when the first pass's proactive recovery packets are long (≥ `checkpointRatio`
 *    listen windows of air time), the first TRAILER comes right after the data. DONE → done
 *    (no recovery packets played after the receiver verified); NEED → a targeted repair round;
 *    silence or an unreadable answer → the proactive packets follow at once (as in V8).
 *  - A preamble heard near the end of a listen window extends it by one reply, so a slow
 *    receiver's answer is not cut off by a poll transmitted over it.
 *  - `airLog`: every playback interval (sender clock), for diagnostics and benchmarks.
 *
 * Valid data is never retransmitted: every repair packet is a NEW equation of the same
 * transfer id. Bounded: `maxRepairPasses` repair rounds (+ at most one blind pass) and
 * `maxPolls` polls per pass. Cancellable at any time. A sender that hears nothing never
 * claims delivery.
 *
 * The audio side is abstracted (`play`), so the same logic runs in the browser (speaker +
 * microphone worker) and in the bidirectional acoustic simulator.
 */
import { q6ControlAirtimeMs } from '../modem/quiet6/control';
import type { Q6Burst, Q6Plan } from '../modem/quiet6/plan';
import { Q6_MODES } from '../modem/quiet6/params';
import { groupSize, MAX_REPAIR } from './erasure';
import { TRAILER_HASH_BYTES, type Q6FeedbackScope } from '../modem/quiet6/frames';
import { MAX_NEED_GROUPS, MAX_SCOPED_NEED_GROUPS, REPAIR_NONCE_BYTES, type RepairMessage } from './repairMessages';

export type RepairSendState = 'sending' | 'listening' | 'confirmed' | 'unconfirmed' | 'failed' | 'cancelled';

export interface RepairSenderIO {
  now(): number;
  setTimer(ms: number, cb: () => void): number;
  clearTimer(id: number): void;
  /** Play bursts (V6 rendering, wake-up pilot first); resolves when playback has ended. */
  play(bursts: Q6Burst[]): Promise<void | RepairPlayback>;
  /** V8.1: stop the playback in progress now (delivery confirmed); `play` must then resolve. */
  abort?(): void;
}

export interface RepairPlayback {
  airMs: number;
  controlMs: number;
  startedAt: number | null;
}

export interface RepairSenderOptions {
  v82?: boolean;
  pressedAt?: number;
  authenticated?: boolean;
  nonce?: number;
  io: RepairSenderIO;
  plan: Q6Plan;
  /** How long to listen for the receiver's answer after each pass (ms). Default: computed (V7.2) or 4000 (V7.1). */
  listenMs?: number;
  maxPolls?: number;
  maxRepairPasses?: number;
  /** V7.2 behaviour (default true); false reproduces V7.1 exactly. */
  adaptive?: boolean;
  /** V7.2: allow one blind robust repair pass when nothing at all is heard (default true when adaptive). */
  blind?: boolean;
  /** V8.1 behaviour (default true; requires adaptive); false reproduces V7.2/V8 exactly. */
  v81?: boolean;
  /** V8.1: use a checkpoint when the proactive recovery packets take at least this many listen windows (default 2; Infinity = never, 0 = always). */
  checkpointRatio?: number;
  onUpdate?(): void;
}

export type SenderEventKind =
  | 'pass-queued'
  | 'playback-started'
  | 'playback-completed'
  | 'listening'
  | 'answer-detected-undecoded'
  | 'answer-decoded'
  | 'answer-ignored'
  | 'waiting-second-copy'
  | 'repair-scheduled'
  | 'poll'
  | 'blind-pass'
  | 'listen-timeout'
  | 'confirmed'
  | 'unconfirmed'
  | 'failed'
  | 'cancelled'
  | 'checkpoint'
  | 'proactive'
  | 'listen-extended'
  | 'playback-aborted'
  | 'microphone';

/** V8.1: what the sender is doing, in the user's terms. */
export type SenderPhase =
  | 'transmitting'
  | 'listening'
  | 'repair-requested'
  | 'repairing'
  | 'awaiting-confirmation'
  | 'delivered'
  | 'unconfirmed'
  | 'failed'
  | 'cancelled';

export interface SenderEvent {
  /** ms since start, sender's monotonic clock. */
  t: number;
  kind: SenderEventKind;
  pass: number;
  detail?: string;
}

export interface RepairSenderSnapshot {
  state: RepairSendState;
  pass: number;
  status: string;
  repairPasses: number;
  /** Repair packets sent after the first pass (on request or blind). */
  extraRepairs: number;
  /** Repair rounds sent in a more robust mode than the data mode. */
  robustPasses: number;
  blindPasses: number;
  polls: number;
  needsHeard: number;
  answersHeard: number;
  /** Answers detected (preamble found) but not decodable. */
  undecodedAnswers: number;
  lastNeed: number | null;
  /** Mode of the last repair round (label). */
  lastRepairMode: string | null;
  /** Estimated loss of the last measured pass (0..1). */
  lastLoss: number | null;
  /** Packet loss of the first pass (from the first NEED; 0 if the first answer was DONE). */
  firstPassLoss: number | null;
  listenMs: number;
  timing: { firstPassMs: number | null; confirmedMs: number | null; airMs: number; repairAirMs: number; controlMs: number; preparationMs: number | null; waitingMs: number; sessionMs: number | null };
  events: SenderEvent[];
  /** V8.1 */
  phase: SenderPhase;
  /** Playback intervals (ms since start, sender clock). */
  airLog: Array<{ start: number; end: number; what: string }>;
  checkpoint: boolean;
}

/** V7.1 listen window. */
export const DEFAULT_LISTEN_MS = 4000;
/** V7.2: the receiver waits this long after the TRAILER before answering (repairRequester default). */
export const REPLY_TURNAROUND_MS = 250;
/** V7.2: processing latency budget at each end (capture block, demodulator, worker message). */
const LATENCY_MS = 450;

/** V7.2 listen window: turnaround, two copies of the largest reply, latency at both ends, output latency margin. */
export function computedListenMs(groups: number): number {
  const payload = 5 + 2 * Math.min(MAX_NEED_GROUPS, Math.max(1, groups));
  return Math.round(REPLY_TURNAROUND_MS + 2 * q6ControlAirtimeMs(payload) + 2 * LATENCY_MS + 300);
}

const MAX_EVENTS = 200;
/** V8.1: groups assumed in the largest reply when extending a listen window (authenticated, 4 groups). */
const MAX_NEED_GROUPS_TYPICAL = 4;

export class RepairSender {
  state: RepairSendState = 'sending';
  private pass = 0;
  private polls = 0;
  private repairPasses = 0;
  private extraRepairs = 0;
  private robustPasses = 0;
  private blindPasses = 0;
  private needsHeard = 0;
  private answersHeard = 0;
  private undecoded = 0;
  private lastNeed: number | null = null;
  private lastLoss: number | null = null;
  private firstPassLoss: number | null = null;
  private lastRepairMode: string | null = null;
  /** Ladder index of the last repair round (−1: none yet). */
  private level = -1;
  /** Repair packets sent in the last round to the groups that asked. */
  private lastSent = 0;
  private heardThisPass = false;
  private listenStart = 0;
  private timer: number | null = null;
  private guard: { m: RepairMessage; timer: number } | null = null;
  private epoch = 0;
  private t0 = 0;
  private started = false;
  private microphoneUnavailable = false;
  private firstAudioAt: number | null = null;
  private terminalAt: number | null = null;
  private listeningAt: number | null = null;
  private waitingMs = 0;
  private controlMs = 0;
  private firstPassMs: number | null = null;
  private confirmedMs: number | null = null;
  private airMs = 0;
  private repairAirMs = 0;
  private status = 'Sending…';
  private readonly next: number[];
  private readonly adaptive: boolean;
  private readonly v81: boolean;
  private readonly scope?: Q6FeedbackScope;
  /** V8.1: the first pass stopped at a checkpoint; its proactive recovery packets are not sent yet. */
  private atCheckpoint = false;
  private usedCheckpoint = false;
  private listenDeadline = 0;
  private extensions = 0;
  private sendingKind: 'initial' | 'repair' | 'poll' = 'initial';
  private readonly airLog: Array<{ start: number; end: number; what: string }> = [];
  readonly events: SenderEvent[] = [];

  constructor(private readonly o: RepairSenderOptions) {
    const l = o.plan.layout;
    this.next = l ? Array.from({ length: l.G }, (_, g) => o.plan.firstPassRepairs(g)) : [];
    this.adaptive = o.adaptive ?? true;
    this.v81 = this.adaptive && (o.v81 ?? true);
    if (o.v82) this.scope = { nonce: o.nonce ?? crypto.getRandomValues(new Uint32Array(1))[0], fileTag: o.plan.info.sha256.subarray(0, TRAILER_HASH_BYTES) };
  }

  /** V8.1: proactive recovery packets of the first pass (all groups), from repair index 0. */
  private proactiveNeeds(): Array<{ g: number; from: number; count: number }> {
    const l = this.o.plan.layout;
    if (!l) return [];
    return Array.from({ length: l.G }, (_, g) => ({ g, from: 0, count: this.o.plan.firstPassRepairs(g) })).filter((n) => n.count > 0);
  }

  /** V8.1: is a checkpoint before the proactive recovery packets worth a listen window? */
  private wantsCheckpoint(): boolean {
    const plan = this.o.plan;
    if (!this.v81 || !plan.layout || !plan.repairCount) return false;
    const ratio = this.o.checkpointRatio ?? (this.o.v82 && this.o.plan.profile.mode.id === 0 ? 1 : 2);
    if (!isFinite(ratio)) return false;
    // Every repair equation in a plan has the same encoded length. Estimate from
    // one payload instead of generating all the parity that the checkpoint may skip.
    const repair = plan.repairBurst(0, 0);
    const perRepair = plan.airtime([repair, repair]) - plan.airtime([repair]);
    const proactive = plan.airtime([repair, plan.metaBurst(1)]) + (plan.repairCount - 1) * perRepair;
    return proactive >= (ratio * this.listenMs) / 1000;
  }

  private get trailer() {
    return { pass: this.pass, listenMs: this.listenMs, scope: this.scope };
  }

  private trailerMode(bursts: Q6Burst[]): Q6Burst[] {
    // V7.2 unequal protection: TRAILERs in DBPSK r½ (losing one costs a listen + poll cycle).
    return this.adaptive && this.o.plan.profile.metaMode.id !== 0 ? bursts.map((x) => (x.kind === 'trailer' ? { ...x, modeId: 0 } : x)) : bursts;
  }

  get listenMs(): number {
    if (this.o.listenMs !== undefined) return this.o.listenMs;
    if (this.o.v82) {
      const pairs = Math.min(MAX_SCOPED_NEED_GROUPS, this.o.plan.layout?.G ?? 1);
      const payload = 5 + 2 * pairs + REPAIR_NONCE_BYTES + (this.o.authenticated ? 16 : 0);
      return Math.ceil((REPLY_TURNAROUND_MS + 2 * q6ControlAirtimeMs(payload) + 2 * LATENCY_MS + 350) / 100) * 100;
    }
    return this.adaptive ? computedListenMs(this.o.plan.layout?.G ?? 1) : DEFAULT_LISTEN_MS;
  }

  get transferId(): number {
    return (0x51600000 | this.o.plan.info.tid) >>> 0;
  }

  private get maxPolls(): number {
    return this.o.maxPolls ?? (this.o.v82 ? 1 : 2);
  }

  private get done(): boolean {
    return this.state === 'confirmed' || this.state === 'unconfirmed' || this.state === 'failed' || this.state === 'cancelled';
  }

  private ev(kind: SenderEventKind, detail?: string): void {
    this.events.push({ t: Math.round(this.o.io.now() - this.t0), kind, pass: this.pass, detail });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }

  start(): void {
    if (this.started || this.done) return;
    this.started = true;
    this.t0 = this.o.pressedAt ?? this.o.io.now();
    this.pass = 1;
    const trailer = this.trailer;
    if (this.wantsCheckpoint()) {
      // V8.1: data first, then ask; the proactive recovery packets only if no DONE/NEED is heard.
      const l = this.o.plan.layout!;
      for (let g = 0; g < l.G; g++) this.next[g] = 0;
      this.atCheckpoint = this.usedCheckpoint = true;
      const bursts = this.trailerMode(this.o.plan.bursts(Array.from({ length: this.o.plan.packetCount }, (_, i) => i), { trailer }));
      this.ev('checkpoint', `recovery packets (${this.o.plan.repairCount}) held back until the receiver answers`);
      void this.send(bursts, 'Sending (quiet)…', `first pass to checkpoint: ${bursts.length} bursts, data ${this.o.plan.profile.mode.label}`);
      return;
    }
    const bursts = this.trailerMode(this.o.plan.bursts(undefined, { trailer }));
    void this.send(bursts, 'Sending (quiet, with recovery packets)…', `first pass: ${bursts.length} bursts, data ${this.o.plan.profile.mode.label}`);
  }

  /** V8.1: no answer at the checkpoint: send the first pass's proactive recovery packets now. */
  private sendProactive(): void {
    this.atCheckpoint = false;
    const needs = this.proactiveNeeds();
    for (const n of needs) this.next[n.g] = Math.max(this.next[n.g], n.from + n.count);
    const bursts = this.trailerMode(this.o.plan.repairPass(needs, { trailer: this.trailer }));
    this.ev('proactive', `${needs.reduce((a, n) => a + n.count, 0)} recovery packet(s) in ${this.o.plan.profile.mode.label} (no answer at the checkpoint)`);
    void this.send(bursts, 'Sending recovery packets…', `first pass, recovery packets: ${bursts.length} bursts`);
  }

  private finishWaiting(): void {
    if (this.listeningAt === null) return;
    this.waitingMs += this.o.io.now() - this.listeningAt;
    this.listeningAt = null;
  }

  private async playback(bursts: Q6Burst[], what: string, kind: 'initial' | 'repair' | 'poll', epoch: number): Promise<number | null> {
    if (this.done || this.epoch !== epoch) return null;
    const queuedAt = this.o.io.now();
    if (!this.o.v82) this.ev('playback-started');
    try {
      const result = await this.o.io.play(bursts);
      const dt = result?.airMs ?? (this.o.io.now() - queuedAt);
      const at = result ? result.startedAt : queuedAt;
      if (at !== null) this.firstAudioAt ??= at;
      const control = result?.controlMs ?? (kind === 'poll' ? dt : 0);
      this.airMs += dt;
      this.controlMs += control;
      if (kind === 'repair') this.repairAirMs += dt - control;
      if (kind === 'initial') this.firstPassMs = (this.firstPassMs ?? 0) + dt - control;
      if (at !== null) {
        this.airLog.push({ start: Math.round(at - this.t0), end: Math.round(at - this.t0 + dt), what });
        if (this.airLog.length > MAX_EVENTS) this.airLog.shift();
      }
      if (this.done) this.o.onUpdate?.();
      return dt;
    } catch (e) {
      if (!this.done && this.epoch === epoch) this.fail(`Playback failed: ${(e as Error).message}`);
      return null;
    }
  }

  private async send(bursts: Q6Burst[], status: string, what: string, repair = false): Promise<void> {
    if (this.done) return;
    this.finishWaiting();
    const my = ++this.epoch;
    this.clearTimer();
    this.state = 'sending';
    this.sendingKind = repair ? 'repair' : 'initial';
    this.status = status;
    this.polls = 0;
    this.heardThisPass = false;
    this.ev('pass-queued', what);
    this.o.onUpdate?.();
    const dt = await this.playback(bursts, what, repair ? 'repair' : 'initial', my);
    if (dt === null || my !== this.epoch || this.done) return;
    this.ev('playback-completed', `${(dt / 1000).toFixed(2)} s`);
    this.listen(my);
  }

  private listen(my: number): void {
    if (this.done || my !== this.epoch) return;
    this.state = 'listening';
    this.listenStart = this.o.io.now();
    this.listeningAt = this.listenStart;
    this.listenDeadline = this.listenStart + this.listenMs;
    this.extensions = 0;
    this.status = this.polls ? `Listening for recovery requests (asked again, ${this.polls}/${this.maxPolls})` : 'Initial transmission complete — listening for recovery requests';
    if (this.pass > 1 && !this.polls) this.status = 'Repair sent — listening for the receiver\'s answer';
    this.ev('listening', `${this.listenMs} ms`);
    this.o.onUpdate?.();
    this.clearTimer();
    if (this.o.v82 && this.microphoneUnavailable) this.noAnswer();
    else this.armListenTimer(my, this.listenMs);
  }

  private armListenTimer(my: number, ms: number): void {
    this.clearTimer();
    this.timer = this.o.io.setTimer(ms, () => {
      this.timer = null;
      if (my !== this.epoch || this.state !== 'listening') return;
      this.ev('listen-timeout');
      this.noAnswer();
    });
  }

  /**
   * V8.1: a preamble was acquired on the control band while listening. If the window would
   * close before that burst (a reply copy) can be received and decoded, extend it once per
   * copy — at most 3 times — instead of polling over the answer.
   */
  noteActivity(): void {
    if (!this.v81 || this.done || this.state !== 'listening' || this.guard || this.timer === null) return;
    const now = this.o.io.now();
    // Our own last burst's tail: not an answer (the receiver waits REPLY_TURNAROUND_MS).
    if (now - this.listenStart < REPLY_TURNAROUND_MS) return;
    const need = now + q6ControlAirtimeMs(5 + 2 * MAX_NEED_GROUPS_TYPICAL + 16) + LATENCY_MS;
    if (need <= this.listenDeadline || this.extensions >= 3) return;
    this.extensions++;
    this.listenDeadline = need;
    this.ev('listen-extended', `answer arriving: window extended by ${Math.round(need - now)} ms`);
    this.armListenTimer(this.epoch, need - now);
  }

  /** The listen window ended (or an unreadable answer arrived): poll, blind pass, or give up. */
  private noAnswer(): void {
    if (this.atCheckpoint && !this.o.v82) return this.sendProactive();
    // V8.1 bounded recovery: after the blind pass, with nothing at all heard from the receiver
    // during the whole transfer (no answer, not even an undecodable preamble), one poll is
    // enough to ask once more; further polls would only extend an unconfirmable transfer.
    const silent = this.v81 && this.blindPasses > 0 && this.answersHeard === 0 && this.undecoded === 0;
    if (!(this.o.v82 && this.microphoneUnavailable) && this.polls < (silent ? Math.min(1, this.maxPolls) : this.maxPolls)) return void this.poll();
    if (!this.o.v82 && this.adaptive && (this.o.blind ?? true) && !this.heardThisPass && this.blindPasses < 1 && this.blindPass()) return;
    this.finishWaiting();
    this.terminalAt = this.o.io.now();
    this.state = 'unconfirmed';
    this.status = 'No answer from the receiver: delivery not confirmed (the receiver may still have rebuilt the file from the recovery packets)';
    this.ev('unconfirmed');
    this.o.onUpdate?.();
  }

  /** Re-send only the TRAILER of the current pass: asks the receiver to answer again. */
  private async poll(): Promise<void> {
    if (this.done) return;
    this.finishWaiting();
    const my = ++this.epoch;
    this.clearTimer();
    this.polls++;
    this.state = 'sending';
    this.sendingKind = 'poll';
    this.ev('poll', `${this.polls}/${this.maxPolls}`);
    this.o.onUpdate?.();
    const tr = this.trailerMode([this.o.plan.trailerBurst(this.trailer)]);
    if (await this.playback(tr, `poll ${this.polls}`, 'poll', my) === null || my !== this.epoch || this.done) return;
    this.listen(my);
  }

  /**
   * V7.2: nothing at all heard after the polls (reverse channel lost, or the receiver never
   * heard a TRAILER). One pass of NEW repair packets for every group in the most robust
   * mode, with META, bounded to about 1.5× the first pass's air time; then poll again.
   */
  private blindPass(): boolean {
    const plan = this.o.plan, l = plan.layout;
    if (!l) return false;
    const ladder = plan.repairLadder;
    const modeId = ladder[ladder.length - 1];
    const mode = Q6_MODES[modeId];
    const first = plan.airtime(plan.bursts());
    const per = plan.airtime([plan.repairBurst(0, 0)].map((b) => ({ ...b, modeId }))) - 0.12;
    let budget = Math.max(1, Math.floor((1.5 * first) / Math.max(0.1, per)));
    const needs: Array<{ g: number; from: number; count: number }> = [];
    for (let g = 0; g < l.G && budget > 0; g++) {
      const K = groupSize(l, g);
      const want = Math.min(budget, plan.firstPassRepairs(g) + Math.max(1, Math.ceil(K / 4)), MAX_REPAIR - this.next[g]);
      if (want <= 0) continue;
      needs.push({ g, from: this.next[g], count: want });
      this.next[g] += want;
      budget -= want;
    }
    if (!needs.length) return false;
    const total = needs.reduce((a, n) => a + n.count, 0);
    this.blindPasses++;
    this.extraRepairs += total;
    this.lastRepairMode = mode.label;
    this.level = ladder.length - 1;
    this.lastSent = total;
    this.pass++;
    this.ev('blind-pass', `${total} repair packet(s) in ${mode.label}, no answer heard`);
    const bursts = plan.repairPass(needs, { meta: true, modeId, trailer: this.trailer });
    void this.send(bursts, `No answer heard — sending ${total} extra recovery packet(s) in the most robust modulation`, `blind pass: ${bursts.length} bursts`, true);
    return true;
  }

  noteMicrophone(detail: string, unavailable = false): void {
    if (this.done) return;
    this.ev('microphone', detail);
    if (!this.o.v82 || !unavailable) return;
    this.microphoneUnavailable = true;
    if (this.state === 'listening' && !this.guard) {
      this.clearTimer();
      this.noAnswer();
    }
  }

  noteRejectedFeedback(detail: string): void {
    if (!this.done) this.ev('answer-ignored', detail);
  }

  /** V7.2: a burst was acquired while listening but could not be decoded (likely the answer). */
  noteUndecoded(stage: string): void {
    if (this.done || this.state !== 'listening') return;
    // The tail of our own last burst (room echo, decode latency) cannot be the answer:
    // the receiver waits REPLY_TURNAROUND_MS after decoding our TRAILER.
    if (this.o.io.now() - this.listenStart < REPLY_TURNAROUND_MS + LATENCY_MS) return;
    this.undecoded++;
    this.heardThisPass = true;
    this.ev('answer-detected-undecoded', stage);
    if (this.o.v82 || !this.adaptive || this.guard) return;
    // Ask again now instead of waiting for the window to expire. Allow the rest of a
    // possible second copy to arrive first (one reply air time).
    const my = this.epoch;
    this.clearTimer();
    this.timer = this.o.io.setTimer(q6ControlAirtimeMs(7) + 150, () => {
      this.timer = null;
      if (my !== this.epoch || this.state !== 'listening') return;
      this.noAnswer();
    });
  }

  /**
   * A decoded repair message whose CONTROL transferId is this transfer's. `seq`: the
   * CONTROL frame's sequence number (V7.2 receivers send an even first copy and an odd
   * second copy).
   */
  handle(m: RepairMessage, seq?: number): void {
    if (!this.started || this.done) return;
    if (this.o.v82 && (m.nonce !== this.scope?.nonce || (m.pass & 0xff) !== (this.pass & 0xff) || this.state !== 'listening')) {
      this.ev('answer-ignored', `${m.type} for pass ${m.pass} while ${this.state} (pass ${this.pass})`);
      return;
    }
    // V8.1: DONE is absorbing — whatever the pass (a late answer) or our state.
    if (this.v81 && m.type === 'done') {
      this.answersHeard++;
      this.heardThisPass = true;
      return this.confirm(m.pass);
    }
    if ((m.pass & 0xff) !== (this.pass & 0xff)) {
      this.ev('answer-ignored', `${m.type} for pass ${m.pass} (current ${this.pass})`);
      return;
    }
    if (this.state !== 'listening' && !(this.state === 'sending' && this.polls > 0)) {
      this.ev('answer-ignored', `${m.type} while ${this.state}`);
      return;
    }
    this.answersHeard++;
    this.heardThisPass = true;
    if (m.type === 'done') return this.confirm(m.pass);
    if (this.o.v82 && ((!m.noMeta && !m.needs.length) || new Set(m.needs.map((n) => n.g)).size !== m.needs.length ||
      m.needs.some((n) => n.g >= (this.o.plan.layout?.G ?? 0) || n.need < 1))) {
      this.ev('answer-ignored', 'invalid reconstruction deficit');
      return;
    }
    const total = m.needs.reduce((a, n) => a + n.need, 0);
    this.ev('answer-decoded', `NEED ${total}${m.noMeta ? ' + file description' : ''}${seq !== undefined ? ` (copy ${seq % 2 ? 2 : 1})` : ''}`);
    if (this.o.v82 && this.guard && seq !== undefined && seq % 2 === 0) return;
    if (this.adaptive && seq !== undefined && seq % 2 === 0 && !this.guard) {
      // First copy: the second follows immediately; do not transmit over it.
      const my = this.epoch;
      this.clearTimer();
      this.ev('waiting-second-copy');
      this.guard = {
        m,
        timer: this.o.io.setTimer(q6ControlAirtimeMs(5 + 2 * m.needs.length + (this.scope ? REPAIR_NONCE_BYTES : 0) + (this.o.v82 && this.o.authenticated ? 16 : 0)) + 150, () => {
          if (my !== this.epoch || !this.guard) return;
          const g = this.guard.m;
          this.guard = null;
          this.respond(g);
        }),
      };
      this.o.onUpdate?.();
      return;
    }
    if (this.guard) {
      // Second copy arrived: respond now.
      this.clearGuard();
    }
    this.respond(m);
  }

  private confirm(pass: number): void {
    const wasSending = this.state === 'sending';
    this.ev('answer-decoded', `DONE${(pass & 0xff) !== (this.pass & 0xff) ? ` (for pass ${pass}, current ${this.pass})` : ''}`);
    if (!this.o.v82 && this.pass === 1 && this.firstPassLoss === null) this.firstPassLoss = 0;
    this.clearGuard();
    this.clearTimer();
    this.epoch++;
    this.atCheckpoint = false;
    this.finishWaiting();
    this.terminalAt = this.o.io.now();
    this.state = 'confirmed';
    this.confirmedMs = this.o.io.now() - this.t0;
    this.status = `Delivered — the receiver verified the SHA-256 (${(this.confirmedMs / 1000).toFixed(2)} s)`;
    this.ev('confirmed');
    if (wasSending && this.v81 && this.o.io.abort) {
      this.ev('playback-aborted', 'delivery confirmed during playback');
      this.o.io.abort();
    }
    this.o.onUpdate?.();
  }

  private clearGuard(): void {
    if (this.guard) this.o.io.clearTimer(this.guard.timer);
    this.guard = null;
  }

  private respond(m: RepairMessage): void {
    if (m.type !== 'need' || this.done) return;
    this.needsHeard++;
    const plan = this.o.plan;
    const l = plan.layout;
    if (!l) return this.fail('The receiver asked for recovery data, but this transfer has no recovery layout');
    if (this.repairPasses >= (this.o.maxRepairPasses ?? 4)) return this.fail(`Still incomplete after ${this.repairPasses} recovery rounds`);
    // Requested groups (or, without a list, every group: the receiver knows nothing yet).
    const list = (m.needs.length || this.o.v82) ? m.needs.filter((n) => n.g < l.G && n.need > 0) : Array.from({ length: l.G }, (_, g) => ({ g, need: Math.max(1, plan.firstPassRepairs(g)) }));
    const needTotal = list.reduce((a, n) => a + n.need, 0);
    const ladder = plan.repairLadder;
    // V8.1: the round answering a NEED at the checkpoint replaces V8's proactive recovery
    // packets, which were always sent in the data mode: it stays in the data mode (later rounds
    // escalate as before). Escalating it made every requested packet DBPSK on lossy channels.
    const cpRound = this.atCheckpoint && this.repairPasses === 0 && this.blindPasses === 0;
    let level = 0;
    let pHat = 0.2;
    if (this.adaptive && list.length > 0) {
      // Loss of the pass just answered.
      // Smoothed estimate (lost + ½) / (sent + 1): a handful of packets is weak evidence.
      let lost: number, sent: number;
      if (this.repairPasses === 0 && this.blindPasses === 0 && this.atCheckpoint) {
        // V8.1: answered at the checkpoint: only the data packets were sent.
        sent = l.n;
        lost = m.needs.length ? Math.min(sent, needTotal) : sent;
      } else if (this.repairPasses === 0 && this.blindPasses === 0) {
        sent = l.n + plan.repairCount;
        lost = m.needs.length ? Math.min(sent, plan.repairCount + needTotal) : sent;
      } else {
        sent = Math.max(1, this.lastSent);
        lost = Math.min(sent, Math.max(0, sent - Math.max(0, (this.lastNeed ?? needTotal) - needTotal)));
      }
      const loss = (lost + 0.5) / (sent + 1);
      this.lastLoss = lost / sent;
      if (this.repairPasses === 0 && this.blindPasses === 0) this.firstPassLoss = this.lastLoss;
      const base = Math.max(0, this.level);
      // One step more robust per round after a clear loss, never two (V7.2 simulations:
      // where DQPSK r¾ loses 55–90 % of its bursts, DQPSK r½ loses ≈ 10–55 % at half the air
      // time of DBPSK r½; jumping straight to DBPSK after a near-total r¾ loss cost ≈ 10 s
      // more repair air time at 1 KiB in reverberation). A failed round climbs again.
      const step = loss > 0.15 && (!cpRound || this.o.v82) ? 1 : 0;
      level = Math.min(ladder.length - 1, base + step);
      // A repair round that made no progress at all: never repeat the same mode.
      if (this.level >= 0 && this.lastNeed !== null && needTotal >= this.lastNeed) level = Math.min(ladder.length - 1, Math.max(level, this.level + 1));
      // Loss expected at the chosen mode: measured loss if unchanged, ÷3 per step more robust.
      pHat = Math.min(0.5, Math.max(0.1, loss / 3 ** (level - base)));
    }
    const needs: Array<{ g: number; from: number; count: number }> = [];
    let total = 0;
    for (const { g, need } of list) {
      const K = groupSize(l, g);
      const n = Math.min(need, K);
      // Margin: the repair pass itself may lose packets.
      const margin = this.adaptive ? Math.max(1, Math.ceil((n * pHat) / (1 - pHat))) : Math.max(1, Math.ceil(need / 4));
      const count = Math.min(n + margin, MAX_REPAIR - this.next[g]);
      if (count <= 0) return this.fail(`Recovery packets exhausted for group ${g}`);
      needs.push({ g, from: this.next[g], count });
      this.next[g] += count;
      total += count;
    }
    this.lastNeed = needTotal;
    this.lastSent = total;
    this.repairPasses++;
    this.atCheckpoint = false;
    let modeId: number | undefined;
    let robust = false;
    if (this.adaptive) {
      this.level = level;
      modeId = ladder[level];
      robust = level > 0;
    } else {
      // V7.1 escalation: the first requested round uses the data mode, later rounds the metadata mode.
      robust = this.repairPasses >= 2 && plan.profile.metaMode.id !== plan.profile.mode.id;
    }
    if (robust) this.robustPasses++;
    const mode = modeId !== undefined ? Q6_MODES[modeId] : robust ? plan.profile.metaMode : plan.profile.mode;
    this.lastRepairMode = mode.label;
    this.extraRepairs += total;
    this.pass++;
    this.ev('repair-scheduled', `${total} new repair packet(s) for ${list.length} group(s) in ${mode.label}${this.lastLoss !== null ? `, measured loss ${Math.round(this.lastLoss * 100)} %` : ''}`);
    const bursts = plan.repairPass(needs, { meta: m.noMeta, repeatMeta: !this.o.v82 || m.noMeta, robust: modeId === undefined && robust, modeId, trailer: this.trailer });
    void this.send(bursts, `Repair request decoded — sending missing data: ${total} recovery packet(s)${m.noMeta ? ' and the file description' : ''} (round ${this.repairPasses}, ${mode.label})`, `repair round ${this.repairPasses}: ${bursts.length} bursts`, true);
  }

  cancel(): void {
    if (this.done) return;
    this.epoch++;
    this.clearTimer();
    this.clearGuard();
    this.finishWaiting();
    this.terminalAt = this.o.io.now();
    this.state = 'cancelled';
    this.o.io.abort?.();
    this.status = 'Cancelled';
    this.ev('cancelled');
    this.o.onUpdate?.();
  }

  private fail(why: string): void {
    this.epoch++;
    this.clearTimer();
    this.clearGuard();
    this.finishWaiting();
    this.terminalAt = this.o.io.now();
    this.state = 'failed';
    this.status = why;
    this.ev('failed', why);
    this.o.onUpdate?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
  }

  private phase(): SenderPhase {
    switch (this.state) {
      case 'confirmed': return 'delivered';
      case 'unconfirmed': return 'unconfirmed';
      case 'failed': return 'failed';
      case 'cancelled': return 'cancelled';
      case 'sending': return this.sendingKind === 'repair' ? 'repairing' : this.sendingKind === 'poll' ? 'awaiting-confirmation' : 'transmitting';
      default:
        if (this.guard) return 'repair-requested';
        return this.pass > 1 || this.polls > 0 ? 'awaiting-confirmation' : 'listening';
    }
  }

  snapshot(): RepairSenderSnapshot {
    return {
      phase: this.phase(),
      airLog: this.airLog.slice(),
      checkpoint: this.usedCheckpoint,
      state: this.state,
      pass: this.pass,
      status: this.status,
      repairPasses: this.repairPasses,
      extraRepairs: this.extraRepairs,
      robustPasses: this.robustPasses,
      blindPasses: this.blindPasses,
      polls: this.polls,
      needsHeard: this.needsHeard,
      answersHeard: this.answersHeard,
      undecodedAnswers: this.undecoded,
      lastNeed: this.lastNeed,
      lastRepairMode: this.lastRepairMode,
      lastLoss: this.lastLoss,
      firstPassLoss: this.firstPassLoss,
      listenMs: this.listenMs,
      timing: { firstPassMs: this.firstPassMs, confirmedMs: this.confirmedMs, airMs: this.airMs, repairAirMs: this.repairAirMs,
        controlMs: this.controlMs, preparationMs: this.firstAudioAt === null ? null : this.firstAudioAt - this.t0,
        waitingMs: this.waitingMs + (this.listeningAt === null ? 0 : this.o.io.now() - this.listeningAt),
        sessionMs: this.terminalAt === null ? null : this.terminalAt - this.t0 },
      events: this.events.slice(),
    };
  }
}

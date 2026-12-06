/**
 * V8.3 stabilisation: randomized adversarial schedules against the real V8.2 RepairSender
 * state machine (abstract IO, virtual clock). Invariants checked on every schedule:
 *
 *  1. A terminal state (confirmed / unconfirmed / failed / cancelled) never changes.
 *  2. No playback starts after a terminal state.
 *  3. With V8.2 scoping, 'confirmed' requires a DONE carrying this transfer's nonce.
 *  4. Statistics are consistent: confirmedMs set iff confirmed (and ≤ sessionMs); sessionMs set
 *     when terminal; waiting, air and control times non-negative and bounded by the session.
 *  5. Liveness: with no further input the sender reaches a terminal state within 10 minutes
 *     of virtual time (no hang), and leaves no timer that later changes its state.
 */
import { describe, expect, it } from 'vitest';
import { Q6Plan } from '../src/modem/quiet6/plan';
import { getQ6Profile } from '../src/modem/quiet6/params';
import { RepairSender, type RepairSendState } from '../src/v71/repairSender';
import type { RepairMessage } from '../src/v71/repairMessages';
import { mulberry32 } from '../src/utils/hash';
import { randomBytes } from './helpers';

const TERMINAL: RepairSendState[] = ['confirmed', 'unconfirmed', 'failed', 'cancelled'];

class Clock {
  t = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; cb: () => void }>();
  setTimer(ms: number, cb: () => void): number {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + Math.max(0, ms), cb });
    return id;
  }
  clearTimer(id: number): void {
    this.timers.delete(id);
  }
  get pending(): number {
    return this.timers.size;
  }
  /** Advance to `until`, firing timers in order; microtasks run between timers. */
  async advance(until: number): Promise<void> {
    for (;;) {
      await flush();
      let next: [number, { at: number; cb: () => void }] | null = null;
      for (const e of this.timers) if (!next || e[1].at < next[1].at) next = e;
      if (!next || next[1].at > until) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].cb();
    }
    this.t = Math.max(this.t, until);
    await flush();
  }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function planFor(size: number, profileKey: 'q6-speed' | 'q6-auto' | 'q6-robust') {
  return Q6Plan.create({ name: 'f.bin', mime: 'application/octet-stream', bytes: randomBytes(size, size) }, {
    profile: getQ6Profile(profileKey)!, maxFileSize: 1 << 20, tid: 0x7101, protection: { ratio: 0.25, min: 2, groupMax: 32 }, compression: 'off',
  });
}

async function schedule(seed: number, plan: Q6Plan) {
  const r = mulberry32(seed);
  const clock = new Clock();
  const nonce = (r() * 2 ** 32) >>> 0;
  let terminalAt: number | null = null;
  let terminalState: RepairSendState | null = null;
  let playsAfterTerminal = 0;
  let validDoneSent = false;
  let aborts = 0;
  let playing: { resolve: () => void; timer: number } | null = null;
  const sender = new RepairSender({
    plan, nonce, v81: true, v82: true, authenticated: r() < 0.5, pressedAt: 0, listenMs: 1500 + Math.floor(r() * 2000),
    io: {
      now: () => clock.t,
      setTimer: (ms, cb) => clock.setTimer(ms, cb),
      clearTimer: (id) => clock.clearTimer(id),
      abort: () => { aborts++; if (playing) { clock.clearTimer(playing.timer); const p = playing; playing = null; p.resolve(); } },
      play: (bursts) => {
        if (terminalState) playsAfterTerminal++;
        const ms = bursts.length * (300 + r() * 500);
        // Some playbacks fail outright (audio device lost).
        if (r() < 0.03) return Promise.reject(new Error('audio device lost'));
        return new Promise<void>((resolve) => {
          const timer = clock.setTimer(ms, () => { playing = null; resolve(); });
          playing = { resolve, timer };
        });
      },
    },
    onUpdate: () => {
      if (TERMINAL.includes(sender.state)) {
        if (terminalState === null) { terminalState = sender.state; terminalAt = clock.t; }
        else expect(sender.state, `seed ${seed}: terminal state changed`).toBe(terminalState);
      }
    },
  });
  sender.start();
  // Adversarial input for up to 40 s of virtual time.
  const steps = 5 + Math.floor(r() * 25);
  for (let k = 0; k < steps; k++) {
    await clock.advance(clock.t + r() * 2500);
    const pick = r();
    const pass = r() < 0.7 ? sender.snapshot().pass : Math.floor(r() * 6);
    const goodNonce = r() < 0.75;
    const msg = (m: RepairMessage) => sender.handle({ ...m, nonce: goodNonce ? nonce : (nonce ^ 0x5a5a5a5a) >>> 0 }, Math.floor(r() * 4));
    if (pick < 0.15) {
      if (goodNonce && (pass & 0xff) === (sender.snapshot().pass & 0xff) && sender.state === 'listening') validDoneSent = true;
      msg({ type: 'done', pass });
    } else if (pick < 0.5) {
      msg({ type: 'need', pass, noMeta: r() < 0.2, needs: Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({ g: Math.floor(r() * 4), need: Math.floor(r() * 40) })) });
    } else if (pick < 0.6) sender.noteActivity();
    else if (pick < 0.66) sender.noteUndecoded(['preamble', 'header', 'crc'][Math.floor(r() * 3)]);
    else if (pick < 0.7) sender.noteMicrophone('microphone interrupted', r() < 0.5);
    else if (pick < 0.72) sender.cancel();
    else if (pick < 0.74) sender.noteRejectedFeedback('authentication failed');
  }
  // Liveness: no more input.
  await clock.advance(clock.t + 10 * 60 * 1000);
  const s = sender.snapshot();
  return { s, terminalState, terminalAt, playsAfterTerminal, validDoneSent, pending: clock.pending, aborts, clock, sender };
}

describe('V8.3 sender state machine under adversarial schedules', () => {
  for (const [label, size, profile] of [['one burst', 120, 'q6-auto'], ['multi-packet Speed', 3000, 'q6-speed'], ['multi-packet Automatic', 2000, 'q6-auto'], ['Reliability', 1500, 'q6-robust']] as const) {
    it(`${label}: invariants hold over 60 random schedules`, async () => {
      const plan = await planFor(size, profile);
      const outcomes: Record<string, number> = {};
      for (let seed = 1; seed <= 60; seed++) {
        const o = await schedule(seed * 7919 + size, plan);
        const st = o.s.state;
        outcomes[st] = (outcomes[st] ?? 0) + 1;
        expect(TERMINAL, `seed ${seed}: not terminal after 10 min (${st})`).toContain(st);
        expect(st).toBe(o.terminalState);
        expect(o.playsAfterTerminal, `seed ${seed}: playback after terminal`).toBe(0);
        if (st === 'confirmed') expect(o.validDoneSent, `seed ${seed}: confirmed without a valid DONE`).toBe(true);
        const t = o.s.timing;
        expect(t.confirmedMs !== null, `seed ${seed}: confirmedMs`).toBe(st === 'confirmed');
        expect(t.sessionMs, `seed ${seed}: sessionMs`).not.toBeNull();
        if (t.confirmedMs !== null) expect(t.confirmedMs).toBeLessThanOrEqual(t.sessionMs! + 1);
        for (const v of [t.airMs, t.repairAirMs, t.controlMs, t.waitingMs]) expect(v).toBeGreaterThanOrEqual(0);
        expect(t.waitingMs).toBeLessThanOrEqual(t.sessionMs! + 1);
        // No timer left behind changes anything.
        const before = JSON.stringify([o.s.state, o.s.pass, o.s.polls, o.s.repairPasses]);
        await o.clock.advance(o.clock.t + 3600_000);
        const after = o.sender.snapshot();
        expect(JSON.stringify([after.state, after.pass, after.polls, after.repairPasses]), `seed ${seed}: changed after terminal`).toBe(before);
      }
      // The schedules must actually exercise more than one ending.
      expect(Object.keys(outcomes).length).toBeGreaterThan(1);
      console.log(label, outcomes);
    });
  }
});

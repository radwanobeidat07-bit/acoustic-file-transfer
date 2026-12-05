/**
 * Bidirectional acoustic simulator for V3 sessions (Stage D).
 *
 * Two endpoints, each with its own ReceiverEngine (microphone decoder) and session
 * state machine, exchange *rendered audio* through independently configurable forward
 * (sender → receiver) and reverse channels, on a shared sample clock. Each endpoint
 * also hears an attenuated copy of its own transmissions (self-echo), so direction
 * filtering is exercised. No control message is ever passed as an object.
 */
import { PROFILES } from '../src/modem/profiles';
import type { Preference, TxConfig } from '../src/protocol/adaptive/linkController';
import type { LinkCache, StrategyChoice } from '../src/protocol/adaptive/strategy';
import type { SessionIO } from '../src/protocol/session/air';
import { localCapabilities, V3_PROFILE } from '../src/protocol/session/links';
import { ReceiverSession } from '../src/protocol/session/receiverSession';
import { SenderSession } from '../src/protocol/session/senderSession';
import { ReceiverEngine } from '../src/transfer/engine';
import { TransmissionPlan } from '../src/transfer/sender';
import { gaussian } from './helpers';
import { mulberry32 } from '../src/utils/hash';

const SR = 48000;
export type SimChannel = (x: Float32Array, startSec: number) => Float32Array;

interface Segment {
  start: number;
  samples: Float32Array;
}

class Endpoint {
  segments: Segment[] = [];
  busyUntil = 0;
  constructor(
    readonly engine: ReceiverEngine,
    readonly noiseRms: number,
    readonly rnd: () => number,
  ) {}
}

export interface SimOptions {
  forward?: SimChannel;
  reverse?: SimChannel;
  noiseSender?: number;
  noiseReceiver?: number;
  selfEcho?: number;
  outputLatencyMs?: number;
  /** Extra delay before a transmission reaches the *other* device's decoder (mic + processing). */
  inputLatencyMs?: number;
  seed?: number;
  /** Fault injection: return true to silently drop endpoint a's/b's n-th transmission (nothing reaches the other side). */
  dropTx?: (who: 'a' | 'b', n: number) => boolean;
}

export class AcousticSim {
  t = 0;
  private timers: Array<{ at: number; id: number; cb: () => void }> = [];
  private nextTimer = 1;
  private txWaiters: Array<{ end: number; resolve: () => void; who: 'a' | 'b' }> = [];
  /** Segments of each endpoint's transmissions still playing (for abort). */
  private active: Record<'a' | 'b', Segment[]> = { a: [], b: [] };
  private txCount = { a: 0, b: 0 };
  /** Transmissions dropped by fault injection. */
  dropped = 0;
  readonly a: Endpoint;
  readonly b: Endpoint;

  constructor(
    aEngine: ReceiverEngine,
    bEngine: ReceiverEngine,
    private readonly o: SimOptions = {},
  ) {
    const r = mulberry32(o.seed ?? 1);
    this.a = new Endpoint(aEngine, o.noiseSender ?? 0.0005, mulberry32(Math.floor(r() * 1e9)));
    this.b = new Endpoint(bEngine, o.noiseReceiver ?? 0.0005, mulberry32(Math.floor(r() * 1e9)));
  }

  io(self: 'a' | 'b'): SessionIO {
    const me = self === 'a' ? this.a : this.b;
    const other = self === 'a' ? this.b : this.a;
    const channel = self === 'a' ? (this.o.forward ?? ((x) => x)) : (this.o.reverse ?? ((x) => x));
    return {
      now: () => (this.t / SR) * 1000,
      setTimer: (ms, cb) => {
        const id = this.nextTimer++;
        this.timers.push({ at: this.t + Math.max(1, Math.round((ms / 1000) * SR)), id, cb });
        return id;
      },
      clearTimer: (id) => {
        this.timers = this.timers.filter((x) => x.id !== id);
      },
      transmit: (samples) => {
        const start = Math.max(this.t, me.busyUntil) + Math.round(((this.o.outputLatencyMs ?? 15) / 1000) * SR);
        me.busyUntil = start + samples.length;
        const n = this.txCount[self]++;
        const lat = Math.round(((this.o.inputLatencyMs ?? 0) / 1000) * SR);
        if (this.o.dropTx?.(self, n)) this.dropped++;
        else {
          const seg = { start: start + lat, samples: channel(samples, start / SR), lat };
          other.segments.push(seg);
          this.active[self].push(seg);
        }
        if ((this.o.selfEcho ?? 0.4) > 0) {
          const seg = { start, samples: samples.map((v) => v * (this.o.selfEcho ?? 0.4)), lat: 0 };
          me.segments.push(seg);
          this.active[self].push(seg);
        }
        return new Promise<void>((resolve) => this.txWaiters.push({ end: start + samples.length, resolve, who: self }));
      },
    };
  }

  /** Stop endpoint `self`'s playback now (like AcousticPlayer.stop): the rest of its audio is never heard. */
  abort(self: 'a' | 'b'): void {
    const me = self === 'a' ? this.a : this.b;
    for (const seg of this.active[self]) {
      const keep = Math.max(0, Math.min(seg.samples.length, this.t + (seg as Segment & { lat: number }).lat - seg.start));
      seg.samples = seg.samples.subarray(0, keep);
    }
    this.active[self] = [];
    me.busyUntil = Math.min(me.busyUntil, this.t);
    const mine = this.txWaiters.filter((w) => w.who === self);
    this.txWaiters = this.txWaiters.filter((w) => w.who !== self);
    for (const w of mine) w.resolve();
  }

  private input(e: Endpoint, from: number, n: number): Float32Array {
    const out = new Float32Array(n);
    for (const s of e.segments) {
      const a = Math.max(from, s.start);
      const b = Math.min(from + n, s.start + s.samples.length);
      for (let t = a; t < b; t++) out[t - from] += s.samples[t - s.start];
    }
    if (e.noiseRms > 0) for (let i = 0; i < n; i++) out[i] += e.noiseRms * gaussian(e.rnd);
    e.segments = e.segments.filter((s) => s.start + s.samples.length > from + n);
    return out;
  }

  /** Advance simulated time until `done()` or `maxSec` seconds have passed. */
  async run(done: () => boolean, maxSec: number): Promise<void> {
    const chunk = 1024;
    const limit = this.t + maxSec * SR;
    while (this.t < limit && !done()) {
      this.a.engine.push(this.input(this.a, this.t, chunk));
      this.b.engine.push(this.input(this.b, this.t, chunk));
      this.t += chunk;
      for (;;) {
        this.timers.sort((x, y) => x.at - y.at);
        const due = this.timers[0];
        if (!due || due.at > this.t) break;
        this.timers.shift();
        due.cb();
      }
      for (const k of ['a', 'b'] as const) this.active[k] = this.active[k].filter((sg) => sg.start + sg.samples.length > this.t);
      const ready = this.txWaiters.filter((w) => w.end <= this.t);
      this.txWaiters = this.txWaiters.filter((w) => w.end > this.t);
      for (const w of ready) w.resolve();
      await new Promise((r) => setImmediate(r));
    }
  }
}

export interface SessionPairOptions extends SimOptions {
  bytes: Uint8Array;
  preference?: Preference;
  fixed?: TxConfig;
  adaptive?: boolean;
  probe?: 'auto' | 'always' | 'never';
  compression?: 'auto' | 'off';
  experimental256?: boolean;
  receiverRate?: number;
  maxPollRetries?: number;
  strategy?: StrategyChoice;
  cache?: LinkCache | null;
  timing?: 'v3.0' | 'v3.1' | 'v3.2';
  /** Receiver session timing (defaults to `timing`): e.g. a V3.0 sender talking to a V3.1 receiver. */
  receiverTiming?: 'v3.0' | 'v3.1' | 'v3.2';
  turnaroundMs?: number;
}

export interface SessionPair {
  sim: AcousticSim;
  sender: SenderSession;
  receiver: ReceiverSession;
  rxEngine: ReceiverEngine;
  plan: TransmissionPlan;
}

/** Build a sender/receiver pair connected through the simulator. */
export async function sessionPair(o: SessionPairOptions): Promise<SessionPair> {
  const caps = localCapabilities(48000, 1 << 20, true);
  const plan = await TransmissionPlan.create(
    { name: 'v3.bin', mime: 'application/octet-stream', bytes: o.bytes },
    { profile: V3_PROFILE, packetSize: V3_PROFILE.packetSize, metaInterval: 1 << 30, maxFileSize: 1 << 20, compression: o.compression ?? 'off' },
  );
  let sender: SenderSession | null = null;
  let receiver: ReceiverSession | null = null;
  const txEngine = new ReceiverEngine({ profiles: PROFILES, sampleRate: SR, maxFileSize: 1 << 20, acceptData: false }, (e) => {
    if (e.kind === 'control') sender?.handleControl(e.frame, e.origin);
    else if (e.kind === 'sync' && e.link !== 'q6') sender?.handleSync(e.link);
  });
  const rxEngine = new ReceiverEngine({ profiles: PROFILES, sampleRate: SR, maxFileSize: 1 << 20 }, (e) => {
    if (e.kind === 'control') receiver?.handleControl(e.frame, e.origin);
    else if (e.kind === 'burst') receiver?.handleBurst(e.info, e.transferIds);
    else if (e.kind === 'receiver') receiver?.handleReceiverEvent(e.event);
  });
  const sim = new AcousticSim(txEngine, rxEngine, o);
  receiver = new ReceiverSession({ io: sim.io('b'), receiver: rxEngine.receiver, caps, timing: o.receiverTiming ?? o.timing, turnaroundMs: o.turnaroundMs });
  sender = new SenderSession({
    io: sim.io('a'),
    plan,
    preference: o.preference ?? 'auto',
    caps,
    fixed: o.fixed,
    adaptive: o.adaptive,
    probe: o.probe,
    experimental256: o.experimental256,
    maxPollRetries: o.maxPollRetries,
    strategy: o.strategy,
    cache: o.cache,
    timing: o.timing,
    turnaroundMs: o.turnaroundMs,
    // Like the browser worker: the sender decodes MFSK only while the session needs it.
    onUpdate: () => txEngine.setMfskEnabled(sender?.listensForMfsk ?? true),
  });
  txEngine.setMfskEnabled(sender.listensForMfsk);
  return { sim, sender, receiver, rxEngine, plan };
}

export function finished(p: SessionPair): boolean {
  return ['complete', 'failed', 'cancelled', 'interrupted'].includes(p.sender.state);
}

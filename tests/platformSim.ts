/**
 * Deterministic virtual acoustic environment for PlatformNode tests.
 *
 * PROTOCOL SIMULATION by default: frames travel as bytes with their computed air time,
 * propagation delay (distance / 343 m/s), per-link range and loss, carrier sensing and
 * collisions (two transmissions overlapping in time on overlapping physical channels are
 * both lost at a receiver that hears both). With `phy: 'waveform'` every delivered frame is
 * additionally rendered with the real V6 modulator, attenuated, noised and decoded by a full
 * ReceiverEngine; only what decodes is delivered (per-frame waveform channel — overlapping
 * signals are not mixed in that mode).
 */
import { appAirtimeMs, renderApp } from '../src/platform/air';
import { channelsOverlap, physicalChannel } from '../src/platform/channels';
import { listenBands } from '../src/platform/rxConfig';
import { MIC_RELEASE_OVERHEAD_MS } from '../src/platform/node';
import { PlatformNode, type PlatformIO, type PlatformOptions } from '../src/platform/node';
import type { AppFrame } from '../src/platform/appFrame';
import { decodeApp } from '../src/platform/appFrame';
import { Q6_BANDS } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { mulberry32 } from '../src/utils/hash';
import { addNoise, concatF32, silence } from './helpers';

export class VirtualClock {
  t = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; cb: () => void; seq: number }>();
  setTimer(ms: number, cb: () => void): number {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + Math.max(0, ms), cb, seq: id });
    return id;
  }
  clearTimer(id: number): void {
    this.timers.delete(id);
  }
  /** Run until no timers remain before `until` (ms). Microtasks run between events. */
  async run(until: number): Promise<void> {
    let idle = 0;
    for (;;) {
      await flush();
      let next: [number, { at: number; cb: () => void; seq: number }] | null = null;
      for (const e of this.timers) if (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq)) next = e;
      if (!next && idle < 30) {
        // Real asynchronous work (WebCrypto) may still schedule timers: give it a moment.
        idle++;
        await new Promise((r) => setTimeout(r, 2));
        continue;
      }
      idle = 0;
      if (!next || next[1].at > until) { this.t = Math.max(this.t, Math.min(until, next ? next[1].at : until)); await flush(); return; }
      this.timers.delete(next[0]);
      this.t = next[1].at;
      // Let real asynchronous work started by this event (WebCrypto, waveform decoding) finish
      // before virtual time moves on: on a device it takes well under a millisecond, so it must
      // not appear to take the time until the next timer. Bounded so a callback that itself
      // waits for the clock cannot deadlock.
      const r = next[1].cb() as unknown;
      if (r && typeof (r as Promise<void>).then === 'function') await Promise.race([r as Promise<void>, new Promise((res) => setTimeout(res, 50))]);
      // Callbacks that start work without returning it (e.g. sealing an acknowledgement): wait
      // until every in-flight WebCrypto operation has completed before the next event.
      await settleCrypto();
    }
  }
}

/**
 * WebCrypto runs on a thread pool, outside virtual time. Count operations in flight so the
 * clock never advances while one is pending (on a device they take well under 1 ms).
 */
let cryptoInFlight = 0;
const subtle = globalThis.crypto.subtle as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
for (const name of ['encrypt', 'decrypt', 'importKey', 'deriveKey', 'deriveBits', 'digest', 'sign', 'verify']) {
  const orig = subtle[name].bind(globalThis.crypto.subtle);
  subtle[name] = (...a: unknown[]) => {
    cryptoInFlight++;
    return orig(...a).finally(() => { cryptoInFlight--; });
  };
}
async function settleCrypto(): Promise<void> {
  await flush();
  for (let i = 0; i < 500 && cryptoInFlight > 0; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

interface Tx { from: number; frame: AppFrame; channel: number; robust?: boolean; start: number; end: number; micRelease?: boolean; leadMs?: number; path?: 'platform' | 'direct' }

/** V9.4: how one frame was transmitted (what a receiver-side model may depend on). */
export interface SimTx {
  from: number;
  kind: number;
  id: number;
  dst: number;
  channel: number;
  robust: boolean;
  micRelease: boolean;
  leadMs: number;
  path: 'platform' | 'direct';
  at: number;
}

export interface SimNodeSpec {
  id: number;
  name: string;
  pos: [number, number];
  opts?: Partial<PlatformOptions>;
  /**
   * V24/V29 chirp model (protocol level): this device's microphone sample clock started at
   * global `startSec` and runs `ppm` fast. Enables io.armRanging / io.chirp. Detections are
   * ideal arrivals plus `jitterMs` Gaussian error; echoes and noise are not modelled here
   * (tests/rangingSim.ts covers those at waveform level).
   */
  capture?: { startSec: number; ppm: number; jitterMs?: number; selfPathM?: number };
}

export class AcousticMedium {
  readonly clock = new VirtualClock();
  readonly nodes = new Map<number, PlatformNode>();
  private pos = new Map<number, [number, number]>();
  private onAir: Tx[] = [];
  private readonly rand: () => number;
  readonly delivered: Array<{ from: number; to: number; id: number; kind: number; lost: boolean; reason?: string }> = [];
  /** Max distance (m) at which a frame is heard. */
  range = 6;
  /** Independent loss probability per reception. */
  loss = 0;
  /** Blocked pairs (e.g. a wall). */
  blocked = new Set<string>();
  /**
   * V9.2: half duplex. A device cannot decode while its own speaker plays (its microphone is
   * saturated by its own sound): a reception overlapping the receiver's own transmission is lost.
   * Off by default so earlier benchmark figures stay comparable.
   */
  halfDuplex = false;
  /** V9.2: extra loss per DIRECTED link "from>to" (asymmetric links: a weak phone speaker, say). */
  directedLoss = new Map<string, number>();
  /** V9.3: loss per directed link AND transmit configuration "from>to@channel" (overrides directedLoss when set; ".r" suffix: robust). */
  configLoss = new Map<string, number>();
  /** V9.3: carrier sense needs this long after a transmission's arrival before it reports "busy" (preamble detection plus capture latency). */
  senseDelayMs = 0;
  phy: 'protocol' | 'waveform' = 'protocol';
  /** V9.4: every transmission, with the profile it was sent on. */
  readonly sent: SimTx[] = [];
  /**
   * V9.4: hardware model per directed link. Return false to lose the frame at `to` (for example
   * "this laptop only decodes the phone below 18 kHz" or "only while the phone's microphone is
   * released"). Applied on top of range, loss and collisions.
   */
  passes: ((tx: SimTx, to: number) => boolean) | null = null;
  /** Chirps emitted (global ms) for the chirp model. */
  readonly chirps: Array<{ from: number; kind: 'up' | 'down'; at: number }> = [];
  noiseRms = 0.004;

  constructor(seed = 1) {
    this.rand = mulberry32(seed);
  }

  add(spec: SimNodeSpec): PlatformNode {
    this.pos.set(spec.id, spec.pos);
    const io: PlatformIO = {
      now: () => this.clock.t,
      wallClock: () => 1_750_000_000_000 + this.clock.t,
      setTimer: (ms, cb) => this.clock.setTimer(ms, cb),
      clearTimer: (id) => this.clock.clearTimer(id),
      random: () => this.rand(),
      transmit: (frame, o) => this.transmit(spec.id, frame, o.channel, o.robust, o.tail, o),
      channelBusy: () => this.busyFor(spec.id),
    };
    if (spec.capture) {
      const cap = spec.capture;
      const local = (gMs: number) => (gMs / 1000 - cap.startSec) * (1 + cap.ppm * 1e-6);
      io.chirp = (kind) => {
        this.chirps.push({ from: spec.id, kind, at: this.clock.t });
        return new Promise((r) => this.clock.setTimer(40, r));
      };
      io.armRanging = (id, _role, futureSec, pastSec) => new Promise((resolve) => {
        const from = this.clock.t - pastSec * 1000;
        this.clock.setTimer(futureSec * 1000, () => {
          const to = this.clock.t;
          const sr = 48000;
          const startSec = local(from);
          const detect = (kind: 'up' | 'down') => {
            const arrivals = this.chirps.filter((c) => c.kind === kind && (c.from === spec.id || this.hears(c.from, spec.id)))
              .map((c) => c.at + ((c.from === spec.id ? cap.selfPathM ?? 0.05 : this.distance(c.from, spec.id)) / 343) * 1000)
              .filter((t) => t >= from && t <= to);
            if (!arrivals.length) return { sample: 0, quality: 0, valid: false };
            const g = Math.sqrt(-2 * Math.log(this.rand() + 1e-12)) * Math.cos(2 * Math.PI * this.rand());
            const tLocal = local(Math.min(...arrivals) + (cap.jitterMs ?? 0.01) * g);
            return { sample: (tLocal - startSec) * sr, quality: 20, valid: true };
          };
          resolve({ id, sampleRate: sr, up: detect('up'), down: detect('down'), length: Math.round((to - from) / 1000 * sr), startSec });
        });
      });
    }
    const node = new PlatformNode({ id: spec.id, name: spec.name, io, ...spec.opts });
    this.nodes.set(spec.id, node);
    return node;
  }

  distance(a: number, b: number): number {
    const pa = this.pos.get(a)!, pb = this.pos.get(b)!;
    return Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
  }

  hears(a: number, b: number): boolean {
    return a !== b && this.distance(a, b) <= this.range && !this.blocked.has(`${a}-${b}`) && !this.blocked.has(`${b}-${a}`);
  }

  private busyFor(id: number): boolean {
    const t = this.clock.t;
    return this.onAir.some((x) => x.from !== id && x.start + (this.distance(x.from, id) / 343) * 1000 + this.senseDelayMs <= t && t < x.end && this.hears(x.from, id) && (this.directedLoss.get(`${x.from}>${id}`) ?? 0) < 1);
  }

  private transmit(from: number, frame: AppFrame, channel: number, robust?: boolean, tail?: 'up' | 'down', o: { micRelease?: boolean; leadMs?: number; path?: 'platform' | 'direct' } = {}): Promise<void> {
    // V9.4: a frame sent with the microphone released takes the release and reopen time as well.
    const dur = appAirtimeMs(frame, { channel, robust, leadMs: o.leadMs }) + (o.micRelease ? MIC_RELEASE_OVERHEAD_MS : 0);
    const tx: Tx = { from, frame, channel, robust, start: this.clock.t, end: this.clock.t + dur, micRelease: o.micRelease, leadMs: o.leadMs, path: o.path };
    this.sent.push(simTx(tx));
    this.onAir.push(tx);
    return new Promise((resolve) => {
      this.clock.setTimer(dur, () => {
        if (tail) this.chirps.push({ from, kind: tail, at: this.clock.t });
        this.onAir = this.onAir.filter((x) => x !== tx);
        this.finished.push(tx);
        if (this.finished.length > 64) this.finished.shift();
        resolve();
      });
      for (const [to, node] of this.nodes) {
        if (to === from || !this.hears(from, to)) continue;
        const delay = (this.distance(from, to) / 343) * 1000;
        this.clock.setTimer(dur + delay, (() => this.deliver(tx, to, node)) as () => void);
      }
    });
  }

  private finished: Tx[] = [];

  private async deliver(tx: Tx, to: number, node: PlatformNode): Promise<void> {
    const all = [...this.onAir, ...this.finished];
    const collided = all.some((o) => o !== tx && o.from !== to && this.hears(o.from, to) && channelsOverlap(o.channel, tx.channel) && o.start < tx.end && tx.start < o.end);
    const deaf = this.halfDuplex && all.some((o) => o.from === to && o.start < tx.end && tx.start < o.end);
    const dl = this.configLoss.get(`${tx.from}>${to}@${tx.channel}${tx.robust ? '.r' : ''}`) ?? this.configLoss.get(`${tx.from}>${to}@${tx.channel}`) ?? this.directedLoss.get(`${tx.from}>${to}`);
    const blockedByModel = !!this.passes && !this.passes(simTx(tx), to);
    const lost = collided || deaf || blockedByModel || this.rand() < this.loss || (dl !== undefined && this.rand() < dl);
    this.delivered.push({ from: tx.from, to, id: tx.frame.id, kind: tx.frame.kind, lost, reason: collided ? 'collision' : deaf ? 'receiver was transmitting' : blockedByModel ? 'hardware model' : lost ? 'loss' : undefined });
    if (lost) return;
    let bytes = (await import('../src/platform/appFrame')).encodeApp(tx.frame);
    if (this.phy === 'waveform') {
      const got = await waveformHop(tx.frame, tx.channel, this.distance(tx.from, to), this.noiseRms, Math.floor(this.rand() * 1e9), { robust: tx.robust, leadMs: tx.leadMs });
      if (!got) { this.delivered[this.delivered.length - 1].lost = true; this.delivered[this.delivered.length - 1].reason = 'waveform decode failed'; return; }
      bytes = got;
    }
    await node.receive(bytes, { snrDb: 20, band: physicalChannel(tx.channel).band.key });
  }
}

function simTx(tx: Tx): SimTx {
  return { from: tx.from, kind: tx.frame.kind, id: tx.frame.id, dst: tx.frame.dst, channel: tx.channel, robust: !!tx.robust, micRelease: !!tx.micRelease, leadMs: tx.leadMs ?? 80, path: tx.path ?? 'platform', at: tx.start };
}

/** Render one frame, attenuate by distance, add noise, decode with a full ReceiverEngine. */
export async function waveformHop(frame: AppFrame, channel: number, distanceM: number, noiseRms: number, seed: number, o: { robust?: boolean; leadMs?: number } = {}): Promise<Uint8Array | null> {
  const sr = 48000;
  const g = Math.min(1, 0.5 / Math.max(0.25, distanceM));
  const audio = renderApp(frame, { sampleRate: sr, amplitude: 0.35, channel, robust: o.robust, leadMs: o.leadMs });
  for (let i = 0; i < audio.length; i++) audio[i] *= g;
  const sig = addNoise(concatF32([silence(0.2, sr), audio, silence(0.3, sr)]), noiseRms, seed);
  let out: Uint8Array | null = null;
  // V9.4: the compatibility channels are decoded by the bands every V9.4 listener has.
  const e = new ReceiverEngine({ profiles: [], sampleRate: sr, maxFileSize: 1 << 20, quiet6: channel < 4 ? Q6_BANDS : listenBands({ audible: true }) }, (ev) => {
    if (ev.kind === 'app' && decodeApp(ev.data).ok) out ??= ev.data;
  });
  for (let o = 0; o < sig.length; o += 4096) e.push(sig.subarray(o, o + 4096));
  await e.idle();
  return out;
}

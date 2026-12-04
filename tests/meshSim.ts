/**
 * Multi-device acoustic simulator for V4 (discovery, connections, sessions).
 *
 * N independent application instances — each with its own ReceiverEngine (microphone
 * decoder) and LinkNode — share one simulated room. Every transmission is *rendered
 * audio*: it reaches every other device through a per-pair channel (gain, noise,
 * filtering, or `null` = cannot hear), plus an attenuated self-echo, on a shared sample
 * clock. Simultaneous transmissions genuinely add up and collide. No message is ever
 * delivered as an object.
 */
import { PROFILES } from '../src/modem/profiles';
import { Q6_BANDS } from '../src/modem/quiet6/params';
import { renderControlPayload, type SessionIO } from '../src/protocol/session/air';
import { localCapabilities } from '../src/protocol/session/links';
import { LinkNode, type LinkNodeOptions } from '../src/protocol/link/node';
import { ReceiverEngine } from '../src/transfer/engine';
import { mulberry32 } from '../src/utils/hash';
import { gaussian } from './helpers';

const SR = 48000;
/** Channel from one device to another: transform the samples, or null if it cannot hear it. */
export type PairChannel = ((x: Float32Array, startSec: number) => Float32Array) | null;

interface Segment {
  start: number;
  samples: Float32Array;
}

export interface MeshDevice {
  name: string;
  engine: ReceiverEngine;
  node: LinkNode;
  segments: Segment[];
  busyUntil: number;
  noiseRms: number;
  rnd: () => number;
  txCount: number;
  /** Verified files delivered by the engine (transferId → bytes). */
  files: Map<number, Uint8Array>;
}

export interface MeshOptions {
  names: string[];
  /** channel(from, to) — default: identity (everyone hears everyone, clean). */
  channel?: (from: number, to: number) => PairChannel;
  noiseRms?: number;
  selfEcho?: number;
  outputLatencyMs?: number;
  inputLatencyMs?: number;
  seed?: number;
  /** Drop device i's n-th transmission entirely (nothing reaches anyone). */
  dropTx?: (from: number, n: number) => boolean;
  node?: Partial<Omit<LinkNodeOptions, 'host' | 'caps' | 'name'>>;
  maxFileSize?: number;
  /** V7: quiet devices (quiet V6 receiver only; quiet link nodes). */
  quiet?: boolean;
}

export class Mesh {
  t = 0;
  readonly devices: MeshDevice[] = [];
  private timers: Array<{ at: number; id: number; cb: () => void }> = [];
  private nextTimer = 1;
  private waiters: Array<{ end: number; resolve: () => void }> = [];
  dropped = 0;

  constructor(private readonly o: MeshOptions) {
    const r = mulberry32(o.seed ?? 7);
    const maxFileSize = o.maxFileSize ?? 1 << 20;
    const caps = localCapabilities(48000, maxFileSize, true);
    o.names.forEach((name, i) => {
      const files = new Map<number, Uint8Array>();
      let node: LinkNode | null = null;
      const engine = new ReceiverEngine(o.quiet ? { profiles: [], quiet6: [Q6_BANDS[0]], sampleRate: SR, maxFileSize } : { profiles: PROFILES, sampleRate: SR, maxFileSize }, (e) => {
        if (!node) return;
        if (e.kind === 'control') node.handleControl(e.frame, e.origin);
        else if (e.kind === 'sync') node.handleSync(e.link);
        else if (e.kind === 'burst') node.handleBurst(e.info, e.transferIds);
        else if (e.kind === 'receiver') {
          node.handleReceiverEvent(e.event);
          if (e.event.kind === 'verified') files.set(e.event.transferId, e.event.file);
        }
      });
      const dev: MeshDevice = { name, engine, node: null as unknown as LinkNode, segments: [], busyUntil: 0, noiseRms: o.noiseRms ?? 0.0005, rnd: mulberry32(Math.floor(r() * 1e9)), txCount: 0, files };
      this.devices.push(dev);
      const nodeRnd = mulberry32(Math.floor(r() * 1e9) + i);
      node = new LinkNode({
        host: {
          io: this.io(i),
          receiver: engine.receiver,
          setTransferFilter: (f) => engine.setTransferFilter(f),
          setMfskEnabled: (on) => engine.setMfskEnabled(on),
        },
        caps,
        name,
        maxFileSize,
        compression: 'off',
        random: nodeRnd,
        wallClock: () => 1_700_000_000_000 + (this.t / SR) * 1000,
        ...(o.quiet ? { quiet: true } : {}),
        ...(o.node ?? {}),
      });
      dev.node = node;
    });
  }

  private io(self: number): SessionIO {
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
        const me = this.devices[self];
        const start = Math.max(this.t, me.busyUntil) + Math.round(((this.o.outputLatencyMs ?? 15) / 1000) * SR);
        me.busyUntil = start + samples.length;
        const n = me.txCount++;
        if (this.o.dropTx?.(self, n)) this.dropped++;
        else
          this.devices.forEach((d, j) => {
            if (j === self) return;
            const ch = this.o.channel ? this.o.channel(self, j) : (x: Float32Array) => x;
            if (!ch) return;
            d.segments.push({ start: start + Math.round(((this.o.inputLatencyMs ?? 0) / 1000) * SR), samples: ch(samples, start / SR) });
          });
        const echo = this.o.selfEcho ?? 0.4;
        if (echo > 0) me.segments.push({ start, samples: samples.map((v) => v * echo) });
        return new Promise<void>((resolve) => this.waiters.push({ end: start + samples.length, resolve }));
      },
    };
  }

  private input(d: MeshDevice, from: number, n: number): Float32Array {
    const out = new Float32Array(n);
    for (const s of d.segments) {
      const a = Math.max(from, s.start);
      const b = Math.min(from + n, s.start + s.samples.length);
      for (let t = a; t < b; t++) out[t - from] += s.samples[t - s.start];
    }
    if (d.noiseRms > 0) for (let i = 0; i < n; i++) out[i] += d.noiseRms * gaussian(d.rnd);
    d.segments = d.segments.filter((s) => s.start + s.samples.length > from + n);
    return out;
  }

  /** Advance simulated time until done() or maxSec. */
  async run(done: () => boolean, maxSec: number): Promise<void> {
    const chunk = 1024;
    const limit = this.t + maxSec * SR;
    while (this.t < limit && !done()) {
      for (const d of this.devices) d.engine.push(this.input(d, this.t, chunk));
      this.t += chunk;
      for (;;) {
        this.timers.sort((x, y) => x.at - y.at);
        const due = this.timers[0];
        if (!due || due.at > this.t) break;
        this.timers.shift();
        due.cb();
      }
      const ready = this.waiters.filter((w) => w.end <= this.t);
      this.waiters = this.waiters.filter((w) => w.end > this.t);
      for (const w of ready) w.resolve();
      await new Promise((r) => setImmediate(r));
    }
  }

  /** Transmit a hand-crafted link message from device `i`'s speaker (spoofing / malformed-input tests). */
  inject(i: number, payload: Uint8Array, transferId = 0, link: 'ofdm' | 'mfsk' | 'q6' = 'ofdm'): void {
    void this.io(i).transmit(renderControlPayload(link, transferId, 900000 + this.devices[i].txCount, payload, 0.7));
  }

  get seconds(): number {
    return this.t / SR;
  }

  node(i: number): LinkNode {
    return this.devices[i].node;
  }

  /** Let every queued timer/playback settle for a while. */
  async idle(sec: number): Promise<void> {
    await this.run(() => false, sec);
  }
}

/** Scan from device `i` and wait for the scan to finish. */
export async function scan(mesh: Mesh, i: number, maxSec = 25): Promise<void> {
  mesh.node(i).startScan();
  await mesh.run(() => mesh.node(i).snapshot().scanning === null, maxSec);
}

/** Device a connects to device b (b's user accepts as soon as the prompt shows). */
export async function connectPair(mesh: Mesh, a: number, b: number, maxSec = 40): Promise<void> {
  const A = mesh.node(a);
  const B = mesh.node(b);
  const err = A.connect(B.id);
  if (err) throw new Error(err);
  await mesh.run(() => B.state === 'incoming' || A.state === 'failed', maxSec);
  if (B.state === 'incoming') B.acceptIncoming();
  await mesh.run(() => (A.state === 'connected' && B.state === 'connected') || A.state === 'failed', maxSec);
}

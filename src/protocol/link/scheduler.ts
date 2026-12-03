/**
 * V4 acoustic channel access: one place that decides what this device plays next.
 *
 * Every transmission of the link layer and of the V3 transfer sessions it runs goes
 * through here, so components can never schedule overlapping playback on one device.
 * Priorities: transfer traffic (data windows, POLL/ACK replies) > link control
 * (connection, session, offers) > discovery. The queue is bounded; discovery entries are
 * dropped first when it is full, and discovery can be flushed while a transfer runs.
 *
 * This coordinates one device's own speaker. It cannot stop *other* devices from talking
 * at the same time — that is handled by the protocols (half-duplex request/response,
 * randomised discovery slots, deterministic arbitration).
 */
import type { SessionIO } from '../session/air';

export type TxPriority = 'transfer' | 'control' | 'discovery';
const RANK: Record<TxPriority, number> = { transfer: 0, control: 1, discovery: 2 };

interface Pending {
  samples: Float32Array;
  priority: TxPriority;
  label: string;
  resolve: (played: boolean) => void;
}

export interface SchedulerStats {
  played: number;
  dropped: number;
  airMs: Record<TxPriority, number>;
  maxQueue: number;
}

export class ChannelScheduler {
  private queue: Pending[] = [];
  private playing: Pending | null = null;
  private playingEndsAt = 0;
  readonly stats: SchedulerStats = { played: 0, dropped: 0, airMs: { transfer: 0, control: 0, discovery: 0 }, maxQueue: 0 };

  constructor(
    private readonly io: SessionIO,
    private readonly maxQueue = 8,
    private readonly onPlay?: (label: string, priority: TxPriority, airMs: number) => void,
  ) {}

  get busy(): boolean {
    return this.playing !== null || this.queue.length > 0;
  }

  /** Monotonic time at which the current playback is expected to end (0 if idle). */
  get busyUntil(): number {
    return this.playing ? this.playingEndsAt : 0;
  }

  /** Queue samples; resolves true when played, false if dropped/flushed before playing. */
  transmit(samples: Float32Array, priority: TxPriority, label: string = priority): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.queue.length >= this.maxQueue) {
        // Make room by dropping the least important queued entry (never a transfer entry for discovery).
        let worst = -1;
        for (let i = 0; i < this.queue.length; i++) if (worst < 0 || RANK[this.queue[i].priority] >= RANK[this.queue[worst].priority]) worst = i;
        if (worst < 0 || RANK[this.queue[worst].priority] < RANK[priority]) {
          this.stats.dropped++;
          resolve(false);
          return;
        }
        const [d] = this.queue.splice(worst, 1);
        this.stats.dropped++;
        d.resolve(false);
      }
      const p: Pending = { samples, priority, label, resolve };
      // Stable insert by priority.
      let i = this.queue.length;
      while (i > 0 && RANK[this.queue[i - 1].priority] > RANK[priority]) i--;
      this.queue.splice(i, 0, p);
      this.stats.maxQueue = Math.max(this.stats.maxQueue, this.queue.length);
      this.pump();
    });
  }

  /** Remove queued (not yet playing) entries of a priority class. */
  flush(priority: TxPriority): number {
    const keep: Pending[] = [];
    let n = 0;
    for (const p of this.queue) {
      if (p.priority === priority) {
        p.resolve(false);
        n++;
      } else keep.push(p);
    }
    this.queue = keep;
    this.stats.dropped += n;
    return n;
  }

  private pump(): void {
    if (this.playing || !this.queue.length) return;
    const p = this.queue.shift()!;
    this.playing = p;
    const ms = (p.samples.length / 48000) * 1000;
    this.playingEndsAt = this.io.now() + ms;
    this.stats.played++;
    this.stats.airMs[p.priority] += ms;
    this.onPlay?.(p.label, p.priority, ms);
    void this.io.transmit(p.samples).then(
      () => this.finish(p, true),
      () => this.finish(p, false),
    );
  }

  private finish(p: Pending, ok: boolean): void {
    this.playing = null;
    p.resolve(ok);
    this.pump();
  }

  /** A SessionIO whose transmissions go through this scheduler at the given priority. */
  ioFor(priority: TxPriority, label: string): SessionIO {
    return {
      now: () => this.io.now(),
      setTimer: (ms, cb) => this.io.setTimer(ms, cb),
      clearTimer: (id) => this.io.clearTimer(id),
      transmit: async (samples) => {
        await this.transmit(samples, priority, label);
      },
    };
  }
}

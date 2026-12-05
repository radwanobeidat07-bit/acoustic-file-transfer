import type { Q6FeedbackScope } from './frames';
/**
 * V6 quiet sender: file → V6 frames → bursts → audio.
 *
 * Small files (payload ≤ the profile's packet size) travel as ONE burst holding
 * metadata, SHA-256 and data. Larger files: META, DATA packets (META repeated every
 * META_INTERVAL packets so an interrupted reception can still be completed) and META
 * again at the end. No handshake, no acknowledgement: the V5 one-way workflow, with
 * "send only packets …" for repairs.
 *
 * V7.1 (opt-in, `protection`): after the data packets the pass carries REPAIR packets —
 * Cauchy Reed–Solomon combinations over interleaved groups of source packets — so any
 * K of a group's K + R packets rebuild it, then META, then optionally a TRAILER telling
 * the receiver that the sender now listens for a repair request. Source packets are sent
 * first and unchanged, so a clean channel verifies as early as without protection.
 * Without `protection` (and `repeatSingle`, `trailer`) every burst is exactly V6's.
 */
import { MIN_PACKET_SIZE, sanitizeFilename, sanitizeMime } from '../../protocol/metadata';
import { chooseCompression, Compression } from '../../utils/compression';
import { sha256 } from '../../utils/hash';
import { encodeQ6Frame, type Q6FileInfo, type Q6Frame } from './frames';
import { Q6Modulator } from './modulator';
import { burstSeconds, Q6_MODES, type Q6Mode, type Q6Profile } from './params';
import { encodeRepair, groupSize, layoutFor, member, MAX_REPAIR, type GroupLayout } from '../../v71/erasure';

export const META_INTERVAL = 16;

export interface Q6Source {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface Q6Burst {
  kind: 'file' | 'meta' | 'data' | 'repair' | 'trailer';
  /** DATA: packet index; META: copy number; REPAIR: repair index r; TRAILER: pass number. */
  seq: number;
  body: Uint8Array;
  /** REPAIR: group. */
  group?: number;
  /** V7.1: transmit in the profile's metadata mode (escalated repair rounds: DBPSK r½ in the same band, never louder). */
  robust?: boolean;
  /**
   * V7.2: explicit modulation/coding (a Q6_MODES id) for this burst, overriding the
   * profile's choice: the repair escalation ladder (e.g. DQPSK r¾ → DQPSK r½ → DBPSK r½)
   * in the same band, at the same amplitude. The receiver reads the mode from each
   * burst header, so no announcement is needed.
   */
  modeId?: number;
}

/** V7.1 packet-level erasure protection of multi-packet files. */
export interface Q6Protection {
  /** First-pass repair packets per group: max(min, ⌈K_g · ratio⌉), at most MAX_REPAIR. */
  ratio: number;
  min: number;
  /** Largest group of source packets (more packets → more interleaved groups). */
  groupMax: number;
}

/** V7.1 TRAILER: the sender listens for a repair request for `listenMs` after the pass. */
export interface Q6TrailerSpec {
  pass: number;
  listenMs: number;
  scope?: Q6FeedbackScope;
}

export interface Q6RenderOptions {
  /** In-band wake-up pilot before the first burst (power-saving speaker amplifiers). */
  leadInMs: number;
  /** Silence between bursts (room echo decays before the next preamble). */
  gapMs: number;
}

export const Q6_RENDER: Q6RenderOptions = { leadInMs: 120, gapMs: 25 };

export class Q6Plan {
  private constructor(
    readonly profile: Q6Profile,
    readonly info: Q6FileInfo,
    readonly payload: Uint8Array,
    readonly prepareMs: number,
    /** V7.1: erasure protection (null = V6 plan). */
    readonly protection: Q6Protection | null = null,
    /** V7.1: copies of a single FILE burst (1 = V6). */
    readonly repeatSingle = 1,
  ) {
    this.layout = protection && !this.single && this.packetCount > 0 ? layoutFor(this.packetCount, protection.groupMax) : null;
  }

  /** V7.1: interleaved group layout of the source packets (null without protection). */
  readonly layout: GroupLayout | null;

  static async create(file: Q6Source, o: { profile: Q6Profile; compression?: 'auto' | 'off'; maxFileSize: number; tid?: number; protection?: Q6Protection | null; repeatSingle?: number; packetSizeForPayload?: (bytes: number) => number }): Promise<Q6Plan> {
    if (file.bytes.length > o.maxFileSize) throw new Error(`File is ${file.bytes.length} bytes; the configured limit is ${o.maxFileSize} bytes.`);
    const t0 = performance.now();
    const hash = await sha256(file.bytes);
    const comp = await chooseCompression(file.bytes, o.compression ?? 'off');
    const payload = comp.payload;
    const packetSize = o.packetSizeForPayload?.(payload.length) ?? o.profile.packetSize;
    const profile = packetSize === o.profile.packetSize ? o.profile : { ...o.profile, packetSize };
    const single = payload.length <= packetSize;
    const info: Q6FileInfo = {
      tid: o.tid ?? Math.floor(Math.random() * 0x10000),
      compressed: comp.method !== Compression.None,
      originalSize: file.bytes.length,
      payloadSize: payload.length,
      packetSize: single ? Math.max(MIN_PACKET_SIZE, payload.length) : packetSize,
      sha256: hash,
      name: sanitizeFilename(file.name),
      mime: sanitizeMime(file.mime || 'application/octet-stream'),
    };
    return new Q6Plan(profile, info, payload, performance.now() - t0, o.protection ?? null, Math.max(1, Math.min(4, Math.floor(o.repeatSingle ?? 1))));
  }

  /** Modulation/coding of a burst: FILE and META use the profile's metadata mode. */
  modeOf(b: Q6Burst): Q6Mode {
    if (b.modeId !== undefined) return Q6_MODES[b.modeId] ?? this.profile.metaMode;
    return (b.kind === 'data' || b.kind === 'repair') && !b.robust ? this.profile.mode : this.profile.metaMode;
  }

  /**
   * V7.2 repair escalation ladder: the data mode first, then each more robust mode among
   * DQPSK r½ and DBPSK r½ (ids in decreasing order; a lower id is more robust).
   * q6-fast: [3, 1, 0]; q6-auto: [1, 0]; q6-robust: [0].
   */
  get repairLadder(): number[] {
    const m = this.profile.mode.id;
    return [m, ...[1, 0].filter((id) => id < m)];
  }

  /** V7.1: first-pass repair packets of group g. */
  firstPassRepairs(g: number): number {
    const p = this.protection, l = this.layout;
    if (!p || !l) return 0;
    const K = groupSize(l, g);
    return Math.min(MAX_REPAIR, Math.max(p.min, Math.ceil(K * p.ratio)));
  }

  /** V7.1: total first-pass repair packets. */
  get repairCount(): number {
    let s = 0;
    if (this.layout) for (let g = 0; g < this.layout.G; g++) s += this.firstPassRepairs(g);
    return s;
  }

  /** V7.1: source payload of packet p (the last one may be shorter: zero padding in coding). */
  source(p: number): Uint8Array {
    const L = this.info.packetSize;
    return this.payload.subarray(p * L, Math.min(this.payload.length, (p + 1) * L));
  }

  /** V7.1: REPAIR burst r of group g. */
  repairBurst(g: number, r: number): Q6Burst {
    const l = this.layout;
    if (!l) throw new Error('plan has no erasure protection');
    const K = groupSize(l, g);
    if (!K || r < 0 || r >= MAX_REPAIR) throw new Error(`repair ${g}/${r} out of range`);
    const sources = Array.from({ length: K }, (_, j) => this.source(member(l, g, j)));
    const data = encodeRepair(sources, r, this.info.packetSize);
    return { kind: 'repair', seq: r, group: g, body: encodeQ6Frame({ type: 'repair', tid: this.info.tid, n: l.n, G: l.G, g, r, data }) };
  }

  metaBurst(i: number): Q6Burst {
    return { kind: 'meta', seq: i, body: encodeQ6Frame({ type: 'meta', info: this.info }) };
  }

  trailerBurst(t: Q6TrailerSpec): Q6Burst {
    return { kind: 'trailer', seq: t.pass, body: encodeQ6Frame({ type: 'trailer', tid: this.info.tid, listening: true, pass: t.pass, listenMs: t.listenMs, G: this.layout?.G ?? 0, scope: t.scope }) };
  }

  /**
   * V7.1 repair pass: the requested numbers of NEW repair packets per group (repair
   * indices from `from[g]` on), META first when the receiver has no file description,
   * META again at the end, and an optional TRAILER. `robust`: repair bursts in the
   * metadata mode (the receiver reads the mode from each burst header).
   */
  repairPass(needs: Array<{ g: number; from: number; count: number }>, o: { meta?: boolean; trailer?: Q6TrailerSpec | null; robust?: boolean; modeId?: number; repeatMeta?: boolean } = {}): Q6Burst[] {
    const out: Q6Burst[] = [];
    // V7.2: with an explicit repair mode, META and TRAILER of the pass use the more robust
    // of that mode and the profile's metadata mode (they must not be the weakest link).
    const ctl = o.modeId !== undefined ? Math.min(o.modeId, this.profile.metaMode.id) : undefined;
    const tag = (b: Q6Burst): Q6Burst => (ctl !== undefined && ctl !== this.profile.metaMode.id ? { ...b, modeId: ctl } : b);
    if (o.meta) out.push(tag(this.metaBurst(0)));
    const queues = needs.map((n) => ({ ...n, sent: 0 }));
    for (let more = true; more; ) {
      more = false;
      for (const q of queues) {
        if (q.sent >= q.count || q.from + q.sent >= MAX_REPAIR) continue;
        const b = this.repairBurst(q.g, q.from + q.sent);
        out.push(o.modeId !== undefined ? (o.modeId === this.profile.mode.id ? b : { ...b, modeId: o.modeId }) : o.robust ? { ...b, robust: true } : b);
        q.sent++;
        more = true;
      }
    }
    if (o.repeatMeta !== false && out.some((b) => b.kind === 'repair')) out.push(tag(this.metaBurst(1)));
    if (o.trailer) out.push(tag(this.trailerBurst(o.trailer)));
    return out;
  }

  get single(): boolean {
    return this.payload.length <= this.profile.packetSize;
  }

  get packetCount(): number {
    return this.single ? (this.payload.length ? 1 : 0) : Math.ceil(this.payload.length / this.info.packetSize);
  }

  /**
   * Burst order for a pass; `packets` restricts it to selected packet indices. V7.1 (plans
   * with protection, whole-file pass): repair packets follow the data, round-robin over
   * groups; `trailer` appends a TRAILER.
   */
  bursts(packets?: number[], o: { trailer?: Q6TrailerSpec | null } = {}): Q6Burst[] {
    if (this.single) {
      const file: Q6Burst = { kind: 'file', seq: 0, body: encodeQ6Frame({ type: 'file', info: this.info, data: this.payload }) };
      return Array.from({ length: this.repeatSingle }, () => file);
    }
    const meta = (i: number): Q6Burst => this.metaBurst(i);
    const list = packets ?? Array.from({ length: this.packetCount }, (_, i) => i);
    const out: Q6Burst[] = [meta(0)];
    let metas = 1;
    list.forEach((p, i) => {
      if (p < 0 || p >= this.packetCount) throw new Error(`packet ${p} out of range`);
      if (i > 0 && i % META_INTERVAL === 0) out.push(meta(metas++));
      const s = p * this.info.packetSize;
      const f: Q6Frame = { type: 'data', tid: this.info.tid, seq: p, data: this.payload.subarray(s, Math.min(this.payload.length, s + this.info.packetSize)) };
      out.push({ kind: 'data', seq: p, body: encodeQ6Frame(f) });
    });
    if (this.layout && !packets) {
      const l = this.layout;
      const R = Array.from({ length: l.G }, (_, g) => this.firstPassRepairs(g));
      const maxR = Math.max(0, ...R);
      let since = 0;
      for (let r = 0; r < maxR; r++) {
        for (let g = 0; g < l.G; g++) {
          if (r >= R[g]) continue;
          if (since && since % META_INTERVAL === 0) out.push(meta(metas++));
          out.push(this.repairBurst(g, r));
          since++;
        }
      }
      out.push(meta(metas));
    } else if (list.length > 2) out.push(meta(metas));
    if (o.trailer) out.push(this.trailerBurst(o.trailer));
    return out;
  }

  /** Acoustic airtime of a pass (seconds), including lead-in and gaps. */
  airtime(bursts: Q6Burst[], o: Q6RenderOptions = Q6_RENDER): number {
    let s = o.leadInMs / 1000;
    for (const b of bursts) s += burstSeconds(this.profile.band, this.modeOf(b), b.body.length) + o.gapMs / 1000;
    return s;
  }
}

export interface Q6Chunk {
  samples: Float32Array;
  /** Index into the burst list, −1 for the lead-in. */
  index: number;
  burst?: Q6Burst;
}

/** In-band wake-up pilot: a faint tone at the band centre with smooth fades. */
export function q6LeadIn(profile: Q6Profile, sampleRate: number, ms: number, amplitude: number): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate);
  const out = new Float32Array(n);
  const a = Math.min(0.05, amplitude * 0.15);
  const f = profile.band.centerHz;
  const on = Math.round(n * 0.7);
  for (let i = 0; i < on; i++) out[i] = a * Math.sin((Math.PI * i) / on) ** 2 * Math.sin((2 * Math.PI * f * i) / sampleRate);
  return out;
}

/** Lazily render bursts (memory bounded by one burst). */
export function* renderQ6(plan: Q6Plan, bursts: Q6Burst[], sampleRate: number, amplitude: number, o: Q6RenderOptions = Q6_RENDER): Generator<Q6Chunk> {
  const mod = new Q6Modulator(plan.profile.band, sampleRate, amplitude);
  if (o.leadInMs > 0) yield { samples: q6LeadIn(plan.profile, sampleRate, o.leadInMs, amplitude), index: -1 };
  const gap = Math.round((o.gapMs / 1000) * sampleRate);
  for (let i = 0; i < bursts.length; i++) {
    const audio = mod.render(bursts[i].body, plan.modeOf(bursts[i]));
    const samples = new Float32Array(audio.length + gap);
    samples.set(audio);
    yield { samples, index: i, burst: bursts[i] };
  }
}

export function renderQ6ToSamples(plan: Q6Plan, bursts: Q6Burst[], sampleRate: number, amplitude: number, o: Q6RenderOptions = Q6_RENDER): Float32Array {
  const parts = [...renderQ6(plan, bursts, sampleRate, amplitude, o)].map((c) => c.samples);
  const out = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}


/**
 * V6 quiet sender: file → V6 frames → bursts → audio.
 *
 * Small files (payload ≤ the profile's packet size) travel as ONE burst holding
 * metadata, SHA-256 and data. Larger files: META, DATA packets (META repeated every
 * META_INTERVAL packets so an interrupted reception can still be completed) and META
 * again at the end. No handshake, no acknowledgement: the V5 one-way workflow, with
 * "send only packets …" for repairs.
 */
import { MIN_PACKET_SIZE, sanitizeFilename, sanitizeMime } from '../../protocol/metadata';
import { chooseCompression, Compression } from '../../utils/compression';
import { sha256 } from '../../utils/hash';
import { encodeQ6Frame, type Q6FileInfo, type Q6Frame } from './frames';
import { Q6Modulator } from './modulator';
import { burstSeconds, type Q6Profile } from './params';

export const META_INTERVAL = 16;

export interface Q6Source {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface Q6Burst {
  kind: 'file' | 'meta' | 'data';
  seq: number;
  body: Uint8Array;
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
  ) {}

  static async create(file: Q6Source, o: { profile: Q6Profile; compression?: 'auto' | 'off'; maxFileSize: number; tid?: number }): Promise<Q6Plan> {
    if (file.bytes.length > o.maxFileSize) throw new Error(`File is ${file.bytes.length} bytes; the configured limit is ${o.maxFileSize} bytes.`);
    const t0 = performance.now();
    const hash = await sha256(file.bytes);
    const comp = await chooseCompression(file.bytes, o.compression ?? 'off');
    const payload = comp.payload;
    const single = payload.length <= o.profile.packetSize;
    const info: Q6FileInfo = {
      tid: o.tid ?? Math.floor(Math.random() * 0x10000),
      compressed: comp.method !== Compression.None,
      originalSize: file.bytes.length,
      payloadSize: payload.length,
      packetSize: single ? Math.max(MIN_PACKET_SIZE, payload.length) : o.profile.packetSize,
      sha256: hash,
      name: sanitizeFilename(file.name),
      mime: sanitizeMime(file.mime || 'application/octet-stream'),
    };
    return new Q6Plan(o.profile, info, payload, performance.now() - t0);
  }

  /** Modulation/coding of a burst: FILE and META use the profile's metadata mode. */
  modeOf(b: Q6Burst) {
    return b.kind === 'data' ? this.profile.mode : this.profile.metaMode;
  }

  get single(): boolean {
    return this.payload.length <= this.profile.packetSize;
  }

  get packetCount(): number {
    return this.single ? (this.payload.length ? 1 : 0) : Math.ceil(this.payload.length / this.info.packetSize);
  }

  /** Burst order for a pass; `packets` restricts it to selected packet indices. */
  bursts(packets?: number[]): Q6Burst[] {
    if (this.single) return [{ kind: 'file', seq: 0, body: encodeQ6Frame({ type: 'file', info: this.info, data: this.payload }) }];
    const meta = (i: number): Q6Burst => ({ kind: 'meta', seq: i, body: encodeQ6Frame({ type: 'meta', info: this.info }) });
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
    if (list.length > 2) out.push(meta(metas));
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


/** Shared V6 test pipeline: real rendered audio → channel → full ReceiverEngine (front end, demodulator, frames, reassembly, SHA-256). */
import { QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { Q6Plan, renderQ6ToSamples, Q6_RENDER, type Q6RenderOptions } from '../src/modem/quiet6/plan';
import { Q6_BANDS, type Q6Profile } from '../src/modem/quiet6/params';
import { ReceiverEngine, type EngineSnapshot } from '../src/transfer/engine';
import { bytesEqual } from '../src/utils/bytes';
import { concatF32, silence } from './helpers';

export const LIMIT_Q6 = 1 << 20;

export interface Q6RunResult {
  completed: boolean;
  /** Seconds from playback start to SHA-256 verification. */
  verifiedSec: number | null;
  playbackSec: number;
  bursts: number;
  snapshot: EngineSnapshot;
  cpuSec: number;
  audioSec: number;
}

export async function q6Plan(data: Uint8Array, profile: Q6Profile, name = 'file.bin', tid = 0x1234): Promise<Q6Plan> {
  return Q6Plan.create({ name, mime: 'application/octet-stream', bytes: data }, { profile, maxFileSize: LIMIT_Q6, tid });
}

/** Decode `sig` (already through the channel) with a V6 receiver; `pre` = seconds of audio before playback start. */
export async function decodeQuiet(sig: Float32Array, rx: number, transferId: number, data: Uint8Array, o: { pre: number; v5?: boolean; prefilterHz?: number | null; v6?: boolean; stages?: { blanking?: boolean; notch?: boolean; refine?: boolean }; bands?: typeof Q6_BANDS } = { pre: 0 }): Promise<{ completed: boolean; verifiedSec: number | null; snapshot: EngineSnapshot; cpuSec: number }> {
  let pushed = 0;
  let verifiedAt: number | null = null;
  const e = new ReceiverEngine(
    { profiles: o.v5 ? QUIET_PROFILES : [], sampleRate: rx, maxFileSize: LIMIT_Q6, quiet6: o.v6 === false ? [] : (o.bands ?? Q6_BANDS), mfskPrefilterHz: o.prefilterHz ?? null, q6Stages: o.stages },
    (ev) => {
      if (ev.kind === 'receiver' && ev.event.kind === 'verified') verifiedAt ??= pushed / rx;
    },
  );
  const t0 = performance.now();
  for (let off = 0; off < sig.length; off += 2048) {
    const c = sig.subarray(off, off + 2048);
    pushed += c.length;
    e.push(c);
    if (verifiedAt === null) await e.idle();
  }
  await e.idle();
  const cpuSec = (performance.now() - t0) / 1000;
  const file = e.receiver.getFile(transferId)?.file;
  const completed = !!file && bytesEqual(file, data);
  return { completed, verifiedSec: completed && verifiedAt !== null ? Math.max(0, verifiedAt - o.pre) : null, snapshot: e.snapshot(), cpuSec };
}

export async function runQ6(
  data: Uint8Array,
  profile: Q6Profile,
  channel: (x: Float32Array) => Float32Array,
  o: { sr?: number; rx?: number; amplitude?: number; render?: Q6RenderOptions; pre?: number; post?: number; packets?: number[] } = {},
): Promise<Q6RunResult> {
  const sr = o.sr ?? 48000;
  const plan = await q6Plan(data, profile);
  const clean = renderQ6ToSamples(plan, plan.bursts(o.packets), sr, o.amplitude ?? 0.35, o.render ?? Q6_RENDER);
  const pre = o.pre ?? 0.3;
  const sig = channel(concatF32([silence(pre, sr), clean, silence(o.post ?? 0.4, sr)]));
  const rx = o.rx ?? sr;
  const d = await decodeQuiet(sig, rx, 0x51600000 | plan.info.tid, data, { pre });
  return { completed: d.completed, verifiedSec: d.verifiedSec, playbackSec: clean.length / sr, bursts: plan.bursts(o.packets).length, snapshot: d.snapshot, cpuSec: d.cpuSec, audioSec: sig.length / rx };
}

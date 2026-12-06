/**
 * V28 acoustic environment profiles. WAVEFORM SIMULATION: real rendered audio through synthetic
 * rooms (seeded reverberation, recorded-like noise models from tests/envNoise.ts), decoded by the
 * full receiver, FIRST PASS ONLY (no repair round). Not a physical result; the environments are
 * models, chosen to stress different weaknesses.
 */
import { it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getQ6Profile, type Q6Profile } from '../src/modem/quiet6/params';
import { renderQ6ToSamples, Q6_RENDER } from '../src/modem/quiet6/plan';
import { concatF32, randomBytes, reverb, scale, silence } from './helpers';
import { mix, noise, type NoiseKind } from './envNoise';
import { decodeQuiet, q6Plan } from './q6pipeline';

const SR = 48000;
const MIC = 0.12; // attenuation from speaker to microphone at ~1 m (model)
const FLOOR = 0.0004;

interface Env { key: string; label: string; rt60: number; wet: number; noise?: NoiseKind; inrDb?: number; att?: number }
const ENVS: Env[] = [
  { key: 'quiet', label: 'Quiet small room (RT60 0.3 s)', rt60: 0.3, wet: 0.3 },
  { key: 'hall', label: 'Reverberant hall (RT60 1.5 s, strong tail)', rt60: 1.5, wet: 0.9 },
  { key: 'crowd', label: 'Crowded room: babble +20 dB, RT60 0.6 s', rt60: 0.6, wet: 0.5, noise: 'babble', inrDb: 20 },
  { key: 'machinery', label: 'Machinery +20 dB, RT60 0.8 s', rt60: 0.8, wet: 0.5, noise: 'machinery', inrDb: 20 },
  { key: 'outdoor', label: 'Outdoors: wind +10 dB, no reverb, 2× farther', rt60: 0.05, wet: 0, noise: 'wind', inrDb: 10, att: 0.5 },
  { key: 'tone', label: 'In-band tone at 19.1 kHz, −6 dB re signal', rt60: 0.3, wet: 0.3, noise: 'tone', inrDb: -6 },
];

function channel(env: Env, seed: number) {
  return (x: Float32Array) => {
    let y = scale(x, MIC * (env.att ?? 1));
    if (env.wet > 0) y = reverb(y, SR, env.rt60, env.wet, seed);
    let sigRms = 0, n = 0;
    for (const v of y) if (v !== 0) { sigRms += v * v; n++; }
    sigRms = Math.sqrt(sigRms / Math.max(1, n));
    const m = env.noise ? mix(y, noise(env.noise, y.length / SR, SR, seed + 7), env.inrDb ?? 0, sigRms, SR, { floor: FLOOR, seed }) : mix(y, new Float32Array(1), -200, sigRms, SR, { floor: FLOOR, seed });
    for (let i = 0; i < m.length; i++) m[i] = Math.max(-1, Math.min(1, m[i]));
    return m;
  };
}

it('V28 environments × profiles (waveform simulation, first pass)', async () => {
  const profiles: Q6Profile[] = ['q6-speed', 'q6-auto', 'q6-robust', 'q6-range'].map((k) => getQ6Profile(k)!);
  const sizes = [200, 1024];
  const seeds = 5;
  const rows: Array<{ env: string; size: number; profile: string; ok: number; median: number | null; playback: number }> = [];
  for (const env of ENVS) for (const size of sizes) for (const p of profiles) {
    let ok = 0, playback = 0;
    const t: number[] = [];
    for (let s = 0; s < seeds; s++) {
      const data = randomBytes(size, 300 + s);
      const plan = await q6Plan(data, p, 'f.bin', 0x3000 + s);
      const clean = renderQ6ToSamples(plan, plan.bursts(), SR, 0.35, Q6_RENDER);
      playback = clean.length / SR;
      const sig = channel(env, 1000 + s * 17 + size)(concatF32([silence(0.3, SR), clean, silence(0.6, SR)]));
      const d = await decodeQuiet(sig, SR, 0x51600000 | plan.info.tid, data, { pre: 0.3 });
      if (d.completed) { ok++; if (d.verifiedSec !== null) t.push(d.verifiedSec); }
    }
    t.sort((a, b) => a - b);
    rows.push({ env: env.key, size, profile: p.key, ok, median: t.length ? +t[Math.floor(t.length / 2)].toFixed(2) : null, playback: +playback.toFixed(2) });
  }
  // Recommendation per environment and size: the fastest profile that verified every trial.
  const rec = ENVS.flatMap((env) => sizes.map((size) => {
    const cand = rows.filter((r) => r.env === env.key && r.size === size && r.ok === seeds).sort((a, b) => (a.median ?? 1e9) - (b.median ?? 1e9));
    return { env: env.key, size, best: cand[0]?.profile ?? null, median: cand[0]?.median ?? null };
  }));
  mkdirSync('docs/bench-v9', { recursive: true });
  writeFileSync('docs/bench-v9/v28-environments.json', JSON.stringify({ generated: new Date().toISOString(), seeds, rows, recommendation: rec }, null, 2) + '\n');
  const md = ['# V28 acoustic environments (waveform simulation)', '', `Generated ${new Date().toISOString().slice(0, 10)} by \`tests/v28env.bench.ts\`. Rendered audio through modelled rooms (seeded reverberation, synthetic noise sources from \`tests/envNoise.ts\`, microphone noise floor, clipping), decoded by the full receiver. **First pass only, no repair round**, ${seeds} random files per cell. These are models, not measurements: real rooms, speakers and microphones differ.`, ''];
  md.push('| Environment | Model |', '|---|---|');
  for (const e of ENVS) md.push(`| ${e.key} | ${e.label} |`);
  for (const size of sizes) {
    md.push('', `## ${size} B: files verified out of ${seeds} (median seconds to verification)`, '', `| Environment | ${profiles.map((p) => p.key).join(' | ')} |`, `|---|${profiles.map(() => '---:').join('|')}|`);
    for (const e of ENVS) md.push(`| ${e.key} | ${profiles.map((p) => { const r = rows.find((x) => x.env === e.key && x.size === size && x.profile === p.key)!; return `${r.ok}${r.median !== null ? ` (${r.median})` : ''}`; }).join(' | ')} |`);
  }
  md.push('', '## Fastest profile that verified every trial', '', `| Environment | ${sizes.map((s) => `${s} B`).join(' | ')} |`, `|---|${sizes.map(() => '---').join('|')}|`);
  for (const e of ENVS) md.push(`| ${e.key} | ${sizes.map((s) => { const r = rec.find((x) => x.env === e.key && x.size === s)!; return r.best ? `${r.best} (${r.median} s)` : 'none (all lost at least one trial)'; }).join(' | ')} |`);
  writeFileSync('docs/bench-v9/v28-environments.md', md.join('\n') + '\n');
}, 3_600_000);

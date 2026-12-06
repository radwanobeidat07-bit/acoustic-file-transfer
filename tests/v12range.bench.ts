/**
 * V12 long-range profile benchmark. WAVEFORM SIMULATION: real rendered audio → attenuation,
 * optional two-path echo, white Gaussian noise → the full ReceiverEngine (preamble detection,
 * demodulation, Viterbi, reassembly, SHA-256). First pass only (no repair round), because at
 * the edge of range the answer channel is as weak as the data channel. Not a physical result:
 * real range depends on speaker/microphone response, room and orientation.
 *
 * In-band SNR = signal power / noise power inside the 1.5 kHz the band occupies.
 */
import { it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getQ6Profile, Q6_MODES, burstSeconds, infoBitrate, type Q6Profile } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6ToSamples, Q6_RENDER } from '../src/modem/quiet6/plan';
import { concatF32, silence } from './helpers';
import { decodeQuiet, q6Plan } from './q6pipeline';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(n: number, seed: number): Uint8Array {
  const r = mulberry32(seed);
  return Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
}

const SR = 48000;
const BAND_FRACTION = 1500 / (SR / 2);

function channel(x: Float32Array, snrDb: number, seed: number, echo: boolean): Float32Array {
  // Reference power: the clean signal's mean power over its active (non-silent) samples.
  let p = 0, n = 0;
  for (const v of x) if (v !== 0) { p += v * v; n++; }
  const ps = p / Math.max(1, n);
  const sigma = Math.sqrt(ps / 10 ** (snrDb / 10) / BAND_FRACTION);
  const r = mulberry32(seed);
  const y = new Float32Array(x.length);
  const d = Math.round(0.0013 * SR); // 1.3 ms reflection (≈ 45 cm extra path), 0.6 amplitude
  for (let i = 0; i < x.length; i++) {
    let s = x[i];
    if (echo && i >= d) s += 0.6 * x[i - d];
    // Box–Muller
    const u = Math.max(1e-12, r()), v = r();
    y[i] = s + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  return y;
}

async function once(data: Uint8Array, profile: Q6Profile, snrDb: number, seed: number, echo: boolean) {
  const plan: Q6Plan = await q6Plan(data, profile, 'f.bin', 0x2000 + (seed & 0xfff));
  const clean = renderQ6ToSamples(plan, plan.bursts(), SR, 0.35, Q6_RENDER);
  const pre = 0.3;
  const sig = channel(concatF32([silence(pre, SR), clean, silence(0.4, SR)]), snrDb, seed * 7919 + 1, echo);
  const d = await decodeQuiet(sig, SR, 0x51600000 | plan.info.tid, data, { pre });
  return { ok: d.completed, sec: d.verifiedSec, playback: clean.length / SR };
}

it('V12 long-range profile vs existing profiles (waveform simulation)', async () => {
  const range = getQ6Profile('q6-range')!;
  const range4: Q6Profile = { ...range, id: 68, key: 'q6-range4', name: 'Long range ×4 (data and metadata ×4)', mode: Q6_MODES[5], metaMode: Q6_MODES[5] };
  const profiles: Q6Profile[] = [getQ6Profile('q6-auto')!, getQ6Profile('q6-robust')!, range, range4];
  const snrs = [10, 6, 3, 1, -1, -3, -5];
  const sizes = [64, 600];
  const seeds = 8;
  const rows: Array<Record<string, unknown>> = [];
  for (const echo of [false, true]) {
    for (const size of sizes) {
      for (const p of profiles) {
        for (const snr of snrs) {
          let ok = 0, playback = 0;
          const times: number[] = [];
          for (let s = 0; s < seeds; s++) {
            const r = await once(randomBytes(size, 100 + s), p, snr, 1000 * s + snr + (echo ? 50 : 0) + size, echo);
            if (r.ok) { ok++; if (r.sec !== null) times.push(r.sec); }
            playback = r.playback;
          }
          times.sort((a, b) => a - b);
          rows.push({ echo, size, profile: p.key, snrDb: snr, ok, of: seeds, playbackSec: +playback.toFixed(2), medianVerifiedSec: times.length ? +times[Math.floor(times.length / 2)].toFixed(2) : null });
        }
      }
    }
  }
  mkdirSync('docs/bench-v9', { recursive: true });
  writeFileSync('docs/bench-v9/v12-range.json', JSON.stringify({ generated: new Date().toISOString(), method: 'waveform simulation, first pass, white Gaussian noise, optional 1.3 ms echo at 0.6', rows }, null, 2) + '\n');
  const md: string[] = ['# V12 long-range profile (waveform simulation)', '', `Generated ${new Date().toISOString().slice(0, 10)} by \`tests/v12range.bench.ts\`. Real rendered audio, attenuated and mixed with white Gaussian noise (optionally a 1.3 ms echo at 0.6 amplitude), decoded by the full receiver. **First pass only, no repair.** ${seeds} random files per cell. In-band SNR is measured over the 1.5 kHz the band occupies. This is not a physical range measurement.`, ''];
  md.push('| Profile | Data mode | Information rate |', '|---|---|---:|');
  for (const p of profiles) md.push(`| ${p.key} | ${p.mode.label} (metadata: ${p.metaMode.label}) | ${Math.round(infoBitrate(p.band, p.mode))} bit/s |`);
  md.push('', `One 64-byte burst lasts ${burstSeconds(range.band, Q6_MODES[0], 100).toFixed(2)} s in DBPSK r1/2, ${burstSeconds(range.band, Q6_MODES[4], 100).toFixed(2)} s with ×2, ${burstSeconds(range.band, Q6_MODES[5], 100).toFixed(2)} s with ×4 (100-byte body).`, '');
  for (const echo of [false, true]) {
    for (const size of sizes) {
      md.push(`## ${size} B file, ${echo ? 'with a 1.3 ms echo' : 'noise only'}: files verified out of ${seeds} (median seconds to verification)`, '', `| Profile | Playback (s) | ${snrs.map((s) => `${s} dB`).join(' | ')} |`, `|---|---:|${snrs.map(() => '---:').join('|')}|`);
      for (const p of profiles) {
        const r = rows.filter((x) => x.echo === echo && x.size === size && x.profile === p.key);
        md.push(`| ${p.key} | ${r[0].playbackSec} | ${r.map((x) => `${x.ok}${x.medianVerifiedSec !== null ? ` (${x.medianVerifiedSec})` : ''}`).join(' | ')} |`);
      }
      md.push('');
    }
  }
  writeFileSync('docs/bench-v9/v12-range.md', md.join('\n') + '\n');
}, 3_600_000);

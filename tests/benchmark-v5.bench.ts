/**
 * V5 quiet transmission benchmark (simulation only).
 *
 *   npm run bench:v5                 → docs/benchmark-v5-results.{md,json}
 *   BENCH_QUICK=1 npm run bench:v5   → smoke run (…-quick.{md,json})
 *
 * Everything is rendered audio through channel models in Node: digital loopback and
 * simulated acoustic channels. No number here is a physical measurement.
 */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { createTransmitter } from '../src/modem/transmitter';
import { getProfile, PROFILES } from '../src/modem/profiles';
import { DEFAULT_QUIET_PRESET, presetProfile, QUIET_PRESETS, QUIET_PROFILES, quietProfile, type QuietPreset } from '../src/modem/quiet/profiles';
import { analyzeWaveform } from '../src/modem/quiet/spectrum';
import { QUIET_DEFAULT_AMPLITUDE, quietRenderOptions } from '../src/settings';
import { ReceiverEngine } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { bytesEqual } from '../src/utils/bytes';
import { channels, IMPLEMENTATIONS, runOne } from './bench/harness';
import { addEchoes, addNoise, biquad, concatF32, randomBytes, resample, reverb, scale, silence } from './helpers';
import { LIMIT, makePlan } from './pipeline';

const QUICK = !!process.env.BENCH_QUICK;
const SR = 48000;
const AMP = QUIET_DEFAULT_AMPLITUDE;
const TRIALS = QUICK ? 1 : 3;

type Ch = { id: string; label: string; rx?: number; fn: (x: Float32Array, seed: number) => Float32Array };
const lp = (x: Float32Array, f: number, n: number, sr = SR) => { let y = x; for (let i = 0; i < n; i++) y = biquad(y, 'lp', f, 0.7, sr); return y; };
const inbandNoise = (n: number, rms: number, seed: number) => biquad(biquad(addNoise(new Float32Array(n), rms, seed), 'hp', 17000, 0.7, SR), 'lp', 21500, 0.7, SR);

const CHANNELS: Ch[] = [
  { id: 'loopback', label: 'Digital loopback (no impairment)', fn: (x) => x },
  { id: 'noise', label: 'White noise (RMS 0.002) — quiet room', fn: (x, s) => addNoise(x, 0.002, s) },
  { id: 'hf-rolloff', label: 'Steep high-frequency roll-off (4× low-pass 18.5 kHz) + noise', fn: (x, s) => addNoise(lp(x, 18500, 4), 0.0005, s) },
  { id: 'inband-noise', label: 'In-band noise 17–21.5 kHz, signal −20 dB', fn: (x, s) => { const n = inbandNoise(x.length, 0.05, s); return x.map((v, i) => v * 0.1 + n[i] * 0.25); } },
  { id: 'multipath', label: 'Multipath (−0.5 reflection at 0.7 ms + echoes) and noise', fn: (x, s) => addNoise(addEchoes(x, SR, [[0.0007, -0.5], [0.004, 0.4], [0.013, 0.3], [0.031, 0.2]]), 0.002, s) },
  { id: 'reverb', label: 'Reverberation RT60 0.6 s (wet 0.7)', fn: (x, s) => addNoise(reverb(x, SR, 0.6, 0.7, s), 0.002, s + 1) },
  { id: 'drift', label: 'Clock drift +500 ppm', fn: (x, s) => addNoise(resample(x, 1 + 500e-6), 0.002, s) },
  { id: 'rx44k', label: '48 kHz sender → 44.1 kHz receiver (+100 ppm)', rx: 44100, fn: (x) => resample(x, (44100 / SR) * (1 + 100e-6)) },
  { id: 'weak', label: 'Weak signal (−46 dB) near the noise floor', fn: (x, s) => addNoise(scale(x, 0.005), 0.0005, s) },
  { id: 'distortion', label: 'Nonlinear speaker distortion (tanh)', fn: (x) => x.map((v) => Math.tanh(4 * v) / 4) },
  { id: 'deep-notch', label: 'Severe comb filter (−0.8 reflection at 0.7 ms) — stress', fn: (x, s) => addNoise(addEchoes(x, SR, [[0.0007, -0.8], [0.004, 0.5], [0.013, 0.35], [0.031, 0.25]]), 0.002, s) },
  { id: 'no-hf', label: 'Device without high-frequency response (6× low-pass 15 kHz)', fn: (x, s) => addNoise(lp(x, 15000, 6), 0.001, s) },
];

interface Row {
  profile: string;
  channel: string;
  bytes: number;
  trial: number;
  completed: boolean;
  playbackSec: number;
  verifiedSec: number | null;
  goodputBps: number | null;
  framesSent: number;
  framesOk: number;
  framesBad: number;
  preambles: number;
  cpuPerAudioSec: number;
}

async function runQuiet(p: QuietPreset, ch: Ch, bytes: number, trial: number): Promise<Row> {
  const data = randomBytes(bytes, 1000 + trial * 31 + bytes);
  const profile = presetProfile(p);
  const plan = await makePlan(data, profile, p.config.packetSize);
  const clean = renderToSamples(plan, plan.sequence(), createTransmitter(profile, SR, AMP), quietRenderOptions(p.config, AMP));
  const sig = ch.fn(concatF32([silence(0.2, SR), clean, silence(0.5, SR)]), 7 + trial);
  const rx = ch.rx ?? SR;
  let verifiedAt: number | null = null;
  let pushed = 0, ok = 0, bad = 0;
  const e = new ReceiverEngine({ profiles: QUIET_PROFILES, sampleRate: rx, maxFileSize: LIMIT }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') verifiedAt ??= pushed / rx;
    if (ev.kind === 'receiver' && ev.event.kind === 'packet') ok++;
    if (ev.kind === 'receiver' && ev.event.kind === 'corrupt') bad++;
  });
  const t0 = performance.now();
  for (let o = 0; o < sig.length; o += 4096) {
    const c = sig.subarray(o, o + 4096);
    pushed += c.length;
    e.push(c);
    if (verifiedAt === null) await e.idle();
  }
  await e.idle();
  const cpu = (performance.now() - t0) / 1000;
  const file = e.receiver.getFile(plan.transferId)?.file;
  const completed = !!file && bytesEqual(file, data);
  const playbackSec = clean.length / SR;
  // Receiver-verified time: from the start of playback (after the 0.2 s pre-roll) to SHA-256 verification.
  const verifiedSec = completed && verifiedAt !== null ? Math.max(0, verifiedAt - 0.2) : null;
  return {
    profile: p.key, channel: ch.id, bytes, trial, completed, playbackSec, verifiedSec,
    goodputBps: verifiedSec ? (bytes * 8) / verifiedSec : null,
    framesSent: plan.sequence().length, framesOk: ok, framesBad: bad,
    preambles: e.snapshot().frames.preambles,
    cpuPerAudioSec: cpu / (sig.length / rx),
  };
}

const med = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const fS = (s: number | null) => (s == null ? '—' : s < 10 ? `${s.toFixed(2)} s` : `${s.toFixed(1)} s`);

it('V5 quiet benchmark', async () => {
  const started = performance.now();
  const rows: Row[] = [];
  const presets = QUICK ? QUIET_PRESETS.slice(0, 2) : QUIET_PRESETS;
  const chans = QUICK ? CHANNELS.filter((c) => ['loopback', 'hf-rolloff', 'no-hf'].includes(c.id)) : CHANNELS;
  // A. Channel matrix, 1 KiB random binary (incompressible), TRIALS seeds each.
  const only = process.env.BENCH_ONLY; // engineering: time one section
  if (only !== 'skipA') for (const p of presets) for (const ch of chans) for (let t = 1; t <= TRIALS; t++) {
    const t0 = performance.now();
    rows.push(await runQuiet(p, ch, 1024, t));
    if (process.env.BENCH_TRACE) console.log(`TRACE ${p.key} ${ch.id} t${t} ${((performance.now() - t0) / 1000).toFixed(1)} s ok=${rows[rows.length - 1].completed}`);
    if (only === 'A1') break;
  }
  if (only === 'A1') return;
  // B. Size sweep on loopback and noise (Robust, Fast).
  const sizes = QUICK ? [50] : [50, 1024, 5120, 10240];
  const sweep: Row[] = [];
  for (const p of QUIET_PRESETS.slice(0, 2)) for (const b of sizes) for (const chId of ['loopback', 'noise']) {
    const t0 = performance.now();
    sweep.push(await runQuiet(p, CHANNELS.find((c) => c.id === chId)!, b, 1));
    if (process.env.BENCH_TRACE) console.log(`TRACE sweep ${p.key} ${b} ${chId} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }

  // C. Cross-version comparison on the shared harness (perfect loopback, receiver-verified time).
  const cross: Array<{ id: string; label: string; bytes: number; verified: number | null; playback: number | null; senderConfirmed: number | null; ok: boolean }> = [];
  const loop = channels(1).find((c) => c.id === 'loopback')!;
  const ids = ['v1', 'v2-qpsk', 'v3.2-auto', 'v5-quiet-robust', 'v5-quiet-fast'];
  for (const id of ids) for (const b of QUICK ? [50] : [50, 1024]) {
    const impl = IMPLEMENTATIONS.find((i) => i.id === id)!;
    const t0 = performance.now();
    const r = await runOne(impl, loop, b, 1);
    if (process.env.BENCH_TRACE) console.log(`TRACE cross ${id} ${b} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    cross.push({ id, label: impl.label, bytes: b, verified: r.receiverVerifiedSec, playback: r.senderPlaybackSec ?? null, senderConfirmed: r.senderConfirmedSec ?? null, ok: r.completed });
  }

  // D. Spectrum of the generated waveform (digital) — every preset, shaping ablation, V1 for contrast.
  const spec: Array<{ label: string; inBand: number; leak: number; oob: number; peak: number; rms: number; clipped: number }> = [];
  const specBytes = randomBytes(512, 5);
  for (const p of QUIET_PRESETS) {
    const plan = await makePlan(specBytes, presetProfile(p), p.config.packetSize);
    const x = renderToSamples(plan, plan.sequence(), createTransmitter(plan.options.profile, SR, AMP), quietRenderOptions(p.config, AMP));
    const a = analyzeWaveform(x, SR, { loHz: p.config.loHz, hiHz: p.config.hiHz });
    spec.push({ label: p.name, inBand: a.inBandFraction, leak: a.audibleLeakageDb, oob: a.outOfBandDb, peak: a.peak, rms: a.rms, clipped: a.clippedSamples });
  }
  for (const [label, patch] of [['Robust without glide (V1-style frequency steps, 1.5 ms fades)', { glide: 0, rampMs: 1.5 }], ['Robust with 10 ms fades but no glide', { glide: 0 }]] as const) {
    const c = { ...DEFAULT_QUIET_PRESET.config, ...patch };
    const plan = await makePlan(specBytes, quietProfile(c), c.packetSize);
    const x = renderToSamples(plan, plan.sequence(), createTransmitter(plan.options.profile, SR, AMP), quietRenderOptions(c, AMP));
    const a = analyzeWaveform(x, SR, { loHz: c.loHz, hiHz: c.hiHz });
    spec.push({ label, inBand: a.inBandFraction, leak: a.audibleLeakageDb, oob: a.outOfBandDb, peak: a.peak, rms: a.rms, clipped: a.clippedSamples });
  }
  {
    const v1 = getProfile(2)!;
    const plan = await makePlan(specBytes, v1);
    const x = renderToSamples(plan, plan.sequence(), createTransmitter(v1, SR, 0.7), { leadInMs: 400, gapMs: 30 });
    const a = analyzeWaveform(x, SR, { loHz: 18500, hiHz: 20000 });
    spec.push({ label: 'V1 Standard (audible, for contrast; band = 18.5–20 kHz)', inBand: a.inBandFraction, leak: a.audibleLeakageDb, oob: a.outOfBandDb, peak: a.peak, rms: a.rms, clipped: a.clippedSamples });
  }

  // E. Receiver processing cost: quiet receiver (all four profiles) vs the audible auto receiver, 20 s of noise.
  const cost = (profiles: typeof PROFILES, rate: number) => {
    const e = new ReceiverEngine({ profiles, sampleRate: rate, maxFileSize: LIMIT }, () => {});
    const x = addNoise(new Float32Array(rate * 20), 0.01, 3);
    const t0 = performance.now();
    for (let o = 0; o < x.length; o += 4096) e.push(x.subarray(o, o + 4096));
    return (performance.now() - t0) / 1000 / 20;
  };
  const cpuQuiet = cost(QUIET_PROFILES, 48000);
  const cpuAuto = cost(PROFILES, 48000);

  // ---------------------------------------------------------------- report
  let commit = 'unknown';
  try { commit = execSync('git rev-parse --short HEAD').toString().trim(); } catch { /* not a repo */ }
  const out: string[] = [];
  out.push('# V5 quiet transmission benchmark (simulation only)', '');
  out.push(`Generated by \`npm run bench:v5\`${QUICK ? ' (quick)' : ''} on ${new Date().toISOString().slice(0, 10)} at commit ${commit} (Node ${process.version}).`, '');
  out.push('**Every number is digital loopback or a simulated acoustic channel** (rendered audio through filters, noise, echoes and resampling in Node). **No physical speaker-to-microphone measurement is included**; physical results, maximum reliable distance and audibility are **unavailable** until the procedure in docs/V5.md §12 is run. Payloads are random binary (incompressible). Quiet waveforms use the default amplitude 0.35, half the 0.7 of the audible modes, against the same absolute noise.', '');
  out.push('Times are **receiver-verified** (playback start → the receiver verified the SHA-256). V5 is one-way: the sender only knows when playback ended.', '');

  out.push('## A. Profiles × channels — 1 KiB random binary', '');
  out.push(`| Channel | ${presets.map((p) => p.name.replace(/^Quiet /, '')).join(' | ')} |`);
  out.push(`|---|${presets.map(() => '---').join('|')}|`);
  for (const ch of chans) {
    const cells = presets.map((p) => {
      const rs = rows.filter((r) => r.profile === p.key && r.channel === ch.id);
      const okN = rs.filter((r) => r.completed).length;
      const v = med(rs.filter((r) => r.completed).map((r) => r.verifiedSec!));
      const per = rs.reduce((a, r) => a + r.framesBad, 0) / Math.max(1, rs.reduce((a, r) => a + r.framesOk + r.framesBad, 0));
      const sync = rs.reduce((a, r) => a + r.preambles, 0) / Math.max(1, rs.reduce((a, r) => a + r.framesSent, 0));
      return okN ? `${okN}/${rs.length} ✓ ${fS(v)} · ${(8192 / v!).toFixed(0)} bit/s · PER ${(per * 100).toFixed(0)} % · sync ${(Math.min(1, sync) * 100).toFixed(0)} %` : `**0/${rs.length} failed** · sync ${(Math.min(1, sync) * 100).toFixed(0)} %`;
    });
    out.push(`| ${ch.label} | ${cells.join(' | ')} |`);
  }
  out.push('', 'PER = frames that failed CRC/RS among decoded frames; sync = preambles detected / frames sent (capped at 100 %).', '');

  out.push('## B. File sizes (Robust and Fast)', '');
  out.push('| Profile | Size | Channel | Playback | Receiver-verified | Payload goodput | Result |');
  out.push('|---|---|---|---|---|---|---|');
  for (const r of sweep) out.push(`| ${QUIET_PRESETS.find((p) => p.key === r.profile)!.name.replace(/^Quiet /, '')} | ${r.bytes >= 1024 ? `${r.bytes / 1024} KiB` : `${r.bytes} B`} | ${r.channel} | ${fS(r.playbackSec)} | ${fS(r.verifiedSec)} | ${r.goodputBps ? `${r.goodputBps.toFixed(0)} bit/s` : '—'} | ${r.completed ? 'SHA-256 ✓' : 'failed'} |`);
  out.push('');

  out.push('## C. Cross-version comparison (shared harness, perfect loopback)', '');
  out.push('| Implementation | Size | Receiver-verified | Sender playback | Sender-confirmed (V3+ only) | Result |');
  out.push('|---|---|---|---|---|---|');
  for (const c of cross) out.push(`| ${c.label} | ${c.bytes} B | ${fS(c.verified)} | ${fS(c.playback)} | ${fS(c.senderConfirmed)} | ${c.ok ? '✓' : 'failed'} |`);
  out.push('', 'V3.2 confirms delivery acoustically (sender-confirmed time includes the reply); V1, V2 and V5 are one-way, so only receiver-verified time is comparable across all rows. V4 connected transfers add discovery/connection/consent on top of V3.2 (docs/benchmark-v4-results.md) and are not repeated here. V3.0/V3.1 results: docs/benchmark-compare-results.md.', '');

  out.push('## D. Generated waveform spectrum (digital analysis, 48 kHz)', '');
  out.push('| Waveform | Energy in band | Energy below 16 kHz (rel. band) | Out-of-band (rel. band) | Peak | RMS | Clipped samples |');
  out.push('|---|---|---|---|---|---|---|');
  for (const s of spec) out.push(`| ${s.label} | ${(s.inBand * 100).toFixed(2)} % | ${s.leak.toFixed(1)} dB | ${s.oob.toFixed(1)} dB | ${s.peak.toFixed(3)} | ${s.rms.toFixed(3)} | ${s.clipped} |`);
  out.push('', 'This describes the samples handed to the speaker. Speaker nonlinearity can create audible products that a digital analysis cannot show; only physical recordings can.', '');

  out.push('## E. Receiver processing cost', '');
  out.push(`Decoder CPU time per second of audio on this machine (Node, one core): quiet receiver listening for all ${QUIET_PROFILES.length} quiet profiles **${(cpuQuiet * 1000).toFixed(0)} ms/s**; audible auto receiver (V1 + V2 profiles) ${(cpuAuto * 1000).toFixed(0)} ms/s. Median while decoding the A matrix: ${(med(rows.map((r) => r.cpuPerAudioSec))! * 1000).toFixed(0)} ms/s.`, '');
  out.push(`Benchmark wall time: ${((performance.now() - started) / 1000).toFixed(0)} s.`, '');

  const base = `docs/benchmark-v5-results${QUICK ? '-quick' : ''}`;
  writeFileSync(`${base}.md`, out.join('\n'));
  writeFileSync(`${base}.json`, JSON.stringify({ generated: new Date().toISOString(), commit, simulated: true, amplitude: AMP, rows, sweep, cross, spectrum: spec, cpu: { quietMsPerSec: cpuQuiet * 1000, autoMsPerSec: cpuAuto * 1000 } }, null, 2));
}, 7_200_000);

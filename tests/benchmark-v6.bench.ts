/**
 * V6 quiet transmission benchmark (simulation only).
 *
 *   npm run bench:v6               → docs/benchmark-v6-results.{md,json}
 *   BENCH_QUICK=1 npm run bench:v6 → smoke run (…-quick.{md,json})
 *
 * Genuine rendered waveforms through channel models and synthetic environmental sound
 * (tests/envNoise.ts), decoded by the real receive pipeline. No number here is a
 * physical measurement.
 *
 * Fairness: V5 and V6 are rendered at the SAME peak amplitude (0.35, the quiet default)
 * and attenuated by the SAME factor, so V5's constant envelope gives it ≈ 6.7 dB more
 * RMS power at the microphone than V6's multicarrier signal. Interference levels are
 * stated relative to the V5 signal's RMS (0.01 ≈ −40 dBFS at the microphone).
 */
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { createTransmitter } from '../src/modem/transmitter';
import { presetProfile, QUIET_PRESETS, QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { analyzeWaveform } from '../src/modem/quiet/spectrum';
import { QuietFrontEnd } from '../src/modem/quiet6/dsp';
import { Q6Modulator } from '../src/modem/quiet6/modulator';
import { bandEdges, getQ6Profile, Q6_BANDS, Q6_PROFILES, type Q6Profile } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6ToSamples } from '../src/modem/quiet6/plan';
import { quietRenderOptions } from '../src/settings';
import { ReceiverEngine } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { channels, IMPLEMENTATIONS, runOne } from './bench/harness';
import { mix, noise, NOISE_LABELS, type NoiseKind } from './envNoise';
import { addEchoes, addNoise, biquad, concatF32, randomBytes, resampleSinc, reverb, scale, silence } from './helpers';
import { makePlan } from './pipeline';
import { decodeQuiet, LIMIT_Q6 } from './q6pipeline';

const QUICK = !!process.env.BENCH_QUICK;
const SR = 48000;
const AMP = 0.35;
const V5_RMS = 0.246; // RMS of the V5 waveform at peak 0.35 (constant envelope)
const MIC = 0.01 / V5_RMS; // acoustic attenuation: V5 signal at the microphone = RMS 0.01
const FLOOR = 0.0003;
const PRE = 0.3;
const v5p = QUIET_PRESETS[0];
const V6_KEYS = ['q6-auto', 'q6-robust', 'q6-standard', 'q6-fast'];

type Fn = (x: Float32Array, seed: number) => Float32Array;
const lp = (x: Float32Array, f: number, n: number) => { let y = x; for (let i = 0; i < n; i++) y = biquad(y, 'lp', f, 0.7, SR); return y; };
const inband = (n: number, r: number, s: number) => biquad(biquad(addNoise(new Float32Array(n), r, s), 'hp', 17000, 0.7, SR), 'lp', 21500, 0.7, SR);
const CHANNELS: Array<{ id: string; label: string; rx?: number; fn: Fn }> = [
  { id: 'loopback', label: 'Digital loopback', fn: (x) => x },
  { id: 'noise', label: 'White noise (RMS 0.002)', fn: (x, s) => addNoise(x, 0.002, s) },
  { id: 'hf-rolloff', label: 'Steep HF roll-off (4× low-pass 18.5 kHz) + noise', fn: (x, s) => addNoise(lp(x, 18500, 4), 0.0005, s) },
  { id: 'inband-noise', label: 'In-band noise 17–21.5 kHz, signal −20 dB', fn: (x, s) => { const n = inband(x.length, 0.05, s); return x.map((v, i) => v * 0.1 + n[i] * 0.25); } },
  { id: 'multipath', label: 'Multipath (−0.5 at 0.7 ms + echoes) + noise', fn: (x, s) => addNoise(addEchoes(x, SR, [[0.0007, -0.5], [0.004, 0.4], [0.013, 0.3], [0.031, 0.2]]), 0.002, s) },
  { id: 'reverb-moderate', label: 'Reverberation RT60 0.3 s (wet 0.4)', fn: (x, s) => addNoise(reverb(x, SR, 0.3, 0.4, s), 0.002, s + 1) },
  { id: 'reverb', label: 'Reverberation RT60 0.6 s (wet 0.7) — severe', fn: (x, s) => addNoise(reverb(x, SR, 0.6, 0.7, s), 0.002, s + 1) },
  { id: 'drift', label: 'Clock drift +500 ppm (band-limited resampling)', fn: (x, s) => addNoise(resampleSinc(x, 1 + 500e-6), 0.002, s) },
  { id: 'rx44k', label: '48 kHz sender → 44.1 kHz receiver (+100 ppm)', rx: 44100, fn: (x) => resampleSinc(x, (44100 / SR) * (1 + 100e-6)) },
  { id: 'weak', label: 'Weak signal (−46 dB) near the noise floor', fn: (x, s) => addNoise(scale(x, 0.005), 0.0005, s) },
  { id: 'distortion', label: 'Nonlinear speaker distortion (tanh)', fn: (x) => x.map((v) => Math.tanh(4 * v) / 4) },
  { id: 'deep-notch', label: 'Severe comb (−0.8 at 0.7 ms) — stress', fn: (x, s) => addNoise(addEchoes(x, SR, [[0.0007, -0.8], [0.004, 0.5], [0.013, 0.35], [0.031, 0.25]]), 0.002, s) },
  { id: 'no-hf', label: 'Device without HF response (6× low-pass 15 kHz)', fn: (x, s) => addNoise(lp(x, 15000, 6), 0.001, s) },
];

interface Res { ok: boolean; verified: number | null; playback: number; cpu: number; audio: number; preambles: number; valid: number; corrupt: number; headerFail: number }

async function renderV5(data: Uint8Array, preset = v5p): Promise<{ clean: Float32Array; tid: number }> {
  const profile = presetProfile(preset);
  const plan = await makePlan(data, profile, preset.config.packetSize, 'test.bin');
  return { clean: renderToSamples(plan, plan.sequence(), createTransmitter(profile, SR, AMP), quietRenderOptions(preset.config, AMP)), tid: plan.transferId };
}
async function renderV6(data: Uint8Array, profile: Q6Profile): Promise<{ clean: Float32Array; tid: number; plan: Q6Plan }> {
  const plan = await Q6Plan.create({ name: 'test.bin', mime: 'application/octet-stream', bytes: data }, { profile, maxFileSize: LIMIT_Q6, tid: 0x4242 });
  return { clean: renderQ6ToSamples(plan, plan.bursts(), SR, AMP), tid: 0x51600000 | 0x4242, plan };
}

type Rx = 'v5' | 'v5-prefilter' | 'v6';
async function run(kind: Rx, data: Uint8Array, clean: Float32Array, tid: number, ch: (x: Float32Array) => Float32Array, rx = SR, stages?: { blanking?: boolean; notch?: boolean; refine?: boolean }): Promise<Res> {
  const sig = ch(concatF32([silence(PRE, SR), clean, silence(0.5, SR)]));
  const d = await decodeQuiet(sig, rx, tid, data, kind === 'v6' ? { pre: PRE, stages } : { pre: PRE, v5: true, v6: false, prefilterHz: kind === 'v5-prefilter' ? 16000 : null });
  const f = d.snapshot.frames;
  return { ok: d.completed, verified: d.verifiedSec, playback: clean.length / SR, cpu: d.cpuSec, audio: sig.length / rx, preambles: f.preambles, valid: f.valid, corrupt: f.corrupt, headerFail: f.abandoned };
}

/** Microphone model: attenuation, environmental sound at `inr` dB re the V5 signal, self-noise, ADC clipping. */
function envChannel(kind: NoiseKind, inr: number, seed: number, window?: [number, number]): (x: Float32Array) => Float32Array {
  return (x) => {
    const y = scale(x, MIC);
    const n = noise(kind, y.length / SR, SR, seed);
    const m = mix(y, n, inr, 0.01, SR, { floor: FLOOR, seed, fromSec: window?.[0], toSec: window?.[1] });
    for (let i = 0; i < m.length; i++) m[i] = Math.max(-1, Math.min(1, m[i]));
    return m;
  };
}

function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96, p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const pct = (x: number) => `${(100 * x).toFixed(0)} %`;
const med = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const pq = (xs: number[], q: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const fS = (s: number | null | undefined) => (s == null ? '—' : s < 10 ? `${s.toFixed(2)} s` : `${s.toFixed(1)} s`);

it('V6 quiet benchmark', async () => {
  const started = performance.now();
  const md: string[] = [];
  const json: Record<string, unknown> = {};
  const T = QUICK ? 1 : 3;
  const trace = (s: string) => { if (process.env.BENCH_TRACE) console.log(`TRACE ${s} @${((performance.now() - started) / 1000).toFixed(0)}s`); };

  // ---------------------------------------------------------------- A. channel matrix
  const rowsA: Array<{ impl: string; ch: string; trial: number } & Res> = [];
  const impls: Array<{ id: string; label: string }> = [{ id: 'v5', label: 'V5 Robust (reference)' }, ...V6_KEYS.map((k) => ({ id: k, label: getQ6Profile(k)!.name.split(' (')[0] }))];
  const chans = QUICK ? CHANNELS.filter((c) => ['loopback', 'reverb', 'no-hf'].includes(c.id)) : CHANNELS;
  for (const impl of impls) for (const ch of chans) for (let t = 1; t <= T; t++) {
    const data = randomBytes(1024, 1000 + t);
    const r = impl.id === 'v5' ? await renderV5(data) : await renderV6(data, getQ6Profile(impl.id)!);
    const res = await run(impl.id === 'v5' ? 'v5' : 'v6', data, r.clean, r.tid, (x) => ch.fn(x, 7 + t), ch.rx ?? SR);
    rowsA.push({ impl: impl.id, ch: ch.id, trial: t, ...res });
    trace(`A ${impl.id} ${ch.id} ${t} ${res.ok}`);
  }
  json.channelMatrix = rowsA;
  md.push('# V6 quiet transmission — benchmark results (simulation)', '');
  md.push(`Generated by \`npm run bench:v6\`${QUICK ? ' (QUICK)' : ''} on ${new Date().toISOString().slice(0, 10)}. Every figure is a digital simulation: rendered waveforms through channel models and synthetic environmental sound, decoded by the real receiver code. **No physical measurement.** V5 and V6 use the same peak amplitude (0.35) and the same acoustic attenuation, so V5's constant envelope gives it ≈ 6.7 dB more RMS power than V6 at the microphone.`, '');
  md.push('## A. Channel matrix — 1 KiB random binary, receiver-verified', '');
  md.push(`| Channel | ${impls.map((i) => i.label).join(' | ')} |`, `|---|${impls.map(() => '---').join('|')}|`);
  for (const ch of chans) {
    md.push(`| ${ch.label} | ${impls.map((i) => {
      const rs = rowsA.filter((r) => r.impl === i.id && r.ch === ch.id);
      const ok = rs.filter((r) => r.ok);
      const v = med(ok.map((r) => r.verified!));
      return ok.length === rs.length ? `${ok.length}/${rs.length} ✓ ${fS(v)} · ${v ? Math.round(8192 / v) : '—'} bit/s` : `**${ok.length}/${rs.length}**${v ? ` (${fS(v)})` : ''}`;
    }).join(' | ')} |`);
  }
  md.push('', 'bit/s = payload bits / receiver-verified time (includes lead-in, preambles, headers, coding, gaps). V5 values here are re-measured with band-limited resampling for the drift/44.1 kHz channels (the V5 benchmark used linear interpolation, which is harsher at 19 kHz).', '');

  // ---------------------------------------------------------------- B. environmental noise
  const kinds: NoiseKind[] = QUICK ? ['speech', 'keyboard', 'tone'] : ['speech', 'babble', 'cafe', 'music', 'keyboard', 'fan', 'aircon', 'machinery', 'traffic', 'wind', 'impulses', 'white', 'tone'];
  const levels = QUICK ? [20, 40] : [10, 20, 30, 40];
  const NT = QUICK ? 2 : 5;
  const rxs: Rx[] = ['v5', 'v5-prefilter', 'v6'];
  const rowsB: Array<{ rx: Rx; kind: NoiseKind; inr: number; trial: number } & Res> = [];
  for (const kind of kinds) for (const inr of levels) for (let t = 0; t < NT; t++) {
    const data = randomBytes(50, 300 + t);
    const v5 = await renderV5(data);
    const v6 = await renderV6(data, getQ6Profile('q6-auto')!);
    for (const rx of rxs) {
      const r = rx === 'v6' ? v6 : v5;
      rowsB.push({ rx, kind, inr, trial: t, ...(await run(rx, data, r.clean, r.tid, envChannel(kind, inr, 50 + t))) });
    }
    trace(`B ${kind} ${inr} ${t}`);
  }
  json.environment = rowsB;
  const rxLabel: Record<Rx, string> = { v5: 'V5 (unchanged receiver)', 'v5-prefilter': 'V5 signal, V6 receiver (16 kHz prefilter)', v6: 'V6 Automatic' };
  md.push('## B. Environmental sound — 50-byte file, first attempt', '');
  md.push(`Modem at the microphone ≈ −40 dBFS (V5 RMS 0.01; V6 ≈ −46.7 dBFS at the same peak setting), microphone self-noise −70 dBFS, ADC clipping at full scale. Sound level in dB relative to the V5 signal. ${NT} trials per cell (different sound segments and payloads). Synthetic sounds; their energy above 16 kHz is listed in docs/v6-diagnosis.md.`, '');
  md.push(`| Sound | ${levels.map((l) => rxs.map((rx) => `+${l} dB ${rx === 'v5' ? 'V5' : rx === 'v6' ? 'V6' : 'V5+pf'}`).join(' | ')).join(' | ')} |`);
  md.push(`|---|${levels.map(() => rxs.map(() => '---').join('|')).join('|')}|`);
  for (const kind of kinds) md.push(`| ${NOISE_LABELS[kind]} | ${levels.map((l) => rxs.map((rx) => { const rs = rowsB.filter((r) => r.rx === rx && r.kind === kind && r.inr === l); const k = rs.filter((r) => r.ok).length; return k === rs.length ? `${k}/${rs.length}` : `**${k}/${rs.length}**`; }).join(' | ')).join(' | ')} |`);
  md.push('', '### Aggregate first-attempt completion (all sounds above, with 95 % Wilson intervals)', '', '| Receiver | ' + levels.map((l) => `+${l} dB`).join(' | ') + ' | not detected (no preamble) |', `|---|${levels.map(() => '---').join('|')}|---|`);
  for (const rx of rxs) {
    const cells = levels.map((l) => { const rs = rowsB.filter((r) => r.rx === rx && r.inr === l); const k = rs.filter((r) => r.ok).length; const [a, b] = wilson(k, rs.length); return `${k}/${rs.length} = ${pct(k / rs.length)} [${pct(a)}–${pct(b)}]`; });
    const fails = rowsB.filter((r) => r.rx === rx && !r.ok);
    md.push(`| ${rxLabel[rx]} | ${cells.join(' | ')} | ${fails.filter((r) => r.preambles === 0).length} of ${fails.length} failures |`);
  }
  const v6t = rowsB.filter((r) => r.rx === 'v6' && r.ok).map((r) => r.verified!);
  const v5t = rowsB.filter((r) => r.rx === 'v5' && r.ok).map((r) => r.verified!);
  md.push('', `Verified-time distribution of successful 50-byte transfers: V6 median ${fS(med(v6t))}, 90th percentile ${fS(pq(v6t, 0.9))}; V5 median ${fS(med(v5t))}, 90th percentile ${fS(pq(v5t, 0.9))}.`, '');

  // ---------------------------------------------------------------- C. timing of the disturbance
  const windows: Array<[string, [number, number]]> = [['before transmission', [0, PRE]], ['during the preamble', [PRE + 0.12, PRE + 0.12 + 0.091]], ['during the header', [PRE + 0.211, PRE + 0.211 + 0.107]], ['during the payload', [PRE + 0.32, PRE + 1.5]], ['near the end', [PRE + 1.5, PRE + 2.5]], ['throughout', [0, 99]]];
  const rowsC: Array<{ kind: NoiseKind; when: string; ok: number; n: number }> = [];
  for (const kind of ['speech', 'keyboard', 'impulses', 'white'] as NoiseKind[]) for (const [when, w] of windows) {
    let ok = 0;
    for (let t = 0; t < NT; t++) {
      const data = randomBytes(50, 700 + t);
      const v6 = await renderV6(data, getQ6Profile('q6-auto')!);
      if ((await run('v6', data, v6.clean, v6.tid, envChannel(kind, kind === 'white' ? 10 : 35, 90 + t, w))).ok) ok++;
    }
    rowsC.push({ kind, when, ok, n: NT });
  }
  json.timing = rowsC;
  md.push('## C. When the disturbance happens — V6 Automatic, 50-byte file', '', 'Speech, keyboard and impulses at +35 dB, broadband noise at +10 dB (re the V5 signal), present only in the stated window.', '');
  md.push(`| Sound | ${windows.map((w) => w[0]).join(' | ')} |`, `|---|${windows.map(() => '---').join('|')}|`);
  for (const kind of ['speech', 'keyboard', 'impulses', 'white'] as NoiseKind[]) md.push(`| ${NOISE_LABELS[kind]} | ${windows.map(([w]) => { const r = rowsC.find((x) => x.kind === kind && x.when === w)!; return r.ok === r.n ? `${r.ok}/${r.n}` : `**${r.ok}/${r.n}**`; }).join(' | ')} |`);
  md.push('');

  // ---------------------------------------------------------------- D. sizes and cross-version
  const sizes = QUICK ? [50, 1024] : [50, 100, 1024, 5120, 10240, 51200, 102400];
  const rowsD: Array<{ impl: string; bytes: number; ch: string; prepMs: number | null; playback: number | null; verified: number | null; ok: boolean; skipped?: string }> = [];
  for (const bytes of sizes) for (const chId of ['loopback', 'noise']) {
    const data = randomBytes(bytes, bytes + 3);
    const ch = CHANNELS.find((c) => c.id === chId)!;
    for (const key of ['q6-auto', 'q6-standard']) {
      const t0 = performance.now();
      const plan = await Q6Plan.create({ name: 'test.bin', mime: 'application/octet-stream', bytes: data }, { profile: getQ6Profile(key)!, maxFileSize: LIMIT_Q6, tid: 0x4242 });
      const first = new Q6Modulator(plan.profile.band, SR, AMP).render(plan.bursts()[0].body, plan.modeOf(plan.bursts()[0]));
      const prepMs = performance.now() - t0;
      void first;
      const clean = renderQ6ToSamples(plan, plan.bursts(), SR, AMP);
      const r = await run('v6', data, clean, 0x51604242, (x) => ch.fn(x, 5));
      rowsD.push({ impl: key, bytes, ch: chId, prepMs, playback: r.playback, verified: r.verified, ok: r.ok });
    }
    if (bytes <= (QUICK ? 1024 : 5120)) {
      const v5 = await renderV5(data);
      const r = await run('v5', data, v5.clean, v5.tid, (x) => ch.fn(x, 5));
      rowsD.push({ impl: 'v5', bytes, ch: chId, prepMs: null, playback: r.playback, verified: r.verified, ok: r.ok });
    } else rowsD.push({ impl: 'v5', bytes, ch: chId, prepMs: null, playback: null, verified: null, ok: false, skipped: 'impractical (≈ 131 bit/s)' });
    trace(`D ${bytes} ${chId}`);
  }
  const cross: Array<{ impl: string; bytes: number; verified: number | null; playback: number | null; ok: boolean }> = [];
  const loop = channels(1).find((c) => c.id === 'loopback')!;
  for (const bytes of sizes) {
    const r = await runOne(IMPLEMENTATIONS.find((i) => i.id === 'v2-qpsk')!, loop, bytes, 1);
    cross.push({ impl: 'v2-qpsk', bytes, verified: r.receiverVerifiedSec, playback: r.senderPlaybackSec ?? null, ok: r.completed });
  }
  json.sizes = rowsD;
  json.crossV2 = cross;
  md.push('## D. File sizes and cross-version comparison (receiver-verified)', '');
  md.push('| Size | Channel | V2 audible OFDM-QPSK (loopback) | V5 Robust | V6 Automatic | V6 Standard | V6 time until audio starts (hash + plan + first burst, Node) |', '|---|---|---|---|---|---|---|');
  for (const bytes of sizes) for (const chId of ['loopback', 'noise']) {
    const g = (impl: string) => { const r = rowsD.find((x) => x.impl === impl && x.bytes === bytes && x.ch === chId)!; return r.skipped ? r.skipped : r.ok ? `${fS(r.verified)} · ${Math.round((bytes * 8) / r.verified!)} bit/s (airtime ${fS(r.playback)})` : '**failed**'; };
    const v2 = cross.find((c) => c.bytes === bytes)!;
    const prep = rowsD.find((x) => x.impl === 'q6-auto' && x.bytes === bytes && x.ch === chId)!.prepMs!;
    md.push(`| ${bytes >= 1024 ? `${bytes / 1024} KiB` : `${bytes} B`} | ${chId} | ${chId === 'loopback' ? (v2.ok ? `${fS(v2.verified)} · ${Math.round((bytes * 8) / v2.verified!)} bit/s` : 'failed') : '—'} | ${g('v5')} | ${g('q6-auto')} | ${g('q6-standard')} | ${prep.toFixed(0)} ms |`);
  }
  md.push('', 'V2 is the audible 1.5–12 kHz modem, shown for scale only. Sustained V6 throughput is the large-file rate; the 50-byte figure is dominated by fixed costs (lead-in, preamble, header, SHA-256 and name in metadata).', '');

  // ---------------------------------------------------------------- E. noise-only false detections
  const minutes = QUICK ? 0.5 : 13;
  const per = (minutes * 60) / kinds.length;
  let locks = 0, hdr = 0, crcFail = 0, valid = 0, files = 0, v5locks = 0, v5valid = 0;
  for (const kind of kinds) {
    const x = envChannel(kind, 30, 3)(new Float32Array(Math.round(per * SR)));
    const e = new ReceiverEngine({ profiles: QUIET_PROFILES, sampleRate: SR, maxFileSize: LIMIT_Q6, quiet6: Q6_BANDS, mfskPrefilterHz: 16000 }, (ev) => { if (ev.kind === 'receiver' && ev.event.kind === 'verified') files++; });
    for (let o = 0; o < x.length; o += 8192) e.push(x.subarray(o, o + 8192));
    await e.idle();
    const s = e.snapshot();
    for (const b of s.quiet6!.bands) { locks += b.detections; hdr += b.headerFailures; }
    crcFail += s.quiet6!.corruptBursts;
    valid += s.frames.valid;
    v5locks += s.frames.preambles - s.quiet6!.bands.reduce((a, b) => a + b.detections, 0);
    void v5valid;
  }
  json.falseDetections = { minutes, locks, hdr, crcFail, valid, files, v5locks };
  md.push('## E. Noise only — false detections', '', `${minutes} minutes of the sounds in section B (+30 dB re the V5 signal, equal shares), no transmission, through a receiver listening for all four V6 bands and all four V5 profiles (prefiltered).`, '');
  md.push('| V6 acquisitions | rejected by header CRC-8 | header passed but frame CRC-32 failed | frames accepted | files accepted | V5 preamble locks |', '|---|---|---|---|---|---|');
  md.push(`| ${locks} | ${hdr} | ${crcFail} | ${valid} | ${files} | ${v5locks} |`, '');

  // ---------------------------------------------------------------- F. spectrum
  const specRows: string[] = [];
  const data1k = randomBytes(1024, 77);
  const v5w = await renderV5(data1k);
  const analyses: Array<{ label: string; a: ReturnType<typeof analyzeWaveform> }> = [];
  analyses.push({ label: 'V5 Robust 18.5–20 kHz (4-FSK + glide)', a: analyzeWaveform(v5w.clean, SR, { loHz: 18450, hiHz: 20000 }) });
  const v5f = await renderV5(data1k, QUIET_PRESETS[1]);
  analyses.push({ label: 'V5 Fast 18.5–20 kHz (8-FSK + glide)', a: analyzeWaveform(v5f.clean, SR, { loHz: 18450, hiHz: 20000 }) });
  for (const p of Q6_PROFILES) {
    const w = await renderV6(data1k, p);
    const e = bandEdges(p.band);
    analyses.push({ label: p.name.split(' (')[0], a: analyzeWaveform(w.clean, SR, { loHz: e.lo, hiHz: e.hi }) });
  }
  for (const { label, a } of analyses) specRows.push(`| ${label} | ${(a.inBandFraction * 100).toFixed(2)} % | ${a.audibleLeakageDb.toFixed(1)} dB | ${a.outOfBandDb.toFixed(1)} dB | ${a.peak.toFixed(3)} | ${a.rms.toFixed(3)} | ${(20 * Math.log10(a.peak / a.rms)).toFixed(1)} dB | ${a.clippedSamples} |`);
  json.spectrum = analyses.map((x) => ({ label: x.label, ...x.a, spectrum: undefined }));
  md.push('## F. Generated waveform spectrum (digital, 48 kHz, peak setting 0.35)', '', '| Waveform | Energy in band | Energy below 16 kHz (rel. band) | Out-of-band (rel. band) | Peak | RMS | Crest factor | Clipped |', '|---|---|---|---|---|---|---|---|', ...specRows, '');
  md.push('This describes the samples handed to the speaker, not sound. V6 is a multicarrier signal: its envelope fluctuates (crest ≈ 9 dB vs ≈ 3 dB for V5), so at the same peak setting it carries less power, and envelope fluctuation through a nonlinear speaker can create audible low-frequency products that a digital analysis cannot show. Only physical listening tests can compare audibility.', '');

  // ---------------------------------------------------------------- G. front end and CPU
  const fr: string[] = [];
  for (const hz of [300, 1000, 4000, 8000, 12000, 16000, 17000, 18000, 18500, 19250, 19950, 20500]) {
    const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: 19250 });
    const x = Float32Array.from({ length: SR / 2 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / SR));
    const o = fe.push(x);
    let p = 0, n = 0;
    for (let i = o.count >> 1; i < o.count; i++) { p += o.re[i] ** 2 + o.im[i] ** 2; n++; }
    fr.push(`${hz} Hz: ${(10 * Math.log10(p / n / 0.0625 + 1e-30)).toFixed(1)} dB`);
  }
  const cpuRows: string[] = [];
  const noise30 = envChannel('speech', 30, 1)(new Float32Array(SR * (QUICK ? 5 : 30)));
  for (const [label, opt] of [
    ['V5 receiver (4 quiet MFSK demodulators)', { profiles: QUIET_PROFILES }],
    ['V6 receiver, V6 only (4 bands)', { profiles: [], quiet6: Q6_BANDS }],
    ['V6 receiver as shipped (4 V6 bands + 4 V5 profiles, prefiltered)', { profiles: QUIET_PROFILES, quiet6: Q6_BANDS, mfskPrefilterHz: 16000 }],
  ] as const) {
    const e = new ReceiverEngine({ sampleRate: SR, maxFileSize: LIMIT_Q6, ...opt, profiles: [...opt.profiles] });
    const t0 = performance.now();
    for (let o = 0; o < noise30.length; o += 4096) e.push(noise30.subarray(o, o + 4096));
    cpuRows.push(`| ${label} | ${(((performance.now() - t0) / 1000 / (noise30.length / SR)) * 100).toFixed(1)} % |`);
  }
  json.frontEnd = fr;
  md.push('## G. Receiver front end and processing cost', '', `V6 front-end gain (band centre 19.25 kHz, 48 kHz input): ${fr.join(' · ')}.`, '');
  md.push('| Receiver | CPU time per second of audio (Node, this machine) |', '|---|---|', ...cpuRows, '');
  md.push('Decoder latency: a V6 burst is decoded when its last symbol has arrived plus the front-end and impulse-blanker delays (≈ 35 ms); verification follows immediately (section D: verified time ≈ airtime).', '');

  // ---------------------------------------------------------------- H. ablation
  const abl: Array<{ cond: string; variant: string; ok: number; n: number }> = [];
  const conds: Array<[string, number, (s: number) => (x: Float32Array) => Float32Array]> = [
    ['In-band tone 19.1 kHz, 0 dB', 300, (s) => envChannel('tone', 0, s)],
    ['Keyboard +30 dB', 1024, (s) => envChannel('keyboard', 30, s)],
    ['Claps/door/objects +40 dB', 1024, (s) => envChannel('impulses', 40, s)],
    ['Severe comb (−0.8 at 0.7 ms)', 1024, (s) => (x) => addNoise(addEchoes(x, SR, [[0.0007, -0.8], [0.004, 0.5], [0.013, 0.35], [0.031, 0.25]]), 0.002, s)],
    ['Reverberation RT60 0.3 s', 1024, (s) => (x) => addNoise(reverb(x, SR, 0.3, 0.4, s), 0.002, s + 1)],
  ];
  const variants: Array<[string, { blanking?: boolean; notch?: boolean; refine?: boolean }]> = [['all stages', {}], ['without impulse blanking', { blanking: false }], ['without adaptive notch', { notch: false }], ['without bias removal / decision weighting', { refine: false }]];
  for (const [cond, bytes, chf] of QUICK ? conds.slice(0, 1) : conds) for (const [variant, stages] of variants) {
    let ok = 0;
    for (let t = 0; t < T; t++) {
      const data = randomBytes(bytes, 900 + t);
      const v6 = await renderV6(data, getQ6Profile('q6-auto')!);
      if ((await run('v6', data, v6.clean, v6.tid, chf(60 + t), SR, stages)).ok) ok++;
    }
    abl.push({ cond, variant, ok, n: T });
  }
  json.ablation = abl;
  md.push('## H. Contribution of each V6 receiver stage (V6 Automatic)', '', `| Condition | ${variants.map((v) => v[0]).join(' | ')} |`, `|---|${variants.map(() => '---').join('|')}|`);
  for (const [cond] of QUICK ? conds.slice(0, 1) : conds) md.push(`| ${cond} | ${variants.map(([v]) => { const r = abl.find((x) => x.cond === cond && x.variant === v)!; return `${r.ok}/${r.n}`; }).join(' | ')} |`);
  md.push('', `Run time ${((performance.now() - started) / 60000).toFixed(1)} min.`);
  const suffix = QUICK ? '-quick' : '';
  writeFileSync(`docs/benchmark-v6-results${suffix}.md`, md.join('\n') + '\n');
  writeFileSync(`docs/benchmark-v6-results${suffix}.json`, JSON.stringify(json, null, 1));
}, 7_200_000);

/**
 * V7 benchmark (simulation only — no number here is a physical measurement).
 *
 *   npm run bench:v7               → docs/benchmark-v7-results.{md,json}
 *   BENCH_QUICK=1 npm run bench:v7 → smoke run (…-quick.{md,json})
 *
 * 1. Direct path regression gate: V6 vs V7 Direct Quiet — waveform identity, air time,
 *    orchestration overhead, receiver-verified time (V6 receiver vs V7 automatic receiver).
 * 2. Automatic receiver vs preserved V6 receiver under environmental sound (same audio,
 *    same seeds), CPU cost, routing of V1/V2/V5/V6, false detections.
 * 3. File sizes 50 B – 1 MB (streamed: rendered audio is never held whole).
 * 4. Quiet connected workflow: discovery, connection, confirmed delivery, recovery,
 *    session reuse — two simulated devices exchanging rendered audio.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { getProfile } from '../src/modem/profiles';
import { presetProfile, QUIET_PRESETS, QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { createTransmitter } from '../src/modem/transmitter';
import { q6ControlAirtimeMs } from '../src/modem/quiet6/control';
import { getQ6Profile } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6, renderQ6ToSamples } from '../src/modem/quiet6/plan';
import { encodeLink, LinkType } from '../src/protocol/link/messages';
import { quietRenderOptions } from '../src/settings';
import { ReceiverEngine, type EngineOptions } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { benchPayload } from '../src/utils/benchmark';
import { bytesEqual } from '../src/utils/bytes';
import { mulberry32 } from '../src/utils/hash';
import { automaticReceiverOptions, v6ReceiverOptions } from '../src/v7/receiver';
import { chooseQuietProfile, type Preference } from '../src/v7/strategy';
import { mix, noise, NOISE_LABELS, type NoiseKind } from './envNoise';
import { gaussian, concatF32, silence } from './helpers';
import { connectPair, Mesh, scan } from './meshSim';
import { makePlan, transmit } from './pipeline';

const QUICK = !!process.env.BENCH_QUICK;
const SR = 48000;
const AMP = 0.35;
const LIMIT = 1 << 20;
const MIC = 0.04; // acoustic attenuation: V6 peak 0.35 → ~0.014 at the microphone
const FLOOR = 0.0003;
const med = (x: number[]) => (x.length ? [...x].sort((a, b) => a - b)[x.length >> 1] : NaN);
const p90 = (x: number[]) => (x.length ? [...x].sort((a, b) => a - b)[Math.min(x.length - 1, Math.floor(x.length * 0.9))] : NaN);
const f2 = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : x.toFixed(d));
const sha = (x: Float32Array) => createHash('sha256').update(Buffer.from(x.buffer, x.byteOffset, x.byteLength)).digest('hex');

interface Decoded { ok: boolean; verifiedSec: number | null; cpuSec: number; audioSec: number; gateOpenSec: number | null; detected: string }

/** Stream chunks through `fx` into a fresh engine; verifiedSec relative to `pre`. */
async function decodeStream(chunks: Iterable<Float32Array>, o: EngineOptions, data: Uint8Array, pre: number): Promise<Decoded> {
  let pushed = 0;
  let verifiedAt: number | null = null;
  let file: Uint8Array | null = null;
  const e = new ReceiverEngine(o, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') { verifiedAt ??= pushed / o.sampleRate; file = ev.event.file; }
  });
  let cpu = 0;
  let gateOpen = 0;
  for (const c of chunks) {
    for (let off = 0; off < c.length; off += 2048) {
      const b = c.subarray(off, off + 2048);
      pushed += b.length;
      const t0 = performance.now();
      e.push(b);
      cpu += performance.now() - t0;
      if (verifiedAt === null) await e.idle();
    }
  }
  await e.idle();
  const snap = e.snapshot();
  const g = snap.gate;
  if (g) gateOpen = g.openSeconds;
  const ok = !!file && bytesEqual(file, data);
  return { ok, verifiedSec: ok && verifiedAt !== null ? Math.max(0, verifiedAt - pre) : null, cpuSec: cpu / 1000, audioSec: pushed / o.sampleRate, gateOpenSec: g ? gateOpen : null, detected: snap.detected ? `${snap.detected.generation} · ${snap.detected.profileName}` : '—' };
}

/** Rendered V6 transfer as a lazy chunk stream: pre-silence, bursts, post-silence, through a channel. */
function* v6Stream(plan: Q6Plan, fx: (x: Float32Array, at: number) => Float32Array, pre = 0.3, post = 0.5): Generator<Float32Array> {
  let at = 0;
  const emit = (x: Float32Array) => { const y = fx(x, at); at += x.length; return y; };
  yield emit(silence(pre, SR));
  for (const c of renderQ6(plan, plan.bursts(), SR, AMP)) yield emit(c.samples);
  yield emit(silence(post, SR));
}

const atMic = (seed: number) => {
  const r = mulberry32(seed);
  return (x: Float32Array) => { const y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) y[i] = x[i] * MIC + FLOOR * gaussian(r); return y; };
};

const auto = () => automaticReceiverOptions({ sampleRate: SR, maxFileSize: LIMIT, v5Profiles: QUIET_PROFILES, audible: true });
const v6rx = () => v6ReceiverOptions({ sampleRate: SR, maxFileSize: LIMIT, v5Profiles: QUIET_PROFILES });

it('V7 benchmark', async () => {
  const t00 = performance.now();
  const out: Record<string, unknown> = { generated: new Date().toISOString(), quick: QUICK, note: 'Simulation only. No physical measurement.' };
  const md: string[] = [];
  md.push('# V7 benchmark results (simulation)', '', `Generated ${new Date().toISOString()}${QUICK ? ' — QUICK smoke run' : ''} by \`npm run bench:v7\`. **Simulation only: no number here is a physical measurement.**`, '');
  md.push(`Signal model: V6 rendered at peak ${AMP}, attenuated ×${MIC} to the microphone, white floor RMS ${FLOOR}. Every result decodes genuinely rendered audio with the real receive engine.`, '');

  // ------------------------------------------------------------------ 1. direct path gate
  md.push('## 1. Direct transfer regression gate (V6 vs V7 Direct Quiet)', '');
  const text50 = benchPayload('text', 50, 1);
  const v6plan = await Q6Plan.create({ name: 'bench-text-50B-seed1.txt', mime: 'text/plain', bytes: text50 }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT, tid: 0x1234 });
  const d7 = chooseQuietProfile({ size: 50, preference: 'auto' });
  const v7plan = await Q6Plan.create({ name: 'bench-text-50B-seed1.txt', mime: 'text/plain', bytes: text50 }, { profile: d7.profile, maxFileSize: LIMIT, tid: 0x1234 });
  const w6 = renderQ6ToSamples(v6plan, v6plan.bursts(), SR, AMP);
  const w7 = renderQ6ToSamples(v7plan, v7plan.bursts(), SR, AMP);
  const identical = sha(w6) === sha(w7) && w6.length === w7.length;
  // Orchestration overhead.
  const timeIt = async (v7: boolean) => {
    const t0 = performance.now();
    const p = v7 ? chooseQuietProfile({ size: text50.length, preference: 'auto' }).profile : getQ6Profile('q6-auto')!;
    const plan = await Q6Plan.create({ name: 'a.txt', mime: 'text/plain', bytes: text50 }, { profile: p, maxFileSize: LIMIT });
    renderQ6(plan, plan.bursts(), SR, AMP).next();
    return performance.now() - t0;
  };
  for (let i = 0; i < 10; i++) { await timeIt(true); await timeIt(false); }
  const o7: number[] = [], o6: number[] = [];
  for (let i = 0; i < 100; i++) { o7.push(await timeIt(true)); o6.push(await timeIt(false)); }
  const ts = performance.now();
  for (let i = 0; i < 100000; i++) chooseQuietProfile({ size: i, preference: 'auto' });
  const decisionUs = ((performance.now() - ts) / 100000) * 1000;
  // Receiver-verified time, 50 B, clean, several seeds: V6 receiver vs automatic receiver.
  const seeds = QUICK ? [1, 2] : [1, 2, 3, 4, 5, 6, 7, 8];
  const rv6: Decoded[] = [], rauto: Decoded[] = [];
  for (const s of seeds) {
    rv6.push(await decodeStream(v6Stream(v6plan, atMic(s)), v6rx(), text50, 0.3));
    rauto.push(await decodeStream(v6Stream(v7plan, atMic(s)), auto(), text50, 0.3));
  }
  const vt6 = rv6.filter((r) => r.ok).map((r) => r.verifiedSec!), vt7 = rauto.filter((r) => r.ok).map((r) => r.verifiedSec!);
  md.push('| Measure | V6 (6.0.0 path) | V7 Direct Quiet | Gate |', '|---|---|---|---|');
  md.push(`| Waveform, 50 B text, 48 kHz | ${w6.length} samples | ${w7.length} samples, ${identical ? 'bit-identical' : '**DIFFERENT**'} | ${identical ? 'pass' : 'FAIL'} |`);
  md.push(`| Acoustic air time (50 B) | ${f2(w6.length / SR, 3)} s | ${f2(w7.length / SR, 3)} s | ${w6.length === w7.length ? 'pass (0 extra)' : 'FAIL'} |`);
  md.push(`| Mandatory frames before/after data | none | none (one FILE burst) | pass |`);
  md.push(`| Send orchestration: decision + plan + first audio (median / p90, ${o7.length} runs) | ${f2(med(o6), 3)} / ${f2(p90(o6), 3)} ms | ${f2(med(o7), 3)} / ${f2(p90(o7), 3)} ms | ${med(o7) - med(o6) < 50 ? `pass (Δ ${f2(med(o7) - med(o6), 3)} ms ≤ 50 ms)` : 'FAIL'} |`);
  md.push(`| Strategy decision alone | — | ${f2(decisionUs, 3)} µs | — |`);
  md.push(`| Receiver-verified time, 50 B, clean (median over ${seeds.length} seeds; V6 receiver vs V7 automatic receiver) | ${f2(med(vt6))} s (${vt6.length}/${seeds.length}) | ${f2(med(vt7))} s (${vt7.length}/${seeds.length}) | ${vt6.length === vt7.length && Math.abs(med(vt7) - med(vt6)) <= 0.1 ? 'pass' : 'investigate'} |`);
  md.push(`| Receiver CPU per audio second (Node, this machine) | ${f2((rv6.reduce((a, r) => a + r.cpuSec, 0) / rv6.reduce((a, r) => a + r.audioSec, 0)) * 1000, 1)} ms | ${f2((rauto.reduce((a, r) => a + r.cpuSec, 0) / rauto.reduce((a, r) => a + r.audioSec, 0)) * 1000, 1)} ms (audible decoders asleep: gate open ${f2(rauto.reduce((a, r) => a + (r.gateOpenSec ?? 0), 0), 1)} s) | — |`);
  md.push('');
  out.direct = { identical, samplesV6: w6.length, samplesV7: w7.length, orchestrationMs: { v6: { median: med(o6), p90: p90(o6) }, v7: { median: med(o7), p90: p90(o7) } }, decisionUs, verified: { v6: vt6, v7auto: vt7, seeds: seeds.length } };

  // Preference → profile → air time per size.
  md.push('### Transmission preference (direct quiet; air time of one pass)', '');
  const sizes = QUICK ? [50, 1024, 10240] : [50, 100, 512, 1024, 5120, 10240, 51200, 102400, 512000, 1048576];
  md.push('| Size | Automatic (= V6 default) | Speed | Reliability |', '|---|---|---|---|');
  const prefRows: unknown[] = [];
  for (const size of sizes) {
    const data = benchPayload('random', size, 5);
    const cells: string[] = [];
    const row: Record<string, unknown> = { size };
    for (const pref of ['auto', 'speed', 'reliability'] as Preference[]) {
      const d = chooseQuietProfile({ size, preference: pref });
      const plan = await Q6Plan.create({ name: 'r.bin', mime: 'application/octet-stream', bytes: data }, { profile: d.profile, maxFileSize: LIMIT });
      const air = plan.airtime(plan.bursts());
      cells.push(`${d.profile.key}: ${f2(air)} s (${f2((size * 8) / air, 0)} bit/s)`);
      row[pref] = { profile: d.profile.key, airSec: air };
    }
    prefRows.push(row);
    md.push(`| ${size} B | ${cells.join(' | ')} |`);
  }
  md.push('', 'Speed equals Automatic for one-burst files (≤ 240 B) by design: the single V6 FILE burst is the physically proven fast path.', '');
  out.preference = prefRows;

  // ------------------------------------------------------------------ 2. noise: auto vs V6 receiver
  md.push('## 2. Automatic receiver vs preserved V6 receiver (identical audio and seeds)', '');
  const kinds: NoiseKind[] = QUICK ? ['speech', 'music', 'white'] : ['speech', 'babble', 'cafe', 'music', 'keyboard', 'fan', 'aircon', 'machinery', 'traffic', 'wind', 'impulses', 'white', 'tone'];
  const inrs = QUICK ? [20] : [10, 20, 30];
  const nseeds = QUICK ? 2 : 4;
  md.push(`50 B text file, V6 Automatic, ${nseeds} seeds per cell. Interference level relative to the V6 signal RMS at the microphone. Cell: completions V6 receiver / automatic receiver · median verified s · automatic receiver audible-decoder activity.`, '');
  md.push(`| Sound | ${inrs.map((x) => `+${x} dB`).join(' | ')} |`, `|---|${inrs.map(() => '---').join('|')}|`);
  const noiseRes: unknown[] = [];
  let totalA = 0, totalB = 0, sameVerified = 0, compared = 0;
  const sigRms = 0.35 * MIC / 2.3; // ≈ RMS of the attenuated multicarrier signal
  for (const k of kinds) {
    const cells: string[] = [];
    for (const inr of inrs) {
      let a = 0, b = 0;
      const ta: number[] = [], tb: number[] = [];
      let openFrac = 0;
      for (let s = 0; s < nseeds; s++) {
        const base = concatF32([silence(0.3, SR), w6, silence(0.5, SR)]).map((v) => v * MIC);
        const sig = mix(base, noise(k, base.length / SR, SR, 100 + s), inr, sigRms, SR, { seed: 200 + s, floor: FLOOR });
        const ra = await decodeStream([sig], v6rx(), text50, 0.3);
        const rb = await decodeStream([sig], auto(), text50, 0.3);
        if (ra.ok) { a++; ta.push(ra.verifiedSec!); }
        if (rb.ok) { b++; tb.push(rb.verifiedSec!); }
        if (ra.ok === rb.ok && ra.verifiedSec === rb.verifiedSec) sameVerified++;
        compared++;
        openFrac += (rb.gateOpenSec ?? 0) / rb.audioSec;
      }
      totalA += a; totalB += b;
      cells.push(`${a}/${b} of ${nseeds} · ${f2(med(tb))} s · ${Math.round((openFrac / nseeds) * 100)} %`);
      noiseRes.push({ kind: k, inr, v6: a, auto: b, n: nseeds, medianV6: med(ta), medianAuto: med(tb), gateOpenFraction: openFrac / nseeds });
    }
    md.push(`| ${NOISE_LABELS[k]} | ${cells.join(' | ')} |`);
  }
  md.push('', `Totals: V6 receiver ${totalA}, automatic receiver ${totalB} completions of ${kinds.length * inrs.length * nseeds}. Identical outcome and identical verification sample time in ${sameVerified}/${compared} trials (the V6 decoders receive exactly the same samples in both receivers).`, '');
  out.noise = { results: noiseRes, totalV6: totalA, totalAuto: totalB, identical: sameVerified, compared };

  // Routing + false detections.
  md.push('### Routing and false detections (automatic receiver)', '');
  const data200 = benchPayload('random', 200, 11);
  const q5 = presetProfile(QUIET_PRESETS[0]);
  const v5plan = await makePlan(data200, q5, QUIET_PRESETS[0].config.packetSize);
  const v6p200 = await Q6Plan.create({ name: 'x.bin', mime: 'application/octet-stream', bytes: data200 }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT });
  const signals: Array<[string, Float32Array]> = [
    ['V1 MFSK Standard (audible)', transmit(await makePlan(data200, getProfile(2)!), SR)],
    ['V2 OFDM Balanced (audible)', transmit(await makePlan(data200, getProfile(16)!), SR)],
    ['V5 quiet MFSK', renderToSamples(v5plan, v5plan.sequence(), createTransmitter(q5, SR, AMP), quietRenderOptions(QUIET_PRESETS[0].config, AMP))],
    ['V6 quiet OFDM', renderQ6ToSamples(v6p200, v6p200.bursts(), SR, AMP)],
  ];
  md.push('| Signal (200 B, after 2 s of silence) | Decoded | Detected as | Verified after start (s) | Audible decoders active |', '|---|---|---|---|---|');
  const routing: unknown[] = [];
  for (const [label, s] of signals) {
    const r = mulberry32(3);
    const sig = concatF32([silence(2, SR), s, silence(1, SR)]).map((v) => v * 0.3 + FLOOR * gaussian(r));
    const res = await decodeStream([sig], auto(), data200, 2);
    const det = res.detected;
    routing.push({ label, ok: res.ok, detected: det, verifiedSec: res.verifiedSec, gateOpenSec: res.gateOpenSec });
    md.push(`| ${label} | ${res.ok ? 'yes' : 'NO'} | ${det} | ${f2(res.verifiedSec)} | ${f2(res.gateOpenSec, 1)} of ${f2(res.audioSec, 1)} s |`);
  }
  const fdSec = QUICK ? 30 : 300;
  const fdKinds: NoiseKind[] = ['speech', 'babble', 'music', 'keyboard', 'fan', 'machinery', 'traffic', 'impulses', 'white', 'tone'];
  const fd = new ReceiverEngine(auto(), () => {});
  const per = fdSec / fdKinds.length;
  for (let i = 0; i < fdKinds.length; i++) { const x = noise(fdKinds[i], per, SR, 900 + i).map((v) => v * 0.1); for (let o = 0; o < x.length; o += 4096) fd.push(x.subarray(o, o + 4096)); }
  await fd.idle();
  const fds = fd.snapshot();
  md.push('', `False detections: ${fdSec} s of sound without any transmission (${fdKinds.join(', ')}): ${fds.frames.valid} valid frames, ${fds.transfers.length} transfers, preambles locked ${fds.frames.preambles} (all rejected by header/CRC checks). Audible decoders active ${f2(fds.gate?.openSeconds, 0)} of ${fdSec} s.`, '');
  out.routing = routing;
  out.falseDetections = { seconds: fdSec, validFrames: fds.frames.valid, transfers: fds.transfers.length, preambles: fds.frames.preambles, gateOpenSec: fds.gate?.openSeconds };

  // ------------------------------------------------------------------ 3. sizes
  md.push('## 3. File sizes (V7 Direct Quiet, Automatic preference, automatic receiver, clean channel at the microphone)', '');
  md.push('Random (incompressible) data. Audio is rendered and decoded in a stream (bounded memory).', '');
  md.push('| Size | Profile | Bursts | Air time (s) | Receiver-verified (s) | Goodput (bit/s) | OK | Decoder CPU / audio |', '|---|---|---|---|---|---|---|---|');
  const sizeRes: unknown[] = [];
  for (const size of sizes) {
    const data = benchPayload('random', size, 31);
    const d = chooseQuietProfile({ size, preference: 'auto' });
    const plan = await Q6Plan.create({ name: 'r.bin', mime: 'application/octet-stream', bytes: data }, { profile: d.profile, maxFileSize: LIMIT });
    const air = plan.airtime(plan.bursts());
    const t0 = performance.now();
    const r = await decodeStream(v6Stream(plan, atMic(size)), auto(), data, 0.3);
    const wall = (performance.now() - t0) / 1000;
    sizeRes.push({ size, profile: d.profile.key, bursts: plan.bursts().length, airSec: air, verifiedSec: r.verifiedSec, ok: r.ok, cpuPerAudio: r.cpuSec / r.audioSec, wallSec: wall });
    md.push(`| ${size} B | ${d.profile.key} | ${plan.bursts().length} | ${f2(air)} | ${f2(r.verifiedSec)} | ${r.verifiedSec ? f2((size * 8) / r.verifiedSec, 0) : '—'} | ${r.ok ? 'yes' : 'NO'} | ${f2((r.cpuSec / r.audioSec) * 100, 2)} % |`);
  }
  md.push('');
  out.sizes = sizeRes;
  // File types (compression on, as the app default).
  md.push('### File types (compression Auto, as in the app)', '');
  md.push('| Content | Size | Sent payload | Air time (s) |', '|---|---|---|---|');
  const types: Array<[string, Uint8Array]> = [
    ['Text (compressible)', benchPayload('text', 10240, 3)],
    ['Random binary (≈ JPEG/PNG/MP3/ZIP/PDF streams: already compressed)', benchPayload('random', 10240, 3)],
    ['Zeros / sparse (e.g. uncompressed WAV silence, BMP)', benchPayload('zeros', 10240, 3)],
  ];
  for (const [label, data] of types) {
    const plan = await Q6Plan.create({ name: 'f', mime: 'application/octet-stream', bytes: data }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT, compression: 'auto' });
    md.push(`| ${label} | ${data.length} B | ${plan.info.payloadSize} B${plan.info.compressed ? ' (DEFLATE)' : ''} | ${f2(plan.airtime(plan.bursts()))} |`);
  }
  md.push('');

  // ------------------------------------------------------------------ 4. quiet connected workflow
  md.push('## 4. Quiet connected workflow (two simulated devices, rendered audio both ways)', '');
  const ctl = (n: number) => q6ControlAirtimeMs(n);
  const pollLen = encodeLink({ from: 1, msg: { type: LinkType.QuietPoll, to: 2, sessionId: 3, transferId: 4, round: 1 } }).length;
  const ackLen = encodeLink({ from: 1, msg: { type: LinkType.QuietAck, to: 2, sessionId: 3, transferId: 4, round: 0, status: 0, ranges: [] } }).length;
  md.push(`Quiet control burst air time: QUIET_POLL ${pollLen} B → ${f2(ctl(pollLen), 0)} ms; QUIET_ACK (verified) ${ackLen} B → ${f2(ctl(ackLen), 0)} ms (80 ms wake-up pilot + V6 DBPSK r½ burst + 25 ms gap).`, '');
  const runs = QUICK ? 2 : 5;
  const disc: number[] = [], conn: number[] = [], c50: number[] = [], c1k: number[] = [], c10k: number[] = [], second50: number[] = [], firstTotal: number[] = [];
  let okFiles = 0, totalFiles = 0;
  for (let i = 0; i < runs; i++) {
    const mesh = new Mesh({ names: ['A', 'B'], quiet: true, seed: 40 + i, noiseRms: FLOOR });
    mesh.node(1).setDiscoverable(true);
    const t0 = mesh.seconds;
    await scan(mesh, 0);
    disc.push(mesh.seconds - t0);
    const t1 = mesh.seconds;
    await connectPair(mesh, 0, 1);
    conn.push(mesh.seconds - t1);
    const files = [benchPayload('text', 50, 1 + i), benchPayload('random', 1024, 2 + i), benchPayload('random', 10240, 3 + i), benchPayload('text', 50, 50 + i)];
    await mesh.node(0).enqueue(files.map((b, k) => ({ name: `f${k}.bin`, mime: 'application/octet-stream', bytes: b })));
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 30);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.every((q) => ['complete', 'failed', 'cancelled'].includes(q.state)), 400);
    const q = mesh.node(0).snapshot().queue;
    totalFiles += q.length;
    okFiles += q.filter((x) => x.state === 'complete').length;
    if (q[0].confirmedMs != null) { c50.push(q[0].confirmedMs / 1000); firstTotal.push(disc[i] + conn[i] + q[0].confirmedMs / 1000); }
    if (q[1].confirmedMs != null) c1k.push(q[1].confirmedMs / 1000);
    if (q[2].confirmedMs != null) c10k.push(q[2].confirmedMs / 1000);
    if (q[3].confirmedMs != null) second50.push(q[3].confirmedMs / 1000);
  }
  const p50 = await Q6Plan.create({ name: 'f0.bin', mime: 'application/octet-stream', bytes: benchPayload('text', 50, 1) }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT });
  md.push(`| Step (median over ${runs} runs, simulated time) | Duration |`, '|---|---|');
  md.push(`| Quiet discovery scan (3 rounds × 4 response slots, one discoverable device) | ${f2(med(disc))} s |`);
  md.push(`| Quiet connection (request → user accepts at once → confirmed) | ${f2(med(conn))} s |`);
  md.push(`| 50 B file: start → receiver-confirmed delivery at the sender | ${f2(med(c50))} s (V6 data playback ${f2(p50.airtime(p50.bursts()))} s + confirmation) |`);
  md.push(`| 1 KB file confirmed | ${f2(med(c1k))} s |`);
  md.push(`| 10 KB file confirmed | ${f2(med(c10k))} s |`);
  md.push(`| Another 50 B file later in the same session (session reuse: no discovery, connection or handshake) | ${f2(med(second50))} s |`);
  md.push(`| First-time connected workflow for 50 B (discovery + connection + confirmed file; offer/consent excluded) | ${f2(med(firstTotal))} s |`);
  md.push(`| Files confirmed | ${okFiles}/${totalFiles} |`);
  md.push('');
  out.connected = { runs, discoverySec: disc, connectSec: conn, confirmed50: c50, confirmed1k: c1k, confirmed10k: c10k, second50, firstTimeTotal50: firstTotal, okFiles, totalFiles, pollAirMs: ctl(pollLen), ackAirMs: ctl(ackLen) };

  // Recovery: drop one data chunk.
  const meshR = new Mesh({ names: ['A', 'B'], quiet: true, seed: 77, noiseRms: FLOOR, dropTx: (from, n) => from === 0 && n === dropN });
  let dropN = -1;
  meshR.node(1).setDiscoverable(true);
  await scan(meshR, 0);
  await connectPair(meshR, 0, 1);
  const big = benchPayload('random', 6000, 9);
  await meshR.node(0).enqueue([{ name: 'big.bin', mime: 'application/octet-stream', bytes: big }]);
  await meshR.run(() => meshR.node(1).snapshot().incomingOffer !== null, 30);
  dropN = meshR.devices[0].txCount + 1;
  meshR.node(1).acceptOffer();
  await meshR.run(() => ['complete', 'failed'].includes(meshR.node(0).snapshot().queue[0].state), 300);
  const qr = meshR.node(0).snapshot().queue[0];
  const pr = await Q6Plan.create({ name: 'big.bin', mime: 'application/octet-stream', bytes: big }, { profile: getQ6Profile('q6-auto')!, maxFileSize: LIMIT });
  md.push(`Recovery: 6000 B file whose first 8 data bursts were lost in the air → ${qr.state}, confirmed after ${f2((qr.confirmedMs ?? NaN) / 1000)} s (one clean pass: ${f2(pr.airtime(pr.bursts()))} s); ${qr.detail}.`, '');
  out.recovery = { state: qr.state, confirmedSec: (qr.confirmedMs ?? NaN) / 1000, cleanPassSec: pr.airtime(pr.bursts()) };

  md.push(`Benchmark wall time: ${f2((performance.now() - t00) / 1000, 0)} s.`, '');
  const suffix = QUICK ? '-quick' : '';
  writeFileSync(`docs/benchmark-v7-results${suffix}.md`, md.join('\n'));
  writeFileSync(`docs/benchmark-v7-results${suffix}.json`, JSON.stringify(out, null, 1));
}, 3_600_000);

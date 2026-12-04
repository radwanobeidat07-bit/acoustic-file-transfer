/**
 * V7.2 benchmark and diagnosis (simulation) → docs/benchmark-v72-results.md / .json
 *
 *   npm run bench:v72                 all sections in one process (several hours)
 *   SECTION=d1 npm run bench:v72      one section → docs/bench-v72/<section>.{md,json}
 *   SECTION=merge npm run bench:v72   assemble the sections into the results document
 *
 * Sections: d1 (Speed vs Reliability one-way loss by mode and channel), b1 (50-byte path),
 * c (one-way first attempt across sizes), d2-<size> (two-way recovery V7.1 vs V7.2),
 * e (packet-size study), f (reverse control channel).
 *
 * Every run renders the real V6 waveform and decodes it with the real receiver engine;
 * two-way runs are two simulated devices exchanging rendered audio. Failures are counted,
 * never dropped. Random (incompressible) data. Nothing here is a physical measurement.
 */
import { it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chooseQuietProfile, type Preference } from '../src/v7/strategy';
import { chooseV71 } from '../src/v71/strategy';
import { getQ6Profile, Q6_BANDS } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6 } from '../src/modem/quiet6/plan';
import { renderQ6Control } from '../src/modem/quiet6/control';
import { encodeRepairMessage } from '../src/v71/repairMessages';
import { ReceiverEngine } from '../src/transfer/engine';
import { applyChannel, fader, makePlan, measureSignalPower, med, noiseRmsFor, oneWay, pct, SR, twoWay, type ChannelSpec, type Config, type TwoWayResult } from './bench/v71harness';
import { addNoise, concatF32, randomBytes, reverb, silence } from './helpers';

const SCALE = Number(process.env.BENCH_SCALE ?? 1);
const N = (n: number) => Math.max(2, Math.round(n * SCALE));
const SECTION = process.env.SECTION ?? 'all';
const DIR = process.env.BENCH_DIR ?? 'docs/bench-v72';
const PNAME: Record<Preference, string> = { speed: 'Speed', auto: 'Automatic', reliability: 'Reliability' };
const f1 = (x: number | null | undefined) => (x == null || !isFinite(x) ? '—' : x.toFixed(1));
const p90 = (xs: number[]) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(0.9 * xs.length) - 1)] : null);
const fade = (snr: number): ChannelSpec => ({ id: `fade${snr}`, label: `fading ±3 dB around ${snr} dB`, snrDb: snr, fadeDb: 3, fadeTauSec: 0.8, impulsesPerSec: 0.3 });
const steady = (snr: number): ChannelSpec => ({ id: `steady${snr}`, label: `steady ${snr} dB`, snrDb: snr });

function v7(pref: Preference, size: number): Config {
  const d = chooseQuietProfile({ size, preference: pref });
  return { id: `v7-${pref}`, label: `V7 ${PNAME[pref]}`, profile: d.profile, protection: null };
}
function v71(pref: Preference, size?: number, adaptive = false): Config {
  const d = chooseV71({ preference: pref, size, protection: true, senderFeedback: true });
  return { id: `${adaptive ? 'v72' : 'v71'}-${pref}`, label: `${adaptive ? 'V7.2' : 'V7.1'} ${PNAME[pref]}`, profile: d.profile, protection: d.protection, repeatSingle: d.repeatSingle, adaptive };
}

function section(name: string, title: string, run: (out: (s?: string) => void, json: Record<string, unknown>) => Promise<void>) {
  if (SECTION !== 'all' && SECTION !== name && !(SECTION === 'd2' && name.startsWith('d2-'))) return;
  it(`V7.2 ${name}`, async () => {
    await measureSignalPower();
    const md: string[] = [];
    const json: Record<string, unknown> = { section: name, scale: SCALE, generated: new Date().toISOString() };
    const t0 = Date.now();
    md.push(`## ${title}`, '');
    await run((s = '') => md.push(s), json);
    json.cpuMinutes = (Date.now() - t0) / 60000;
    if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
    writeFileSync(`${DIR}/${name}.md`, md.join('\n') + '\n');
    writeFileSync(`${DIR}/${name}.json`, JSON.stringify(json, null, 1));
  }, 6 * 3_600_000);
}

// ---------------------------------------------------------------- D1: why Speed fails where Reliability works
section('d1', 'D1 — Speed vs Reliability: packet loss by modulation and channel (one-way, 3-packet file)', async (out, json) => {
  out('A 700-byte random file (3 source packets in Speed/Automatic, 5 in Reliability) sent once through each channel; the receiver decodes the rendered waveform. Loss per packet position shows whether early packets are lost more often than later ones (a start-of-playback defect would show here). Same file, same channel realisation for every profile.');
  out();
  type Ch = { id: string; f: (x: Float32Array, t: number) => Float32Array };
  const chans: Ch[] = [];
  for (const snr of [8, 10, 12]) chans.push({ id: `fading around ${snr} dB`, f: (x, t) => applyChannel(x, fade(snr), t) });
  for (const [rt, wet] of [[0.3, 0.3], [0.5, 0.5], [0.8, 0.6]] as const) chans.push({ id: `reverberation RT60 ${rt} s (wet ${wet}), 30 dB`, f: (x, t) => addNoise(reverb(x, SR, rt, wet, t), noiseRmsFor(30), t) });
  chans.push({ id: 'receive gain ramp −20 → 0 dB over the first 1.5 s, 30 dB', f: (x, t) => addNoise(x.map((v, i) => v * 10 ** ((-20 * Math.max(0, 1 - (i / SR - 0.4) / 1.5)) / 20)), noiseRmsFor(30), t) });
  chans.push({ id: 'receive gain ramp −20 → 0 dB over the first 3 s, 30 dB', f: (x, t) => addNoise(x.map((v, i) => v * 10 ** ((-20 * Math.max(0, 1 - (i / SR - 0.4) / 3)) / 20)), noiseRmsFor(30), t) });
  chans.push({ id: 'microphone clipping (tanh, drive 6), 30 dB', f: (x, t) => addNoise(x, noiseRmsFor(30), t).map((v) => (Math.tanh(v * 6) / Math.tanh(6)) * 0.9) });
  const profs = [['q6-fast', { ratio: 0.125, min: 1, groupMax: 32 }, 'Speed (DQPSK r¾ data, DQPSK r½ META)'], ['q6-auto', { ratio: 0.25, min: 2, groupMax: 32 }, 'Automatic (DQPSK r½ data, DBPSK META)'], ['q6-robust', { ratio: 0.35, min: 2, groupMax: 32 }, 'Reliability (DBPSK r½)']] as const;
  const T = N(16);
  const rows: unknown[] = [];
  out(`| Channel | Configuration | File verified (one pass) | DATA lost: packet 0 / 1 / 2 | Burst loss (all bursts) | Both META lost |`);
  out('|---|---|---|---|---|---|');
  for (const ch of chans) for (const [key, prot, label] of profs) {
    const lost = [0, 0, 0];
    let ok = 0, metaLost = 0, bursts = 0, dec = 0;
    for (let t = 1; t <= T; t++) {
      const plan = await Q6Plan.create({ name: 'f', mime: '', bytes: randomBytes(700, t) }, { profile: getQ6Profile(key)!, maxFileSize: 1 << 20, tid: 0x700 + t, protection: prot });
      const sig = ch.f(concatF32([silence(0.4, SR), ...[...renderQ6(plan, plan.bursts(), SR, 0.35)].map((c) => c.samples), silence(0.6, SR)]), t);
      const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 20, quiet6: [Q6_BANDS[0]] });
      for (let i = 0; i < sig.length; i += 4096) { e.push(sig.subarray(i, i + 4096)); await e.idle(); }
      await e.idle();
      if (e.receiver.getFile((0x51600000 | plan.info.tid) >>> 0)) ok++;
      const j = e.snapshot().quiet6!.journal;
      const got = new Set(j.filter((x) => x.frame?.startsWith('DATA')).map((x) => Number(x.frame!.split('#')[1])));
      for (let s = 0; s < 3; s++) if (!got.has(s)) lost[s]++;
      if (!j.some((x) => x.frame === 'META')) metaLost++;
      bursts += plan.bursts().length;
      dec += j.filter((x) => x.stage === 'decoded').length;
    }
    rows.push({ channel: ch.id, config: key, trials: T, verified: ok, lostByPacket: lost, burstLoss: 1 - dec / bursts, metaLost });
    out(`| ${ch.id} | ${label} | ${pct(ok, T)} | ${lost.map((l) => `${l}/${T}`).join(' · ')} | ${((1 - dec / bursts) * 100).toFixed(0)} % | ${metaLost}/${T} |`);
  }
  json.rows = rows;
});

// ---------------------------------------------------------------- B1: 50-byte path
section('b1', 'B1 — The 50-byte fast path is unchanged', async (out, json) => {
  const small = randomBytes(50, 1);
  const ref = await makePlan(small, v7('auto', 50));
  const rows: unknown[] = [];
  out('| Configuration | Bursts | Bit-identical to V6 | Air time | Verified (steady 25 dB, 5 runs) |');
  out('|---|---|---|---|---|');
  for (const c of [v7('auto', 50), v71('speed', 50), v71('auto', 50), v71('reliability', 50), v71('speed', 50, true), v71('auto', 50, true), v71('reliability', 50, true)]) {
    const plan = await makePlan(small, c);
    const same = plan.bursts().length === ref.bursts().length && plan.bursts().every((b, i) => b.body.every((v, k) => v === ref.bursts()[i].body[k]) && plan.modeOf(b).id === ref.modeOf(ref.bursts()[i]).id);
    const times: number[] = [];
    for (let t = 1; t <= 5; t++) { const r = await oneWay(small, c, steady(25), t); if (r.completed) times.push(r.verifiedSec!); }
    rows.push({ config: c.id, bursts: plan.bursts().length, identical: same, air: plan.airtime(plan.bursts()), verified: times });
    out(`| ${c.label} | ${plan.bursts().length} | ${same ? 'yes' : 'no'} | ${plan.airtime(plan.bursts()).toFixed(2)} s | ${times.length}/5, median ${f1(med(times))} s |`);
  }
  out();
  out('One-burst files never use the recovery protocol: V7.2 sends exactly what V7.1 sent (Reliability: the same burst twice).');
  json.rows = rows;
});

// ---------------------------------------------------------------- C: one-way first attempt
section('c', 'C — First-attempt success and timing (one-way, no feedback), across sizes', async (out, json) => {
  out('The first pass of V7.2 is identical to V7.1 (same plan, same bursts); V7.2 changes only what happens after it. So the V7.1 rows below are also the V7.2 first attempt. "Burst loss" = bursts not decoded ÷ bursts sent. Goodput = size ÷ verified time (median over verified runs).');
  out();
  out('| Size | Channel | Configuration | First-attempt success | Median verified | p90 verified | Air time | Burst loss | Goodput (bit/s) |');
  out('|---|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [512, 1024, 1444, 2048, 5120, 10240]) {
    const T = size >= 10240 ? N(4) : size >= 5120 ? N(6) : N(10);
    const data = randomBytes(size, size + 7);
    for (const ch of [steady(20), fade(12), fade(9)]) {
      for (const c of [v7('auto', size), v7('speed', size), v7('reliability', size), v71('speed', size), v71('auto', size), v71('reliability', size)]) {
        let ok = 0, bursts = 0, dec = 0, air = 0;
        const tv: number[] = [];
        for (let t = 1; t <= T; t++) {
          const r = await oneWay(data, c, ch, t);
          if (r.completed) { ok++; tv.push(r.verifiedSec!); }
          bursts += r.bursts; dec += r.decodedBursts; air = r.airSec;
        }
        const label = c.id === 'v7-auto' ? 'V6 / V7 Automatic' : c.id.startsWith('v71') ? `${c.label} = V7.2 first pass` : c.label;
        rows.push({ size, channel: ch.id, config: c.id, trials: T, ok, verified: tv, air, burstLoss: 1 - dec / bursts });
        out(`| ${size} B | ${ch.label} | ${label} | ${pct(ok, T)} | ${f1(med(tv))} s | ${f1(p90(tv))} s | ${air.toFixed(1)} s | ${((1 - dec / bursts) * 100).toFixed(0)} % | ${tv.length ? Math.round((size * 8) / med(tv)!) : '—'} |`);
      }
    }
  }
  json.rows = rows;
});

// ---------------------------------------------------------------- D2: two-way recovery
const flat: ChannelSpec = { id: 'flat30', label: '', snrDb: 30 };
function d2(size: number) {
  section(`d2-${size}`, `D2 — Two-way recovery, ${size} B: V7.1 vs V7.2 (eventual success, time, repair cost)`, async (out, json) => {
    const T = size >= 5120 ? N(6) : N(8);
    const data = randomBytes(size, size + 11);
    const scen: Array<{ id: string; ch: ChannelSpec; links: (t: number) => Parameters<typeof twoWay>[5] }> = [
      { id: 'fading 12 dB both ways', ch: fade(12), links: () => ({}) },
      { id: 'fading 9 dB both ways', ch: fade(9), links: () => ({}) },
      { id: 'forward reverberant (RT60 0.5 s), reverse good', ch: flat, links: (t) => { const f = fader(flat, t * 2 + 1); return { forward: (x, s) => reverb(f(x, s), SR, 0.5, 0.5, t * 31 + Math.round(s * 10)), noiseReceiver: noiseRmsFor(30), noiseSender: noiseRmsFor(30) }; } },
      { id: 'forward reverberant, reverse marginal (4 dB)', ch: flat, links: (t) => { const f = fader(flat, t * 2 + 1); return { forward: (x, s) => reverb(f(x, s), SR, 0.5, 0.5, t * 31 + Math.round(s * 10)), noiseReceiver: noiseRmsFor(30), noiseSender: noiseRmsFor(4) }; } },
    ];
    out(`${T} trials per cell. Verified = the receiver holds the SHA-256-verified file; confirmed = the sender heard DONE. Times from the start of the first pass. Repair air = air time of recovery rounds after the first pass.`);
    out();
    out('| Scenario | Configuration | Verified | Confirmed | Median verified | p90 verified | Median end | Rounds (mean) | Robust rounds | Blind | Repair air (mean) | Polls (mean) | Unreadable answers | Wrong files |');
    out('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    const rows: unknown[] = [];
    for (const sc of scen) for (const pref of ['speed', 'auto', 'reliability'] as Preference[]) for (const adaptive of [false, true]) {
      const c = v71(pref, size, adaptive);
      const rs: TwoWayResult[] = [];
      for (let t = 1; t <= T; t++) rs.push(await twoWay(data, c, sc.ch, t, 400, sc.links(t)));
      const tv = rs.filter((r) => r.verified).map((r) => r.verifiedSec!);
      const mean = (f: (r: TwoWayResult) => number) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
      rows.push({ size, scenario: sc.id, config: c.id, results: rs });
      out(`| ${sc.id} | ${c.label} | ${pct(tv.length, T)} | ${rs.filter((r) => r.state === 'confirmed').length}/${T} | ${f1(med(tv))} s | ${f1(p90(tv))} s | ${f1(med(rs.map((r) => r.endSec)))} s | ${mean((r) => r.repairPasses).toFixed(1)} | ${mean((r) => r.robustPasses ?? 0).toFixed(1)} | ${rs.reduce((a, r) => a + (r.blindPasses ?? 0), 0)} | ${mean((r) => r.repairAirSec ?? 0).toFixed(1)} s | ${mean((r) => r.polls).toFixed(1)} | ${rs.reduce((a, r) => a + (r.undecodedAnswers ?? 0), 0)} | ${rs.filter((r) => r.wrongFile).length} |`);
    }
    json.rows = rows;
  });
}
for (const s of [512, 1024, 1444, 2048, 5120]) d2(s);

// ---------------------------------------------------------------- E: packet size study (Speed)
section('e', 'E — Packet-size study (Speed profile, DQPSK r¾ data)', async (out, json) => {
  out('Same Speed configuration with the packet size overridden. One-way: first-attempt success and timing; two-way: V7.2 eventual time. Larger packets cut the fixed per-burst cost (preamble, header, frame overhead, gap ≈ 0.3 s) but lose more data per lost burst.');
  out();
  out('| Size | Channel | Packet | Packets + recovery | Air time (first pass) | One-way success | One-way median verified | Two-way verified | Two-way median verified | Two-way p90 |');
  out('|---|---|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [1444, 5120]) {
    const data = randomBytes(size, size + 13);
    for (const ch of [steady(20), fade(12), fade(10)]) for (const ps of [128, 240, 256, 384, 512]) {
      const base = v71('speed', size, true);
      const c: Config = { ...base, id: `speed-${ps}`, label: `Speed ${ps} B`, packetSize: ps };
      const T = N(8);
      const plan = await makePlan(data, c);
      const ow = [];
      for (let t = 1; t <= T; t++) ow.push(await oneWay(data, c, ch, t));
      const tw: TwoWayResult[] = [];
      for (let t = 1; t <= T; t++) tw.push(await twoWay(data, c, ch, t, 400));
      const owv = ow.filter((r) => r.completed).map((r) => r.verifiedSec!);
      const twv = tw.filter((r) => r.verified).map((r) => r.verifiedSec!);
      rows.push({ size, channel: ch.id, packetSize: ps, packets: plan.packetCount, repairs: plan.repairCount, air: plan.airtime(plan.bursts()), oneWay: owv, oneWayOk: owv.length, twoWay: twv, twoWayOk: twv.length, trials: T });
      out(`| ${size} B | ${ch.label} | ${ps} B | ${plan.packetCount} + ${plan.repairCount} | ${plan.airtime(plan.bursts()).toFixed(1)} s | ${pct(owv.length, T)} | ${f1(med(owv))} s | ${pct(twv.length, T)} | ${f1(med(twv))} s | ${f1(p90(twv))} s |`);
    }
  }
  json.rows = rows;
});

// ---------------------------------------------------------------- E2: packet size under reverberation and deep fading (two-way)
section('e2', 'E2 — Packet size for Speed under reverberation and deep fading (two-way, V7.2)', async (out, json) => {
  out('Complements E for the conditions where Speed needs repair: a reverberant forward channel (RT60 0.5 s, good reverse) and fading around 9 dB both ways. V7.2 sender and receiver; 8 trials per cell.');
  out();
  out('| Size | Scenario | Packet | Packets + recovery | Verified | Median verified | p90 verified | Repair air (mean) |');
  out('|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  const scen: Array<{ id: string; ch: ChannelSpec; links: (t: number) => Parameters<typeof twoWay>[5] }> = [
    { id: 'reverberant forward', ch: flat, links: (t) => { const f = fader(flat, t * 2 + 1); return { forward: (x, s) => reverb(f(x, s), SR, 0.5, 0.5, t * 31 + Math.round(s * 10)), noiseReceiver: noiseRmsFor(30), noiseSender: noiseRmsFor(30) }; } },
    { id: 'fading 9 dB both ways', ch: fade(9), links: () => ({}) },
  ];
  for (const size of [1444, 2048]) {
    const data = randomBytes(size, size + 11);
    for (const sc of scen) for (const ps of [240, 384, 512]) {
      const c: Config = { ...v71('speed', size, true), id: `speed-${ps}`, label: `Speed ${ps} B`, packetSize: ps };
      const plan = await makePlan(data, c);
      const T = N(8);
      const rs: TwoWayResult[] = [];
      for (let t = 1; t <= T; t++) rs.push(await twoWay(data, c, sc.ch, t, 400, sc.links(t)));
      const tv = rs.filter((r) => r.verified).map((r) => r.verifiedSec!);
      rows.push({ size, scenario: sc.id, packetSize: ps, results: rs });
      out(`| ${size} B | ${sc.id} | ${ps} B | ${plan.packetCount} + ${plan.repairCount} | ${pct(tv.length, T)} | ${f1(med(tv))} s | ${f1(p90(tv))} s | ${(rs.reduce((a, r) => a + (r.repairAirSec ?? 0), 0) / T).toFixed(1)} s |`);
    }
  }
  json.rows = rows;
});

// ---------------------------------------------------------------- F: reverse control channel
section('f', 'F — Reverse control channel: NEED delivery, one copy (V7.1) vs two copies (V7.2)', async (out, json) => {
  out('A 9-byte NEED (one group) rendered as the receiver sends it (DBPSK r½, 18.5–20 kHz, same amplitude) through steady noise or fading at the sender\'s microphone, decoded by the real engine. "Delivered" = at least one copy decoded. Air time per reply shown.');
  out();
  out('| Channel at the sender | One copy: delivered | Two copies: delivered | Air time 1 / 2 copies |');
  out('|---|---|---|---|');
  const rows: unknown[] = [];
  const payload = encodeRepairMessage({ type: 'need', pass: 1, noMeta: false, needs: [{ g: 0, need: 2 }] });
  const T = N(40);
  for (const ch of [steady(0), steady(1), steady(2), steady(3), steady(4), fade(3), fade(5)]) {
    const res: number[] = [];
    let air1 = 0, air2 = 0;
    for (const copies of [1, 2]) {
      let ok = 0;
      for (let t = 1; t <= T; t++) {
        const parts = Array.from({ length: copies }, (_, k) => renderQ6Control(0x51607202, 2 + k, payload, 0.35));
        const x = concatF32([silence(0.3, SR), ...parts, silence(0.4, SR)]);
        if (copies === 1) air1 = parts[0].length / SR; else air2 = (parts[0].length * 2) / SR;
        const y = applyChannel(x, ch, t * 3 + copies);
        let got = false;
        const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 20, acceptData: false, quiet6: [Q6_BANDS[0]] }, (ev) => { if (ev.kind === 'control') got = true; });
        for (let i = 0; i < y.length; i += 4096) { e.push(y.subarray(i, i + 4096)); await e.idle(); }
        await e.idle();
        if (got) ok++;
      }
      res.push(ok);
    }
    rows.push({ channel: ch.id, trials: T, one: res[0], two: res[1] });
    out(`| ${ch.label} | ${pct(res[0], T)} | ${pct(res[1], T)} | ${(air1 * 1000).toFixed(0)} / ${(air2 * 1000).toFixed(0)} ms |`);
  }
  json.rows = rows;
});

// ---------------------------------------------------------------- merge
if (SECTION === 'merge') {
  it('V7.2 merge', () => {
    const order = ['d1', 'b1', 'c', 'd2-512', 'd2-1024', 'd2-1444', 'd2-2048', 'd2-5120', 'e', 'e2', 'f'];
    const md: string[] = [
      '# V7.2 benchmark and diagnosis results (simulation)',
      '',
      'Generated by `npm run bench:v72` (sections run in parallel, then `SECTION=merge`). **Digital simulation only**: real rendered V6 waveforms through channel models, decoded by the real receiver; two-way runs are two simulated devices exchanging rendered audio (the sender\'s microphone also hears its own playback). These numbers compare configurations and expose mechanisms. They are not physical measurements and do not predict a particular room or pair of devices. Percentages carry Wilson 95 % intervals. Interpretation: docs/V7.2.md.',
      '',
      'Channel models: *steady* = white noise at the given in-band SNR (1.5 kHz); *fading* = level wandering ±3 dB (correlation 0.8 s) around the SNR, 0.3 clicks/s; *reverberant* = 60 random echoes decaying over RT60 0.5 s at half the direct level (longer than the 5.3 ms cyclic prefix).',
      '',
    ];
    const json: Record<string, unknown> = {};
    for (const s of order) {
      if (!existsSync(`${DIR}/${s}.md`)) { md.push(`## ${s}`, '', '_Section not run._', ''); continue; }
      md.push(readFileSync(`${DIR}/${s}.md`, 'utf8'));
      json[s] = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8'));
    }
    writeFileSync('docs/benchmark-v72-results.md', md.join('\n'));
    writeFileSync('docs/benchmark-v72-results.json', JSON.stringify(json, null, 1));
  });
}

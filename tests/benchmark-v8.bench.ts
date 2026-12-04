/**
 * V8 benchmark (simulation) → docs/benchmark-v8-results.md / .json
 *
 *   SECTION=baseline npm run bench:v8   analytic V7.2 air time / overhead, 50 B … 1 MiB (instant)
 *   SECTION=long npm run bench:v8       long transfers decoded end to end (44.1 kHz receiver, clock drift)
 *   SECTION=ablation npm run bench:v8   Speed: code rate × packet size, one-way first attempt and two-way delivery
 *   SECTION=security npm run bench:v8   encryption overhead (bytes, air time, CPU) and pairing cost
 *   SECTION=merge npm run bench:v8      assemble docs/bench-v8/*.md into the results document
 *
 * Every decoded run renders the real V6 waveform and decodes it with the real receiver
 * engine; two-way runs are two simulated devices exchanging rendered audio. Failures are
 * counted, never dropped. Random (incompressible) data. Nothing here is a physical measurement.
 */
import { it } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chooseV71 } from '../src/v71/strategy';
import { burstSeconds, bodySymbols, FB, getQ6Profile, headerSymbols, PRE_LEN, Q6_BANDS, Q6_MODES, SYM, EDGE_OUT_S, type Q6Profile } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6, Q6_RENDER } from '../src/modem/quiet6/plan';
import { q6ControlAirtimeMs } from '../src/modem/quiet6/control';
import { ReceiverEngine } from '../src/transfer/engine';
import { Resampler } from '../src/dsp/resampler';
import { bytesEqual } from '../src/utils/bytes';
import { applyChannel, fader, measureSignalPower, med, noiseRmsFor, oneWay, pct, SR, twoWay, type ChannelSpec, type Config, type TwoWayResult } from './bench/v71harness';
import { addNoise, concatF32, randomBytes, reverb, silence } from './helpers';
import { MemoryStore, SecurityStore, type TrustedDevice } from '../src/security/identity';
import { openFile, ReplayGuard, sealFile, SEALED_MIME, sealedMetaName } from '../src/security/envelope';
import { PairingSession } from '../src/security/pairing';
import type { Preference } from '../src/v7/strategy';

const SCALE = Number(process.env.BENCH_SCALE ?? 1);
const N = (n: number) => Math.max(2, Math.round(n * SCALE));
const SECTION = process.env.SECTION ?? 'baseline';
const DIR = process.env.BENCH_DIR ?? 'docs/bench-v8';
const PNAME: Record<Preference, string> = { speed: 'Speed', auto: 'Automatic', reliability: 'Reliability' };
const f1 = (x: number | null | undefined) => (x == null || !isFinite(x) ? '—' : x.toFixed(1));
const p90 = (xs: number[]) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(0.9 * xs.length) - 1)] : null);
const fade = (snr: number): ChannelSpec => ({ id: `fade${snr}`, label: `fading ±3 dB around ${snr} dB`, snrDb: snr, fadeDb: 3, fadeTauSec: 0.8, impulsesPerSec: 0.3 });
const steady = (snr: number): ChannelSpec => ({ id: `steady${snr}`, label: `steady ${snr} dB`, snrDb: snr });
const kib = (n: number) => (n >= 1024 ? `${+(n / 1024).toFixed(2)} KiB` : `${n} B`);

function v72(pref: Preference, size?: number): Config {
  const d = chooseV71({ preference: pref, size, protection: true, senderFeedback: true });
  return { id: `v72-${pref}`, label: `V7.2 ${PNAME[pref]}`, profile: d.profile, protection: d.protection, repeatSingle: d.repeatSingle, adaptive: true };
}

function section(name: string, title: string, run: (out: (s?: string) => void, json: Record<string, unknown>) => Promise<void>) {
  if (SECTION !== 'all' && SECTION !== name) return;
  it(`V8 ${name}`, async () => {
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
  }, 8 * 3_600_000);
}

// ------------------------------------------------------------------ baseline (analytic)
section('baseline', 'Baseline — V7.2 air time, overhead and payload rate by size (analytic, first pass, no loss)', async (out, json) => {
  out('Computed from the real V7.2 plans (the bursts that would be played), incompressible data, first pass only (repair rounds add to this when bursts are lost). "Payload rate" = file bits / first-pass air time. Overhead = air time that is not coded file data: lead-in, preamble, header, frame fields, CRC, gaps, the file description (META), the TRAILER and proactive recovery packets.');
  out();
  const rows: unknown[] = [];
  out('| Size | Preference | Data mode | Packets + recovery | Bursts | First-pass air time | Payload rate | Recovery share | Other overhead |');
  out('|---|---|---|---|---|---|---|---|---|');
  for (const size of [50, 100, 512, 1024, 1444, 2048, 5120, 10240, 51200, 102400, 524288, 1048576]) {
    const data = randomBytes(size, size);
    for (const pref of ['speed', 'auto', 'reliability'] as Preference[]) {
      const c = v72(pref, size);
      const plan = await Q6Plan.create({ name: 'file.bin', mime: 'application/octet-stream', bytes: data }, { profile: c.profile, maxFileSize: 1 << 21, protection: c.protection, repeatSingle: c.repeatSingle, tid: 0x2a2a });
      const bursts = plan.bursts();
      const air = plan.airtime(bursts);
      const repairAir = bursts.filter((b) => b.kind === 'repair').reduce((a, b) => a + burstSeconds(plan.profile.band, plan.profile.mode, b.body.length) + Q6_RENDER.gapMs / 1000, 0);
      // Pure coded-payload time of the file bytes at the data mode.
      const m = plan.profile.mode;
      const payloadSym = bodySymbols(plan.profile.band, plan.single ? plan.profile.metaMode : m, size);
      const payloadAir = (payloadSym * SYM) / FB;
      const rate = (size * 8) / air;
      rows.push({ size, pref, mode: m.label, packets: plan.packetCount, repairs: plan.repairCount, bursts: bursts.length, airSec: air, rateBps: rate, repairShare: repairAir / air, otherShare: Math.max(0, (air - repairAir - payloadAir) / air) });
      out(`| ${kib(size)} | ${PNAME[pref]} | ${plan.single ? 'one burst (DBPSK r½)' : m.label} | ${plan.packetCount} + ${plan.repairCount} | ${bursts.length} | ${air >= 120 ? `${(air / 60).toFixed(1)} min` : `${air.toFixed(1)} s`} | ${Math.round(rate)} bit/s | ${(100 * repairAir / air).toFixed(0)} % | ${(100 * Math.max(0, (air - repairAir - payloadAir) / air)).toFixed(0)} % |`);
    }
  }
  out();
  const b = getQ6Profile('q6-fast')!.band;
  out('**Per-burst fixed cost** (every V6 burst, any mode): preamble ' + Math.round((PRE_LEN / FB) * 1000) + ' ms + header ' + Math.round((headerSymbols(b) * SYM / FB) * 1000) + ` ms (DBPSK r½, repeated twice) + edge and gap ${Math.round((EDGE_OUT_S + Q6_RENDER.gapMs / 1000) * 1000)} ms = ${Math.round((PRE_LEN / FB + headerSymbols(b) * SYM / FB + EDGE_OUT_S + Q6_RENDER.gapMs / 1000) * 1000)} ms; plus a ${Q6_RENDER.leadInMs} ms lead-in per transmission. A 240-byte packet body takes ${Math.round(bodySymbols(b, Q6_MODES[3], 248) * SYM / FB * 1000)} ms in DQPSK r¾, ${Math.round(bodySymbols(b, Q6_MODES[1], 248) * SYM / FB * 1000)} ms in DQPSK r½, ${Math.round(bodySymbols(b, Q6_MODES[0], 248) * SYM / FB * 1000)} ms in DBPSK r½.`);
  out();
  out(`**Modem ceiling:** 32 carriers × 37.5 symbols/s: DQPSK 2400 bit/s raw → 1800 bit/s after rate-¾ coding (Speed), 1200 bit/s at rate ½ (Automatic); DBPSK rate ½ 600 bit/s (Reliability). Quiet control message (NEED, one group): ${Math.round(q6ControlAirtimeMs(7))} ms per copy.`);
  json.rows = rows;
});

// ------------------------------------------------------------------ long transfers (decoded)
async function decodeLong(sig: Float32Array, rate: number, tid: number, data: Uint8Array, pre: number): Promise<{ verifiedSec: number | null; ok: boolean; cpuSec: number; crc: number; header: number }> {
  let pushed = 0;
  let verifiedAt: number | null = null;
  const e = new ReceiverEngine({ profiles: [], sampleRate: rate, maxFileSize: 1 << 21, quiet6: [Q6_BANDS[0]] }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') verifiedAt ??= pushed / rate;
  });
  const t0 = performance.now();
  for (let o = 0; o < sig.length; o += 4096) {
    const c = sig.subarray(o, o + 4096);
    pushed += c.length;
    e.push(c);
    if (o % (4096 * 64) === 0) await e.idle();
  }
  await e.idle();
  const f = e.receiver.getFile(tid)?.file;
  const s = e.snapshot();
  return { verifiedSec: verifiedAt !== null ? verifiedAt - pre : null, ok: !!f && bytesEqual(f, data), cpuSec: (performance.now() - t0) / 1000, crc: s.quiet6?.stageCounts.crcFailed ?? 0, header: s.quiet6?.stageCounts.headerRejected ?? 0 };
}

section('long', 'Long transfers decoded end to end (one-way, steady 20 dB): sample-rate conversion and clock drift', async (out, json) => {
  out('One trial per row (each row is minutes of audio). The receiver either runs at 48 kHz with the sender\'s clock offset by +200 ppm (drift accumulates over the transfer), or at 44.1 kHz (browser-like rate conversion of the whole signal). Verified = SHA-256 match at the receiver.');
  out();
  out('| Size | Preference | Receiver | Air time | Verified | Verified after | Bursts CRC-failed / header-rejected | Decoder CPU / audio time |');
  out('|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const [size, pref] of [[51200, 'speed'], [51200, 'auto'], [102400, 'speed']] as Array<[number, Preference]>) {
    const data = randomBytes(size, size + 5);
    const c = v72(pref, size);
    const plan = await Q6Plan.create({ name: 'long.bin', mime: 'application/octet-stream', bytes: data }, { profile: c.profile, maxFileSize: 1 << 21, protection: c.protection, tid: 0x3b3b });
    const pre = 0.4;
    const parts: Float32Array[] = [silence(pre, SR)];
    for (const k of renderQ6(plan, plan.bursts(), SR, 0.35)) parts.push(k.samples);
    parts.push(silence(0.5, SR));
    const clean = concatF32(parts);
    const air = plan.airtime(plan.bursts());
    for (const rx of ['48 kHz, +200 ppm clock', '44.1 kHz']) {
      const toRate = rx.startsWith('44') ? 44100 : SR * (1 + 200e-6);
      const r = new Resampler(SR, toRate);
      const a = r.push(clean);
      const sig = addNoise(concatF32([a, r.push(new Float32Array(64))]), noiseRmsFor(20) * (toRate / SR), 7);
      const rate = rx.startsWith('44') ? 44100 : SR; // the receiver believes 48 kHz: its clock differs by 200 ppm
      const d = await decodeLong(sig, rate, 0x51600000 | 0x3b3b, data, pre);
      rows.push({ size, pref, rx, airSec: air, ...d });
      out(`| ${kib(size)} | ${PNAME[pref]} | ${rx} | ${(air / 60).toFixed(1)} min | ${d.ok ? 'yes' : '**no**'} | ${f1(d.verifiedSec)} s | ${d.crc} / ${d.header} | ${(d.cpuSec / (sig.length / rate) * 100).toFixed(1)} % |`);
    }
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ Speed ablation
section('ablation', 'Ablation — Speed data coding rate × packet size (one-way first attempt and two-way delivery, V7.2 repair)', async (out, json) => {
  const T1 = N(12), T2 = N(10);
  out(`Each variant changes one or two parameters of V7.2 Speed (DQPSK r¾, 240-byte packets, ≈ 12.5 % recovery, at least 1) and nothing else. One-way: ${T1} trials (first-attempt success, no feedback). Two-way: ${T2} trials (V7.2 adaptive repair; median / p90 time to SHA-256 verification). Channels: steady 20 dB, fading ±3 dB around 12 and 10 dB (both ways), reverberant forward channel (RT60 0.5 s, 30 dB; good reverse). 1.41 KiB and 5 KiB random data.`);
  out();
  out('| Size | Channel | Variant | Bursts | First-pass air | One-way first attempt | Two-way verified | Two-way median | Two-way p90 | Repair air (mean) |');
  out('|---|---|---|---|---|---|---|---|---|---|');
  const fast = getQ6Profile('q6-fast')!;
  const variants: Array<{ id: string; label: string; profile: Q6Profile; packetSize?: number }> = [
    { id: 'r34-240', label: 'r¾ · 240 B (V7.2 Speed)', profile: fast },
    { id: 'r23-240', label: 'r⅔ · 240 B', profile: { ...fast, mode: Q6_MODES[2] } },
    { id: 'r34-512', label: 'r¾ · 512 B', profile: fast, packetSize: 512 },
    { id: 'r23-512', label: 'r⅔ · 512 B', profile: { ...fast, mode: Q6_MODES[2] }, packetSize: 512 },
  ];
  const chans: Array<{ ch: ChannelSpec; links?: (t: number) => Parameters<typeof twoWay>[5] }> = [
    { ch: steady(20) },
    { ch: fade(12) },
    { ch: fade(10) },
    { ch: { ...steady(30), id: 'reverb', label: 'reverberant forward (RT60 0.5 s)' }, links: (t) => { const f = fader(steady(30), t * 2 + 1); return { forward: (x, s) => reverb(f(x, s), SR, 0.5, 0.5, t * 31 + Math.round(s * 10)), noiseReceiver: noiseRmsFor(30), noiseSender: noiseRmsFor(30) }; } },
  ];
  const rows: unknown[] = [];
  for (const size of [1444, 5120]) {
    const data = randomBytes(size, size + 3);
    for (const { ch, links } of chans) {
      for (const v of variants) {
        const c: Config = { id: v.id, label: v.label, profile: v.profile, protection: { ratio: 0.125, min: 1, groupMax: 32 }, packetSize: v.packetSize, adaptive: true };
        const one: boolean[] = [];
        let air = 0, bursts = 0;
        if (!links) {
          for (let t = 1; t <= T1; t++) {
            const r = await oneWay(data, c, ch, t);
            one.push(r.completed);
            air = r.airSec;
            bursts = r.bursts;
          }
        } else {
          const plan = await Q6Plan.create({ name: 'f', mime: 'application/octet-stream', bytes: data }, { profile: v.packetSize ? { ...v.profile, packetSize: v.packetSize } : v.profile, maxFileSize: 1 << 21, protection: c.protection, tid: 1 });
          air = plan.airtime(plan.bursts());
          bursts = plan.bursts().length;
        }
        const tw: TwoWayResult[] = [];
        const T = ch.id === 'steady20' ? 2 : T2;
        for (let t = 1; t <= T; t++) tw.push(await twoWay(data, c, ch, t, 600, links?.(t) ?? {}));
        const tv = tw.filter((r) => r.verified).map((r) => r.verifiedSec!);
        rows.push({ size, channel: ch.id, variant: v.id, oneWay: one, twoWay: tw });
        out(`| ${kib(size)} | ${ch.label} | ${v.label} | ${bursts} | ${air.toFixed(1)} s | ${one.length ? pct(one.filter(Boolean).length, one.length) : '— (two-way only)'} | ${pct(tv.length, T)} | ${f1(med(tv))} s | ${f1(p90(tv))} s | ${(tw.reduce((a, r) => a + (r.repairAirSec ?? 0), 0) / T).toFixed(1)} s |`);
      }
    }
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ security cost
section('security', 'Security — encryption overhead, air time and CPU; pairing cost', async (out, json) => {
  const sa = new SecurityStore(new MemoryStore());
  const sb = new SecurityStore(new MemoryStore());
  const a = await sa.identity();
  const b = await sb.identity();
  const key = randomBytes(32, 1);
  const tb: TrustedDevice = { id: b.id, name: 'B', publicKey: b.publicKey, controlKey: key, fingerprint: b.fingerprint, pairedAt: 0 };
  const ta: TrustedDevice = { id: a.id, name: 'A', publicKey: a.publicKey, controlKey: key, fingerprint: a.fingerprint, pairedAt: 0 };
  out('Incompressible data, file name "file.bin". Air time = first pass of the V7.2 plan for the plain file vs for the encrypted envelope (same preference). CPU = Node.js Web Crypto on the development PC (median of 5); phones are slower.');
  out();
  out('| Size | Preference | Plain air time | Encrypted air time | Added | Envelope overhead | Seal CPU | Open CPU |');
  out('|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [50, 1024, 1444, 5120, 10240]) {
    const data = randomBytes(size, size + 9);
    const seals: number[] = [], opens: number[] = [];
    let env: Uint8Array = new Uint8Array(0);
    let overhead = 0;
    for (let i = 0; i < 5; i++) {
      const s = await sealFile(a, tb, { bytes: data, name: 'file.bin', mime: 'application/octet-stream' });
      seals.push(s.ms);
      env = s.envelope;
      overhead = s.overheadBytes;
      const t0 = performance.now();
      await openFile(b, [ta], s.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 21 });
      opens.push(performance.now() - t0);
    }
    for (const pref of ['speed', 'auto', 'reliability'] as Preference[]) {
      const cp = v72(pref, size);
      const ce = v72(pref, env.length);
      const pp = await Q6Plan.create({ name: 'file.bin', mime: 'application/octet-stream', bytes: data }, { profile: cp.profile, maxFileSize: 1 << 21, protection: cp.protection, repeatSingle: cp.repeatSingle, tid: 5 });
      const pe = await Q6Plan.create({ name: sealedMetaName(a.id), mime: SEALED_MIME, bytes: env }, { profile: ce.profile, maxFileSize: 1 << 21, protection: ce.protection, repeatSingle: ce.repeatSingle, tid: 6 });
      const ap = pp.airtime(pp.bursts()), ae = pe.airtime(pe.bursts());
      rows.push({ size, pref, plainAir: ap, encAir: ae, overhead, sealMs: med(seals), openMs: med(opens) });
      out(`| ${kib(size)} | ${PNAME[pref]} | ${ap.toFixed(2)} s | ${ae.toFixed(2)} s | +${(ae - ap).toFixed(2)} s (${(100 * (ae - ap) / ap).toFixed(0)} %) | ${overhead} B | ${f1(med(seals))} ms | ${f1(med(opens))} ms |`);
    }
  }
  out();
  const pairAir = PairingSession.airtimeMs(24) / 1000;
  out(`**Pairing:** four quiet control messages, ${pairAir.toFixed(1)} s of air time with 24-byte device names (P1 ${Math.round(q6ControlAirtimeMs(35))} ms, P2 ${Math.round(q6ControlAirtimeMs(2 + 33 + 32 + 34 + 24 + 16))} ms, P3 ${Math.round(q6ControlAirtimeMs(2 + 32 + 34 + 24 + 16))} ms, P4 ${Math.round(q6ControlAirtimeMs(34))} ms), plus turnarounds; measured in the acoustic pairing test (tests/v8security.test.ts). Done once per device pair: encrypted transfers afterwards need no handshake.`);
  out();
  out(`**Authenticated repair messages:** +16 bytes per NEED/DONE: NEED (one group) ${Math.round(q6ControlAirtimeMs(7))} → ${Math.round(q6ControlAirtimeMs(23))} ms per copy, DONE ${Math.round(q6ControlAirtimeMs(3))} → ${Math.round(q6ControlAirtimeMs(19))} ms per copy (two copies per answer).`);
  json.rows = rows;
  json.pairingAirSec = pairAir;
});

// ------------------------------------------------------------------ merge
if (SECTION === 'merge') {
  it('V8 merge', () => {
    const order = ['baseline', 'long', 'ablation', 'security'];
    const md: string[] = [
      '# V8 benchmark results (simulation)',
      '',
      'Generated by `tests/benchmark-v8.bench.ts`. Real V6 waveforms, real receiver; channels are models. **No row is a physical measurement.** Failures are included.',
      '',
    ];
    const all: Record<string, unknown> = {};
    for (const s of order) {
      if (!existsSync(`${DIR}/${s}.md`)) continue;
      md.push(readFileSync(`${DIR}/${s}.md`, 'utf8'));
      all[s] = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8'));
    }
    void readdirSync;
    writeFileSync('docs/benchmark-v8-results.md', md.join('\n'));
    writeFileSync('docs/benchmark-v8-results.json', JSON.stringify(all, null, 1));
  });
}

void applyChannel;

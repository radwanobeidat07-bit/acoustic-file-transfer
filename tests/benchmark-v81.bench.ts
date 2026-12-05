/**
 * V8.1 benchmark (simulation) → docs/bench-v81/*.md|json, merged into docs/benchmark-v81-results.md / .json
 *
 *   SECTION=speed npm run bench:v81       Speed first attempt: DQPSK r¾ (V8) vs r⅔ (V8.1), one-way
 *   SECTION=versions npm run bench:v81    V6 / V7.2–V8 / V8.1 × Speed–Automatic–Reliability, 50 B … 50 KiB, two-way
 *   SECTION=reverse npm run bench:v81     reply delivery at the sender: V8 (copies decoded separately) vs V8.1 (combined)
 *   SECTION=dead npm run bench:v81        reverse channel dead: when does the sender stop, how much is sent after verification
 *   SECTION=checkpoint npm run bench:v81  checkpoint threshold (never / 1 / 2 listen windows) under random loss
 *   SECTION=merge npm run bench:v81       assemble the results document
 *
 * Real V6 waveforms decoded by the real receiver engine; two-way runs are two simulated devices
 * exchanging rendered audio (the sender also hears its own playback). Failures are counted,
 * never dropped. Random (incompressible) data. Nothing here is a physical measurement.
 */
import { it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chooseV71 } from '../src/v71/strategy';
import { Q6_BANDS } from '../src/modem/quiet6/params';
import { renderQ6Control } from '../src/modem/quiet6/control';
import { encodeRepairMessage } from '../src/v71/repairMessages';
import { ReceiverEngine } from '../src/transfer/engine';
import { mulberry32 } from '../src/utils/hash';
import { applyChannel, CONFIGS, measureSignalPower, med, oneWay, pct, SR, twoWay, type ChannelSpec, type Config, type TwoWayResult } from './bench/v71harness';
import { concatF32, randomBytes, silence } from './helpers';
import { repairPair } from './v71repair';
import type { Preference } from '../src/v7/strategy';

const SCALE = Number(process.env.BENCH_SCALE ?? 1);
const N = (n: number) => Math.max(2, Math.round(n * SCALE));
const SECTION = process.env.SECTION ?? 'speed';
const DIR = process.env.BENCH_DIR ?? 'docs/bench-v81';
const PNAME: Record<Preference, string> = { speed: 'Speed', auto: 'Automatic', reliability: 'Reliability' };
const PREFS: Preference[] = ['speed', 'auto', 'reliability'];
const f1 = (x: number | null | undefined) => (x == null || !isFinite(x) ? '—' : x.toFixed(1));
const fade = (snr: number): ChannelSpec => ({ id: `fade${snr}`, label: `fading ±3 dB around ${snr} dB`, snrDb: snr, fadeDb: 3, fadeTauSec: 0.8, impulsesPerSec: 0.3 });
const steady = (snr: number): ChannelSpec => ({ id: `steady${snr}`, label: `steady ${snr} dB`, snrDb: snr });
const kib = (n: number) => (n >= 1024 ? `${+(n / 1024).toFixed(2)} KiB` : `${n} B`);

function cfg(gen: 'v8' | 'v81', pref: Preference, size: number): Config {
  const d = chooseV71({ preference: pref, size, protection: true, senderFeedback: true, generation: gen });
  return { id: `${gen}-${pref}`, label: `${gen === 'v8' ? 'V7.2 / V8' : 'V8.1'} ${PNAME[pref]}`, profile: d.profile, protection: d.protection, repeatSingle: d.repeatSingle, adaptive: true, v81: gen === 'v81' };
}

function section(name: string, title: string, run: (out: (s?: string) => void, json: Record<string, unknown>) => Promise<void>) {
  if (SECTION !== 'all' && SECTION !== name) return;
  it(`V8.1 ${name}`, async () => {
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

// ------------------------------------------------------------------ speed
section('speed', 'Speed first attempt — DQPSK r¾ (V7.2/V8) vs DQPSK r⅔ (V8.1), one-way', async (out, json) => {
  out('One pass as the sender plays it (META, data, proactive recovery packets, TRAILER), decoded by the real receiver; no reverse channel. "First attempt" = the receiver verified the SHA-256 from this pass alone. Automatic (DQPSK r½) shown for reference. Same packet size (240 B) and recovery ratio for both Speed codings.');
  out();
  out('| Size | Channel | V8 Speed r¾: first attempt | V8.1 Speed r⅔: first attempt | Automatic r½: first attempt | Air time r¾ / r⅔ / r½ |');
  out('|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [1024, 5120]) {
    const data = randomBytes(size, size + 81);
    for (const ch of [steady(6), steady(8), steady(10), fade(8), fade(10), fade(12)]) {
      const T = N(20);
      const res: Array<{ ok: number; air: number }> = [];
      for (const c of [cfg('v8', 'speed', size), cfg('v81', 'speed', size), cfg('v81', 'auto', size)]) {
        let ok = 0, air = 0;
        for (let t = 1; t <= T; t++) {
          const r = await oneWay(data, c, ch, t);
          if (r.completed) ok++;
          air = r.airSec;
        }
        res.push({ ok, air });
      }
      rows.push({ size, channel: ch.id, trials: T, r34: res[0].ok, r23: res[1].ok, r12: res[2].ok, air: res.map((x) => x.air) });
      out(`| ${kib(size)} | ${ch.label} | ${pct(res[0].ok, T)} | ${pct(res[1].ok, T)} | ${pct(res[2].ok, T)} | ${res.map((x) => x.air.toFixed(1)).join(' / ')} s |`);
    }
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ versions
section('versions', 'Cross-version comparison, 50 B … 50 KiB (two-way where the transfer uses feedback)', async (out, json) => {
  out('V6 = one-way V6/V7 Automatic, no recovery packets, no feedback. "V7.2 / V8" = the V8 direct quiet transfer (an unencrypted V8 transfer is the V7.2 transmission). V8.1 = this version. Files that fit one burst (50 B, 100 B) are sent one-way in every version (no feedback; identical in V8 and V8.1). Delivered = the receiver verified the SHA-256 (a wrong file never occurred unless the "wrong" column says otherwise). Confirmed = the sender heard DONE. Times are medians over the delivered / confirmed trials; "after verify" = sender transmission time after the receiver had verified.');
  out();
  out('| Size | Channel | Version | Delivered | Confirmed | Verified at (median) | Sender stopped (median) | Sent after verify (median / max) | Wrong |');
  out('|---|---|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [50, 100, 512, 1024, 5120, 10240, 51200]) {
    const data = randomBytes(size, size + 7);
    const T = size > 20000 ? N(2) : N(6);
    for (const ch of [steady(20), fade(8)]) {
      const v6: number[] = [];
      let v6ok = 0;
      for (let t = 1; t <= T; t++) {
        const r = await oneWay(data, CONFIGS['v6-auto'], ch, t);
        if (r.completed) { v6ok++; v6.push(r.verifiedSec!); }
      }
      rows.push({ size, channel: ch.id, version: 'v6', trials: T, delivered: v6ok, verifiedMed: med(v6) });
      out(`| ${kib(size)} | ${ch.label} | V6 (one-way) | ${pct(v6ok, T)} | — | ${f1(med(v6))} s | — | — | 0 |`);
      for (const gen of ['v8', 'v81'] as const) for (const pref of PREFS) {
        const c = cfg(gen, pref, size);
        const single = size <= 240;
        const rs: TwoWayResult[] = [];
        if (single) {
          let ok = 0; const vs: number[] = [];
          for (let t = 1; t <= T; t++) { const r = await oneWay(data, c, ch, t); if (r.completed) { ok++; vs.push(r.verifiedSec!); } }
          rows.push({ size, channel: ch.id, version: c.id, trials: T, delivered: ok, verifiedMed: med(vs), oneWay: true });
          out(`| ${kib(size)} | ${ch.label} | ${c.label} (one burst) | ${pct(ok, T)} | — | ${f1(med(vs))} s | — | — | 0 |`);
          continue;
        }
        for (let t = 1; t <= T; t++) rs.push(await twoWay(data, c, ch, t, size > 20000 ? 1500 : 400));
        const del = rs.filter((r) => r.verified);
        const conf = rs.filter((r) => r.state === 'confirmed');
        const after = del.map((r) => r.airAfterVerifySec ?? 0);
        rows.push({ size, channel: ch.id, version: c.id, trials: T, delivered: del.length, confirmed: conf.length, wrong: rs.filter((r) => r.wrongFile).length, verifiedMed: med(del.map((r) => r.verifiedSec!)), endMed: med(rs.map((r) => r.endSec)), afterMed: med(after), afterMax: after.length ? Math.max(...after) : null, runs: rs });
        out(`| ${kib(size)} | ${ch.label} | ${c.label} | ${pct(del.length, T)} | ${pct(conf.length, T)} | ${f1(med(del.map((r) => r.verifiedSec!)))} s | ${f1(med(rs.map((r) => r.endSec)))} s | ${f1(med(after))} / ${f1(after.length ? Math.max(...after) : null)} s | ${rs.filter((r) => r.wrongFile).length} |`);
      }
    }
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ reverse
section('reverse', 'Reverse channel — a receiver reply (two copies) decoded at the sender: V8 vs V8.1 copy combining', async (out, json) => {
  out('A reply rendered exactly as the receiver sends it (two back-to-back copies, DBPSK r½, 18.5–20 kHz), through noise or fading at the sender\'s microphone, decoded by the real engine with combining off (V8: each copy on its own) or on (V8.1). Delivered = the sender obtained the reply.');
  out();
  out('| Reply | Channel at the sender | V8: delivered | V8.1: delivered | of which by combining |');
  out('|---|---|---|---|---|');
  const rows: unknown[] = [];
  const replies = [
    ['DONE', encodeRepairMessage({ type: 'done', pass: 1 })],
    ['NEED (1 group)', encodeRepairMessage({ type: 'need', pass: 1, noMeta: false, needs: [{ g: 0, need: 2 }] })],
  ] as const;
  for (const [label, payload] of replies) {
    for (const ch of [steady(0), steady(1), steady(2), steady(3), steady(4), fade(3), fade(5)]) {
      const T = N(40);
      const res: number[] = [];
      let byComb = 0;
      for (const combine of [false, true]) {
        let ok = 0;
        for (let t = 1; t <= T; t++) {
          const parts = [0, 1].map((k) => renderQ6Control(0x51608101, 2 + k, payload, 0.35));
          const y = applyChannel(concatF32([silence(0.3, SR), ...parts, silence(0.4, SR)]), ch, t * 3 + 2);
          let got = false;
          const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 20, acceptData: false, quiet6: [Q6_BANDS[0]], combineCopies: combine }, (ev) => {
            if (ev.kind === 'control') got = true;
            if (combine && ev.kind === 'log' && /combining/.test(ev.entry.message)) byComb++;
          });
          for (let i = 0; i < y.length; i += 4096) { e.push(y.subarray(i, i + 4096)); await e.idle(); }
          await e.idle();
          if (got) ok++;
        }
        res.push(ok);
      }
      rows.push({ reply: label, channel: ch.id, trials: T, v8: res[0], v81: res[1], byCombining: byComb });
      out(`| ${label} | ${ch.label} | ${pct(res[0], T)} | ${pct(res[1], T)} | ${byComb} |`);
    }
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ dead
section('dead', 'Reverse channel dead (the sender never hears the receiver): stopping and transmission after verification', async (out, json) => {
  out('Forward channel steady 20 dB with one data packet destroyed in the first pass; the receiver\'s replies never reach the sender. The receiver can still rebuild the file (recovery packets); the sender can never confirm it and must end with "delivery unconfirmed".');
  out();
  out('| Size | Preference | Version | Delivered | Sender stopped (median) | Sent after verify (median) | Final state |');
  out('|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const size of [1024, 5120]) for (const pref of PREFS) for (const gen of ['v8', 'v81'] as const) {
    const c = cfg(gen, pref, size);
    const T = N(4);
    const rs: Array<{ ok: boolean; end: number; after: number | null; state: string }> = [];
    for (let t = 1; t <= T; t++) {
      const r = mulberry32(size + t);
      const data = new Uint8Array(size).map(() => Math.floor(r() * 256));
      let k = 0;
      const p = await repairPair({ bytes: data, profile: c.profile, protection: c.protection!, v81: gen === 'v81', combine: gen === 'v81', damageReply: () => 'all', damage: (b, pass) => pass === 1 && b.kind === 'data' && ++k === 2, seed: t });
      p.sender.start();
      await p.sim.run(p.finished, 300);
      rs.push({ ok: p.verifiedFile() !== null, end: p.sim.t / SR, after: p.airAfterVerify() === null ? null : p.airAfterVerify()! / 1000, state: p.sender.state });
    }
    const states = [...new Set(rs.map((x) => x.state))].join(', ');
    rows.push({ size, pref, version: gen, trials: T, runs: rs });
    out(`| ${kib(size)} | ${PNAME[pref]} | ${gen === 'v8' ? 'V7.2 / V8' : 'V8.1'} | ${pct(rs.filter((x) => x.ok).length, T)} | ${f1(med(rs.map((x) => x.end)))} s | ${f1(med(rs.filter((x) => x.after !== null).map((x) => x.after!)))} s | ${states} |`);
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ checkpoint
section('checkpoint', 'Checkpoint threshold — when to hold the proactive recovery packets back (working reverse channel, random loss)', async (out, json) => {
  out('Each data or recovery burst is destroyed independently with the given probability (all passes); the reverse channel works. Every column uses the V8.1 profiles (Speed r⅔), so only the coordination differs: "V8" = the V7.2/V8 sender; "Never" = V8.1 without a checkpoint (the V8 first pass); 1 / 2 = checkpoint when the proactive recovery packets take at least that many listen windows. Times are medians (s): receiver verified · sender confirmed · sender transmission after verification.');
  out();
  out('| Preference | Size | Loss | V8 | V8.1 never | V8.1 ≥ 1 window | V8.1 ≥ 2 windows (default) |');
  out('|---|---|---|---|---|---|---|');
  const rows: unknown[] = [];
  for (const pref of PREFS) for (const size of [1024, 5120]) for (const loss of [0, 0.05, 0.15]) {
    const cells: string[] = [];
    for (const [gen, ratio] of [['v8', Infinity], ['v81', Infinity], ['v81', 1], ['v81', 2]] as const) {
      const T = N(8);
      const c = cfg('v81', pref, size); // same profile for every column: only the coordination differs
      const rs: Array<{ v: number | null; c: number | null; after: number | null }> = [];
      for (let t = 1; t <= T; t++) {
        const r = mulberry32(size + t);
        const data = new Uint8Array(size).map(() => Math.floor(r() * 256));
        const lr = mulberry32(t * 77 + 1);
        const p = await repairPair({ bytes: data, profile: c.profile, protection: c.protection!, v81: gen === 'v81', checkpointRatio: ratio, seed: t, damage: (b) => (b.kind === 'data' || b.kind === 'repair') && lr() < loss });
        p.sender.start();
        await p.sim.run(p.finished, 300);
        rs.push({ v: p.verifiedAt() === null ? null : p.verifiedAt()! / 1000, c: p.sender.state === 'confirmed' ? p.sender.snapshot().timing.confirmedMs! / 1000 : null, after: p.airAfterVerify() === null ? null : p.airAfterVerify()! / 1000 });
      }
      const vs = rs.filter((x) => x.v !== null).map((x) => x.v!), cs = rs.filter((x) => x.c !== null).map((x) => x.c!), as = rs.filter((x) => x.after !== null).map((x) => x.after!);
      rows.push({ pref, size, loss, gen, ratio: isFinite(ratio) ? ratio : null, trials: T, delivered: vs.length, confirmed: cs.length, runs: rs });
      cells.push(`${vs.length}/${T} · ${f1(med(vs))} · ${f1(med(cs))} · ${f1(med(as))}`);
    }
    out(`| ${PNAME[pref]} | ${kib(size)} | ${Math.round(loss * 100)} % | ${cells.join(' | ')} |`);
  }
  json.rows = rows;
});

// ------------------------------------------------------------------ merge
if (SECTION === 'merge') {
  it('V8.1 merge', () => {
    const order = ['speed', 'versions', 'reverse', 'dead', 'checkpoint'];
    const md: string[] = [
      '# V8.1 benchmark results (simulation)',
      '',
      'Generated by `tests/benchmark-v81.bench.ts` (`npm run bench:v81`, one section per run, then `SECTION=merge`). Real V6 waveforms, real receiver engines; two-way runs are two simulated devices exchanging rendered audio. Channels are models. **No row is a physical measurement.** Failures are included. Percentages carry Wilson 95 % intervals. Interpretation: docs/V8.1.md.',
      '',
    ];
    const all: Record<string, unknown> = {};
    for (const s of order) {
      if (!existsSync(`${DIR}/${s}.md`)) continue;
      md.push(readFileSync(`${DIR}/${s}.md`, 'utf8'));
      all[s] = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8'));
    }
    writeFileSync('docs/benchmark-v81-results.md', md.join('\n'));
    writeFileSync('docs/benchmark-v81-results.json', JSON.stringify(all, null, 1));
  });
}

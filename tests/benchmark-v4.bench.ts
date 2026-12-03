/**
 * V4 benchmark (simulation only): what discovery, connection and session reuse cost and save.
 *
 *   npm run bench:v4                 → docs/benchmark-v4-results.{md,json}
 *   BENCH_QUICK=1 npm run bench:v4   smoke run
 *
 * Every number is simulated: real encoders/decoders and state machines exchanging rendered
 * audio (tests/meshSim.ts, tests/sim.ts); no speaker, microphone or room. Human think time
 * at consent prompts is NOT included (the simulated user accepts the moment a prompt
 * appears); on real devices add however long the person takes to tap Accept.
 *
 * "Direct" is the unchanged V3.2 Send/Receive path (no discovery, no connection), measured
 * on the same simulator defaults (15 ms output latency, same noise floor) as the V4 runs.
 */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import type { Preference } from '../src/protocol/adaptive/linkController';
import { randomBytes } from './helpers';
import { connectPair, Mesh, scan } from './meshSim';
import { finished, sessionPair } from './sim';

const QUICK = !!process.env.BENCH_QUICK;
const fmtB = (b: number) => (b >= 1048576 ? `${b / 1048576} MiB` : b >= 1024 ? `${b / 1024} KiB` : `${b} B`);
const fmtS = (s: number | null | undefined) => (s == null ? '—' : s < 10 ? `${s.toFixed(2)} s` : s < 100 ? `${s.toFixed(1)} s` : `${s.toFixed(0)} s`);
const terminal = ['complete', 'failed', 'cancelled', 'declined', 'skipped', 'interrupted'];

interface Row {
  scenario: string;
  bytes: number;
  preference: Preference;
  ok: boolean;
  /** Stage durations (s, simulated). */
  discoverySec?: number;
  connectSec?: number;
  offerSec?: number;
  transferSec?: number;
  /** Complete user-perceived workflow (s): everything from the first action to receiver confirmation. */
  totalSec: number;
  strategy?: string | null;
  cacheUsed?: boolean;
  note?: string;
}

async function direct(bytes: number, preference: Preference, seed: number): Promise<Row> {
  const p = await sessionPair({ bytes: randomBytes(bytes, seed), preference, timing: 'v3.2', compression: 'off' });
  p.sender.start();
  await p.sim.run(() => finished(p), 3600);
  const st = p.sender.snapshot();
  return { scenario: 'direct', bytes, preference, ok: st.state === 'complete', transferSec: (st.timing.confirmedMs ?? NaN) / 1000, totalSec: (st.timing.confirmedMs ?? NaN) / 1000, strategy: st.strategy };
}

/** Offer files a→b, accept immediately, wait until all settle. Returns offer and transfer stage times. */
async function sendBatch(mesh: Mesh, a: number, b: number, files: Uint8Array[], maxSec = 3600) {
  const A = mesh.node(a);
  const B = mesh.node(b);
  const t0 = mesh.seconds;
  const qids = await A.enqueue(files.map((bytes, k) => ({ name: `f${k}.bin`, mime: 'application/octet-stream', bytes })));
  const settled = () => qids.every((q) => terminal.includes(A.snapshot().queue.find((x) => x.qid === q)!.state));
  let offerSec = NaN;
  await mesh.run(() => {
    const o = B.snapshot().incomingOffer;
    if (o) {
      B.acceptOffer();
      if (isNaN(offerSec)) offerSec = mesh.seconds - t0;
    }
    return settled();
  }, maxSec);
  const items = qids.map((q) => A.snapshot().queue.find((x) => x.qid === q)!);
  return { items, offerSec, totalSec: mesh.seconds - t0, ok: items.every((i) => i.state === 'complete') };
}

async function connectedMesh(preference: Preference, reuseSession = true) {
  const mesh = new Mesh({ names: ['A', 'B'], node: { preference, reuseSession } });
  mesh.node(1).setDiscoverable(true);
  const t0 = mesh.seconds;
  await scan(mesh, 0);
  const discoverySec = mesh.seconds - t0;
  const t1 = mesh.seconds;
  await connectPair(mesh, 0, 1);
  const connectSec = mesh.seconds - t1;
  return { mesh, discoverySec, connectSec, ok: mesh.node(0).state === 'connected' };
}

it('V4 benchmark', async () => {
  const T0 = performance.now();
  const rows: Row[] = [];
  const sizes = QUICK ? [50, 1024] : [50, 100, 1024, 10240, 102400];
  const prefs: Preference[] = QUICK ? ['auto'] : ['speed', 'auto', 'reliability'];

  // 1. Direct vs first-in-session vs subsequent-in-session, per size and preference.
  for (const bytes of sizes) {
    for (const pref of bytes <= 1024 ? prefs : (['auto'] as Preference[])) {
      rows.push(await direct(bytes, pref, bytes + 1));
      const c = await connectedMesh(pref);
      const first = await sendBatch(c.mesh, 0, 1, [randomBytes(bytes, bytes + 2)]);
      rows.push({
        scenario: 'v4-first-after-discovery',
        bytes,
        preference: pref,
        ok: c.ok && first.ok,
        discoverySec: c.discoverySec,
        connectSec: c.connectSec,
        offerSec: first.offerSec,
        transferSec: (first.items[0].confirmedMs ?? NaN) / 1000,
        totalSec: c.discoverySec + c.connectSec + first.totalSec,
        strategy: first.items[0].strategy,
        cacheUsed: first.items[0].cacheUsed,
      });
      rows.push({
        scenario: 'v4-first-after-connection',
        bytes,
        preference: pref,
        ok: c.ok && first.ok,
        connectSec: c.connectSec,
        offerSec: first.offerSec,
        transferSec: (first.items[0].confirmedMs ?? NaN) / 1000,
        totalSec: c.connectSec + first.totalSec,
        strategy: first.items[0].strategy,
        note: 'target already discovered',
      });
      const next = await sendBatch(c.mesh, 0, 1, [randomBytes(bytes, bytes + 3)]);
      rows.push({
        scenario: 'v4-subsequent-in-session',
        bytes,
        preference: pref,
        ok: next.ok,
        offerSec: next.offerSec,
        transferSec: (next.items[0].confirmedMs ?? NaN) / 1000,
        totalSec: next.totalSec,
        strategy: next.items[0].strategy,
        cacheUsed: next.items[0].cacheUsed,
      });
      console.log(`[bench:v4] ${fmtB(bytes)} ${pref} done, ${((performance.now() - T0) / 1000).toFixed(0)} s`);
    }
  }

  // 2. Ten consecutive 100-byte files.
  const ten = Array.from({ length: 10 }, (_, k) => randomBytes(100, 500 + k));
  {
    // a) Direct, ten separate V3.2 transfers (no discovery/connection; each its own V3 session).
    let total = 0;
    let ok = true;
    for (let k = 0; k < 10; k++) {
      const r = await direct(100, 'auto', 500 + k);
      total += r.totalSec + 0.5; // 0.5 s between transfers (the user picks the next file instantly)
      ok &&= r.ok;
    }
    rows.push({ scenario: '10x100B-direct', bytes: 1000, preference: 'auto', ok, totalSec: total, note: '10 direct transfers + 0.5 s between them' });
  }
  {
    // b) Separate V4 sessions: connect, send one file, disconnect — ten times (target discovered once).
    const mesh = new Mesh({ names: ['A', 'B'] });
    mesh.node(1).setDiscoverable(true);
    const t0 = mesh.seconds;
    await scan(mesh, 0);
    let ok = true;
    for (let k = 0; k < 10; k++) {
      // The target's temporary id rotates after each session: rescan only when needed.
      if (!mesh.node(0).registry.get(mesh.node(1).id)) await scan(mesh, 0);
      await connectPair(mesh, 0, 1);
      const r = await sendBatch(mesh, 0, 1, [ten[k]]);
      ok &&= r.ok;
      mesh.node(0).disconnect();
      await mesh.run(() => mesh.node(1).state === 'disconnected', 10);
    }
    rows.push({ scenario: '10x100B-separate-sessions', bytes: 1000, preference: 'auto', ok, totalSec: mesh.seconds - t0, note: 'discover + (connect, send, disconnect) ×10; ids rotate per session, so the target is rescanned' });
  }
  for (const reuse of [true, false]) {
    // c) One persistent session, all ten files queued (two offers of ≤ 8 files).
    const c = await connectedMesh('auto', reuse);
    const r = await sendBatch(c.mesh, 0, 1, ten);
    rows.push({
      scenario: reuse ? '10x100B-one-session' : '10x100B-one-session-no-cache',
      bytes: 1000,
      preference: 'auto',
      ok: c.ok && r.ok,
      discoverySec: c.discoverySec,
      connectSec: c.connectSec,
      transferSec: r.totalSec,
      totalSec: c.discoverySec + c.connectSec + r.totalSec,
      note: `${r.items.filter((i) => i.cacheUsed).length}/10 files started from the session cache`,
    });
  }

  // 3. Bidirectional sequential transfers (1 KiB each way) in one session.
  {
    const c = await connectedMesh('auto');
    const ab = await sendBatch(c.mesh, 0, 1, [randomBytes(1024, 31)]);
    const ba = await sendBatch(c.mesh, 1, 0, [randomBytes(1024, 32)]);
    rows.push({ scenario: 'bidirectional-1KiB-each-way', bytes: 2048, preference: 'auto', ok: ab.ok && ba.ok, discoverySec: c.discoverySec, connectSec: c.connectSec, transferSec: ab.totalSec + ba.totalSec, totalSec: c.discoverySec + c.connectSec + ab.totalSec + ba.totalSec });
  }

  // 4. Recovery after a temporary interruption (60 kB, 15 s of silence both ways mid-transfer).
  if (!QUICK) {
    for (const outage of [0, 15]) {
      let muteFrom = Infinity;
      const mute = (x: Float32Array, t0: number) => x.map((v, i) => (t0 + i / 48000 >= muteFrom && t0 + i / 48000 < muteFrom + outage ? 0 : v));
      const mesh = new Mesh({ names: ['A', 'B'], channel: () => mute, node: { maxPollRetries: 1 } });
      mesh.node(1).setDiscoverable(true);
      await scan(mesh, 0);
      await connectPair(mesh, 0, 1);
      const t0 = mesh.seconds;
      const qids = await mesh.node(0).enqueue([{ name: 'r.bin', mime: '', bytes: randomBytes(60000, 41) }]);
      await mesh.run(() => {
        const o = mesh.node(1).snapshot().incomingOffer;
        if (o) mesh.node(1).acceptOffer();
        const q = mesh.node(0).snapshot().queue.find((x) => x.qid === qids[0])!;
        if (q.acked > 0 && muteFrom === Infinity) muteFrom = mesh.seconds + 0.5;
        // 'interrupted' is where session recovery starts, not an end state here.
        return ['complete', 'failed', 'cancelled'].includes(q.state);
      }, 600);
      const q = mesh.node(0).snapshot().queue[0];
      const m = mesh.node(0).metrics;
      rows.push({
        scenario: outage ? 'recovery-15s-outage-60kB' : 'reference-no-outage-60kB',
        bytes: 60000,
        preference: 'auto',
        ok: q.state === 'complete',
        transferSec: mesh.seconds - t0,
        totalSec: mesh.seconds - t0,
        note: outage ? `session checks: reconnections ${m.reconnectDurationsMs.map((x) => (x / 1000).toFixed(1) + ' s').join(', ') || 'none'}; then V3 resume` : 'same file, no outage',
      });
    }
  }

  // ------------------------------------------------------------------ report
  let commit = 'unknown';
  try {
    commit = execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    /* not a git checkout */
  }
  const date = new Date().toISOString().slice(0, 10);
  const out: string[] = [];
  out.push('# V4 benchmark — discovery, connection and session reuse (simulation only)', '');
  out.push(`Generated by \`npm run bench:v4\` on ${date} at commit ${commit} (Node ${process.version})${QUICK ? ' — QUICK smoke run' : ''}.`, '');
  out.push('**Every number is simulated** (rendered audio through channel models, perfect room unless stated). **Physical V4 validation is pending**, as is physical validation of V3.2. Human think time at consent prompts is excluded: the simulated user accepts instantly. Times are receiver-confirmed (the sender decoded the receiver’s SHA-256 confirmation).', '');
  out.push('Columns: discovery = scan until the device list is final; connect = request → session established (both sides); offer = OFFER sent → offer visible on the receiver (accept is instant here); transfer = the V3 session of the file(s) up to receiver confirmation; total = the complete user-perceived workflow of the row, connection overhead included.', '');
  out.push('## 1. Direct vs connected transfers (single file)', '');
  out.push('| Size | Preference | Direct (V3.2 path) | V4 first transfer after discovery: total (discovery + connect + offer→confirmed) | V4 first transfer after connection: total | V4 subsequent transfer in session: total (strategy, cache) |', '|---|---|---|---|---|---|');
  for (const bytes of sizes)
    for (const pref of bytes <= 1024 ? prefs : (['auto'] as Preference[])) {
      const g = (s: string) => rows.find((r) => r.scenario === s && r.bytes === bytes && r.preference === pref)!;
      const d = g('direct');
      const f = g('v4-first-after-discovery');
      const fc = g('v4-first-after-connection');
      const n = g('v4-subsequent-in-session');
      const okS = (r: Row, s: string) => (r.ok ? s : `**failed** ${s}`);
      out.push(
        `| ${fmtB(bytes)} | ${pref} | ${okS(d, `${fmtS(d.totalSec)} [${d.strategy}]`)} | ${okS(f, `${fmtS(f.totalSec)} (${fmtS(f.discoverySec)} + ${fmtS(f.connectSec)} + ${fmtS(f.totalSec - f.discoverySec! - f.connectSec!)}) [${f.strategy}]`)} | ${okS(fc, fmtS(fc.totalSec))} | ${okS(n, `${fmtS(n.totalSec)} [${n.strategy}${n.cacheUsed ? ', cached config' : ''}]`)} |`,
      );
    }
  out.push('');
  out.push('## 2. Ten consecutive 100-byte files', '');
  out.push('| Scenario | Total | Notes |', '|---|---|---|');
  for (const s of ['10x100B-direct', '10x100B-separate-sessions', '10x100B-one-session', '10x100B-one-session-no-cache']) {
    const r = rows.find((x) => x.scenario === s);
    if (r) out.push(`| ${s} | ${r.ok ? '' : '**failed** '}${fmtS(r.totalSec)} | ${r.note ?? ''}${r.discoverySec != null ? ` (discovery ${fmtS(r.discoverySec)}, connect ${fmtS(r.connectSec)}, files ${fmtS(r.transferSec)})` : ''} |`);
  }
  out.push('');
  out.push('## 3. Bidirectional and recovery', '');
  out.push('| Scenario | Total | Stages / notes |', '|---|---|---|');
  for (const r of rows.filter((x) => x.scenario.startsWith('bidirectional') || x.scenario.startsWith('recovery') || x.scenario.startsWith('reference')))
    out.push(`| ${r.scenario} | ${r.ok ? '' : '**failed** '}${fmtS(r.totalSec)} | ${r.discoverySec != null ? `discovery ${fmtS(r.discoverySec)}, connect ${fmtS(r.connectSec)}, transfers ${fmtS(r.transferSec)}` : ''}${r.note ?? ''} |`);
  out.push('');
  out.push(`Benchmark wall time: ${((performance.now() - T0) / 1000).toFixed(0)} s. Raw rows: docs/benchmark-v4-results${QUICK ? '-quick' : ''}.json.`, '');
  const base = `docs/benchmark-v4-results${QUICK ? '-quick' : ''}`;
  writeFileSync(`${base}.md`, out.join('\n'));
  writeFileSync(`${base}.json`, JSON.stringify({ generated: date, commit, node: process.version, quick: QUICK, simulated: true, humanThinkTimeIncluded: false, rows }, null, 1));
  console.log(out.join('\n'));
}, 4 * 3600 * 1000);

/**
 * Permanent cross-version comparison benchmark (simulation only).
 *
 *   npm run bench:compare            full matrix  → docs/benchmark-compare-results.{md,json}
 *   BENCH_QUICK=1 npm run bench:compare   smoke run (few sizes/channels, 1 trial)
 *
 * Results are also summarised into src/bench/compare-summary.json, which the app shows in
 * Advanced engineering settings (labelled as simulated). Every future version must be
 * added to IMPLEMENTATIONS (tests/bench/harness.ts) and compared before it is called stable
 * (docs/TESTING.md "Regression policy").
 */
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { channels, IMPLEMENTATIONS, runOne, summarize, type Cell, type Impl, type RunRecord } from './bench/harness';

const QUICK = !!process.env.BENCH_QUICK;
/** BENCH_PLAN=v32: focused V3.2 regression matrix → docs/benchmark-v32-results.{md,json}. */
const PLAN = process.env.BENCH_PLAN ?? 'full';
const ALL_SIZES = [1, 10, 50, 100, 256, 512, 1024, 5120, 10240, 25600, 51200, 102400, 256000, 512000, 1048576];
const fmtB = (b: number) => (b >= 1048576 ? `${b / 1048576} MiB` : b >= 1024 ? `${b / 1024} KiB` : `${b} B`);
const fmtS = (s: number | null | undefined) => (s == null ? '—' : s < 10 ? `${s.toFixed(2)} s` : s < 100 ? `${s.toFixed(1)} s` : `${s.toFixed(0)} s`);
const fmtR = (b: number | null | undefined) => (b == null ? '—' : b >= 1000 ? `${(b / 1000).toFixed(1)} kbit/s` : `${b.toFixed(0)} bit/s`);
const impl = (id: string) => IMPLEMENTATIONS.find((i) => i.id === id)!;

interface Job {
  impl: Impl;
  channel: string;
  bytes: number;
  trials: number;
}

function plan(): Job[] {
  const jobs: Job[] = [];
  const add = (ids: string[], chs: string[], sizes: number[], trials: (b: number) => number) => {
    for (const id of ids) for (const c of chs) for (const b of sizes) jobs.push({ impl: impl(id), channel: c, bytes: b, trials: trials(b) });
  };
  if (PLAN === 'v32') {
    // V3.2 regression focus: the 50-byte case first, then the sizes of the V3.2 brief.
    const ids = ['v1', 'v2-qpsk', 'v2-16qam', 'v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.2-speed', 'v3.2-auto', 'v3.2-reliability'];
    add(ids, ['loopback'], [50, 100, 1024], () => 3);
    add(ids.filter((i) => i !== 'v1'), ['loopback'], [10240, 102400], (b) => (b <= 10240 ? 3 : 2));
    add(ids.filter((i) => i !== 'v1'), ['loopback'], [512000, 1048576], () => 1);
    add(ids.filter((i) => i !== 'v1'), ['revofdm', 'noise', 'multipath', 'interrupt', 'weakrev'], [50, 1024, 10240], () => 3);
    return jobs;
  }
  if (QUICK) {
    add(IMPLEMENTATIONS.map((i) => i.id), ['loopback'], [50, 10240], () => 1);
    return jobs;
  }
  // A. Size sweep, perfect loopback: every implementation, every size.
  add(IMPLEMENTATIONS.map((i) => i.id), ['loopback'], ALL_SIZES, (b) => (b <= 10240 ? 3 : b <= 102400 ? 2 : 1));
  // B. Channel sweep at three representative sizes.
  const chans = ['noise', 'freqsel', 'multipath', 'clock', 'interrupt', 'weakrev', 'changing'];
  add(['v1'], chans, [100], () => 3);
  add(['v2-qpsk', 'v2-16qam', 'v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.1-reliability'], chans, [100, 10240], () => 3);
  add(['v3.1-fast', 'v3.1-light', 'v3.1-full'], chans, [10240], () => 2);
  add(['v2-qpsk', 'v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.1-reliability'], chans, [102400], () => 2);
  return jobs;
}

function table(cells: Cell[], ids: string[], chan: string, sizes: number[], pick: (c: Cell) => string): string[] {
  const out = ['| Size | ' + ids.map((i) => impl(i).label).join(' | ') + ' |', '|---|' + ids.map(() => '---').join('|') + '|'];
  for (const b of sizes) {
    const row = ids.map((id) => {
      const c = cells.find((x) => x.impl === id && x.channel === chan && x.bytes === b);
      if (!c) return '';
      if (c.skipped) return 'skipped';
      return pick(c);
    });
    if (row.every((x) => x === '')) continue;
    out.push(`| ${fmtB(b)} | ${row.join(' | ')} |`);
  }
  return out;
}

const verifiedCell = (c: Cell) =>
  c.completed === 0 ? `**failed** (0/${c.trials})` : `${fmtS(c.medianVerifiedSec)}${c.trials > 1 ? ` (${fmtS(c.minVerifiedSec)}–${fmtS(c.maxVerifiedSec)})` : ''}${c.completed < c.trials ? ` ${c.completed}/${c.trials}` : ''}`;

it('cross-version comparison benchmark', async () => {
  const T0 = performance.now();
  const runs: RunRecord[] = [];
  const jobs = plan();
  let done = 0;
  for (const j of jobs) {
    for (let t = 0; t < j.trials; t++) {
      const ch = channels(t + 1).find((c) => c.id === j.channel)!;
      const r = await runOne(j.impl, ch, j.bytes, t);
      runs.push(r);
      if (r.skipped) break; // same reason for every trial
    }
    done++;
    if (done % 10 === 0) console.log(`[bench] ${done}/${jobs.length} cells, ${((performance.now() - T0) / 1000).toFixed(0)} s`);
  }
  const cells = summarize(runs);
  let commit = 'unknown';
  try {
    commit = execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    /* not a git checkout */
  }
  const date = new Date().toISOString().slice(0, 10);
  const header = { generated: date, commit, node: process.version, quick: QUICK, simulated: true };
  const out: string[] = [];
  out.push('# Cross-version comparison benchmark (simulation only)', '');
  out.push(`Generated by \`npm run bench:compare\` on ${date} at commit ${commit} (Node ${process.version})${QUICK ? ' — QUICK smoke run' : ''}.`);
  out.push('**Every number is simulated**: real encoders, decoders and session state machines exchanging rendered audio through channel models; no speaker, microphone or room is involved. Physical results are recorded separately (docs/TESTING.md).', '');
  out.push('**Milestones are never mixed.** *Receiver-verified* = the receiver reconstructed the file and the SHA-256 matched (available for every version, used for ranking). *Sender-confirmed* = the sender decoded the receiver\'s acoustic confirmation (V3+ only; V1/V2 one-way have no such milestone). *Sender playback* = the sender finished playing its last data. Times start when the sender starts transmitting (file preparation is excluded; it is < 10 ms below 100 KiB in Node).', '');
  out.push('Cells: median receiver-verified time (min–max over trials), followed by completed/trials when not all trials completed. V1/V2 one-way runs are a single pass with no feedback: a lost packet means failure (the user would have to notice and repeat manually). Session runs include connection, calibration, feedback, turnarounds and retransmissions. Sessions use 40 ms output latency per transmission.', '');
  const sizes = QUICK ? [50, 10240] : PLAN === 'v32' ? [50, 100, 1024, 10240, 102400, 512000, 1048576] : ALL_SIZES;
  const mainIds = PLAN === 'v32' ? ['v1', 'v2-qpsk', 'v2-16qam', 'v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.2-speed', 'v3.2-auto', 'v3.2-reliability'] : ['v1', 'v2-qpsk', 'v2-16qam', 'v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.1-reliability'];
  const internal = PLAN === 'v32' ? [] : ['v3.1-fast', 'v3.1-light', 'v3.1-full'];
  out.push('## A. Perfect digital loopback — receiver-verified time', '');
  out.push(...table(cells, mainIds, 'loopback', sizes, verifiedCell), '');
  out.push('### A2. Sender-confirmed time (V3+) and V3.1 internal paths', '');
  out.push(...table(cells, PLAN === 'v32' ? mainIds.filter((i) => i.startsWith('v3')) : ['v3.0', 'v3.1-speed', 'v3.1-auto', 'v3.1-reliability', ...internal], 'loopback', sizes, (c) => (c.completed ? `${fmtS(c.medianConfirmedSec)}${c.strategy ? ` [${c.strategy}]` : ''}` : `**failed** (0/${c.trials})`)), '');
  out.push('### A3. Verified original-file goodput', '');
  out.push(...table(cells, [...mainIds, ...internal], 'loopback', sizes, (c) => fmtR(c.medianGoodputBps)), '');
  for (const ch of channels(1).filter((c) => c.id !== 'loopback')) {
    const has = cells.some((c) => c.channel === ch.id);
    if (!has) continue;
    out.push(`## B. ${ch.label} — receiver-verified time`, '');
    out.push(...table(cells, [...mainIds, ...internal], ch.id, PLAN === 'v32' ? [50, 1024, 10240] : [100, 10240, 102400], verifiedCell), '');
    if (PLAN === 'v32') {
      out.push(`Sender-confirmed (${ch.id}):`, '');
      out.push(...table(cells, mainIds.filter((i) => i.startsWith('v3')), ch.id, [50, 1024, 10240], (c) => (c.completed ? `${fmtS(c.medianConfirmedSec)}${c.strategy ? ` [${c.strategy}]` : ''}` : `**failed** (0/${c.trials})`)), '');
    }
  }
  // Best implementation per size/channel (receiver-verified, completed in every trial).
  out.push('## C. Fastest implementation per size and channel (receiver-verified, must complete every trial)', '');
  out.push('| Channel | Size | Fastest | Median | Runner-up |', '|---|---|---|---|---|');
  const chIds = [...new Set(cells.map((c) => c.channel))];
  for (const ch of chIds) {
    for (const b of sizes) {
      const cand = cells.filter((c) => c.channel === ch && c.bytes === b && !c.skipped && c.trials > 0 && c.completed === c.trials && !internal.includes(c.impl)).sort((x, y) => x.medianVerifiedSec! - y.medianVerifiedSec!);
      if (!cand.length) continue;
      out.push(`| ${ch} | ${fmtB(b)} | ${impl(cand[0].impl).label} | ${fmtS(cand[0].medianVerifiedSec)} | ${cand[1] ? `${impl(cand[1].impl).label} ${fmtS(cand[1].medianVerifiedSec)}` : '—'} |`);
    }
  }
  out.push('');
  // Timing breakdown (trial 0) for representative sizes on loopback.
  out.push('## D. Timing breakdown (loopback, trial 1)', '');
  out.push('| Implementation | Size | Strategy | First audio | Setup | Handshake air | Probe air | Data air | Retx air | Sender control air | Receiver reply air | Waiting | Playback done | Receiver verified | Sender confirmed | Overhead | Config |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const b of QUICK ? [50, 10240] : PLAN === 'v32' ? [50, 1024] : [50, 1024, 10240, 102400]) {
    for (const id of [...mainIds, ...internal]) {
      const r = runs.find((x) => x.impl === id && x.channel === 'loopback' && x.bytes === b && x.trial === 0);
      if (!r || r.skipped) continue;
      out.push(`| ${impl(id).label} | ${fmtB(b)} | ${r.strategy ?? '—'}${r.escalated ? ' (escalated)' : ''} | ${fmtS(r.firstAudioSec)} | ${fmtS(r.setupSec)} | ${fmtS(r.handshakeTxSec)} | ${fmtS(r.probeTxSec)} | ${fmtS(r.dataTxSec)} | ${fmtS(r.retxTxSec)} | ${fmtS(r.controlTxSec)} | ${fmtS(r.replyTxSec)} | ${fmtS(r.waitSec)} | ${fmtS(r.senderPlaybackSec)} | ${fmtS(r.receiverVerifiedSec)} | ${fmtS(r.senderConfirmedSec)} | ${r.overheadPct != null ? `${r.overheadPct.toFixed(0)}%` : '—'} | ${r.config ?? '—'} |`);
    }
  }
  out.push('');
  const base = PLAN === 'v32' ? 'docs/benchmark-v32-results' : `docs/benchmark-compare-results${QUICK ? '-quick' : ''}`;
  const total = runs.filter((r) => !r.skipped);
  out.push(`Runs: ${total.length} (${total.filter((r) => r.completed).length} completed), skipped cells: ${cells.filter((c) => c.skipped).length}. Benchmark wall time: ${((performance.now() - T0) / 1000).toFixed(0)} s. Raw per-run data (every metric, every trial, failures included): ${base}.json.`, '');
  writeFileSync(`${base}.md`, out.join('\n'));
  writeFileSync(`${base}.json`, JSON.stringify({ ...header, implementations: IMPLEMENTATIONS, channels: channels(1).map((c) => ({ id: c.id, label: c.label })), runs }, null, 1));
  if (PLAN === 'v32') {
    // Merge into the bundled summary (the in-app table): replace matching cells, keep the rest.
    const prev = JSON.parse(readFileSync('src/bench/compare-summary.json', 'utf8')) as { cells: Cell[] } & Record<string, unknown>;
    const key = (c: Cell) => `${c.impl}|${c.channel}|${c.bytes}`;
    const fresh = new Set(cells.map(key));
    writeFileSync(
      'src/bench/compare-summary.json',
      JSON.stringify({ ...header, implementations: IMPLEMENTATIONS.map((i) => ({ id: i.id, label: i.label })), channels: channels(1).map((c) => ({ id: c.id, label: c.label })), cells: [...prev.cells.filter((c) => !fresh.has(key(c))), ...cells] }, null, 0),
    );
  }
  if (!QUICK && PLAN !== 'v32') {
    mkdirSync('src/bench', { recursive: true });
    writeFileSync(
      'src/bench/compare-summary.json',
      JSON.stringify({ ...header, implementations: IMPLEMENTATIONS.map((i) => ({ id: i.id, label: i.label })), channels: channels(1).map((c) => ({ id: c.id, label: c.label })), cells }, null, 0),
    );
  }
  console.log(out.join('\n'));
}, 4 * 3600 * 1000);

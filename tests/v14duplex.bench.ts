/**
 * V14 full-duplex feasibility. WAVEFORM SIMULATION: a device receives a remote transfer on channel A
 * (17.5–19 kHz) while its own speaker plays a transfer on channel B (19–20 kHz). Its own signal
 * reaches its microphone `SIR` dB louder than the remote one (a few centimetres vs a metre or more).
 *
 * Variables:
 *   - speaker nonlinearity: none, mild (tanh drive ≈ 1 % THD), strong (≈ 5 % THD); odd-order
 *     products of the B band land in A (2·f1 − f2 lies 1 kHz below the B band);
 *   - cancellation: none, or subtraction of the KNOWN local waveform with a least-squares gain
 *     (what an echo canceller with a perfect delay estimate could do; it removes only the linear part).
 * The receiver listens to channel A only. Not a physical result: real devices add automatic gain
 * control, OS echo cancellation, acoustic coupling inside the case and clock offsets.
 */
import { it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getQ6Profile, Q6_BANDS } from '../src/modem/quiet6/params';
import { renderQ6ToSamples, Q6_RENDER } from '../src/modem/quiet6/plan';
import { concatF32, gaussian, randomBytes, silence } from './helpers';
import { decodeQuiet, q6Plan } from './q6pipeline';
import { mulberry32 } from '../src/utils/hash';

const SR = 48000;
const rmsOf = (x: Float32Array) => { let p = 0, n = 0; for (const v of x) if (v !== 0) { p += v * v; n++; } return Math.sqrt(p / Math.max(1, n)); };

it('V14 full-duplex feasibility (waveform simulation)', async () => {
  const compat = Q6_BANDS.find((b) => b.key === 'compat')!;
  const remoteProfile = getQ6Profile('q6-compat')!;
  const ownProfile = getQ6Profile('q6-high')!;
  const sirs = [0, 10, 20, 30, 40];
  const drives: Array<{ key: string; k: number }> = [{ key: 'linear', k: 0 }, { key: 'mild', k: 0.6 }, { key: 'strong', k: 1.6 }];
  const seeds = 4;
  const rows: Array<Record<string, unknown>> = [];
  for (const drive of drives) for (const cancel of [false, true]) for (const sir of sirs) {
    let ok = 0;
    for (let s = 0; s < seeds; s++) {
      const data = randomBytes(300, 500 + s);
      const rp = await q6Plan(data, remoteProfile, 'r.bin', 0x4000 + s);
      const remote = concatF32([silence(0.3, SR), renderQ6ToSamples(rp, rp.bursts(), SR, 0.35, Q6_RENDER), silence(0.5, SR)]);
      const op = await q6Plan(randomBytes(4000, 900 + s), ownProfile, 'o.bin', 0x5000 + s);
      const ownClean = renderQ6ToSamples(op, op.bursts(), SR, 0.35, Q6_RENDER).subarray(0, remote.length);
      // Speaker: soft saturation tanh(k·x)/k (k = 0: linear).
      const ownSpk = new Float32Array(remote.length);
      for (let i = 0; i < ownClean.length; i++) ownSpk[i] = drive.k ? Math.tanh(drive.k * ownClean[i] / 0.35) * 0.35 / drive.k : ownClean[i];
      const rRemote = rmsOf(remote) * 0.1; // remote at the microphone
      const g = (rRemote * 10 ** (sir / 20)) / Math.max(1e-9, rmsOf(ownSpk));
      const r = mulberry32(77 + s);
      const mic = new Float32Array(remote.length);
      for (let i = 0; i < mic.length; i++) mic[i] = remote[i] * 0.1 + g * ownSpk[i] + 0.0004 * gaussian(r);
      if (cancel) {
        // Least-squares gain of the known (clean, linear) local waveform; subtract it.
        let num = 0, den = 0;
        for (let i = 0; i < ownClean.length; i++) { num += mic[i] * ownClean[i]; den += ownClean[i] * ownClean[i]; }
        const gh = den ? num / den : 0;
        for (let i = 0; i < ownClean.length; i++) mic[i] -= gh * ownClean[i];
      }
      for (let i = 0; i < mic.length; i++) mic[i] = Math.max(-1, Math.min(1, mic[i]));
      const d = await decodeQuiet(mic, SR, 0x51600000 | rp.info.tid, data, { pre: 0.3, bands: [compat] });
      if (d.completed) ok++;
    }
    rows.push({ speaker: drive.key, cancellation: cancel, sirDb: sir, ok, of: seeds });
  }
  mkdirSync('docs/bench-v9', { recursive: true });
  writeFileSync('docs/bench-v9/v14-duplex.json', JSON.stringify({ generated: new Date().toISOString(), rows }, null, 2) + '\n');
  const md = ['# V14 full-duplex feasibility (waveform simulation)', '', `Generated ${new Date().toISOString().slice(0, 10)} by \`tests/v14duplex.bench.ts\`. A device receives a 300-byte transfer on channel A (17.5–19 kHz) while its own speaker plays on channel B (19–20 kHz). SIR = how much louder its own signal is at its own microphone than the remote one. ${seeds} trials per cell; the receiver listens to channel A only. Not a physical result.`, ''];
  md.push(`| Speaker | Cancellation | ${sirs.map((x) => `SIR ${x} dB`).join(' | ')} |`, `|---|---|${sirs.map(() => '---:').join('|')}|`);
  for (const drive of drives) for (const cancel of [false, true]) {
    md.push(`| ${drive.key} | ${cancel ? 'known-waveform subtraction' : 'none'} | ${sirs.map((x) => { const r = rows.find((y) => y.speaker === drive.key && y.cancellation === cancel && y.sirDb === x)!; return `${r.ok}/${seeds}`; }).join(' | ')} |`);
  }
  writeFileSync('docs/bench-v9/v14-duplex.md', md.join('\n') + '\n');
}, 3_600_000);

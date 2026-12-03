/**
 * V6 Phase 1: diagnosis of V5 quiet-receiver failures under environmental sound.
 *
 *   npx vitest run --config vitest.bench.config.ts tests/v6-diagnosis.bench.ts
 *   → docs/v6-diagnosis.md
 *
 * Genuine V5 waveforms (Robust preset, 50-byte file) are mixed with synthetic
 * environmental sound (tests/envNoise.ts) at stated interference-to-signal ratios,
 * through a microphone model (noise floor, clipping at full scale), and decoded by the
 * unmodified V5 receiver. Each trial is classified by the stage at which it failed.
 * The same audio is then decoded after an ideal-ish high-pass (8th-order Butterworth at
 * 16 kHz) to test whether out-of-band energy is the cause. Simulation only.
 */
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { createTransmitter } from '../src/modem/transmitter';
import { presetProfile, QUIET_PRESETS, QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { quietRenderOptions } from '../src/settings';
import { ReceiverEngine } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { bytesEqual } from '../src/utils/bytes';
import { concatF32, randomBytes, silence } from './helpers';
import { highpass, mix, noise, NOISE_LABELS, rms, type NoiseKind } from './envNoise';
import { LIMIT, makePlan } from './pipeline';

const SR = 48000;
const SIGNAL_RMS = 0.01; // modem at the microphone ≈ −40 dBFS (assumed; physical level unknown)
const FLOOR = 0.0003; // microphone self-noise ≈ −70 dBFS

const highpass16k = (x: Float32Array) => highpass(x, 16000, SR);

interface Outcome { stage: 'verified' | 'not detected' | 'header failed' | 'body corrupt' | 'incomplete'; preambles: number; ok: number; bad: number; abandoned: number }

async function decodeV5(sig: Float32Array, transferId: number, data: Uint8Array, framesSent: number): Promise<Outcome> {
  const e = new ReceiverEngine({ profiles: QUIET_PROFILES, sampleRate: SR, maxFileSize: LIMIT });
  for (let o = 0; o < sig.length; o += 4096) e.push(sig.subarray(o, o + 4096));
  await e.idle();
  const f = e.snapshot().frames;
  const file = e.receiver.getFile(transferId)?.file;
  const verified = !!file && bytesEqual(file, data);
  let stage: Outcome['stage'] = 'verified';
  if (!verified) {
    if (f.preambles === 0) stage = 'not detected';
    else if (f.valid === 0 && f.abandoned > 0 && f.corrupt === 0) stage = 'header failed';
    else if (f.corrupt > 0) stage = 'body corrupt';
    else stage = 'incomplete';
  }
  void framesSent;
  return { stage, preambles: f.preambles, ok: f.valid, bad: f.corrupt, abandoned: f.abandoned };
}

it('V6 diagnosis of V5 under environmental sound', async () => {
  const p = QUIET_PRESETS[0];
  const profile = presetProfile(p);
  const lines: string[] = [];
  const kinds: NoiseKind[] = ['speech', 'babble', 'cafe', 'music', 'keyboard', 'fan', 'machinery', 'traffic', 'impulses', 'white', 'tone'];
  const levels = [0, 10, 20, 30, 40];
  const TRIALS = 3;
  const table: Array<{ kind: NoiseKind; inr: number; raw: Outcome[]; hp: Outcome[] }> = [];

  // Leakage check: how much of each sound lands in the quiet band at all?
  const leak: string[] = [];
  for (const k of kinds) {
    const n = noise(k, 4, SR, 3);
    const hp = highpass16k(n);
    leak.push(`| ${NOISE_LABELS[k]} | ${(20 * Math.log10(rms(hp) / rms(n) + 1e-12)).toFixed(1)} dB |`);
  }

  for (const kind of kinds) for (const inr of levels) {
    const raw: Outcome[] = [];
    const hp: Outcome[] = [];
    for (let t = 0; t < TRIALS; t++) {
      const data = randomBytes(50, 500 + t);
      const plan = await makePlan(data, profile, p.config.packetSize, 'test-50.txt');
      const clean = renderToSamples(plan, plan.sequence(), createTransmitter(profile, SR, 0.35), quietRenderOptions(p.config, 0.35));
      const sig = concatF32([silence(0.5, SR), clean, silence(0.5, SR)]);
      const g = SIGNAL_RMS / rms(clean);
      for (let i = 0; i < sig.length; i++) sig[i] *= g;
      const intf = noise(kind, sig.length / SR, SR, 11 + t * 7);
      const mic = mix(sig, intf, inr, SIGNAL_RMS, SR, { floor: FLOOR, seed: t });
      for (let i = 0; i < mic.length; i++) mic[i] = Math.max(-1, Math.min(1, mic[i])); // ADC clipping
      const frames = plan.sequence().length;
      raw.push(await decodeV5(mic, plan.transferId, data, frames));
      hp.push(await decodeV5(highpass16k(mic), plan.transferId, data, frames));
    }
    table.push({ kind, inr, raw, hp });
    console.log(`DIAG ${kind} +${inr} dB raw=${raw.map((o) => o.stage).join(',')} hp=${hp.map((o) => o.stage).join(',')}`);
  }

  const fmt = (os: Outcome[]) => {
    const ok = os.filter((o) => o.stage === 'verified').length;
    if (ok === os.length) return `${ok}/${os.length} ✓`;
    const stages = [...new Set(os.filter((o) => o.stage !== 'verified').map((o) => o.stage))].join(', ');
    return `**${ok}/${os.length}** (${stages}; preambles ${os.map((o) => o.preambles).join('/')} of 3)`;
  };
  lines.push('# V6 diagnosis — V5 quiet receiver under environmental sound (simulation)', '');
  lines.push(`Generated by \`tests/v6-diagnosis.bench.ts\`. V5 Robust (18.5–20 kHz, 4-FSK 100 baud), 50-byte file (3 frames: META, DATA, END). Modem at the microphone RMS ${SIGNAL_RMS} (≈ −40 dBFS, an assumption), microphone floor RMS ${FLOOR}, ADC clipping at full scale. Interference level is RMS relative to the modem signal. ${TRIALS} trials (seeds) per cell. Synthetic sounds (tests/envNoise.ts), not recordings.`, '');
  lines.push('## Energy of each synthetic sound above 16 kHz (relative to its total)', '', '| Sound | Above 16 kHz |', '|---|---|', ...leak, '');
  lines.push('## Unmodified V5 receiver vs the same audio high-passed at 16 kHz', '');
  lines.push(`| Sound | ${levels.map((l) => `+${l} dB raw | +${l} dB HP`).join(' | ')} |`);
  lines.push(`|---|${levels.map(() => '---|---').join('|')}|`);
  for (const kind of kinds) {
    lines.push(`| ${NOISE_LABELS[kind]} | ${levels.map((l) => { const r = table.find((x) => x.kind === kind && x.inr === l)!; return `${fmt(r.raw)} | ${fmt(r.hp)}`; }).join(' | ')} |`);
  }
  writeFileSync('docs/v6-diagnosis.md', lines.join('\n') + '\n');
}, 3_600_000);

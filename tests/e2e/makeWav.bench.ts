/**
 * Generates fake-microphone WAV inputs for the browser end-to-end receive test (tools/rx-e2e.mjs):
 * real modem waveforms (V6 file transfer as the Home sender renders it, and a genuine APP HELLO),
 * attenuated, with a noise floor. Output: test-results/e2e/*.wav (+ .json with the expected values).
 */
import { it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getQ6Profile } from '../../src/modem/quiet6/params';
import { renderQ6ToSamples, Q6_RENDER } from '../../src/modem/quiet6/plan';
import { encodeWav } from '../../src/audio/wav';
import { renderApp } from '../../src/platform/air';
import { AppKind } from '../../src/platform/appFrame';
import { encodeHello, encodeProbe, HelloOp } from '../../src/platform/payloads';
import { concatF32, gaussian, randomBytes, silence } from '../helpers';
import { q6Plan } from '../q6pipeline';
import { mulberry32 } from '../../src/utils/hash';
import { createHash } from 'node:crypto';
import { Q6Plan } from '../../src/modem/quiet6/plan';
import { V71_PROTECTION } from '../../src/v71/strategy';
import { renderToneSweep, sweepTones } from '../../src/diag/toneSweep';
import { diagFileBytes, diagFileName, phaseConditions } from '../../src/diag/transmitTest';
import { PHONE, playFrame, QUIET_ONLY } from '../diagSim';

const SR = 48000;
it('writes e2e fake-microphone WAVs', async () => {
  mkdirSync('test-results/e2e', { recursive: true });
  const data = randomBytes(50, 4242);
  const plan = await q6Plan(data, getQ6Profile('q6-speed')!, 'hello.txt', 0x2a2a);
  const file = renderQ6ToSamples(plan, plan.bursts(), SR, 0.35, Q6_RENDER);
  const hello = renderApp({ kind: AppKind.Hello, secure: false, src: 0x1a2b3c4d, dst: 0, chan: 0, id: 77, payload: encodeHello({ op: HelloOp.Announce, caps: 0x3f, name: 'E2E Laptop', deviceId: null }) }, { sampleRate: SR, amplitude: 0.35 });
  const probe = renderApp({ kind: AppKind.Probe, secure: false, src: 0x1a2b3c4d, dst: 0, chan: 0, id: 78, payload: encodeProbe(1) }, { sampleRate: SR, amplitude: 0.35, robust: true });
  for (const gain of [0.1, 0.02]) {
    const clean = concatF32([silence(1, SR), file, silence(2, SR), hello, silence(1, SR), probe, silence(2, SR)]);
    const r = mulberry32(9);
    const x = new Float32Array(clean.length);
    for (let i = 0; i < x.length; i++) x[i] = clean[i] * gain + 0.0005 * gaussian(r);
    const name = `rx-${gain}`;
    writeFileSync(`test-results/e2e/${name}.wav`, encodeWav(x, SR));
    writeFileSync(`test-results/e2e/${name}.json`, JSON.stringify({ sha256: createHash('sha256').update(data).digest('hex'), name: 'hello.txt', seconds: x.length / SR, hello: 'E2E Laptop' }));
  }
});

/**
 * V9.4: a phone's transmit test as another device's microphone would receive it, for the browser
 * check of Fix connection → Receive test (tools/rx-e2e.mjs fix). The modelled phone is heard only
 * while its microphone is released: its microphone-open tones arrive 20 dB weaker and its
 * microphone-open frames not at all. A MODEL chosen to exercise the conclusions, not a measurement.
 */
it('writes the e2e transmit-test WAV (receive test input)', async () => {
  mkdirSync('test-results/e2e', { recursive: true });
  const run = 0x0e2e;
  const scale = (x: Float32Array, g: number) => x.map((v) => v * g);
  const parts: Float32Array[] = [silence(2, SR)];
  parts.push(scale(renderToneSweep(sweepTones(SR, QUIET_ONLY, 'b'), SR, 0.35), 0.01), silence(0.5, SR));
  parts.push(scale(renderToneSweep(sweepTones(SR, QUIET_ONLY, 'a'), SR, 0.35), 0.1), silence(0.5, SR));
  const released = phaseConditions(false, QUIET_ONLY, SR);
  for (const c of released) for (let copy = 0; copy < 2; copy++) parts.push(scale(playFrame(c, { copy, consent: QUIET_ONLY, run }), 0.1), silence(0.25, SR));
  const plan = await Q6Plan.create({ name: diagFileName(run), mime: 'application/octet-stream', bytes: diagFileBytes(run) }, { profile: getQ6Profile('q6-auto')!, maxFileSize: 1 << 20, compression: 'off', protection: V71_PROTECTION.reliability });
  // The transmit test plays the direct test file twice.
  for (let copy = 0; copy < 2; copy++) parts.push(silence(0.5, SR), scale(renderQ6ToSamples(plan, plan.bursts(), SR, 0.35, Q6_RENDER), 0.1));
  parts.push(silence(0.8, SR));
  parts.push(scale(renderApp({ kind: AppKind.Hello, secure: false, src: PHONE, dst: 0, chan: 0, id: 4242, payload: encodeHello({ op: HelloOp.Announce, caps: 0xff, name: 'E2E Phone', deviceId: null }) }, { sampleRate: SR, amplitude: 0.35, robust: true }), 0.1), silence(2, SR));
  const clean = concatF32(parts);
  const r = mulberry32(11);
  const x = new Float32Array(clean.length);
  for (let i = 0; i < x.length; i++) x[i] = clean[i] + 0.0005 * gaussian(r);
  writeFileSync('test-results/e2e/link-test.wav', encodeWav(x, SR));
  writeFileSync('test-results/e2e/link-test.json', JSON.stringify({ seconds: x.length / SR, run, conditions: released.length, hello: 'E2E Phone' }));
});

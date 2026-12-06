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

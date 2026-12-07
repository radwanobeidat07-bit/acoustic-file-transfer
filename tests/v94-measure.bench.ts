/**
 * V9.4 measurements used for design decisions (not a pass/fail test):
 *  - real air time of the discovery frames (response windows must be built from these);
 *  - decoder CPU cost per listening band (how many bootstrap bands a receiver can afford).
 * Run: npx vitest run --config vitest.bench.config.ts tests/v94-measure.bench.ts
 */
import { describe, it } from 'vitest';
import { appAirtimeMs } from '../src/platform/air';
import { AppKind } from '../src/platform/appFrame';
import { encodeAck, encodeHello, encodeProbe, HelloOp } from '../src/platform/payloads';
import { Q6_BANDS, SPEECH_BAND, type Q6Band } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { mulberry32 } from '../src/utils/hash';

describe('V9.4 design measurements', () => {
  it('air time of discovery frames', () => {
    const hello = (name: string) => ({ kind: AppKind.Hello, secure: false, src: 1, dst: 2, chan: 0, id: 1, payload: encodeHello({ op: HelloOp.Reply, caps: 127, name, deviceId: new Uint8Array(8) }) });
    for (const name of ['Phone', 'Windows computer', 'A name of twenty-four b']) {
      console.log(`HELLO "${name}" robust: ${appAirtimeMs(hello(name), { robust: true }).toFixed(0)} ms (channel 0), ${appAirtimeMs(hello(name), { robust: true, channel: 1 }).toFixed(0)} ms (channel 1)`);
    }
    console.log(`ACK: ${appAirtimeMs({ kind: AppKind.Ack, secure: false, src: 1, dst: 2, chan: 0, id: 1, payload: encodeAck({ acked: 1, bitmap: 1 }) }, { robust: true }).toFixed(0)} ms`);
    console.log(`PROBE: ${appAirtimeMs({ kind: AppKind.Probe, secure: false, src: 1, dst: 0, chan: 0, id: 1, payload: encodeProbe(1) }, { robust: true }).toFixed(0)} ms`);
  });

  it('decoder CPU per band (noise input)', () => {
    const sr = 48000;
    const seconds = 20;
    const rand = mulberry32(7);
    const x = new Float32Array(sr * seconds);
    for (let i = 0; i < x.length; i++) x[i] = (rand() - 0.5) * 0.02;
    const extra = (centerHz: number, key: string): Q6Band => ({ key: key as Q6Band['key'], label: key, centerHz, loK: -16, hiK: 15 });
    const sets: Array<[string, Q6Band[]]> = [
      ['none', []],
      ['4 quiet bands (V9.3)', Q6_BANDS],
      ['4 quiet + 1', [...Q6_BANDS, extra(17250, 'compat')]],
      ['4 quiet + 3', [...Q6_BANDS, extra(17250, 'compat'), extra(16750, 'compat'), extra(16000, 'compat')]],
      ['4 quiet + 3 + speech', [...Q6_BANDS, extra(17250, 'compat'), extra(16750, 'compat'), extra(16000, 'compat'), SPEECH_BAND]],
    ];
    for (const [name, bands] of sets) {
      const e = new ReceiverEngine({ profiles: [], sampleRate: sr, maxFileSize: 1 << 20, quiet6: bands });
      const t0 = performance.now();
      for (let o = 0; o < x.length; o += 2048) e.push(x.subarray(o, o + 2048));
      const ms = performance.now() - t0;
      console.log(`${name}: ${(ms / seconds / 10).toFixed(2)} % of real time on this PC`);
    }
  });
});

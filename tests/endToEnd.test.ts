/**
 * Stage B (digital loopback), Stage C (simulated acoustic impairments) and
 * Stage D (WAV round-trip): full stack — file -> plan -> frames -> RS/CRC -> MFSK
 * audio -> [channel model] -> demodulator -> codec -> receiver -> SHA-256 verify.
 */
import { describe, expect, it } from 'vitest';
import { decodeWav, encodeWav } from '../src/audio/wav';
import { getProfile, PROFILES } from '../src/modem/profiles';
import { ReceiverEngine } from '../src/transfer/engine';
import { utf8Encode } from '../src/utils/bytes';
import { addEchoes, addNoise, clip, concatF32, randomBytes, resample, scale, silence } from './helpers';
import { LIMIT, makePlan, receive, transmit } from './pipeline';

const standard = getProfile(2)!;

describe('Stage B: digital loopback', () => {
  it('transfers a short text message', async () => {
    const msg = utf8Encode('Hello from the speaker! 🔊 Ünïcödé works too.');
    const plan = await makePlan(msg, standard, 128, 'message.txt');
    const { file, engine } = await receive(transmit(plan), standard);
    expect(file).toEqual(msg);
    expect(engine.receiver.snapshots()[0].name).toBe('message.txt');
  });

  it('transfers 100 bytes of arbitrary binary', async () => {
    const data = randomBytes(100, 100);
    const plan = await makePlan(data);
    expect((await receive(transmit(plan), standard)).file).toEqual(data);
  });

  it('transfers all 256 byte values', async () => {
    const data = new Uint8Array(512).map((_, i) => (i * 7) & 0xff);
    const plan = await makePlan(data);
    expect((await receive(transmit(plan), standard)).file).toEqual(data);
  });

  for (const p of PROFILES) {
    for (const sr of [44100, 48000]) {
      it(`1 KiB file, ${p.name}, ${sr} Hz`, async () => {
        const data = randomBytes(1024, p.id * 1000 + sr);
        const plan = await makePlan(data, p);
        const { file, engine } = await receive(transmit(plan, sr), p, sr);
        expect(file).toEqual(data);
        expect(engine.snapshot().frames.corrupt).toBe(0);
      });
    }
  }

  it('10 KiB file (standard profile)', async () => {
    const data = randomBytes(10 * 1024, 10);
    const plan = await makePlan(data, standard, 192);
    const { file, engine } = await receive(transmit(plan), standard);
    expect(file).toEqual(data);
    const s = engine.receiver.snapshots()[0];
    expect(s.throughputBps).toBeGreaterThan(250);
  }, 60000);

  it('cross-rate: sender at 44.1 kHz, receiver at 48 kHz (resampled)', async () => {
    const data = randomBytes(700, 5);
    const plan = await makePlan(data);
    const sig = resample(transmit(plan, 44100), 48000 / 44100);
    expect((await receive(sig, standard, 48000)).file).toEqual(data);
  });
});

describe('Stage C: simulated acoustic impairments', () => {
  const data = randomBytes(1500, 77);
  let planP: ReturnType<typeof makePlan> | null = null;
  const plan = () => (planP ??= makePlan(data));

  const cases: Array<[string, (x: Float32Array, sr: number) => Float32Array]> = [
    ['white noise (in-band SNR ~ +6 dB per tone)', (x) => addNoise(x, 0.35, 1)],
    ['very low amplitude (-46 dBFS) with noise', (x) => addNoise(scale(x, 0.005), 0.0008, 2)],
    ['long leading silence + random sample offset', (x, sr) => concatF32([silence(2.345, sr), new Float32Array(137), x])],
    ['clock offset +300 ppm', (x) => resample(x, 1.0003)],
    ['clock offset -1000 ppm', (x) => resample(x, 0.999)],
    ['hard clipping (10 dB overdrive)', (x) => clip(scale(x, 3.2), 0.7)],
    [
      'room echo (multipath 2–60 ms)',
      (x, sr) =>
        addEchoes(x, sr, [
          [0.0021, 0.5],
          [0.0077, 0.35],
          [0.019, 0.25],
          [0.061, 0.15],
        ]),
    ],
    [
      'combined: echo + noise + 200 ppm + clipping',
      (x, sr) => clip(addNoise(resample(addEchoes(x, sr, [[0.003, 0.4], [0.015, 0.2]]), 1.0002), 0.15, 3), 0.8),
    ],
  ];

  for (const [name, channel] of cases) {
    it(name, async () => {
      const p = await plan();
      const { file } = await receive(channel(transmit(p), 48000), standard, 48000, 9);
      expect(file).toEqual(data);
    }, 30000);
  }

  it('arbitrary chunk boundaries (1-sample to 20k-sample chunks) give identical results', async () => {
    const p = await plan();
    const sig = transmit(p);
    for (const seed of [2, 3, 4]) {
      const e = new ReceiverEngine({ profile: standard, sampleRate: 48000, maxFileSize: LIMIT });
      let o = 0;
      let k = seed;
      while (o < sig.length) {
        k = (k * 1103515245 + 12345) & 0x7fffffff;
        const n = k % 7 === 0 ? 1 : 1 + (k % 20000);
        e.push(sig.subarray(o, o + n));
        o += n;
      }
      await e.idle();
      expect(e.receiver.getFile(p.transferId)?.file).toEqual(data);
    }
  }, 30000);

  it('never decodes frames from pure noise or unrelated tones', async () => {
    const sr = 48000;
    const noise = addNoise(new Float32Array(sr * 20), 0.3, 4);
    const tones = new Float32Array(sr * 10).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 2000 * i) / sr) + 0.3 * Math.sin((2 * Math.PI * 3200 * i) / sr));
    const { engine } = await receive(concatF32([noise, tones]), standard, sr);
    const s = engine.snapshot();
    expect(s.frames.valid).toBe(0);
    expect(s.transfers.length).toBe(0);
  }, 30000);

  it('interrupted transmission: missing packets are recovered by a repeat pass', async () => {
    const p = await plan();
    const first = transmit(p);
    // Destroy ~4 seconds in the middle of the first pass (someone talks / a door slams).
    const cut = first.slice();
    const a = Math.floor(first.length * 0.35);
    const noise = addNoise(new Float32Array(48000 * 4), 0.8, 5);
    cut.set(noise, a);
    const e = new ReceiverEngine({ profile: standard, sampleRate: 48000, maxFileSize: LIMIT });
    await receive(cut, standard, 48000, 1, e);
    const mid = e.receiver.snapshots()[0];
    expect(mid.status).toBe('receiving');
    expect(mid.missing).toBeGreaterThan(0);
    const missingBefore = mid.missing!;
    expect(mid.corrupted + missingBefore).toBeGreaterThan(0);
    // Repeat pass with the same transfer id.
    await receive(concatF32([silence(0.5, 48000), transmit(p)]), standard, 48000, 2, e);
    expect(e.receiver.getFile(p.transferId)?.file).toEqual(data);
  }, 30000);

  it('partially corrupted frames: short bursts are corrected by Reed–Solomon', async () => {
    const p = await plan();
    const sig = transmit(p);
    // 20 ms in-band jamming bursts (a loud tone on data frequencies) every 0.9 s:
    // each burst forces ~4 symbol errors (1–2 bytes), well within RS capacity.
    const out = sig.slice();
    const jam = [1200, 2400, 3600, 2000];
    let b = 0;
    for (let s = 24000; s + 960 < out.length; s += 43200, b++) {
      const f = jam[b % jam.length];
      for (let i = 0; i < 960; i++) out[s + i] += 2.5 * Math.sin((2 * Math.PI * f * i) / 48000);
    }
    const { file, engine } = await receive(out, standard);
    expect(file).toEqual(data);
    expect(engine.snapshot().frames.correctedBytes).toBeGreaterThan(0);
  }, 30000);
});

describe('Stage D: WAV round-trip', () => {
  for (const sr of [48000, 44100]) {
    it(`encode file -> 16-bit WAV @ ${sr} -> decode -> identical file`, async () => {
      const data = randomBytes(2048, sr);
      const plan = await makePlan(data, standard, 256, 'photo.jpg');
      const wav = encodeWav(transmit(plan, sr), sr);
      const parsed = decodeWav(wav);
      expect(parsed.sampleRate).toBe(sr);
      const { file } = await receive(parsed.samples, standard, parsed.sampleRate);
      expect(file).toEqual(data);
    }, 30000);
  }
});

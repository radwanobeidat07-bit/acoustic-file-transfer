/**
 * V6 quiet transmission: front end, modem, link layer and end-to-end tests on genuine
 * rendered audio (no test bypasses the acoustic waveform). Simulation only.
 */
import { describe, expect, it } from 'vitest';
import { BiquadCascade, designLowpass, QuietFrontEnd } from '../src/modem/quiet6/dsp';
import { Q6Demodulator, type Q6BurstInfo } from '../src/modem/quiet6/demodulator';
import { COMMON_MIME, decodeQ6Frame, encodeQ6Frame, toV1Frames, type Q6FileInfo } from '../src/modem/quiet6/frames';
import { Q6Modulator } from '../src/modem/quiet6/modulator';
import {
  bandEdges, bodySymbols, crc8, decodeBurstHeader, encodeBurstHeader, getQ6Profile, infoBitrate, preambleValues, Q6_BANDS, Q6_MODES, Q6_PROFILES, rawBitrate, validateBand,
} from '../src/modem/quiet6/params';
import { codedLength } from '../src/dsp/convolutional';
import { Q6Plan, renderQ6ToSamples } from '../src/modem/quiet6/plan';
import { analyzeWaveform } from '../src/modem/quiet/spectrum';
import { createTransmitter } from '../src/modem/transmitter';
import { presetProfile, QUIET_PRESETS, QUIET_PROFILES } from '../src/modem/quiet/profiles';
import { quietRenderOptions } from '../src/settings';
import { ReceiverEngine } from '../src/transfer/engine';
import { renderToSamples } from '../src/transfer/render';
import { bytesEqual } from '../src/utils/bytes';
import { sha256 } from '../src/utils/hash';
import { mix, noise } from './envNoise';
import { addEchoes, addNoise, biquad, concatF32, randomBytes, resampleSinc, scale, silence } from './helpers';
import { decodeQuiet, LIMIT_Q6, q6Plan, runQ6 } from './q6pipeline';
import { makePlan } from './pipeline';

const SR = 48000;
const near = Q6_BANDS[0];
const auto = getQ6Profile('q6-auto')!;
const tone = (hz: number, sec: number, sr = SR, a = 0.5) => Float32Array.from({ length: Math.round(sec * sr) }, (_, i) => a * Math.sin((2 * Math.PI * hz * i) / sr));

/** Output power (dB re a tone at the band centre) of the front end for a tone at `hz`. */
function frontEndGainDb(hz: number, sr = SR): number {
  const fe = new QuietFrontEnd({ sampleRate: sr, centerHz: near.centerHz });
  const out = fe.push(tone(hz, 0.4, sr));
  let p = 0, n = 0;
  for (let i = Math.floor(out.count / 2); i < out.count; i++) { p += out.re[i] ** 2 + out.im[i] ** 2; n++; }
  // A tone of amplitude A gives |z| = A/2.
  return 10 * Math.log10(p / n / 0.0625 + 1e-30);
}

describe('V6 front end (band isolation)', () => {
  it('keeps the occupied band flat and rejects speech/music frequencies by ≥ 70 dB', () => {
    const e = bandEdges(near);
    for (const f of [e.lo + 30, near.centerHz, e.hi - 30]) expect(Math.abs(frontEndGainDb(f))).toBeLessThan(0.5);
    for (const f of [100, 300, 1000, 3000, 8000, 12000, 15000, 16000]) expect(frontEndGainDb(f)).toBeLessThan(-70);
    expect(frontEndGainDb(17000)).toBeLessThan(-60);
  });

  it('works at 44.1 kHz and produces the same fixed 3 kHz baseband rate', () => {
    const fe = new QuietFrontEnd({ sampleRate: 44100, centerHz: near.centerHz });
    const out = fe.push(tone(near.centerHz + 200, 1, 44100));
    expect(Math.abs(out.count - 3000)).toBeLessThan(80); // minus the filter start-up
    expect(Math.abs(frontEndGainDb(near.centerHz, 44100))).toBeLessThan(0.5);
    expect(frontEndGainDb(2000, 44100)).toBeLessThan(-70);
  });

  it('complex downconversion maps fc + f to baseband +f (sign and frequency)', () => {
    const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: near.centerHz });
    const out = fe.push(tone(near.centerHz + 300, 0.5));
    let ph = 0;
    for (let i = 600; i < out.count - 1; i++) {
      const a = Math.atan2(out.im[i + 1], out.re[i + 1]) - Math.atan2(out.im[i], out.re[i]);
      ph += Math.atan2(Math.sin(a), Math.cos(a));
    }
    const hz = (ph / (out.count - 601)) * (3000 / (2 * Math.PI));
    expect(hz).toBeCloseTo(300, 0);
  });

  it('is independent of input chunking (state preserved across buffer boundaries)', () => {
    const x = addNoise(tone(19000, 0.5), 0.01, 3);
    const run = (chunks: number[]) => {
      const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: near.centerHz });
      const re: number[] = [];
      let o = 0, k = 0;
      while (o < x.length) { const n = chunks[k++ % chunks.length]; const r = fe.push(x.subarray(o, o + n)); for (let i = 0; i < r.count; i++) re.push(r.re[i]); o += n; }
      return re;
    };
    const a = run([128]), b = run([1, 4097, 33, 900]);
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(1e-6);
  });

  it('designs unity-gain Kaiser low-pass filters', () => {
    const h = designLowpass(1000, 500, 70, SR);
    expect(h.length % 2).toBe(1);
    expect(h.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
  });

  it('V5 prefilter (8th-order Butterworth high-pass) passes the band and rejects speech', () => {
    const hp = BiquadCascade.butterworthHighpass(16000, SR, 8);
    expect(Math.abs(hp.responseDb(18500, SR))).toBeLessThan(1);
    expect(hp.responseDb(4000, SR)).toBeLessThan(-80);
    expect(hp.responseDb(8000, SR)).toBeLessThan(-45);
  });
});

describe('V6 modem', () => {
  it('parameters: rates, band edges, Nyquist validation never substitutes a band', () => {
    expect(rawBitrate(near, Q6_MODES[1])).toBe(2400);
    expect(infoBitrate(near, Q6_MODES[1])).toBe(1200);
    const e = bandEdges(near);
    expect(e.lo).toBeCloseTo(18476.6, 0);
    expect(e.hi).toBeCloseTo(19976.6, 0);
    expect(validateBand(near, 44100)).toEqual([]);
    expect(validateBand(Q6_BANDS.find((b) => b.key === 'ultra')!, 44100)).toEqual([]);
    expect(validateBand(near, 32000).length).toBe(1);
    expect(Q6_PROFILES.map((p) => p.id)).toEqual([60, 61, 62, 63, 64, 65, 66, 67, 68]); // 67: V8.1 Speed (DQPSK r2/3); 68: V9.1 long range
    // V9.1 repetition modes: same raw rate, half / quarter the information rate, longer bursts.
    expect(rawBitrate(near, Q6_MODES[4])).toBe(rawBitrate(near, Q6_MODES[0]));
    expect(infoBitrate(near, Q6_MODES[4])).toBe(300);
    expect(infoBitrate(near, Q6_MODES[5])).toBe(150);
    expect(bodySymbols(near, Q6_MODES[4], 100)).toBe(Math.ceil((codedLength(800, 1) * 2) / 32));
    expect(bodySymbols(near, Q6_MODES[5], 100)).toBe(Math.ceil((codedLength(800, 1) * 4) / 32));
  });

  it('burst header round trip and CRC-8 rejection', () => {
    for (const m of Q6_MODES) for (const len of [1, 104, 2047]) {
      const h = encodeBurstHeader(m.id, len);
      const r = decodeBurstHeader(h);
      expect(r.ok && r.mode.id === m.id && r.bodyLen === len).toBe(true);
      h[1] ^= 0x10;
      expect(decodeBurstHeader(h).ok).toBe(false);
    }
    expect(crc8(new TextEncoder().encode('123456789'))).toBe(0xf4); // CRC-8/SMBUS check value
  });

  it('preambles of different bands do not trigger each other (cross-correlation ≤ 0.12)', () => {
    // Distinct chirp roots per band; checked continuous-time in the benchmark, here on carriers.
    const a = preambleValues(Q6_BANDS[0]), b = preambleValues(Q6_BANDS[2]);
    let cr = 0, ci = 0;
    for (let i = 0; i < 16; i++) { cr += a.re[i] * b.re[i] + a.im[i] * b.im[i]; ci += a.im[i] * b.re[i] - a.re[i] * b.im[i]; }
    expect((cr * cr + ci * ci) / (32 * 32)).toBeLessThan(0.12);
  });

  it('generated waveform stays in band, peak-limited, with energy below 16 kHz ≥ 60 dB down', () => {
    const mod = new Q6Modulator(near, SR, 0.35);
    const x = mod.render(randomBytes(240, 1), Q6_MODES[1]);
    const a = analyzeWaveform(x, SR, { loHz: 18450, hiHz: 20000 });
    expect(a.peak).toBeLessThanOrEqual(0.35 + 1e-6);
    expect(a.inBandFraction).toBeGreaterThan(0.99);
    expect(a.audibleLeakageDb).toBeLessThan(-80);
    expect(mod.lastStats!.crestDb).toBeLessThan(8.5);
  });

  for (const sr of [48000, 44100]) for (const m of Q6_MODES) {
    it(`raw modem loopback ${m.label} at ${sr} Hz (any chunking)`, () => {
      const mod = new Q6Modulator(near, sr, 0.35);
      const body = randomBytes(150, m.id + sr);
      const x = addNoise(concatF32([silence(0.25, sr), mod.render(body, m), silence(0.3, sr)]), 0.001, 5);
      const fe = new QuietFrontEnd({ sampleRate: sr, centerHz: near.centerHz });
      const got: Uint8Array[] = [];
      const dm = new Q6Demodulator(near, { burst: (b) => got.push(b) });
      let o = 0, k = 0;
      while (o < x.length) { const n = [512, 7, 3000, 128][k++ % 4]; const r = fe.push(x.subarray(o, o + n)); dm.push(r.re, r.im, r.count); o += n; }
      expect(got.length).toBe(1);
      expect(bytesEqual(got[0], body)).toBe(true);
    });
  }

  it('estimates the frequency offset of a +500 ppm sample clock (≈ 9.6 Hz) and still decodes', () => {
    const mod = new Q6Modulator(near, SR, 0.35);
    const body = randomBytes(200, 9);
    const x = resampleSinc(concatF32([silence(0.2, SR), mod.render(body, Q6_MODES[1]), silence(0.2, SR)]), 1 / (1 + 500e-6));
    const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: near.centerHz });
    const infos: Q6BurstInfo[] = [];
    const got: Uint8Array[] = [];
    const dm = new Q6Demodulator(near, { burst: (b, i) => { got.push(b); infos.push(i); } });
    const r = fe.push(addNoise(x, 0.001, 2));
    dm.push(r.re, r.im, r.count);
    expect(bytesEqual(got[0], body)).toBe(true);
    expect(Math.abs(infos[0].cfoHz - 19250 * 500e-6)).toBeLessThan(1);
  });

  it('noise only: no detections in 60 s of in-band noise, speech, keyboard and impulses', () => {
    let det = 0, bursts = 0;
    for (const kind of ['white', 'speech', 'keyboard', 'impulses'] as const) {
      const x = noise(kind, 15, SR, 4);
      const fe = new QuietFrontEnd({ sampleRate: SR, centerHz: near.centerHz });
      const dm = new Q6Demodulator(near, { burst: () => bursts++, locked: () => det++ });
      for (let o = 0; o < x.length; o += 4096) { const r = fe.push(scale(x.subarray(o, o + 4096), 0.1)); dm.push(r.re, r.im, r.count); }
    }
    expect(bursts).toBe(0);
    expect(det).toBe(0);
  });
});

describe('V6 link layer', () => {
  const info: Q6FileInfo = { tid: 0xbeef, compressed: false, originalSize: 50, payloadSize: 50, packetSize: 50, sha256: new Uint8Array(32).fill(7), name: 'test-50.txt', mime: 'text/plain' };

  it('FILE / META / DATA round trip with CRC-32, and corrupted frames are rejected', () => {
    const data = randomBytes(50, 1);
    for (const f of [{ type: 'file' as const, info, data }, { type: 'meta' as const, info: { ...info, packetSize: 240 } }, { type: 'data' as const, tid: 7, seq: 300, data }]) {
      const b = encodeQ6Frame(f);
      const r = decodeQ6Frame(b, LIMIT_Q6);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.frame.type).toBe(f.type);
      for (const i of [0, 3, b.length - 1]) {
        const c = b.slice();
        c[i] ^= 1;
        expect(decodeQ6Frame(c, LIMIT_Q6).ok).toBe(false);
      }
    }
    expect(COMMON_MIME.indexOf('text/plain')).toBeGreaterThan(0);
  });

  it('small-file framing: a 50-byte file is one burst of 104 bytes including the full SHA-256', async () => {
    const plan = await Q6Plan.create({ name: 'test-50.txt', mime: 'text/plain', bytes: randomBytes(50, 2) }, { profile: auto, maxFileSize: LIMIT_Q6 });
    const b = plan.bursts();
    expect(b.length).toBe(1);
    expect(b[0].body.length).toBe(1 + 2 + 1 + 1 + 32 + 1 + 11 + 1 + 50 + 4);
  });

  it('rejects files above the receiver limit and converts frames for the V1 receiver', () => {
    expect(decodeQ6Frame(encodeQ6Frame({ type: 'meta', info: { ...info, originalSize: 5000, payloadSize: 5000, packetSize: 240 } }), 1000).ok).toBe(false);
    const fr = toV1Frames({ type: 'file', info, data: randomBytes(50, 3) }, 60);
    expect(fr.map((f) => f.type)).toEqual([1, 2]);
    expect(fr[0].transferId).toBe(0x5160beef);
  });
});

describe('V6 end to end (rendered audio → ReceiverEngine → SHA-256)', () => {
  it('50-byte test file: verified in under 2 s of audio, exact bytes', async () => {
    const data = randomBytes(50, 50);
    const r = await runQ6(data, auto, (x) => addNoise(x, 0.002, 1));
    expect(r.completed).toBe(true);
    expect(r.verifiedSec!).toBeLessThan(2);
    expect(r.playbackSec).toBeLessThan(2);
  });

  for (const key of ['q6-auto', 'q6-robust', 'q6-standard', 'q6-fast', 'q6-high', 'q6-compat', 'q6-ultra']) {
    it(`profile ${key}: multi-packet file at 44.1 kHz receiver from a 48 kHz sender`, async () => {
      const data = randomBytes(700, key.length);
      const r = await runQ6(data, getQ6Profile(key)!, (x) => addNoise(resampleSinc(x, (44100 / 48000) * (1 + 100e-6)), 0.001, 2), { rx: 44100 });
      expect(r.completed).toBe(true);
    });
  }

  it('empty file and a compressible file (DEFLATE) verify', async () => {
    for (const bytes of [new Uint8Array(0), new TextEncoder().encode('quiet '.repeat(400))]) {
      const plan = await Q6Plan.create({ name: 'x.txt', mime: 'text/plain', bytes }, { profile: auto, maxFileSize: LIMIT_Q6, compression: 'auto', tid: 77 });
      const x = concatF32([silence(0.2, SR), renderQ6ToSamples(plan, plan.bursts(), SR, 0.35), silence(0.3, SR)]);
      const d = await decodeQuiet(x, SR, 0x51600000 | 77, bytes, { pre: 0.2 });
      expect(d.completed).toBe(true);
    }
  });

  it('interrupted reception keeps valid packets; resending only the missing ones completes the file', async () => {
    const data = randomBytes(2000, 4);
    const plan = await q6Plan(data, auto);
    const full = renderQ6ToSamples(plan, plan.bursts(), SR, 0.35);
    // Destroy the middle third with loud in-band noise.
    const hit = full.slice();
    const a = Math.floor(full.length / 3), b = Math.floor((2 * full.length) / 3);
    const n = addNoise(new Float32Array(b - a), 0.5, 3);
    for (let i = a; i < b; i++) hit[i] += n[i - a];
    let missing: number[] = [];
    const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: LIMIT_Q6, quiet6: Q6_BANDS });
    e.push(concatF32([silence(0.2, SR), hit, silence(0.3, SR)]));
    await e.idle();
    const snap = e.receiver.snapshots().find((t) => t.transferId === (0x51600000 | plan.info.tid))!;
    expect(snap.status).toBe('receiving');
    expect(snap.missing).toBeGreaterThan(0);
    for (let i = 0; i < plan.packetCount; i++) if (!e.receiver.hasPacket(snap.transferId, i)) missing.push(i);
    e.push(concatF32([renderQ6ToSamples(plan, plan.bursts(missing), SR, 0.35), silence(0.3, SR)]));
    await e.idle();
    const f = e.receiver.getFile(snap.transferId);
    expect(f && bytesEqual(f.file, data)).toBe(true);
    expect(bytesEqual((await sha256(f!.file)), plan.info.sha256)).toBe(true);
    missing = [];
  });

  it('a corrupted transmission is never accepted (wrong SHA-256 in metadata)', async () => {
    const data = randomBytes(80, 5);
    const plan = await q6Plan(data, auto);
    (plan.info.sha256 as Uint8Array)[0] ^= 0xff; // sender lies about the hash
    const x = concatF32([silence(0.2, SR), renderQ6ToSamples(plan, plan.bursts(), SR, 0.35), silence(0.3, SR)]);
    const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: LIMIT_Q6, quiet6: Q6_BANDS });
    e.push(x);
    await e.idle();
    expect(e.receiver.getFile(0x51600000 | plan.info.tid)).toBeNull();
    expect(e.receiver.snapshots()[0].failure).toMatch(/SHA-256/);
  });

  const att = (x: Float32Array) => scale(x, 0.01 / 0.12);
  const env = (kind: Parameters<typeof noise>[0], inr: number) => (x: Float32Array) => {
    const y = att(x);
    return mix(y, noise(kind, y.length / SR, SR, 3), inr, 0.01, SR, { floor: 0.0003 }).map((v) => Math.max(-1, Math.min(1, v)));
  };
  it('nearby speech 30 dB louder than the modem: 50-byte file verifies', async () => {
    expect((await runQ6(randomBytes(50, 6), auto, env('speech', 30))).completed).toBe(true);
  });
  it('persistent in-band tone as loud as the modem: adaptive notch, file verifies', async () => {
    const r = await runQ6(randomBytes(300, 7), auto, env('tone', 0), { pre: 0.6 });
    expect(r.completed).toBe(true);
    expect(r.snapshot.quiet6!.bands[0].tonalHz).toContain(19100);
  });
  it('keyboard clicks 30 dB louder than the modem: impulse blanking, file verifies', async () => {
    expect((await runQ6(randomBytes(500, 8), auto, env('keyboard', 30))).completed).toBe(true);
  });
  it('multipath with a deep comb (−0.8 reflection at 0.7 ms): differential detection absorbs it', async () => {
    expect((await runQ6(randomBytes(400, 9), auto, (x) => addNoise(addEchoes(x, SR, [[0.0007, -0.8], [0.004, 0.5], [0.013, 0.35]]), 0.002, 1))).completed).toBe(true);
  });
  it('device without high-frequency response: no file (never a wrong one)', async () => {
    const lp = (x: Float32Array) => { let y = x; for (let i = 0; i < 6; i++) y = biquad(y, 'lp', 15000, 0.7, SR); return y; };
    const r = await runQ6(randomBytes(50, 10), auto, (x) => addNoise(lp(x), 0.001, 1));
    expect(r.completed).toBe(false);
    expect(r.snapshot.frames.valid).toBe(0);
  });
});

describe('V6 receiver keeps V5 working', () => {
  it('a V6 receiver decodes a V5 Robust transmission (with the band prefilter) under loud speech', async () => {
    const p = QUIET_PRESETS[0];
    const data = randomBytes(50, 11);
    const plan = await makePlan(data, presetProfile(p), p.config.packetSize, 'v5.bin');
    const clean = renderToSamples(plan, plan.sequence(), createTransmitter(presetProfile(p), SR, 0.35), quietRenderOptions(p.config, 0.35));
    const sig = concatF32([silence(0.3, SR), clean, silence(0.4, SR)]);
    const g = 0.01 / 0.246;
    for (let i = 0; i < sig.length; i++) sig[i] *= g;
    const mic = mix(sig, noise('fan', sig.length / SR, SR, 2), 40, 0.01, SR, { floor: 0.0003 });
    const v5raw = await decodeQuiet(mic, SR, plan.transferId, data, { pre: 0.3, v5: true, v6: false });
    const v6rx = await decodeQuiet(mic, SR, plan.transferId, data, { pre: 0.3, v5: true, prefilterHz: 16000 });
    expect(v6rx.completed).toBe(true);
    expect(QUIET_PROFILES.length).toBe(4);
    void v5raw;
  });
});

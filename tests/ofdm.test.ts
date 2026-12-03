/**
 * V2 OFDM modem: Stage A (maths/framing), B (loopback), C (impairments),
 * D (WAV interoperability), plus compression and automatic profile detection.
 */
import { describe, expect, it } from 'vitest';
import { decodeWav, encodeWav } from '../src/audio/wav';
import { codedLength, convEncode, viterbiDecode } from '../src/dsp/convolutional';
import { scramble } from '../src/dsp/interleaver';
import { resampleBuffer } from '../src/dsp/resampler';
import { decodeBurstHeader, encodeBurstHeader, type BurstHeader } from '../src/modem/ofdm/burstHeader';
import { OfdmModulator } from '../src/modem/ofdm/ofdmModulator';
import { BOOT_HEADER_SYMBOLS, BOOT_PLAN, planCarriers, validateOfdm, type OfdmParams } from '../src/modem/ofdm/params';
import { getProfile, OFDM_PROFILES, PROFILES, profileRawBitrate } from '../src/modem/profiles';
import { ReceiverEngine } from '../src/transfer/engine';
import { decodeMeta2, encodeMeta2 } from '../src/protocol/metadata';
import { chooseCompression, Compression, inflateRawBounded } from '../src/utils/compression';
import { utf8Encode } from '../src/utils/bytes';
import { addEchoes, addNoise, clip, concatF32, deviceResponse, randomBytes, resample, reverb, scale, silence } from './helpers';
import { rawOfdmRoundTrip } from './ofdmHelpers';
import { LIMIT, makePlan, receive, transmit } from './pipeline';

const balanced = getProfile(16)!;
const highSpeed = getProfile(17)!;
const P = (over: Partial<OfdmParams> = {}): OfdmParams => ({ fftSize: 1024, cpLength: 256, loHz: 1500, hiHz: 12000, pilotSpacing: 8, bitsPerCarrier: 2, codeRate: 1, ...over });

describe('Stage A: OFDM parameters and framing', () => {
  it('derives subcarriers and raw bitrate from FFT size, rate, band and pilots', () => {
    const plan = planCarriers(P({ codeRate: 0 }));
    expect(plan.binHz).toBeCloseTo(46.875, 9);
    expect(plan.loBin).toBe(32); // ceil(1500 / 46.875)
    expect(plan.hiBin).toBe(256); // floor(12000 / 46.875)
    expect(plan.active.length).toBe(225);
    expect(plan.pilots[0]).toBe(32);
    expect(plan.pilots.at(-1)).toBe(256);
    expect(plan.pilots.length + plan.data.length).toBe(225);
    expect(plan.data.length).toBe(196);
    expect(plan.symbolsPerSecond).toBeCloseTo(48000 / 1280, 9);
    expect(plan.rawBitrate).toBeCloseTo(196 * 2 * 37.5, 6); // = 14 700 bit/s
    // DC and Nyquist are never used; nothing above Nyquist.
    expect(Math.min(...plan.active)).toBeGreaterThan(0);
    expect(Math.max(...plan.active)).toBeLessThan(512);
  });

  it('validates parameter combinations', () => {
    expect(validateOfdm(P())).toEqual([]);
    expect(validateOfdm(P({ fftSize: 500 }))).not.toEqual([]);
    expect(validateOfdm(P({ cpLength: 900 }))).not.toEqual([]);
    expect(validateOfdm(P({ hiHz: 23000 }))).not.toEqual([]);
    expect(validateOfdm(P({ loHz: 5000, hiHz: 5400 }))).not.toEqual([]);
    for (const p of OFDM_PROFILES) expect(validateOfdm(p.ofdm)).toEqual([]);
  });

  it('bootstrap is a fixed 1.5–6 kHz BPSK configuration with a coded header', () => {
    expect(BOOT_PLAN.fftSize).toBe(512);
    expect(BOOT_PLAN.loBin * BOOT_PLAN.binHz).toBe(1500);
    expect(BOOT_PLAN.hiBin * BOOT_PLAN.binHz).toBe(6000);
    expect(BOOT_PLAN.data.length).toBe(36);
    expect(BOOT_HEADER_SYMBOLS).toBe(Math.ceil(codedLength(26 * 8, 1) / 36));
  });

  it('cyclic prefix is an exact copy of the end of each symbol body', () => {
    const mod = new OfdmModulator(P({ fftSize: 256, cpLength: 64, codeRate: 0 }), { crestFactor: 100 });
    const x = mod.renderBurst([randomBytes(100, 1)], { headerParity: 8, bodyParity: 16 });
    // First payload symbol starts after the bootstrap section.
    const start = (2 + BOOT_HEADER_SYMBOLS) * (512 + 256);
    for (let t = 0; t < 64; t++) expect(x[start + t]).toBeCloseTo(x[start + 256 + t], 6);
  });

  it('burst header round-trips, is RS-protected and rejects malformed fields', () => {
    const h: BurstHeader = { bitsPerCarrier: 4, fftSize: 1024, cpLength: 256, loBin: 32, hiBin: 256, pilotSpacing: 8, headerParity: 8, bodyParity: 16, frameCount: 8, slotSize: 554, interleaved: true, codeRate: 1 };
    const enc = encodeBurstHeader(h);
    expect(enc.length).toBe(26);
    expect(decodeBurstHeader(enc)).toEqual({ ok: true, header: { ...h, version: 2 }, corrected: 0 });
    const damaged = enc.slice();
    damaged[2] ^= 0xff;
    damaged[9] ^= 0x10;
    expect(decodeBurstHeader(damaged)).toMatchObject({ ok: true, corrected: 2 });
    const bad = (over: Partial<BurstHeader>) => decodeBurstHeader(encodeBurstHeader({ ...h, ...over } as BurstHeader)).ok;
    expect(bad({ bitsPerCarrier: 3 as never })).toBe(false);
    expect(bad({ cpLength: 8 })).toBe(false);
    expect(bad({ hiBin: 600 })).toBe(false);
    expect(bad({ frameCount: 0 })).toBe(false);
    expect(bad({ slotSize: 4000, frameCount: 20 })).toBe(false); // > 64 KiB payload: unbounded allocation refused
    for (let i = 0; i < 500; i++) expect(() => decodeBurstHeader(randomBytes(26, i))).not.toThrow();
  });

  it('convolutional code: corrects channel errors at every rate (soft decisions)', () => {
    for (const rate of [1, 2, 3] as const) {
      const d = randomBytes(200, rate);
      const c = convEncode(d, rate);
      expect(c.length).toBe(codedLength(1600, rate));
      const llr = Float32Array.from(c, (b) => (b ? -1 : 1));
      for (let i = 0; i < llr.length; i += 37) llr[i] = -llr[i] * 0.4; // ~2.7 % weak bit errors
      expect(viterbiDecode(llr, 200, rate)).toEqual(d);
    }
  });

  it('scrambler is self-inverse and whitens constant data (bounded PAPR)', () => {
    const z = new Uint8Array(1000);
    expect(scramble(scramble(z, 7), 7)).toEqual(z);
    const stats = { rms: 0, peak: 0, clippedFraction: 0, paprDb: 0, symbols: 0 };
    new OfdmModulator(P(), { crestFactor: 100 }).renderBurst([new Uint8Array(2000)], { headerParity: 8, bodyParity: 16 }, stats);
    expect(stats.paprDb).toBeLessThan(15); // all-zero payload: 23 dB without scrambling
  });
});

describe('Stage B: OFDM digital loopback (raw bursts, exact recovery)', () => {
  const configs: Array<[string, OfdmParams]> = [
    ['QPSK uncoded, FFT 512 / CP 128', P({ fftSize: 512, cpLength: 128, codeRate: 0 })],
    ['QPSK r1/2, FFT 1024 / CP 256', P()],
    ['16-QAM r1/2, FFT 1024 / CP 256', P({ bitsPerCarrier: 4 })],
    ['16-QAM uncoded, FFT 1024 / CP 256', P({ bitsPerCarrier: 4, codeRate: 0 })],
    ['QPSK r3/4, FFT 256 / CP 64', P({ fftSize: 256, cpLength: 64, codeRate: 3 })],
    ['QPSK r2/3, FFT 2048 / CP 512', P({ fftSize: 2048, cpLength: 512, codeRate: 2 })],
    ['BPSK r1/2, narrow 1.5–6 kHz', P({ bitsPerCarrier: 1, hiHz: 6000 })],
    ['QPSK r1/2, extended 1–16 kHz', P({ loHz: 1000, hiHz: 16000 })],
  ];
  for (const [name, p] of configs) {
    it(name, () => {
      const r = rawOfdmRoundTrip(p, 3, (x) => x, { framesPerBurst: 4, frameBytes: 300 });
      expect(r.got.length).toBe(3);
      expect(r.byteErrors).toEqual([0, 0, 0]);
    });
  }

  it('full file transfer through the protocol on both OFDM profiles: every byte value, multiple bursts', async () => {
    const data = new Uint8Array(9000).map((_, i) => (i * 131) & 0xff);
    for (const p of [balanced, highSpeed]) {
      const plan = await makePlan(data, p);
      const { file, engine } = await receive(transmit(plan), p);
      expect(file).toEqual(data);
      expect(engine.snapshot().ofdm!.bursts).toBeGreaterThan(2);
    }
  });

  it('short message and 50-byte file', async () => {
    const msg = utf8Encode('Hello over OFDM 🔊');
    const plan = await makePlan(msg, balanced, undefined, 'hello.txt');
    expect((await receive(transmit(plan), balanced)).file).toEqual(msg);
    const fifty = randomBytes(50, 50);
    expect((await receive(transmit(await makePlan(fifty, balanced)), balanced)).file).toEqual(fifty);
  });
});

describe('Stage C: OFDM under simulated acoustic impairments (QPSK r1/2 unless noted)', () => {
  const SR = 48000;
  const chans: Array<[string, (x: Float32Array) => Float32Array]> = [
    ['white noise (SNR ≈ 10 dB in band)', (x) => addNoise(x, 0.07, 1)],
    ['weak signal −40 dBFS + noise', (x) => addNoise(scale(x, 0.01), 0.0003, 2)],
    ['speaker/mic frequency response', (x) => deviceResponse(x, SR)],
    ['multipath: desk + wall reflections (beyond CP)', (x) => addEchoes(x, SR, [[0.0012, 0.7], [0.0035, 0.4], [0.009, 0.25], [0.017, 0.15]])],
    ['room reverberation (RT60 0.4 s)', (x) => reverb(x, SR, 0.4, 0.35, 4)],
    ['clock offset +300 ppm', (x) => resample(x, 1.0003)],
    ['clock offset −500 ppm', (x) => resample(x, 0.9995)],
    ['fractional sample offset', (x) => resample(concatF32([new Float32Array(1), x]), 1)],
    ['clipping 6 dB overdrive', (x) => clip(scale(x, 2), 0.7)],
    ['combined: device + desk echo + noise + 200 ppm', (x) => resample(addNoise(addEchoes(deviceResponse(x, SR), SR, [[0.0012, 0.6], [0.0035, 0.3]]), 0.01, 5), 1.0002)],
  ];
  for (const [name, ch] of chans) {
    it(name, () => {
      const r = rawOfdmRoundTrip(P(), 3, ch, { framesPerBurst: 4, frameBytes: 300 });
      expect(r.got.length).toBe(3);
      expect(r.byteErrors).toEqual([0, 0, 0]);
    });
  }

  it('clock offset is measured accurately', () => {
    const r = rawOfdmRoundTrip(P(), 2, (x) => resample(x, 1.0003), {});
    for (const g of r.got) expect(g.info.clockPpm).toBeGreaterThan(250), expect(g.info.clockPpm).toBeLessThan(350);
  });

  it('never decodes bursts from noise, music-like tones or V1 MFSK audio', async () => {
    const tones = new Float32Array(SR * 6).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 187.5 * 16 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 562.5 * i) / SR));
    const v1 = transmit(await makePlan(randomBytes(300, 3), getProfile(2)!));
    const r = rawOfdmRoundTrip(P(), 0, () => concatF32([addNoise(new Float32Array(SR * 6), 0.3, 9), tones, v1]), {});
    expect(r.got.length).toBe(0);
  });

  it('interrupted transmission: lost bursts are recovered by a repeat pass', async () => {
    const data = randomBytes(12000, 8);
    const plan = await makePlan(data, balanced);
    const sig = transmit(plan);
    const cut = sig.slice();
    cut.set(addNoise(new Float32Array(SR * 1), 0.8, 3), Math.floor(sig.length * 0.4));
    const e = new ReceiverEngine({ profile: balanced, sampleRate: SR, maxFileSize: LIMIT });
    await receive(cut, balanced, SR, 1, e);
    const mid = e.receiver.snapshots()[0];
    expect(mid.status).toBe('receiving');
    expect(mid.missing).toBeGreaterThan(0);
    await receive(concatF32([silence(0.3, SR), sig]), balanced, SR, 2, e);
    expect(e.receiver.getFile(plan.transferId)?.file).toEqual(data);
  });
});

describe('automatic profile detection', () => {
  it('one "auto" receiver decodes V1 MFSK and both OFDM profiles from a single mixed stream', async () => {
    const a = randomBytes(400, 1);
    const b = randomBytes(3000, 2);
    const c = randomBytes(3000, 3);
    const pa = await makePlan(a, getProfile(2)!);
    const pb = await makePlan(b, balanced);
    const pc = await makePlan(c, highSpeed);
    const stream = concatF32([transmit(pa), silence(0.4, 48000), transmit(pb), silence(0.4, 48000), transmit(pc)]);
    const e = new ReceiverEngine({ profiles: PROFILES, sampleRate: 48000, maxFileSize: LIMIT });
    await receive(stream, balanced, 48000, 4, e);
    expect(e.receiver.getFile(pa.transferId)?.file).toEqual(a);
    expect(e.receiver.getFile(pb.transferId)?.file).toEqual(b);
    expect(e.receiver.getFile(pc.transferId)?.file).toEqual(c);
  }, 60000);
});

describe('Stage D: OFDM WAV interoperability', () => {
  for (const [p, sr] of [
    [balanced, 48000],
    [highSpeed, 48000],
    [balanced, 44100],
  ] as const) {
    it(`${p.name} → 16-bit WAV @ ${sr} Hz → decode → identical`, async () => {
      const data = randomBytes(6000, sr);
      const plan = await makePlan(data, p, undefined, 'doc.pdf');
      const wav = decodeWav(encodeWav(transmit(plan, sr), sr));
      expect(wav.sampleRate).toBe(sr);
      expect((await receive(wav.samples, p, wav.sampleRate)).file).toEqual(data);
    });
  }

  it('resampling layer: 44.1 kHz capture of a 48 kHz OFDM signal', async () => {
    const data = randomBytes(4000, 44);
    const plan = await makePlan(data, balanced);
    const sig = resampleBuffer(transmit(plan, 48000), 48000, 44100);
    expect((await receive(sig, balanced, 44100)).file).toEqual(data);
  });
});

describe('lossless compression', () => {
  it('compresses compressible data, skips incompressible data, and round-trips exactly', async () => {
    const text = utf8Encode('The quick brown fox jumps over the lazy dog. '.repeat(400));
    const c = await chooseCompression(text, 'auto');
    expect(c.method).toBe(Compression.DeflateRaw);
    expect(c.payload.length).toBeLessThan(text.length / 10);
    expect(await inflateRawBounded(c.payload, text.length)).toEqual(text);
    const rnd = await chooseCompression(randomBytes(5000, 1), 'auto');
    expect(rnd.method).toBe(Compression.None);
    expect((await chooseCompression(text, 'off')).method).toBe(Compression.None);
  });

  it('bounded decompression refuses output larger than advertised (zip-bomb guard)', async () => {
    const bomb = (await chooseCompression(new Uint8Array(500_000), 'auto')).payload;
    await expect(inflateRawBounded(bomb, 1000)).rejects.toThrow(/exceeds/);
    await expect(inflateRawBounded(randomBytes(100, 2), 1000)).rejects.toThrow();
  });

  it('META2 round-trips and validates', () => {
    const m = { profileId: 16, fileSize: 300, compression: 1, originalSize: 9000, packetCount: 1, packetSize: 512, sha256: new Uint8Array(32).fill(3), name: 'a.txt', mime: 'text/plain' };
    expect(decodeMeta2(encodeMeta2(m), { maxFileSize: 1 << 20 })).toEqual({ ok: true, meta: m });
    expect(decodeMeta2(encodeMeta2({ ...m, originalSize: 5 << 20 }), { maxFileSize: 1 << 20 }).ok).toBe(false);
    expect(decodeMeta2(encodeMeta2({ ...m, compression: 9 }), { maxFileSize: 1 << 20 }).ok).toBe(false);
  });

  it('compressed file transfer end to end (OFDM and V1), verified against the original SHA-256', async () => {
    const text = utf8Encode(JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ id: i, name: `item ${i}`, ok: i % 3 === 0 }))));
    for (const p of [balanced, getProfile(2)!]) {
      const plan = await makePlan(text, p, undefined, 'data.json', 'auto');
      expect(plan.meta.compression).toBe(Compression.DeflateRaw);
      expect(plan.payload.length).toBeLessThan(text.length / 3);
      const { file, engine } = await receive(transmit(plan), p);
      expect(file).toEqual(text);
      const s = engine.receiver.snapshots()[0];
      expect(s.fileSize).toBe(text.length);
      expect(s.payloadSize).toBe(plan.payload.length);
    }
  }, 60000);
});

describe('profile throughput (configured rates)', () => {
  it('OFDM raw rates are an order of magnitude above V1', () => {
    expect(profileRawBitrate(getProfile(2)!)).toBe(400);
    expect(profileRawBitrate(balanced)).toBeCloseTo(14700, 0);
    expect(profileRawBitrate(highSpeed)).toBeCloseTo(29400, 0);
  });
});

describe('V3 compression decisions', () => {
  it('skips already-compressed formats by content signature, not file name', async () => {
    const { compressedFormat } = await import('../src/utils/compression');
    const png = new Uint8Array(5000);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    expect(compressedFormat(png)).toBe('PNG');
    const r = await chooseCompression(png, 'auto'); // highly compressible bytes, but a PNG signature
    expect(r.method).toBe(Compression.None);
    expect(r.reason).toMatch(/PNG/);
    const mp4 = new Uint8Array(5000);
    mp4.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
    expect(compressedFormat(mp4)).toMatch(/MP4/);
  });
  it('judges large files on a bounded sample', async () => {
    const big = randomBytes(300 * 1024, 5);
    const r = await chooseCompression(big, 'auto');
    expect(r.method).toBe(Compression.None);
    expect(r.reason).toMatch(/sample/);
  });
});

/** V3 physical-layer additions: high-order QAM, rate 5/6, V3 burst header, adaptive bit loading. */
import { describe, expect, it } from 'vitest';
import { constellation, demapSymbol, mapSymbol, writeLlrsGeneric, type BitsPerCarrier } from '../src/dsp/constellation';
import { codedLength, convEncode, viterbiDecode } from '../src/dsp/convolutional';
import { decodeBurstHeaderV3, encodeBurstHeader, type BurstHeader } from '../src/modem/ofdm/burstHeader';
import { OfdmDemodulator } from '../src/modem/ofdm/ofdmDemodulator';
import { OfdmModulator } from '../src/modem/ofdm/ofdmModulator';
import { BOOT_HEADER_SYMBOLS_V3, groupOf, planFromBins, validateOfdm, type OfdmParams } from '../src/modem/ofdm/params';
import { addNoise, concatF32, deviceResponse, randomBytes, silence } from './helpers';
import { FEC, rawOfdmRoundTrip } from './ofdmHelpers';

const P = (over: Partial<OfdmParams> = {}): OfdmParams => ({ fftSize: 1024, cpLength: 256, loHz: 1500, hiHz: 12000, pilotSpacing: 8, bitsPerCarrier: 2, codeRate: 1, ...over });

describe('64-QAM and 256-QAM', () => {
  for (const bits of [6, 8] as BitsPerCarrier[]) {
    it(`${1 << bits}-QAM: unit power, every point demaps, Gray neighbours, LLR signs agree`, () => {
      const pts = constellation(bits);
      expect(pts.reduce((a, [x, y]) => a + x * x + y * y, 0) / pts.length).toBeCloseTo(1, 12);
      const dmin = Math.min(...pts.flatMap((a, i) => pts.map((b, j) => (i === j ? Infinity : Math.hypot(a[0] - b[0], a[1] - b[1])))));
      pts.forEach(([x, y], v) => {
        expect(demapSymbol(x, y, bits)).toBe(v);
        expect(demapSymbol(x + 0.3 * dmin, y - 0.3 * dmin, bits)).toBe(v);
        const llr = new Float32Array(bits);
        writeLlrsGeneric(llr, 0, x, y, bits, 1);
        for (let b = 0; b < bits; b++) expect(llr[b] > 0).toBe(((v >> (bits - 1 - b)) & 1) === 0);
      });
      pts.forEach((a, i) =>
        pts.forEach((b, j) => {
          if (i !== j && Math.abs(Math.hypot(a[0] - b[0], a[1] - b[1]) - dmin) < 1e-9) {
            const d = i ^ j;
            expect(d & (d - 1)).toBe(0);
          }
        }),
      );
    });
  }

  it('16-QAM mapping is unchanged from V2 (legacy compatibility)', () => {
    const q = 1 / Math.sqrt(10);
    expect(mapSymbol(0b0000, 4)).toEqual([-3 * q, -3 * q]);
    expect(mapSymbol(0b1101, 4)).toEqual([q, -q]);
  });

  it('LLRs use one consistent max-log scale across modulations', () => {
    // A point exactly at +1 (BPSK) and the matching QPSK/16-QAM outer points must give
    // LLR magnitudes equal to the true squared-distance differences.
    const o = new Float32Array(8);
    writeLlrsGeneric(o, 0, 1, 0, 1, 1);
    expect(o[0]).toBeCloseTo(4, 9); // (1+1)² − (1−1)²
    const s = Math.SQRT1_2;
    writeLlrsGeneric(o, 0, s, s, 2, 1);
    expect(o[0]).toBeCloseTo(4 * s * s, 9);
  });
});

describe('rate 5/6 convolutional code', () => {
  it('encodes to the expected length and corrects sparse soft errors', () => {
    const d = randomBytes(300, 56);
    const c = convEncode(d, 4);
    expect(c.length).toBe(codedLength(2400, 4));
    expect(c.length / 2406).toBeCloseTo(6 / 5, 2);
    const llr = Float32Array.from(c, (b) => (b ? -1 : 1));
    for (let i = 0; i < llr.length; i += 97) llr[i] *= -0.3;
    expect(viterbiDecode(llr, 300, 4)).toEqual(d);
  });
});

describe('V3 burst header', () => {
  const h: BurstHeader = {
    version: 3,
    bitsPerCarrier: 6,
    fftSize: 1024,
    cpLength: 256,
    loBin: 32,
    hiBin: 300,
    pilotSpacing: 8,
    headerParity: 8,
    bodyParity: 16,
    frameCount: 4,
    slotSize: 600,
    interleaved: true,
    codeRate: 4,
    epoch: 7,
    bitMap: [0, 1, 2, 2, 4, 4, 4, 6, 6, 6, 4, 4, 2, 2, 1, 0],
  };
  it('round-trips with RS repair and selects the V3 format automatically', () => {
    const enc = encodeBurstHeader(h);
    expect(enc.length).toBe(34);
    expect(decodeBurstHeaderV3(enc)).toEqual({ ok: true, header: h, corrected: 0 });
    const dmg = enc.slice();
    dmg[3] ^= 0x55;
    dmg[20] ^= 0x0f;
    expect(decodeBurstHeaderV3(dmg)).toMatchObject({ ok: true, corrected: 2 });
    expect(BOOT_HEADER_SYMBOLS_V3).toBe(16);
  });
  it('rejects invalid maps, rates and fields; survives fuzzing', () => {
    const bad = (over: Partial<BurstHeader>) => decodeBurstHeaderV3(encodeBurstHeader({ ...h, ...over })).ok;
    expect(bad({ bitMap: [3, ...h.bitMap!.slice(1)] })).toBe(false);
    expect(bad({ bitMap: new Array(16).fill(0) })).toBe(false);
    expect(bad({ codeRate: 5 as never })).toBe(false);
    expect(bad({ slotSize: 5000, frameCount: 20 })).toBe(false);
    for (let i = 0; i < 300; i++) expect(() => decodeBurstHeaderV3(randomBytes(34, i))).not.toThrow();
  });
});

describe('adaptive bit loading', () => {
  it('builds deterministic per-carrier allocations from a 16-group map', () => {
    const map = [0, 0, 1, 2, 2, 4, 4, 4, 4, 4, 4, 2, 2, 1, 0, 0];
    const plan = planFromBins(1024, 256, 32, 256, 8, 4, map);
    for (let j = 0; j < plan.data.length; j++) expect(plan.carrierBits[j]).toBe(map[groupOf(plan.data[j], 32, 256)]);
    expect(plan.bitsPerSymbol).toBe(Array.from(plan.carrierBits).reduce((a, b) => a + b, 0));
    expect(plan.pilots.length).toBe(29); // pilots are kept in every group, including disabled ones
    expect(validateOfdm(P({ bitMap: map }))).toEqual([]);
    expect(validateOfdm(P({ bitMap: [3, ...map.slice(1)] }))).not.toEqual([]);
  });

  const maps: Array<[string, number[], number]> = [
    ['mixed BPSK…16-QAM with disabled edges', [0, 1, 2, 2, 4, 4, 4, 4, 4, 4, 4, 4, 2, 2, 1, 0], 1],
    ['64-QAM core, rate 3/4', [2, 2, 4, 4, 6, 6, 6, 6, 6, 6, 6, 4, 4, 4, 2, 2], 3],
    ['uniform 64-QAM, rate 5/6', new Array(16).fill(6), 4],
    ['256-QAM experimental, rate 1/2', new Array(16).fill(8), 1],
  ];
  for (const [name, map, rate] of maps) {
    it(`loopback: ${name}`, () => {
      const r = rawOfdmRoundTrip(P({ bitMap: map, codeRate: rate as 1 | 3 | 4, epoch: 3 }), 3, (x) => x, { framesPerBurst: 3, frameBytes: 400, amplitude: 0.5 });
      expect(r.got.length).toBe(3);
      expect(r.byteErrors).toEqual([0, 0, 0]);
      expect(r.got[0].header.version).toBe(3);
      expect(r.got[0].header.bitMap).toEqual(map);
      expect(r.got[0].header.epoch).toBe(3);
    });
  }

  it('bit loading beats uniform 16-QAM on a channel with weak upper band (same raw rate budget)', () => {
    // Device response: strong 1.5–8 kHz, weak above 9 kHz. Load bits where SNR is.
    const ch = (x: Float32Array) => addNoise(deviceResponse(x, 48000), 0.004, 3);
    const uniform = rawOfdmRoundTrip(P({ bitsPerCarrier: 4, codeRate: 1 }), 3, ch, { framesPerBurst: 3, frameBytes: 400 });
    const loaded = rawOfdmRoundTrip(P({ bitMap: [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 2, 2, 1, 1, 0, 0], codeRate: 1 }), 3, ch, { framesPerBurst: 3, frameBytes: 400 });
    const errs = (r: typeof uniform) => (r.got.length < 3 ? Infinity : r.byteErrors.reduce((a, b) => a + b, 0));
    expect(errs(loaded)).toBe(0);
    expect(errs(loaded)).toBeLessThanOrEqual(errs(uniform));
  });

  it('V2 and V3 bursts interleaved in one stream are all decoded', () => {
    const v2 = new OfdmModulator(P());
    const v3 = new OfdmModulator(P({ bitMap: [1, 2, 2, 4, 4, 4, 4, 4, 4, 4, 4, 2, 2, 2, 1, 1], epoch: 9 }));
    const frames = [randomBytes(300, 1), randomBytes(300, 2)];
    const sig = concatF32([silence(0.2, 48000), v2.renderBurst(frames, FEC), silence(0.05, 48000), v3.renderBurst(frames, FEC), silence(0.05, 48000), v2.renderBurst(frames, FEC), silence(0.2, 48000)]);
    const versions: number[] = [];
    const d = new OfdmDemodulator({ burst: (p, hd) => (expect(p.subarray(0, 300)).toEqual(frames[0]), versions.push(hd.version ?? 2)) });
    d.push(sig);
    expect(versions).toEqual([2, 3, 2]);
  });
});

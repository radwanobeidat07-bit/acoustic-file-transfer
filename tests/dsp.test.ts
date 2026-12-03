import { describe, expect, it } from 'vitest';
import { bytesToValues, constellation, demapSymbol, mapSymbol, valuesToBytes, type BitsPerCarrier } from '../src/dsp/constellation';
import { dft, FFT, getFFT } from '../src/dsp/fft';
import { deinterleave, interleave } from '../src/dsp/interleaver';
import { resampleBuffer, Resampler } from '../src/dsp/resampler';
import { mulberry32 } from '../src/utils/hash';
import { randomBytes } from './helpers';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  expect(m).toBeLessThan(tol);
};

describe('FFT', () => {
  it('matches a reference DFT for random input at several sizes', () => {
    const r = mulberry32(1);
    for (const n of [2, 8, 64, 256, 512, 1024]) {
      const re = Float64Array.from({ length: n }, () => r() - 0.5);
      const im = Float64Array.from({ length: n }, () => r() - 0.5);
      const ref = dft(re, im);
      const fr = re.slice();
      const fi = im.slice();
      getFFT(n).forward(fr, fi);
      close(fr, ref.re, 1e-9 * n);
      close(fi, ref.im, 1e-9 * n);
    }
  });

  it('known vectors: impulse -> flat, constant -> DC, single tone -> one bin', () => {
    const n = 16;
    const f = new FFT(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re[0] = 1;
    f.forward(re, im);
    close(re, new Float64Array(n).fill(1), 1e-12);
    close(im, new Float64Array(n), 1e-12);
    const c = new Float64Array(n).fill(1);
    const ci = new Float64Array(n);
    f.forward(c, ci);
    expect(c[0]).toBeCloseTo(n, 12);
    close(c.subarray(1), new Float64Array(n - 1), 1e-12);
    const t = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 3 * i) / n));
    const ti = new Float64Array(n);
    f.forward(t, ti);
    expect(t[3]).toBeCloseTo(n / 2, 10);
    expect(t[n - 3]).toBeCloseTo(n / 2, 10);
  });

  it('round-trips forward/inverse to machine precision', () => {
    const r = mulberry32(2);
    const n = 512;
    const re = Float64Array.from({ length: n }, () => r());
    const im = Float64Array.from({ length: n }, () => r());
    const a = re.slice();
    const b = im.slice();
    getFFT(n).forward(a, b);
    getFFT(n).inverse(a, b);
    close(a, re, 1e-12);
    close(b, im, 1e-12);
  });

  it('a Hermitian-symmetric spectrum gives a purely real signal', () => {
    const n = 512;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    const r = mulberry32(3);
    for (let k = 16; k < 128; k++) {
      re[k] = r() - 0.5;
      im[k] = r() - 0.5;
      re[n - k] = re[k];
      im[n - k] = -im[k];
    }
    getFFT(n).inverse(re, im);
    close(im, new Float64Array(n), 1e-15);
  });

  it('rejects non-power-of-two sizes', () => {
    expect(() => new FFT(500)).toThrow();
  });
});

describe('constellations', () => {
  for (const bits of [1, 2, 4] as BitsPerCarrier[]) {
    it(`${bits}-bit: unit average power, exact demapping of every point, Gray neighbours`, () => {
      const pts = constellation(bits);
      const power = pts.reduce((a, [x, y]) => a + x * x + y * y, 0) / pts.length;
      expect(power).toBeCloseTo(1, 12);
      pts.forEach(([x, y], v) => expect(demapSymbol(x, y, bits)).toBe(v));
      // Noisy points still decode to the nearest symbol.
      pts.forEach(([x, y], v) => expect(demapSymbol(x * 1.1 + 0.05, y * 0.9 - 0.05, bits)).toBe(v));
      // Gray property: the nearest neighbours differ by exactly one bit.
      const dmin = Math.min(...pts.flatMap((a, i) => pts.map((b, j) => (i === j ? Infinity : Math.hypot(a[0] - b[0], a[1] - b[1])))));
      pts.forEach((a, i) =>
        pts.forEach((b, j) => {
          if (i !== j && Math.abs(Math.hypot(a[0] - b[0], a[1] - b[1]) - dmin) < 1e-9) {
            const x = i ^ j;
            expect(x & (x - 1)).toBe(0);
          }
        }),
      );
    });
  }

  it('documented QPSK and 16-QAM mapping', () => {
    const s = Math.SQRT1_2;
    expect(mapSymbol(0, 2)).toEqual([s, s]);
    expect(mapSymbol(3, 2)).toEqual([-s, -s]);
    const q = 1 / Math.sqrt(10);
    expect(mapSymbol(0b0000, 4)).toEqual([-3 * q, -3 * q]);
    expect(mapSymbol(0b1010, 4)).toEqual([3 * q, 3 * q]);
    expect(mapSymbol(0b1101, 4)).toEqual([q, -q]);
  });

  it('bit packing round-trips for 1, 2, 3 and 4 bits per value', () => {
    const data = new Uint8Array(256).map((_, i) => i);
    for (const bits of [1, 2, 3, 4]) {
      const count = Math.ceil((data.length * 8) / bits);
      const v = bytesToValues(data, bits, count + 5);
      expect(valuesToBytes(v, bits, data.length)).toEqual(data);
    }
  });
});

describe('interleaver', () => {
  it('is a bijection and spreads adjacent bytes', () => {
    const d = randomBytes(1000, 4);
    const x = interleave(d);
    expect(x).not.toEqual(d);
    expect(deinterleave(x)).toEqual(d);
    // A burst of 50 consecutive on-air bytes lands at widely separated positions.
    const idx = new Uint8Array(1000).map((_, i) => i & 0xff);
    const inv = deinterleave(new Uint8Array(1000).map((_, i) => (i >= 300 && i < 350 ? 1 : 0)));
    const hit = [...inv].map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
    expect(hit.length).toBe(50);
    expect(Math.max(...hit) - Math.min(...hit)).toBeGreaterThan(800);
    expect(idx.length).toBe(1000);
  });
});

describe('resampler', () => {
  const tone = (f: number, sr: number, n: number) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * f * i) / sr));

  it('converts 44.1 kHz -> 48 kHz preserving an in-band tone (<-40 dB error)', () => {
    const x = tone(3000, 44100, 44100);
    const y = resampleBuffer(x, 44100, 48000);
    expect(Math.abs(y.length - 48000)).toBeLessThan(2);
    const ref = tone(3000, 48000, 48000);
    let err = 0;
    let sig = 0;
    for (let i = 2000; i < 46000; i++) {
      err += (y[i] - ref[i]) ** 2;
      sig += ref[i] ** 2;
    }
    expect(10 * Math.log10(err / sig)).toBeLessThan(-40);
  });

  it('removes content above the target Nyquist when downsampling (anti-aliasing)', () => {
    const x = tone(30000, 96000, 96000); // above the 24 kHz target Nyquist: would alias to 18 kHz
    const y = resampleBuffer(x, 96000, 48000);
    const rms = Math.sqrt(y.slice(2000, 46000).reduce((a, v) => a + v * v, 0) / 44000);
    expect(rms).toBeLessThan(0.01);
  });

  it('is independent of input chunking', () => {
    const x = tone(1234, 44100, 20000);
    const a = new Resampler(44100, 48000).push(x);
    const r = new Resampler(44100, 48000);
    const parts: number[] = [];
    const rnd = mulberry32(5);
    for (let o = 0; o < x.length; ) {
      const n = 1 + Math.floor(rnd() * 3000);
      parts.push(...r.push(x.subarray(o, o + n)));
      o += n;
    }
    close(Float32Array.from(parts), a, 1e-6);
  });
});

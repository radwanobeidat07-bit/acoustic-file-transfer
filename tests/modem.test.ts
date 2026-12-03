import { describe, expect, it } from 'vitest';
import { bytesToSymbols, MfskModulator, symbolsToBytes } from '../src/modem/mfskModulator';
import { getMfskProfile, MFSK_PROFILES, validateParams } from '../src/modem/profiles';
import { concatF32, randomBytes, rawModemRoundTrip, silence } from './helpers';

const standard = getMfskProfile(2)!.modem;

describe('symbol packing', () => {
  for (const bits of [1, 2, 3, 4]) {
    it(`round-trips all byte values at ${bits} bits/symbol`, () => {
      const data = new Uint8Array(256).map((_, i) => i);
      const syms = bytesToSymbols(data, bits);
      expect(syms.length).toBe(Math.ceil((256 * 8) / bits));
      expect(Math.max(...syms)).toBeLessThan(1 << bits);
      expect(symbolsToBytes(syms, bits, 256)).toEqual(data);
    });
  }

  it('packs MSB first', () => {
    expect([...bytesToSymbols(new Uint8Array([0b11011000]), 2)]).toEqual([3, 1, 2, 0]);
    expect([...bytesToSymbols(new Uint8Array([0xff, 0x00]), 3)]).toEqual([7, 7, 6, 0, 0, 0]);
  });
});

describe('profiles', () => {
  for (const p of MFSK_PROFILES) {
    it(`${p.name} is valid at 44.1 and 48 kHz`, () => {
      expect(validateParams(p.modem, 44100)).toEqual([]);
      expect(validateParams(p.modem, 48000)).toEqual([]);
    });
  }
});

describe('modulator', () => {
  it('produces bounded, deterministic output of the expected length', () => {
    const mod = new MfskModulator(standard, 48000, 0.7);
    const data = randomBytes(50, 3);
    const a = mod.renderFrame(data);
    const b = mod.renderFrame(data);
    expect(a).toEqual(b);
    expect(a.length).toBe(mod.frameSampleCount(50));
    expect(a.length).toBe(Math.round((32 + 200) * 240));
    let peak = 0;
    for (const v of a) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThanOrEqual(0.7 + 1e-6);
    expect(peak).toBeGreaterThan(0.69);
  });
});

describe('digital loopback (raw modem)', () => {
  for (const p of MFSK_PROFILES) {
    for (const sr of [44100, 48000]) {
      it(`${p.name} @ ${sr} Hz recovers random frames exactly`, () => {
        const frames = [randomBytes(64, 1), randomBytes(64, 2), randomBytes(64, 3)];
        const { frames: got } = rawModemRoundTrip(
          p.modem,
          frames,
          (r, s) => concatF32([silence(0.37, s), r[0], silence(0.05, s), r[1], silence(0.2, s), r[2], silence(0.3, s)]),
          { sampleRate: sr },
        );
        expect(got).toEqual(frames);
      });
    }
  }

  it('recovers a frame containing every byte value', () => {
    const all = new Uint8Array(256).map((_, i) => i);
    const { frames: got } = rawModemRoundTrip(standard, [all], (r, s) => concatF32([silence(0.1, s), r[0], silence(0.1, s)]));
    expect(got).toEqual([all]);
  });
});

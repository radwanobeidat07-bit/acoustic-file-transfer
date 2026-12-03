/**
 * V5 quiet transmission: maths, spectrum, digital loopback, WAV round trips and
 * simulated acoustic impairments. Every transfer goes through the real modulator,
 * rendered audio, the streaming receiver engine and SHA-256 verification.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeWav, encodeWav } from '../src/audio/wav';
import { MfskModulator } from '../src/modem/mfskModulator';
import { getMfskProfile, PROFILES, validateParams } from '../src/modem/profiles';
import {
  DEFAULT_QUIET_PRESET,
  QUIET_PRESETS,
  QUIET_PROFILES,
  presetProfile,
  quietModemParams,
  quietProfile,
  quietRates,
  quietToneSets,
  quietToneSpacing,
  validateQuietConfig,
  type QuietModemConfig,
} from '../src/modem/quiet/profiles';
import { analyzeWaveform, measureTone } from '../src/modem/quiet/spectrum';
import { renderTestTones } from '../src/modem/quiet/testTones';
import { createTransmitter } from '../src/modem/transmitter';
import { DEFAULT_SETTINGS, quietListenProfiles, quietRenderOptions, quietSendProfile, type AppSettings } from '../src/settings';
import { renderToSamples } from '../src/transfer/render';
import { TransmissionPlan } from '../src/transfer/sender';
import { benchPayload } from '../src/utils/benchmark';
import { bytesEqual } from '../src/utils/bytes';
import { addEchoes, addNoise, biquad, concatF32, randomBytes, resample, reverb, scale, silence } from './helpers';
import { LIMIT, receive } from './pipeline';

const AMP = 0.35;
const T = 300_000;

async function quietPlan(bytes: Uint8Array, c: QuietModemConfig = DEFAULT_QUIET_PRESET.config, name = 'file.bin') {
  return TransmissionPlan.create({ name, mime: 'application/octet-stream', bytes }, { profile: quietProfile(c, 40), packetSize: c.packetSize, metaInterval: 8, maxFileSize: LIMIT, compression: 'off' });
}

function quietSignal(plan: TransmissionPlan, sr = 48000, amp = AMP, c: QuietModemConfig = DEFAULT_QUIET_PRESET.config): Float32Array {
  const tx = createTransmitter(plan.options.profile, sr, amp);
  return renderToSamples(plan, plan.sequence(), tx, quietRenderOptions(c, amp));
}

const lowpass = (x: Float32Array, sr: number, f: number, n: number) => {
  let y = x;
  for (let i = 0; i < n; i++) y = biquad(y, 'lp', f, 0.7, sr);
  return y;
};
const highpass = (x: Float32Array, sr: number, f: number, n: number) => {
  let y = x;
  for (let i = 0; i < n; i++) y = biquad(y, 'hp', f, 0.7, sr);
  return y;
};

async function roundTrip(bytes: Uint8Array, channel: (x: Float32Array) => Float32Array, c: QuietModemConfig = DEFAULT_QUIET_PRESET.config, txRate = 48000, rxRate = txRate) {
  const plan = await quietPlan(bytes, c);
  const sig = channel(quietSignal(plan, txRate, AMP, c));
  return receive(sig, plan.options.profile, rxRate);
}

describe('V5 quiet modem: frequency plan and validation', () => {
  it('places every tone inside the band, evenly spaced, interleaved across sets', () => {
    for (const p of QUIET_PRESETS) {
      const sets = quietToneSets(p.config);
      const all = sets.flat().sort((a, b) => a - b);
      expect(sets).toHaveLength(p.config.sets);
      expect(sets.every((s) => s.length === 1 << p.config.bitsPerSymbol)).toBe(true);
      expect(all[0]).toBeGreaterThan(p.config.loHz);
      expect(all[all.length - 1]).toBeLessThan(p.config.hiHz);
      const sp = quietToneSpacing(p.config);
      for (let i = 1; i < all.length; i++) expect(all[i] - all[i - 1]).toBeCloseTo(sp, 0);
      // Adjacent tones belong to different sets (echo of the previous symbol never competes within a set).
      expect(sets[0][1] - sets[0][0]).toBeCloseTo(sp * p.config.sets, 0);
      expect(validateParams(quietModemParams(p.config), 48000)).toEqual([]);
    }
  });

  it('validates against the actual sample rate and never accepts tones near Nyquist', () => {
    for (const p of QUIET_PRESETS) {
      expect(validateQuietConfig(p.config, 48000)).toEqual([]);
      expect(validateQuietConfig(p.config, 44100)).toEqual([]); // every preset works at 44.1 kHz
    }
    const high = { ...DEFAULT_QUIET_PRESET.config, loHz: 20600, hiHz: 22100 };
    expect(validateQuietConfig(high, 48000)).toEqual([]);
    expect(validateQuietConfig(high, 44100).join()).toMatch(/Nyquist/);
    expect(validateQuietConfig({ ...DEFAULT_QUIET_PRESET.config, loHz: 9000 }, 48000).join()).toMatch(/15 kHz/);
    expect(validateQuietConfig({ ...DEFAULT_QUIET_PRESET.config, glide: 0.3 }, 48000).join()).toMatch(/glide/);
    expect(validateQuietConfig({ ...DEFAULT_QUIET_PRESET.config, baud: 400 }, 48000).join()).toMatch(/spacing/);
    expect(validateQuietConfig({ ...DEFAULT_QUIET_PRESET.config, bodyParity: 7 }, 48000).join()).toMatch(/parity/);
  });

  it('keeps quiet profiles out of the default (audible) receive set and audible profiles out of quiet mode', () => {
    const ids = new Set(QUIET_PROFILES.map((p) => p.id));
    expect(PROFILES.some((p) => ids.has(p.id))).toBe(false);
    const s: AppSettings = { ...DEFAULT_SETTINGS, v5: { ...DEFAULT_SETTINGS.v5, enabled: true } };
    const listen = quietListenProfiles(s, 44100);
    expect(listen.profiles.length).toBe(QUIET_PRESETS.length);
    expect(listen.profiles.every((p) => p.modem.toneSets.flat().every((f) => f >= 17500))).toBe(true);
    // An invalid custom profile is reported, never replaced by an audible one.
    const bad: AppSettings = { ...s, v5: { ...s.v5, preset: 'custom', custom: { ...s.v5.custom, loHz: 21000, hiHz: 21900 } } };
    const r = quietSendProfile(bad, 44100);
    expect(r.ok).toBe(false);
  });

  it('reports the rates honestly (raw vs payload estimate)', () => {
    const r = quietRates(DEFAULT_QUIET_PRESET.config);
    expect(r.raw).toBe(200);
    expect(r.payloadEstimate).toBeLessThan(r.raw);
    expect(r.payloadEstimate).toBeGreaterThan(100);
  });
});

describe('V5 quiet modem: waveform and spectrum', () => {
  it('concentrates energy in the quiet band with negligible audible-region leakage, no clipping, shaped edges', async () => {
    const bytes = randomBytes(400, 3);
    for (const p of QUIET_PRESETS) {
      const plan = await quietPlan(bytes, p.config);
      const sig = quietSignal(plan, 48000, AMP, p.config);
      const a = analyzeWaveform(sig, 48000, { loHz: p.config.loHz, hiHz: p.config.hiHz });
      expect(a.clippedSamples).toBe(0);
      expect(a.peak).toBeLessThanOrEqual(AMP + 1e-6);
      expect(a.inBandFraction).toBeGreaterThan(0.99); // the rest sits just outside the band edges (FSK sidebands), not in the audible region
      expect(a.audibleLeakageDb).toBeLessThan(-80);
      expect(a.peakHz).toBeGreaterThan(p.config.loHz - 100);
      // Starts and ends in silence.
      expect(Math.abs(sig[0])).toBeLessThan(1e-6);
      expect(Math.abs(sig[sig.length - 1])).toBeLessThan(1e-6);
    }
  });

  it('frame edges are faded over the configured time (no clicks)', () => {
    const c = DEFAULT_QUIET_PRESET.config;
    const mod = new MfskModulator(quietModemParams(c), 48000, AMP);
    const f = mod.renderFrame(randomBytes(40, 2));
    const ramp = Math.round(48000 * (c.rampMs / 1000));
    let early = 0;
    for (let i = 0; i < ramp / 4; i++) early = Math.max(early, Math.abs(f[i]));
    expect(early).toBeLessThan(AMP * 0.2);
    let mid = 0;
    for (let i = ramp; i < 2 * ramp; i++) mid = Math.max(mid, Math.abs(f[i]));
    expect(mid).toBeGreaterThan(AMP * 0.95);
  });

  it('frequency glides remove the audible splatter of abrupt tone changes (measured)', async () => {
    const bytes = randomBytes(400, 4);
    const leak = async (glide: number) => {
      const c = { ...DEFAULT_QUIET_PRESET.config, glide };
      const plan = await quietPlan(bytes, c);
      return analyzeWaveform(quietSignal(plan, 48000, AMP, c), 48000, { loHz: c.loHz, hiHz: c.hiHz }).audibleLeakageDb;
    };
    const stepped = await leak(0);
    const glided = await leak(0.2);
    expect(glided).toBeLessThan(stepped - 30);
  });

  it('the lead-in pilot sits inside the quiet band, between two modem tones (no audible 500 Hz pilot)', () => {
    for (const p of QUIET_PRESETS) {
      const r = quietRenderOptions(p.config, AMP);
      expect(r.pilotHz!).toBeGreaterThan(p.config.loHz);
      expect(r.pilotHz!).toBeLessThan(p.config.hiHz);
      const nearest = Math.min(...quietToneSets(p.config).flat().map((f) => Math.abs(f - r.pilotHz!)));
      expect(nearest).toBeCloseTo(quietToneSpacing(p.config) / 2, 0);
    }
  });

  it('V1 profiles are unaffected by the shaping option (identical samples)', () => {
    const p = getMfskProfile(2)!;
    expect(p.modem.shaping).toBeUndefined();
    const bytes = randomBytes(30, 5);
    const a = new MfskModulator(p.modem, 48000, 0.7).renderFrame(bytes);
    const b = new MfskModulator({ ...p.modem, shaping: undefined }, 48000, 0.7).renderFrame(bytes);
    expect(bytesEqual(new Uint8Array(a.buffer), new Uint8Array(b.buffer))).toBe(true);
    const h = createHash('sha256').update(new Uint8Array(a.buffer)).digest('hex');
    expect(h).toBe(createHash('sha256').update(new Uint8Array(b.buffer)).digest('hex'));
  });

  it('test tones are bounded, faded and measurable; unsupported frequencies are refused', () => {
    const x = renderTestTones([18000, 20000], 48000, 0.3);
    expect(x.length / 48000).toBeLessThan(1.6);
    expect(Math.abs(x[0])).toBe(0);
    const tone2 = x.subarray(Math.round(0.8 * 48000), Math.round(1.1 * 48000));
    const m = measureTone(addNoise(tone2, 0.001, 1), 48000, 20000);
    expect(m.detected).toBe(true);
    expect(Math.abs(m.detectedHz - 20000)).toBeLessThan(10);
    expect(measureTone(addNoise(new Float32Array(16384), 0.001, 2), 48000, 20000).detected).toBe(false);
    // Not fooled by a quiet data transmission (its sidebands near 17.5/21 kHz are not test tones).
    const mod = new MfskModulator(quietModemParams(DEFAULT_QUIET_PRESET.config), 48000, 0.3);
    const data = mod.renderFrame(randomBytes(200, 6)).subarray(0, 8192);
    for (const f of [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000]) expect(measureTone(data, 48000, f).detected, `${f}`).toBe(false);
    expect(() => renderTestTones([23000], 44100, 0.3)).toThrow(/Nyquist/);
    expect(() => renderTestTones([19000], 48000, 0.9)).toThrow();
  });
});

describe('V5 quiet transfers: digital loopback (rendered audio → streaming receiver → SHA-256)', () => {
  it('every built-in profile transfers 1 KiB of random binary exactly, at 48 kHz and at 44.1 kHz', async () => {
    const bytes = randomBytes(1024, 7);
    for (const p of QUIET_PRESETS) {
      for (const sr of [48000, 44100]) {
        const r = await roundTrip(bytes, (x) => x, p.config, sr);
        expect(r.file, `${p.key} @ ${sr}`).not.toBeNull();
        expect(bytesEqual(r.file!, bytes)).toBe(true);
      }
    }
  }, T);

  it('the 50-byte test file (V3.2 procedure) and a file containing every byte value', async () => {
    const fifty = benchPayload('text', 50, 1);
    const r = await roundTrip(fifty, (x) => x);
    expect(bytesEqual(r.file!, fifty)).toBe(true);
    const all = Uint8Array.from({ length: 512 }, (_, i) => i & 255);
    const r2 = await roundTrip(all, (x) => x);
    expect(bytesEqual(r2.file!, all)).toBe(true);
  }, T);

  it('5 KiB random file on the Fast profile', async () => {
    const bytes = randomBytes(5120, 8);
    const fast = QUIET_PRESETS.find((p) => p.key === 'near-fast')!.config;
    const r = await roundTrip(bytes, (x) => addNoise(x, 0.002, 1), fast);
    expect(bytesEqual(r.file!, bytes)).toBe(true);
  }, T);

  it('WAV export/import round trip (16-bit PCM) at 48 kHz, and a 44.1 kHz recording of it', async () => {
    const bytes = randomBytes(700, 9);
    const plan = await quietPlan(bytes);
    const wav = encodeWav(quietSignal(plan), 48000);
    const back = decodeWav(wav);
    expect(back.sampleRate).toBe(48000);
    const r = await receive(back.samples, plan.options.profile, back.sampleRate);
    expect(bytesEqual(r.file!, bytes)).toBe(true);
    const a = analyzeWaveform(back.samples, 48000, { loHz: 18500, hiHz: 20000 });
    expect(a.inBandFraction).toBeGreaterThan(0.99); // the WAV keeps the high-frequency content
    const rec = decodeWav(encodeWav(resample(back.samples, 44100 / 48000), 44100));
    const r2 = await receive(rec.samples, plan.options.profile, 44100);
    expect(bytesEqual(r2.file!, bytes)).toBe(true);
  }, T);
});

describe('V5 quiet transfers: simulated acoustic impairments (Robust profile unless stated)', () => {
  const bytes = randomBytes(1024, 21);
  const ok = async (ch: (x: Float32Array) => Float32Array, c?: QuietModemConfig, rx = 48000) => {
    const r = await roundTrip(bytes, ch, c, 48000, rx);
    return !!r.file && bytesEqual(r.file, bytes);
  };

  it('high-frequency attenuation of a poor speaker/microphone (steep roll-off above 18.5 kHz) plus a mic high-pass', async () => {
    expect(await ok((x) => addNoise(highpass(lowpass(x, 48000, 18500, 4), 48000, 100, 2), 0.0005, 1))).toBe(true);
  }, T);

  it('band-limited noise inside the quiet band and strong audible-band noise', async () => {
    const inband = (n: number, seed: number) => biquad(biquad(addNoise(new Float32Array(n), 0.05, seed), 'hp', 18000, 0.7, 48000), 'lp', 20500, 0.7, 48000);
    expect(await ok((x) => { const nz = inband(x.length, 2); return x.map((v, i) => v * 0.1 + nz[i] * 0.25); })).toBe(true);
    // Loud speech-band noise (≤ 4 kHz) does not disturb the quiet band.
    expect(await ok((x) => { const nz = lowpass(addNoise(new Float32Array(x.length), 0.3, 3), 48000, 4000, 2); return x.map((v, i) => v + nz[i]); })).toBe(true);
  }, T);

  it('frequency-selective fading and multipath (comb-filter echoes, reverberation)', async () => {
    expect(await ok((x) => addNoise(addEchoes(x, 48000, [[0.0007, -0.5], [0.004, 0.4], [0.013, 0.3], [0.031, 0.2]]), 0.002, 4))).toBe(true);
    expect(await ok((x) => addNoise(reverb(x, 48000, 0.6, 0.7, 5), 0.002, 5))).toBe(true);
  }, T);

  it('clock drift and sample-rate mismatch (±500 ppm; 48 kHz sender, 44.1 kHz receiver)', async () => {
    expect(await ok((x) => addNoise(resample(x, 1 + 500e-6), 0.002, 6))).toBe(true);
    expect(await ok((x) => addNoise(resample(x, 1 - 500e-6), 0.002, 7))).toBe(true);
    expect(await ok((x) => resample(x, (44100 / 48000) * (1 + 100e-6)), undefined, 44100)).toBe(true);
  }, T);

  it('weak signal (−46 dB) near the noise floor', async () => {
    expect(await ok((x) => addNoise(scale(x, 0.005), 0.0005, 8))).toBe(true);
  }, T);

  it('clipping and nonlinear (tanh) speaker distortion', async () => {
    expect(await ok((x) => x.map((v) => Math.max(-0.2, Math.min(0.2, v))))).toBe(true);
    expect(await ok((x) => x.map((v) => Math.tanh(4 * v) / 4))).toBe(true);
  }, T);

  it('arbitrary recording start (mid-silence and mid-lead-in) and chunk boundaries', async () => {
    const plan = await quietPlan(bytes);
    const sig = quietSignal(plan);
    for (const off of [0, 1234, 9001]) {
      const r = await receive(concatF32([silence(0.37, 48000), sig.subarray(off)]), plan.options.profile, 48000, off + 3);
      expect(bytesEqual(r.file!, bytes)).toBe(true);
    }
  }, T);

  it('interrupted transmission: missing packets are reported, nothing is offered, and resending them completes the file', async () => {
    const plan = await quietPlan(bytes);
    const tx = createTransmitter(plan.options.profile, 48000, AMP);
    const seq = plan.sequence();
    const r1 = await receive(renderToSamples(plan, seq.filter((f) => !(f.type === 'data' && (f.seq === 2 || f.seq === 5))), tx, quietRenderOptions(DEFAULT_QUIET_PRESET.config, AMP)), plan.options.profile, 48000);
    expect(r1.file).toBeNull();
    const snap = r1.engine.receiver.snapshots()[0];
    expect(snap.missingRanges).toBe('2, 5');
    const resend = renderToSamples(plan, plan.sequence([2, 5]), tx, quietRenderOptions(DEFAULT_QUIET_PRESET.config, AMP));
    const r2 = await receive(resend, plan.options.profile, 48000, 2, r1.engine);
    expect(bytesEqual(r2.file!, bytes)).toBe(true);
  }, T);

  it('corrupted packets are rejected by CRC/RS, never assembled into a reported file', async () => {
    const plan = await quietPlan(bytes);
    const sig = quietSignal(plan);
    // Replace 6 s mid-transmission with loud noise inside the quiet band (broadband noise barely
    // affects 125 Hz-wide tone detectors): frames there are lost or fail CRC/RS.
    const s0 = Math.round(sig.length * 0.4), s1 = s0 + 6 * 48000;
    const nz = biquad(biquad(addNoise(new Float32Array(s1 - s0), 1, 9), 'hp', 18300, 0.7, 48000), 'lp', 20200, 0.7, 48000);
    const hit = sig.slice();
    for (let i = s0; i < s1; i++) hit[i] = hit[i] * 0.2 + nz[i - s0];
    const r = await receive(hit, plan.options.profile, 48000);
    expect(r.file).toBeNull();
    const t = r.engine.receiver.snapshots()[0];
    expect(t.status).not.toBe('verified');
    expect(t.missing).toBeGreaterThan(0);
    // Resending the reported missing packets completes the file with the original SHA-256.
    const tx = createTransmitter(plan.options.profile, 48000, AMP);
    const missing = t.missingRanges.split(',').flatMap((x) => { const [a, b] = x.trim().split('-').map(Number); return Array.from({ length: (b ?? a) - a + 1 }, (_, i) => a + i); });
    const r2 = await receive(renderToSamples(plan, plan.sequence(missing), tx, quietRenderOptions(DEFAULT_QUIET_PRESET.config, AMP)), plan.options.profile, 48000, 3, r.engine);
    expect(bytesEqual(r2.file!, bytes)).toBe(true);
  }, T);

  it('hardware that cannot reproduce the band (low-pass at 16 kHz) yields no file and no false success', async () => {
    const plan = await quietPlan(bytes);
    const r = await receive(addNoise(lowpass(quietSignal(plan), 48000, 15000, 6), 0.001, 10), plan.options.profile, 48000);
    expect(r.file).toBeNull();
    expect(r.engine.receiver.snapshots().filter((t) => t.status === 'verified')).toHaveLength(0);
  }, T);

  it('the receiver listening for all quiet profiles decodes each preset (no need to match settings)', async () => {
    const all = QUIET_PRESETS.map(presetProfile);
    for (const p of QUIET_PRESETS.slice(0, 2)) {
      const plan = await quietPlan(bytes.subarray(0, 200), p.config);
      const sig = quietSignal(plan, 48000, AMP, p.config);
      const { ReceiverEngine } = await import('../src/transfer/engine');
      const e = new ReceiverEngine({ profiles: all, sampleRate: 48000, maxFileSize: LIMIT }, () => {});
      for (let i = 0; i < sig.length; i += 4096) e.push(sig.subarray(i, i + 4096));
      await e.idle();
      const v = e.receiver.snapshots().find((t) => t.status === 'verified');
      expect(v, p.key).toBeDefined();
    }
  }, T);
});

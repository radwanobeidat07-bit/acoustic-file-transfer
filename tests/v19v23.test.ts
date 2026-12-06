/** V19 delta synchronisation and V23 data capsules (unit tests and SIMULATED waveform channels). */
import { describe, expect, it } from 'vitest';
import { applyDelta, buildDelta, buildManifest, decodeManifest, encodeManifest, DeltaError } from '../src/platform/delta';
import { capsulePlan, isCapsule, openCapsule, renderCapsule, sealCapsule, SPEAKER_PROFILE } from '../src/platform/capsule';
import { decodeWav } from '../src/audio/wav';
import { Q6_BANDS, SPEECH_BAND } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { addNoise, randomBytes, resample } from './helpers';

function edit(base: Uint8Array, seed: number): Uint8Array {
  const out = Array.from(base);
  let s = seed;
  const r = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let k = 0; k < 4; k++) {
    const pos = Math.floor(r() * out.length);
    const kind = k % 3;
    if (kind === 0) out.splice(pos, 0, ...Array.from({ length: 1 + Math.floor(r() * 40) }, () => Math.floor(r() * 256)));
    else if (kind === 1) out.splice(pos, 1 + Math.floor(r() * 30));
    else for (let i = 0; i < 10 && pos + i < out.length; i++) out[pos + i] ^= 0x55;
  }
  return new Uint8Array(out);
}

describe('V19 delta synchronisation', () => {
  it('rebuilds edited files exactly; delta is much smaller than the file for small edits', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const base = randomBytes(20000 + seed * 3000, seed);
      const target = edit(base, seed);
      const m = decodeManifest(encodeManifest(buildManifest(base)))!;
      const d = buildDelta(m, target);
      expect(applyDelta(base, d)).toEqual(target);
      expect(d.length).toBeLessThan(target.length / 4);
    }
  });

  it('handles empty, tiny, identical and completely different files', () => {
    for (const [a, b] of [[new Uint8Array(0), randomBytes(50, 1)], [randomBytes(50, 2), new Uint8Array(0)], [randomBytes(5000, 3), randomBytes(5000, 3)], [randomBytes(3000, 4), randomBytes(3000, 5)]] as const) {
      const d = buildDelta(buildManifest(a), b);
      expect(applyDelta(a, d)).toEqual(b);
    }
  });

  it('text with insertions near the start (block alignment shifts)', () => {
    const base = new TextEncoder().encode('line of source code;\n'.repeat(800));
    const target = new TextEncoder().encode('// new header\n' + 'line of source code;\n'.repeat(800) + 'appended;\n');
    const d = buildDelta(buildManifest(base), target);
    expect(applyDelta(base, d)).toEqual(target);
    expect(d.length).toBeLessThan(600);
  });

  it('refuses a delta for a different base, and a corrupted delta', () => {
    const base = randomBytes(8000, 7);
    const d = buildDelta(buildManifest(base), edit(base, 7));
    expect(() => applyDelta(randomBytes(8000, 8), d)).toThrow(DeltaError);
    const bad = d.slice();
    bad[bad.length - 3] ^= 1;
    expect(() => applyDelta(base, bad)).toThrow(DeltaError);
    expect(decodeManifest(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe('V23 encrypted capsules', () => {
  it('seal/open round trip; wrong password and tampering fail', async () => {
    const f = { name: 'notes – ملاحظات.txt', mime: 'text/plain', bytes: randomBytes(3000, 9) };
    const c = await sealCapsule(f, 'correct horse', 20000);
    expect(isCapsule(c)).toBe(true);
    expect(await openCapsule(c, 'correct horse')).toEqual(f);
    await expect(openCapsule(c, 'wrong')).rejects.toThrow(/wrong password/);
    const t = c.slice();
    t[t.length - 1] ^= 1;
    await expect(openCapsule(t, 'correct horse')).rejects.toThrow();
  });
});

async function decodeWavFile(wav: Uint8Array, bands = [...Q6_BANDS, SPEECH_BAND], channel?: (x: Float32Array, sr: number) => { x: Float32Array; sr: number }) {
  const d = decodeWav(wav);
  let x = d.samples, sr = d.sampleRate;
  if (channel) ({ x, sr } = channel(x, sr));
  const files: Uint8Array[] = [];
  const e = new ReceiverEngine({ profiles: [], sampleRate: sr, maxFileSize: 1 << 20, quiet6: bands }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') files.push(ev.event.file);
  });
  for (let o = 0; o < x.length; o += 4096) e.push(x.subarray(o, o + 4096));
  await e.idle();
  return files;
}

describe('V23/V21 capsule recordings (simulation)', () => {
  it('quiet capsule WAV decodes back to the exact file', async () => {
    const f = { name: 'a.bin', mime: 'application/octet-stream', bytes: randomBytes(900, 11) };
    const r = renderCapsule(await capsulePlan(f, 'quiet', 1 << 20), 0.35);
    expect(r.seconds).toBeGreaterThan(1);
    const files = await decodeWavFile(r.wav);
    expect(files[0]).toEqual(f.bytes);
  });

  it('speaker-compatible capsule survives a lossy-codec-like chain; the quiet capsule does not', async () => {
    const f = { name: 'event.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Conference schedule: keynote 09:00, hall B. '.repeat(12)) };
    // Low-pass at ~7 kHz (narrowband codec / small PA speaker), resample to 44.1 kHz, 8-bit quantisation, noise.
    const lossy = (x: Float32Array, sr: number) => {
      // Windowed-sinc FIR low-pass, 7 kHz cut-off (Blackman, 201 taps): a sharp codec-like band limit.
      const taps = 201, fc = 7000 / sr, h = new Float32Array(taps);
      for (let k = 0; k < taps; k++) {
        const n = k - (taps - 1) / 2;
        const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
        h[k] = sinc * (0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (taps - 1)));
      }
      const lp = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) {
        let acc = 0;
        for (let k = 0; k < taps; k++) { const j = i - k; if (j >= 0) acc += h[k] * x[j]; }
        lp[i] = acc;
      }
      const rs = resample(lp, 44100 / sr);
      for (let i = 0; i < rs.length; i++) rs[i] = Math.round(rs[i] * 127) / 127;
      return { x: addNoise(rs, 0.01, 3), sr: 44100 };
    };
    const speaker = renderCapsule(await capsulePlan(f, 'speaker', 1 << 20), 0.35);
    expect((await decodeWavFile(speaker.wav, [SPEECH_BAND], lossy))[0]).toEqual(f.bytes);
    const quiet = renderCapsule(await capsulePlan(f, 'quiet', 1 << 20), 0.35);
    expect((await decodeWavFile(quiet.wav, Q6_BANDS, lossy)).length).toBe(0);
    expect(SPEAKER_PROFILE.band.centerHz).toBe(3000);
  });

  it('encrypted capsule through a WAV round trip opens only with the password', async () => {
    const f = { name: 'secret.pdf', mime: 'application/pdf', bytes: randomBytes(400, 12) };
    const sealed = await sealCapsule(f, 'pw', 20000);
    const r = renderCapsule(await capsulePlan({ name: 'capsule.aftc', mime: 'application/x-aft-capsule', bytes: sealed }, 'quiet', 1 << 20), 0.35);
    const got = (await decodeWavFile(r.wav))[0];
    expect(isCapsule(got)).toBe(true);
    expect(await openCapsule(got, 'pw')).toEqual(f);
  });
});

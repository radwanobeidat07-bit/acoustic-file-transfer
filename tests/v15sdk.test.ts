/** V15 offline SDK: encode → WAV → decode, exactly as an external program would use it. */
import { describe, expect, it } from 'vitest';
import { decodeApp, decodeWavFile, encodeFile, isCapsule, openCapsule, SDK_VERSION } from '../src/sdk/offline';
import { randomBytes } from './helpers';

describe('V15 offline SDK', () => {
  it('quiet file round trip through a WAV, SHA-256 reported', async () => {
    const f = { name: 'data.bin', mime: 'application/octet-stream', bytes: randomBytes(700, 21) };
    const r = await encodeFile(f);
    const d = await decodeWavFile(r.wav);
    expect(d.files).toHaveLength(1);
    expect(d.files[0].bytes).toEqual(f.bytes);
    expect(d.files[0].name).toBe('data.bin');
    expect(d.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(SDK_VERSION).toBe('9.0.0');
  });

  it('speaker profile at 44.1 kHz with a password', async () => {
    const f = { name: 'n.txt', mime: 'text/plain', bytes: new TextEncoder().encode('hello over a loudspeaker') };
    const r = await encodeFile(f, { profile: 'speaker', password: 'pw', sampleRate: 44100, iterations: 20000 });
    expect(r.encrypted).toBe(true);
    const d = await decodeWavFile(r.wav);
    expect(isCapsule(d.files[0].bytes)).toBe(true);
    expect(await openCapsule(d.files[0].bytes, 'pw')).toEqual(f);
  });

  it('rejects bad input', async () => {
    await expect(encodeFile({ name: 'x', mime: 'a/b', bytes: [1, 2] as unknown as Uint8Array })).rejects.toThrow(TypeError);
    expect(decodeApp(new Uint8Array([0xff])).ok).toBe(false);
  });
});

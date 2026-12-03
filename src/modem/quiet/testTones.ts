/**
 * V5 frequency compatibility test signal: a short, bounded sequence of single tones.
 * Each tone has long raised-cosine fades (no clicks) and is synthesised directly at the
 * output sample rate (no resampling, which would low-pass the highest tones).
 */
export const TEST_TONE_MS = 500;
export const TEST_GAP_MS = 150;
export const TEST_FADE_MS = 25;

export function renderTestTones(freqs: number[], sampleRate: number, amplitude: number): Float32Array {
  if (!(amplitude > 0 && amplitude <= 0.7)) throw new Error('test amplitude must be in (0, 0.7]');
  const tone = Math.round((TEST_TONE_MS / 1000) * sampleRate);
  const gap = Math.round((TEST_GAP_MS / 1000) * sampleRate);
  const fade = Math.round((TEST_FADE_MS / 1000) * sampleRate);
  const out = new Float32Array(gap + freqs.length * (tone + gap));
  let o = gap;
  for (const f of freqs) {
    if (!(f > 0 && f < sampleRate / 2)) throw new Error(`test tone ${f} Hz is above the Nyquist frequency at ${sampleRate} Hz`);
    const w = (2 * Math.PI * f) / sampleRate;
    for (let n = 0; n < tone; n++) {
      const env = n < fade ? 0.5 - 0.5 * Math.cos((Math.PI * n) / fade) : n >= tone - fade ? 0.5 - 0.5 * Math.cos((Math.PI * (tone - 1 - n)) / fade) : 1;
      out[o + n] = amplitude * env * Math.sin(w * n);
    }
    o += tone + gap;
  }
  return out;
}

export function testSequenceSeconds(count: number): number {
  return (TEST_GAP_MS + count * (TEST_TONE_MS + TEST_GAP_MS)) / 1000;
}

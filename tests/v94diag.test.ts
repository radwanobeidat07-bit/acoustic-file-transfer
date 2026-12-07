/**
 * V9.4 link diagnostics: the tone measurement, diagnostic frames on every band, receiver stages,
 * the findings drawn from them, the transmit plan, and the transports that reuse a validated
 * profile (direct file sender, file-completion answers).
 *
 * WAVEFORM SIMULATION (tests/diagSim.ts): the real V6 modulator, a synthetic path, a real
 * ReceiverEngine. These tests establish that the tools measure and classify correctly, and that
 * every conclusion has the evidence it names. They are NOT physical results: no speaker,
 * microphone, browser or operating system takes part, and they say nothing about why two real
 * devices do or do not hear each other.
 */
import { describe, expect, it } from 'vitest';
import { renderApp } from '../src/platform/air';
import { AppKind, type AppFrame } from '../src/platform/appFrame';
import { channelOfBand, physicalChannel } from '../src/platform/channels';
import { profileLabel } from '../src/platform/linkProfile';
import type { DiagRx } from '../src/platform/node';
import { Cap, encodeHello, HelloOp } from '../src/platform/payloads';
import { DEFAULT_QUIET_RX, listenBands, quietRxConfig, rxMaskOf } from '../src/platform/rxConfig';
import { Q6_CONTROL_BAND, q6ControlAirtimeMs, renderQ6Control } from '../src/modem/quiet6/control';
import { getQ6Profile, q6BandByKey, Q6_BANDS } from '../src/modem/quiet6/params';
import { Q6Plan, renderQ6ToSamples } from '../src/modem/quiet6/plan';
import { V71_PROTECTION } from '../src/v71/strategy';
import {
  BandTracker, classifyBand, diagnose, evidenceText, frameTable, MSG, rateClass, recommendProfile, selfFindings,
  type BandEvidence, type BandStage, type Finding, type RxEvidence,
} from '../src/diag/receiveTest';
import {
  DIAG_TONES, DIAG_TONES_B, renderToneSweep, sweepSeconds, sweepTones, TONE_GAP_MS, TONE_LEVEL, TONE_MS, toneAmplitude, ToneSweepAnalyzer, toneSummary, toneTier,
  type ToneResult,
} from '../src/diag/toneSweep';
import {
  checkDiagFile, conditionKey, conditionLabel, conditionOfFrame, consentOfFrame, DIAG_COPIES, DIAG_PHASE_SELF, diagFileBytes, diagFileName, phaseConditions, runConditions, testChannels,
  type DiagCondition,
} from '../src/diag/transmitTest';
import { air, ALL, cond, listen, lowpass, PHONE, playFrame, QUIET_ONLY, resampleHQ, rxOf, SR, toDiagRx, wakeUp } from './diagSim';
import { addNoise, concatF32, silence } from './helpers';

// ------------------------------------------------------------------------------------ helpers

function analyse(sig: Float32Array, sr = SR): { a: ToneResult[]; b: ToneResult[] } {
  const a = new ToneSweepAnalyzer(sr, DIAG_TONES), b = new ToneSweepAnalyzer(sr, DIAG_TONES_B);
  for (let o = 0; o < sig.length; o += 2048) { a.push(sig.subarray(o, o + 2048)); b.push(sig.subarray(o, o + 2048)); }
  return { a: a.results(), b: b.results() };
}

/** Tone results without a waveform: `level(nominalHz)` is the received level in dBFS, or null for "not captured". */
function tonesOf(set: 'a' | 'b', level: (nominalHz: number) => number | null): ToneResult[] {
  return DIAG_TONES.map((nominal) => {
    const hz = set === 'a' ? nominal : nominal + 250;
    const lv = level(nominal);
    return { hz, tier: toneTier(hz), supported: true, noiseDb: -85, levelDb: lv, snrDb: lv === null ? null : lv + 85, detectedHz: lv === null ? null : hz, events: lv === null ? 0 : 2, durationMs: lv === null ? 0 : 380, clipped: 0, confidence: lv === null ? 0 : 1, detected: lv !== null, consistent: lv !== null };
  });
}

function bandOf(key: string, stage: BandStage, o: Partial<BandEvidence> = {}): BandEvidence {
  return { key, label: key, channel: channelOfBand(key), detections: 0, headerFailures: 0, bursts: 0, superseded: 0, framesOk: 0, crcFailed: 0, appFrames: 0, quietDb: -70, peakDb: -70, riseDb: 0, bestCorrelation: 0.05, stage, ...o };
}

/** Evidence of a receive test on a device whose microphone and decoder are working, unless overridden. */
function evidence(p: Partial<Omit<RxEvidence, 'mic'>> & { frames?: DiagRx[]; mic?: Partial<RxEvidence['mic']> } = {}): RxEvidence {
  const { frames, mic, ...rest } = p;
  return {
    seconds: 60, peerName: 'Phone',
    mic: { listening: true, label: 'Microphone Array', micFrames: 2_880_000, decoderSamples: 2_880_000, decoderState: 'ok', contextState: 'running', contextRate: 48000, trackRate: 48000, processing: [], fallback: false, rawMinDb: -62, rawMaxDb: -30, clipped: 0, ...mic },
    tonesA: null, tonesB: null, bands: [], table: frameTable(frames ?? []), directFile: 'not-received', app: { outcomes: {}, helloAccepted: 0, registryUpdated: false },
    ...rest,
  };
}
const codes = (f: Finding[]) => f.map((x) => x.code);
const finding = (f: Finding[], code: string) => f.find((x) => x.code === code);

/** Decode each condition's copies through `path` with a real receiver; the records the node would keep. */
async function receive(conds: DiagCondition[], path: (x: Float32Array) => Float32Array, o: { consent?: typeof ALL; copies?: number } = {}): Promise<DiagRx[]> {
  const out: DiagRx[] = [];
  for (const c of conds) {
    for (let copy = 0; copy < (o.copies ?? DIAG_COPIES); copy++) {
      const r = await listen(air(path(playFrame(c, { copy, consent: o.consent ?? ALL })), { seed: 10 + copy }));
      for (const h of r.apps) { const d = toDiagRx(h, out.length); if (d) out.push(d); }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ tones

describe('V9.4 frequency-response test: what is played', () => {
  it('only the permitted frequencies, and only those the output rate can produce', () => {
    expect(sweepTones(48000, QUIET_ONLY)).toEqual([17500, 18000, 18500, 19000, 19500, 20000, 20500]);
    expect(sweepTones(48000, { hf: true, audible: false })).toEqual([15000, 16000, 17000, 17500, 18000, 18500, 19000, 19500, 20000, 20500]);
    expect(sweepTones(48000, ALL)).toEqual([3000, 8000, 12000, 15000, 16000, 17000, 17500, 18000, 18500, 19000, 19500, 20000, 20500]);
    expect(sweepTones(48000, ALL, 'b')).toEqual(DIAG_TONES.map((f) => f + 250));
    expect(sweepTones(44100, ALL)).toEqual([...DIAG_TONES]);
    // A 32 kHz output cannot produce anything above 15 kHz: no quiet tone at all.
    expect(sweepTones(32000, ALL)).toEqual([3000, 8000, 12000, 15000]);
    expect(sweepTones(32000, QUIET_ONLY)).toEqual([]);
  });

  it('short, smoothly enveloped and bounded: audible tones far below the quiet ones, never above the user’s level or 0.3', () => {
    const tone = Math.round((TONE_MS / 1000) * SR), gap = Math.round((TONE_GAP_MS / 1000) * SR);
    for (const f of DIAG_TONES) {
      const x = renderToneSweep([f], SR, 0.35);
      let peak = 0;
      for (const v of x) peak = Math.max(peak, Math.abs(v));
      const want = TONE_LEVEL[toneTier(f)];
      expect(peak).toBeLessThanOrEqual(want + 1e-6);
      expect(peak).toBeGreaterThan(want * 0.85); // a sampled 8 kHz sine never lands exactly on its peak
      // Silence before, and a raised-cosine fade at both ends of each tone (no click).
      for (let i = 0; i < gap; i++) expect(x[i]).toBe(0);
      const edge = Math.round(0.002 * SR);
      for (let i = 0; i < edge; i++) {
        expect(Math.abs(x[gap + i])).toBeLessThan(want * 0.03);
        expect(Math.abs(x[gap + tone - 1 - i])).toBeLessThan(want * 0.03);
      }
      expect(x.length / SR).toBeCloseTo(sweepSeconds(1), 3);
    }
    expect(TONE_LEVEL.audible).toBeLessThan(TONE_LEVEL.hf);
    expect(TONE_LEVEL.hf).toBeLessThan(TONE_LEVEL.quiet);
    for (const user of [0.05, 0.1, 0.35, 0.7]) for (const f of DIAG_TONES) {
      expect(toneAmplitude(f, user)).toBeLessThanOrEqual(Math.min(user, 0.3));
    }
    expect(() => renderToneSweep([19000], SR, 0.8)).toThrow(/amplitude/);
    expect(() => renderToneSweep([23500], SR, 0.3)).toThrow(/Nyquist/);
    // The whole sequence with every consent: under 15 s.
    expect(sweepSeconds(DIAG_TONES.length)).toBeLessThan(15);
  });
});

describe('V9.4 frequency-response test: what is measured (real waveform)', () => {
  const sweepA = renderToneSweep(sweepTones(SR, ALL, 'a'), SR, 0.35);
  const sweepB = renderToneSweep(sweepTones(SR, ALL, 'b'), SR, 0.35);
  const path = { gain: 0.05, noise: 0.001, pre: 1.0 };

  it('every tone of the complete sequence: frequency, level, background before it, SNR, repeatability; the two sets never leak into each other', () => {
    for (const [sweep, mine, other] of [[sweepA, 'a', 'b'], [sweepB, 'b', 'a']] as const) {
      const r = analyse(air(sweep, path));
      for (const t of r[mine]) {
        expect(t.detected, `${t.hz} Hz`).toBe(true);
        expect(Math.abs(t.detectedHz! - t.hz)).toBeLessThanOrEqual(30);
        expect(t.events).toBe(2);
        expect(t.consistent).toBe(true);
        expect(t.confidence).toBe(1);
        expect(t.clipped).toBe(0);
        expect(t.durationMs).toBeGreaterThan(250);
        expect(t.durationMs).toBeLessThan(520);
        // Received level: the level played × the path gain, within 2 dB.
        expect(Math.abs(t.levelDb! - 20 * Math.log10(TONE_LEVEL[t.tier] * path.gain))).toBeLessThan(2);
        expect(t.noiseDb!).toBeLessThan(-70);
        expect(t.noiseDb!).toBeGreaterThan(-100);
        expect(t.snrDb!).toBeGreaterThan(30);
      }
      expect(r[other].filter((t) => t.detected)).toEqual([]);
    }
  });

  it('a capture rate of 44.1 kHz measures every tone; at 32 kHz the tones it cannot represent are reported as such, not as "missing"', () => {
    const at441 = analyse(air(resampleHQ(sweepA, 48000, 44100), { ...path, sr: 44100 }), 44100).a;
    expect(at441.every((t) => t.supported && t.detected && t.consistent)).toBe(true);
    const at32 = analyse(air(resampleHQ(sweepA, 48000, 32000), { ...path, sr: 32000 }), 32000).a;
    expect(at32.filter((t) => t.supported).map((t) => t.hz)).toEqual([3000, 8000, 12000, 15000]);
    expect(at32.filter((t) => t.supported).every((t) => t.detected)).toBe(true);
    expect(at32.filter((t) => !t.supported).every((t) => !t.detected && t.noiseDb === null)).toBe(true);
  });

  it('asymmetric response: a path that removes everything above 16.5 kHz. The quiet tones are missed, the lower ones measured, and nothing is blamed on a device', async () => {
    const sig = air(lowpass(sweepA, SR, 16500), path);
    const a = new ToneSweepAnalyzer(SR, DIAG_TONES);
    const tracker = new BandTracker();
    await listen(sig, { tracker, each: (c) => a.push(c) });
    const tones = a.results();
    expect(tones.filter((t) => t.detected).map((t) => t.hz)).toEqual([3000, 8000, 12000, 15000, 16000]);
    expect(toneSummary(tones)).toEqual({ anyDetected: true, audibleDetected: true, quietDetected: [], quietMissed: [17500, 18000, 18500, 19000, 19500, 20000, 20500], highestDetectedHz: 16000 });
    const bands = tracker.evidence();
    // No quiet band received energy; the bands around the tones that did arrive did.
    for (const key of ['near', 'high', 'compat', 'ultra']) expect(bands.find((b) => b.key === key)!.stage).toBe('no-energy');
    expect(bands.find((b) => b.key === 'hf15')!.stage).toBe('energy-no-preamble');
    expect(bands.find((b) => b.key === 'speech')!.stage).toBe('energy-no-preamble');
    const f = diagnose(evidence({ tonesA: tones, bands }));
    const hf = finding(f, 'hf-missing')!;
    expect(hf.level).toBe('problem');
    expect(hf.text).toMatch(/audible reference tones arrived here but no tone from 17\.5 kHz upward did/);
    expect(hf.text).toMatch(/One pair of devices cannot tell which side removes it/);
    expect(hf.text).toMatch(/Tones up to 16 kHz did arrive: the high-frequency compatibility bands are candidates/);
    expect(codes(f)).toContain('no-quiet-energy');
    expect(codes(f)).not.toContain('energy-no-sync');
    expect(finding(f, 'no-profile')!.text).toBe(MSG.noProfile);
    expect(f.some((x) => /hardware (limit|fault|defect)|cannot be fixed|unsupported device/i.test(x.text))).toBe(false);
  });

  it('a tone present in only one of the two passes is reported as not consistent, with lower confidence', () => {
    const tone = Math.round((TONE_MS / 1000) * SR), gap = Math.round((TONE_GAP_MS / 1000) * SR);
    const freqs = sweepTones(SR, ALL, 'a');
    const x = sweepA.slice();
    const start = gap + (freqs.length + freqs.indexOf(19000)) * (tone + gap);
    for (let i = start; i < start + tone; i++) x[i] = 0;
    const r = analyse(air(x, path)).a;
    const t = r.find((q) => q.hz === 19000)!;
    expect(t.detected).toBe(true);
    expect(t.events).toBe(1);
    expect(t.consistent).toBe(false);
    expect(t.confidence).toBeLessThan(1);
    expect(r.filter((q) => q.hz !== 19000).every((q) => q.consistent)).toBe(true);
  });

  it('clipping at the microphone is counted per tone and stated in the findings', () => {
    const loud = air(sweepA, { gain: 4, noise: 0.001, pre: 1.0 });
    for (let i = 0; i < loud.length; i++) loud[i] = Math.max(-1, Math.min(1, loud[i]));
    const r = analyse(loud).a;
    for (const hz of [17500, 18500, 19500, 20500]) expect(r.find((t) => t.hz === hz)!.clipped).toBeGreaterThan(1000);
    const f = diagnose(evidence({ tonesA: r, mic: { clipped: 250_000, rawMaxDb: -1 } }));
    expect(finding(f, 'clipping')!.text).toMatch(/250000 input samples were at full scale/);
  });
});

// ------------------------------------------------------------------------------------ frames

describe('V9.4 diagnostic frames: real modem frames on every supported profile', () => {
  it('a deterministic test frame on each of the eight bands, with the 80 ms and the 300 ms wake-up, decodes and identifies its own condition', async () => {
    for (const channel of [0, 1, 2, 3, 4, 5, 6, 7]) {
      for (const c of [cond(channel), cond(channel, { leadMs: 300, micOpen: true })]) {
        const r = await listen(air(playFrame(c)));
        expect(r.apps, conditionLabel(c)).toHaveLength(1);
        expect(r.apps[0].band).toBe(physicalChannel(channel).band.key);
        expect(r.apps[0].snrDb).toBeGreaterThan(10);
        const d = toDiagRx(r.apps[0])!;
        expect(d.intact).toBe(true);
        expect(d.from).toBe(PHONE);
        expect(conditionOfFrame(d)).toEqual(c);
        expect(consentOfFrame(d)).toEqual(ALL);
      }
    }
    // The player and the remaining wake-up lengths are carried too.
    for (const c of [cond(0, { direct: true }), cond(0, { leadMs: 150 }), cond(0, { leadMs: 250 })]) {
      const r = await listen(air(playFrame(c)));
      expect(conditionOfFrame(toDiagRx(r.apps[0])!)).toEqual(c);
    }
  }, 60_000);

  it('a band is decoded only by a receiver that listens on it: V9.3 listeners had four bands, V9.4 seven, the audible one only on request', async () => {
    const hf = air(playFrame(cond(4)));
    const audible = air(playFrame(cond(7)));
    expect((await listen(hf, { bands: Q6_BANDS })).apps).toHaveLength(0);
    expect((await listen(hf, { bands: listenBands() })).apps).toHaveLength(1);
    expect((await listen(audible, { bands: listenBands() })).apps).toHaveLength(0);
    expect((await listen(audible, { bands: listenBands({ audible: true }) })).apps).toHaveLength(1);
    expect(rxMaskOf(Q6_BANDS)).toBe(0b0000_1111);
    expect(rxMaskOf(listenBands())).toBe(0b0111_1111);
    expect(rxMaskOf(listenBands({ audible: true }))).toBe(0b1111_1111);
  });

  it('playback at 44.1 kHz captured at 48 kHz, and playback at 48 kHz captured at 44.1 kHz: every band both rates carry decodes', async () => {
    // 20–21 kHz is left out: this test's rate converter starts to roll off at 20.4 kHz.
    for (const channel of [0, 1, 2, 4, 5, 6, 7]) {
      const up = await listen(air(resampleHQ(playFrame(cond(channel), { sr: 44100 }), 44100, 48000)));
      expect(up.apps.map((h) => h.band), `44.1 → 48, channel ${channel}`).toEqual([physicalChannel(channel).band.key]);
      const down = await listen(air(resampleHQ(playFrame(cond(channel)), 48000, 44100), { sr: 44100 }), { sr: 44100 });
      expect(down.apps.map((h) => h.band), `48 → 44.1, channel ${channel}`).toEqual([physicalChannel(channel).band.key]);
    }
    expect(testChannels(ALL, 48000)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(testChannels(ALL, 44100)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // A 32 kHz output can only produce the audible band: a run without that consent has nothing to send.
    expect(testChannels(ALL, 32000)).toEqual([7]);
    expect(testChannels(QUIET_ONLY, 32000)).toEqual([]);
  }, 60_000);

  it('a frame whose payload was damaged is never reported as valid: the band shows "payload received, CRC failed"', async () => {
    const x = playFrame(cond(0));
    for (let i = Math.floor(x.length * 0.6); i < x.length; i++) x[i] = 0;
    const tracker = new BandTracker();
    const r = await listen(air(x, { pre: 0.6, post: 0.6 }), { tracker });
    expect(r.apps).toHaveLength(0);
    const near = tracker.evidence().find((b) => b.key === 'near')!;
    expect(near).toMatchObject({ stage: 'crc-failed', detections: 1, crcFailed: 1, framesOk: 0 });
    expect(near.bestCorrelation).toBeGreaterThan(0.9);
    const f = diagnose(evidence({ bands: tracker.evidence() }));
    expect(finding(f, 'frames-corrupt')!.text).toMatch(/Quiet preambles were found .* but no frame survived: 0 headers rejected, 1 payloads failed the CRC/);
    expect(codes(f)).not.toContain('energy-no-sync');
  });
});

describe('V9.4 speaker wake-up: a start of playback that is not emitted', () => {
  it('a speaker silent for its first 240 ms loses the 80 ms and 150 ms frames; 250 ms and 300 ms get through; the shortest reliable one is selected', async () => {
    const leads = [80, 150, 250, 300];
    for (const leadMs of leads) expect((await listen(air(playFrame(cond(0, { leadMs }))))).apps, `no loss, ${leadMs} ms`).toHaveLength(1);
    const sleepy = (x: Float32Array) => wakeUp(x, 240);
    const frames = await receive([...leads.map((leadMs) => cond(0, { leadMs })), cond(0, { micOpen: true }), cond(0, { micOpen: true, leadMs: 300 })], sleepy, { consent: QUIET_ONLY });
    const table = frameTable(frames);
    const row = (c: DiagCondition) => table.rows.find((r) => conditionKey(r.condition) === conditionKey(c))!;
    expect(leads.map((leadMs) => row(cond(0, { leadMs })).decoded)).toEqual([0, 0, 2, 2]);
    expect(row(cond(0, { micOpen: true })).decoded).toBe(0);
    expect(row(cond(0, { micOpen: true, leadMs: 300 })).decoded).toBe(2);
    const f = diagnose(evidence({ frames }));
    expect(finding(f, 'needs-wakeup')!.text).toMatch(/shorter than 250 ms were not decoded reliably; 250 ms was/);
    expect(codes(f)).not.toContain('needs-release'); // the microphone state made no difference here
    // Least intrusive reliable condition: microphone open, the wake-up that works (300 ms is the only open one tested above 80).
    expect(recommendProfile(table.rows)!.profile).toEqual({ channel: 0, robust: true, leadMs: 300 });
    // Among the released conditions the shortest reliable wake-up is preferred to the longest.
    expect(recommendProfile(table.rows.filter((r) => !r.condition.micOpen))!.profile).toEqual({ channel: 0, robust: true, micRelease: true, leadMs: 250 });
  }, 60_000);
});

describe('V9.4 asymmetric frequency response with real frames', () => {
  it('a path that passes nothing above 17 kHz: no quiet frame, the 16–17.5 kHz frame decodes, and that band is what is recommended', async () => {
    const frames = await receive([0, 1, 2, 3, 4, 5, 6, 7].map((ch) => cond(ch, { micOpen: true })), (x) => lowpass(x, SR, 17000));
    const table = frameTable(frames);
    expect(table.rows.filter((r) => r.decoded > 0).map((r) => r.condition.channel)).toEqual([5, 6, 7]);
    const f = diagnose(evidence({ frames }));
    expect(finding(f, 'hf-only')!.text).toMatch(/decoded on a high-frequency compatibility band .* but on no quiet band/);
    expect(codes(f)).not.toContain('audible-only');
    const rec = recommendProfile(table.rows)!;
    expect(rec.reliable).toBe(true);
    expect(profileLabel(rec.profile)).toBe('High-frequency compatibility, 16–17.5 kHz, robust');
    expect(finding(f, 'profile-found')!.text).toMatch(/^Validated by decoding: High-frequency compatibility, 16–17\.5 kHz, robust/);
  }, 60_000);

  it('quiet fails and audible works: "audible test frame was received, but its quiet test frame was not"', async () => {
    const frames = await receive([0, 1, 4, 7].map((ch) => cond(ch, { micOpen: true })), (x) => lowpass(x, SR, 6000));
    expect(frameTable(frames).rows.filter((r) => r.decoded > 0).map((r) => r.condition.channel)).toEqual([7]);
    const f = diagnose(evidence({ frames }));
    const only = finding(f, 'audible-only')!;
    expect(only.level).toBe('problem');
    expect(only.text).toMatch(/^Phone’s audible test frame was received, but its quiet test frame was not\./);
    expect(only.text).toMatch(/high-frequency response of this speaker–microphone pair/);
    expect(profileLabel(recommendProfile(frameTable(frames).rows)!.profile)).toBe('Audible compatibility, 2.25–3.75 kHz, robust');
    expect(codes(f)).not.toContain('both-fail');
  }, 60_000);

  it('energy from a neighbouring band is not mistaken for a quiet signal that failed to synchronise', async () => {
    // Only the 16.5–18 kHz frame is played. The 17.5–19 kHz meter rises with it (the bands overlap).
    const tracker = new BandTracker();
    const r = await listen(air(playFrame(cond(4, { micOpen: true })), { pre: 0.6, post: 0.6 }), { tracker });
    const frames = r.apps.map((h, i) => toDiagRx(h, i)!);
    const bands = tracker.evidence();
    expect(bands.find((b) => b.key === 'hf17')!.stage).toBe('valid-app-frame');
    expect(bands.find((b) => b.key === 'compat')!.stage).toBe('energy-no-preamble');
    const f = diagnose(evidence({ frames, bands }));
    expect(codes(f)).not.toContain('energy-no-sync');
    expect(finding(f, 'band-compat')!.text).toMatch(/The energy may belong to the neighbouring 16\.5–18 kHz \(high-frequency\), where frames were decoded/);
    expect(codes(f)).toContain('hf-only');
  });
});

// ------------------------------------------------------------------------------------ stages

describe('V9.4 receiver stages per band (real engine snapshots)', () => {
  it('noise alone: no energy on any band; a steady in-band tone: energy without a preamble; a frame: a valid application frame', async () => {
    const quiet = new BandTracker();
    await listen(addNoise(silence(2, SR), 0.002, 3), { tracker: quiet });
    expect(quiet.evidence().map((b) => b.stage)).toEqual(Array(8).fill('no-energy'));
    expect(quiet.evidence().every((b) => b.riseDb !== null && b.riseDb < 6 && b.bestCorrelation < 0.2)).toBe(true);

    const tone = new Float32Array(SR);
    for (let i = 0; i < tone.length; i++) tone[i] = 0.03 * Math.sin((2 * Math.PI * 19200 * i) / SR);
    const energy = new BandTracker();
    const r = await listen(addNoise(concatF32([silence(0.6, SR), tone, silence(0.6, SR)]), 0.002, 4), { tracker: energy });
    expect(r.apps).toHaveLength(0);
    const e = Object.fromEntries(energy.evidence().map((b) => [b.key, b]));
    expect(e.near.stage).toBe('energy-no-preamble');
    expect(e.near.riseDb!).toBeGreaterThan(20);
    expect(e.near.detections).toBe(0);
    for (const key of ['hf17', 'hf16', 'hf15', 'speech']) expect(e[key].stage).toBe('no-energy');
    const f = diagnose(evidence({ bands: energy.evidence() }));
    expect(finding(f, 'energy-no-sync')!.text.startsWith(MSG.energyNoSync)).toBe(true);
    expect(finding(f, 'energy-no-sync')!.text).toMatch(/Energy rose on 18\.5–20 kHz \(quiet\)/);

    const ok = new BandTracker();
    await listen(air(playFrame(cond(0)), { pre: 0.6, post: 0.6 }), { tracker: ok });
    expect(ok.evidence().find((b) => b.key === 'near')).toMatchObject({ stage: 'valid-app-frame', detections: 1, framesOk: 1, appFrames: 1, crcFailed: 0 });
  });

  it('the stage is the furthest point a band reached', () => {
    const z = { detections: 0, headerFailures: 0, bursts: 0, superseded: 0, framesOk: 0, crcFailed: 0, appFrames: 0 };
    expect(classifyBand(z, null)).toBe('no-energy');
    expect(classifyBand(z, 3)).toBe('no-energy');
    expect(classifyBand(z, 12)).toBe('energy-no-preamble');
    expect(classifyBand({ ...z, detections: 2, headerFailures: 2 }, 12)).toBe('header-rejected');
    expect(classifyBand({ ...z, detections: 2, headerFailures: 1 }, 12)).toBe('payload-incomplete');
    expect(classifyBand({ ...z, detections: 1, bursts: 1, superseded: 1 }, 12)).toBe('payload-incomplete');
    expect(classifyBand({ ...z, detections: 2, bursts: 2, crcFailed: 2 }, 12)).toBe('crc-failed');
    expect(classifyBand({ ...z, detections: 2, bursts: 2, crcFailed: 1, framesOk: 1 }, 12)).toBe('valid-frame');
    expect(classifyBand({ ...z, detections: 1, bursts: 1, framesOk: 1, appFrames: 1 }, 12)).toBe('valid-app-frame');
  });
});

// ------------------------------------------------------------------------------------ findings

describe('V9.4 findings: each conclusion names its evidence, and stops where the evidence stops', () => {
  it('the microphone chain is checked first, and a failure there ends the diagnosis', () => {
    expect(codes(diagnose(evidence({ mic: { listening: false } })))).toEqual(['mic-off']);
    expect(codes(diagnose(evidence({ mic: { micFrames: 0 } })))).toEqual(['mic-no-samples']);
    const starved = diagnose(evidence({ mic: { decoderSamples: 0 } }));
    expect(codes(starved)).toEqual(['decoder-starved']);
    expect(starved[0].text.startsWith('Microphone samples are not reaching the decoder.')).toBe(true);
    expect(codes(diagnose(evidence({ mic: { decoderState: 'stalled' } })))).toEqual(['decoder-starved']);
    const silent = diagnose(evidence({ mic: { rawMinDb: -140, rawMaxDb: -120 } }));
    expect(codes(silent)).toEqual(['mic-silent']);
    expect(silent[0].text).toMatch(/digital silence/);
    const slow = diagnose(evidence({ mic: { contextRate: 16000 } }));
    expect(finding(slow, 'rate-low')!.text).toMatch(/captures at 16000 Hz: nothing above 8 kHz can be represented/);
    const processed = diagnose(evidence({ mic: { processing: ['echoCancellation', 'noiseSuppression'] } }));
    expect(finding(processed, 'processing-on')!.text).toMatch(/echoCancellation, noiseSuppression stayed ON/);
    expect(finding(diagnose(evidence({ mic: { fallback: true } })), 'mic-fallback')).toBeTruthy();
    // Capture dropouts counted by the browser are reported; none, or a browser that reports none, adds nothing.
    const dropped = diagnose(evidence({ mic: { dropped: { frames: 960, ms: 20 } } }));
    expect(finding(dropped, 'capture-dropouts')!.text).toMatch(/960 captured samples \(20 ms\) were not delivered/);
    expect(finding(dropped, 'capture-dropouts')!.level).toBe('info');
    expect(finding(diagnose(evidence({ mic: { dropped: { frames: 0, ms: 0 } } })), 'capture-dropouts')).toBeUndefined();
    expect(finding(diagnose(evidence({ mic: { dropped: null } })), 'capture-dropouts')).toBeUndefined();
    expect(finding(diagnose(evidence({})), 'capture-dropouts')).toBeUndefined();
    // Breaks between the capture thread and the decoder (counted by the capture worklet).
    const gaps = diagnose(evidence({ mic: { gaps: { count: 2, samples: 4800 } } }));
    expect(finding(gaps, 'stream-gaps')!.text).toMatch(/interrupted 2 time\(s\) during the test \(4800 samples, 100 ms missing\)/);
    expect(finding(diagnose(evidence({ mic: { gaps: { count: 0, samples: 0 } } })), 'stream-gaps')).toBeUndefined();
  });

  it('a working microphone and nothing else observed: says what was not observed and what would separate the causes', () => {
    const f = diagnose(evidence({ tonesA: tonesOf('a', () => null), tonesB: tonesOf('b', () => null), bands: Q6_BANDS.map((b) => bandOf(b.key, 'no-energy')) }));
    expect(codes(f)).toEqual(['mic-live', 'nothing-observed', 'no-profile']);
    expect(finding(f, 'mic-live')!.level).toBe('ok');
    expect(finding(f, 'nothing-observed')!.text).toMatch(/Either the transmit test did not run within range, or this capture path removes everything it sent/);
    expect(finding(f, 'no-profile')!.text).toBe('No return-link profile has been validated.');
  });

  it('quiet tones captured but no frame acquired: "Quiet-band energy detected; modem synchronization failed."', () => {
    const f = diagnose(evidence({ tonesA: tonesOf('a', (hz) => (hz >= 17500 ? -45 : null)), bands: Q6_BANDS.map((b) => bandOf(b.key, 'no-energy')) }));
    const sync = finding(f, 'energy-no-sync')!;
    expect(sync.level).toBe('problem');
    expect(sync.text).toBe('Quiet-band energy detected; modem synchronization failed. Quiet test tones were captured, but no test frame was acquired.');
    expect(codes(f)).not.toContain('hf-missing');
  });

  it('audible tones and quiet tones arrive but no frame of either kind decodes: the band is ruled out as the cause', () => {
    const f = diagnose(evidence({ tonesA: tonesOf('a', () => -45) }));
    const both = finding(f, 'both-fail')!;
    expect(both.level).toBe('problem');
    expect(both.text).toMatch(/Neither the audible nor the quiet test frames were decoded\. The frequency band is not the cause: capture, playback, routing, scheduling or shared decoding fails for every frame/);
    // Without an audible tone nothing says that audible frames were sent: no such conclusion.
    expect(codes(diagnose(evidence({ tonesA: tonesOf('a', (hz) => (hz >= 17500 ? -45 : null)) })))).not.toContain('both-fail');
  });

  it('frames and tones only with the sender’s microphone released: its output changes while it captures, and release is the correction', () => {
    const frames = [...rxOf(cond(0), 2, QUIET_ONLY), ...rxOf(cond(1), 2, QUIET_ONLY), ...rxOf(cond(0, { leadMs: 300 }), 2, QUIET_ONLY)];
    const f = diagnose(evidence({ frames, tonesA: tonesOf('a', (hz) => (hz >= 17500 ? -40 : null)), tonesB: tonesOf('b', (hz) => (hz >= 17500 ? -58 : null)) }));
    expect(finding(f, 'mic-open-attenuates')!.text).toMatch(/Phone’s quiet tones are 18 dB weaker while its microphone is open, compared with its microphone released/);
    const rel = finding(f, 'needs-release')!;
    expect(rel.text).toMatch(/decoded only while Phone’s microphone was released\./);
    expect(rel.text).not.toMatch(/repeat the test/); // its microphone-open phase was observed (tone set B)
    expect(recommendProfile(frameTable(frames).rows)!.profile).toEqual({ channel: 0, robust: true, micRelease: true });
    // The same frames with nothing of the open phase observed: the finding says the comparison is missing.
    const blind = diagnose(evidence({ frames, tonesA: tonesOf('a', (hz) => (hz >= 17500 ? -40 : null)) }));
    expect(finding(blind, 'needs-release')!.text).toMatch(/nothing of its microphone-open phase was observed: if that phase was not played, repeat the test/);
    expect(codes(blind)).not.toContain('mic-open-attenuates');
  });

  it('equal tone levels with the microphone open and released: the microphone state is ruled out', () => {
    const lv = (hz: number) => (hz >= 17500 ? -42 : null);
    const f = diagnose(evidence({ frames: [...rxOf(cond(0), 2, QUIET_ONLY), ...rxOf(cond(0, { micOpen: true }), 2, QUIET_ONLY)], tonesA: tonesOf('a', lv), tonesB: tonesOf('b', lv) }));
    expect(finding(f, 'mic-open-no-effect')!.text).toMatch(/median difference 0 dB\): its microphone state does not explain a failure/);
    expect(codes(f)).not.toContain('needs-release');
    expect(codes(f)).not.toContain('mic-open-attenuates');
    expect(recommendProfile(frameTable(f.length ? [...rxOf(cond(0), 2, QUIET_ONLY), ...rxOf(cond(0, { micOpen: true }), 2, QUIET_ONLY)] : []).rows)!.profile).toEqual({ channel: 0, robust: true });
  });

  it('decoded through the direct file player but not through the platform player: the playback paths differ', () => {
    const frames = [...rxOf(cond(0, { micOpen: true, direct: true }), 2, QUIET_ONLY), ...rxOf(cond(0, { direct: true }), 2, QUIET_ONLY)];
    const f = diagnose(evidence({ frames }));
    const direct = f.filter((x) => x.code === 'needs-direct');
    expect(direct).toHaveLength(2);
    expect(direct[0].text).toMatch(/With Phone’s microphone open, the main-band frame was decoded through its direct file player but not through its platform player/);
    expect(recommendProfile(frameTable(frames).rows)!.profile).toEqual({ channel: 0, robust: true, direct: true });
  });

  it('valid frames that the application rejects, discovery frames that it accepts, and the direct file', () => {
    const rejected = diagnose(evidence({ frames: rxOf(cond(0, { micOpen: true }), 2, QUIET_ONLY), app: { outcomes: { accepted: 3, malformed: 2, 'auth-failed': 1 }, helloAccepted: 0, registryUpdated: false } }));
    expect(finding(rejected, 'app-rejected')!.text).toBe('Valid frame decoded but discovery message rejected. (malformed: 2, auth-failed: 1)');
    const accepted = diagnose(evidence({ frames: rxOf(cond(0, { micOpen: true }), 2, QUIET_ONLY), directFile: 'verified', app: { outcomes: { accepted: 4 }, helloAccepted: 2, registryUpdated: true } }));
    expect(codes(accepted)).not.toContain('app-rejected');
    expect(finding(accepted, 'discovery-accepted')!.text).toBe('2 discovery frame(s) were decoded and accepted; the device list was updated.');
    expect(finding(accepted, 'direct-file')!.text).toMatch(/A real quiet file sent through the direct file sender was received and verified .* independently of discovery/);
    expect(finding(accepted, 'profile-found')!.level).toBe('ok');
    expect(finding(diagnose(evidence({ directFile: 'altered', tonesA: tonesOf('a', () => -45) })), 'direct-file-altered')!.level).toBe('problem');
  });

  it('the recommended profile is the least intrusive condition that was actually decoded', () => {
    const rows = (frames: DiagRx[]) => frameTable(frames).rows;
    // Quiet before high-frequency before audible.
    expect(recommendProfile(rows([...rxOf(cond(7, { micOpen: true })), ...rxOf(cond(5, { micOpen: true })), ...rxOf(cond(1, { micOpen: true }))]))!.profile).toEqual({ channel: 1, robust: true });
    expect(recommendProfile(rows([...rxOf(cond(7, { micOpen: true })), ...rxOf(cond(5, { micOpen: true }))]))!.profile).toEqual({ channel: 5, robust: true });
    // Microphone open before released; the platform player before the direct one; the main band first.
    expect(recommendProfile(rows([...rxOf(cond(0)), ...rxOf(cond(2, { micOpen: true }))]))!.profile).toEqual({ channel: 2, robust: true });
    expect(recommendProfile(rows([...rxOf(cond(0, { micOpen: true, direct: true })), ...rxOf(cond(1, { micOpen: true }))]))!.profile).toEqual({ channel: 1, robust: true });
    expect(recommendProfile(rows([...rxOf(cond(1, { micOpen: true })), ...rxOf(cond(0, { micOpen: true }))]))!.profile).toEqual({ channel: 0, robust: true });
    // A condition decoded completely beats a quieter one decoded only partly; "partly" alone is offered as not reliable.
    const mixed = recommendProfile(rows([...rxOf(cond(0, { micOpen: true }), 1), ...rxOf(cond(5, { micOpen: true }), 2)]))!;
    expect(mixed).toMatchObject({ profile: { channel: 5, robust: true }, reliable: true });
    const partly = recommendProfile(rows(rxOf(cond(0, { micOpen: true }), 1)))!;
    expect(partly.reliable).toBe(false);
    expect(finding(diagnose(evidence({ frames: rxOf(cond(0, { micOpen: true }), 1) })), 'profile-found')!.text).toMatch(/^Decoded only partly \(not reliable\)/);
    expect(recommendProfile(rows([]))).toBeNull();
  });

  it('no finding claims a hardware limitation, and the report text holds measurements only', () => {
    const cases: RxEvidence[] = [
      evidence({ tonesA: tonesOf('a', (hz) => (hz < 13000 ? -50 : null)) }),
      evidence({ tonesA: tonesOf('a', () => -45) }),
      evidence({ frames: rxOf(cond(7, { micOpen: true })) }),
      evidence({ frames: rxOf(cond(0)), tonesA: tonesOf('a', () => -40), tonesB: tonesOf('b', () => null) }),
      evidence({ bands: Q6_BANDS.map((b) => bandOf(b.key, 'energy-no-preamble', { riseDb: 20 })) }),
    ];
    for (const e of cases) {
      const f = diagnose(e);
      expect(f.some((x) => /hardware (limit|fault|defect)|is broken|cannot be fixed|unsupported device/i.test(x.text))).toBe(false);
      const text = evidenceText(e, f);
      expect(text).toMatch(/^Receive test: 60 s, receive-only mode \(this device transmitted nothing\)/);
      expect(text).toMatch(/Findings:/);
      expect(text).toMatch(/Tone set A \(sender microphone released\)/);
      expect(text).toMatch(/Direct quiet test file: not-received/);
    }
  });

  it('self-test: a positive result is conclusive, a negative one is stated as inconclusive', () => {
    const pipe = { micFrames: 960_000, decoderSamples: 960_000 };
    expect(codes(selfFindings(null, {}, {}, { micFrames: 0, decoderSamples: null }))).toEqual(['mic-no-samples']);
    expect(selfFindings(null, {}, {}, { micFrames: 960_000, decoderSamples: 0 })[0].text).toBe(MSG.decoderStarved);
    const none = selfFindings(tonesOf('a', () => null), { near: 1, compat: 1 }, {}, pipe);
    expect(finding(none, 'self-none')!.text).toMatch(/This alone does not say why: its speaker may not emit them, its capture path may remove them, or the system’s echo cancellation may remove what the device itself plays/);
    expect(finding(none, 'self-frames-none')!.level).toBe('info');
    const good = selfFindings(tonesOf('a', (hz) => (hz >= 17500 ? -30 : null)), { near: 1, compat: 1 }, { near: 1, compat: 1 }, pipe);
    expect(finding(good, 'self-tones')!.level).toBe('ok');
    expect(finding(good, 'self-frames')!.text).toMatch(/decoded its own quiet test frames \(near 1\/1, compat 1\/1\)/);
    const partial = selfFindings(tonesOf('a', (hz) => (hz >= 17500 && hz <= 18500 ? -30 : null)), { near: 1 }, {}, pipe);
    expect(finding(partial, 'self-tones')!.text).toMatch(/captured its own quiet tones at 17\.5, 18, 18\.5 kHz and missed 19, 19\.5, 20, 20\.5 kHz/);
    expect(finding(partial, 'self-frames-none')!.level).toBe('problem');
  });
});

// ------------------------------------------------------------------------------------ plan

describe('V9.4 transmit test plan', () => {
  it('every permitted band with the 80 ms and 300 ms wake-up in both microphone states, the wake-up ladder and both players on the main band', () => {
    const open = phaseConditions(true, QUIET_ONLY), released = phaseConditions(false, QUIET_ONLY);
    expect(open).toHaveLength(9);
    expect(released).toHaveLength(11);
    expect(runConditions(QUIET_ONLY)).toHaveLength(20);
    expect(runConditions(ALL)).toHaveLength(36);
    for (const micOpen of [true, false]) for (const channel of [0, 1, 2, 3]) for (const leadMs of [80, 300]) {
      expect(runConditions(QUIET_ONLY).some((c) => conditionKey(c) === conditionKey({ channel, leadMs, micOpen, direct: false }))).toBe(true);
    }
    expect(released.filter((c) => c.leadMs === 150 || c.leadMs === 250).map((c) => [c.channel, c.leadMs])).toEqual([[0, 150], [0, 250]]);
    expect(open.some((c) => c.leadMs === 150 || c.leadMs === 250)).toBe(false);
    expect(runConditions(QUIET_ONLY).filter((c) => c.direct).map((c) => [c.channel, c.micOpen])).toEqual([[0, true], [0, false]]);
    // Without consent no condition leaves the quiet range.
    expect(runConditions(QUIET_ONLY).every((c) => c.channel <= 3)).toBe(true);
    expect(runConditions({ hf: true, audible: false }).every((c) => c.channel <= 6)).toBe(true);
    expect(new Set(runConditions(ALL).map(conditionKey)).size).toBe(36);
    expect(conditionLabel(cond(0, { leadMs: 300, micOpen: true, direct: true }))).toBe('18.5–20 kHz (quiet), 300 ms wake-up, microphone open, direct file player');
    expect(conditionLabel(cond(5))).toBe('16–17.5 kHz (high-frequency), 80 ms wake-up, microphone released');
    expect(conditionLabel(cond(7))).toBe('2.25–3.75 kHz (audible), 80 ms wake-up, microphone released');
  });

  it('a receiver that decodes one frame knows the whole plan; unexpected, altered and self-test frames are kept apart', () => {
    for (const c of runConditions(ALL)) {
      const d = rxOf(c, 1)[0];
      expect(d.intact).toBe(true);
      expect(conditionOfFrame(d)).toEqual(c);
    }
    const one = frameTable(rxOf(cond(1, { micOpen: true }), 1, QUIET_ONLY));
    expect(one.rows).toHaveLength(20);
    expect(one.rows.every((r) => r.expected && r.copies === DIAG_COPIES)).toBe(true);
    expect(one.rows.filter((r) => r.decoded > 0).map((r) => [r.condition.channel, r.decoded])).toEqual([[1, 1]]);
    expect(one).toMatchObject({ run: 0x1234, from: PHONE, consent: QUIET_ONLY, senderRate: 48000, altered: 0, frames: 1 });
    // The same copy decoded twice counts once.
    expect(frameTable([...rxOf(cond(0), 1, QUIET_ONLY), ...rxOf(cond(0), 1, QUIET_ONLY)]).rows.find((r) => r.decoded > 0)!.decoded).toBe(1);
    // A frame the stated plan does not contain is listed, marked as unexpected.
    const odd = frameTable([...rxOf(cond(0), 1, QUIET_ONLY), ...rxOf(cond(5), 1, QUIET_ONLY)]);
    expect(odd.rows.filter((r) => !r.expected).map((r) => r.condition.channel)).toEqual([5]);
    // Altered contents are counted, never tabulated; self-test frames of another device are ignored.
    const altered = { ...rxOf(cond(0), 1)[0], intact: false };
    expect(frameTable([altered])).toMatchObject({ altered: 1, frames: 0, rows: [] });
    expect(finding(diagnose(evidence({ frames: [altered], tonesA: tonesOf('a', () => -45) })), 'frames-altered')!.level).toBe('problem');
    expect(frameTable([{ ...rxOf(cond(0), 1)[0], step: DIAG_PHASE_SELF }])).toMatchObject({ frames: 0, altered: 0 });
    // The most recent run is the one reported.
    const older = rxOf(cond(0), 2).map((d) => ({ ...d, run: 7 }));
    expect(frameTable([...older, ...rxOf(cond(1), 1)]).run).toBe(0x1234);
    // The sender's output rate travels in the frame.
    expect([48000, 44100, 32000].map(rateClass)).toEqual([0, 1, 2]);
    const from441 = { ...rxOf(cond(0), 1)[0], index: 0 | (1 << 4) };
    expect(frameTable([from441]).senderRate).toBe(44100);
  });

  it('the direct test file is deterministic and verified byte for byte', () => {
    const a = diagFileBytes(0x1234);
    expect(a).toHaveLength(96);
    expect(diagFileBytes(0x1234)).toEqual(a);
    expect(diagFileBytes(0x1235)).not.toEqual(a);
    expect(diagFileName(0x1234)).toBe('aft-link-test-1234.bin');
    expect(checkDiagFile(diagFileName(0x1234), a)).toEqual({ run: 0x1234, intact: true });
    const bad = a.slice();
    bad[40] ^= 1;
    expect(checkDiagFile(diagFileName(0x1234), bad)).toEqual({ run: 0x1234, intact: false });
    expect(checkDiagFile(diagFileName(0x1234), a.subarray(0, 95))).toEqual({ run: 0x1234, intact: false });
    expect(checkDiagFile('holiday.jpg', a)).toBeNull();
    expect(checkDiagFile('aft-link-test-12345.bin', a)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------ transports

describe('V9.4 one receiver configuration; the direct file sender and the APP sender through it', () => {
  it('every listener is configured by the same function: bands, threshold and stages follow the user’s settings', () => {
    const d = quietRxConfig(DEFAULT_QUIET_RX);
    expect(d.quiet6!.map((b) => b.key)).toEqual(['near', 'high', 'compat', 'ultra', 'hf17', 'hf16', 'hf15']);
    expect(d.q6Threshold).toBe(0.2);
    expect(d.q6Stages).toEqual({ blanking: true, notch: true });
    expect(quietRxConfig(DEFAULT_QUIET_RX, { audible: true }).quiet6!.map((b) => b.key).at(-1)).toBe('speech');
    expect(quietRxConfig({ threshold: 0.3, blanking: false, notch: false })).toMatchObject({ q6Threshold: 0.3, q6Stages: { blanking: false, notch: false } });
  });

  it('a discovery frame decodes under the default settings and under changed ones', async () => {
    const hello: AppFrame = { kind: AppKind.Hello, secure: false, src: PHONE, dst: 0, chan: 0, id: 5, payload: encodeHello({ op: HelloOp.Announce, caps: Cap.Messaging | Cap.LinkCheck | Cap.LinkAdapt, name: 'Phone', deviceId: null }) };
    const sig = air(renderApp(hello, { sampleRate: SR, amplitude: 0.35, channel: 0, robust: true }));
    for (const s of [DEFAULT_QUIET_RX, { threshold: 0.35, blanking: false, notch: false }, { threshold: 0.12, blanking: true, notch: false }]) {
      const cfg = quietRxConfig(s);
      const r = await listen(sig, { bands: cfg.quiet6, threshold: cfg.q6Threshold, stages: cfg.q6Stages });
      expect(r.apps.map((h) => h.band), JSON.stringify(s)).toEqual(['near']);
    }
  });

  it('a real quiet file from the direct sender (rendered at 44.1 kHz) and an APP frame from the platform sender are both received by the platform listener’s configuration', async () => {
    const run = 0x0abc;
    const plan = await Q6Plan.create({ name: diagFileName(run), mime: 'application/octet-stream', bytes: diagFileBytes(run) }, { profile: getQ6Profile('q6-auto')!, maxFileSize: 1 << 20, compression: 'off', protection: V71_PROTECTION.reliability });
    const file = resampleHQ(renderQ6ToSamples(plan, plan.bursts(), 44100, 0.35), 44100, 48000);
    const frame = playFrame(cond(0, { direct: true }));
    const cfg = quietRxConfig(DEFAULT_QUIET_RX);
    const r = await listen(air(concatF32([frame, silence(0.3, SR), file])), { bands: cfg.quiet6, threshold: cfg.q6Threshold, stages: cfg.q6Stages });
    expect(r.apps).toHaveLength(1);
    expect(r.files).toHaveLength(1);
    expect(checkDiagFile(r.files[0].name, r.files[0].bytes)).toEqual({ run, intact: true });
    // The same file through a path without the quiet range does not arrive: reported as not received, never as verified.
    const lost = await listen(air(lowpass(concatF32([frame, silence(0.3, SR), file]), SR, 17000)), { bands: cfg.quiet6 });
    expect(lost.files).toHaveLength(0);
    expect(lost.apps).toHaveLength(0);
  }, 60_000);
});

describe('V9.4 file-completion answers on the validated return profile', () => {
  const payload = new Uint8Array([3, 0, 0, 0, 7, 1, 2, 3]);

  it('the default answer is unchanged (main quiet band, 80 ms wake-up) and its computed air time is its real length', async () => {
    const x = renderQ6Control(0x1234, 9, payload, 0.35);
    expect(Math.abs((x.length / SR) * 1000 - q6ControlAirtimeMs(payload.length))).toBeLessThan(1);
    expect((await listen(air(x), { bands: [Q6_CONTROL_BAND] })).controls).toBe(1);
  });

  it('an answer on a validated compatibility band with the long wake-up is decoded by a V9.4 sender’s control receiver, and only there', async () => {
    const band = q6BandByKey('hf16')!;
    const x = renderQ6Control(0x1234, 9, payload, 0.35, SR, { band, leadMs: 300 });
    expect(Math.abs((x.length / SR) * 1000 - q6ControlAirtimeMs(payload.length, { band, leadMs: 300 }))).toBeLessThan(1);
    expect(q6ControlAirtimeMs(payload.length, { band, leadMs: 300 }) - q6ControlAirtimeMs(payload.length)).toBeCloseTo(220, 6);
    // The V9.4 sender listens on the control band plus every band a return profile may use.
    const senderBands = [Q6_CONTROL_BAND, ...listenBands().filter((b) => b.key !== Q6_CONTROL_BAND.key)];
    expect((await listen(air(x), { bands: senderBands })).controls).toBe(1);
    expect((await listen(air(x), { bands: [Q6_CONTROL_BAND] })).controls).toBe(0);
    // On the path that removes the quiet range, the default answer is lost and the validated one arrives.
    const path = (y: Float32Array) => air(lowpass(y, SR, 17000));
    expect((await listen(path(renderQ6Control(0x1234, 9, payload, 0.35)), { bands: senderBands })).controls).toBe(0);
    expect((await listen(path(x), { bands: senderBands })).controls).toBe(1);
  });
});

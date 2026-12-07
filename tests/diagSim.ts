/**
 * Helpers for the V9.4 diagnostics tests: a synthetic acoustic path (gain, noise, a brick-wall
 * low-pass, sample-rate conversion, a speaker that needs time to wake) between the real V6
 * modulator and a real ReceiverEngine.
 *
 * WAVEFORM SIMULATION. It shows that the measuring tools measure what they claim. It contains no
 * real speaker, microphone, browser or operating system, and is never a physical result.
 */
import { renderApp } from '../src/platform/air';
import { AppKind, decodeApp, type AppFrame } from '../src/platform/appFrame';
import { physicalChannel } from '../src/platform/channels';
import { encodeProfile } from '../src/platform/linkProfile';
import type { DiagRx } from '../src/platform/node';
import { decodeDiag, encodeDiag } from '../src/platform/payloads';
import { listenBands } from '../src/platform/rxConfig';
import type { Q6Band } from '../src/modem/quiet6/params';
import { ReceiverEngine, type EngineSnapshot } from '../src/transfer/engine';
import type { BandTracker } from '../src/diag/receiveTest';
import { conditionFlags, conditionProfile, DIAG_PHASE_OPEN, DIAG_PHASE_RELEASED, type DiagCondition, type DiagConsent } from '../src/diag/transmitTest';
import { addNoise, concatF32, silence } from './helpers';

export const SR = 48000;
export const PHONE = 0xb0000002;
export const ALL: DiagConsent = { hf: true, audible: true };
export const QUIET_ONLY: DiagConsent = { hf: false, audible: false };

/** Windowed-sinc low-pass (Blackman, linear phase): a path that removes everything above `cutoffHz` (transition ≈ 0.5 kHz at 48 kHz). */
export function lowpass(x: Float32Array, sr: number, cutoffHz: number, taps = 513): Float32Array {
  const h = new Float64Array(taps);
  const m = (taps - 1) / 2;
  const fc = cutoffHz / sr;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const d = i - m;
    const s = d === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d);
    h[i] = s * (0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1)));
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const out = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    const k0 = Math.max(0, n + m - (x.length - 1)), k1 = Math.min(taps - 1, n + m);
    let acc = 0;
    for (let k = k0; k <= k1; k++) acc += h[k] * x[n + m - k];
    out[n] = acc;
  }
  return out;
}

/**
 * Sample-rate conversion with a pass band up to 0.46 × the lower rate (a converter as an audio
 * device has one: the quiet bands up to 20 kHz survive 44.1 kHz ↔ 48 kHz).
 */
export function resampleHQ(x: Float32Array, from: number, to: number): Float32Array {
  const ratio = to / from;
  const n = Math.floor((x.length - 1) * ratio);
  const out = new Float32Array(n);
  const half = 64;
  const fc = (0.485 * Math.min(from, to)) / from;
  for (let i = 0; i < n; i++) {
    const t = i / ratio;
    const c = Math.floor(t);
    let acc = 0;
    for (let k = Math.max(0, c - half + 1); k <= Math.min(x.length - 1, c + half); k++) {
      const d = t - k;
      const s = Math.abs(d) < 1e-9 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d);
      acc += x[k] * s * (0.42 + 0.5 * Math.cos((Math.PI * d) / half) + 0.08 * Math.cos((2 * Math.PI * d) / half));
    }
    out[i] = acc;
  }
  return out;
}

/** Through the air: attenuation, silence before and after, background noise. */
export function air(x: Float32Array, o: { gain?: number; noise?: number; seed?: number; sr?: number; pre?: number; post?: number } = {}): Float32Array {
  const sr = o.sr ?? SR;
  const g = o.gain ?? 0.1;
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = x[i] * g;
  return addNoise(concatF32([silence(o.pre ?? 0.4, sr), y, silence(o.post ?? 0.4, sr)]), o.noise ?? 0.002, o.seed ?? 1);
}

/** A speaker (or amplifier) that emits nothing for the first `ms` after playback starts, then ramps up over 10 ms. */
export function wakeUp(x: Float32Array, ms: number, sr = SR): Float32Array {
  const out = x.slice();
  const n = Math.round((ms / 1000) * sr), ramp = Math.round(0.01 * sr);
  for (let i = 0; i < Math.min(n, out.length); i++) out[i] = 0;
  for (let i = 0; i < ramp && n + i < out.length; i++) out[n + i] *= i / ramp;
  return out;
}

export interface Heard { data: Uint8Array; band: string; snrDb: number; levelDb: number }
export interface ListenResult { apps: Heard[]; controls: number; files: Array<{ name: string; bytes: Uint8Array }>; snapshot: EngineSnapshot }

/** A real receiver; by default the configuration of a V9.4 listener during a receive test (every band). */
export async function listen(sig: Float32Array, o: { sr?: number; bands?: Q6Band[]; threshold?: number; stages?: { blanking?: boolean; notch?: boolean }; tracker?: BandTracker; each?: (chunk: Float32Array) => void } = {}): Promise<ListenResult> {
  const apps: Heard[] = [];
  const files: Array<{ name: string; bytes: Uint8Array }> = [];
  let controls = 0;
  const e = new ReceiverEngine({ profiles: [], sampleRate: o.sr ?? SR, maxFileSize: 1 << 20, quiet6: o.bands ?? listenBands({ audible: true }), q6Threshold: o.threshold, q6Stages: o.stages }, (ev) => {
    if (ev.kind === 'app') apps.push({ data: ev.data, band: ev.band, snrDb: ev.snrDb, levelDb: ev.levelDb });
    else if (ev.kind === 'control') controls++;
    else if (ev.kind === 'receiver' && ev.event.kind === 'verified') files.push({ name: ev.event.meta.name, bytes: ev.event.file });
  });
  for (let off = 0; off < sig.length; off += 2048) {
    const chunk = sig.subarray(off, off + 2048);
    e.push(chunk);
    o.each?.(chunk);
    await e.idle();
    o.tracker?.note(e.snapshot());
  }
  await e.idle();
  return { apps, controls, files, snapshot: e.snapshot() };
}

export const cond = (channel: number, o: Partial<DiagCondition> = {}): DiagCondition => ({ channel, leadMs: 80, micOpen: false, direct: false, ...o });

/** The deterministic test frame of one condition, exactly as the transmit test builds it. */
export function diagFrame(c: DiagCondition, copy = 0, run = 0x1234, consent: DiagConsent = ALL, rate = 0): AppFrame {
  return {
    // A distinct frame id per condition and copy, as the node assigns them (a receiver drops repeated ids).
    kind: AppKind.Diag, secure: false, src: PHONE, dst: 0, chan: 0, id: 1000 + copy + (c.channel << 4) + (c.micOpen ? 512 : 0) + [80, 150, 250, 300].indexOf(c.leadMs) * 1024 + (c.direct ? 8192 : 0),
    payload: encodeDiag({ run, step: c.micOpen ? DIAG_PHASE_OPEN : DIAG_PHASE_RELEASED, index: copy | (rate << 4), elapsedMs: 0, profile: encodeProfile(conditionProfile(c)), flags: conditionFlags(c, consent), amplitude: 70 }),
  };
}

export function playFrame(c: DiagCondition, o: { sr?: number; copy?: number; consent?: DiagConsent; run?: number } = {}): Float32Array {
  return renderApp(diagFrame(c, o.copy ?? 0, o.run ?? 0x1234, o.consent ?? ALL), { sampleRate: o.sr ?? SR, amplitude: 0.35, channel: c.channel, robust: true, leadMs: c.leadMs });
}

/** What the node records for a decoded test frame (null: not a test frame). */
export function toDiagRx(h: Heard, at = 0): DiagRx | null {
  const f = decodeApp(h.data);
  if (!f.ok || f.frame.kind !== AppKind.Diag) return null;
  const d = decodeDiag(f.frame.payload);
  return d ? { ...d, from: f.frame.src, at, band: h.band, snrDb: h.snrDb, levelDb: h.levelDb } : null;
}

/** Decoded-frame records without a waveform (for the rules of the diagnosis). */
export function rxOf(c: DiagCondition, copies = 2, consent: DiagConsent = ALL, snrDb = 18): DiagRx[] {
  return Array.from({ length: copies }, (_, i) => ({ ...decodeDiag(diagFrame(c, i, 0x1234, consent).payload)!, from: PHONE, at: i, band: physicalChannel(c.channel).band.key, snrDb, levelDb: -40 }));
}

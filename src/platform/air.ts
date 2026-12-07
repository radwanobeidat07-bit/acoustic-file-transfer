/**
 * Rendering APP frames as quiet bursts (unchanged V6 modulator).
 *
 * Mode choice: frames ≤ 40 body bytes (ACK, HELLO, RECEIPT, game moves) use DBPSK rate 1/2 —
 * the most robust V6 mode, and on short frames the cost is small. Longer frames (text) use
 * DQPSK rate 1/2 unless the caller asks for robust. A short in-band wake-up pilot precedes
 * the burst (speaker amplifiers that power down between sounds would clip the preamble).
 */
import { encodeQ6Frame } from '../modem/quiet6/frames';
import { Q6Modulator } from '../modem/quiet6/modulator';
import { burstSeconds, Q6_MODES, type Q6Band, type Q6Mode } from '../modem/quiet6/params';
import { encodeApp, type AppFrame } from './appFrame';
import { physicalChannel } from './channels';

export const APP_LEAD_MS = 80;
export const APP_GAP_MS = 25;
export const ROBUST_BELOW_BYTES = 40;

const mods = new Map<string, Q6Modulator>();

function modulator(band: Q6Band, sampleRate: number, amplitude: number): Q6Modulator {
  const key = `${band.key}:${sampleRate}:${amplitude}`;
  let m = mods.get(key);
  if (!m) {
    m = new Q6Modulator(band, sampleRate, amplitude);
    mods.set(key, m);
  }
  return m;
}

export function appBody(f: AppFrame): Uint8Array {
  return encodeQ6Frame({ type: 'app', data: encodeApp(f) });
}

export function appMode(bodyBytes: number, robust = false): Q6Mode {
  return robust || bodyBytes <= ROBUST_BELOW_BYTES ? Q6_MODES[0] : Q6_MODES[1];
}

/** V9.4: the wake-up pilot is selectable per transmission (80, 150, 250 or 300 ms); never longer than 300 ms. */
export const APP_LEAD_MAX_MS = 300;

function leadMsOf(o: { leadMs?: number }): number {
  return Math.max(0, Math.min(APP_LEAD_MAX_MS, o.leadMs ?? APP_LEAD_MS));
}

function leadIn(band: Q6Band, sampleRate: number, amplitude: number, ms: number): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate);
  const out = new Float32Array(n);
  const a = Math.min(0.05, amplitude * 0.15);
  const on = Math.round(n * 0.7);
  for (let i = 0; i < on; i++) out[i] = a * Math.sin((Math.PI * i) / on) ** 2 * Math.sin((2 * Math.PI * band.centerHz * i) / sampleRate);
  return out;
}

export interface RenderOptions {
  sampleRate: number;
  amplitude: number;
  /** Physical channel index (src/platform/channels.ts). */
  channel?: number;
  robust?: boolean;
  /** Append this audio after the burst (e.g. a ranging chirp), separated by `tailGapMs`. */
  tail?: Float32Array;
  tailGapMs?: number;
  /** V9.4: wake-up pilot length (ms, default APP_LEAD_MS). */
  leadMs?: number;
}

/** Render one APP frame: wake-up pilot · burst · gap [· tail]. */
export function renderApp(f: AppFrame, o: RenderOptions): Float32Array {
  const band = physicalChannel(o.channel ?? 0).band;
  const body = appBody(f);
  const burst = modulator(band, o.sampleRate, o.amplitude).render(body, appMode(body.length, o.robust));
  const lead = leadIn(band, o.sampleRate, o.amplitude, leadMsOf(o));
  const gap = Math.round((APP_GAP_MS / 1000) * o.sampleRate);
  const tailGap = o.tail ? Math.round(((o.tailGapMs ?? 120) / 1000) * o.sampleRate) : 0;
  const out = new Float32Array(lead.length + burst.length + gap + tailGap + (o.tail?.length ?? 0));
  out.set(lead);
  out.set(burst, lead.length);
  if (o.tail) out.set(o.tail, lead.length + burst.length + gap + tailGap);
  return out;
}

/** Air time (ms) of an APP frame, without rendering. */
export function appAirtimeMs(f: AppFrame, o: { channel?: number; robust?: boolean; leadMs?: number } = {}): number {
  const band = physicalChannel(o.channel ?? 0).band;
  const body = appBody(f);
  return leadMsOf(o) + burstSeconds(band, appMode(body.length, o.robust), body.length) * 1000 + APP_GAP_MS;
}

/** V9.4 (event log): what one APP frame is on the air, without rendering it. */
export function appAirInfo(f: AppFrame, o: { channel?: number; robust?: boolean; leadMs?: number } = {}): { band: Q6Band; mode: Q6Mode; bodyBytes: number; airMs: number; leadMs: number } {
  const band = physicalChannel(o.channel ?? 0).band;
  const body = appBody(f);
  return { band, mode: appMode(body.length, o.robust), bodyBytes: body.length, airMs: appAirtimeMs(f, o), leadMs: leadMsOf(o) };
}

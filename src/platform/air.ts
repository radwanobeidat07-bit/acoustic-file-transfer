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

function leadIn(band: Q6Band, sampleRate: number, amplitude: number): Float32Array {
  const n = Math.round((APP_LEAD_MS / 1000) * sampleRate);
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
}

/** Render one APP frame: wake-up pilot · burst · gap [· tail]. */
export function renderApp(f: AppFrame, o: RenderOptions): Float32Array {
  const band = physicalChannel(o.channel ?? 0).band;
  const body = appBody(f);
  const burst = modulator(band, o.sampleRate, o.amplitude).render(body, appMode(body.length, o.robust));
  const lead = leadIn(band, o.sampleRate, o.amplitude);
  const gap = Math.round((APP_GAP_MS / 1000) * o.sampleRate);
  const tailGap = o.tail ? Math.round(((o.tailGapMs ?? 120) / 1000) * o.sampleRate) : 0;
  const out = new Float32Array(lead.length + burst.length + gap + tailGap + (o.tail?.length ?? 0));
  out.set(lead);
  out.set(burst, lead.length);
  if (o.tail) out.set(o.tail, lead.length + burst.length + gap + tailGap);
  return out;
}

/** Air time (ms) of an APP frame, without rendering. */
export function appAirtimeMs(f: AppFrame, o: { channel?: number; robust?: boolean } = {}): number {
  const band = physicalChannel(o.channel ?? 0).band;
  const body = appBody(f);
  return APP_LEAD_MS + burstSeconds(band, appMode(body.length, o.robust), body.length) * 1000 + APP_GAP_MS;
}

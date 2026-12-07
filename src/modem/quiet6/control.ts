/**
 * V7 quiet control channel: one V6 burst per control message.
 *
 * Used only by the optional connected workflow (quiet discovery, connections, offers,
 * delivery confirmation). Direct transfers never send or wait for any of this.
 *
 * Physical layer: the unchanged V6 modulator, 18.5–20 kHz band, DBPSK rate ½ (the most
 * robust V6 mode — control messages are short, so robustness costs little air time),
 * a short in-band wake-up pilot (speaker amplifiers that power down between sounds
 * would otherwise clip the preamble of a reply) and a short trailing gap.
 */
import { encodeQ6Frame } from './frames';
import { Q6Modulator } from './modulator';
import { burstSeconds, DEFAULT_Q6_PROFILE, Q6_MODES, type Q6Band, type Q6Mode } from './params';
import { q6LeadIn } from './plan';

export const Q6_CONTROL_BAND: Q6Band = DEFAULT_Q6_PROFILE.band;
export const Q6_CONTROL_MODE: Q6Mode = Q6_MODES[0];
/** Wake-up pilot before a control burst (ms) and gap after it (ms). */
export const Q6_CONTROL_LEAD_MS = 80;
export const Q6_CONTROL_GAP_MS = 25;

const mods = new Map<string, Q6Modulator>();

/** V9.4: where and how a control answer is sent (default: the main quiet band, 80 ms wake-up pilot). */
export interface Q6ControlTx {
  band?: Q6Band;
  leadMs?: number;
}

export function q6ControlBody(transferId: number, seq: number, payload: Uint8Array): Uint8Array {
  return encodeQ6Frame({ type: 'control', transferId: transferId >>> 0, seq: seq >>> 0, payload });
}

/** Render one quiet control message (default 48 kHz, the session rate). */
export function renderQ6Control(transferId: number, seq: number, payload: Uint8Array, amplitude: number, sampleRate = 48000, tx: Q6ControlTx = {}): Float32Array {
  const band = tx.band ?? Q6_CONTROL_BAND;
  const key = `${band.key}:${sampleRate}:${amplitude}`;
  let mod = mods.get(key);
  if (!mod) {
    mod = new Q6Modulator(band, sampleRate, amplitude);
    mods.set(key, mod);
  }
  const burst = mod.render(q6ControlBody(transferId, seq, payload), Q6_CONTROL_MODE);
  const lead = q6LeadIn({ ...DEFAULT_Q6_PROFILE, band }, sampleRate, Math.max(0, Math.min(300, tx.leadMs ?? Q6_CONTROL_LEAD_MS)), amplitude);
  const gap = Math.round((Q6_CONTROL_GAP_MS / 1000) * sampleRate);
  const out = new Float32Array(lead.length + burst.length + gap);
  out.set(lead);
  out.set(burst, lead.length);
  return out;
}

/** Air time (ms) of a quiet control message with a payload of `payloadBytes`. */
export function q6ControlAirtimeMs(payloadBytes: number, tx: Q6ControlTx = {}): number {
  const body = 1 + 4 + 4 + payloadBytes + 4;
  return Math.max(0, Math.min(300, tx.leadMs ?? Q6_CONTROL_LEAD_MS)) + burstSeconds(tx.band ?? Q6_CONTROL_BAND, Q6_CONTROL_MODE, body) * 1000 + Q6_CONTROL_GAP_MS;
}

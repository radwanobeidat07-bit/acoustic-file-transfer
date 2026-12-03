/**
 * Session I/O abstraction and rendering of session traffic to audio (48 kHz).
 * The session state machines only talk to SessionIO, so the same code runs against
 * the browser (AudioContext playback, timers) and the bidirectional acoustic simulator
 * used by the tests.
 */
import { MfskModulator } from '../../modem/mfskModulator';
import { OfdmModulator } from '../../modem/ofdm/ofdmModulator';
import { OFDM_RATE } from '../../modem/ofdm/params';
import { getMfskProfile } from '../../modem/profiles';
import { FrameType, PROTOCOL_VERSION } from '../frame';
import { FrameCodec } from '../frameCodec';
import type { TxConfig } from '../adaptive/linkController';
import type { PlannedFrame, TransmissionPlan } from '../../transfer/sender';
import { encodeControl, type ControlEnvelope } from './control';
import { CONTROL_FEC, CONTROL_MFSK, CONTROL_MFSK_ROBUST, CONTROL_OFDM, PROBE_FILLER, probeParams } from './links';

export const SESSION_RATE = OFDM_RATE;
export const UNIT_GAP_MS = 30;

export interface SessionIO {
  /** Monotonic time in milliseconds. */
  now(): number;
  setTimer(ms: number, cb: () => void): number;
  clearTimer(id: number): void;
  /** Play 48 kHz samples through the speaker; resolves when playback has ended. */
  transmit(samples: Float32Array): Promise<void>;
}

export type ControlLink = 'ofdm' | 'mfsk' | 'mfsk-robust';

const controlCodec = new FrameCodec(CONTROL_FEC);
const mfskCodec = new FrameCodec(CONTROL_MFSK.fec);
const ctrlMod = new Map<number, OfdmModulator>();

function gap(): Float32Array {
  return new Float32Array(Math.round((UNIT_GAP_MS / 1000) * SESSION_RATE));
}

export function concat(parts: Float32Array[]): Float32Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Frame-codec bytes of a CONTROL frame. */
export function controlFrameBytes(codec: FrameCodec, transferId: number, seq: number, env: ControlEnvelope): Uint8Array {
  const payload = encodeControl(env);
  return codec.encode({ version: PROTOCOL_VERSION, type: FrameType.Control, transferId, seq, payloadLength: payload.length, payload });
}

/** Render one control message on the given control link. */
export function renderControl(link: ControlLink, transferId: number, seq: number, env: ControlEnvelope, amplitude: number): Float32Array {
  if (link === 'ofdm') {
    let mod = ctrlMod.get(amplitude);
    if (!mod) {
      mod = new OfdmModulator(CONTROL_OFDM, { amplitude });
      ctrlMod.set(amplitude, mod);
    }
    return concat([mod.renderBurst([controlFrameBytes(controlCodec, transferId, seq, env)], CONTROL_FEC), gap()]);
  }
  const profile = link === 'mfsk' ? CONTROL_MFSK : CONTROL_MFSK_ROBUST;
  const mod = new MfskModulator(profile.modem, SESSION_RATE, amplitude);
  return concat([mod.renderFrame(controlFrameBytes(mfskCodec, transferId, seq, env)), gap()]);
}

/** Wideband calibration probe: one BPSK burst carrying a PROBE control message as filler. */
export function renderProbe(transferId: number, seq: number, maxHz: number, amplitude: number, epoch: number): Float32Array {
  const mod = new OfdmModulator(probeParams(maxHz), { amplitude });
  const codec = new FrameCodec(CONTROL_FEC);
  const bytes = controlFrameBytes(codec, transferId, seq, { direction: 'toReceiver', epoch, msg: { type: 7, body: { filler: PROBE_FILLER } } });
  return concat([mod.renderBurst([bytes], CONTROL_FEC), gap()]);
}

/**
 * Render a data window in the given configuration: OFDM bursts of up to
 * framesPerBurst equal-length frames (the POLL rides in the last burst), or MFSK frames
 * followed by an MFSK POLL.
 */
export function renderDataWindow(cfg: TxConfig, plan: TransmissionPlan, frames: PlannedFrame[], poll: ControlEnvelope, pollSeq: number, amplitude: number): Float32Array {
  const parts: Float32Array[] = [];
  if (cfg.kind === 'mfsk') {
    const p = getMfskProfile(cfg.profileId)!;
    const mod = new MfskModulator(p.modem, SESSION_RATE, amplitude);
    for (const f of frames) parts.push(mod.renderFrame(plan.encode(f)), gap());
    parts.push(mod.renderFrame(controlFrameBytes(new FrameCodec(p.fec), plan.transferId, pollSeq, poll)), gap());
    return concat(parts);
  }
  const mod = new OfdmModulator(cfg.params, { amplitude });
  const fec = plan.codec.fec;
  const pollBytes = controlFrameBytes(plan.codec, plan.transferId, pollSeq, poll);
  // Group consecutive frames of equal on-air length into bursts.
  const groups: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  let curLen = -1;
  for (const f of frames) {
    const b = plan.encode(f);
    if (cur.length && (b.length !== curLen || cur.length >= cfg.framesPerBurst)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(b);
    curLen = b.length;
  }
  if (cur.length) groups.push(cur);
  if (!groups.length || groups[groups.length - 1].length >= Math.min(64, cfg.framesPerBurst + 1)) groups.push([]);
  groups[groups.length - 1].push(pollBytes);
  for (const g of groups) parts.push(mod.renderBurst(g, fec), gap());
  return concat(parts);
}

/** Expected air time (ms) of a control reply on a link (for timeouts). */
const airtimeCache = new Map<string, number>();
export function controlAirtimeMs(link: ControlLink, bytes = 60): number {
  const key = `${link}:${bytes}`;
  let v = airtimeCache.get(key);
  if (v === undefined) {
    const filler: ControlEnvelope = { direction: 'toSender', epoch: 0, msg: { type: 7, body: { filler: Math.max(0, bytes - 6) } } };
    v = (renderControl(link, 0, 0, filler, 0.5).length / SESSION_RATE) * 1000;
    airtimeCache.set(key, v);
  }
  return v;
}

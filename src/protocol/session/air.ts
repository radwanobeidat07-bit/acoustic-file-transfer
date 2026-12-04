/**
 * Session I/O abstraction and rendering of session traffic to audio (48 kHz).
 * The session state machines only talk to SessionIO, so the same code runs against
 * the browser (AudioContext playback, timers) and the bidirectional acoustic simulator
 * used by the tests.
 */
import { MfskModulator } from '../../modem/mfskModulator';
import { OfdmModulator } from '../../modem/ofdm/ofdmModulator';
import { OFDM_RATE } from '../../modem/ofdm/params';
import { getMfskProfile, rawBitrate } from '../../modem/profiles';
import { FrameType, PROTOCOL_VERSION } from '../frame';
import { FrameCodec } from '../frameCodec';
import type { TxConfig } from '../adaptive/linkController';
import type { PlannedFrame, TransmissionPlan } from '../../transfer/sender';
import { encodeControl, type ControlEnvelope } from './control';
import { renderQ6Control } from '../../modem/quiet6/control';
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

/** 'q6' (V7): the quiet V6 control burst (18.5–20 kHz), used by quiet connected sessions. */
export type ControlLink = 'ofdm' | 'mfsk' | 'mfsk-robust' | 'q6';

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
  return renderControlPayload(link, transferId, seq, encodeControl(env), amplitude);
}

/**
 * Render an already-encoded CONTROL payload (V3 session message, or a V4 link message,
 * which carries version byte 4) on the given control link.
 */
export function renderControlPayload(link: ControlLink, transferId: number, seq: number, payload: Uint8Array, amplitude: number): Float32Array {
  if (link === 'q6') return renderQ6Control(transferId, seq, payload, amplitude, SESSION_RATE);
  const frame = (codec: FrameCodec) => codec.encode({ version: PROTOCOL_VERSION, type: FrameType.Control, transferId, seq, payloadLength: payload.length, payload });
  if (link === 'ofdm') {
    let mod = ctrlMod.get(amplitude);
    if (!mod) {
      mod = new OfdmModulator(CONTROL_OFDM, { amplitude });
      ctrlMod.set(amplitude, mod);
    }
    return concat([mod.renderBurst([frame(controlCodec)], CONTROL_FEC), gap()]);
  }
  const profile = link === 'mfsk' ? CONTROL_MFSK : CONTROL_MFSK_ROBUST;
  const mod = new MfskModulator(profile.modem, SESSION_RATE, amplitude);
  return concat([mod.renderFrame(frame(mfskCodec)), gap()]);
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
 * framesPerBurst frames (the POLL rides in the last burst, so the receiver only replies
 * once the whole window has been heard), or MFSK frames followed by an MFSK POLL.
 *
 * Burst packing ('optimal', V3.1): frames of different lengths share a burst (they are
 * zero-padded to the burst's slot size). The partition minimises total air time —
 * every extra burst costs a bootstrap (~0.3 s), every padded slot costs symbols.
 * 'equal' reproduces V3.0, which started a new burst whenever the frame length
 * changed (a 50-byte file took three bursts: META, DATA, POLL).
 */
export function renderDataWindow(
  cfg: TxConfig,
  plan: TransmissionPlan,
  frames: PlannedFrame[],
  poll: ControlEnvelope,
  pollSeq: number,
  amplitude: number,
  packing: 'optimal' | 'equal' = 'optimal',
): Float32Array {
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
  const encoded = frames.map((f) => plan.encode(f));
  const groups = packing === 'equal' ? packEqual(encoded, cfg.framesPerBurst) : packOptimal(encoded, pollBytes.length, cfg.framesPerBurst, mod);
  groups[groups.length - 1].push(pollBytes);
  for (const g of groups) parts.push(mod.renderBurst(g, fec), gap());
  return concat(parts);
}

/** V3.0 grouping: consecutive frames of equal length; POLL appended to the last burst if room. */
function packEqual(encoded: Uint8Array[], fpb: number): Uint8Array[][] {
  const groups: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  let curLen = -1;
  for (const b of encoded) {
    if (cur.length && (b.length !== curLen || cur.length >= fpb)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(b);
    curLen = b.length;
  }
  if (cur.length) groups.push(cur);
  if (!groups.length || groups[groups.length - 1].length >= Math.min(64, fpb + 1)) groups.push([]);
  return groups;
}

/**
 * Air-time-optimal partition of the frames (sorted by length, longest first) into
 * bursts of ≤ fpb frames; the last burst additionally carries the POLL. Exact dynamic
 * programme over contiguous runs of the sorted list (O(n · fpb)).
 */
function packOptimal(encoded: Uint8Array[], pollLen: number, fpb: number, mod: OfdmModulator): Uint8Array[][] {
  const order = encoded.map((b, i) => ({ b, i })).sort((x, y) => y.b.length - x.b.length);
  const { groups } = partition(order.map((o) => o.b.length), pollLen, fpb, mod);
  return groups.length ? groups.map((g) => g.map((k) => order[k].b)) : [[]];
}

/** Partition sorted (descending) frame lengths into bursts; returns index groups and total samples. */
function partition(lens: number[], pollLen: number, fpb: number, mod: OfdmModulator): { groups: number[][]; samples: number } {
  const n = lens.length;
  const cap = Math.max(1, Math.min(63, fpb));
  const gapSamples = Math.round((UNIT_GAP_MS / 1000) * SESSION_RATE);
  const cost = (j: number, i: number, withPoll: boolean) => {
    const count = i - j + (withPoll ? 1 : 0);
    const slot = Math.max(16, j < i ? lens[j] : 0, withPoll ? pollLen : 0);
    return mod.burstSampleCount(count * slot) + gapSamples;
  };
  if (n === 0) return { groups: [], samples: cost(0, 0, true) };
  const best = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  best[0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = Math.max(0, i - cap); j < i; j++) {
      const c = best[j] + cost(j, i, i === n);
      if (c < best[i]) {
        best[i] = c;
        from[i] = j;
      }
    }
  }
  const groups: number[][] = [];
  for (let i = n; i > 0; i = from[i]) groups.unshift(Array.from({ length: i - from[i] }, (_, k) => from[i] + k));
  return { groups, samples: best[n] };
}

/** Air time (ms) of a data window with the given encoded frame lengths, without rendering it. */
export function dataWindowAirtimeMs(cfg: TxConfig, frameLens: number[], pollLen = 60): number {
  if (cfg.kind === 'mfsk') {
    const p = getMfskProfile(cfg.profileId)!;
    // MFSK: every frame is rendered on its own (preamble + sync + bytes): approximate
    // with the profile's raw rate plus a fixed per-frame preamble/gap allowance.
    const bytes = frameLens.reduce((a, b) => a + b, 0) + pollLen;
    return ((bytes * 8) / rawBitrate(p.modem) + 0.25 * (frameLens.length + 1)) * 1000;
  }
  const mod = new OfdmModulator(cfg.params, { amplitude: 0.5 });
  const lens = [...frameLens].sort((x, y) => y - x);
  return (partition(lens, pollLen, cfg.framesPerBurst, mod).samples / SESSION_RATE) * 1000;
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

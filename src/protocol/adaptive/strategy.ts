/**
 * V3.1 transfer-strategy selection.
 *
 * The user's *preference* (Speed / Automatic / Reliability) and the internal *strategy*
 * are separate. Every preference can use every strategy; the preference only changes the
 * starting configuration, safety margins and how strongly the risk of a failed attempt
 * is weighted. The selector estimates the receiver-confirmed completion time of each
 * strategy and picks the best score:
 *
 *  - **fast**  — no handshake: the whole payload in one window, in a predefined (or
 *    recently proven) configuration, ending with a POLL; the receiver joins the session
 *    from that POLL and answers with a compact DONE. One acoustic round trip.
 *  - **light** — no handshake: a short first window in the predefined configuration;
 *    the receiver's ACK carries a channel report measured on those data bursts (OFDM
 *    training reused as calibration), and the link controller adapts from the second
 *    window on.
 *  - **full**  — the complete V3 session: HELLO + wideband calibration probe +
 *    capability exchange, then adaptive windows.
 *
 * Fast and light escalate automatically: if no answer arrives, the sender falls back to
 * the full handshake, which resumes from whatever the receiver already holds.
 *
 * Time estimates use the actual air time of the rendered configurations; the success
 * probabilities and the adapted-rate gains are **heuristic priors** (documented in
 * docs/V3.1.md) derived from the simulated benchmarks, not physical measurements.
 */
import { codeRateValue } from '../../dsp/convolutional';
import { planCarriers, type OfdmParams } from '../../modem/ofdm/params';
import type { Capabilities, ChannelReport } from '../session/control';
import { controlAirtimeMs, dataWindowAirtimeMs } from '../session/air';
import type { Preference, TxConfig } from './linkController';

export type Strategy = 'fast' | 'light' | 'full';
export type StrategyChoice = Strategy | 'auto';

/** What a previous receiver-confirmed session on this device learned (kept ≤ 15 min). */
export interface LinkCache {
  /** Wall-clock time (ms since epoch) the session completed. */
  at: number;
  /** OFDM configuration of the last window that was delivered without loss. */
  params: OfdmParams | null;
  infoRate: number;
  report: ChannelReport | null;
  /** V3.2: the receiver's OFDM replies were not heard last time — ask for MFSK replies at once. */
  robustReplies?: boolean;
}

export const CACHE_MAX_AGE_MS = 15 * 60 * 1000;

export interface StrategyInputs {
  preference: Preference;
  /** Transmitted payload (after compression) and packetisation. */
  payloadBytes: number;
  packetCount: number;
  packetSize: number;
  caps: Capabilities;
  cache?: LinkCache | null;
  /** Wall-clock now (ms since epoch), for cache age. */
  nowMs?: number;
  turnaroundMs: number;
  /** Manual fixed configuration (advanced): strategies keep it. */
  fixed?: TxConfig;
  /** V3.2: Speed starts on the V2 High Speed configuration (16-QAM ½) instead of Balanced. */
  speedHighSpeedStart?: boolean;
}

export interface StrategyEstimate {
  strategy: Strategy;
  /** Estimated time to receiver-confirmed completion when everything works (ms). */
  nominalMs: number;
  /** Prior probability that the first attempt needs recovery. */
  pFail: number;
  /** Expected time including recovery (ms). */
  expectedMs: number;
  score: number;
}

export interface StrategyDecision {
  strategy: Strategy;
  reason: string;
  /** Starting configuration for fast/light (null for full: chosen after calibration). */
  start: TxConfig | null;
  /** Air-time target of the first window (s) — fast: the whole payload. */
  firstWindowSec: number;
  estimates: StrategyEstimate[];
  usedCache: boolean;
}

const BASE = { fftSize: 1024, cpLength: 256, pilotSpacing: 8 } as const;
/** V2 "Balanced" physical layer: the configuration V2 shipped with (QPSK, rate ½, 1.5–12 kHz). */
export const FAST_DEFAULT: OfdmParams = { ...BASE, loHz: 1500, hiHz: 12000, bitsPerCarrier: 2, codeRate: 1 };
/** V2 "High Speed" physical layer (16-QAM, rate ½, 1.5–12 kHz): V3.2 Speed start. */
export const FAST_HIGHSPEED: OfdmParams = { ...BASE, loHz: 1500, hiHz: 12000, bitsPerCarrier: 4, codeRate: 1 };
/** Conservative start: the control-channel band every device reproduces, QPSK rate ½. */
export const FAST_CONSERVATIVE: OfdmParams = { ...BASE, loHz: 1500, hiHz: 6000, bitsPerCarrier: 2, codeRate: 1 };

interface PrefWeights {
  /** Risk weight: score = expected time × (1 + λ · pFail). */
  lambda: number;
  /** Largest single-window air time the fast path may use (s). */
  fastMaxSec: number;
  framesPerBurst: number;
}
const WEIGHTS: Record<Preference, PrefWeights> = {
  speed: { lambda: 0.5, fastMaxSec: 8, framesPerBurst: 8 },
  auto: { lambda: 1.5, fastMaxSec: 5, framesPerBurst: 8 },
  reliability: { lambda: 4, fastMaxSec: 3, framesPerBurst: 4 },
};

/**
 * Priors (heuristic, from the simulated benchmarks in docs/benchmark-v3-results.md):
 * the adapted rate relative to the starting QPSK-½ configuration after a light
 * calibration (1.5–12 kHz measured) and after a full wideband probe (1–16 kHz).
 */
const GAIN: Record<Preference, { light: number; full: number }> = {
  speed: { light: 2.2, full: 2.9 },
  auto: { light: 1.8, full: 2.3 },
  reliability: { light: 1.3, full: 1.6 },
};
/** Per-second-of-unverified-air risk that a window needs recovery (no cache / fresh cache). */
const RISK_PER_SEC = { cold: 0.035, cached: 0.012 };

export function ofdmTxConfig(params: OfdmParams, framesPerBurst: number, label: string): TxConfig {
  const info = planCarriers(params).rawBitrate * codeRateValue(params.codeRate ?? 0);
  return { kind: 'ofdm', params, framesPerBurst, epoch: params.epoch ?? 0, label, infoRate: info };
}

function cacheUsable(i: StrategyInputs): LinkCache | null {
  const c = i.cache;
  if (!c || !c.params) return null;
  const age = (i.nowMs ?? Date.now()) - c.at;
  if (age < 0 || age > CACHE_MAX_AGE_MS) return null;
  if (c.params.hiHz > i.caps.maxHz) return null;
  return c;
}

/** Starting configuration for the handshake-free paths. */
export function startConfig(i: StrategyInputs): { cfg: TxConfig; usedCache: boolean } {
  const w = WEIGHTS[i.preference];
  if (i.fixed) return { cfg: i.fixed, usedCache: false };
  const c = cacheUsable(i);
  if (c && i.preference !== 'reliability') {
    // Reuse the configuration a recent session proved, without its epoch/bit-map identity.
    const { epoch: _e, ...params } = c.params!;
    return { cfg: ofdmTxConfig(params, w.framesPerBurst, `${describeParams(params)} (reused from the last session)`), usedCache: true };
  }
  const base = i.preference === 'speed' && i.speedHighSpeedStart ? FAST_HIGHSPEED : FAST_DEFAULT;
  const params = i.preference === 'reliability' ? FAST_CONSERVATIVE : { ...base, hiHz: Math.min(base.hiHz, i.caps.maxHz - 500) };
  return { cfg: ofdmTxConfig(params, w.framesPerBurst, describeParams(params)), usedCache: false };
}

export function describeParams(p: OfdmParams): string {
  const mod = p.bitMap ? 'bit-loaded' : ['', 'BPSK', 'QPSK', '', '16-QAM', '', '64-QAM', '', '256-QAM'][p.bitsPerCarrier];
  const rate = ['none', '½', '⅔', '¾', '⅚'][p.codeRate ?? 0];
  return `OFDM ${(p.loHz / 1000).toFixed(1)}–${(p.hiHz / 1000).toFixed(1)} kHz, ${mod}, code ${rate}`;
}

/** Choose a strategy (or honour a forced one) and the starting configuration. */
export function selectStrategy(i: StrategyInputs, forced: StrategyChoice = 'auto'): StrategyDecision {
  const w = WEIGHTS[i.preference];
  const { cfg: start, usedCache } = startConfig(i);
  // Encoded frame sizes: header block + payload + Reed–Solomon parity (≈ 74 bytes per 512-byte packet).
  const enc = (payload: number) => payload + 30 + 16 * Math.ceil(payload / 223);
  const lastPayload = i.payloadBytes - (i.packetCount - 1) * i.packetSize;
  const frameLens = [120 /* META */, ...Array.from({ length: Math.max(0, i.packetCount - 1) }, () => enc(i.packetSize)), enc(Math.max(1, lastPayload))];
  const allAirMs = dataWindowAirtimeMs(start, frameLens);
  const ctrlMs = controlAirtimeMs('ofdm', 40);
  const ackMs = controlAirtimeMs('ofdm', 50);
  const ta = i.turnaroundMs;
  const roundTrip = ta + ackMs + 80; // turnaround + reply air + decode/gaps
  const timeoutMs = ta + controlAirtimeMs('ofdm', 70) + 1000;
  const risk = usedCache ? RISK_PER_SEC.cached : RISK_PER_SEC.cold;
  const gain = GAIN[i.preference];
  const pOf = (sec: number) => 1 - Math.exp(-risk * sec);
  // Window count for adaptive paths: windows grow ×1.5 from ~4 s up to 15 s.
  const windowsFor = (sec: number) => {
    let n = 0;
    let w0 = 4;
    for (let left = sec; left > 0; n++) {
      left -= w0;
      w0 = Math.min(15, w0 * 1.5);
    }
    return Math.max(1, n);
  };
  const est: StrategyEstimate[] = [];
  const handshakeFull = ctrlMs + 750 /* probe */ + ta + controlAirtimeMs('ofdm', 60) + 120;
  {
    // fast
    const nominal = allAirMs + roundTrip;
    const p = pOf(allAirMs / 1000);
    // Recovery: timeout, full handshake (receiver keeps what it got), resend ~half.
    const expected = nominal + p * (timeoutMs + handshakeFull + allAirMs / 2 + roundTrip);
    est.push({ strategy: 'fast', nominalMs: nominal, pFail: p, expectedMs: expected, score: 0 });
  }
  {
    // light: a short first window (~1.5 s) at the start configuration, the rest adapted.
    const firstMs = Math.min(allAirMs, 1800);
    const restMs = Math.max(0, allAirMs - firstMs) / (i.fixed ? 1 : gain.light);
    const nominal = firstMs + restMs + (1 + windowsFor(restMs / 1000)) * roundTrip;
    const p = pOf(firstMs / 1000) * 0.8 + pOf(restMs / 1000) * 0.3;
    const expected = nominal + p * (timeoutMs + handshakeFull);
    est.push({ strategy: 'light', nominalMs: nominal, pFail: p, expectedMs: expected, score: 0 });
  }
  {
    // full: handshake + probe, then everything at the calibrated rate.
    const dataMs = allAirMs / (i.fixed ? 1 : gain.full);
    const nominal = handshakeFull + dataMs + windowsFor(dataMs / 1000) * roundTrip;
    const p = 0.02 + pOf(dataMs / 1000) * 0.25;
    const expected = nominal + p * timeoutMs;
    est.push({ strategy: 'full', nominalMs: nominal, pFail: p, expectedMs: expected, score: 0 });
  }
  for (const e of est) e.score = e.expectedMs * (1 + w.lambda * e.pFail);
  const fastAllowed = allAirMs / 1000 <= w.fastMaxSec;
  const candidates = est.filter((e) => e.strategy !== 'fast' || fastAllowed);
  let pick = candidates.reduce((a, b) => (b.score < a.score ? b : a));
  let reason: string;
  if (forced !== 'auto') {
    pick = est.find((e) => e.strategy === forced)!;
    reason = `forced (engineering setting): ${forced}`;
  } else {
    const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
    reason =
      `${i.payloadBytes} B ≈ ${secs(allAirMs)} of air at the start configuration; estimated ` +
      est.map((e) => `${e.strategy} ${secs(e.expectedMs)}${e.strategy === 'fast' && !fastAllowed ? ' (too long for one window)' : ''}`).join(', ') +
      ` → ${pick.strategy}`;
  }
  return {
    strategy: pick.strategy,
    reason,
    start: pick.strategy === 'full' ? null : start,
    firstWindowSec: pick.strategy === 'fast' ? Infinity : 1.5,
    estimates: est,
    usedCache: usedCache && pick.strategy !== 'full',
  };
}

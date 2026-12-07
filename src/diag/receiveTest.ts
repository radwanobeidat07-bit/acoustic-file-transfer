/**
 * V9.4 receive test: what a device in receive-only mode observed of another device's transmit
 * test, and what that evidence does and does not establish.
 *
 * Everything here is pure: it turns measurements (engine snapshots, tone results, decoded test
 * frames, what the node did with decoded frames) into per-band stages, a table of conditions and a
 * list of findings. Nothing is concluded without a measurement behind it; where one pair of
 * devices cannot separate two causes, the finding says so.
 */
import type { EngineSnapshot } from '../transfer/engine';
import { channelOfBand, channelTier, physicalChannel } from '../platform/channels';
import { bandEdges } from '../modem/quiet6/params';
import { profileLabel, type TxProfile } from '../platform/linkProfile';
import type { DiagRx, RxOutcome } from '../platform/node';
import {
  channelText, conditionKey, conditionLabel, conditionOfFrame, consentOfFrame, DIAG_COPIES, DIAG_PHASE_SELF, runConditions,
  type DiagCondition, type DiagConsent,
} from './transmitTest';
import type { ToneResult } from './toneSweep';

// ---------------------------------------------------------------------------------- bands

export type BandStage = 'no-energy' | 'energy-no-preamble' | 'header-rejected' | 'payload-incomplete' | 'crc-failed' | 'valid-frame' | 'valid-app-frame';

export const BAND_STAGE_TEXT: Record<BandStage, string> = {
  'no-energy': 'no received energy',
  'energy-no-preamble': 'energy received, no preamble found',
  'header-rejected': 'preamble found, header rejected',
  'payload-incomplete': 'header decoded, payload not completed',
  'crc-failed': 'payload received, CRC failed',
  'valid-frame': 'complete valid frame',
  'valid-app-frame': 'valid application frame',
};

/** In-band level must rise this far above its quiet level before it counts as received energy. */
export const ENERGY_RISE_DB = 6;

export interface BandEvidence {
  key: string;
  label: string;
  /** Physical channel index, −1 for a band the platform does not use. */
  channel: number;
  /** Preambles acquired, headers rejected, bodies demodulated, bodies abandoned. */
  detections: number;
  headerFailures: number;
  bursts: number;
  superseded: number;
  /** Frames with a valid CRC-32, with a failed one, and valid APP frames. */
  framesOk: number;
  crcFailed: number;
  appFrames: number;
  /** In-band level: quiet level (20th percentile), sustained maximum, and their difference (dBFS / dB). */
  quietDb: number | null;
  peakDb: number | null;
  riseDb: number | null;
  /** Best preamble correlation seen (the acquisition threshold is 0.2 by default). */
  bestCorrelation: number;
  stage: BandStage;
}

interface Counters { detections: number; headerFailures: number; bursts: number; superseded: number; framesOk: number; crcFailed: number; appFrames: number }

export function classifyBand(c: Counters, riseDb: number | null): BandStage {
  if (c.appFrames > 0) return 'valid-app-frame';
  if (c.framesOk > 0) return 'valid-frame';
  if (c.crcFailed > 0) return 'crc-failed';
  // A header that passed its check but whose body never arrived whole.
  if (c.superseded > 0 || c.detections - c.headerFailures - c.bursts > 0) return 'payload-incomplete';
  if (c.headerFailures > 0) return 'header-rejected';
  return riseDb !== null && riseDb >= ENERGY_RISE_DB ? 'energy-no-preamble' : 'no-energy';
}

/** Accumulates the per-band counters and levels of the engine snapshots of one test. */
export class BandTracker {
  private base = new Map<string, Counters>();
  private cur = new Map<string, Counters & { label: string }>();
  private levels = new Map<string, number[]>();
  private corr = new Map<string, number>();
  /** Full-band input level over the test (dBFS) and clipped samples. */
  rawMinDb: number | null = null;
  rawMaxDb: number | null = null;
  clipped = 0;
  snapshots = 0;
  /** Breaks in the audio stream between the capture thread and the decoder during the test (the capture worklet counts them). */
  gaps = 0;
  gapSamples = 0;
  private gapBase: { gaps: number; lostSamples: number } | null = null;

  note(s: EngineSnapshot): void {
    const q = s.quiet6;
    if (!q) return;
    this.snapshots++;
    if (s.input) {
      this.gapBase ??= { ...s.input };
      this.gaps = Math.max(0, s.input.gaps - this.gapBase.gaps);
      this.gapSamples = Math.max(0, s.input.lostSamples - this.gapBase.lostSamples);
    }
    if (Number.isFinite(q.rawRmsDb)) {
      this.rawMinDb = this.rawMinDb === null ? q.rawRmsDb : Math.min(this.rawMinDb, q.rawRmsDb);
      this.rawMaxDb = this.rawMaxDb === null ? q.rawRmsDb : Math.max(this.rawMaxDb, q.rawRmsDb);
    }
    this.clipped += q.clippedSamples;
    for (const b of q.bands) {
      const c: Counters = { detections: b.detections, headerFailures: b.headerFailures, bursts: b.bursts, superseded: b.superseded, framesOk: b.framesOk, crcFailed: b.crcFailed, appFrames: b.appFrames };
      if (!this.base.has(b.key)) this.base.set(b.key, c);
      this.cur.set(b.key, { ...c, label: b.label });
      const lv = this.levels.get(b.key) ?? [];
      lv.push(b.bandRmsDb);
      if (lv.length > 2400) lv.shift();
      this.levels.set(b.key, lv);
      this.corr.set(b.key, Math.max(this.corr.get(b.key) ?? 0, b.recentPeak));
    }
  }

  evidence(): BandEvidence[] {
    return [...this.cur.entries()].map(([key, c]) => {
      const b = this.base.get(key)!;
      const d: Counters = {
        detections: c.detections - b.detections, headerFailures: c.headerFailures - b.headerFailures, bursts: c.bursts - b.bursts, superseded: c.superseded - b.superseded,
        framesOk: c.framesOk - b.framesOk, crcFailed: c.crcFailed - b.crcFailed, appFrames: c.appFrames - b.appFrames,
      };
      const lv = [...(this.levels.get(key) ?? [])].sort((x, y) => x - y);
      // Sustained maximum: the third-highest interval (one click is not a transmission).
      const quietDb = lv.length >= 8 ? lv[Math.floor(lv.length * 0.2)] : null;
      const peakDb = lv.length >= 8 ? lv[Math.max(0, lv.length - 3)] : null;
      const riseDb = quietDb !== null && peakDb !== null ? peakDb - quietDb : null;
      return { key, label: c.label, channel: channelOfBand(key), ...d, quietDb, peakDb, riseDb, bestCorrelation: this.corr.get(key) ?? 0, stage: classifyBand(d, riseDb) };
    });
  }
}

// ---------------------------------------------------------------------------------- test frames

export interface ConditionResult {
  condition: DiagCondition;
  label: string;
  /** Distinct copies decoded intact, of `copies` sent. */
  decoded: number;
  copies: number;
  snrDb: number | null;
  levelDb: number | null;
  /** Part of the run's plan (false: decoded but not expected from the plan this device computed). */
  expected: boolean;
}

export interface FrameTable {
  run: number | null;
  from: number | null;
  /** What the sender said the run contains (from any decoded frame). */
  consent: DiagConsent | null;
  senderRate: number;
  rows: ConditionResult[];
  /** Frames whose fixed pattern did not match (decoded with a valid CRC but altered contents). */
  altered: number;
  frames: number;
}

/** Sender output rate class carried in the high nibble of DiagFrame.index. */
export const RATE_CLASSES = [48000, 44100, 32000] as const;

export function rateClass(sampleRate: number): number {
  return sampleRate >= 47000 ? 0 : sampleRate >= 44000 ? 1 : 2;
}

/** Group the decoded test frames of the most recent run by condition. */
export function frameTable(frames: DiagRx[], run?: number): FrameTable {
  frames = frames.filter((f) => f.step !== DIAG_PHASE_SELF);
  const intact = frames.filter((f) => f.intact);
  const altered = frames.length - intact.length;
  const pick = run ?? intact.at(-1)?.run ?? null;
  const mine = pick === null ? [] : intact.filter((f) => f.run === pick);
  if (!mine.length) return { run: pick, from: null, consent: null, senderRate: 48000, rows: [], altered, frames: 0 };
  const consent = consentOfFrame(mine[0]);
  const senderRate = RATE_CLASSES[Math.min(RATE_CLASSES.length - 1, mine[0].index >> 4)];
  const got = new Map<string, { condition: DiagCondition; copies: Set<number>; snr: number[]; level: number[] }>();
  for (const f of mine) {
    const condition = conditionOfFrame(f);
    const k = conditionKey(condition);
    const g = got.get(k) ?? { condition, copies: new Set<number>(), snr: [], level: [] };
    g.copies.add(f.index & 15);
    if (f.snrDb !== null) g.snr.push(f.snrDb);
    if (f.levelDb !== null) g.level.push(f.levelDb);
    got.set(k, g);
  }
  const plan = runConditions(consent, senderRate);
  const rows: ConditionResult[] = plan.map((condition) => {
    const g = got.get(conditionKey(condition));
    return { condition, label: conditionLabel(condition), decoded: g?.copies.size ?? 0, copies: DIAG_COPIES, snrDb: g?.snr.length ? Math.max(...g.snr) : null, levelDb: g?.level.length ? Math.max(...g.level) : null, expected: true };
  });
  const planned = new Set(plan.map(conditionKey));
  for (const [k, g] of got) {
    if (!planned.has(k)) rows.push({ condition: g.condition, label: conditionLabel(g.condition), decoded: g.copies.size, copies: DIAG_COPIES, snrDb: g.snr.length ? Math.max(...g.snr) : null, levelDb: g.level.length ? Math.max(...g.level) : null, expected: false });
  }
  return { run: pick, from: mine[0].from, consent, senderRate, rows, altered, frames: mine.length };
}

export interface Recommendation {
  profile: TxProfile;
  /** Every copy of the condition was decoded. */
  reliable: boolean;
  snrDb: number;
  row: ConditionResult;
}

const TIER_RANK = { quiet: 0, hf: 1, audible: 2 } as const;
const CHANNEL_RANK = [0, 1, 2, 3, 4, 5, 6, 7];

/**
 * The least intrusive condition that was actually decoded: quiet before high-frequency before
 * audible; within a tier, no microphone release before release, the platform player before the
 * direct one, the shortest wake-up pilot, the main band first. A condition decoded only partly is
 * offered only when nothing was decoded completely, and is marked as not reliable.
 */
export function recommendProfile(rows: ConditionResult[]): Recommendation | null {
  const ok = rows.filter((r) => r.decoded > 0);
  if (!ok.length) return null;
  const rank = (r: ConditionResult) => [
    r.decoded >= r.copies ? 0 : 1,
    TIER_RANK[channelTier(r.condition.channel)],
    r.condition.micOpen ? 0 : 1,
    r.condition.direct ? 1 : 0,
    r.condition.leadMs,
    CHANNEL_RANK.indexOf(r.condition.channel),
  ];
  const best = [...ok].sort((a, b) => {
    const x = rank(a), y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  })[0];
  const c = best.condition;
  const profile: TxProfile = { channel: c.channel, robust: true, ...(c.micOpen ? {} : { micRelease: true }), ...(c.leadMs !== 80 ? { leadMs: c.leadMs } : {}), ...(c.direct ? { direct: true } : {}) };
  return { profile, reliable: best.decoded >= best.copies, snrDb: best.snrDb ?? 0, row: best };
}

// ---------------------------------------------------------------------------------- evidence

export interface MicEvidence {
  listening: boolean;
  label: string | null;
  /** Frames the capture worklet received, and samples the decoder processed, during the test. */
  micFrames: number;
  decoderSamples: number | null;
  decoderState: string | null;
  contextState: string | null;
  contextRate: number | null;
  trackRate: number | null;
  /** Speech processing the browser reports as still applied (echoCancellation, noiseSuppression, autoGainControl). */
  processing: string[];
  /** The selected input was not available and the default was opened. */
  fallback: boolean;
  rawMinDb: number | null;
  rawMaxDb: number | null;
  clipped: number;
  /** Captured audio the system did not deliver during the test (browser's count); null or absent: not reported. */
  dropped?: { frames: number; ms: number } | null;
  /** Breaks in the stream between the capture thread and the decoder during the test (counted by the capture worklet). */
  gaps?: { count: number; samples: number };
}

export interface AppEvidence {
  /** APP frames (other than test frames) decoded during the test, by what the node did with them. */
  outcomes: Partial<Record<RxOutcome, number>>;
  /** Discovery frames accepted, and whether the device list changed. */
  helloAccepted: number;
  registryUpdated: boolean;
}

export interface RxEvidence {
  seconds: number;
  peerName: string | null;
  mic: MicEvidence;
  /** Tone set A (sender's microphone released) and B (sender's microphone open); null: not measured. */
  tonesA: ToneResult[] | null;
  tonesB: ToneResult[] | null;
  bands: BandEvidence[];
  table: FrameTable;
  directFile: 'verified' | 'altered' | 'not-received';
  app: AppEvidence;
}

export interface Finding {
  level: 'ok' | 'problem' | 'info';
  code: string;
  text: string;
}

/** Fixed sentences (also used by the interface and checked by the tests). */
export const MSG = {
  decoderStarved: 'Microphone samples are not reaching the decoder.',
  energyNoSync: 'Quiet-band energy detected; modem synchronization failed.',
  appRejected: 'Valid frame decoded but discovery message rejected.',
  noProfile: 'No return-link profile has been validated.',
  playbackInterrupted: 'Playback context interrupted.',
  bothVerified: 'Both directions verified.',
} as const;

const khz = (hz: number) => `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0)}`;
const list = (hz: number[]) => (hz.length ? `${hz.map(khz).join(', ')} kHz` : 'none');
const db = (x: number | null) => (x === null ? '—' : `${x.toFixed(0)} dB`);

function toneSet(r: ToneResult[] | null) {
  const sup = (r ?? []).filter((x) => x.supported);
  const det = sup.filter((x) => x.detected);
  return {
    measured: !!r,
    any: det.length > 0,
    audible: det.filter((x) => x.tier === 'audible'),
    hf: det.filter((x) => x.tier === 'hf'),
    quiet: det.filter((x) => x.tier === 'quiet'),
    quietMissed: sup.filter((x) => x.tier === 'quiet' && !x.detected),
    highest: det.length ? det.reduce((a, b) => (b.hz > a.hz ? b : a)) : null,
    clipped: det.reduce((a, x) => a + x.clipped, 0),
  };
}

/** Nominal frequency of a tone of either set (set B is 250 Hz above set A). */
const nominal = (hz: number) => Math.round(hz / 500) * 500 === hz ? hz : hz - 250;

/**
 * What the evidence establishes. Ordered from the microphone outward: a failure early in the
 * chain makes the later observations meaningless, so later rules are skipped when it is found.
 */
export function diagnose(e: RxEvidence): Finding[] {
  const out: Finding[] = [];
  const add = (level: Finding['level'], code: string, text: string) => out.push({ level, code, text });
  const who = e.peerName ?? 'The other device';
  const its = e.peerName ? `${e.peerName}’s` : 'The other device’s';

  // ---- 1. microphone and decoder
  const m = e.mic;
  if (!m.listening) {
    add('problem', 'mic-off', 'This device is not listening: the receive test has no input.');
    return out;
  }
  if (m.micFrames <= 0) {
    add('problem', 'mic-no-samples', 'The microphone opened but delivers no samples to the browser. Another application may hold it, or the selected input is not the one in use.');
    return out;
  }
  if (!m.decoderSamples || m.decoderSamples <= 0 || m.decoderState === 'failed' || m.decoderState === 'stalled') {
    add('problem', 'decoder-starved', `${MSG.decoderStarved}${m.decoderState ? ` (decoder state: ${m.decoderState})` : ''}`);
    return out;
  }
  if (m.rawMaxDb !== null && m.rawMaxDb < -90) {
    add('problem', 'mic-silent', `The microphone delivers digital silence (never above ${m.rawMaxDb.toFixed(0)} dBFS during the test): it is muted, switched off by a privacy control, or a different input is selected.`);
    return out;
  }
  if (m.contextRate !== null && m.contextRate < 40000) {
    add('problem', 'rate-low', `This device captures at ${m.contextRate} Hz: nothing above ${khz(m.contextRate / 2)} kHz can be represented, so the quiet bands cannot be received with this input.`);
  }
  if (m.fallback) add('info', 'mic-fallback', 'The selected microphone was not available: the system default input was used for this test.');
  if (m.processing.length) add('problem', 'processing-on', `The browser reports that ${m.processing.join(', ')} stayed ON for this microphone although raw audio was requested. Speech processing can remove the quiet range.`);
  add('ok', 'mic-live', `Microphone input is live and reaches the decoder (${m.label ?? 'default input'}, ${m.contextRate ?? '?'} Hz, level ${m.rawMinDb?.toFixed(0) ?? '?'} to ${m.rawMaxDb?.toFixed(0) ?? '?'} dBFS).`);
  if (m.gaps && m.gaps.count > 0) add('info', 'stream-gaps', `The audio stream to the decoder was interrupted ${m.gaps.count} time(s) during the test (${m.gaps.samples} samples${m.contextRate ? `, ${Math.round((m.gaps.samples / m.contextRate) * 1000)} ms` : ''} missing): this device’s audio thread could not keep up. A gap breaks the frame it falls in, on any band.`);
  if (m.dropped && m.dropped.frames > 0) add('info', 'capture-dropouts', `The browser reports that ${m.dropped.frames} captured samples (${m.dropped.ms} ms) were not delivered during the test (capture dropouts). A dropout breaks the frame it falls in, on any band: a few failed frames next to decoded ones can come from this alone.`);
  if (m.clipped > 0) add('info', 'clipping', `${m.clipped} input samples were at full scale (clipping): the source is too close or too loud for this microphone. Clipping distorts frames and can show up as weaker tones at other test frequencies: repeat the test further apart before relying on it.`);

  // ---- 2. tones
  const A = toneSet(e.tonesA), B = toneSet(e.tonesB);
  const rows = e.table.rows;
  const decodedRows = rows.filter((r) => r.decoded > 0);
  const tier = (r: ConditionResult) => channelTier(r.condition.channel);
  const quietDecoded = decodedRows.filter((r) => tier(r) === 'quiet');
  const hfDecoded = decodedRows.filter((r) => tier(r) === 'hf');
  const audibleDecoded = decodedRows.filter((r) => tier(r) === 'audible');
  const platformBands = e.bands.filter((b) => b.channel >= 0);
  const quietBands = platformBands.filter((b) => channelTier(b.channel) === 'quiet');
  const anySignal = A.any || B.any || e.table.frames > 0 || platformBands.some((b) => b.stage !== 'no-energy');
  if (!anySignal) {
    add('problem', 'nothing-observed', `Nothing of a transmit test was observed in ${e.seconds.toFixed(0)} s: no test tone, no band energy, no preamble. Either the transmit test did not run within range, or this capture path removes everything it sent. Run it again within about one metre with “include audible reference tones” ticked on the other device: an audible tone that arrives here while the quiet ones do not separates the two.`);
    add('problem', 'no-profile', MSG.noProfile);
    return out;
  }
  const describe = (label: string, s: ReturnType<typeof toneSet>) => {
    if (!s.measured) return;
    if (!s.any) return add('info', `tones-${label}-none`, `Tones sent with ${its} microphone ${label === 'a' ? 'released' : 'open'}: none captured (that phase may not have been played yet).`);
    add('info', `tones-${label}`, `Tones sent with ${its} microphone ${label === 'a' ? 'released' : 'open'}: quiet range captured at ${list(s.quiet.map((x) => nominal(x.hz)))}${s.quietMissed.length ? `, missed at ${list(s.quietMissed.map((x) => nominal(x.hz)))}` : ''}${s.hf.length ? `; 15–17 kHz captured at ${list(s.hf.map((x) => nominal(x.hz)))}` : ''}${s.audible.length ? `; audible references at ${list(s.audible.map((x) => nominal(x.hz)))}` : ''}. Highest captured: ${khz(nominal(s.highest!.hz))} kHz (${db(s.highest!.snrDb)} above the background).`);
  };
  describe('a', A);
  describe('b', B);
  for (const [label, s] of [['released', A], ['open', B]] as const) {
    if (s.audible.length && !s.quiet.length) {
      add('problem', 'hf-missing', `With ${its} microphone ${label}, its audible reference tones arrived here but no tone from 17.5 kHz upward did. The quiet range is lost somewhere between its speaker and this device’s decoder. One pair of devices cannot tell which side removes it: this device’s self-test (it plays and captures its own tones) or a third device separates the two.${s.hf.length ? ` Tones up to ${khz(nominal(s.hf.reduce((a, b) => (b.hz > a.hz ? b : a)).hz))} kHz did arrive: the high-frequency compatibility bands are candidates.` : ''}`);
    }
  }
  if (A.quiet.length && e.tonesB && B.measured) {
    const pairs = A.quiet.map((a) => ({ a, b: B.quiet.find((x) => nominal(x.hz) === nominal(a.hz)) ?? null }));
    const missing = pairs.filter((p) => !p.b).length;
    const both = pairs.filter((p) => p.b && p.a.levelDb !== null && p.b.levelDb !== null);
    const diffs = both.map((p) => p.a.levelDb! - p.b!.levelDb!).sort((x, y) => x - y);
    const med = diffs.length ? diffs[diffs.length >> 1] : null;
    if (B.any || e.table.rows.some((r) => r.condition.micOpen && r.decoded > 0)) {
      if (missing > pairs.length / 2 || (med !== null && med >= 10)) {
        add('problem', 'mic-open-attenuates', `${its} quiet tones are ${missing > pairs.length / 2 ? `missing at ${missing} of ${pairs.length} frequencies` : `${med!.toFixed(0)} dB weaker`} while its microphone is open, compared with its microphone released. Its output changes when it captures: releasing its microphone while it transmits is the indicated correction.`);
      } else if (med !== null && Math.abs(med) < 6) {
        add('info', 'mic-open-no-effect', `${its} tone levels are the same with its microphone open and released (median difference ${med.toFixed(0)} dB): its microphone state does not explain a failure.`);
      }
    }
  }

  // ---- 3. bands
  // A band's level meter also rises from frames on a band that overlaps it or lies next to it
  // (measured: a frame on 18.5–20 kHz raises the 20–21 kHz meter by about 20 dB). Energy on a band
  // is therefore evidence for THAT band only where no neighbouring band decoded frames.
  const edges = (b: BandEvidence) => bandEdges(physicalChannel(b.channel).band);
  const explainedBy = (b: BandEvidence) => platformBands.find((c) => c !== b && c.framesOk > 0 && edges(c).lo < edges(b).hi + 1000 && edges(b).lo < edges(c).hi + 1000) ?? null;
  for (const b of platformBands) {
    const other = b.stage === 'energy-no-preamble' ? explainedBy(b) : null;
    add(b.stage === 'valid-frame' || b.stage === 'valid-app-frame' ? 'ok' : 'info', `band-${b.key}`,
      `${channelText(b.channel)}: ${BAND_STAGE_TEXT[b.stage]} (preambles ${b.detections}, headers rejected ${b.headerFailures}, CRC failed ${b.crcFailed}, valid frames ${b.framesOk}; in-band level rose ${db(b.riseDb)}; best preamble correlation ${b.bestCorrelation.toFixed(2)}).${other ? ` The energy may belong to the neighbouring ${channelText(other.channel)}, where frames were decoded.` : ''}`);
  }
  if (!quietDecoded.length) {
    const energy = quietBands.filter((b) => b.stage === 'energy-no-preamble' && !explainedBy(b));
    const corrupt = quietBands.filter((b) => b.stage === 'header-rejected' || b.stage === 'crc-failed' || b.stage === 'payload-incomplete');
    const quietTones = A.quiet.length + B.quiet.length > 0;
    if (corrupt.length) {
      add('problem', 'frames-corrupt', `Quiet preambles were found (${corrupt.map((b) => channelText(b.channel)).join('; ')}) but no frame survived: ${corrupt.reduce((a, b) => a + b.headerFailures, 0)} headers rejected, ${corrupt.reduce((a, b) => a + b.crcFailed, 0)} payloads failed the CRC. The signal arrives distorted: clipping, a processing effect on either device, dropouts in playback, or too little margin.`);
    } else if (energy.length || quietTones) {
      add('problem', 'energy-no-sync', `${MSG.energyNoSync}${energy.length ? ` Energy rose on ${energy.map((b) => `${channelText(b.channel)} (${db(b.riseDb)}, best correlation ${b.bestCorrelation.toFixed(2)})`).join('; ')}.` : ' Quiet test tones were captured, but no test frame was acquired.'}`);
    } else if (e.table.frames === 0) {
      add('problem', 'no-quiet-energy', 'No quiet-band energy was received on any band: no rise in level, no preamble.');
    }
  }

  // ---- 4. test frames
  if (e.table.altered > 0) add('problem', 'frames-altered', `${e.table.altered} test frame(s) passed the CRC but did not contain the expected pattern.`);
  if (e.table.frames > 0) {
    const reliable = rows.filter((r) => r.decoded >= r.copies);
    add('info', 'frames', `Test frames decoded: ${e.table.frames} (run ${e.table.run}); ${reliable.length} of ${rows.filter((r) => r.expected).length} conditions completely, ${decodedRows.length - reliable.length} partly.`);
  }
  // The audible reference tones and the audible test frames are enabled by the same consent on the
  // transmitting device: an audible tone that arrived means audible frames were part of the run,
  // even when no frame at all was decoded.
  const expectsAudible = !!e.table.consent?.audible || A.audible.length > 0 || B.audible.length > 0;
  // A lower band that works is the more specific finding: audible-only is said only when no
  // high-frequency compatibility frame was decoded either.
  if (hfDecoded.length && !quietDecoded.length) {
    add('problem', 'hf-only', `${its} test frames were decoded on a high-frequency compatibility band (${hfDecoded.map((r) => channelText(r.condition.channel)).filter((x, i, a) => a.indexOf(x) === i).join('; ')}) but on no quiet band. The quiet range does not get through this pair of devices; the lower band does.`);
  } else if (audibleDecoded.length && !quietDecoded.length) {
    add('problem', 'audible-only', `${its} audible test frame was received, but its quiet test frame was not. Capture, playback, scheduling and decoding all worked for the audible frame: what fails is the high-frequency response of this speaker–microphone pair.`);
  }
  if (quietDecoded.length) {
    add('ok', 'quiet-frames', `Quiet test frames from ${who === 'The other device' ? 'the other device' : who} were decoded: ${quietDecoded.filter((r) => r.decoded >= r.copies).length} condition(s) completely.`);
    const byChan = (ch: number, open: boolean, direct = false) => rows.filter((r) => r.condition.channel === ch && r.condition.micOpen === open && r.condition.direct === direct);
    const chans = [...new Set(quietDecoded.map((r) => r.condition.channel))];
    const releasedOnly = chans.filter((ch) => byChan(ch, false).some((r) => r.decoded >= r.copies) && !byChan(ch, true).some((r) => r.decoded > 0));
    const openSeen = rows.some((r) => r.condition.micOpen && r.decoded > 0) || B.any;
    if (releasedOnly.length && releasedOnly.length === chans.length) {
      add('problem', 'needs-release', `Quiet test frames were decoded only while ${its} microphone was released${openSeen ? '' : ' (nothing of its microphone-open phase was observed: if that phase was not played, repeat the test)'}. Its transmissions need its microphone released.`);
    }
    for (const open of [true, false]) {
      const plat = byChan(0, open).find((r) => r.condition.leadMs === 80);
      const dir = byChan(0, open, true)[0];
      if (dir && plat && dir.decoded >= dir.copies && plat.decoded === 0) {
        add('problem', 'needs-direct', `With ${its} microphone ${open ? 'open' : 'released'}, the main-band frame was decoded through its direct file player but not through its platform player. The two playback paths differ on that device.`);
      }
    }
    const leads = byChan(0, false).filter((r) => r.expected).sort((a, b) => a.condition.leadMs - b.condition.leadMs);
    const firstOk = leads.find((r) => r.decoded >= r.copies);
    if (firstOk && firstOk.condition.leadMs > 80 && leads.filter((r) => r.condition.leadMs < firstOk.condition.leadMs).every((r) => r.decoded < r.copies)) {
      add('problem', 'needs-wakeup', `On the main band, frames with a wake-up pilot shorter than ${firstOk.condition.leadMs} ms were not decoded reliably; ${firstOk.condition.leadMs} ms was. ${its} speaker needs the longer wake-up.`);
    }
  }
  if (expectsAudible && !audibleDecoded.length && !quietDecoded.length && !hfDecoded.length) {
    add('problem', 'both-fail', 'Neither the audible nor the quiet test frames were decoded. The frequency band is not the cause: capture, playback, routing, scheduling or shared decoding fails for every frame.');
  }

  // ---- 5. direct file
  if (e.directFile === 'verified') add('ok', 'direct-file', 'A real quiet file sent through the direct file sender was received and verified (SHA-256 and contents). The direct modem works in this direction, independently of discovery.');
  else if (e.directFile === 'altered') add('problem', 'direct-file-altered', 'The direct test file arrived with a valid SHA-256 but unexpected contents.');
  else add('info', 'direct-file-missing', 'The direct quiet test file (sent last, twice, with the microphone released) has not been received.');

  // ---- 6. application frames
  const rejected = (['malformed', 'auth-failed', 'replay'] as RxOutcome[]).filter((k) => (e.app.outcomes[k] ?? 0) > 0);
  if (rejected.length) add('problem', 'app-rejected', `${MSG.appRejected} (${rejected.map((k) => `${k}: ${e.app.outcomes[k]}`).join(', ')})`);
  if (e.app.helloAccepted > 0) add('ok', 'discovery-accepted', `${e.app.helloAccepted} discovery frame(s) were decoded and accepted${e.app.registryUpdated ? '; the device list was updated' : ''}.`);

  // ---- 7. conclusion
  const rec = recommendProfile(rows);
  if (rec) {
    add(rec.reliable ? 'ok' : 'info', 'profile-found', `${rec.reliable ? 'Validated by decoding' : 'Decoded only partly (not reliable)'}: ${profileLabel(rec.profile)}, SNR ${rec.snrDb.toFixed(0)} dB here. Send this result to the other device so that it transmits this way.`);
  } else {
    add('problem', 'no-profile', MSG.noProfile);
  }
  return out;
}

// ---------------------------------------------------------------------------------- self-test

/**
 * A device listening to its own quiet tones and frames. A positive result is conclusive (its
 * speaker emits the quiet range AND its capture path passes it). A negative result is not: the
 * speaker may not emit it, the capture path may remove it, or the system's echo cancellation may
 * remove exactly what the device itself plays.
 */
export function selfFindings(tones: ToneResult[] | null, sent: Record<string, number>, heard: Record<string, number>, pipe: { micFrames: number; decoderSamples: number | null }): Finding[] {
  const out: Finding[] = [];
  if (pipe.micFrames <= 0) return [{ level: 'problem', code: 'mic-no-samples', text: 'The microphone opened but delivers no samples to the browser.' }];
  if (!pipe.decoderSamples) return [{ level: 'problem', code: 'decoder-starved', text: MSG.decoderStarved }];
  const quiet = (tones ?? []).filter((t) => t.supported && t.tier === 'quiet');
  const det = quiet.filter((t) => t.detected);
  const missed = quiet.filter((t) => !t.detected);
  const sentTotal = Object.values(sent).reduce((a, b) => a + b, 0);
  const heardTotal = Object.values(heard).reduce((a, b) => a + b, 0);
  if (!tones) out.push({ level: 'problem', code: 'self-no-measurement', text: 'The tone measurement did not report: the decoder may not be running.' });
  else if (det.length === 0) {
    out.push({ level: 'problem', code: 'self-none', text: `This device captured none of its own quiet tones (${list(quiet.map((t) => t.hz))}). This alone does not say why: its speaker may not emit them, its capture path may remove them, or the system’s echo cancellation may remove what the device itself plays. If another device does decode this one, the speaker emits the quiet range, and the capture path is the suspect: check the microphone’s audio enhancement settings.` });
  } else {
    out.push({ level: missed.length ? 'info' : 'ok', code: 'self-tones', text: `This device captured its own quiet tones at ${list(det.map((t) => t.hz))}${missed.length ? ` and missed ${list(missed.map((t) => t.hz))}` : ''} (strongest ${db(Math.max(...det.map((t) => t.snrDb ?? 0)))} above the background). At those frequencies its speaker emits and its capture path passes the quiet range.` });
  }
  if (sentTotal > 0) {
    const per = Object.keys(sent).map((k) => `${k} ${heard[k] ?? 0}/${sent[k]}`).join(', ');
    out.push(heardTotal > 0
      ? { level: 'ok', code: 'self-frames', text: `This device decoded its own quiet test frames (${per}): its playback, capture and decoder work together on those bands.` }
      : { level: det.length ? 'problem' : 'info', code: 'self-frames-none', text: `This device decoded none of its own quiet test frames (${per}).${det.length ? ' Its own tones were captured, so energy arrives but frames do not decode: distortion, echo cancellation or clipping at this short distance.' : ''}` });
  }
  return out;
}

// ---------------------------------------------------------------------------------- report text

function toneLines(title: string, r: ToneResult[] | null): string[] {
  if (!r) return [`${title}: not measured`];
  const rowsOut = r.map((t) =>
    !t.supported ? `  ${String(nominal(t.hz)).padStart(6)} Hz  not representable at this capture rate`
      : `  ${String(nominal(t.hz)).padStart(6)} Hz  ${t.detected ? `level ${t.levelDb!.toFixed(1)} dBFS · background before ${t.noiseDb?.toFixed(1) ?? '—'} dBFS · SNR ${t.snrDb?.toFixed(1) ?? '—'} dB · measured ${t.detectedHz} Hz · passes ${t.events} · confidence ${t.confidence.toFixed(2)}${t.consistent ? '' : ' · NOT in every pass'}${t.clipped ? ` · ${t.clipped} clipped samples` : ''}` : `not detected · background ${t.noiseDb?.toFixed(1) ?? '—'} dBFS`}`);
  return [`${title}:`, ...rowsOut];
}

/** The copyable body of a receive-test report (the caller adds the build block and the event log). */
export function evidenceText(e: RxEvidence, findings: Finding[]): string {
  const m = e.mic;
  const lines: string[] = [
    `Receive test: ${e.seconds.toFixed(0)} s, receive-only mode (this device transmitted nothing)`,
    `Microphone: ${m.label ?? 'default input'}${m.fallback ? ' (selected input unavailable: default used)' : ''} · capture ${m.contextRate ?? '?'} Hz (track ${m.trackRate ?? '?'} Hz) · context ${m.contextState ?? '?'} · samples from microphone ${m.micFrames} · samples at decoder ${m.decoderSamples ?? 'none'} · decoder ${m.decoderState ?? '?'}`,
    `Applied processing still on: ${m.processing.length ? m.processing.join(', ') : 'none reported'} · full-band level ${m.rawMinDb?.toFixed(1) ?? '—'} to ${m.rawMaxDb?.toFixed(1) ?? '—'} dBFS · clipped samples ${m.clipped} · capture dropouts ${m.dropped ? `${m.dropped.frames} samples (${m.dropped.ms} ms)` : 'not reported by this browser'} · stream gaps before the decoder ${m.gaps ? `${m.gaps.count} (${m.gaps.samples} samples)` : 'not counted'}`,
    '',
    'Findings:',
    ...findings.map((f) => `  [${f.level === 'ok' ? 'OK' : f.level === 'problem' ? 'PROBLEM' : 'info'}] ${f.text}`),
    '',
    ...toneLines('Tone set A (sender microphone released)', e.tonesA),
    ...toneLines('Tone set B (sender microphone open)', e.tonesB),
    '',
    'Bands:',
    ...e.bands.map((b) => `  ${b.label}: ${BAND_STAGE_TEXT[b.stage]} · preambles ${b.detections} · headers rejected ${b.headerFailures} · bodies ${b.bursts} · CRC failed ${b.crcFailed} · valid ${b.framesOk} · APP ${b.appFrames} · level quiet ${b.quietDb?.toFixed(1) ?? '—'} / sustained max ${b.peakDb?.toFixed(1) ?? '—'} dBFS · best correlation ${b.bestCorrelation.toFixed(2)}`),
    '',
    `Test frames (run ${e.table.run ?? '—'}, ${e.table.frames} decoded, sender output ${e.table.senderRate} Hz${e.table.consent ? `, high-frequency ${e.table.consent.hf ? 'included' : 'not included'}, audible ${e.table.consent.audible ? 'included' : 'not included'}` : ''}):`,
    ...(e.table.rows.length ? e.table.rows.map((r) => `  ${r.decoded}/${r.copies}  ${r.label}${r.snrDb !== null ? ` · SNR ${r.snrDb.toFixed(0)} dB` : ''}${r.levelDb !== null ? ` · level ${r.levelDb.toFixed(0)} dBFS` : ''}${r.expected ? '' : ' · not in the expected plan'}`) : ['  none decoded']),
    '',
    `Direct quiet test file: ${e.directFile}`,
    `Other APP frames during the test: ${Object.entries(e.app.outcomes).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'} · discovery frames accepted ${e.app.helloAccepted}`,
  ];
  return lines.join('\n');
}

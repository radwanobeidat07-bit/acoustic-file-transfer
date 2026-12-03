/**
 * Deterministic link-adaptation controller (V3).
 *
 * Chooses the physical-layer configuration that maximises *expected verified goodput*
 * from measured channel quality, and adapts it from delivery feedback:
 *
 *   - per-group bit loading over 16 frequency groups using thresholds measured in
 *     simulation (minimum per-carrier quality at which bursts decoded with zero residual
 *     errors — docs/BENCHMARKS.md "V3 threshold calibration"), plus a safety margin;
 *   - code-rate choice among the rates allowed by the preference, picking the highest
 *     expected information rate;
 *   - band trimming to the outermost usable groups;
 *   - fast downshift (margin +3 dB on > 25 % frame loss), slow upshift (−1 dB after two
 *     consecutive loss-free windows, then a two-window cooldown) to prevent oscillation;
 *   - a fallback ladder: cap at QPSK → narrow 1.5–6 kHz rate ½ → V1 MFSK Standard →
 *     V1 MFSK Robust, climbing back one rung after sustained clean delivery.
 */
import { modulationName } from '../../dsp/constellation';
import { codeRateName, codeRateValue, type CodeRate } from '../../dsp/convolutional';
import { BIT_MAP_GROUPS, OFDM_RATE, planCarriers, type OfdmParams } from '../../modem/ofdm/params';
import { getMfskProfile, rawBitrate } from '../../modem/profiles';
import { Cap, hasCap, type Capabilities, type ChannelReport } from '../session/control';
import { reportDbAt } from '../session/links';

export type Preference = 'auto' | 'reliability' | 'speed';

export type TxConfig =
  | { kind: 'ofdm'; params: OfdmParams; framesPerBurst: number; epoch: number; label: string; infoRate: number }
  | { kind: 'mfsk'; profileId: number; epoch: number; label: string; infoRate: number };

/** Required per-carrier quality (dB) for zero residual errors, by code rate and bits per carrier. */
export const REQUIRED_DB: Record<1 | 2 | 3 | 4, Record<number, number>> = {
  1: { 1: 5, 2: 6.5, 4: 13.5, 6: 19, 8: 24 },
  2: { 1: 6, 2: 9, 4: 14, 6: 19.5, 8: 25 },
  3: { 1: 8.5, 2: 9.5, 4: 14.5, 6: 20.5, 8: 25.5 },
  4: { 1: 9, 2: 10, 4: 17.5, 6: 21, 8: Infinity },
};

interface PrefRules {
  margin: number;
  maxBits: number;
  rates: Array<1 | 2 | 3 | 4>;
  framesPerBurst: number;
}

const PREFS: Record<Preference, PrefRules> = {
  // V3.1: Reliability keeps the 6 dB margin but no longer caps clean channels at QPSK ½
  // (V3.0 made a clean 10 KiB transfer slower than V2 one-way); the margin does the work.
  reliability: { margin: 6, maxBits: 4, rates: [1, 2], framesPerBurst: 4 },
  auto: { margin: 3, maxBits: 4, rates: [1, 2, 3], framesPerBurst: 8 },
  speed: { margin: 1.5, maxBits: 6, rates: [1, 2, 3, 4], framesPerBurst: 8 },
};

export interface AdaptEvent {
  epoch: number;
  message: string;
}

export interface Feedback {
  /** Data frames transmitted since the previous feedback. */
  sent: number;
  /** Frames of this transfer the receiver decoded / rejected in that interval. */
  ok: number;
  bad: number;
  /** Latest data-burst measurement from the receiver (null if none / MFSK). */
  link: ChannelReport | null;
}

export interface ControllerOptions {
  preference: Preference;
  caps: Capabilities;
  /** Allow 256-QAM (experimental; advanced setting only). */
  experimental256?: boolean;
  /** Disable adaptation (fixed initial configuration). */
  adaptive?: boolean;
  /** Force a configuration (manual engineering mode). */
  fixed?: TxConfig;
}

const OFDM_BASE = { fftSize: 1024, cpLength: 256, pilotSpacing: 8 } as const;
const MIN_OFDM_RATE = 600;

export function describeConfig(c: TxConfig): string {
  return c.label;
}

function mfskConfig(profileId: number, epoch: number): TxConfig {
  const p = getMfskProfile(profileId)!;
  return { kind: 'mfsk', profileId, epoch, label: `V1 MFSK fallback — ${p.name.replace('V1 · ', '')}`, infoRate: rawBitrate(p.modem) };
}

function summarizeMap(map: number[]): string {
  const counts = new Map<number, number>();
  for (const b of map) counts.set(b, (counts.get(b) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([b, n]) => `${modulationName(b)}×${n}`)
    .join(' ');
}

export class LinkController {
  epoch = 0;
  private marginAdj = 0;
  private ladder = 0;
  private okStreak = 0;
  private badStreak = 0;
  private cooldown = 0;
  /** Latest smoothed channel knowledge. */
  private report: ChannelReport | null = null;
  current: TxConfig;
  readonly events: AdaptEvent[] = [];
  readonly prefs: PrefRules;

  constructor(private readonly opts: ControllerOptions) {
    this.prefs = PREFS[opts.preference];
    this.current = opts.fixed ?? mfskConfig(2, 0);
  }

  private log(message: string): void {
    this.events.push({ epoch: this.epoch, message });
  }

  /**
   * Initial configuration from the calibration report (null → conservative default).
   * `startRung` > 0 starts lower on the fallback ladder, e.g. 3 (V1 MFSK) when the
   * handshake itself only succeeded over the MFSK control link.
   */
  initial(report: ChannelReport | null, startRung = 0): TxConfig {
    this.ladder = Math.max(this.ladder, startRung);
    if (this.opts.fixed) {
      this.log(`Fixed configuration (manual): ${this.opts.fixed.label}`);
      return (this.current = this.opts.fixed);
    }
    this.report = report;
    const cfg = this.choose();
    this.current = cfg;
    this.log(`Initial configuration: ${cfg.label} (${Math.round(cfg.infoRate)} bit/s after coding)${report ? '' : ' — no channel report, conservative default'}`);
    return cfg;
  }

  /**
   * V3.1 handshake-free start: begin with a known configuration (predefined or reused
   * from a recent session) and no channel report; the first ACK's report, measured on
   * the data bursts themselves, then drives adaptation.
   */
  startFrom(cfg: TxConfig, why: string): TxConfig {
    if (this.opts.fixed) return this.initial(null);
    this.current = cfg;
    this.log(`Initial configuration: ${cfg.label} (${Math.round(cfg.infoRate)} bit/s after coding) — ${why}`);
    return cfg;
  }

  private margin(): number {
    return this.prefs.margin + this.marginAdj;
  }

  /** Build the best configuration for the current knowledge, margin and fallback rung. */
  private choose(): TxConfig {
    const epoch = this.epoch;
    if (this.ladder >= 4) return mfskConfig(1, epoch);
    if (this.ladder >= 3) return mfskConfig(2, epoch);
    const caps = this.opts.caps;
    if (!hasCap(caps, Cap.OfdmV2)) return mfskConfig(2, epoch);
    const rep = this.report;
    const margin = this.margin();
    const v3 = hasCap(caps, Cap.OfdmV3Header) && hasCap(caps, Cap.BitLoading);
    let maxBits = this.prefs.maxBits;
    if (maxBits >= 6 && !hasCap(caps, Cap.Qam64)) maxBits = 4;
    if (this.opts.experimental256 && hasCap(caps, Cap.Qam256)) maxBits = 8;
    if (this.ladder >= 1) maxBits = Math.min(maxBits, 2);
    let rates = this.prefs.rates.filter((r) => r !== 4 || hasCap(caps, Cap.Rate56));
    let hiCap = Math.min(16000, caps.maxHz - 500);
    if (this.ladder >= 2) {
      rates = [1];
      hiCap = Math.min(hiCap, 6000);
    }
    if (!rep) {
      // No measurement: conservative narrow-band QPSK rate ½ (the control-channel band).
      const params: OfdmParams = { ...OFDM_BASE, loHz: 1500, hiHz: Math.min(6000, hiCap), bitsPerCarrier: 2, codeRate: 1 };
      return this.ofdmConfig(params, epoch);
    }
    // Usable band: outermost groups whose quality supports BPSK at rate ½ plus margin.
    const need = REQUIRED_DB[1][1] + margin;
    const span = (rep.hiHz - rep.loHz) / BIT_MAP_GROUPS;
    let lo = -1;
    let hi = -1;
    for (let g = 0; g < BIT_MAP_GROUPS; g++) {
      const fc = rep.loHz + (g + 0.5) * span;
      if (fc > hiCap) break;
      if (rep.groupDb[g] >= need) {
        if (lo < 0) lo = g;
        hi = g;
      }
    }
    if (lo < 0) return mfskConfig(this.meanDb(rep) > 3 ? 2 : 1, epoch);
    const loHz = Math.max(1000, rep.loHz + lo * span);
    const hiHz = Math.min(hiCap, rep.loHz + (hi + 1) * span);
    if (hiHz - loHz < 1500) return mfskConfig(2, epoch);

    let best: TxConfig | null = null;
    for (const rate of rates) {
      const req = REQUIRED_DB[rate];
      const map: number[] = [];
      for (let g = 0; g < BIT_MAP_GROUPS; g++) {
        const fc = loHz + ((g + 0.5) * (hiHz - loHz)) / BIT_MAP_GROUPS;
        const q = reportDbAt(rep, fc) - margin;
        let bits = 0;
        for (const b of [1, 2, 4, 6, 8]) if (b <= maxBits && q >= req[b]) bits = b;
        map.push(bits);
      }
      if (map.every((b) => b === 0)) continue;
      let params: OfdmParams;
      if (v3) {
        params = { ...OFDM_BASE, loHz, hiHz, bitsPerCarrier: 2, codeRate: rate as CodeRate, bitMap: map, epoch: epoch & 0xff };
      } else {
        // Legacy (V2-only) peer: uniform modulation limited by the weakest usable group.
        const uni = Math.min(...map.filter((b) => b > 0));
        params = { ...OFDM_BASE, loHz, hiHz, bitsPerCarrier: (uni > 4 ? 4 : uni) as 1 | 2 | 4, codeRate: (rate > 3 ? 3 : rate) as CodeRate };
      }
      const cfg = this.ofdmConfig(params, epoch);
      if (!best || cfg.infoRate > best.infoRate * 1.02) best = cfg;
    }
    if (!best || best.infoRate < MIN_OFDM_RATE) return mfskConfig(this.meanDb(rep) > 3 ? 2 : 1, epoch);
    return best;
  }

  private meanDb(rep: ChannelReport): number {
    return rep.groupDb.reduce((a, b) => a + b, 0) / rep.groupDb.length;
  }

  private ofdmConfig(params: OfdmParams, epoch: number): TxConfig {
    const plan = planCarriers(params);
    const info = plan.rawBitrate * codeRateValue(params.codeRate ?? 0);
    const mod = params.bitMap ? summarizeMap(params.bitMap) : modulationName(params.bitsPerCarrier);
    const label = `OFDM ${(params.loHz / 1000).toFixed(1)}–${(params.hiHz / 1000).toFixed(1)} kHz, ${mod}, code ${codeRateName(params.codeRate ?? 0)}`;
    return { kind: 'ofdm', params, framesPerBurst: this.prefs.framesPerBurst, epoch, label, infoRate: info };
  }

  /** Merge a fresh measurement of the current data band into our channel knowledge. */
  private absorb(link: ChannelReport | null): void {
    if (!link) return;
    if (!this.report) {
      this.report = link;
      return;
    }
    // Re-sample both onto the union band and smooth (EWMA 0.5).
    const lo = Math.min(this.report.loHz, link.loHz);
    const hi = Math.max(this.report.hiHz, link.hiHz);
    const groupDb: number[] = [];
    for (let g = 0; g < BIT_MAP_GROUPS; g++) {
      const fc = lo + ((g + 0.5) * (hi - lo)) / BIT_MAP_GROUPS;
      const old = reportDbAt(this.report, fc);
      const fresh = fc >= link.loHz && fc <= link.hiHz ? reportDbAt(link, fc) : old;
      groupDb.push(0.5 * old + 0.5 * fresh);
    }
    this.report = { ...link, loHz: lo, hiHz: hi, groupDb };
  }

  /** Update from one window of delivery feedback; returns the configuration to use next. */
  onFeedback(fb: Feedback): TxConfig {
    if (this.opts.fixed || this.opts.adaptive === false) return this.current;
    this.absorb(fb.link);
    const sent = Math.max(1, fb.sent);
    const loss = Math.max(0, Math.min(1, 1 - fb.ok / sent));
    const before = this.current;
    let reason: string | null = null;
    if (loss > 0.25) {
      this.okStreak = 0;
      this.badStreak++;
      this.cooldown = 2;
      if (this.badStreak >= 2 && loss > 0.5 && this.ladder < 4) {
        this.ladder++;
        reason = `${Math.round(loss * 100)}% of frames lost in ${this.badStreak} consecutive windows — fallback step ${this.ladder} (${['', 'cap modulation at QPSK', 'narrow band, rate ½', 'V1 MFSK Standard', 'V1 MFSK Robust'][this.ladder]})`;
      } else {
        this.marginAdj = Math.min(12, this.marginAdj + 3);
        reason = `${Math.round(loss * 100)}% frame loss — safety margin raised to ${this.margin().toFixed(1)} dB`;
      }
    } else if (loss === 0) {
      this.badStreak = 0;
      this.okStreak++;
      if (this.cooldown > 0) this.cooldown--;
      if (this.okStreak >= 2 && this.cooldown === 0) {
        this.okStreak = 0;
        this.cooldown = 2;
        if (this.ladder > 0) {
          this.ladder--;
          reason = `sustained loss-free delivery — climbing back to fallback step ${this.ladder}`;
        } else if (this.marginAdj > -1.5) {
          this.marginAdj -= 1;
          reason = `sustained loss-free delivery — safety margin lowered to ${this.margin().toFixed(1)} dB`;
        }
      }
    } else {
      this.okStreak = 0;
    }
    if (!reason && !fb.link) return this.current;
    let next = this.choose();
    // Loss the SNR does not explain (impulsive interference, distortion): keep backing
    // off until the configuration really gets more conservative.
    if (loss > 0.25) {
      while (next.infoRate >= before.infoRate && this.marginAdj < 12) {
        this.marginAdj = Math.min(12, this.marginAdj + 3);
        next = this.choose();
      }
      if (next.infoRate >= before.infoRate && this.ladder < 4) {
        this.ladder++;
        next = this.choose();
      }
      if (reason) reason += ` (margin now ${this.margin().toFixed(1)} dB, fallback step ${this.ladder})`;
    }
    const changed = next.label !== before.label;
    // Hysteresis: ignore candidate upshifts worth < 10 % unless forced by loss/fallback.
    if (changed && (loss > 0.25 || next.infoRate < before.infoRate || next.infoRate > before.infoRate * 1.1 || next.kind !== before.kind)) {
      this.epoch++;
      const cfg = next.kind === 'ofdm' ? { ...next, epoch: this.epoch, params: { ...next.params, ...(next.params.bitMap ? { epoch: this.epoch & 0xff } : {}) } } : { ...next, epoch: this.epoch };
      const dir = cfg.infoRate < before.infoRate ? 'Reduced' : 'Increased';
      this.log(`${dir} speed: ${before.label} → ${cfg.label} (${Math.round(before.infoRate)} → ${Math.round(cfg.infoRate)} bit/s)${reason ? ` — ${reason}` : ' — updated channel measurement'}`);
      this.current = cfg;
    } else if (reason) {
      this.log(`${reason}; configuration unchanged (${before.label})`);
    }
    return this.current;
  }
}

export function ofdmSymbolRate(p: OfdmParams): number {
  return OFDM_RATE / (p.fftSize + p.cpLength);
}

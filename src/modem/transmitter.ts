import { MfskModulator } from './mfskModulator';
import { OfdmModulator, type OfdmRenderStats } from './ofdm/ofdmModulator';
import { OFDM_RATE } from './ofdm/params';
import { profileInfoBitrate, profileRawBitrate, type LinkProfile } from './profiles';
import type { PlannedFrame, TransmissionPlan } from '../transfer/sender';

/**
 * Physical-layer transmitter, independent of the transfer protocol: it turns groups of
 * protocol frames ("units") into audio. MFSK sends one frame per unit; OFDM aggregates
 * several equal-length frames into one burst so synchronisation/training overhead is
 * shared.
 */
export interface Transmitter {
  readonly profile: LinkProfile;
  readonly sampleRate: number;
  /** True if the transmitter only works at its own rate (the player must match or resample). */
  readonly fixedRate: boolean;
  readonly rawBitrate: number;
  readonly infoBitrate: number;
  units(plan: TransmissionPlan, sequence: PlannedFrame[]): PlannedFrame[][];
  render(plan: TransmissionPlan, unit: PlannedFrame[]): Float32Array;
  unitSamples(plan: TransmissionPlan, unit: PlannedFrame[]): number;
  /** Statistics of the most recently rendered unit (OFDM only). */
  lastStats?: OfdmRenderStats;
}

export function createTransmitter(profile: LinkProfile, sampleRate: number, amplitude: number): Transmitter {
  return profile.kind === 'mfsk' ? new MfskTransmitter(profile, sampleRate, amplitude) : new OfdmTransmitter(profile, amplitude);
}

class MfskTransmitter implements Transmitter {
  readonly fixedRate = false;
  private readonly mod: MfskModulator;
  constructor(
    readonly profile: Extract<LinkProfile, { kind: 'mfsk' }>,
    readonly sampleRate: number,
    amplitude: number,
  ) {
    this.mod = new MfskModulator(profile.modem, sampleRate, amplitude);
  }
  get rawBitrate(): number {
    return profileRawBitrate(this.profile);
  }
  get infoBitrate(): number {
    return profileInfoBitrate(this.profile);
  }
  units(_plan: TransmissionPlan, sequence: PlannedFrame[]): PlannedFrame[][] {
    return sequence.map((f) => [f]);
  }
  render(plan: TransmissionPlan, unit: PlannedFrame[]): Float32Array {
    return this.mod.renderFrame(plan.encode(unit[0]));
  }
  unitSamples(plan: TransmissionPlan, unit: PlannedFrame[]): number {
    return this.mod.frameSampleCount(plan.frameBytes(unit[0]));
  }
}

class OfdmTransmitter implements Transmitter {
  readonly fixedRate = true;
  readonly sampleRate = OFDM_RATE;
  private readonly mod: OfdmModulator;
  lastStats?: OfdmRenderStats;
  constructor(
    readonly profile: Extract<LinkProfile, { kind: 'ofdm' }>,
    amplitude: number,
  ) {
    this.mod = new OfdmModulator(profile.ofdm, { amplitude });
  }
  get rawBitrate(): number {
    return profileRawBitrate(this.profile);
  }
  get infoBitrate(): number {
    return profileInfoBitrate(this.profile);
  }
  /** Runs of equal on-air length (so slots need no padding), chunked by framesPerBurst. */
  units(plan: TransmissionPlan, sequence: PlannedFrame[]): PlannedFrame[][] {
    const out: PlannedFrame[][] = [];
    let cur: PlannedFrame[] = [];
    let curLen = -1;
    for (const f of sequence) {
      const len = plan.frameBytes(f);
      if (cur.length && (len !== curLen || cur.length >= this.profile.framesPerBurst)) {
        out.push(cur);
        cur = [];
      }
      cur.push(f);
      curLen = len;
    }
    if (cur.length) out.push(cur);
    return out;
  }
  render(plan: TransmissionPlan, unit: PlannedFrame[]): Float32Array {
    const stats = {} as OfdmRenderStats;
    const out = this.mod.renderBurst(
      unit.map((f) => plan.encode(f)),
      this.profile.fec,
      stats,
    );
    this.lastStats = stats;
    return out;
  }
  unitSamples(plan: TransmissionPlan, unit: PlannedFrame[]): number {
    const slot = Math.max(16, ...unit.map((f) => plan.frameBytes(f)));
    return this.mod.burstSampleCount(slot * unit.length);
  }
}

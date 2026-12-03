/**
 * Physical-layer configurations used by the V3 session: the control channel, the
 * calibration probe, and helpers that turn a measured OFDM burst into a compact
 * ChannelReport.
 */
import type { OfdmBurstInfo } from '../../modem/ofdm/ofdmDemodulator';
import { groupOf, OFDM_RATE, type OfdmParams } from '../../modem/ofdm/params';
import { getMfskProfile, type MfskLinkProfile, type OfdmLinkProfile } from '../../modem/profiles';
import type { FecConfig } from '../frameCodec';
import { Cap, REPORT_GROUPS, type Capabilities, type ChannelReport } from './control';

/**
 * Control channel, primary: OFDM in the bootstrap band (1.5–6 kHz, the band every
 * device reproduces), FFT 512 / CP 256 (5.3 ms echo tolerance), QPSK with rate-½ code.
 * Selected over V1 MFSK because a typical control message takes ~0.5 s instead of
 * ~1.6 s with equal or better robustness in simulation (docs/BENCHMARKS.md §V3).
 */
export const CONTROL_OFDM: OfdmParams = { fftSize: 512, cpLength: 256, loHz: 1500, hiHz: 6000, pilotSpacing: 4, bitsPerCarrier: 2, codeRate: 1 };
export const CONTROL_FEC: FecConfig = { headerParity: 8, bodyParity: 8 };

/** Control channel, fallback: the physically validated V1 MFSK Standard profile, then Robust. */
export const CONTROL_MFSK: MfskLinkProfile = getMfskProfile(2)!;
export const CONTROL_MFSK_ROBUST: MfskLinkProfile = getMfskProfile(1)!;

/** Calibration probe: wideband BPSK (uncoded) so every carrier's quality can be measured. */
export function probeParams(maxHz: number): OfdmParams {
  return { fftSize: 1024, cpLength: 256, loHz: 1000, hiHz: Math.max(6000, Math.min(16000, maxHz - 1000)), pilotSpacing: 8, bitsPerCarrier: 1, codeRate: 0 };
}
/** Probe filler bytes (~16 BPSK symbols across 1–16 kHz). */
export const PROBE_FILLER = 480;

/** Profile id carried in META for V3 adaptive transfers. */
export const V3_PROFILE_ID = 18;

/** Profile record used for packetisation/META of V3 transfers (the physical layer is chosen per burst). */
export const V3_PROFILE: OfdmLinkProfile = {
  kind: 'ofdm',
  id: V3_PROFILE_ID,
  name: 'V3 · Adaptive (negotiated per session)',
  description: 'Bidirectional session: calibration, adaptive OFDM bit loading / coding, selective repeat, MFSK fallback.',
  ofdm: { fftSize: 1024, cpLength: 256, loHz: 1500, hiHz: 12000, pilotSpacing: 8, bitsPerCarrier: 2, codeRate: 1 },
  fec: { headerParity: 8, bodyParity: 16 },
  framesPerBurst: 8,
  packetSize: 512,
  metaInterval: 1 << 30,
};

/** What this build supports, given the audio sample rate it runs at. */
export function localCapabilities(sampleRate: number, maxFileSize: number, compression: boolean): Capabilities {
  return {
    flags:
      Cap.MfskV1 | Cap.OfdmV2 | Cap.OfdmV3Header | Cap.Qam64 | Cap.Qam256 | Cap.Rate56 | Cap.BitLoading | Cap.Fft2048 | (compression ? Cap.Deflate : 0),
    // Leave a guard below Nyquist (the 48 kHz OFDM path is resampled for 44.1 kHz devices).
    maxHz: Math.min(20000, Math.floor(sampleRate / 2) - 1500),
    maxFileSize,
  };
}

/** Summarise a decoded burst into REPORT_GROUPS groups of per-carrier quality (median, dB). */
export function reportFromBurst(info: OfdmBurstInfo): ChannelReport {
  const h = info.header;
  const binHz = OFDM_RATE / h.fftSize;
  const groups: number[][] = Array.from({ length: REPORT_GROUPS }, () => []);
  for (let i = 0; i < info.carrierBins.length; i++) {
    if (info.pilotMask[i]) continue;
    groups[groupOf(info.carrierBins[i], h.loBin, h.hiBin)].push(info.carrierQualityDb[i]);
  }
  const groupDb = groups.map((g) => {
    if (!g.length) return 0;
    const s = [...g].sort((a, b) => a - b);
    // Lower quartile: a group is only as good as most of its carriers.
    return Math.max(0, s[Math.floor(s.length / 4)]);
  });
  return {
    loHz: h.loBin * binHz,
    hiHz: h.hiBin * binHz,
    groupDb,
    snrDb: info.snrDb,
    evmDb: info.evmDb,
    clockPpm: info.clockPpm,
    sync: info.syncScore,
  };
}

/** Quality (dB) at frequency f according to a report (0 outside its band). */
export function reportDbAt(rep: ChannelReport, f: number): number {
  if (f < rep.loHz || f > rep.hiHz) return 0;
  const g = Math.min(REPORT_GROUPS - 1, Math.floor(((f - rep.loHz) / (rep.hiHz - rep.loHz + 1e-9)) * REPORT_GROUPS));
  return rep.groupDb[g];
}

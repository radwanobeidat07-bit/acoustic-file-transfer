/**
 * V9.4: ONE quiet-receiver configuration for every listener.
 *
 * Up to V9.3 the Home → Receive panel passed the user's acquisition threshold and receiver stages
 * to the decoder while the platform's own listener (Chats / Nearby / Games) used the decoder's
 * defaults, so the same sound could be acquired by one and not by the other after a settings
 * change. Both now build this part of their configuration here.
 *
 * Bands: the four quiet bands always; the three high-frequency compatibility bands always (listening
 * is silent and costs about 2 % of real time on a laptop); the audible band only when the user
 * asked for it or during a receive test, because speech and music constantly put energy there.
 */
import type { DecoderConfig } from '../audio/receiverSession';
import { HF_COMPAT_BANDS, Q6_BANDS, SPEECH_BAND, type Q6Band } from '../modem/quiet6/params';
import { channelOfBand } from './channels';

export interface QuietRxSettings {
  threshold: number;
  blanking: boolean;
  notch: boolean;
}

export const DEFAULT_QUIET_RX: QuietRxSettings = { threshold: 0.2, blanking: true, notch: true };

export function listenBands(o: { audible?: boolean } = {}): Q6Band[] {
  return [...Q6_BANDS, ...HF_COMPAT_BANDS, ...(o.audible ? [SPEECH_BAND] : [])];
}

export function quietRxConfig(s: QuietRxSettings, o: { audible?: boolean } = {}): Pick<DecoderConfig, 'quiet6' | 'q6Threshold' | 'q6Stages'> {
  return { quiet6: listenBands(o), q6Threshold: s.threshold, q6Stages: { blanking: s.blanking, notch: s.notch } };
}

/** Bit i set: this device listens on physical channel i (carried in LINK frames). */
export function rxMaskOf(bands: Q6Band[]): number {
  let m = 0;
  for (const b of bands) {
    const ch = channelOfBand(b.key);
    if (ch >= 0) m |= 1 << ch;
  }
  return m;
}

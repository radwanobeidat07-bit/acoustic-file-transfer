/**
 * V15 SDK — offline part. Runs in Node (>= 20) and in browsers; touches no audio device,
 * network or storage. Everything here operates on bytes and sample buffers:
 *
 *   encodeFile      file → quiet (18.5–20 kHz) or speaker-compatible (2.25–3.75 kHz) samples / WAV
 *   decodeSamples   samples → verified files (SHA-256 checked) and APP frames
 *   decodeWavFile   WAV bytes → same
 *   capsules        password encryption (PBKDF2-SHA-256 + AES-256-GCM)
 *   delta sync      manifest / delta / apply (rsync-style, SHA-256 bound)
 *   protocol        APP frame codec, physical channels, ranging maths
 *
 * Live devices (microphone, speaker, messaging, discovery) need a browser: see client.ts.
 */
import { decodeWav } from '../audio/wav';
import { Q6_BANDS, SPEECH_BAND } from '../modem/quiet6/params';
import { ReceiverEngine } from '../transfer/engine';
import { capsulePlan, CAPSULE_MIME, renderCapsule, sealCapsule, type CapsuleFile, type CapsuleProfile } from '../platform/capsule';
import { toHex } from '../utils/bytes';

export { CAPSULE_MIME, isCapsule, openCapsule, sealCapsule, CapsuleError, type CapsuleFile, type CapsuleProfile } from '../platform/capsule';
export { applyDelta, buildDelta, buildManifest, decodeManifest, encodeManifest, isDelta, isManifest, DeltaError, DELTA_MIME, MANIFEST_MIME } from '../platform/delta';
export { AppKind, APP_KIND_NAMES, decodeApp, encodeApp, formatShortId, openApp, sealApp, appKey } from '../platform/appFrame';
export { PHYSICAL_CHANNELS, channelInfo, channelsOverlap, usableChannels } from '../platform/channels';
export { estimateDistance, combineEstimates, formatDistance, SPEED_OF_SOUND } from '../platform/ranging';
export { encodeWav, decodeWav } from '../audio/wav';

export const SDK_VERSION = '9.0.0';

export interface EncodeOptions {
  /** 'quiet' (default): 18.5–20 kHz, needs lossless audio. 'speaker': audible 2.25–3.75 kHz, survives loudspeakers and lossy codecs better. */
  profile?: CapsuleProfile;
  /** Encrypt with this password first (the receiver needs it to open the file). */
  password?: string;
  /** Digital peak level 0..1 (default 0.35, the app's conservative quiet level). */
  amplitude?: number;
  sampleRate?: 44100 | 48000;
  /** Largest file accepted (default 4 MiB). */
  maxFileSize?: number;
  /** PBKDF2 iterations for password encryption (default 600 000; lower only for tests). */
  iterations?: number;
}

export interface Encoded {
  wav: Uint8Array;
  sampleRate: number;
  seconds: number;
  bursts: number;
  encrypted: boolean;
}

/** Encode a file as an acoustic recording (with recovery packets: a few lost bursts are tolerated). */
export async function encodeFile(file: CapsuleFile, o: EncodeOptions = {}): Promise<Encoded> {
  if (!(file.bytes instanceof Uint8Array)) throw new TypeError('file.bytes must be a Uint8Array');
  const content = o.password ? { name: `${file.name}.aftc`, mime: CAPSULE_MIME, bytes: await sealCapsule(file, o.password, o.iterations) } : file;
  const plan = await capsulePlan(content, o.profile ?? 'quiet', o.maxFileSize ?? 4 << 20);
  const r = renderCapsule(plan, Math.min(0.9, Math.max(0.01, o.amplitude ?? 0.35)), o.sampleRate ?? 48000);
  return { wav: r.wav, sampleRate: r.sampleRate, seconds: r.seconds, bursts: r.bursts, encrypted: !!o.password };
}

export interface DecodedFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
  /** Hex SHA-256; the decoder only reports files whose SHA-256 matched. */
  sha256: string;
}

export interface Decoded {
  files: DecodedFile[];
  /** Raw APP frames (messages, presence, games …) found in the recording. Encrypted ones stay encrypted. */
  appFrames: Array<{ data: Uint8Array; band: string; snrDb: number }>;
}

/** Decode a recording given as mono samples (any rate the modem supports, typically 44.1 or 48 kHz). */
export async function decodeSamples(samples: Float32Array, sampleRate: number, o: { maxFileSize?: number } = {}): Promise<Decoded> {
  const out: Decoded = { files: [], appFrames: [] };
  const e = new ReceiverEngine({ profiles: [], sampleRate, maxFileSize: o.maxFileSize ?? 4 << 20, quiet6: [...Q6_BANDS, SPEECH_BAND] }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') {
      out.files.push({ name: ev.event.meta.name, mime: ev.event.meta.mime, bytes: ev.event.file, sha256: toHex(ev.event.meta.sha256) });
    } else if (ev.kind === 'app') out.appFrames.push({ data: ev.data, band: ev.band, snrDb: ev.snrDb });
  });
  for (let i = 0; i < samples.length; i += 4096) e.push(samples.subarray(i, i + 4096));
  // Trailing silence flushes the last burst through the detector.
  e.push(new Float32Array(Math.round(sampleRate * 0.5)));
  await e.idle();
  return out;
}

/** Decode a 16-bit / float PCM WAV file. */
export async function decodeWavFile(wav: Uint8Array, o: { maxFileSize?: number } = {}): Promise<Decoded> {
  const d = decodeWav(wav);
  return decodeSamples(d.samples, d.sampleRate, o);
}

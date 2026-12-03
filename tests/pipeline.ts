import { MfskModulator } from '../src/modem/mfskModulator';
import { getProfile, type LinkProfile } from '../src/modem/profiles';
import { ReceiverEngine, type LogEntry } from '../src/transfer/engine';
import { renderToSamples, type RenderOptions } from '../src/transfer/render';
import { TransmissionPlan, type PlannedFrame } from '../src/transfer/sender';
import { pushChunked } from './helpers';

export const LIMIT = 1 << 20;

export async function makePlan(bytes: Uint8Array, profile: LinkProfile = getProfile(2)!, packetSize = 128, name = 'file.bin') {
  return TransmissionPlan.create({ name, mime: 'application/octet-stream', bytes }, { profile, packetSize, maxFileSize: LIMIT });
}

export function transmit(
  plan: TransmissionPlan,
  sampleRate = 48000,
  sequence: PlannedFrame[] = plan.sequence(),
  render: RenderOptions = { leadInMs: 200, gapMs: 30 },
  amplitude = 0.7,
): Float32Array {
  const mod = new MfskModulator(plan.options.profile.modem, sampleRate, amplitude);
  return renderToSamples(plan, sequence, mod, render);
}

export interface ReceiveResult {
  engine: ReceiverEngine;
  file: Uint8Array | null;
  logs: LogEntry[];
}

export async function receive(
  signal: Float32Array,
  profile: LinkProfile,
  sampleRate = 48000,
  chunkSeed = 1,
  engine?: ReceiverEngine,
): Promise<ReceiveResult> {
  const logs: LogEntry[] = [];
  const e =
    engine ??
    new ReceiverEngine({ profile, sampleRate, maxFileSize: LIMIT }, (ev) => {
      if (ev.kind === 'log') logs.push(ev.entry);
    });
  pushChunked((c) => e.push(c), signal, chunkSeed, 4096);
  await e.idle();
  const verified = e.receiver.snapshots().find((s) => s.status === 'verified');
  const file = verified ? (e.receiver.getFile(verified.transferId)?.file ?? null) : null;
  return { engine: e, file, logs };
}

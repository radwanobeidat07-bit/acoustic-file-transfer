/**
 * V7.2 copyable diagnostic reports (sender and receiver), plain text.
 *
 * Contents: protocol events with local monotonic timestamps, decoder stage counts,
 * microphone settings the browser actually applied, and transfer state. Never audio:
 * no recording of the surroundings is made or kept for a report.
 */
import type { MicInfo } from '../audio/receiverSession';
import type { RepairSenderSnapshot } from './repairSender';
import type { RepairRequestLog, TrailerLog } from './repairRequester';

const s = (ms: number) => (ms / 1000).toFixed(2);

export function micLine(mic: MicInfo | null | undefined): string {
  if (!mic) return 'microphone: not open';
  const a = mic.applied;
  return `microphone: ${mic.label} · ${mic.sampleRate} Hz · applied echoCancellation=${String(a.echoCancellation ?? 'unknown')} noiseSuppression=${String(a.noiseSuppression ?? 'unknown')} autoGainControl=${String(a.autoGainControl ?? 'unknown')} channelCount=${String(a.channelCount ?? 'unknown')} (requested: all processing off)`;
}

/** True if the browser applied any processing we asked it not to (it may attenuate 18.5–20 kHz). */
export function micProcessingOn(mic: MicInfo | null | undefined): boolean {
  if (!mic) return false;
  const a = mic.applied;
  return !!(a.echoCancellation && a.echoCancellation !== 'none') || !!a.noiseSuppression || !!a.autoGainControl;
}

export interface SenderReportInput {
  version: string;
  file: { name: string; size: number; sha256: string; packets: number; repairs: number; packetSize: number; groups: number };
  profile: string;
  preference: string;
  snapshot: RepairSenderSnapshot;
  mic: MicInfo | null;
  micNote?: string | null;
  originalBytes?: number;
  payloadBytes?: number;
}

export function senderReport(r: SenderReportInput): string {
  const sn = r.snapshot;
  const lines = [
    `Acoustic file transfer ${r.version} — SENDER diagnostic report`,
    `generated: ${new Date().toISOString()} (event times: ms since Send, this device's monotonic clock)`,
    `file: ${r.file.name} · ${r.file.size} B · SHA-256 ${r.file.sha256}`,
    `plan: ${r.profile} · preference ${r.preference} · ${r.file.packets} source packet(s) of ≤ ${r.file.packetSize} B · ${r.file.repairs} first-pass recovery packet(s) · ${r.file.groups} group(s)`,
    `state: ${sn.state} (phase ${sn.phase ?? '—'}) — ${sn.status}`,
    `coordination: ${sn.checkpoint ? 'checkpoint before optional parity' : 'first pass with recovery packets'}`,
    `passes: ${sn.pass} · repair rounds ${sn.repairPasses} (robust ${sn.robustPasses}, blind ${sn.blindPasses}) · extra recovery packets ${sn.extraRepairs} · last repair mode ${sn.lastRepairMode ?? '—'} · last measured loss ${sn.lastLoss === null ? '—' : `${Math.round(sn.lastLoss * 100)} %`}`,
    `answers: decoded ${sn.answersHeard} (NEED acted on ${sn.needsHeard}) · detected but undecodable ${sn.undecodedAnswers} · listen window ${sn.listenMs} ms`,
    micLine(r.mic),
  ];
  const t = sn.timing;
  lines.push(`initial: ${t.firstPassMs == null ? '-' : s(t.firstPassMs) + ' s (est.)'}; confirmed: ${t.confirmedMs == null ? '-' : s(t.confirmedMs) + ' s from Send'}`);
  lines.push(`estimated rendered airtime: ${s(t.airMs)} s (control ${s(t.controlMs)} s, repair data ${s(t.repairAirMs)} s)`);
  lines.push(`preparation: ${t.preparationMs === null ? '-' : s(t.preparationMs) + ' s (est.)'}; feedback wait: ${s(t.waitingMs)} s; session: ${t.sessionMs === null ? '-' : s(t.sessionMs) + ' s'}`);
  if (r.originalBytes !== undefined && r.payloadBytes !== undefined) {
    lines.push(`original: ${r.originalBytes} bytes; transported: ${r.payloadBytes} bytes`);
    if (t.confirmedMs) lines.push(`confirmed original-file goodput (from Send): ${Math.round(r.originalBytes * 8000 / t.confirmedMs)} bit/s`);
  }
  if (r.micNote) lines.push(`microphone note: ${r.micNote}`);
  if (sn.airLog?.length) {
    lines.push('', 'transmissions (start → end, s since Send):');
    for (const x of sn.airLog) lines.push(`  ${s(x.start).padStart(7)} → ${s(x.end).padStart(7)} s  ${x.what}`);
  }
  lines.push('', 'events:');
  for (const e of sn.events) lines.push(`  ${s(e.t).padStart(7)} s  pass ${e.pass}  ${e.kind}${e.detail ? ` — ${e.detail}` : ''}`);
  return lines.join('\n');
}

export interface ReceiverReportInput {
  version: string;
  t0: number;
  mic: MicInfo | null;
  transfer?: string;
  stageCounts?: Record<string, number>;
  input?: { gaps: number; lostSamples: number };
  replies: RepairRequestLog[];
  trailers: TrailerLog[];
  journal?: Array<{ t: number; stage: string; frame?: string; outcome?: string; snrDb?: number; reason?: string }>;
}

export function receiverReport(r: ReceiverReportInput): string {
  const rel = (t: number) => s(t - r.t0);
  const lines = [
    `Acoustic file transfer ${r.version} — RECEIVER diagnostic report`,
    `generated: ${new Date().toISOString()} (reply/TRAILER times: s since the first TRAILER heard, this device's monotonic clock; burst times: s of captured audio)`,
    micLine(r.mic),
  ];
  if (r.transfer) lines.push(`transfer: ${r.transfer}`);
  if (r.stageCounts) lines.push(`decoder stages: ${Object.entries(r.stageCounts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  if (r.input) lines.push(`input: ${r.input.gaps} gap(s), ${r.input.lostSamples} lost sample(s)`);
  lines.push('', 'TRAILERs heard (the sender asked for an answer):');
  if (!r.trailers.length) lines.push('  none');
  for (const t of r.trailers) lines.push(`  ${rel(t.t).padStart(7)} s  pass ${t.pass}  transfer ${t.transferId.toString(16)}${t.listening ? '' : ' (not listening)'}`);
  lines.push('', 'replies (queued → playback started → playback completed):');
  if (!r.replies.length) lines.push('  none');
  for (const q of r.replies) {
    lines.push(`  ${rel(q.t).padStart(7)} s  pass ${q.pass}  ${q.message.toUpperCase()}${q.message === 'need' ? ` ${q.needed} packet(s) in ${q.groups ?? '?'} group(s)${q.noMeta ? ' + file description' : ''}` : ''} × ${q.copies ?? 1} · started ${q.playStartT == null ? 'NOT YET' : `${rel(q.playStartT)} s`} · completed ${q.playEndT == null ? 'NOT YET' : `${rel(q.playEndT)} s`}${q.airMs ? ` · ${q.airMs} ms of audio` : ''}`);
  }
  for (const q of r.replies) if (q.error) lines.push(`  reply for pass ${q.pass} failed: ${q.error}`);
  if (r.journal?.length) {
    lines.push('', 'recent quiet bursts (stream time):');
    for (const j of r.journal) lines.push(`  ${j.t.toFixed(2).padStart(7)} s  ${j.stage}${j.frame ? ` ${j.frame}` : ''}${j.outcome ? ` (${j.outcome})` : ''}${j.snrDb !== undefined ? ` SNR ${j.snrDb.toFixed(1)} dB` : ''}${j.reason ? ` — ${j.reason}` : ''}`);
  }
  return lines.join('\n');
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

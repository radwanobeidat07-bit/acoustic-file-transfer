/**
 * V9.4 link event log: one bounded, in-memory list of what was transmitted and what was received,
 * in the order it happened, for the copyable report of each device.
 *
 * It records facts about frames (kind, profile, level, timing, outcome). It never records message
 * text, keys, file contents or audio.
 *
 * Emission wording is deliberate. The browser can only say that it SCHEDULED a buffer and that the
 * output clock passed its end. That is not proof that the speaker emitted the sound:
 *   scheduled           handed to the audio output
 *   playback completed  the output clock passed the end of the buffer (not proof of emission)
 *   heard by own mic    this device's own microphone decoded the frame (emission confirmed here)
 * Only the other device's report can show that the sound arrived there.
 */
export type LinkLogKind = 'tx' | 'rx' | 'audio' | 'note';

export interface LinkLogEntry {
  /** ms since the page loaded (performance.now()). */
  t: number;
  kind: LinkLogKind;
  text: string;
}

export const LINK_LOG_MAX = 500;

export class LinkLog {
  readonly entries: LinkLogEntry[] = [];
  private dropped = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  add(kind: LinkLogKind, text: string): void {
    this.entries.push({ t: this.now(), kind, text });
    if (this.entries.length > LINK_LOG_MAX) {
      this.dropped += this.entries.length - LINK_LOG_MAX;
      this.entries.splice(0, this.entries.length - LINK_LOG_MAX);
    }
  }

  clear(): void {
    this.entries.length = 0;
    this.dropped = 0;
  }

  /** Newest last; `last` limits the number of lines. */
  lines(last = LINK_LOG_MAX): string[] {
    const out = this.entries.slice(-last).map((e) => `${(e.t / 1000).toFixed(2).padStart(9)} s  ${e.kind.toUpperCase().padEnd(5)} ${e.text}`);
    if (this.dropped) out.unshift(`(${this.dropped} older entries dropped)`);
    return out;
  }
}

/** Names of APP frame kinds for the log (src/platform/appFrame.ts). */
const KIND_NAMES: Record<number, string> = { 1: 'TEXT', 2: 'ACK', 3: 'HELLO', 4: 'RECEIPT', 5: 'GAME', 6: 'RANGE', 7: 'ROOM', 8: 'CONFIG', 9: 'READ', 10: 'PROBE', 11: 'DIAG', 12: 'LINK' };

export function kindName(kind: number): string {
  return KIND_NAMES[kind] ?? (kind < 0 ? 'UNPARSED' : `KIND ${kind}`);
}

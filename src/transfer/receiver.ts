import { FrameType, type Frame, type FrameHeader } from '../protocol/frame';
import { decodeEnd, decodeMeta, decodeMeta2, MIN_PACKET_SIZE, type FileMeta } from '../protocol/metadata';
import { compressionName, inflateRawBounded } from '../utils/compression';
import { bytesEqual, formatRanges, toHex } from '../utils/bytes';
import { sha256 } from '../utils/hash';

export interface ReceiverLimits {
  maxFileSize: number;
  /** Concurrent transfers tracked (oldest evicted). */
  maxTransfers?: number;
}

export type TransferStatus = 'awaiting-meta' | 'receiving' | 'verifying' | 'verified' | 'failed';

export interface TransferSnapshot {
  transferId: number;
  status: TransferStatus;
  name: string | null;
  mime: string | null;
  /** Original file size. */
  fileSize: number | null;
  /** Transmitted payload size (after compression). */
  payloadSize: number | null;
  compression: string | null;
  packetCount: number | null;
  packetSize: number | null;
  profileId: number | null;
  sha256: string | null;
  received: number;
  missing: number | null;
  missingRanges: string;
  duplicates: number;
  corrupted: number;
  rejected: number;
  metaFrames: number;
  endSeen: boolean;
  /** Stream time (s) of the first frame of this transfer. */
  firstTime: number;
  /** Stream time (s) of the most recent valid frame. */
  lastTime: number;
  /** Unique payload bytes accepted so far. */
  payloadBytes: number;
  /** Measured goodput: unique payload bits / elapsed stream time (null until meaningful). */
  throughputBps: number | null;
  etaSeconds: number | null;
  failure: string | null;
  /** Number of failed whole-file verifications (packets cleared each time). */
  verifyFailures: number;
}

export type ReceiverEvent =
  | { kind: 'meta'; transferId: number; meta: FileMeta; first: boolean }
  | { kind: 'packet'; transferId: number; seq: number; duplicate: boolean }
  | { kind: 'end'; transferId: number; missing: number | null }
  | { kind: 'rejected'; transferId: number; reason: string }
  | { kind: 'corrupt'; transferId: number | null; seq: number | null; reason: string }
  | { kind: 'verifying'; transferId: number }
  | { kind: 'verified'; transferId: number; meta: FileMeta; file: Uint8Array }
  | { kind: 'failed'; transferId: number; reason: string };

class TransferState {
  meta: FileMeta | null = null;
  packets = new Map<number, Uint8Array>();
  bufferedBytes = 0;
  status: TransferStatus = 'awaiting-meta';
  duplicates = 0;
  corrupted = 0;
  rejected = 0;
  metaFrames = 0;
  endSeen = false;
  payloadBytes = 0;
  failure: string | null = null;
  verifyFailures = 0;
  file: Uint8Array | null = null;

  constructor(
    readonly transferId: number,
    public firstTime: number,
    public lastTime: number,
  ) {}
}

/**
 * Collects validated frames into files. Keeps every valid packet across repeated
 * transmissions of the same transfer id, tolerates duplicates and any arrival order,
 * and only reports success after size and SHA-256 verification.
 */
export class TransferReceiver {
  private transfers = new Map<number, TransferState>();
  private readonly maxTransfers: number;
  private pending: Promise<void>[] = [];

  constructor(
    private readonly limits: ReceiverLimits,
    private readonly emit: (e: ReceiverEvent) => void = () => {},
  ) {
    this.maxTransfers = limits.maxTransfers ?? 4;
  }

  private get(transferId: number, time: number): TransferState {
    let t = this.transfers.get(transferId);
    if (!t) {
      if (this.transfers.size >= this.maxTransfers) {
        let oldest: TransferState | null = null;
        for (const s of this.transfers.values()) if (!oldest || s.lastTime < oldest.lastTime) oldest = s;
        if (oldest) this.transfers.delete(oldest.transferId);
      }
      t = new TransferState(transferId, time, time);
      this.transfers.set(transferId, t);
    }
    return t;
  }

  /** Expected payload length of packet `seq` given validated metadata. */
  private static packetLength(meta: FileMeta, seq: number): number {
    if (seq < meta.packetCount - 1) return meta.packetSize;
    return meta.fileSize - (meta.packetCount - 1) * meta.packetSize;
  }

  /** A frame passed all integrity checks in the codec. */
  acceptFrame(frame: Frame, startTime: number, endTime: number): void {
    const t = this.get(frame.transferId, startTime);
    if (frame.type === FrameType.Meta || frame.type === FrameType.Meta2) this.onMeta(t, frame, endTime);
    else if (frame.type === FrameType.Data) this.onData(t, frame, endTime);
    else if (frame.type === FrameType.End) this.onEnd(t, frame, endTime);
  }

  /** A frame whose header was valid but whose body failed RS/CRC. */
  noteCorrupt(header: FrameHeader | undefined, reason: string, time: number): void {
    if (header) {
      const t = this.get(header.transferId, time);
      t.corrupted++;
      this.emit({ kind: 'corrupt', transferId: header.transferId, seq: header.type === FrameType.Data ? header.seq : null, reason });
    } else {
      this.emit({ kind: 'corrupt', transferId: null, seq: null, reason });
    }
  }

  private onMeta(t: TransferState, frame: Frame, time: number): void {
    const limits = { maxFileSize: this.limits.maxFileSize };
    const r = frame.type === FrameType.Meta2 ? decodeMeta2(frame.payload, limits) : decodeMeta(frame.payload, limits);
    if (!r.ok) {
      t.rejected++;
      this.emit({ kind: 'rejected', transferId: t.transferId, reason: r.reason });
      return;
    }
    t.metaFrames++;
    t.lastTime = time;
    if (t.meta) {
      const m = t.meta;
      if (m.fileSize !== r.meta.fileSize || m.packetSize !== r.meta.packetSize || !bytesEqual(m.sha256, r.meta.sha256)) {
        t.rejected++;
        this.emit({ kind: 'rejected', transferId: t.transferId, reason: 'conflicting META for an existing transfer id' });
      }
      return;
    }
    t.meta = r.meta;
    if (t.status === 'awaiting-meta') t.status = 'receiving';
    // Re-validate packets buffered before metadata was known.
    for (const [seq, data] of [...t.packets]) {
      if (seq >= r.meta.packetCount || data.length !== TransferReceiver.packetLength(r.meta, seq)) {
        t.packets.delete(seq);
        t.payloadBytes -= data.length;
        t.rejected++;
      }
    }
    this.emit({ kind: 'meta', transferId: t.transferId, meta: r.meta, first: true });
    this.checkComplete(t);
  }

  private onData(t: TransferState, frame: Frame, time: number): void {
    if (t.status === 'verified' || t.status === 'verifying') {
      t.duplicates++;
      return;
    }
    const seq = frame.seq;
    if (t.meta) {
      if (seq >= t.meta.packetCount || frame.payload.length !== TransferReceiver.packetLength(t.meta, seq)) {
        t.rejected++;
        this.emit({ kind: 'rejected', transferId: t.transferId, reason: `packet ${seq} has invalid index or length` });
        return;
      }
    } else {
      // Bound memory while metadata is unknown.
      const maxPackets = Math.ceil(this.limits.maxFileSize / MIN_PACKET_SIZE);
      if (seq >= maxPackets || t.bufferedBytes + frame.payload.length > this.limits.maxFileSize) {
        t.rejected++;
        return;
      }
    }
    t.lastTime = time;
    const existing = t.packets.get(seq);
    if (existing) {
      t.duplicates++;
      if (!bytesEqual(existing, frame.payload)) {
        t.rejected++;
        this.emit({ kind: 'rejected', transferId: t.transferId, reason: `packet ${seq} conflicts with an earlier copy (kept the first)` });
      }
      this.emit({ kind: 'packet', transferId: t.transferId, seq, duplicate: true });
      return;
    }
    t.packets.set(seq, frame.payload);
    t.payloadBytes += frame.payload.length;
    if (!t.meta) t.bufferedBytes += frame.payload.length;
    this.emit({ kind: 'packet', transferId: t.transferId, seq, duplicate: false });
    this.checkComplete(t);
  }

  private onEnd(t: TransferState, frame: Frame, time: number): void {
    const r = decodeEnd(frame.payload);
    if (!r.ok) {
      t.rejected++;
      this.emit({ kind: 'rejected', transferId: t.transferId, reason: r.reason });
      return;
    }
    t.endSeen = true;
    t.lastTime = time;
    if (t.meta && (r.info.packetCount !== t.meta.packetCount || !bytesEqual(r.info.sha256, t.meta.sha256))) {
      t.rejected++;
      this.emit({ kind: 'rejected', transferId: t.transferId, reason: 'END does not match META' });
    }
    this.emit({ kind: 'end', transferId: t.transferId, missing: t.meta ? t.meta.packetCount - t.packets.size : null });
  }

  private checkComplete(t: TransferState): void {
    const meta = t.meta;
    if (!meta || t.status !== 'receiving' || t.packets.size !== meta.packetCount) return;
    t.status = 'verifying';
    this.emit({ kind: 'verifying', transferId: t.transferId });
    const p = this.verify(t, meta).finally(() => {
      this.pending = this.pending.filter((x) => x !== p);
    });
    this.pending.push(p);
  }

  private async verify(t: TransferState, meta: FileMeta): Promise<void> {
    const file = new Uint8Array(meta.fileSize);
    let offset = 0;
    let reason: string | null = null;
    for (let i = 0; i < meta.packetCount; i++) {
      const p = t.packets.get(i);
      if (!p || p.length !== TransferReceiver.packetLength(meta, i)) {
        reason = `packet ${i} missing or wrong length during assembly`;
        break;
      }
      file.set(p, offset);
      offset += p.length;
    }
    if (!reason && offset !== meta.fileSize) reason = `assembled ${offset} bytes, expected ${meta.fileSize}`;
    let original: Uint8Array = file;
    if (!reason && meta.compression) {
      try {
        // Bounded: aborts if output would exceed the advertised original size.
        original = await inflateRawBounded(file, meta.originalSize);
      } catch (e) {
        reason = `decompression failed: ${(e as Error).message}`;
      }
      if (!reason && original.length !== meta.originalSize) reason = `decompressed ${original.length} bytes, expected ${meta.originalSize}`;
    }
    if (!reason) {
      const digest = await sha256(original);
      if (!bytesEqual(digest, meta.sha256)) reason = `SHA-256 mismatch (got ${toHex(digest).slice(0, 16)}…)`;
    }
    if (reason) {
      // Integrity failure despite per-packet CRCs: discard everything and let a repeat pass refill.
      t.status = 'receiving';
      t.failure = reason;
      t.verifyFailures++;
      t.packets.clear();
      t.payloadBytes = 0;
      this.emit({ kind: 'failed', transferId: t.transferId, reason });
      return;
    }
    t.status = 'verified';
    t.failure = null;
    t.file = original;
    t.packets.clear();
    this.emit({ kind: 'verified', transferId: t.transferId, meta, file: original });
  }

  /** Resolves once all in-flight verifications have finished. */
  async idle(): Promise<void> {
    while (this.pending.length) await Promise.all(this.pending);
  }

  /** True if packet `seq` of the transfer has been validated (or the file is already verified). */
  hasPacket(transferId: number, seq: number): boolean {
    const t = this.transfers.get(transferId);
    if (!t) return false;
    return t.status === 'verified' || t.packets.has(seq);
  }

  /** Compact state of one transfer for session feedback (null if unknown). */
  transferInfo(transferId: number): { meta: FileMeta | null; status: TransferStatus; received: number } | null {
    const t = this.transfers.get(transferId);
    if (!t) return null;
    return { meta: t.meta, status: t.status, received: t.status === 'verified' && t.meta ? t.meta.packetCount : t.packets.size };
  }

  getFile(transferId: number): { meta: FileMeta; file: Uint8Array } | null {
    const t = this.transfers.get(transferId);
    return t && t.status === 'verified' && t.file && t.meta ? { meta: t.meta, file: t.file } : null;
  }

  snapshots(): TransferSnapshot[] {
    return [...this.transfers.values()]
      .sort((a, b) => b.lastTime - a.lastTime)
      .map((t) => {
        const meta = t.meta;
        const received = t.status === 'verified' && meta ? meta.packetCount : t.packets.size;
        let missingList: number[] = [];
        if (meta && t.status !== 'verified') {
          for (let i = 0; i < meta.packetCount && missingList.length < 2000; i++) if (!t.packets.has(i)) missingList.push(i);
        }
        const payloadBytes = t.status === 'verified' && meta ? meta.fileSize : t.payloadBytes;
        const elapsed = t.lastTime - t.firstTime;
        const throughput = elapsed > 1 && payloadBytes > 0 ? (payloadBytes * 8) / elapsed : null;
        const missing = meta ? meta.packetCount - received : null;
        const eta = throughput && meta && missing !== null && t.status === 'receiving' ? (missing * meta.packetSize * 8) / throughput : null;
        return {
          transferId: t.transferId,
          status: t.status,
          name: meta?.name ?? null,
          mime: meta?.mime ?? null,
          fileSize: meta?.originalSize ?? null,
          payloadSize: meta?.fileSize ?? null,
          compression: meta ? compressionName(meta.compression) : null,
          packetCount: meta?.packetCount ?? null,
          packetSize: meta?.packetSize ?? null,
          profileId: meta?.profileId ?? null,
          sha256: meta ? toHex(meta.sha256) : null,
          received,
          missing,
          missingRanges: formatRanges(missingList),
          duplicates: t.duplicates,
          corrupted: t.corrupted,
          rejected: t.rejected,
          metaFrames: t.metaFrames,
          endSeen: t.endSeen,
          firstTime: t.firstTime,
          lastTime: t.lastTime,
          payloadBytes,
          throughputBps: throughput,
          etaSeconds: eta,
          failure: t.failure,
          verifyFailures: t.verifyFailures,
        };
      });
  }

  clear(): void {
    this.transfers.clear();
  }
}

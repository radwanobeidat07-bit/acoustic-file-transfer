import { FrameType, type Frame, type FrameHeader } from '../protocol/frame';
import { decodeEnd, decodeMeta, decodeMeta2, MIN_PACKET_SIZE, type FileMeta } from '../protocol/metadata';
import { compressionName, inflateRawBounded } from '../utils/compression';
import { bytesEqual, formatRanges, toHex } from '../utils/bytes';
import { sha256 } from '../utils/hash';
import { groupNeed, groupSize, member, recoverGroup, validLayout, type GroupLayout } from '../v71/erasure';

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
  /** V7.1 erasure protection (null for transfers without REPAIR packets). */
  erasure: ErasureSnapshot | null;
}

export interface ErasureSnapshot {
  groups: number;
  /** Distinct REPAIR packets held (not yet used or used). */
  repairsHeld: number;
  /** REPAIR packets received in total (duplicates included). */
  repairsReceived: number;
  /** Source packets rebuilt from REPAIR packets. */
  reconstructed: number;
  /** Source packets received directly (not rebuilt). */
  sourceReceived: number;
  /** Additional packets (any mix of new source/repair) still needed per group; empty when complete. */
  needed: number[];
  /** Sum of `needed`: 0 means the file is complete or rebuildable now. */
  neededTotal: number;
}

/** A V7.1 REPAIR packet as decoded from the air (already CRC-checked). */
export interface RepairPacket {
  n: number;
  G: number;
  g: number;
  r: number;
  payload: Uint8Array;
}

export type ReceiverEvent =
  | { kind: 'meta'; transferId: number; meta: FileMeta; first: boolean }
  | { kind: 'packet'; transferId: number; seq: number; duplicate: boolean }
  | { kind: 'end'; transferId: number; missing: number | null }
  | { kind: 'rejected'; transferId: number; reason: string }
  | { kind: 'corrupt'; transferId: number | null; seq: number | null; reason: string }
  | { kind: 'verifying'; transferId: number }
  | { kind: 'verified'; transferId: number; meta: FileMeta; file: Uint8Array; receptionMs: number }
  | { kind: 'failed'; transferId: number; reason: string }
  /** V7.1: a REPAIR packet was stored (or ignored as duplicate). */
  | { kind: 'repair'; transferId: number; g: number; r: number; duplicate: boolean }
  /** V7.1: source packets rebuilt from REPAIR packets. */
  | { kind: 'reconstructed'; transferId: number; packets: number[] };

class TransferState {
  readonly firstObservedAt = performance.now();
  firstBurstMs = 0;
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
  // V7.1 erasure protection.
  layout: GroupLayout | null = null;
  repairs = new Map<number, Map<number, Uint8Array>>();
  repairBytes = 0;
  repairsReceived = 0;
  reconstructed = new Set<number>();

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
  /**
   * V8.1: recently verified transfers (metadata only, never file contents), kept after the
   * live state is evicted so that a late packet, poll or repeated pass of a completed
   * transfer is recognised as completed instead of reopening it.
   */
  private completed = new Map<number, { meta: FileMeta; at: number }>();
  static readonly COMPLETED_MAX = 64;
  static readonly COMPLETED_TTL = 30 * 60;
  private pending: Promise<void>[] = [];

  constructor(
    private readonly limits: ReceiverLimits,
    private readonly emit: (e: ReceiverEvent) => void = () => {},
  ) {
    this.maxTransfers = limits.maxTransfers ?? 4;
  }

  private get(transferId: number, time: number, end = time): TransferState {
    let t = this.transfers.get(transferId);
    if (!t) {
      this.expireCompleted(time);
      if (this.transfers.size >= this.maxTransfers) {
        let oldest: TransferState | null = null;
        for (const s of this.transfers.values()) if (!oldest || s.lastTime < oldest.lastTime) oldest = s;
        if (oldest) this.transfers.delete(oldest.transferId);
      }
      t = new TransferState(transferId, time, time);
      t.firstBurstMs = Math.max(0, 1000 * (end - time));
      const done = this.completed.get(transferId);
      if (done) {
        // V8.1: a completed transfer seen again: stays completed (its packets count as duplicates).
        t.meta = done.meta;
        t.status = 'verified';
      }
      this.transfers.set(transferId, t);
    }
    return t;
  }

  private expireCompleted(time: number): void {
    for (const [id, c] of this.completed) if (time - c.at > TransferReceiver.COMPLETED_TTL || time < c.at - 1) this.completed.delete(id);
  }

  /** V8.1: the transfer is known to be verified (live or in the completed-transfer cache). */
  isCompleted(transferId: number): boolean {
    return this.transfers.get(transferId)?.status === 'verified' || this.completed.has(transferId);
  }

  /** Expected payload length of packet `seq` given validated metadata. */
  private static packetLength(meta: FileMeta, seq: number): number {
    if (seq < meta.packetCount - 1) return meta.packetSize;
    return meta.fileSize - (meta.packetCount - 1) * meta.packetSize;
  }

  /** A frame passed all integrity checks in the codec. */
  acceptFrame(frame: Frame, startTime: number, endTime: number): void {
    const t = this.get(frame.transferId, startTime, endTime);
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
    if (t.status !== 'verified' && t.status !== 'verifying') t.lastTime = time;
    if (t.meta && t.status === 'verified' && !bytesEqual(t.meta.sha256, r.meta.sha256)) {
      // V8.1: a different file under the id of a completed transfer (16-bit ids can repeat): start afresh.
      this.completed.delete(t.transferId);
      const fresh = new TransferState(t.transferId, time, time);
      this.transfers.set(t.transferId, fresh);
      return this.onMeta(fresh, frame, time);
    }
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
    // V7.1: REPAIR packets buffered before metadata must match its packet count and size.
    if (t.layout && (t.layout.n !== r.meta.packetCount || [...t.repairs.values()].some((m) => [...m.values()].some((p) => p.length !== r.meta.packetSize)))) {
      t.rejected += [...t.repairs.values()].reduce((a, m) => a + m.size, 0);
      t.layout = null;
      t.repairs.clear();
      t.repairBytes = 0;
    }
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
    if (t.status !== 'verified' && t.status !== 'verifying') t.lastTime = time;
    if (t.meta && (r.info.packetCount !== t.meta.packetCount || !bytesEqual(r.info.sha256, t.meta.sha256))) {
      t.rejected++;
      this.emit({ kind: 'rejected', transferId: t.transferId, reason: 'END does not match META' });
    }
    this.emit({ kind: 'end', transferId: t.transferId, missing: t.meta ? t.meta.packetCount - t.packets.size : null });
  }

  /**
   * V7.1: a REPAIR packet passed its frame CRC. Stored per group and used as soon as the
   * missing source packets of its group can be rebuilt (any K of K + R). Bounded like
   * DATA buffered before metadata; inconsistent layouts or sizes are rejected.
   */
  acceptRepair(transferId: number, rep: RepairPacket, startTime: number, endTime: number): void {
    const t = this.get(transferId, startTime, endTime);
    if (t.status === 'verified' || t.status === 'verifying') {
      t.duplicates++;
      return;
    }
    const layout = { n: rep.n, G: rep.G };
    const bad = (reason: string) => {
      t.rejected++;
      this.emit({ kind: 'rejected', transferId, reason });
    };
    if (!validLayout(layout) || rep.g >= rep.G) return bad('REPAIR layout out of range');
    if (t.layout && (t.layout.n !== rep.n || t.layout.G !== rep.G)) return bad('REPAIR layout conflicts with earlier REPAIR packets');
    const meta = t.meta;
    if (meta) {
      if (rep.n !== meta.packetCount) return bad('REPAIR packet count does not match META');
      if (rep.payload.length !== meta.packetSize) return bad('REPAIR length does not match the packet size');
    } else if (rep.n > Math.ceil(this.limits.maxFileSize / MIN_PACKET_SIZE) || t.bufferedBytes + t.repairBytes + rep.payload.length > this.limits.maxFileSize) {
      t.rejected++;
      return;
    }
    t.layout ??= layout;
    t.lastTime = endTime;
    t.repairsReceived++;
    let group = t.repairs.get(rep.g);
    if (!group) t.repairs.set(rep.g, (group = new Map()));
    const existing = group.get(rep.r);
    if (existing) {
      t.duplicates++;
      if (!bytesEqual(existing, rep.payload)) bad(`REPAIR ${rep.g}/${rep.r} conflicts with an earlier copy (kept the first)`);
      this.emit({ kind: 'repair', transferId, g: rep.g, r: rep.r, duplicate: true });
      return;
    }
    group.set(rep.r, rep.payload);
    t.repairBytes += rep.payload.length;
    this.emit({ kind: 'repair', transferId, g: rep.g, r: rep.r, duplicate: false });
    this.checkComplete(t);
  }

  /**
   * V7.1: the REPAIR layout announced by a TRAILER (G groups over META's packet count), so
   * per-group needs are known even if every REPAIR packet was lost. Ignored when it
   * conflicts with metadata or with REPAIR packets already held.
   */
  noteLayout(transferId: number, G: number): void {
    const t = this.transfers.get(transferId);
    if (!t || !t.meta || t.layout || G < 1) return;
    const l = { n: t.meta.packetCount, G };
    if (validLayout(l)) t.layout = l;
  }

  /** V7.1: rebuild whatever groups can be rebuilt from held REPAIR packets. */
  private reconstruct(t: TransferState, meta: FileMeta): void {
    const l = t.layout;
    if (!l || l.n !== meta.packetCount) return;
    const rebuilt: number[] = [];
    for (let g = 0; g < l.G; g++) {
      const K = groupSize(l, g);
      const have = new Map<number, Uint8Array>();
      for (let j = 0; j < K; j++) {
        const p = t.packets.get(member(l, g, j));
        if (p) have.set(j, p);
      }
      const reps = t.repairs.get(g);
      if (have.size === K || !reps || have.size + reps.size < K) continue;
      const out = recoverGroup(K, meta.packetSize, have, reps);
      if (!out) continue;
      for (const [j, data] of out) {
        const p = member(l, g, j);
        const len = TransferReceiver.packetLength(meta, p);
        // The zero padding of a short last packet must rebuild as zeros: a cheap consistency check.
        let pad = false;
        for (let i = len; i < data.length; i++) if (data[i]) pad = true;
        if (pad) {
          t.rejected++;
          this.emit({ kind: 'rejected', transferId: t.transferId, reason: `rebuilt packet ${p} has non-zero padding (inconsistent REPAIR data)` });
          continue;
        }
        t.packets.set(p, data.slice(0, len));
        t.payloadBytes += len;
        t.reconstructed.add(p);
        rebuilt.push(p);
      }
    }
    if (rebuilt.length) this.emit({ kind: 'reconstructed', transferId: t.transferId, packets: rebuilt });
  }

  /** V7.1: additional packets each group still needs (null without layout or metadata). */
  groupNeeds(transferId: number): number[] | null {
    const t = this.transfers.get(transferId);
    if (!t || !t.meta || !t.layout) return null;
    return TransferReceiver.needs(t);
  }

  private static needs(t: TransferState): number[] {
    const l = t.layout!;
    if (t.status === 'verified' || t.status === 'verifying') return new Array<number>(l.G).fill(0);
    const out: number[] = [];
    for (let g = 0; g < l.G; g++) {
      const K = groupSize(l, g);
      let have = 0;
      for (let j = 0; j < K; j++) if (t.packets.has(member(l, g, j))) have++;
      out.push(groupNeed(K, have, have === K ? 0 : (t.repairs.get(g)?.size ?? 0)));
    }
    return out;
  }

  private checkComplete(t: TransferState): void {
    const meta = t.meta;
    if (meta && t.status === 'receiving' && t.packets.size < meta.packetCount && t.layout) this.reconstruct(t, meta);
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
      t.repairs.clear();
      t.repairBytes = 0;
      t.reconstructed.clear();
      this.emit({ kind: 'failed', transferId: t.transferId, reason });
      return;
    }
    t.status = 'verified';
    t.failure = null;
    t.file = original;
    this.completed.delete(t.transferId);
    this.completed.set(t.transferId, { meta, at: t.lastTime });
    while (this.completed.size > TransferReceiver.COMPLETED_MAX) this.completed.delete(this.completed.keys().next().value!);
    t.packets.clear();
    t.repairs.clear();
    t.repairBytes = 0;
    this.emit({ kind: 'verified', transferId: t.transferId, meta, file: original, receptionMs: performance.now() - t.firstObservedAt + t.firstBurstMs });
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
    if (!t) {
      // V8.1: verified earlier and since evicted: still complete (a late poll gets DONE, not "need everything").
      const c = this.completed.get(transferId);
      return c ? { meta: c.meta, status: 'verified', received: c.meta.packetCount } : null;
    }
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
          erasure: t.layout ? TransferReceiver.erasureSnapshot(t) : null,
        };
      });
  }

  private static erasureSnapshot(t: TransferState): ErasureSnapshot {
    const needed = t.meta ? TransferReceiver.needs(t) : [];
    const verified = t.status === 'verified';
    const held = [...t.repairs.values()].reduce((a, m) => a + m.size, 0);
    return {
      groups: t.layout!.G,
      repairsHeld: held,
      repairsReceived: t.repairsReceived,
      reconstructed: t.reconstructed.size,
      sourceReceived: verified && t.meta ? t.meta.packetCount - t.reconstructed.size : t.packets.size - t.reconstructed.size,
      needed: verified ? [] : needed,
      neededTotal: verified ? 0 : t.meta ? needed.reduce((a, b) => a + b, 0) : t.layout!.n,
    };
  }

  clear(): void {
    this.transfers.clear();
  }
}

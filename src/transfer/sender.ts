import type { LinkProfile } from '../modem/profiles';
import { FrameCodec } from '../protocol/frameCodec';
import { FrameType, MAX_PAYLOAD, PROTOCOL_VERSION, type Frame } from '../protocol/frame';
import { encodeEnd, encodeMeta, encodeMeta2, MIN_PACKET_SIZE, packetCountFor, sanitizeFilename, sanitizeMime, type FileMeta } from '../protocol/metadata';
import { chooseCompression, Compression } from '../utils/compression';
import { randomTransferId, sha256 } from '../utils/hash';

export interface SourceFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface PlanOptions {
  profile: LinkProfile;
  packetSize: number;
  /** Re-send META after every this many DATA frames (so late joiners / interruptions recover). */
  metaInterval?: number;
  maxFileSize: number;
  transferId?: number;
  /** 'auto': DEFLATE when it reduces the payload; 'off': never. Default 'off' (V1 behaviour). */
  compression?: 'auto' | 'off';
}

export interface PlannedFrame {
  type: 'meta' | 'data' | 'end';
  /** DATA: packet index. META/END: repeat counter. */
  seq: number;
}

/**
 * Everything needed to (re)transmit one file. Frames are encoded lazily so memory
 * stays proportional to the file, not to the audio.
 */
export class TransmissionPlan {
  readonly codec: FrameCodec;
  private metaPayload: Uint8Array;
  private endPayload: Uint8Array;

  private constructor(
    readonly file: SourceFile,
    /** Bytes actually packetised (compressed or the original file). */
    readonly payload: Uint8Array,
    readonly meta: FileMeta,
    readonly transferId: number,
    readonly options: Required<Omit<PlanOptions, 'transferId'>>,
    /** Milliseconds spent hashing + compressing. */
    readonly prepareMs: number,
  ) {
    this.codec = new FrameCodec(options.profile.fec);
    this.metaPayload = meta.compression ? encodeMeta2(meta) : encodeMeta(meta);
    this.endPayload = encodeEnd({ packetCount: meta.packetCount, sha256: meta.sha256 });
  }

  static async create(file: SourceFile, opts: PlanOptions): Promise<TransmissionPlan> {
    if (file.bytes.length > opts.maxFileSize) {
      throw new Error(`File is ${file.bytes.length} bytes; the configured prototype limit is ${opts.maxFileSize} bytes.`);
    }
    if (!(opts.packetSize >= MIN_PACKET_SIZE && opts.packetSize <= MAX_PAYLOAD)) {
      throw new Error(`Packet size must be ${MIN_PACKET_SIZE}–${MAX_PAYLOAD} bytes.`);
    }
    const t0 = performance.now();
    const hash = await sha256(file.bytes);
    const comp = await chooseCompression(file.bytes, opts.compression ?? 'off');
    const payload = comp.payload;
    const meta: FileMeta = {
      profileId: opts.profile.id,
      fileSize: payload.length,
      compression: comp.method,
      originalSize: file.bytes.length,
      packetCount: packetCountFor(payload.length, opts.packetSize),
      packetSize: opts.packetSize,
      sha256: hash,
      name: sanitizeFilename(file.name),
      mime: sanitizeMime(file.mime || 'application/octet-stream'),
    };
    return new TransmissionPlan(
      file,
      payload,
      meta,
      opts.transferId ?? randomTransferId(),
      {
        profile: opts.profile,
        packetSize: opts.packetSize,
        metaInterval: opts.metaInterval ?? 8,
        maxFileSize: opts.maxFileSize,
        compression: opts.compression ?? 'off',
      },
      performance.now() - t0,
    );
  }

  /**
   * Frame order for a pass: META, then DATA packets with META repeated every
   * metaInterval packets, then END. `packets` restricts the pass to selected
   * packet indices (manual selective retransmission).
   */
  sequence(packets?: number[]): PlannedFrame[] {
    const list = packets ?? Array.from({ length: this.meta.packetCount }, (_, i) => i);
    const out: PlannedFrame[] = [{ type: 'meta', seq: 0 }];
    let metaCount = 1;
    list.forEach((p, i) => {
      if (i > 0 && i % this.options.metaInterval === 0) out.push({ type: 'meta', seq: metaCount++ });
      out.push({ type: 'data', seq: p });
    });
    out.push({ type: 'end', seq: 0 });
    return out;
  }

  frame(pf: PlannedFrame): Frame {
    let payload: Uint8Array;
    let type: Frame['type'];
    if (pf.type === 'meta') {
      payload = this.metaPayload;
      type = this.meta.compression === Compression.None ? FrameType.Meta : FrameType.Meta2;
    } else if (pf.type === 'end') {
      payload = this.endPayload;
      type = FrameType.End;
    } else {
      if (pf.seq < 0 || pf.seq >= this.meta.packetCount) throw new Error(`packet ${pf.seq} out of range`);
      const start = pf.seq * this.meta.packetSize;
      payload = this.payload.subarray(start, Math.min(this.payload.length, start + this.meta.packetSize));
      type = FrameType.Data;
    }
    return { version: PROTOCOL_VERSION, type, transferId: this.transferId, seq: pf.seq, payloadLength: payload.length, payload };
  }

  encode(pf: PlannedFrame): Uint8Array {
    return this.codec.encode(this.frame(pf));
  }

  /** On-air byte length of a planned frame (without encoding it). */
  frameBytes(pf: PlannedFrame): number {
    if (pf.type === 'meta') return this.codec.frameSize(this.metaPayload.length);
    if (pf.type === 'end') return this.codec.frameSize(this.endPayload.length);
    const start = pf.seq * this.meta.packetSize;
    return this.codec.frameSize(Math.min(this.meta.packetSize, this.payload.length - start));
  }
}

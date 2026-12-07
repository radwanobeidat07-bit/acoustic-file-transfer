/**
 * V9–V13 platform node: messaging, presence, rooms (logical channels), broadcast receipts,
 * game transport, ranging coordination and opt-in relaying — all over APP frames.
 *
 * Pure logic with injected IO and clock: the same code runs in the browser (src/platform/
 * runtime.ts) and in the tests (protocol simulation and rendered-waveform simulation).
 *
 * Half-duplex discipline: one transmission at a time through a priority queue
 * (acknowledgements first, then game and ranging, then text, then presence), with
 * listen-before-talk and bounded random back-off. Nothing is transmitted unless the user
 * sent something, explicitly announced this device, or a received frame addressed to this
 * device needs an answer (acknowledgement, presence reply when discoverable, receipt when
 * enabled, relay when enabled). There is no periodic beacon.
 *
 * Delivery semantics: a direct message is "delivered" only when an acknowledgement covering
 * every fragment arrives from the recipient (authenticated when the message was encrypted).
 * Room and open broadcast messages have no acknowledgement and end as "sent acoustically".
 */
import { AEAD_NONCE, AEAD_TAG, AppKind, BROADCAST, decodeApp, openApp, sealApp, type AppFrame, type AppHeader, type DecodedApp } from './appFrame';
import { APP_LEAD_MAX_MS, appAirInfo, appAirtimeMs } from './air';
import { channelOfBand, channelTier } from './channels';
import {
  DEFAULT_LINK_PREFS, decodeProfile, encodeProfile, ladderIndex, PEER_LINK_MAX_AGE_MS, profileLabel, profilePermitted, profileTier, sameProfile, txLadder,
  type LinkEnv, type LinkPrefs, type LinkStore, type PeerLinkRecord, type TxProfile,
} from './linkProfile';
import {
  decodeDiag, decodeLink, encodeDiag, encodeLink, LinkOp, type DiagFrame, type LinkMsg,
  Cap, decodeProbe, encodeProbe, decodeAck, decodeConfig, decodeGame, decodeHello, decodeRange, decodeRead, decodeReceipt, decodeRoom, decodeText, encodeAck, encodeGame, encodeHello,
  encodeRange, encodeRead, encodeReceipt, encodeRoom, encodeText, fragmentText, HelloOp, RangeOp, ReceiptStatus, RoomOp,
  decodeClockReport, encodeClockReport, encodeConfig, decodeRoomGrant, encodeRoomGrant, ROOM_KEY_BYTES, type ClockReport, type GameMsg, type Receipt,
} from './payloads';
import { captureInterval, combineEstimates, estimateDistance, type RangingCapture } from './ranging';
import type { AppReplayGuard } from './replay';
import { estimateClock, formatClock, type ClockEstimate, type ClockExchange } from './clockSync';

export type MsgState = 'queued' | 'transmitting' | 'sent' | 'delivered' | 'unconfirmed' | 'failed' | 'received';

export interface ChatMessage {
  /** `${src}:${id}` — unique per sender. */
  key: string;
  id: number;
  from: number;
  to: number;
  chan: number;
  text: string;
  /** Sender's clock (ms) — not synchronised with this device. */
  sentAt?: number;
  /** This device's clock when queued / received (ms). */
  at: number;
  outgoing: boolean;
  state: MsgState;
  secure: boolean;
  replyTo?: number;
  relayed?: boolean;
  read?: boolean;
  snrDb?: number;
  /** Local-only note (e.g. an attachment sent through the file path). */
  note?: string;
}

export interface Peer {
  id: number;
  name: string;
  caps: number;
  deviceId: string | null;
  firstSeen: number;
  lastSeen: number;
  snrDb: number | null;
  /** Heard directly (not only through a relay). */
  direct: boolean;
  distance?: { m: number | null; uncertaintyM: number; at: number; samples: number; reason?: string };
  /**
   * V9.2: last time this device had PROOF that the peer hears us: a HELLO reply or confirmation
   * addressed to this device, or an acknowledgement of something this device sent. Hearing the
   * peer proves only the direction peer -> us.
   */
  hearsUsAt?: number | null;
  /** V9.2: the last explicit connection check. */
  check?: { state: 'checking' | 'answered' | 'no-answer'; at: number } | null;
  /**
   * V9.3: transmit level for frames addressed to this peer (index into TX_LEVELS). Raised one
   * step on evidence that the peer does not hear this device (bounded); the level at which the
   * peer last proved it hears us is kept in txProven. Direction-specific: the peer keeps its own.
   */
  txLevel?: number;
  txProven?: number | null;
  /** V9.3: last escalation time (rate limit). */
  txRaisedAt?: number;
  /** V9.4: physical channel on which this device last decoded the peer (the incoming direction). */
  rxChannel?: number;
  /** V9.4: the last search for a return profile the peer can decode. */
  returnSearch?: { state: 'searching' | 'found' | 'failed'; at: number; tried: number; detail?: string } | null;
  /** V9.4: a profile the peer reported as working that this device may not use without the user's consent. */
  suggested?: TxProfile | null;
}

/**
 * V9.3 transmit levels for directed frames, from fastest to most robust. All are quiet bands that
 * every V9 receiver listens to; none is audible. Level 2 moves to Channel A (17.5–19 kHz), which
 * small speakers and laptop microphones usually pass better than 18.5–20 kHz.
 */
export const TX_LEVELS = [
  { channel: 0, robust: false, label: 'Main band, automatic mode' },
  { channel: 0, robust: true, label: 'Main band, robust mode' },
  { channel: 1, robust: true, label: '17.5–19 kHz band, robust mode' },
] as const;
/** V9.3: an escalation at most this often per peer. */
export const TX_RAISE_MIN_MS = 3000;
/** V9.3: guard added to every response window. */
export const RESPONSE_GUARD_MS = 400;
/** V9.3: longest response window (a relayed exchange is not held for longer). */
export const MAX_RESPONSE_WINDOW_MS = 4500;
/**
 * V9.4: allowance in every response window for the answering device's hardware turnaround (output
 * start-up, releasing and reopening its microphone). Answer air times in windows are computed
 * with the longest wake-up pilot the answering device may use.
 */
export const HW_TURNAROUND_MS = 350;
/** V9.4: extra time one frame needs when the microphone is released around it (settle, then reopen). */
export const MIC_RELEASE_OVERHEAD_MS = 700;
/** V9.4: a train of return-profile offers is at most this long; the other device stays silent for it. */
export const TRAIN_WINDOW_MS = 4400;
/** V9.4: after a train, its report arrives within this (turnaround, air time, guard). */
export const REPORT_WINDOW_MS = 2800;
/** V9.4: a report is sent this long after the last offer of a train should have ended. */
export const REPORT_TURNAROUND_MS = 300;
/** V9.4: an automatic return-profile search for the same device at most this often. */
export const SEARCH_MIN_INTERVAL_MS = 45_000;
/** V9.4: an announcer may announce again 6.3–8.3 s after its first announcement was heard: repliers keep that slot free. */
export const REANNOUNCE_SLOT_END_MS = 8600;
/** V9.4: a connection check repeated within this time means the previous answer was not heard. */
export const CHECK_REPEAT_MS = 8000;
/** V9.4: a second announcement of the same device within this time is "the same search for devices, repeated". */
export const ANNOUNCE_REPEAT_MS = 15_000;
const SILENT_ERROR = 'This device is in receive-only test mode: it transmits nothing until the test ends.';

/** V9.2 link states shown in Nearby. "Connected" requires proof in BOTH directions. */
export type LinkStateKind = 'discovered' | 'checking' | 'connected' | 'one-way' | 'expired' | 'unavailable';
export interface LinkState {
  state: LinkStateKind;
  label: string;
  detail: string;
}
/** V9.2: a transmission not finished within its air time plus this margin is abandoned. */
export const TX_WATCHDOG_MARGIN_MS = 4000;
/** A proof older than this no longer counts (devices move, rooms change). */
export const LINK_FRESH_MS = 10 * 60_000;
/** Announce: wait this long for replies (reply delay 0.3–1.8 s, a robust HELLO, listen-before-talk). */
/** V9.3: long enough for a random reply, its confirmation and one repeated (more robust) reply. */
export const ANNOUNCE_WINDOW_MS = 6000;
/** Announce: at most this many transmissions per user action (the second one only if nobody answered). */
export const ANNOUNCE_ATTEMPTS = 2;
/** Check: a directed request is answered after this turnaround (no random spread: only one device answers). */
export const CHECK_TURNAROUND_MS = 250;
export const CHECK_WINDOW_MS = 2500;
export const CHECK_ATTEMPTS = 3;
/** Do not answer the same device's announcements more often than this. */
export const HELLO_REPLY_LIMIT_MS = 3000;

export interface Room {
  id: number;
  name: string;
  band: number;
  host: number;
  members: Map<number, number>;
  joined: boolean;
  lastSeen: number;
  /**
   * V9.1 private room (experimental): random group key granted by the host to paired devices
   * over their encrypted channels. Kept in memory only (after a reload the host re-sends it).
   */
  key?: Uint8Array;
  epoch?: number;
  /** Host only: devices the key was granted to. */
  authorized?: Set<number>;
}

export interface Conversation {
  key: string;
  kind: 'direct' | 'room' | 'broadcast';
  peer?: number;
  room?: number;
  messages: ChatMessage[];
  unread: number;
}

export interface PlatformIO {
  /** Monotonic ms. */
  now(): number;
  /** Wall clock ms (message timestamps only). */
  wallClock(): number;
  setTimer(ms: number, cb: () => void): number;
  clearTimer(id: number): void;
  random(): number;
  /** Play one frame (resolves when played). `tail` appends a ranging chirp. */
  transmit(frame: AppFrame, o: { channel: number; robust?: boolean; tail?: 'up' | 'down'; micRelease?: boolean; leadMs?: number; path?: 'platform' | 'direct'; seq?: number }): Promise<void>;
  /** Play a bare ranging chirp. */
  chirp?(kind: 'up' | 'down'): Promise<void>;
  /** Record and analyse for ranging. */
  armRanging?(id: number, role: 'initiator' | 'responder', futureSec: number, pastSec: number): Promise<RangingCapture>;
  /** True while another quiet transmission is being received (carrier sense). */
  channelBusy?(): boolean;
}

export interface PlatformOptions {
  id: number;
  name: string;
  deviceId?: Uint8Array | null;
  io: PlatformIO;
  /** Per-pair key for a short id (trusted devices), or null. */
  keyFor?: (shortId: number) => Uint8Array | null;
  /** Answer presence announcements. */
  discoverable?: boolean;
  /** Forward frames for other devices (V13, opt-in). */
  relay?: boolean;
  /** Send delivery receipts for broadcast files when asked (V9). */
  receipts?: boolean;
  /** Send read receipts (default off). */
  readReceipts?: boolean;
  /** Encrypt direct messages to trusted devices (default on when a key exists). */
  encrypt?: boolean;
  /** Ranging self-path offset (m). */
  rangingOffsetM?: number;
  /** Status of a received file for broadcast receipts. */
  fileStatus?: (tid16: number, tag: Uint8Array) => { status: 'verified' | 'incomplete'; deficit: number } | null;
  onChange?: () => void;
  onLog?: (what: string) => void;
  onGame?: (m: GameMsg, from: number, secure: boolean) => void;
  onConfig?: (schema: number, body: string, from: number, secure: boolean) => void;
  /** Persistent replay guard for encrypted frames (V9.1); without it, duplicates are tracked per session only. */
  replayGuard?: AppReplayGuard;
  /**
   * V9.4 directional link profiles (src/platform/linkProfile.ts). Without it the node behaves as
   * V9.3: three quiet transmit levels, no microphone release, no compatibility bands.
   */
  link?: {
    prefs: () => LinkPrefs;
    env: () => LinkEnv;
    store?: LinkStore;
    /** Channels this device listens on now (bit i = physical channel i). */
    rxMask?: () => number;
    /** A profile was validated: let the device keep what is specific to its hardware. */
    adopt?: (p: TxProfile, source: PeerLinkRecord['source'], peer: number) => void;
  };
  /** V9.4 event log: every transmission, from queueing to the end of playback. */
  onTxEvent?: (e: TxEvent) => void;
  /** V9.4 event log: what happened to every decoded APP frame. */
  onRxEvent?: (e: RxEvent) => void;
  /** V9.4: this device's own frame was decoded by its own microphone (transmit self-monitor). */
  onSelfHeard?: (f: AppFrame, meta: RxMeta) => void;
}

export interface TxEvent {
  phase: 'queued' | 'started' | 'played' | 'failed' | 'suppressed';
  seq: number;
  kind: number;
  id: number;
  dst: number;
  profile: TxProfile;
  path: 'platform' | 'direct';
  bandLabel: string;
  modeName: string;
  bodyBytes: number;
  airMs: number;
  error?: string;
}

export interface RxMeta {
  snrDb?: number;
  /** Band key the frame was decoded on. */
  band?: string;
  levelDb?: number;
}

export type RxOutcome = 'accepted' | 'own' | 'malformed' | 'duplicate' | 'auth-failed' | 'replay' | 'not-for-me';
export interface RxEvent {
  outcome: RxOutcome;
  kind: number;
  id: number;
  src: number;
  dst: number;
  secure: boolean;
  band?: string;
  snrDb?: number;
  levelDb?: number;
  /** HELLO frames: the operation (announce, reply, confirm, check). */
  hello?: number;
}

export interface ReturnSearchResult {
  ok: boolean;
  profile?: TxProfile;
  snrDb?: number;
  tried: TxProfile[];
  reason?: string;
}

/** One diagnostic frame decoded by this device. */
export interface DiagRx extends DiagFrame {
  from: number;
  /** Monotonic ms on this device. */
  at: number;
  band: string | null;
  snrDb: number | null;
  levelDb: number | null;
  intact: boolean;
}

/** Timing constants (ms). */
export const TURNAROUND_MS = 300;
export const ACK_JITTER_MS = 200;
/** V9.3: 3 (V9.0–V9.2: 2). Each retry is also one transmit level more robust. */
export const MAX_RETRIES = 3;
/** V9.3: random extra wait before retry k (0..k × this), so devices that collided do not retry in lockstep. */
export const RETRY_JITTER_MS = 1500;
export const REASSEMBLY_TIMEOUT_MS = 30_000;
export const PARTIAL_ACK_DELAY_MS = 1600;
export const LBT_MAX_DEFERRALS = 8;
export const MAX_QUEUE = 64;
export const RELAY_TTL = 2;
export const MAX_RELAY_PENDING = 8;
export const RELAY_HOLD_MIN_MS = 400;
export const RELAY_HOLD_MAX_MS = 1300;
/** A frame id forwarded again only after this long (a retransmission by its sender). */
export const RELAY_REPEAT_MS = 4000;
export const HELLO_REPLY_MIN_MS = 300;
export const HELLO_REPLY_SPREAD_MS = 1500;
export const RECEIPT_SLOT_MS = 900;
/** Receipt request rounds (V9.1; V9.0 used one). */
export const RECEIPT_ROUNDS = 3;
/** Short ids a later receipt request can list as already heard. */
export const MAX_RECEIPT_EXCLUDE = 64;

const PRIO = { train: -1, ack: 0, game: 1, range: 1, text: 2, receipt: 2, room: 3, hello: 3, relay: 4 } as const;

interface TxItem {
  prio: number;
  seq: number;
  frame: AppFrame;
  channel: number;
  robust?: boolean;
  tail?: 'up' | 'down';
  /** V9.4 */
  micRelease?: boolean;
  leadMs?: number;
  path?: 'platform' | 'direct';
  /** V9.3: after this frame, keep the channel free this long for the expected answer. */
  awaitMs?: number;
  awaitKey?: string;
  /** V9.4: a later frame of a train: sent back to back with the one before it (no carrier sense in between). */
  noLbt?: boolean;
  deferrals: number;
  resolve: () => void;
  reject: (e: Error) => void;
}

interface Outgoing {
  /** V9.3: transmit level of the latest attempt. */
  level?: number;
  msg: ChatMessage | null;
  frames: AppFrame[];
  full: number;
  acked: number;
  attempt: number;
  timer: number | null;
  channel: number;
  secure: boolean;
  dst: number;
  done: boolean;
  resolve: (state: MsgState) => void;
}

interface Reassembly {
  fc: number;
  frags: Array<Uint8Array | null>;
  bitmap: number;
  sentAt?: number;
  replyTo?: number;
  secure: boolean;
  relayed: boolean;
  first: number;
  timer: number | null;
  snrDb?: number;
  chan: number;
}

const convKeyDirect = (peer: number) => `d:${peer >>> 0}`;
const convKeyRoom = (room: number) => `r:${room}`;
const CONV_BROADCAST = 'all';

export interface ReceiptSummary {
  tid: number;
  verified: Array<{ id: number; name: string }>;
  incomplete: Array<{ id: number; name: string; deficit: number }>;
  windowMs: number;
  at: number;
  /** Request rounds sent so far (V9.1). */
  rounds: number;
}

export interface RangingRun {
  peer: number;
  state: 'measuring' | 'done' | 'failed';
  estimates: number[];
  result?: { m: number | null; uncertaintyM: number; reason?: string };
  attempts: number;
  detail: string;
  /** V9.3 */
  purpose?: 'measure' | 'calibrate';
  cancelled?: boolean;
  stopReason?: string;
  lastIssue?: string;
}

export interface ClockRun {
  peer: number;
  state: 'measuring' | 'done' | 'failed';
  exchanges: ClockExchange[];
  result: ClockEstimate | null;
  attempts: number;
  detail: string;
}

export class PlatformNode {
  readonly id: number;
  name: string;
  readonly peers = new Map<number, Peer>();
  readonly rooms = new Map<number, Room>();
  readonly conversations = new Map<string, Conversation>();
  readonly log: Array<{ t: number; what: string }> = [];
  receipts: ReceiptSummary | null = null;
  ranging: RangingRun | null = null;
  clock: ClockRun | null = null;
  stats = { framesIn: 0, framesOut: 0, authFailures: 0, malformed: 0, duplicates: 0, replays: 0, relayed: 0, airtimeMs: 0, hellosIn: 0, hellosOut: 0, suppressed: 0, selfHeard: 0 };

  private readonly io: PlatformIO;
  private o: PlatformOptions;
  private txq: TxItem[] = [];
  private txBusy = false;
  private txSeq = 0;
  private lbtTimer: number | null = null;
  /** V9.3 response window: no transmission until then (the awaited answer has the channel). */
  private hold: { until: number; key: string; timer: number } | null = null;
  private outgoing = new Map<number, Outgoing>();
  private reasm = new Map<string, Reassembly>();
  private completed = new Map<string, { bitmap: number; secure: boolean; lastAck: number; chan: number }>();
  private seen = new Map<string, number>();
  private relayPending = new Map<string, { timer: number; heard: number }>();
  private relayLast = new Map<string, number>();
  private helloReplied = new Map<number, number>();
  /** V9.4: the answer sequence in progress per announcing device (when it was heard, answers sent). */
  private answering = new Map<number, { at: number; replies: number }>();
  private receiptReq: { tid: number; tag: Uint8Array; until: number; summary: ReceiptSummary } | null = null;
  private rangingWait = new Map<number, (m: { interval: number; quality: number; heardAt?: number } | null) => void>();
  private nextId: number;
  private disposed = false;

  constructor(o: PlatformOptions) {
    this.o = { discoverable: true, encrypt: true, ...o };
    this.io = o.io;
    this.id = o.id >>> 0;
    this.name = o.name;
    this.nextId = (Math.floor(this.io.random() * 0xffffffff) >>> 0) || 1;
    this.conversations.set(CONV_BROADCAST, { key: CONV_BROADCAST, kind: 'broadcast', messages: [], unread: 0 });
  }

  configure(p: Partial<Pick<PlatformOptions, 'discoverable' | 'relay' | 'receipts' | 'readReceipts' | 'encrypt' | 'rangingOffsetM' | 'name'>>): void {
    this.o = { ...this.o, ...p };
    if (p.name) this.name = p.name;
    this.changed();
  }

  get options(): Readonly<PlatformOptions> {
    return this.o;
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.txq) t.reject(new Error('stopped'));
    this.txq = [];
    for (const g of this.outgoing.values()) if (g.timer !== null) this.io.clearTimer(g.timer);
    for (const r of this.reasm.values()) if (r.timer !== null) this.io.clearTimer(r.timer);
    for (const r of this.relayPending.values()) this.io.clearTimer(r.timer);
    if (this.lbtTimer !== null) this.io.clearTimer(this.lbtTimer);
    if (this.hold) this.io.clearTimer(this.hold.timer);
  }

  // ------------------------------------------------------------------ helpers

  private changed(): void {
    this.o.onChange?.();
  }

  private ev(what: string): void {
    this.log.push({ t: this.io.now(), what });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    this.o.onLog?.(what);
  }

  private newId(): number {
    this.nextId = (this.nextId + 1) >>> 0 || 1;
    return this.nextId;
  }

  peerName(id: number): string {
    if (id === this.id) return this.name;
    return this.peers.get(id)?.name ?? `Device ${(id >>> 0).toString(16).padStart(8, '0').slice(0, 4).toUpperCase()}`;
  }

  private conv(key: string, init: () => Conversation): Conversation {
    let c = this.conversations.get(key);
    if (!c) {
      c = init();
      this.conversations.set(key, c);
    }
    return c;
  }

  directConversation(peer: number): Conversation {
    return this.conv(convKeyDirect(peer), () => ({ key: convKeyDirect(peer), kind: 'direct', peer: peer >>> 0, messages: [], unread: 0 }));
  }

  roomConversation(room: number): Conversation {
    return this.conv(convKeyRoom(room), () => ({ key: convKeyRoom(room), kind: 'room', room, messages: [], unread: 0 }));
  }

  private remember(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.set(key, this.io.now());
    if (this.seen.size > 1024) {
      const first = this.seen.keys().next().value as string;
      this.seen.delete(first);
    }
    return true;
  }

  keyFor(peer: number): Uint8Array | null {
    return this.o.keyFor?.(peer >>> 0) ?? null;
  }

  canEncryptTo(peer: number): boolean {
    return !!this.o.encrypt && !!this.keyFor(peer);
  }

  // ------------------------------------------------------------------ transmission

  private async build(h: Omit<AppHeader, 'secure' | 'src'> & { secure?: boolean }, plaintext: Uint8Array): Promise<AppFrame> {
    const header: AppHeader = { ...h, src: this.id, secure: false };
    if (h.secure) {
      // Direct frames: the pair key. Room frames (to everyone, on a room's logical channel): the room key.
      const key = h.dst === BROADCAST ? (h.chan ? this.rooms.get(h.chan)?.key ?? null : null) : this.keyFor(h.dst);
      if (!key) throw new Error(h.dst === BROADCAST ? 'no key for this room: encryption unavailable' : 'no key for this device: encryption unavailable');
      return sealApp(header, plaintext, key);
    }
    return { ...header, payload: plaintext };
  }

  private enqueue(frame: AppFrame, prio: number, channel = 0, extra: { robust?: boolean; tail?: 'up' | 'down'; awaitMs?: number; awaitKey?: string; micRelease?: boolean; leadMs?: number; path?: 'platform' | 'direct'; noLbt?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('stopped'));
    const seq = this.txSeq++;
    const item: TxItem = { prio, seq, frame, channel, deferrals: 0, resolve: () => undefined, reject: () => undefined, ...extra };
    // V9.4 receive-only mode: the single place every transmission passes through.
    if (this.silent) {
      this.stats.suppressed++;
      this.txEvent('suppressed', item);
      return Promise.reject(new Error(SILENT_ERROR));
    }
    // V9.4: a more perceptible band is never used without the user's consent on THIS device.
    if (!this.channelPermitted(channel)) return Promise.reject(new Error(`${channelTier(channel) === 'audible' ? 'Audible' : 'High-frequency'} compatibility mode is not enabled on this device`));
    if (this.txq.length >= MAX_QUEUE) return Promise.reject(new Error('transmit queue full'));
    return new Promise((resolve, reject) => {
      item.resolve = resolve;
      item.reject = reject;
      this.txq.push(item);
      this.txEvent('queued', item);
      this.pump();
    });
  }

  private txEvent(phase: TxEvent['phase'], item: TxItem, error?: string): void {
    if (!this.o.onTxEvent) return;
    const profile: TxProfile = { channel: item.channel, robust: !!item.robust, ...(item.micRelease ? { micRelease: true } : {}), ...(item.leadMs !== undefined ? { leadMs: item.leadMs } : {}), ...(item.path === 'direct' ? { direct: true } : {}) };
    const info = appAirInfo(item.frame, { channel: item.channel, robust: item.robust, leadMs: item.leadMs });
    this.o.onTxEvent({ phase, seq: item.seq, kind: item.frame.kind, id: item.frame.id, dst: item.frame.dst, profile, path: item.path ?? 'platform', bandLabel: info.band.label, modeName: info.mode.label, bodyBytes: info.bodyBytes, airMs: info.airMs, error });
  }

  private pump(): void {
    if (this.txBusy || !this.txq.length || this.disposed || this.lbtTimer !== null || this.hold) return;
    this.txq.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
    const item = this.txq[0];
    // Listen before talk: defer while another quiet transmission is in progress (bounded).
    if (!item.noLbt && this.io.channelBusy?.() && item.deferrals < LBT_MAX_DEFERRALS) {
      item.deferrals++;
      const wait = 150 + Math.floor(this.io.random() * 300);
      this.lbtTimer = this.io.setTimer(wait, () => {
        this.lbtTimer = null;
        this.pump();
      });
      return;
    }
    this.txq.shift();
    this.txBusy = true;
    const air = appAirtimeMs(item.frame, { channel: item.channel, robust: item.robust, leadMs: item.leadMs }) + (item.micRelease ? MIC_RELEASE_OVERHEAD_MS : 0);
    this.stats.airtimeMs += air;
    this.txEvent('started', item);
    // V9.2 watchdog: a playback that never finishes (paused audio output, a lost callback) must not
    // hold the queue forever. Up to V9.1 one stuck playback silenced every later answer, message
    // acknowledgement and announcement of this device without any error.
    let settled = false;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      this.io.clearTimer(watchdog);
      this.txBusy = false;
      if (e) {
        this.txError = { at: this.io.now(), message: e.message };
        this.ev(`transmission failed: ${e.message}`);
        this.txEvent('failed', item, e.message);
        this.changed();
        item.reject(e);
      } else {
        this.stats.framesOut++;
        this.txEvent('played', item);
        if (this.txError) { this.txError = null; this.changed(); }
        // V9.3 half-duplex response window: the answer to this frame (acknowledgement, reply) comes
        // next. Up to V9.2 the next queued frame started at once and played over the answer, and a
        // device cannot hear while it plays: answers and the frames they overlapped were lost.
        if (item.awaitMs) this.holdFor(item.awaitKey ?? 'response', Math.min(item.awaitMs, MAX_RESPONSE_WINDOW_MS));
        item.resolve();
      }
      this.pump();
    };
    const watchdog = this.io.setTimer(air + TX_WATCHDOG_MARGIN_MS, () => finish(new Error('the sound did not finish playing (audio output paused or blocked)')));
    this.io.transmit(item.frame, { channel: item.channel, robust: item.robust, tail: item.tail, micRelease: item.micRelease, leadMs: item.leadMs, path: item.path, seq: item.seq }).then(() => finish(), (e: Error) => finish(e));
  }

  private holdFor(key: string, ms: number): void {
    if (this.hold) this.io.clearTimer(this.hold.timer);
    const timer = this.io.setTimer(ms, () => {
      if (this.hold?.timer !== timer) return;
      this.hold = null;
      this.pump();
    });
    this.hold = { until: this.io.now() + ms, key, timer };
  }

  /** V9.3: the awaited answer arrived: end its response window early. */
  private release(key: string): void {
    if (!this.hold || this.hold.key !== key) return;
    this.io.clearTimer(this.hold.timer);
    this.hold = null;
    this.pump();
  }

  /**
   * V9.4: the ordered transmit candidates of this device (src/platform/linkProfile.ts). Entries
   * 0–2 are the V9.3 levels; later ones exist only where the device and the user allow them.
   */
  ladder(): TxProfile[] {
    const l = this.o.link;
    return l ? txLadder(l.prefs(), l.env()) : txLadder({ ...DEFAULT_LINK_PREFS, micRelease: 'never' }, { canRelease: false });
  }

  private bootstrapLevel(lad: TxProfile[]): number {
    const i = ladderIndex(lad, this.o.link?.prefs().bootstrap);
    return i < 0 ? 0 : i;
  }

  /** V9.3: how frames to `peer` are sent now (control frames are at least robust). */
  txFor(peer: number, minLevel = 0): TxProfile & { level: number } {
    const lad = this.ladder();
    const p = this.peers.get(peer >>> 0);
    const level = Math.min(lad.length - 1, Math.max(minLevel, p?.txLevel ?? this.bootstrapLevel(lad)));
    return { ...lad[level], level };
  }

  /** V9.4: the queue options that carry a profile. */
  private px(tx: TxProfile): { robust: boolean; micRelease?: boolean; leadMs?: number; path?: 'platform' | 'direct' } {
    return { robust: tx.robust, micRelease: tx.micRelease, leadMs: tx.leadMs, ...(tx.direct ? { path: 'direct' as const } : {}) };
  }

  /** V9.4: frames to everyone keep what is specific to this device's hardware (microphone release, wake-up pilot). */
  private deviceTx(channel: number, robust: boolean): TxProfile {
    const lad = this.ladder();
    const boot = lad[this.bootstrapLevel(lad)];
    return { ...boot, channel, robust };
  }

  /** V9.4: where a frame to everyone on logical channel 0 goes: the device's validated profile when it has one. */
  private broadcastTx(): TxProfile {
    const lad = this.ladder();
    return lad[this.bootstrapLevel(lad)];
  }

  private diagConsent: { hf: boolean; audible: boolean } | null = null;

  /** V9.4: consent for ONE diagnostic run to play test frames on more perceptible bands (not stored). */
  setDiagConsent(c: { hf: boolean; audible: boolean } | null): void {
    this.diagConsent = c;
  }

  private channelPermitted(channel: number): boolean {
    const tier = channelTier(channel);
    if (tier === 'quiet') return true;
    const prefs = this.o.link?.prefs();
    return tier === 'hf' ? !!(prefs?.allowHf || this.diagConsent?.hf) : !!(prefs?.allowAudible || this.diagConsent?.audible);
  }

  private silent = false;

  /**
   * V9.4 receive-only mode: this device transmits NOTHING (no announcement, reply, confirmation,
   * acknowledgement, receipt, relay or ranging answer) while reception and decoding continue.
   * Frames already queued are dropped.
   */
  setSilent(on: boolean): void {
    if (this.silent === on) return;
    this.silent = on;
    if (on) {
      for (const t of this.txq) t.reject(new Error(SILENT_ERROR));
      this.txq = [];
      if (this.hold) { this.io.clearTimer(this.hold.timer); this.hold = null; }
    }
    this.ev(on ? 'receive-only mode on: this device transmits nothing' : 'receive-only mode off');
    this.changed();
  }

  get isSilent(): boolean {
    return this.silent;
  }

  /** V9.3: evidence that `peer` did not hear this device: use the next more robust level (bounded). */
  private raiseTx(peer: number, why: string, used = 1): void {
    const p = this.peers.get(peer >>> 0);
    if (!p) return;
    const now = this.io.now();
    if (now - (p.txRaisedAt ?? -Infinity) < TX_RAISE_MIN_MS) return;
    // `used`: the level the unheard frame actually went out at (control frames are at least 1).
    const lad = this.ladder();
    const cur = Math.max(p.txLevel ?? this.bootstrapLevel(lad), used);
    if (cur >= lad.length - 1) return;
    // V9.4: a single automatic step never enters a more perceptible tier with a V9.4 peer: that is
    // decided by a return-profile search, which the peer answers with what it actually decoded.
    if (profileTier(lad[cur + 1]) !== profileTier(lad[cur]) && (p.caps & Cap.LinkAdapt)) return;
    p.txLevel = cur + 1;
    p.txRaisedAt = now;
    this.ev(`${p.name} does not seem to hear this device (${why}): frames to it now use ${profileLabel(lad[p.txLevel])}`);
    this.changed();
  }

  /** V9.2: the last transmission failure, cleared by the next success (shown in the interface). */
  txError: { at: number; message: string } | null = null;

  /** Transmissions waiting (diagnostics). */
  get queueLength(): number {
    return this.txq.length + (this.txBusy ? 1 : 0);
  }

  // ------------------------------------------------------------------ messaging (send)

  /**
   * Send a text message. `to` = peer short id (direct, acknowledged), or `{ room }` /
   * 'all' (no acknowledgement). Resolves with the final delivery state.
   */
  async sendText(to: number | { room: number } | 'all', text: string, o: { replyTo?: number } = {}): Promise<ChatMessage> {
    const t = text.normalize('NFC');
    if (!t.trim()) throw new Error('empty message');
    const parts = fragmentText(t);
    const id = this.newId();
    const direct = typeof to === 'number';
    const room = typeof to === 'object' ? this.rooms.get(to.room) : undefined;
    if (typeof to === 'object' && !room) throw new Error('unknown room');
    const dst = direct ? (to as number) >>> 0 : BROADCAST;
    const chan = room ? room.id : 0;
    const channel = room ? room.band : 0;
    const secure = direct ? this.canEncryptTo(dst) : !!room?.key;
    const sentAt = this.io.wallClock();
    const msg: ChatMessage = { key: `${this.id}:${id}`, id, from: this.id, to: dst, chan, text: t, sentAt, at: sentAt, outgoing: true, state: 'queued', secure, replyTo: o.replyTo };
    const conv = direct ? this.directConversation(dst) : room ? this.roomConversation(room.id) : this.conversations.get(CONV_BROADCAST)!;
    conv.messages.push(msg);
    this.changed();
    const frames: AppFrame[] = [];
    for (let i = 0; i < parts.length; i++) {
      const payload = encodeText({ fi: i, fc: parts.length, sentAt: Math.floor(sentAt / 1000), replyTo: o.replyTo, chunk: parts[i] });
      frames.push(await this.build({ kind: AppKind.Text, dst, chan, id, secure, relay: direct && this.o.relay ? { ttl: RELAY_TTL, via: this.id } : undefined }, payload));
    }
    const state = await this.sendFrames(msg, frames, { dst, channel, secure, reliable: direct });
    msg.state = state;
    this.changed();
    return msg;
  }

  /**
   * V9.3: send an unconfirmed or failed direct message again, with the SAME id: a receiver that
   * already has it only acknowledges again (no duplicate appears). Never downgrades: an encrypted
   * message is resent only encrypted.
   */
  async retryMessage(key: string): Promise<MsgState> {
    const msg = [...this.conversations.values()].flatMap((c) => c.messages).find((m) => m.key === key);
    if (!msg || !msg.outgoing) throw new Error('message not found');
    if (msg.state !== 'unconfirmed' && msg.state !== 'failed') throw new Error('only unconfirmed or failed messages can be sent again');
    if (msg.to === BROADCAST || msg.chan) throw new Error('only direct messages are confirmed and can be retried');
    if (this.outgoing.has(msg.id)) throw new Error('already sending');
    if (msg.secure && !this.canEncryptTo(msg.to)) throw new Error('this message was encrypted and the device is no longer paired: it will not be sent unencrypted');
    const parts = fragmentText(msg.text);
    const frames: AppFrame[] = [];
    for (let i = 0; i < parts.length; i++) {
      const payload = encodeText({ fi: i, fc: parts.length, sentAt: Math.floor((msg.sentAt ?? this.io.wallClock()) / 1000), replyTo: msg.replyTo, chunk: parts[i] });
      frames.push(await this.build({ kind: AppKind.Text, dst: msg.to, chan: 0, id: msg.id, secure: msg.secure }, payload));
    }
    msg.state = 'queued';
    this.changed();
    this.ev(`message ${msg.id} sent again on request`);
    const state = await this.sendFrames(msg, frames, { dst: msg.to, channel: 0, secure: msg.secure, reliable: true });
    msg.state = state;
    this.changed();
    return state;
  }

  /** Reliable (acknowledged) single-frame send for games and configuration. */
  async sendReliable(kind: number, dst: number, payload: Uint8Array, o: { chan?: number; channel?: number } = {}): Promise<MsgState> {
    const secure = this.canEncryptTo(dst);
    const id = this.newId();
    const frame = await this.build({ kind, dst: dst >>> 0, chan: o.chan ?? 0, id, secure }, payload);
    return this.sendFrames(null, [frame], { dst: dst >>> 0, channel: o.channel ?? 0, secure, reliable: true });
  }

  private sendFrames(msg: ChatMessage | null, frames: AppFrame[], o: { dst: number; channel: number; secure: boolean; reliable: boolean }): Promise<MsgState> {
    return new Promise((resolve) => {
      const g: Outgoing = { msg, frames, full: (1 << frames.length) - 1, acked: 0, attempt: 0, timer: null, channel: o.channel, secure: o.secure, dst: o.dst, done: false, resolve };
      const id = frames[0].id;
      if (o.reliable) this.outgoing.set(id, g);
      const transmitMissing = async () => {
        if (g.done) return;
        if (msg) { msg.state = 'transmitting'; this.changed(); }
        // V9.3: a directed frame goes out at the level this peer last needed; each retry is one level
        // more robust (a lost frame or a lost acknowledgement both point to a weak link).
        const tx: TxProfile & { level: number } = o.reliable && o.channel === 0 ? this.txFor(o.dst, g.attempt) : { ...this.deviceTx(o.channel, false), level: 0 };
        g.level = tx.level;
        const missing = frames.map((_, i) => i).filter((i) => !(g.acked & (1 << i)));
        const relayedAck = !!frames[0].relay;
        // V9.4: the real air time of the acknowledgement at the longest wake-up pilot the peer may use, plus its hardware turnaround.
        const ackAirMs = appAirtimeMs({ kind: AppKind.Ack, secure: frames[0].secure, src: frames[0].dst, dst: this.id, chan: frames[0].chan, id: 0, payload: new Uint8Array(5 + (frames[0].secure ? AEAD_NONCE + AEAD_TAG : 0)) }, { robust: true, leadMs: APP_LEAD_MAX_MS });
        const window = TURNAROUND_MS + ACK_JITTER_MS + ackAirMs + RESPONSE_GUARD_MS + HW_TURNAROUND_MS + (frames.length > 1 ? PARTIAL_ACK_DELAY_MS - TURNAROUND_MS : 0);
        try {
          for (const i of missing) {
            if (g.done) return;
            const last = i === missing[missing.length - 1];
            await this.enqueue(frames[i], msg ? PRIO.text : PRIO.game, tx.channel, { ...this.px(tx), ...(o.reliable && last && !relayedAck ? { awaitMs: window, awaitKey: `ack:${id}` } : {}) });
          }
        } catch (e) {
          this.ev(`transmit failed: ${(e as Error).message}`);
          return finish('failed');
        }
        if (!o.reliable) return finish('sent');
        if (g.done) return;
        if (msg && msg.state === 'transmitting') { msg.state = 'sent'; this.changed(); }
        // Wait for the acknowledgement: turnaround + jitter + its air time + margin; with relaying
        // allowed, two more hops (relay hold-off + forwarded air time, there and back).
        const relayed = !!frames[0].relay;
        // The acknowledgement's own air time: an encrypted ACK carries 28 more bytes (nonce + tag).
        const ackAir = appAirtimeMs({ kind: AppKind.Ack, secure: frames[0].secure, src: frames[0].dst, dst: this.id, chan: frames[0].chan, id: 0, payload: new Uint8Array(5 + (frames[0].secure ? AEAD_NONCE + AEAD_TAG : 0)) }, { robust: true, leadMs: APP_LEAD_MAX_MS });
        const wait = TURNAROUND_MS + ACK_JITTER_MS + ackAir + 600 + HW_TURNAROUND_MS + (relayed ? 2 * (RELAY_HOLD_MAX_MS + appAirtimeMs(frames[frames.length - 1])) : 0);
        g.timer = this.io.setTimer(wait + Math.floor(this.io.random() * RETRY_JITTER_MS * (g.attempt + 1)), () => {
          g.timer = null;
          if (g.done) return;
          if (g.attempt >= MAX_RETRIES) return finish('unconfirmed');
          g.attempt++;
          this.ev(`no acknowledgement for message ${id}: retry ${g.attempt}/${MAX_RETRIES}`);
          void transmitMissing();
        });
      };
      const finish = (state: MsgState) => {
        if (g.done) return;
        g.done = true;
        if (g.timer !== null) this.io.clearTimer(g.timer);
        g.timer = null;
        this.outgoing.delete(id);
        if (msg) msg.state = state;
        this.changed();
        resolve(state);
      };
      (g as Outgoing & { retransmit?: () => void; finish?: (s: MsgState) => void }).retransmit = () => void transmitMissing();
      (g as Outgoing & { finish?: (s: MsgState) => void }).finish = finish;
      void transmitMissing();
    });
  }

  private onAck(f: AppFrame, plain: Uint8Array, secure: boolean): void {
    const a = decodeAck(plain);
    if (!a) return void this.stats.malformed++;
    const g = this.outgoing.get(a.acked) as (Outgoing & { retransmit?: () => void; finish?: (s: MsgState) => void }) | undefined;
    if (!g || g.done) return;
    if (f.src !== g.dst) return this.ev(`acknowledgement for ${a.acked} from an unexpected device ignored`);
    // An encrypted message is confirmed only by an authenticated acknowledgement.
    if (g.secure && !secure) return this.ev(`unauthenticated acknowledgement for encrypted message ${a.acked} ignored`);
    if (!f.relay) this.markHearsUs(f.src, 'it acknowledged a message');
    this.release(`ack:${a.acked}`);
    // V9.3: the level that got through is what this peer needs from now on.
    const pp = this.peers.get(f.src);
    if (pp && !f.relay && g.level !== undefined && g.level > (pp.txLevel ?? 0)) pp.txLevel = g.level;
    g.acked |= a.bitmap & g.full;
    if (g.acked === g.full) return g.finish?.('delivered');
    // Partial: resend only what is missing (counts as a retry).
    if (g.timer !== null) { this.io.clearTimer(g.timer); g.timer = null; }
    if (g.attempt >= MAX_RETRIES) return g.finish?.('unconfirmed');
    g.attempt++;
    this.ev(`partial acknowledgement for ${a.acked}: resending ${g.frames.length - popcount(g.acked)} fragment(s)`);
    g.retransmit?.();
  }

  // ------------------------------------------------------------------ messaging (receive)

  private onText(f: AppFrame, plain: Uint8Array, secure: boolean, snrDb?: number): void {
    const t = decodeText(plain);
    if (!t) return void this.stats.malformed++;
    const key = `${f.src}:${f.id}`;
    const forMe = f.dst === this.id;
    // No downgrade: with encryption on, a direct message claiming to come from a paired device
    // must be authenticated. A plain one could be forged by anyone in range; it is dropped.
    if (forMe && !secure && this.canEncryptTo(f.src)) {
      this.stats.authFailures++;
      this.ev(`unencrypted message claiming to be from paired device ${this.peerName(f.src)} dropped`);
      return;
    }
    const done = this.completed.get(key);
    if (done) {
      this.stats.duplicates++;
      // V9.3: the sender repeated a message this device acknowledged: it did not hear the acknowledgement.
      if (forMe && !f.relay) this.raiseTx(f.src, 'it repeated a message this device acknowledged');
      if (forMe && this.io.now() - done.lastAck > 1000) {
        done.lastAck = this.io.now();
        void this.sendAck(f.src, f.id, done.bitmap, done.secure, f.chan);
      }
      return;
    }
    let r = this.reasm.get(key);
    if (!r) {
      if (this.reasm.size > 32) return this.ev('too many incomplete messages: fragment dropped');
      r = { fc: t.fc, frags: new Array(t.fc).fill(null), bitmap: 0, secure, relayed: !!f.relay, first: this.io.now(), timer: null, chan: f.chan };
      this.reasm.set(key, r);
    }
    if (t.fc !== r.fc || secure !== r.secure) return void this.stats.malformed++;
    if (snrDb !== undefined) r.snrDb = snrDb;
    if (t.fi === 0) { r.sentAt = (t.sentAt ?? 0) * 1000 || undefined; r.replyTo = t.replyTo; }
    if (!r.frags[t.fi]) { r.frags[t.fi] = t.chunk; r.bitmap |= 1 << t.fi; }
    else this.stats.duplicates++;
    if (r.timer !== null) { this.io.clearTimer(r.timer); r.timer = null; }
    const full = (1 << r.fc) - 1;
    if (r.bitmap === full) {
      this.reasm.delete(key);
      const bytes = concat(r.frags as Uint8Array[]);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return void this.stats.malformed++;
      }
      this.completed.set(key, { bitmap: full, secure, lastAck: this.io.now(), chan: f.chan });
      if (this.completed.size > 512) this.completed.delete(this.completed.keys().next().value as string);
      const msg: ChatMessage = { key, id: f.id, from: f.src, to: f.dst, chan: f.chan, text, sentAt: r.sentAt, at: this.io.wallClock(), outgoing: false, state: 'received', secure, replyTo: r.replyTo, relayed: r.relayed, snrDb: r.snrDb };
      const conv = f.chan ? this.roomConversation(f.chan) : forMe ? this.directConversation(f.src) : this.conversations.get(CONV_BROADCAST)!;
      conv.messages.push(msg);
      if (conv.messages.length > 500) conv.messages.splice(0, conv.messages.length - 500);
      conv.unread++;
      this.touchPeer(f.src, snrDb, !f.relay);
      this.ev(`message ${f.id} from ${this.peerName(f.src)} (${text.length} characters${secure ? ', encrypted' : ''})`);
      this.changed();
      if (forMe) {
        const d = TURNAROUND_MS + Math.floor(this.io.random() * ACK_JITTER_MS);
        this.io.setTimer(d, () => void this.sendAck(f.src, f.id, full, secure, f.chan, !!f.relay));
      }
      return;
    }
    // Incomplete: if nothing more arrives, tell the sender what is missing.
    if (forMe) {
      r.timer = this.io.setTimer(PARTIAL_ACK_DELAY_MS, () => {
        const rr = this.reasm.get(key);
        if (!rr) return;
        rr.timer = null;
        void this.sendAck(f.src, f.id, rr.bitmap, rr.secure, f.chan, rr.relayed);
      });
    }
  }

  private async sendAck(to: number, acked: number, bitmap: number, secure: boolean, chan: number, viaRelay = false): Promise<void> {
    try {
      const frame = await this.build({ kind: AppKind.Ack, dst: to, chan, id: this.newId(), secure: secure && !!this.keyFor(to), relay: viaRelay && this.o.relay ? { ttl: RELAY_TTL, via: this.id } : undefined }, encodeAck({ acked, bitmap }));
      const roomBand = chan ? (this.rooms.get(chan)?.band ?? 0) : null;
      const tx: TxProfile = roomBand !== null ? this.deviceTx(roomBand, true) : this.txFor(to, 1);
      await this.enqueue(frame, PRIO.ack, tx.channel, this.px(tx));
    } catch (e) {
      this.ev(`acknowledgement not sent: ${(e as Error).message}`);
    }
  }

  /** Mark a conversation read; sends READ receipts when enabled (direct conversations only). */
  markRead(key: string): void {
    const c = this.conversations.get(key);
    if (!c) return;
    const unread = c.messages.filter((m) => !m.outgoing && !m.read);
    for (const m of unread) m.read = true;
    c.unread = 0;
    this.changed();
    if (this.o.readReceipts && c.kind === 'direct' && c.peer && unread.length) {
      const peer = c.peer;
      void this.build({ kind: AppKind.Read, dst: peer, chan: 0, id: this.newId(), secure: this.canEncryptTo(peer) }, encodeRead(unread.map((m) => m.id)))
        .then((f) => { const tx = this.txFor(peer); return this.enqueue(f, PRIO.text, tx.channel, this.px(tx)); }).catch(() => undefined);
    }
  }

  deleteMessage(convKey: string, msgKey: string): void {
    const c = this.conversations.get(convKey);
    if (!c) return;
    c.messages = c.messages.filter((m) => m.key !== msgKey);
    this.changed();
  }

  clearConversation(convKey: string): void {
    const c = this.conversations.get(convKey);
    if (!c) return;
    c.messages = [];
    c.unread = 0;
    this.changed();
  }

  /** Local-only entry (e.g. "File sent: report.pdf") in a conversation. */
  addNote(convKey: string, note: string, outgoing: boolean): void {
    const c = this.conversations.get(convKey);
    if (!c) return;
    const now = this.io.wallClock();
    c.messages.push({ key: `note:${now}:${Math.random()}`, id: 0, from: outgoing ? this.id : 0, to: 0, chan: 0, text: '', at: now, outgoing, state: outgoing ? 'sent' : 'received', secure: false, note });
    this.changed();
  }

  // ------------------------------------------------------------------ presence

  private touchPeer(id: number, snrDb?: number, direct = true): Peer {
    let p = this.peers.get(id);
    const now = this.io.now();
    if (!p) {
      p = { id, name: this.peerName(id), caps: 0, deviceId: null, firstSeen: now, lastSeen: now, snrDb: null, direct };
      this.peers.set(id, p);
      // V9.4: start from the return profile this peer decoded last time (not a proof for this session).
      const rec = this.linkRecords()[linkKey(id)];
      if (rec && this.io.wallClock() - rec.provenAt < PEER_LINK_MAX_AGE_MS && profilePermitted(rec.tx, this.o.link!.prefs())) {
        const i = ladderIndex(this.ladder(), rec.tx);
        if (i >= 0) { p.txLevel = i; this.ev(`stored return profile for ${rec.name ?? p.name}: ${profileLabel(rec.tx)}`); }
      }
    }
    p.lastSeen = now;
    if (direct) p.direct = true;
    if (snrDb !== undefined && direct) p.snrDb = snrDb;
    return p;
  }

  private caps(): number {
    return Cap.Messaging | Cap.Games | Cap.Receipts | Cap.LinkCheck | Cap.LinkAdapt | (this.o.keyFor ? Cap.Secure : 0) | (this.io.armRanging ? Cap.Ranging : 0) | (this.o.relay ? Cap.Relay : 0);
  }

  private wait(ms: number): Promise<void> {
    return new Promise((r) => this.io.setTimer(ms, () => r()));
  }

  private async sendHello(op: number, dst: number, o: { level?: number; awaitMs?: number } = {}): Promise<void> {
    const f = await this.build({ kind: AppKind.Hello, dst, chan: 0, id: this.newId() }, encodeHello({ op, caps: this.caps(), name: this.name, deviceId: this.o.deviceId ?? null }));
    this.stats.hellosOut++;
    const lad = this.ladder();
    const tx: TxProfile = dst === BROADCAST ? lad[Math.min(lad.length - 1, o.level ?? 0)] : this.txFor(dst, Math.max(1, o.level ?? 0));
    await this.enqueue(f, PRIO.hello, tx.channel, { ...this.px(tx), ...(o.awaitMs ? { awaitMs: o.awaitMs, awaitKey: `hello:${dst}` } : {}) });
  }

  /**
   * V9.3: air time of one HELLO (response windows). V9.4: the longest HELLO the answering device
   * can send (24-byte name, device id, 300 ms wake-up pilot) plus its hardware turnaround: the
   * window is built from what the answer really takes, not from this device's own HELLO.
   */
  private helloAirMs(): number {
    return appAirtimeMs({ kind: AppKind.Hello, secure: false, src: this.id, dst: 1, chan: 0, id: 0, payload: encodeHello({ op: 0, caps: this.caps(), name: 'x'.repeat(24), deviceId: new Uint8Array(8) }) }, { robust: true, leadMs: APP_LEAD_MAX_MS }) + HW_TURNAROUND_MS;
  }

  /** V9.4: wait up to `ms`, ending early once `done()` holds (checked every 200 ms). */
  private async waitUntil(ms: number, done: () => boolean): Promise<void> {
    const end = this.io.now() + ms;
    while (!done() && !this.disposed) {
      const left = end - this.io.now();
      if (left <= 0) return;
      await this.wait(Math.min(200, left));
    }
  }

  /** Peers with proof that they heard us since `t`. */
  private answeredSince(t: number): number[] {
    return [...this.peers.values()].filter((p) => (p.hearsUsAt ?? -Infinity) >= t).map((p) => p.id);
  }

  /**
   * Announce this device (explicit user action; never periodic). Discoverable devices in range
   * reply after a random 0.3–1.8 s. If nobody answered, announce ONCE more after a random
   * 0.3–1.2 s back-off: two devices announcing at the same moment cannot hear each other
   * (half duplex), and the random back-off separates them. Resolves with the devices that
   * answered this device (each answer proves the link works in both directions).
   */
  async announce(): Promise<{ answered: number[]; attempts: number }> {
    const t0 = this.io.now();
    let attempts = 0;
    // V9.4: the first announcement uses the profile validated for this device when there is one
    // (otherwise the main band); the repeat uses 17.5–19 kHz robust, or the main band if that was first.
    const first = this.bootstrapLevel(this.ladder());
    const levels = first === 2 ? [2, 1] : [first, 2];
    while (attempts < ANNOUNCE_ATTEMPTS) {
      attempts++;
      this.ev(attempts === 1 ? 'announced this device' : 'nobody answered: announced again after a random back-off');
      // V9.3: the repeat uses the most robust level (17.5–19 kHz): a weak speaker may only get that through.
      await this.sendHello(HelloOp.Announce, BROADCAST, { level: levels[attempts - 1], awaitMs: HELLO_REPLY_MIN_MS + HELLO_REPLY_SPREAD_MS + this.helloAirMs() + RESPONSE_GUARD_MS });
      await this.wait(ANNOUNCE_WINDOW_MS);
      if (this.answeredSince(t0).length || this.disposed) break;
      if (attempts < ANNOUNCE_ATTEMPTS) await this.wait(300 + Math.floor(this.io.random() * 900));
    }
    const answered = this.answeredSince(t0);
    this.ev(answered.length ? `${answered.length} device(s) answered the announcement` : `no device answered (${attempts} announcement(s))`);
    return { answered, attempts };
  }

  /** V9.2 diagnostic ladder: test frames received (newest last). */
  readonly probes: Array<{ from: number; seq: number; at: number; snrDb: number | null; intact: boolean }> = [];
  private probeSeq = 0;

  /** V9.2: send one known test frame (broadcast, most robust mode). Resolves after it was played. */
  async sendProbe(): Promise<number> {
    const seq = ++this.probeSeq & 0xffff;
    const f = await this.build({ kind: AppKind.Probe, dst: BROADCAST, chan: 0, id: this.newId() }, encodeProbe(seq));
    this.ev(`test frame #${seq} sent`);
    await this.enqueue(f, PRIO.hello, 0, { robust: true });
    return seq;
  }

  // ------------------------------------------------------------------ V9.4 diagnostics

  /** Diagnostic frames decoded by this device (newest last). */
  readonly diagRx: DiagRx[] = [];

  /**
   * Send one frame of a transmit test on an explicit profile (to everyone: no return link is
   * needed to read the result on the other device). More perceptible bands need setDiagConsent or
   * the stored permission. Resolves when it was played.
   */
  async sendDiag(d: Omit<DiagFrame, 'profile'>, profile: TxProfile, o: { path?: 'platform' | 'direct' } = {}): Promise<void> {
    const f = await this.build({ kind: AppKind.Diag, dst: BROADCAST, chan: 0, id: this.newId() }, encodeDiag({ ...d, profile: encodeProfile(profile) }));
    await this.enqueue(f, PRIO.hello, profile.channel, { robust: profile.robust, micRelease: profile.micRelease, leadMs: profile.leadMs, path: o.path ?? (profile.direct ? 'direct' : undefined) });
  }

  // ------------------------------------------------------------------ V9.4 return-profile search

  private records: Record<string, PeerLinkRecord> | null = null;
  private searching = new Map<number, Promise<ReturnSearchResult>>();
  private searchWait = new Map<string, (m: Extract<LinkMsg, { op: 2 }>) => void>();
  private lastSearch = new Map<number, { at: number; group: number }>();
  private searchSeq = 0;
  private offers = new Map<number, { seq: number; heard: Map<number, number>; timer: number | null; reported: boolean }>();
  private linkAcked = new Set<string>();
  /** Ends the wait for a report early (the peer checked again: it heard none of the offers). */
  private searchAbort = new Map<number, () => void>();

  /** The user allowed a profile the peer reported (the consent itself is stored by the caller first). */
  acceptSuggested(peer: number): boolean {
    const p = this.peers.get(peer >>> 0);
    if (!p?.suggested) return false;
    return this.applyReturnProfile(peer >>> 0, p.suggested, 'diagnostic');
  }

  private linkRecords(): Record<string, PeerLinkRecord> {
    if (!this.o.link?.store) return {};
    this.records ??= this.o.link.store.load();
    return this.records;
  }

  /** The stored return profile for a peer (null: none). */
  storedLink(peer: number): PeerLinkRecord | null {
    return this.linkRecords()[linkKey(peer)] ?? null;
  }

  private saveLink(p: Peer, tx: TxProfile, source: PeerLinkRecord['source']): void {
    const store = this.o.link?.store;
    if (!store) return;
    const all = this.linkRecords();
    all[linkKey(p.id)] = { tx, provenAt: this.io.wallClock(), source, name: p.name, ...(p.rxChannel !== undefined ? { rxChannel: p.rxChannel } : {}), ...(p.snrDb != null ? { rxSnrDb: Math.round(p.snrDb) } : {}) };
    const keys = Object.keys(all);
    if (keys.length > 64) for (const k of keys.sort((a, b) => all[a].provenAt - all[b].provenAt).slice(0, keys.length - 64)) delete all[k];
    store.save(all);
  }

  /**
   * The peer decoded frames sent with `prof`: use it for this peer from now on and remember it.
   * Returns false (and changes nothing) when this device may not use the profile: a more
   * perceptible band needs the user's consent here, whatever the other device reports.
   */
  private applyReturnProfile(peer: number, prof: TxProfile, source: PeerLinkRecord['source'], snrDb?: number): boolean {
    const p = this.peers.get(peer);
    if (!p) return false;
    const prefs = this.o.link?.prefs() ?? { ...DEFAULT_LINK_PREFS, micRelease: 'never' as const };
    if (!profilePermitted(prof, prefs)) {
      p.suggested = prof;
      p.returnSearch = { state: 'failed', at: this.io.now(), tried: p.returnSearch?.tried ?? 0, detail: `${p.name} decoded this device with “${profileLabel(prof)}”, which is not enabled here` };
      this.ev(`${p.name} reports it decodes this device with ${profileLabel(prof)}: not enabled on this device, nothing changed`);
      this.changed();
      return false;
    }
    this.o.link?.adopt?.(prof, source, peer);
    const lad = this.ladder();
    let i = ladderIndex(lad, prof);
    if (i < 0) i = lad.findIndex((x) => x.channel === prof.channel && x.robust === prof.robust && !!x.micRelease === !!prof.micRelease);
    if (i < 0) i = lad.findIndex((x) => x.channel === prof.channel && x.robust === prof.robust);
    if (i < 0) return false;
    p.txLevel = i;
    p.txProven = i;
    p.suggested = null;
    p.returnSearch = { state: 'found', at: this.io.now(), tried: p.returnSearch?.tried ?? 0, detail: profileLabel(lad[i]) };
    this.saveLink(p, lad[i], source);
    this.ev(`return profile for ${p.name} validated (${source}${snrDb !== undefined ? `, SNR ${snrDb} dB there` : ''}): ${profileLabel(lad[i])}`);
    this.changed();
    return true;
  }

  /** The user chose a profile for this peer by hand (Developer Mode). */
  setReturnProfile(peer: number, prof: TxProfile): boolean {
    return this.applyReturnProfile(peer >>> 0, prof, 'manual');
  }

  /**
   * Find a profile on which `peer` can decode THIS device. Sends each candidate once, back to back
   * (a "train" of short LINK offers, quiet candidates first); the peer stays silent for the train,
   * then reports which offers it decoded. A more perceptible tier is tried only after the quieter
   * one got no report, and only where the user allowed it. Bounded: every candidate once.
   *   solicited  answer to a repeated connection check: one tier, fitted into the checker's window.
   *   auto       started by the node itself (rate-limited; only candidates not tried yet).
   */
  findReturnProfile(peer: number, o: { reason?: string; solicited?: boolean; auto?: boolean; candidates?: TxProfile[] } = {}): Promise<ReturnSearchResult> {
    peer >>>= 0;
    const running = this.searching.get(peer);
    if (running) return running;
    const run = this.runSearch(peer, o).finally(() => this.searching.delete(peer));
    this.searching.set(peer, run);
    return run;
  }

  private async runSearch(peer: number, o: { reason?: string; solicited?: boolean; auto?: boolean; candidates?: TxProfile[] }): Promise<ReturnSearchResult> {
    const p = this.peers.get(peer);
    if (!p) return { ok: false, tried: [], reason: 'This device has not heard that device.' };
    if (!(p.caps & Cap.LinkAdapt)) return { ok: false, tried: [], reason: `${p.name} runs a version without return-profile search: update it to V9.4.` };
    const now = this.io.now();
    const last = this.lastSearch.get(peer);
    if (o.auto && last && now - last.at < SEARCH_MIN_INTERVAL_MS) return { ok: false, tried: [], reason: 'searched recently' };
    const lad = this.ladder();
    // Control frames are sent robust: entry 0 (automatic mode) is never a candidate. An automatic
    // search offers only what this peer has not been sent yet.
    const all = o.candidates ?? lad.filter((_, i) => i >= 1 && (!o.auto || i > (p.txLevel ?? 0)));
    const groups = (['quiet', 'hf', 'audible'] as const).map((t) => all.filter((x) => profileTier(x) === t && this.channelPermitted(x.channel))).filter((g) => g.length);
    if (!groups.length) {
      if (!o.auto) return { ok: false, tried: [], reason: 'No candidate profile is available.' };
      p.returnSearch = { state: 'failed', at: now, tried: 0, detail: 'every permitted profile was already tried' };
      this.lastSearch.set(peer, { at: now, group: 0 });
      this.changed();
      return { ok: false, tried: [], reason: 'every permitted profile was already tried' };
    }
    const next = last && now - last.at < 20_000 ? (last.group + 1) % groups.length : 0;
    const order = o.solicited ? [groups[next]] : groups;
    p.returnSearch = { state: 'searching', at: now, tried: 0 };
    this.ev(`searching for a return profile ${p.name} can decode${o.reason ? ` (${o.reason})` : ''}`);
    this.changed();
    const tried: TxProfile[] = [];
    for (const g of order) {
      if (this.disposed || this.silent) break;
      let res: { sent: TxProfile[]; report: Extract<LinkMsg, { op: 2 }> | null };
      try {
        res = await this.offerTrain(peer, g, o.solicited ? TRAIN_WINDOW_MS : undefined);
      } catch (e) {
        this.ev(`return-profile search stopped: ${(e as Error).message}`);
        break;
      }
      tried.push(...res.sent);
      this.lastSearch.set(peer, { at: this.io.now(), group: groups.indexOf(g) });
      p.returnSearch = { state: 'searching', at: this.io.now(), tried: tried.length };
      if (res.report) {
        const prof = res.sent[res.report.bestK];
        if (prof && this.applyReturnProfile(peer, prof, 'exchange', res.report.snrDb)) {
          this.markHearsUs(peer, 'it reported which of this device\'s profiles it decoded');
          this.introduce(peer);
          return { ok: true, profile: prof, snrDb: res.report.snrDb, tried };
        }
      }
    }
    if ((p.hearsUsAt ?? -Infinity) >= now) {
      // The link was proven another way while the search ran (an answer was confirmed after all).
      p.returnSearch = undefined;
      this.changed();
      return { ok: false, tried, reason: 'The link was confirmed while the search ran.' };
    }
    p.returnSearch = { state: 'failed', at: this.io.now(), tried: tried.length, detail: `${p.name} reported none of ${tried.length} profile${tried.length === 1 ? '' : 's'}` };
    this.ev(`no return profile found for ${p.name}: it reported none of ${tried.length} candidate(s)`);
    this.changed();
    return { ok: false, tried, reason: tried.length ? `${p.name} decoded none of the ${tried.length} profile${tried.length === 1 ? '' : 's'} this device may use.` : 'Nothing could be sent.' };
  }

  /** Send one train of offers and wait for its report. `fitMs`: keep the whole train within this. */
  private async offerTrain(peer: number, profiles: TxProfile[], fitMs?: number): Promise<{ sent: TxProfile[]; report: Extract<LinkMsg, { op: 2 }> | null }> {
    const seq = (this.searchSeq = (this.searchSeq + 1) & 255);
    const template = (k: number, n: number, remainingMs: number, pr: TxProfile) => this.build({ kind: AppKind.Link, dst: peer, chan: 0, id: this.newId() }, encodeLink({ op: LinkOp.Offer, seq, k, n, remainingMs, profile: encodeProfile(pr) }));
    const probe = await template(0, 1, 0, profiles[0]);
    const airOf = (pr: TxProfile) => appAirtimeMs(probe, { channel: pr.channel, robust: true, leadMs: pr.leadMs }) + (pr.micRelease ? MIC_RELEASE_OVERHEAD_MS : 0);
    let list = profiles.slice(0, 16);
    if (fitMs !== undefined) {
      let total = 0;
      const fit: TxProfile[] = [];
      for (const pr of list) { total += airOf(pr); if (total > fitMs - REPORT_TURNAROUND_MS && fit.length) break; fit.push(pr); }
      list = fit;
    }
    const n = list.length;
    const key = `${peer}:${seq}`;
    let got: Extract<LinkMsg, { op: 2 }> | null = null;
    let wake: (() => void) | null = null;
    this.searchWait.set(key, (m) => { got = m; wake?.(); });
    try {
      // The train is ONE unit on the air: every offer is built first and queued together ahead of
      // everything else, so that no other frame of this device (an answer, an acknowledgement) can
      // play between two offers. The receiver's silence and its report are timed from `remainingMs`,
      // which is only true for offers sent back to back.
      const frames: AppFrame[] = [];
      for (let k = 0; k < n; k++) frames.push(await template(k, n, list.slice(k + 1).reduce((a, pr) => a + airOf(pr), 0), list[k]));
      const sent = await Promise.allSettled(frames.map((f, k) => this.enqueue(f, PRIO.train, list[k].channel, { ...this.px(list[k]), robust: true, noLbt: k > 0, ...(k === n - 1 ? { awaitMs: REPORT_WINDOW_MS, awaitKey: `link:${peer}` } : {}) })));
      const failed = sent.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
      if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
      this.ev(`sent ${n} return-profile offer(s) to ${this.peerName(peer)}`);
      if (!got) {
        await new Promise<void>((resolve) => {
          const timer = this.io.setTimer(REPORT_WINDOW_MS + 300, () => resolve());
          wake = () => { this.io.clearTimer(timer); resolve(); };
          this.searchAbort.set(peer, wake);
        });
      }
    } finally {
      this.searchWait.delete(key);
      this.searchAbort.delete(peer);
    }
    return { sent: list, report: got };
  }

  /**
   * Tell `peer` which of ITS profiles a diagnostic on this device decoded (the result of a transmit
   * test, sent on this device's own working direction). The peer applies it only if its user has
   * allowed that profile, and acknowledges WITH it: "delivered" therefore means the return
   * direction now works.
   */
  async sendLinkResult(peer: number, profile: TxProfile, snrDb: number): Promise<MsgState> {
    peer >>>= 0;
    const secure = this.canEncryptTo(peer);
    const frame = await this.build({ kind: AppKind.Link, dst: peer, chan: 0, id: this.newId(), secure }, encodeLink({ op: LinkOp.Set, profile: encodeProfile(profile), snrDb, rxMask: this.o.link?.rxMask?.() ?? 0x0f }));
    this.ev(`sending the diagnostic result to ${this.peerName(peer)}: it was decoded with ${profileLabel(profile)}`);
    return this.sendFrames(null, [frame], { dst: peer, channel: 0, secure, reliable: true });
  }

  private onLink(f: AppFrame, plain: Uint8Array, secure: boolean, meta: RxMeta): void {
    const m = decodeLink(plain);
    if (!m) return void this.stats.malformed++;
    if (f.dst !== this.id || f.relay) return;
    if (m.op === LinkOp.Offer) {
      const p = this.touchPeer(f.src, meta.snrDb, true);
      p.caps |= Cap.LinkAdapt | Cap.LinkCheck;
      // An offer addressed to this device: the peer heard this device, and this device now hears it.
      this.markHearsUs(f.src, 'it sent its return-profile candidates to this device');
      let s = this.offers.get(f.src);
      if (!s || s.seq !== m.seq) {
        if (s?.timer != null) this.io.clearTimer(s.timer);
        s = { seq: m.seq, heard: new Map(), timer: null, reported: false };
        this.offers.set(f.src, s);
      }
      if (s.reported) return;
      s.heard.set(m.k, meta.snrDb ?? 0);
      this.ev(`return-profile offer ${m.k + 1} of ${m.n} from ${p.name} decoded${meta.band ? ` on ${meta.band}` : ''} (${profileLabel(decodeProfile(m.profile))})`);
      if (s.timer !== null) this.io.clearTimer(s.timer);
      // Stay silent until its train has ended, then report once.
      const waitMs = m.remainingMs + REPORT_TURNAROUND_MS;
      const state = s;
      this.holdFor(`offer:${f.src}`, Math.min(waitMs, MAX_RESPONSE_WINDOW_MS));
      state.timer = this.io.setTimer(waitMs, () => {
        state.timer = null;
        state.reported = true;
        this.release(`offer:${f.src}`);
        void this.sendReport(f.src, state);
      });
      return;
    }
    // Report and Set change how this device transmits: from a paired device they must be authenticated.
    if (!secure && this.canEncryptTo(f.src)) {
      this.stats.authFailures++;
      this.ev(`unauthenticated link message claiming to be from paired device ${this.peerName(f.src)} dropped`);
      return;
    }
    if (m.op === LinkOp.Report) {
      this.release(`link:${f.src}`);
      const w = this.searchWait.get(`${f.src}:${m.seq}`);
      if (!w) return this.ev(`late or unexpected link report from ${this.peerName(f.src)} ignored`);
      w(m);
      return;
    }
    // Set: the result of a transmit test on the other device.
    const p = this.touchPeer(f.src, meta.snrDb, true);
    p.caps |= Cap.LinkAdapt | Cap.LinkCheck;
    const prof = decodeProfile(m.profile);
    if (this.applyReturnProfile(f.src, prof, 'diagnostic', m.snrDb)) {
      // Acknowledge WITH the new profile: the sender's "delivered" is then proof it works.
      this.linkAcked.add(`${f.src}:${f.id}:${f.kind}`);
      void this.sendAck(f.src, f.id, 1, secure, 0);
      this.introduce(f.src);
    }
  }

  /**
   * A return profile was just validated for `peer`, which may know this device only from offers or
   * test frames (no name, no capabilities). One answer on the validated profile introduces this
   * device; the peer's confirmation is a second, independent proof of the profile.
   */
  private introduce(peer: number): void {
    void this.sendHello(HelloOp.Reply, peer, { awaitMs: CHECK_TURNAROUND_MS + this.helloAirMs() + RESPONSE_GUARD_MS }).catch(() => undefined);
  }

  private async sendReport(to: number, s: { seq: number; heard: Map<number, number> }): Promise<void> {
    const entries = [...s.heard.entries()].sort((a, b) => a[0] - b[0]);
    if (!entries.length) return;
    const max = Math.max(...entries.map((e) => e[1]));
    // The earliest (least intrusive) offer that was decoded with a usable margin.
    const best = entries.find(([, snr]) => snr >= Math.min(10, max - 8)) ?? entries[0];
    const heardMask = entries.reduce((a, [k]) => a | (1 << k), 0);
    try {
      const frame = await this.build({ kind: AppKind.Link, dst: to, chan: 0, id: this.newId(), secure: this.canEncryptTo(to) }, encodeLink({ op: LinkOp.Report, seq: s.seq, heardMask, bestK: best[0], snrDb: best[1], rxMask: this.o.link?.rxMask?.() ?? 0x0f }));
      const tx = this.txFor(to, 1);
      await this.enqueue(frame, PRIO.ack, tx.channel, this.px(tx));
      this.ev(`reported to ${this.peerName(to)}: decoded ${entries.length} of its offers, best number ${best[0] + 1}`);
    } catch (e) {
      this.ev(`link report not sent: ${(e as Error).message}`);
    }
  }

  /** V9.2: record proof that `src` hears this device. */
  private markHearsUs(src: number, why: string): void {
    // The proof itself was heard directly from `src`: it is a heard device.
    const p = this.touchPeer(src, undefined, true);
    const first = !p.hearsUsAt || this.io.now() - p.hearsUsAt > LINK_FRESH_MS;
    p.hearsUsAt = this.io.now();
    p.txProven = p.txLevel ?? 0;
    // V9.4: a proof on a profile other than the main band is remembered for this peer (the next
    // session starts from it). The device-wide validated profile changes only through a search or
    // a diagnostic: one confirmed answer may owe its predecessor's loss to a collision.
    if (this.o.link?.store && p.txProven >= 2) {
      const prof = this.ladder()[p.txProven];
      if (prof && !sameProfile(this.storedLink(src)?.tx ?? null, prof)) this.saveLink(p, prof, 'exchange');
    }
    this.release(`hello:${src}`);
    if (first) this.ev(`two-way link with ${p.name} confirmed (${why})`);
    this.changed();
  }

  /** V9.2: what this device can honestly say about the link with a peer. */
  linkState(id: number): LinkState {
    const p = this.peers.get(id);
    const now = this.io.now();
    if (!p) return { state: 'unavailable', label: 'Unavailable', detail: 'Not heard by this device.' };
    if (p.check?.state === 'checking') return { state: 'checking', label: 'Connecting…', detail: 'Asking the device to answer this device (up to 3 tries, each more robust).' };
    if (now - p.lastSeen > LINK_FRESH_MS) return { state: 'expired', label: 'Expired', detail: `Not heard for ${Math.round((now - p.lastSeen) / 60_000)} min: it may have left or stopped listening.` };
    // V9.4: the most recent evidence decides. A connection check or a return-profile search that
    // failed AFTER the last proof means the return direction is not working now.
    const proof = p.hearsUsAt ?? -Infinity;
    const checkFailed = p.check?.state === 'no-answer' && now - p.check.at < LINK_FRESH_MS && p.check.at > proof;
    const searched = p.returnSearch?.state === 'failed' && now - p.returnSearch.at < LINK_FRESH_MS && p.returnSearch.at > proof;
    if (now - proof < LINK_FRESH_MS && !checkFailed && !searched) return { state: 'connected', label: 'Connected', detail: 'Two-way: this device hears it, and it answered this device.' };
    if (checkFailed) {
      return {
        state: 'one-way', label: 'One-way: return link unavailable',
        detail: !(p.caps & Cap.LinkCheck)
          ? 'This device hears it, but it did not answer the announcement. It runs an older version (V9.2 needed for a full check) or does not answer announcements.'
          : p.suggested
            ? `This device hears it. It decodes this device only with “${profileLabel(p.suggested)}”, which is not enabled here: open Fix connection to allow it.`
            : searched
              ? `This device hears it, but no return-link profile has been validated (${p.returnSearch?.detail ?? 'it reported none'}). Open Fix connection to measure what it captures from this device.`
              : 'This device hears it, but it did not answer the connection test. Open Fix connection to find where the return direction stops.',
      };
    }
    // An automatic return-profile search that found nothing is not a connection test (the state
    // stays "Discovered" until the user tests the connection), but it is said plainly.
    if (searched) {
      return {
        state: 'discovered', label: 'Discovered',
        detail: p.suggested
          ? `Heard by this device. It decodes this device only with “${profileLabel(p.suggested)}”, which is not enabled here: open Fix connection to allow it.`
          : `Heard by this device. It confirmed none of this device’s answers: no return-link profile has been validated (${p.returnSearch?.detail ?? 'it reported none'}). Press Test connection, or open Fix connection to measure what it captures from this device.`,
      };
    }
    return { state: 'discovered', label: 'Discovered', detail: 'Heard by this device. Whether it hears this device has not been checked yet.' };
  }

  /** V9.3: per-direction evidence for Developer Mode and the connection test. */
  directions(id: number): { incoming: string; outgoing: string; txLabel: string } {
    const p = this.peers.get(id);
    const now = this.io.now();
    const lad = this.ladder();
    if (!p) return { incoming: 'never heard', outgoing: 'unverified', txLabel: profileLabel(lad[0]) };
    const ago = (t: number) => `${Math.max(0, Math.round((now - t) / 1000))} s ago`;
    return {
      incoming: `heard ${ago(p.lastSeen)}${p.snrDb != null ? `, SNR ${p.snrDb.toFixed(0)} dB` : ''}${p.rxChannel !== undefined ? `, on channel ${p.rxChannel}` : ''}`,
      outgoing: p.hearsUsAt != null ? `confirmed ${ago(p.hearsUsAt)} with ${profileLabel(lad[Math.min(lad.length - 1, p.txProven ?? 0)])}` : 'unverified (it has not answered this device)',
      txLabel: profileLabel(this.txFor(id)),
    };
  }

  /**
   * V9.2: verify both directions with one device. V9.2 peers get a directed Check (answered
   * after a short fixed turnaround, up to 3 attempts); older peers get one announcement.
   */
  async checkConnection(id: number): Promise<LinkState> {
    const p = this.peers.get(id);
    if (!p) return this.linkState(id);
    if (p.check?.state === 'checking') return this.linkState(id);
    const t0 = this.io.now();
    p.check = { state: 'checking', at: t0 };
    this.changed();
    const modern = !!(p.caps & Cap.LinkCheck);
    const attempts = modern ? CHECK_ATTEMPTS : 1;
    const proven = () => (p.hearsUsAt ?? -Infinity) >= t0;
    for (let i = 0; i < attempts && !this.disposed; i++) {
      // V9.4: a V9.4 peer answers a REPEATED check with a train of its candidate return profiles
      // (up to TRAIN_WINDOW_MS of short frames): this device stays silent for all of it.
      const train = i > 0 && !!(p.caps & Cap.LinkAdapt);
      // V9.3: each repeated check is one level more robust; the window keeps the channel free for the answer.
      try {
        await this.sendHello(modern ? HelloOp.Check : HelloOp.Announce, modern ? id : BROADCAST, { level: i, awaitMs: modern ? (train ? TRAIN_WINDOW_MS : CHECK_TURNAROUND_MS + this.helloAirMs() + RESPONSE_GUARD_MS) : undefined });
      } catch (e) {
        this.ev(`connection check not sent: ${(e as Error).message}`);
        break;
      }
      await this.waitUntil(modern ? (train ? TRAIN_WINDOW_MS + 300 : CHECK_WINDOW_MS) : ANNOUNCE_WINDOW_MS, proven);
      if (proven()) break;
    }
    const ok = (p.hearsUsAt ?? -Infinity) >= t0;
    p.check = { state: ok ? 'answered' : 'no-answer', at: this.io.now() };
    this.ev(ok ? `${p.name} answered: two-way link works` : `${p.name} did not answer the connection check`);
    this.changed();
    return this.linkState(id);
  }

  private onHello(f: AppFrame, plain: Uint8Array, snrDb?: number): void {
    const h = decodeHello(plain);
    if (!h) return void this.stats.malformed++;
    const p = this.touchPeer(f.src, snrDb, !f.relay);
    p.name = h.name;
    p.caps = h.caps;
    p.deviceId = h.deviceId ? [...h.deviceId].map((x) => x.toString(16).padStart(2, '0')).join('') : null;
    this.stats.hellosIn++;
    this.changed();
    const toMe = f.dst === this.id && !f.relay;
    // V9.2: a reply or confirmation addressed to us proves the peer hears this device.
    if (toMe && (h.op === HelloOp.Reply || h.op === HelloOp.Confirm)) {
      this.markHearsUs(f.src, h.op === HelloOp.Reply ? 'it answered' : 'it confirmed our answer');
      // Tell a V9.2 peer that its answer arrived, so it knows the link works both ways too.
      if (h.op === HelloOp.Reply && (h.caps & Cap.LinkCheck)) void this.sendHello(HelloOp.Confirm, f.src).catch(() => undefined);
      return;
    }
    const mayAnswer = this.o.discoverable || !!this.o.keyFor?.(f.src);
    if (toMe && h.op === HelloOp.Check) {
      if (!mayAnswer) return;
      const last = this.helloReplied.get(f.src) ?? -Infinity;
      if (this.io.now() - last < 1000) return;
      const repeated = this.io.now() - last < CHECK_REPEAT_MS;
      this.helloReplied.set(f.src, this.io.now());
      if (repeated && (h.caps & Cap.LinkAdapt)) {
        // A train still waiting for its report: the new check says none of its offers was heard.
        this.searchAbort.get(f.src)?.();
        this.release(`link:${f.src}`);
        // V9.4: its check came again, so this device's answer was not heard. Answer with every
        // candidate return profile of one tier, back to back; it reports which it decoded.
        this.io.setTimer(CHECK_TURNAROUND_MS, () => void this.findReturnProfile(f.src, { reason: 'it checked again after this device answered', solicited: true }).catch(() => undefined));
        return;
      }
      // V9.3: a new check soon after our answer means the answer was not heard.
      if (repeated) this.raiseTx(f.src, 'it checked again after this device answered');
      // Only the addressed device answers: a short fixed turnaround, no random spread needed.
      this.io.setTimer(CHECK_TURNAROUND_MS, () => void this.sendHello(HelloOp.Reply, f.src).catch(() => undefined));
      return;
    }
    if (h.op !== HelloOp.Announce || !this.o.discoverable) return;
    const last = this.helloReplied.get(f.src) ?? -Infinity;
    if (this.io.now() - last < HELLO_REPLY_LIMIT_MS) return;
    this.helloReplied.set(f.src, this.io.now());
    // Spread replies so several devices answering one announcement rarely collide.
    const wait = HELLO_REPLY_MIN_MS + Math.floor(this.io.random() * HELLO_REPLY_SPREAD_MS);
    const modern = !!(h.caps & Cap.LinkCheck);
    const adaptive = !!(h.caps & Cap.LinkAdapt);
    const heardAt = this.io.now();
    const confirmWindow = CHECK_TURNAROUND_MS + this.helloAirMs() + RESPONSE_GUARD_MS;
    // V9.4: ONE answer sequence per device. A newer announcement of a V9.4 device replaces the steps
    // still pending for its previous one (two sequences running side by side put an answer between
    // the offers of a train, and the report then collided with the rest of the train).
    const prev = this.answering.get(f.src);
    const st = { at: heardAt, replies: 0 };
    this.answering.set(f.src, st);
    const current = () => !this.disposed && (!adaptive || this.answering.get(f.src) === st);
    if (adaptive && prev && prev.replies > 0 && heardAt - prev.at < ANNOUNCE_REPEAT_MS && (p.hearsUsAt ?? -Infinity) < prev.at) {
      // It announced AGAIN after this device answered: none of the answers was heard. Answer with
      // every permitted candidate back to back, quiet tier first (each offer is an answer too, and
      // its report says which candidate arrived). Same random spread as an ordinary answer.
      this.io.setTimer(wait, () => {
        if (!current() || (this.peers.get(f.src)?.hearsUsAt ?? -Infinity) >= prev.at) return;
        void this.findReturnProfile(f.src, { reason: 'it announced again: none of this device\'s answers was heard' }).catch(() => undefined);
      });
      return;
    }
    const reply = (again: boolean) => {
      if (!current()) return;
      const t0 = this.io.now();
      st.replies++;
      void this.sendHello(HelloOp.Reply, f.src, modern ? { awaitMs: confirmWindow } : {}).then(() => {
        // V9.3: a V9.2+ announcer confirms every answer it hears. No confirmation: answer once more,
        // one level more robust (bounded: one repeat per announcement).
        if (!modern) return;
        this.io.setTimer(confirmWindow + 300, () => {
          const pp = this.peers.get(f.src);
          if (!pp || (pp.hearsUsAt ?? -Infinity) >= t0 || !current()) return;
          if (!again) {
            this.raiseTx(f.src, 'no confirmation of this device\'s answer');
            return reply(true);
          }
          if (!adaptive) return;
          // V9.4: still no confirmation. Offer the remaining permitted return profiles once, after
          // the slot in which the announcer may announce again (it cannot hear while it plays).
          this.io.setTimer(Math.max(0, heardAt + REANNOUNCE_SLOT_END_MS - this.io.now()), () => {
            const q = this.peers.get(f.src);
            if (!q || (q.hearsUsAt ?? -Infinity) >= t0 || !current()) return;
            void this.findReturnProfile(f.src, { reason: 'no confirmation of this device\'s answers', auto: true }).catch(() => undefined);
          });
        });
      }, () => undefined);
    };
    this.io.setTimer(wait, () => reply(false));
  }

  forgetPeer(id: number): void {
    this.peers.delete(id);
    const store = this.o.link?.store;
    if (store && this.linkRecords()[linkKey(id)]) {
      delete this.linkRecords()[linkKey(id)];
      store.save(this.linkRecords());
    }
    this.changed();
  }

  // ------------------------------------------------------------------ rooms (logical channels)

  async createRoom(name: string, band = 0): Promise<Room> {
    let id = 0;
    while (!id || this.rooms.has(id)) id = 1 + Math.floor(this.io.random() * 0xfffe);
    const room: Room = { id, name: name.trim().slice(0, 32) || 'Room', band, host: this.id, members: new Map([[this.id, this.io.now()]]), joined: true, lastSeen: this.io.now() };
    this.rooms.set(id, room);
    this.roomConversation(id);
    this.changed();
    await this.announceRoom(id);
    return room;
  }

  async announceRoom(id: number): Promise<void> {
    const r = this.rooms.get(id);
    if (!r) return;
    const f = await this.build({ kind: AppKind.Room, dst: 0, chan: 0, id: this.newId() }, encodeRoom({ op: RoomOp.Announce, room: r.id, band: r.band, name: r.name }));
    const tx = this.broadcastTx();
    await this.enqueue(f, PRIO.room, tx.channel, this.px(tx));
  }

  async joinRoom(id: number): Promise<void> {
    const r = this.rooms.get(id);
    if (!r) throw new Error('unknown room');
    r.joined = true;
    r.members.set(this.id, this.io.now());
    this.roomConversation(id);
    this.changed();
    const f = await this.build({ kind: AppKind.Room, dst: 0, chan: 0, id: this.newId() }, encodeRoom({ op: RoomOp.Join, room: r.id, band: r.band, name: r.name }));
    const tx = this.broadcastTx();
    await this.enqueue(f, PRIO.room, tx.channel, this.px(tx));
  }

  async leaveRoom(id: number): Promise<void> {
    const r = this.rooms.get(id);
    if (!r) return;
    r.joined = false;
    r.members.delete(this.id);
    this.changed();
    const f = await this.build({ kind: AppKind.Room, dst: 0, chan: 0, id: this.newId() }, encodeRoom({ op: RoomOp.Leave, room: r.id, band: r.band, name: r.name }));
    const tx = this.broadcastTx();
    await this.enqueue(f, PRIO.room, tx.channel, this.px(tx)).catch(() => undefined);
  }

  /**
   * V9.1 (experimental): create a private room and grant its key to paired devices. Membership is
   * authenticated (only holders of the key can read or post), individual senders inside the room
   * are not: any member could post under another member's id. Not announced publicly.
   */
  async createPrivateRoom(name: string, members: number[], band = 0): Promise<{ room: Room; grants: Array<{ peer: number; state: MsgState }> }> {
    const ok = members.filter((m) => this.canEncryptTo(m));
    if (!ok.length) throw new Error('a private room needs at least one paired device with encryption on');
    let id = 0;
    while (!id || this.rooms.has(id)) id = 1 + Math.floor(this.io.random() * 0xfffe);
    const room: Room = {
      id, name: name.trim().slice(0, 32) || 'Private room', band, host: this.id, members: new Map([[this.id, this.io.now()]]), joined: true, lastSeen: this.io.now(),
      key: crypto.getRandomValues(new Uint8Array(ROOM_KEY_BYTES)), epoch: 1, authorized: new Set(ok),
    };
    this.rooms.set(id, room);
    this.roomConversation(id);
    this.changed();
    return { room, grants: await this.grantRoom(id) };
  }

  /** Host: (re)send the current room key to every authorized member (after a reload, or a lost grant). */
  async grantRoom(id: number, only?: number[]): Promise<Array<{ peer: number; state: MsgState }>> {
    const r = this.rooms.get(id);
    if (!r?.key || r.host !== this.id || !r.authorized) throw new Error('only the host of a private room can grant its key');
    const out: Array<{ peer: number; state: MsgState }> = [];
    for (const peer of only ?? [...r.authorized]) {
      if (!this.canEncryptTo(peer)) { out.push({ peer, state: 'failed' }); continue; }
      const state = await this.sendReliable(AppKind.Room, peer, encodeRoomGrant({ room: r.id, band: r.band, name: r.name, epoch: r.epoch!, key: r.key }));
      out.push({ peer, state });
    }
    this.ev(`room key for ${r.name} (epoch ${r.epoch}) sent to ${out.filter((x) => x.state === 'delivered').length} of ${out.length} device(s)`);
    return out;
  }

  /** Host: remove a member and rotate the key; the removed device cannot read later messages. */
  async removeRoomMember(id: number, peer: number): Promise<Array<{ peer: number; state: MsgState }>> {
    const r = this.rooms.get(id);
    if (!r?.key || r.host !== this.id || !r.authorized) throw new Error('only the host of a private room can remove members');
    r.authorized.delete(peer >>> 0);
    r.members.delete(peer >>> 0);
    r.key = crypto.getRandomValues(new Uint8Array(ROOM_KEY_BYTES));
    r.epoch = ((r.epoch ?? 1) % 255) + 1;
    this.changed();
    return r.authorized.size ? this.grantRoom(id) : [];
  }

  private onRoomGrant(f: AppFrame, g: { room: number; band: number; name: string; epoch: number; key: Uint8Array }, secure: boolean): void {
    // Only inside a paired device's encrypted channel, addressed to us.
    if (!secure || f.dst !== this.id) { this.stats.authFailures++; return this.ev(`room key from ${this.peerName(f.src)} ignored: not encrypted for this device`); }
    void this.sendAck(f.src, f.id, 1, true, 0);
    const cur = this.rooms.get(g.room);
    if (cur?.key && (cur.host !== f.src || g.epoch === cur.epoch)) {
      if (cur.host !== f.src) this.ev(`room key for ${cur.name} from a device that is not its host ignored`);
      return;
    }
    if (!cur && this.rooms.size >= 32) return;
    const r: Room = cur ?? { id: g.room, name: '', band: 0, host: f.src, members: new Map(), joined: true, lastSeen: this.io.now() };
    r.name = g.name.replace(/[\u0000-\u001f\u007f]/g, '') || 'Private room';
    r.band = Math.min(3, g.band);
    r.host = f.src;
    r.key = g.key;
    r.epoch = g.epoch;
    r.joined = true;
    r.lastSeen = this.io.now();
    r.members.set(f.src, this.io.now());
    r.members.set(this.id, this.io.now());
    this.rooms.set(r.id, r);
    this.roomConversation(r.id);
    this.ev(`joined private room ${r.name} (key from ${this.peerName(f.src)}, epoch ${g.epoch})`);
    this.changed();
  }

  private onRoom(f: AppFrame, plain: Uint8Array, secure = false): void {
    const g = decodeRoomGrant(plain);
    if (g) return this.onRoomGrant(f, g, secure);
    const m = decodeRoom(plain);
    if (!m) return void this.stats.malformed++;
    // Announcements cannot turn a private room public or change its host.
    if (this.rooms.get(m.room)?.key) {
      const pr = this.rooms.get(m.room)!;
      if (m.op === RoomOp.Join && pr.authorized?.has(f.src)) pr.members.set(f.src, this.io.now());
      else if (m.op === RoomOp.Leave) pr.members.delete(f.src);
      this.changed();
      return;
    }
    let r = this.rooms.get(m.room);
    if (!r) {
      if (m.op === RoomOp.Leave) return;
      if (this.rooms.size >= 32) return;
      r = { id: m.room, name: m.name.replace(/[\u0000-\u001f\u007f]/g, '') || 'Room', band: Math.min(3, m.band), host: m.op === RoomOp.Announce ? f.src : 0, members: new Map(), joined: false, lastSeen: this.io.now() };
      this.rooms.set(m.room, r);
    }
    r.lastSeen = this.io.now();
    if (m.op === RoomOp.Announce) { r.host = f.src; r.members.set(f.src, this.io.now()); }
    else if (m.op === RoomOp.Join) r.members.set(f.src, this.io.now());
    else r.members.delete(f.src);
    this.touchPeer(f.src, undefined, !f.relay);
    this.changed();
  }

  // ------------------------------------------------------------------ broadcast receipts (V9)

  /**
   * Ask receivers of broadcast file `tid` (16-bit V6 id) to report. Each receiver answers in a
   * random slot of `slots` × RECEIPT_SLOT_MS; the summary lists only devices that answered.
   *
   * V9.1: up to `rounds` rounds. Every later request carries the short ids already heard
   * (at most MAX_RECEIPT_EXCLUDE), so only devices whose answer collided or was lost answer
   * again. Rounds stop early when a round brings no new answer. V9.0 receivers do not
   * understand the longer request and stay silent in later rounds (never a false answer).
   */
  async requestReceipts(tid: number, sha256: Uint8Array, slots = 6, rounds = RECEIPT_ROUNDS): Promise<ReceiptSummary> {
    const tag = sha256.slice(0, 8);
    const windowMs = slots * RECEIPT_SLOT_MS + 1500;
    const summary: ReceiptSummary = { tid, verified: [], incomplete: [], windowMs, at: this.io.wallClock(), rounds: 0 };
    this.receipts = summary;
    this.changed();
    const req = { tid, tag, until: 0, summary };
    this.receiptReq = req;
    const heard = () => summary.verified.length + summary.incomplete.length;
    for (let round = 0; round < Math.max(1, Math.min(4, rounds)); round++) {
      if (this.receiptReq !== req || this.disposed) break;
      const before = heard();
      const exclude = [...summary.verified, ...summary.incomplete].map((x) => x.id).slice(0, MAX_RECEIPT_EXCLUDE);
      // Round 1 (exclude empty) is byte-identical to the V9.0 request.
      // Later rounds: only collided or lost answers remain, so fewer slots suffice.
      const n = round === 0 ? slots : Math.max(3, Math.ceil(slots / 2));
      const roundMs = n * RECEIPT_SLOT_MS + 1500;
      const f = await this.build({ kind: AppKind.Receipt, dst: 0, chan: 0, id: this.newId() }, encodeReceiptRequest(tid, n, tag, exclude));
      summary.rounds = round + 1;
      summary.windowMs = roundMs;
      this.changed();
      const btx = this.broadcastTx();
      try { await this.enqueue(f, PRIO.receipt, btx.channel, this.px(btx)); } catch { break; }
      req.until = this.io.now() + roundMs;
      await new Promise<void>((done) => this.io.setTimer(roundMs, done));
      if (round > 0 && heard() === before) break;
      if (round === 0 && heard() === 0) break; // nobody answered at all: asking again rarely helps
    }
    if (this.receiptReq === req) this.receiptReq = null;
    this.ev(`receipts for broadcast ${tid.toString(16)}: ${summary.verified.length} verified, ${summary.incomplete.length} incomplete after ${summary.rounds} round(s)`);
    this.changed();
    return summary;
  }

  private onReceipt(f: AppFrame, plain: Uint8Array, snrDb?: number): void {
    const r: Receipt & { exclude?: number[] } | null = decodeReceipt(plain) ?? decodeReceiptRequest(plain);
    if (!r) return void this.stats.malformed++;
    if (r.status === 0) {
      // A sender asks: answer in a random slot if we have (part of) that file and receipts are on.
      if (!this.o.receipts || !this.o.fileStatus) return;
      if (r.exclude?.includes(this.id)) return; // the sender already has our answer
      const st = this.o.fileStatus(r.tid, r.tag);
      if (!st) return;
      const slots = Math.max(1, Math.min(16, r.deficit || 6));
      const wait = TURNAROUND_MS + Math.floor(this.io.random() * slots) * RECEIPT_SLOT_MS + Math.floor(this.io.random() * 200);
      this.io.setTimer(wait, () => {
        const payload = encodeReceipt({ tid: r.tid, status: st.status === 'verified' ? ReceiptStatus.Verified : ReceiptStatus.Incomplete, deficit: st.deficit, tag: r.tag });
        // V9.4: a receipt is addressed to the sender: it uses the return profile validated for it.
        void this.build({ kind: AppKind.Receipt, dst: f.src, chan: 0, id: this.newId(), secure: this.canEncryptTo(f.src) }, payload).then((x) => { const tx = this.txFor(f.src); return this.enqueue(x, PRIO.receipt, tx.channel, this.px(tx)); }).catch(() => undefined);
      });
      return;
    }
    const req = this.receiptReq;
    if (!req || r.tid !== req.tid || f.dst !== this.id || !equal8(r.tag, req.tag)) return;
    this.touchPeer(f.src, snrDb, !f.relay);
    const s = req.summary;
    s.verified = s.verified.filter((x) => x.id !== f.src);
    s.incomplete = s.incomplete.filter((x) => x.id !== f.src);
    if (r.status === ReceiptStatus.Verified) s.verified.push({ id: f.src, name: this.peerName(f.src) });
    else s.incomplete.push({ id: f.src, name: this.peerName(f.src), deficit: r.deficit });
    this.changed();
  }

  // ------------------------------------------------------------------ games

  async sendGame(dst: number, m: GameMsg): Promise<MsgState> {
    return this.sendReliable(AppKind.Game, dst, encodeGame(m));
  }

  // ------------------------------------------------------------------ configuration (V20)

  /** Propose a configuration to a paired device: encrypted and acknowledged; never sent in the clear. */
  async sendConfig(dst: number, schema: number, body: string): Promise<MsgState> {
    if (!this.canEncryptTo(dst)) throw new Error('configuration can only be proposed to a paired device with encryption on');
    return this.sendReliable(AppKind.Config, dst, encodeConfig({ schema, body }));
  }

  // ------------------------------------------------------------------ ranging (V24)

  /** Measure distance to a peer: `repeats` two-way exchanges, median of the valid ones. */
  /**
   * V9.3: why distance cannot be measured with `peer` right now (null: it can). Two-way chirp
   * ranging needs this device to record, the peer to support ranging, and BOTH directions to work
   * (the peer must hear the request, and its timing report must come back).
   */
  rangingBlocker(peer: number): string | null {
    const p = this.peers.get(peer >>> 0);
    if (!this.io.armRanging) return 'Start listening first: distance measurement records with the microphone.';
    if (!p) return 'This device has not heard that device.';
    if (!(p.caps & Cap.Ranging)) return `${p.name} does not offer distance measurement (it runs an older version, or is not listening).`;
    const st = this.linkState(peer).state;
    if (st !== 'connected') return `Distance needs a working two-way connection, and ${p.name} has not answered this device yet. Press Test connection first.`;
    // V9.4: ranging records this device's own timing signal, so its microphone must stay open while it sends.
    if (this.txFor(peer, 1).micRelease) return `Distance is not available on this link: ${p.name} decodes this device only while this device’s microphone is released, and distance measurement needs the microphone open during the timing signal.`;
    return null;
  }

  /** V9.3: stop a running distance measurement or calibration (pending exchanges end at once). */
  cancelRanging(): void {
    const run = this.ranging;
    if (!run || run.state !== 'measuring') return;
    run.cancelled = true;
    for (const [k, r] of this.rangingWait) { this.rangingWait.delete(k); r(null); }
  }

  async measureDistance(peer: number, repeats = 3, o: { selfOffsetM?: number; purpose?: 'measure' | 'calibrate' } = {}): Promise<RangingRun> {
    const run: RangingRun = { peer, state: 'measuring', estimates: [], attempts: 0, detail: 'Starting', purpose: o.purpose ?? 'measure' };
    const blocker = this.rangingBlocker(peer);
    if (blocker) {
      run.state = 'failed';
      run.result = { m: null, uncertaintyM: 0, reason: blocker };
      run.detail = blocker;
      this.ranging = run;
      this.changed();
      return run;
    }
    this.ranging = run;
    this.changed();
    let silent = 0;
    for (let k = 0; k < repeats && !run.cancelled && !this.disposed; k++) {
      run.attempts++;
      run.detail = `Exchange ${k + 1} of ${repeats}: sending the timing signal`;
      this.changed();
      const session = this.newId();
      try {
        const capture = this.io.armRanging!(session, 'initiator', 4.5, 0.2);
        const reply = new Promise<{ interval: number; quality: number } | null>((resolve) => {
          this.rangingWait.set(session, resolve);
          this.io.setTimer(9000, () => { if (this.rangingWait.delete(session)) resolve(null); });
        });
        const req = await this.build({ kind: AppKind.Range, dst: peer, chan: 0, id: this.newId() }, encodeRange({ op: RangeOp.Request, session, interval: 0, quality: 0 }));
        const rtx = this.txFor(peer, 1);
        await this.enqueue(req, PRIO.range, rtx.channel, { robust: true, leadMs: rtx.leadMs, tail: 'up' });
        run.detail = `Exchange ${k + 1} of ${repeats}: waiting for the other device's timing report`;
        this.changed();
        const [mine, theirs] = await Promise.all([capture, reply]);
        if (run.cancelled) break;
        const iA = captureInterval(mine);
        if (!theirs) {
          silent++;
          this.ev(`ranging ${k + 1}: no report from the other device`);
          // V9.3: two silent exchanges in a row: the return direction is not working. Stop instead of
          // spending another 10 s per exchange (it looked like "nothing happens" before).
          if (silent >= 2) { run.stopReason = `${this.peerName(peer)} did not send its timing reports back: the return direction is not working.`; break; }
          continue;
        }
        silent = 0;
        if (iA === null) { this.ev(`ranging ${k + 1}: chirps not found in this device's recording (up ${mine.up.quality.toFixed(1)}, down ${mine.down.quality.toFixed(1)})`); run.lastIssue = 'the timing signals were not found in this device’s recording'; continue; }
        const est = estimateDistance(iA, theirs.interval, { selfOffsetM: o.selfOffsetM ?? this.o.rangingOffsetM });
        if (est.distanceM === null) { this.ev(`ranging ${k + 1}: rejected (${est.reason})`); run.lastIssue = est.reason; continue; }
        run.estimates.push(est.distanceM);
        this.ev(`ranging ${k + 1}: ${est.distanceM.toFixed(2)} m`);
      } catch (e) {
        this.ev(`ranging ${k + 1} failed: ${(e as Error).message}`);
        run.lastIssue = (e as Error).message;
      }
    }
    const c = combineEstimates(run.estimates);
    if (run.cancelled) {
      run.state = 'failed';
      run.result = { m: null, uncertaintyM: 0, reason: 'cancelled' };
      run.detail = 'Cancelled';
    } else if (!c) {
      const reason = run.stopReason ?? (run.lastIssue ? `no valid measurement (${run.lastIssue})` : 'no valid measurement');
      run.state = 'failed';
      run.result = { m: null, uncertaintyM: 0, reason };
      run.detail = reason;
    } else {
      const unc = Math.max(c.spread, estimateDistance(0, 0).uncertaintyM);
      run.state = 'done';
      run.result = { m: c.median, uncertaintyM: unc };
      run.detail = `${c.n} valid of ${run.attempts}`;
      const p = this.peers.get(peer);
      if (p && run.purpose === 'measure') p.distance = { m: c.median, uncertaintyM: unc, at: this.io.wallClock(), samples: c.n };
    }
    this.changed();
    return run;
  }

  /**
   * V9.3 calibration: with the two devices at a KNOWN distance (the user measures it), run the
   * exchanges without any offset; the difference to the known distance is the combined
   * speaker-to-microphone offset of the pair. Needs at least 2 valid exchanges that agree within
   * 10 cm, and an offset within ±0.5 m (larger means a wrong reference or a detection error).
   */
  async calibrateRanging(peer: number, referenceM: number, repeats = 4): Promise<{ ok: true; offsetM: number; raw: number; n: number } | { ok: false; reason: string }> {
    if (!(referenceM > 0.1 && referenceM <= 5)) return { ok: false, reason: 'Enter the measured distance between the devices (0.1 to 5 m).' };
    const run = await this.measureDistance(peer, repeats, { selfOffsetM: 0, purpose: 'calibrate' });
    if (run.state !== 'done' || run.result?.m == null) return { ok: false, reason: run.result?.reason ?? 'no valid measurement' };
    const c = combineEstimates(run.estimates)!;
    if (c.n < 2) return { ok: false, reason: `only ${c.n} valid exchange: at least 2 are needed. Try again.` };
    if (c.spread > 0.1) return { ok: false, reason: `the exchanges disagree by about ${c.spread.toFixed(2)} m: keep both devices still, reduce echoes, and try again.` };
    const offsetM = referenceM - c.median;
    if (Math.abs(offsetM) > 0.5) return { ok: false, reason: `the measurement (${c.median.toFixed(2)} m without offset) is ${Math.abs(offsetM).toFixed(2)} m from the distance you entered: check the tape measurement and try again.` };
    run.detail = `Calibrated: offset ${offsetM >= 0 ? '+' : ''}${offsetM.toFixed(2)} m from ${c.n} exchanges`;
    this.ev(`ranging calibrated with ${this.peerName(peer)} at ${referenceM.toFixed(2)} m: offset ${offsetM.toFixed(3)} m`);
    this.changed();
    return { ok: true, offsetM, raw: c.median, n: c.n };
  }

  /**
   * V29 (experimental): estimate the offset and drift between this device's and a peer's
   * microphone sample clocks from `repeats` two-way chirp exchanges (see clockSync.ts).
   */
  async estimateClockOffset(peer: number, repeats = 4): Promise<ClockRun> {
    if (!this.io.armRanging) throw new Error('clock estimation needs ranging, which is not available on this device');
    const run: ClockRun = { peer, state: 'measuring', exchanges: [], result: null, attempts: 0, detail: 'Starting' };
    this.clock = run;
    this.changed();
    for (let k = 0; k < repeats; k++) {
      run.attempts++;
      run.detail = `Exchange ${k + 1} of ${repeats}`;
      this.changed();
      const session = this.newId();
      try {
        const capture = this.io.armRanging(session, 'initiator', 4.5, 0.2);
        const reply = new Promise<{ interval: number; quality: number; heardAt?: number } | null>((resolve) => {
          this.rangingWait.set(session, resolve);
          this.io.setTimer(9000, () => { if (this.rangingWait.delete(session)) resolve(null); });
        });
        const req = await this.build({ kind: AppKind.Range, dst: peer, chan: 0, id: this.newId() }, encodeRange({ op: RangeOp.ClockRequest, session, interval: 0, quality: 0 }));
        await this.enqueue(req, PRIO.range, 0, { robust: true, tail: 'up' });
        const [mine, theirs] = await Promise.all([capture, reply]);
        if (!theirs || theirs.heardAt === undefined) { this.ev(`clock exchange ${k + 1}: no clock report from the other device`); continue; }
        if (!mine.up.valid || !mine.down.valid || mine.startSec === undefined) { this.ev(`clock exchange ${k + 1}: chirps or capture clock not available on this device`); continue; }
        const t1 = mine.startSec + mine.up.sample / mine.sampleRate;
        const t4 = mine.startSec + mine.down.sample / mine.sampleRate;
        run.exchanges.push({ t1, t4, t2: theirs.heardAt, t3: theirs.heardAt + theirs.interval });
      } catch (e) {
        this.ev(`clock exchange ${k + 1} failed: ${(e as Error).message}`);
      }
    }
    run.result = estimateClock(run.exchanges);
    run.state = run.result ? 'done' : 'failed';
    run.detail = run.result ? `${run.result.accepted} valid of ${run.attempts}${run.result.rejected ? `, ${run.result.rejected} rejected as inconsistent` : ''}` : 'No valid exchange';
    this.ev(`clock estimate with ${this.peerName(peer)}: ${formatClock(run.result)}`);
    this.changed();
    return run;
  }

  private onRange(f: AppFrame, plain: Uint8Array): void {
    const m = decodeRange(plain) ?? decodeClockReport(plain);
    if (!m) return void this.stats.malformed++;
    if (f.dst !== this.id) return;
    if (m.op === RangeOp.Report || m.op === RangeOp.Failed || m.op === RangeOp.ClockReport) {
      const w = this.rangingWait.get(m.session);
      if (!w) return;
      this.rangingWait.delete(m.session);
      w(m.op === RangeOp.Failed ? null : { interval: m.interval, quality: m.quality, heardAt: (m as ClockReport).heardAt });
      return;
    }
    if (m.op === RangeOp.Report || m.op === RangeOp.Failed) return;
    // Request / ClockRequest: record (the initiator's chirp follows the request burst), answer
    // with our chirp, report (ClockRequest: plus the capture-clock time we heard the chirp).
    if (!this.io.armRanging || !this.io.chirp) return;
    // V9.4 receive-only mode: the ranging answer is a sound too.
    if (this.silent) { this.stats.suppressed++; return this.ev('ranging request not answered: receive-only mode'); }
    const clockMode = m.op === RangeOp.ClockRequest;
    const capture = this.io.armRanging(m.session, 'responder', 1.4, 1.8);
    this.io.setTimer(450, () => {
      void (async () => {
        try {
          await this.io.chirp!('down');
          const c = await capture;
          const iB = captureInterval(c);
          const quality = Math.min(c.up.quality, c.down.quality) * 10;
          const payload = iB === null || (clockMode && c.startSec === undefined)
            ? encodeRange({ op: RangeOp.Failed, session: m.session, interval: 0, quality: 0 })
            : clockMode
              ? encodeClockReport({ session: m.session, interval: iB, quality, heardAt: c.startSec! + c.up.sample / c.sampleRate })
              : encodeRange({ op: RangeOp.Report, session: m.session, interval: iB, quality });
          const r = await this.build({ kind: AppKind.Range, dst: f.src, chan: 0, id: this.newId() }, payload);
          const rtx = this.txFor(f.src, 1);
          await this.enqueue(r, PRIO.range, rtx.channel, this.px(rtx));
        } catch (e) {
          this.ev(`ranging response failed: ${(e as Error).message}`);
        }
      })();
    });
  }

  // ------------------------------------------------------------------ relay (V13, opt-in)

  private maybeRelay(d: DecodedApp, raw: Uint8Array): void {
    const f = d.frame;
    if (!this.o.relay || !f.relay || f.relay.ttl < 1 || !f.dst || f.dst === this.id || f.src === this.id) return;
    const key = `${f.src}:${f.id}:${f.kind}`;
    const pend = this.relayPending.get(key);
    if (pend) { pend.heard++; return; }
    if (this.relayPending.size >= MAX_RELAY_PENDING) return;
    // The destination was heard directly very recently: it probably heard the original too.
    const dstPeer = this.peers.get(f.dst);
    if (dstPeer?.direct && this.io.now() - dstPeer.lastSeen < 3000 && !f.relay.via) return;
    const last = this.relayLast.get(key);
    if (last !== undefined && this.io.now() - last < RELAY_REPEAT_MS) return;
    this.relayLast.set(key, this.io.now());
    if (this.relayLast.size > 256) this.relayLast.delete(this.relayLast.keys().next().value as string);
    void raw;
    const wait = RELAY_HOLD_MIN_MS + Math.floor(this.io.random() * (RELAY_HOLD_MAX_MS - RELAY_HOLD_MIN_MS));
    const entry = { heard: 0, timer: 0 };
    entry.timer = this.io.setTimer(wait, () => {
      this.relayPending.delete(key);
      if (entry.heard > 0) return this.ev(`relay of ${f.id} suppressed: another device already forwarded it`);
      const fwd: AppFrame = { ...f, relay: { ttl: f.relay!.ttl - 1, via: this.id } };
      this.stats.relayed++;
      this.ev(`relaying ${f.id} from ${this.peerName(f.src)} to ${this.peerName(f.dst)} (hops left ${f.relay!.ttl - 1})`);
      void this.enqueue(fwd, PRIO.relay).catch(() => undefined);
    });
    this.relayPending.set(key, entry);
  }

  // ------------------------------------------------------------------ input

  /** Handle one decoded APP body (from the receiver engine). */
  async receive(data: Uint8Array, meta: RxMeta = {}): Promise<void> {
    if (this.disposed) return;
    const s0 = { ...this.stats };
    const d = decodeApp(data);
    await this.handle(data, meta, d);
    const s = this.stats;
    if (!d.ok) return void this.o.onRxEvent?.({ outcome: 'malformed', kind: -1, id: 0, src: 0, dst: 0, secure: false, band: meta.band, snrDb: meta.snrDb });
    const f = d.frame;
    const outcome: RxOutcome = f.src === this.id ? 'own'
      : s.authFailures > s0.authFailures ? 'auth-failed'
        : s.replays > s0.replays ? 'replay'
          : s.malformed > s0.malformed ? 'malformed'
            : s.duplicates > s0.duplicates ? 'duplicate'
              : f.dst !== BROADCAST && f.dst !== this.id ? 'not-for-me' : 'accepted';
    // V9.4: where this device decodes the peer (the incoming direction of the link).
    if (outcome === 'accepted' && !f.relay && meta.band) {
      const pp = this.peers.get(f.src);
      const ch = channelOfBand(meta.band);
      if (pp && ch >= 0) pp.rxChannel = ch;
    }
    this.o.onRxEvent?.({ outcome, kind: f.kind, id: f.id, src: f.src, dst: f.dst, secure: f.secure, band: meta.band, snrDb: meta.snrDb, levelDb: meta.levelDb, ...(f.kind === AppKind.Hello && !f.secure ? { hello: decodeHello(f.payload)?.op } : {}) });
  }

  private async handle(data: Uint8Array, meta: RxMeta, d: ReturnType<typeof decodeApp>): Promise<void> {
    if (!d.ok) { this.stats.malformed++; return; }
    const f = d.frame;
    if (f.src === this.id) {
      // Our own transmission heard by our microphone: evidence that the speaker emitted it.
      this.stats.selfHeard++;
      this.o.onSelfHeard?.(f, meta);
      return;
    }
    this.stats.framesIn++;
    // A relay copy of something we are already relaying.
    const rp = this.relayPending.get(`${f.src}:${f.id}:${f.kind}`);
    if (rp && f.relay) rp.heard++;
    const forMe = f.dst === BROADCAST || f.dst === this.id;
    if (!forMe) {
      this.maybeRelay(d, data);
      // Presence of the sender is still useful information.
      if (!f.relay) this.touchPeer(f.src, meta.snrDb, true);
      return;
    }
    // Duplicate suppression per (sender, id, kind, fragment) is done by each handler where
    // duplicates are meaningful (text re-acknowledges); other kinds dedupe here.
    if (f.kind !== AppKind.Text) {
      const k = `${f.src}:${f.id}:${f.kind}`;
      if (!this.remember(k)) {
        this.stats.duplicates++;
        // V9.1: an acknowledged frame repeated by its sender means our acknowledgement was lost:
        // acknowledge again (same protection as the original), without processing it twice.
        // (A LINK result is acknowledged again only if it was applied: its acknowledgement is the proof.)
        if (f.dst === this.id && (f.kind === AppKind.Game || f.kind === AppKind.Config || f.kind === AppKind.Room || (f.kind === AppKind.Link && this.linkAcked.has(k))) && f.secure === this.canEncryptTo(f.src)) {
          void this.sendAck(f.src, f.id, 1, f.secure, 0);
        }
        return;
      }
    }
    let plain = f.payload;
    let secure = false;
    if (f.secure) {
      // The nonce is the first AEAD_NONCE bytes of a sealed payload (length checked by decodeApp).
      const nonce = f.payload.subarray(0, AEAD_NONCE);
      const guard = this.o.replayGuard;
      if (guard && guard.status(f.src, nonce) === 'replay') {
        this.stats.replays++;
        guard.stats.replaysBlocked++;
        this.ev(`encrypted frame from ${this.peerName(f.src)} was already accepted in an earlier session (replay): dropped`);
        return;
      }
      const key = f.dst === BROADCAST ? (f.chan ? this.rooms.get(f.chan)?.key ?? null : null) : this.keyFor(f.src);
      const opened = key ? await openApp(d, key) : null;
      if (!opened) {
        this.stats.authFailures++;
        this.ev(`encrypted frame from ${this.peerName(f.src)} could not be authenticated: dropped`);
        return;
      }
      guard?.accept(f.src, nonce);
      plain = opened;
      secure = true;
    }
    // Private room: once we hold its key, plain text on that room is not accepted.
    if (!secure && f.dst === BROADCAST && f.chan && this.rooms.get(f.chan)?.key && f.kind === AppKind.Text) {
      this.stats.authFailures++;
      this.ev(`unencrypted message in private room ${this.rooms.get(f.chan)!.name} dropped`);
      return;
    }
    // No downgrade (V9.1, extends the V9.0 rule for text): game moves, configuration proposals
    // and read receipts addressed to us by a paired device must be authenticated.
    if (!secure && f.dst === this.id && this.canEncryptTo(f.src) && (f.kind === AppKind.Game || f.kind === AppKind.Config || f.kind === AppKind.Read)) {
      this.stats.authFailures++;
      this.ev(`unencrypted ${f.kind === AppKind.Game ? 'game move' : f.kind === AppKind.Config ? 'configuration' : 'read receipt'} claiming to be from paired device ${this.peerName(f.src)} dropped`);
      return;
    }
    switch (f.kind) {
      case AppKind.Text: return this.onText(f, plain, secure, meta.snrDb);
      case AppKind.Ack: return this.onAck(f, plain, secure);
      case AppKind.Hello: return this.onHello(f, plain, meta.snrDb);
      case AppKind.Probe: {
        const pr = decodeProbe(plain);
        if (!pr) return void this.stats.malformed++;
        this.probes.push({ from: f.src, seq: pr.seq, at: this.io.now(), snrDb: meta.snrDb ?? null, intact: pr.intact });
        if (this.probes.length > 20) this.probes.shift();
        this.ev(`test frame #${pr.seq} from ${this.peerName(f.src)} ${pr.intact ? 'received intact' : 'received with wrong content'}`);
        this.changed();
        return;
      }
      case AppKind.Diag: {
        const dg = decodeDiag(plain);
        if (!dg) return void this.stats.malformed++;
        this.touchPeer(f.src, meta.snrDb, !f.relay);
        this.diagRx.push({ ...dg, from: f.src, at: this.io.now(), band: meta.band ?? null, snrDb: meta.snrDb ?? null, levelDb: meta.levelDb ?? null });
        if (this.diagRx.length > 600) this.diagRx.splice(0, 100);
        this.changed();
        return;
      }
      case AppKind.Link: return this.onLink(f, plain, secure, meta);
      case AppKind.Room: return this.onRoom(f, plain, secure);
      case AppKind.Receipt: return this.onReceipt(f, plain, meta.snrDb);
      case AppKind.Range: return this.onRange(f, plain);
      case AppKind.Read: {
        const ids = decodeRead(plain);
        if (!ids) return void this.stats.malformed++;
        const c = this.conversations.get(convKeyDirect(f.src));
        for (const m of c?.messages ?? []) if (m.outgoing && ids.includes(m.id) && m.state === 'delivered') m.read = true;
        this.changed();
        return;
      }
      case AppKind.Game: {
        const g = decodeGame(plain);
        if (!g) return void this.stats.malformed++;
        this.touchPeer(f.src, meta.snrDb, !f.relay);
        if (f.dst === this.id) void this.sendAck(f.src, f.id, 1, secure, 0);
        this.o.onGame?.(g, f.src, secure);
        return;
      }
      case AppKind.Config: {
        const c = decodeConfig(plain);
        if (!c) return void this.stats.malformed++;
        if (f.dst === this.id) void this.sendAck(f.src, f.id, 1, secure, 0);
        this.o.onConfig?.(c.schema, c.body, f.src, secure);
        return;
      }
      default:
        // Unknown kinds from newer versions are ignored (forward compatibility).
        return;
    }
  }

  /** Expire stale reassembly state (call occasionally). */
  sweep(): void {
    const now = this.io.now();
    for (const [k, r] of this.reasm) {
      if (now - r.first > REASSEMBLY_TIMEOUT_MS) {
        if (r.timer !== null) this.io.clearTimer(r.timer);
        this.reasm.delete(k);
      }
    }
  }

  /** Snapshot of history for persistence (messages only; no keys). */
  exportHistory(): Array<Omit<Conversation, 'unread'>> {
    return [...this.conversations.values()].map((c) => ({ key: c.key, kind: c.kind, peer: c.peer, room: c.room, messages: [...c.messages] }));
  }

  importHistory(list: Array<Omit<Conversation, 'unread'>>): void {
    for (const c of list) {
      const conv = this.conv(c.key, () => ({ key: c.key, kind: c.kind, peer: c.peer, room: c.room, messages: [], unread: 0 }));
      const have = new Set(conv.messages.map((m) => m.key));
      for (const m of c.messages) {
        if (have.has(m.key)) continue;
        // Unfinished outgoing states cannot resume after a reload: they are unconfirmed.
        const state: MsgState = m.outgoing && (m.state === 'queued' || m.state === 'transmitting' || m.state === 'sent') && m.to ? 'unconfirmed' : m.state;
        conv.messages.push({ ...m, state });
      }
      conv.messages.sort((a, b) => a.at - b.at);
    }
    this.changed();
  }
}

function linkKey(id: number): string {
  return (id >>> 0).toString(16).padStart(8, '0');
}

function popcount(x: number): number {
  let c = 0;
  while (x) { c += x & 1; x >>>= 1; }
  return c;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function equal8(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length < 8 || b.length < 8) return false;
  for (let i = 0; i < 8; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** RECEIPT request: status 0 (decodeReceipt accepts only 1 and 2), optionally followed by short ids already heard (V9.1). */
function decodeReceiptRequest(b: Uint8Array): (Receipt & { exclude?: number[] }) | null {
  if (b.length < 13 || (b.length - 13) % 4 !== 0 || (b.length - 13) / 4 > MAX_RECEIPT_EXCLUDE || b[2] !== 0) return null;
  const exclude: number[] = [];
  for (let o = 13; o < b.length; o += 4) exclude.push(((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  return { tid: (b[0] << 8) | b[1], status: 0, deficit: (b[3] << 8) | b[4], tag: b.slice(5, 13), exclude };
}

export function encodeReceiptRequest(tid: number, slots: number, tag: Uint8Array, exclude: number[] = []): Uint8Array {
  const head = encodeReceipt({ tid, status: 0, deficit: slots, tag });
  const out = new Uint8Array(head.length + 4 * Math.min(exclude.length, MAX_RECEIPT_EXCLUDE));
  out.set(head);
  exclude.slice(0, MAX_RECEIPT_EXCLUDE).forEach((id, i) => new DataView(out.buffer).setUint32(head.length + 4 * i, id >>> 0));
  return out;
}

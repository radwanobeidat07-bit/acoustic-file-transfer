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
import { appAirtimeMs } from './air';
import {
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
  transmit(frame: AppFrame, o: { channel: number; robust?: boolean; tail?: 'up' | 'down' }): Promise<void>;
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

const PRIO = { ack: 0, game: 1, range: 1, text: 2, receipt: 2, room: 3, hello: 3, relay: 4 } as const;

interface TxItem {
  prio: number;
  seq: number;
  frame: AppFrame;
  channel: number;
  robust?: boolean;
  tail?: 'up' | 'down';
  /** V9.3: after this frame, keep the channel free this long for the expected answer. */
  awaitMs?: number;
  awaitKey?: string;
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
  stats = { framesIn: 0, framesOut: 0, authFailures: 0, malformed: 0, duplicates: 0, replays: 0, relayed: 0, airtimeMs: 0, hellosIn: 0, hellosOut: 0 };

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

  private enqueue(frame: AppFrame, prio: number, channel = 0, extra: { robust?: boolean; tail?: 'up' | 'down'; awaitMs?: number; awaitKey?: string } = {}): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('stopped'));
    if (this.txq.length >= MAX_QUEUE) return Promise.reject(new Error('transmit queue full'));
    return new Promise((resolve, reject) => {
      this.txq.push({ prio, seq: this.txSeq++, frame, channel, deferrals: 0, resolve, reject, ...extra });
      this.pump();
    });
  }

  private pump(): void {
    if (this.txBusy || !this.txq.length || this.disposed || this.lbtTimer !== null || this.hold) return;
    this.txq.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
    const item = this.txq[0];
    // Listen before talk: defer while another quiet transmission is in progress (bounded).
    if (this.io.channelBusy?.() && item.deferrals < LBT_MAX_DEFERRALS) {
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
    const air = appAirtimeMs(item.frame, { channel: item.channel, robust: item.robust });
    this.stats.airtimeMs += air;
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
        this.changed();
        item.reject(e);
      } else {
        this.stats.framesOut++;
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
    this.io.transmit(item.frame, { channel: item.channel, robust: item.robust, tail: item.tail }).then(() => finish(), (e: Error) => finish(e));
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

  /** V9.3: how frames to `peer` are sent now (control frames are at least robust). */
  txFor(peer: number, minLevel = 0): { channel: number; robust: boolean; level: number } {
    const p = this.peers.get(peer >>> 0);
    const level = Math.min(TX_LEVELS.length - 1, Math.max(minLevel, p?.txLevel ?? 0));
    return { channel: TX_LEVELS[level].channel, robust: TX_LEVELS[level].robust, level };
  }

  /** V9.3: evidence that `peer` did not hear this device: use the next more robust level (bounded). */
  private raiseTx(peer: number, why: string, used = 1): void {
    const p = this.peers.get(peer >>> 0);
    if (!p) return;
    const now = this.io.now();
    if (now - (p.txRaisedAt ?? -Infinity) < TX_RAISE_MIN_MS) return;
    // `used`: the level the unheard frame actually went out at (control frames are at least 1).
    const cur = Math.max(p.txLevel ?? 0, used);
    if (cur >= TX_LEVELS.length - 1) return;
    p.txLevel = cur + 1;
    p.txRaisedAt = now;
    this.ev(`${p.name} does not seem to hear this device (${why}): frames to it now use ${TX_LEVELS[p.txLevel].label}`);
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
        const tx = o.reliable && o.channel === 0 ? this.txFor(o.dst, g.attempt) : { channel: o.channel, robust: false, level: 0 };
        g.level = tx.level;
        const missing = frames.map((_, i) => i).filter((i) => !(g.acked & (1 << i)));
        const relayedAck = !!frames[0].relay;
        const ackAirMs = appAirtimeMs({ kind: AppKind.Ack, secure: frames[0].secure, src: frames[0].dst, dst: this.id, chan: frames[0].chan, id: 0, payload: new Uint8Array(5 + (frames[0].secure ? AEAD_NONCE + AEAD_TAG : 0)) }, { robust: true });
        const window = TURNAROUND_MS + ACK_JITTER_MS + ackAirMs + RESPONSE_GUARD_MS + (frames.length > 1 ? PARTIAL_ACK_DELAY_MS - TURNAROUND_MS : 0);
        try {
          for (const i of missing) {
            if (g.done) return;
            const last = i === missing[missing.length - 1];
            await this.enqueue(frames[i], msg ? PRIO.text : PRIO.game, tx.channel, { robust: tx.robust, ...(o.reliable && last && !relayedAck ? { awaitMs: window, awaitKey: `ack:${id}` } : {}) });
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
        const ackAir = appAirtimeMs({ kind: AppKind.Ack, secure: frames[0].secure, src: frames[0].dst, dst: this.id, chan: frames[0].chan, id: 0, payload: new Uint8Array(5 + (frames[0].secure ? AEAD_NONCE + AEAD_TAG : 0)) }, { robust: true });
        const wait = TURNAROUND_MS + ACK_JITTER_MS + ackAir + 600 + (relayed ? 2 * (RELAY_HOLD_MAX_MS + appAirtimeMs(frames[frames.length - 1])) : 0);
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
      const tx = roomBand !== null ? { channel: roomBand, robust: true } : this.txFor(to, 1);
      await this.enqueue(frame, PRIO.ack, tx.channel, { robust: tx.robust });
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
        .then((f) => this.enqueue(f, PRIO.text)).catch(() => undefined);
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
    }
    p.lastSeen = now;
    if (direct) p.direct = true;
    if (snrDb !== undefined && direct) p.snrDb = snrDb;
    return p;
  }

  private caps(): number {
    return Cap.Messaging | Cap.Games | Cap.Receipts | Cap.LinkCheck | (this.o.keyFor ? Cap.Secure : 0) | (this.io.armRanging ? Cap.Ranging : 0) | (this.o.relay ? Cap.Relay : 0);
  }

  private wait(ms: number): Promise<void> {
    return new Promise((r) => this.io.setTimer(ms, () => r()));
  }

  private async sendHello(op: number, dst: number, o: { level?: number; awaitMs?: number } = {}): Promise<void> {
    const f = await this.build({ kind: AppKind.Hello, dst, chan: 0, id: this.newId() }, encodeHello({ op, caps: this.caps(), name: this.name, deviceId: this.o.deviceId ?? null }));
    this.stats.hellosOut++;
    const tx = dst === BROADCAST ? { ...TX_LEVELS[Math.min(TX_LEVELS.length - 1, o.level ?? 0)] } : this.txFor(dst, Math.max(1, o.level ?? 0));
    await this.enqueue(f, PRIO.hello, tx.channel, { robust: tx.robust, ...(o.awaitMs ? { awaitMs: o.awaitMs, awaitKey: `hello:${dst}` } : {}) });
  }

  /** V9.3: air time of one HELLO (response windows). */
  private helloAirMs(): number {
    return appAirtimeMs({ kind: AppKind.Hello, secure: false, src: this.id, dst: 0, chan: 0, id: 0, payload: encodeHello({ op: 0, caps: this.caps(), name: this.name, deviceId: this.o.deviceId ?? null }) }, { robust: true });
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
    while (attempts < ANNOUNCE_ATTEMPTS) {
      attempts++;
      this.ev(attempts === 1 ? 'announced this device' : 'nobody answered: announced again after a random back-off');
      // V9.3: the repeat uses the most robust level (17.5–19 kHz): a weak speaker may only get that through.
      await this.sendHello(HelloOp.Announce, BROADCAST, { level: attempts === 1 ? 0 : TX_LEVELS.length - 1, awaitMs: HELLO_REPLY_MIN_MS + HELLO_REPLY_SPREAD_MS + this.helloAirMs() + RESPONSE_GUARD_MS });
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

  /** V9.2: record proof that `src` hears this device. */
  private markHearsUs(src: number, why: string): void {
    // The proof itself was heard directly from `src`: it is a heard device.
    const p = this.touchPeer(src, undefined, true);
    const first = !p.hearsUsAt || this.io.now() - p.hearsUsAt > LINK_FRESH_MS;
    p.hearsUsAt = this.io.now();
    p.txProven = p.txLevel ?? 0;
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
    if (p.hearsUsAt != null && now - p.hearsUsAt < LINK_FRESH_MS) return { state: 'connected', label: 'Connected', detail: 'Two-way: this device hears it, and it answered this device.' };
    if (p.check?.state === 'no-answer' && now - p.check.at < LINK_FRESH_MS) {
      return { state: 'one-way', label: 'One-way: return link unavailable', detail: (p.caps & Cap.LinkCheck) ? 'This device hears it, but it did not answer: it may not hear this device (try moving closer or raising this device’s volume).' : 'This device hears it, but it did not answer the announcement. It runs an older version (V9.2 needed for a full check) or does not answer announcements.' };
    }
    return { state: 'discovered', label: 'Discovered', detail: 'Heard by this device. Whether it hears this device has not been checked yet.' };
  }

  /** V9.3: per-direction evidence for Developer Mode and the connection test. */
  directions(id: number): { incoming: string; outgoing: string; txLabel: string } {
    const p = this.peers.get(id);
    const now = this.io.now();
    if (!p) return { incoming: 'never heard', outgoing: 'unverified', txLabel: TX_LEVELS[0].label };
    const ago = (t: number) => `${Math.max(0, Math.round((now - t) / 1000))} s ago`;
    return {
      incoming: `heard ${ago(p.lastSeen)}${p.snrDb != null ? `, SNR ${p.snrDb.toFixed(0)} dB` : ''}`,
      outgoing: p.hearsUsAt != null ? `confirmed ${ago(p.hearsUsAt)} at ${TX_LEVELS[p.txProven ?? 0].label}` : 'unverified (it has not answered this device)',
      txLabel: TX_LEVELS[this.txFor(id).level].label,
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
    for (let i = 0; i < attempts && !this.disposed; i++) {
      // V9.3: each repeated check is one level more robust; the window keeps the channel free for the answer.
      await this.sendHello(modern ? HelloOp.Check : HelloOp.Announce, modern ? id : BROADCAST, { level: i, awaitMs: modern ? CHECK_TURNAROUND_MS + this.helloAirMs() + RESPONSE_GUARD_MS : undefined });
      await this.wait(modern ? CHECK_WINDOW_MS : ANNOUNCE_WINDOW_MS);
      if ((p.hearsUsAt ?? -Infinity) >= t0) break;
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
      // V9.3: a new check soon after our answer means the answer was not heard.
      if (this.io.now() - last < CHECK_WINDOW_MS * 2) this.raiseTx(f.src, 'it checked again after this device answered');
      this.helloReplied.set(f.src, this.io.now());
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
    const confirmWindow = CHECK_TURNAROUND_MS + this.helloAirMs() + RESPONSE_GUARD_MS;
    const reply = (again: boolean) => {
      const t0 = this.io.now();
      void this.sendHello(HelloOp.Reply, f.src, modern ? { awaitMs: confirmWindow } : {}).then(() => {
        // V9.3: a V9.2+ announcer confirms every answer it hears. No confirmation: answer once more,
        // one level more robust (bounded: one repeat per announcement).
        if (!modern || again) return;
        this.io.setTimer(confirmWindow + 300, () => {
          const pp = this.peers.get(f.src);
          if (!pp || (pp.hearsUsAt ?? -Infinity) >= t0 || this.disposed) return;
          this.raiseTx(f.src, 'no confirmation of this device\'s answer');
          reply(true);
        });
      }, () => undefined);
    };
    this.io.setTimer(wait, () => reply(false));
  }

  forgetPeer(id: number): void {
    this.peers.delete(id);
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
    await this.enqueue(f, PRIO.room);
  }

  async joinRoom(id: number): Promise<void> {
    const r = this.rooms.get(id);
    if (!r) throw new Error('unknown room');
    r.joined = true;
    r.members.set(this.id, this.io.now());
    this.roomConversation(id);
    this.changed();
    const f = await this.build({ kind: AppKind.Room, dst: 0, chan: 0, id: this.newId() }, encodeRoom({ op: RoomOp.Join, room: r.id, band: r.band, name: r.name }));
    await this.enqueue(f, PRIO.room);
  }

  async leaveRoom(id: number): Promise<void> {
    const r = this.rooms.get(id);
    if (!r) return;
    r.joined = false;
    r.members.delete(this.id);
    this.changed();
    const f = await this.build({ kind: AppKind.Room, dst: 0, chan: 0, id: this.newId() }, encodeRoom({ op: RoomOp.Leave, room: r.id, band: r.band, name: r.name }));
    await this.enqueue(f, PRIO.room).catch(() => undefined);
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
      try { await this.enqueue(f, PRIO.receipt); } catch { break; }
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
        void this.build({ kind: AppKind.Receipt, dst: f.src, chan: 0, id: this.newId(), secure: this.canEncryptTo(f.src) }, payload).then((x) => this.enqueue(x, PRIO.receipt)).catch(() => undefined);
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
        await this.enqueue(req, PRIO.range, 0, { robust: true, tail: 'up' });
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
          await this.enqueue(r, PRIO.range, 0, { robust: true });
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
  async receive(data: Uint8Array, meta: { snrDb?: number } = {}): Promise<void> {
    if (this.disposed) return;
    const d = decodeApp(data);
    if (!d.ok) { this.stats.malformed++; return; }
    const f = d.frame;
    if (f.src === this.id) return; // our own transmission heard by our microphone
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
        if (f.dst === this.id && (f.kind === AppKind.Game || f.kind === AppKind.Config || f.kind === AppKind.Room) && f.secure === this.canEncryptTo(f.src)) {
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

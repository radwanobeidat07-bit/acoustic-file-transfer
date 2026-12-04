/**
 * V4 link node: acoustic discovery, targeted connections, persistent logical sessions,
 * file offers, a sequential multi-file queue and bounded session recovery — an optional
 * layer *around* the V3 transfer engine.
 *
 * The node never replaces the modem or the V3 session protocol: each file is still sent
 * by a V3 SenderSession and answered by a V3 ReceiverSession (fast / light / full
 * strategies, Speed–Automatic–Reliability preference, selective repeat, SHA-256). What
 * the node adds is the context around them:
 *
 *   discovery  ── DISCOVER → DISCOVER_RESPONSE in randomised slots (no session needed)
 *   connection ── CONNECT_REQUEST → [user consent] → CONNECT_ACCEPT (+ caps + channel
 *                 report + session id, one message) → CONNECT_CONFIRM (+ report)
 *   session    ── negotiated capabilities, per-direction link cache, measured reports,
 *                 activity-based liveness (no heartbeats)
 *   offers     ── OFFER (≤ 8 files: transfer ids, sizes, names) → [user consent] →
 *                 OFFER_REPLY; only accepted transfer ids are reassembled or answered
 *   transfers  ── V3 sessions, one file at a time, reusing the session's link cache so
 *                 repeated files start on the fast path without a handshake
 *   recovery   ── SESSION_CHECK → SESSION_STATUS (≤ 3 attempts, robust MFSK replies),
 *                 then V3 resume (selective repeat from what the receiver holds)
 *
 * Half-duplex discipline: one file transfer at a time on the shared channel; offers are
 * arbitrated (BUSY, or the higher device id wins simultaneous offers/requests).
 *
 * Nothing here is authenticated or encrypted: ids and names can be spoofed by anyone in
 * earshot. Consent prompts and addressing are non-cryptographic safeguards only.
 */
import type { Frame } from '../frame';
import type { FrameOrigin } from '../../transfer/engine';
import type { ReceiverEvent, TransferReceiver } from '../../transfer/receiver';
import { TransmissionPlan } from '../../transfer/sender';
import { toHex } from '../../utils/bytes';
import type { Preference } from '../adaptive/linkController';
import { CACHE_MAX_AGE_MS, type LinkCache, type StrategyChoice } from '../adaptive/strategy';
import { controlAirtimeMs, renderControlPayload, type ControlLink, type SessionIO } from '../session/air';
import { ControlType, decodeControl, intersectCaps, type Capabilities, type ChannelReport } from '../session/control';
import { reportFromBurst, V3_PROFILE } from '../session/links';
import { ReceiverSession, type ReceiverSessionSnapshot } from '../session/receiverSession';
import { SenderSession, type SenderStats, type Timing } from '../session/senderSession';
import { Q6Plan } from '../../modem/quiet6/plan';
import { chooseQuietProfile, type SessionEvidence } from '../../v7/strategy';
import { QuietFileSender, quietAckFor, type QuietSenderSnapshot } from './quietTransfer';
import { cryptoRandom, randomDeviceId, randomU16, sanitizeName, shortId } from './identity';
import {
  addressee,
  Availability,
  DeclineReason,
  decodeLink,
  encodeLink,
  isLinkPayload,
  LINK_PROTOCOL,
  LINK_PROTOCOL_MIN,
  LINK_TYPE_NAMES,
  LinkType,
  MAX_OFFER_FILES,
  OfferStatus,
  PeerState,
  QuietAckStatus,
  type AvailabilityValue,
  type LinkEnvelope,
  type LinkMessage,
  type OfferFile,
} from './messages';
import { DeviceRegistry, type DeviceState, type NearbyDevice, type SignalQuality } from './registry';
import { ChannelScheduler, type TxPriority } from './scheduler';

// ------------------------------------------------------------------ states
export type ConnState =
  | 'disconnected'
  | 'requested' // we asked a device to connect and wait for its user's decision
  | 'incoming' // a device asked us; our user decides
  | 'connecting' // accepted; waiting for the requester's confirmation
  | 'connected'
  | 'transferring'
  | 'interrupted'
  | 'reconnecting'
  | 'disconnecting'
  | 'expired'
  | 'failed';

/** Allowed transitions (anything else is refused and logged). */
export const TRANSITIONS: Record<ConnState, ConnState[]> = {
  disconnected: ['requested', 'incoming', 'disconnected'],
  requested: ['connected', 'failed', 'disconnected', 'incoming'],
  incoming: ['connecting', 'disconnected', 'incoming'],
  connecting: ['connected', 'transferring', 'failed', 'disconnected'],
  connected: ['transferring', 'reconnecting', 'disconnecting', 'disconnected', 'expired', 'interrupted'],
  transferring: ['connected', 'interrupted', 'reconnecting', 'disconnecting', 'disconnected'],
  interrupted: ['reconnecting', 'connected', 'transferring', 'disconnecting', 'disconnected', 'expired'],
  reconnecting: ['connected', 'transferring', 'interrupted', 'disconnected', 'disconnecting'],
  disconnecting: ['disconnected'],
  expired: ['disconnected', 'requested', 'incoming'],
  failed: ['disconnected', 'requested', 'incoming'],
};

// ------------------------------------------------------------------ options
export interface LinkTiming {
  turnaroundMs: number;
  discoverySlots: number;
  maxDiscoveryRounds: number;
  requestRetryMs: number;
  maxRequestAttempts: number;
  promptTimeoutMs: number;
  confirmTimeoutMs: number;
  offerRetryMs: number;
  maxOfferAttempts: number;
  offerPromptTimeoutMs: number;
  batchIdleMs: number;
  maxReconnectAttempts: number;
  sessionIdleExpiryMs: number;
  /** Distinct connection requests accepted from one device per minute. */
  requestRateLimit: number;
}

export const DEFAULT_LINK_TIMING: LinkTiming = {
  turnaroundMs: 250,
  discoverySlots: 4,
  maxDiscoveryRounds: 3,
  requestRetryMs: 5000,
  maxRequestAttempts: 6,
  promptTimeoutMs: 30000,
  confirmTimeoutMs: 40000,
  offerRetryMs: 5000,
  maxOfferAttempts: 12,
  offerPromptTimeoutMs: 60000,
  batchIdleMs: 45000,
  maxReconnectAttempts: 3,
  sessionIdleExpiryMs: 30 * 60 * 1000,
  requestRateLimit: 3,
};

export interface LinkHost {
  io: SessionIO;
  receiver: TransferReceiver;
  /** Engine data filter: only these transfer ids are reassembled (null = all). */
  setTransferFilter(accept: ((transferId: number) => boolean) | null): void;
  setMfskEnabled(on: boolean): void;
}

export interface LinkNodeOptions {
  host: LinkHost;
  caps: Capabilities;
  name: string;
  amplitude?: number;
  preference?: Preference;
  compression?: 'auto' | 'off';
  maxFileSize: number;
  /** V3 transfer protocol settings used for every file. */
  transferTiming?: Timing;
  transferTurnaroundMs?: number;
  strategy?: StrategyChoice;
  /** V3 sender: status-POLL attempts before a file counts as interrupted (default 6). */
  maxPollRetries?: number;
  /** Reuse link knowledge between files of a session (default true; off = benchmark baseline). */
  reuseSession?: boolean;
  timing?: Partial<LinkTiming>;
  random?: () => number;
  wallClock?: () => number;
  onUpdate?: () => void;
  /**
   * V7 quiet sessions: every link message travels as a quiet V6 control burst and files
   * are sent with the V6 quiet modem (QUIET_POLL / QUIET_ACK feedback after the data)
   * instead of V3 sessions. Nothing audible is ever emitted.
   */
  quiet?: boolean;
  /** Quiet sessions: manual V6 profile key (null = the preference/strategy decides). */
  quietManualProfile?: string | null;
}

// ------------------------------------------------------------------ data model
export interface SessionContext {
  id: number;
  peerId: number;
  peerName: string;
  role: 'initiator' | 'acceptor';
  caps: Capabilities;
  peerCaps: Capabilities;
  establishedAt: number;
  /** Last time anything from the peer was decoded (monotonic ms). */
  lastHeardAt: number;
  /** Acceptor: the requester confirmed (CONFIRM or any session message). */
  confirmed: boolean;
  acceptNonce: number;
  /** The peer's measurement of our signal / ours of the peer's (control band, at connect). */
  reportFromPeer: ChannelReport | null;
  reportOfPeer: ChannelReport | null;
  /** Link knowledge for our transfers to the peer (from the last confirmed file). */
  outCache: LinkCache | null;
  /** Connection only worked over MFSK: ask for robust replies from the first file on. */
  robustControl: boolean;
  /** Request → accept round trip minus air time (ms, measured by the initiator). */
  turnaroundEstimateMs: number | null;
  stats: { filesOut: number; filesIn: number; cacheHits: number; cacheInvalidations: number; reconnects: number; reconnectFailures: number };
  /** Quiet sessions: evidence from the previous outgoing file (drives the V7 strategy). */
  quietEvidence: SessionEvidence | null;
}

export type QueueState = 'preparing' | 'pending' | 'offered' | 'accepted' | 'sending' | 'interrupted' | 'complete' | 'failed' | 'declined' | 'cancelled' | 'skipped';

export interface QueueItem {
  qid: number;
  name: string;
  mime: string;
  size: number;
  transferId: number;
  sha256: string | null;
  state: QueueState;
  detail: string;
  offerId: number | null;
  acked: number;
  packetCount: number;
  ackedBytes: number;
  payloadBytes: number;
  strategy: string | null;
  cacheUsed: boolean;
  escalated: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  /** Start of this file's V3 session → receiver confirmation (ms, measured). */
  confirmedMs: number | null;
  setupMs: number | null;
  firstInSession: boolean;
}

export type IncomingState = 'offered' | 'accepted' | 'receiving' | 'verified' | 'declined' | 'cancelled' | 'failed';

export interface IncomingItem {
  transferId: number;
  name: string;
  size: number;
  offerId: number;
  state: IncomingState;
  received: number;
  packetCount: number;
  sha256: string | null;
  verifiedAt: number | null;
}

export interface LinkEvent {
  /** Monotonic ms of this device. */
  t: number;
  event: string;
  detail?: string;
  /** Air time of a transmission (ms, from rendered samples). */
  airMs?: number;
  bytes?: number;
  link?: string;
}

export interface LinkMetrics {
  discoveryScans: number;
  /** Duration of each completed scan (ms, measured). */
  discoveryDurationsMs: number[];
  discoveryRounds: number;
  discoveryRequestAirMs: number;
  discoveryResponseAirMs: number;
  discoveryFramesSent: number;
  discoveryResponsesHeard: number;
  /** Preambles/bursts heard in response windows that yielded no decodable response (collision evidence). */
  collisionEvidence: number;
  responderDeferrals: number;
  connectAttempts: number;
  /** Request sent → session established (ms, measured, initiator). */
  connectDurationsMs: number[];
  /** Capability exchange is part of CONNECT_REQUEST/ACCEPT: its air time (ms). */
  capabilityExchangeAirMs: number;
  reconnectDurationsMs: number[];
  cacheHits: number;
  cacheInvalidations: number;
  sessionReuseEvents: number;
  linkControlAirMs: number;
  linkControlFrames: number;
  /** Batch: OFFER sent → last file settled (ms, measured). */
  queueDurationsMs: number[];
}

export interface LinkSnapshot {
  me: { id: string; name: string; discoverable: boolean };
  state: ConnState;
  statusText: string;
  failure: string | null;
  scanning: { round: number; maxRounds: number; heard: number; startedAt: number; windowEndsAt: number | null } | null;
  nearby: Array<Omit<NearbyDevice, 'id'> & { id: string; rawId: number; state: DeviceState; ageMs: number }>;
  incomingRequest: { from: string; rawFrom: number; name: string; expiresInMs: number } | null;
  outgoingRequest: { to: string; name: string; attempt: number; maxAttempts: number } | null;
  session: {
    id: string;
    peerId: string;
    peerName: string;
    role: SessionContext['role'];
    establishedAgoMs: number;
    lastHeardAgoMs: number;
    confirmed: boolean;
    cacheValid: boolean;
    robustControl: boolean;
    turnaroundEstimateMs: number | null;
    stats: SessionContext['stats'];
  } | null;
  incomingOffer: { offerId: number; files: OfferFile[]; totalBytes: number; expiresInMs: number } | null;
  queue: QueueItem[];
  incoming: IncomingItem[];
  channel: 'free' | 'out' | 'in';
  /** V7: this node runs a quiet session (all control and data in the quiet band). */
  quiet: boolean;
  active: SenderStats | null;
  /** V7 quiet session: the file being sent. */
  quietActive: QuietSenderSnapshot | null;
  receiver: ReceiverSessionSnapshot | null;
  metrics: LinkMetrics;
  scheduler: ChannelScheduler['stats'];
  timeline: LinkEvent[];
  log: Array<{ t: number; message: string }>;
}

interface Scan {
  reqId: number;
  round: number;
  slots: number;
  slotMs: number;
  startedAt: number;
  windowEndsAt: number | null;
  heard: Set<number>;
  syncsInWindow: number;
  responsesInWindow: number;
  timer: number | null;
  inWindow: boolean;
}

interface Outgoing {
  to: number;
  name: string;
  nonce: number;
  attempts: number;
  startedAt: number;
  firstTxEnd: number | null;
  timer: number | null;
}

interface IncomingRequest {
  from: number;
  name: string;
  nonce: number;
  caps: Capabilities;
  protocol: number;
  report: ChannelReport | null;
  link: ControlLink;
  at: number;
  timer: number | null;
}

interface OfferOut {
  offerId: number;
  qids: number[];
  attempts: number;
  sentAt: number;
  timer: number | null;
  accepted: boolean;
}

interface OfferIn {
  offerId: number;
  files: OfferFile[];
  at: number;
  decided: number | null; // OfferStatus
  timer: number | null;
  link: ControlLink;
}

const HEX = (n: number) => shortId(n);
/** Quiet sessions: allowance for the trailing META burst after the last DATA packet (ms). */
const QUIET_TAIL_MS = 700;
const linkOfOrigin = (o: FrameOrigin): ControlLink => (o.kind === 'ofdm' ? 'ofdm' : o.profileId === 1 ? 'mfsk-robust' : 'mfsk');

export class LinkNode {
  // identity
  private myId: number;
  private name: string;
  private discoverable = false;
  // components
  readonly registry: DeviceRegistry;
  readonly scheduler: ChannelScheduler;
  private readonly t: LinkTiming;
  private readonly io: SessionIO;
  private readonly rnd: () => number;
  private readonly amplitude: number;
  private preference: Preference;
  // state
  state: ConnState = 'disconnected';
  private failure: string | null = null;
  private seq = 0;
  private scan: Scan | null = null;
  private outgoing: Outgoing | null = null;
  private incoming: IncomingRequest | null = null;
  private session: SessionContext | null = null;
  private confirmTimer: number | null = null;
  private expiryTimer: number | null = null;
  private recentDecisions = new Map<string, { at: number; msg: LinkMessage; link: ControlLink }>();
  private requestHistory = new Map<number, Array<{ nonce: number; at: number }>>();
  private answeredDiscover = new Map<string, number>();
  private sentKeys = new Map<string, number>();
  private lastSyncAt = -Infinity;
  private respondedRecentlyAt = -Infinity;
  // transfers
  private queue: QueueItem[] = [];
  private plans = new Map<number, TransmissionPlan | Q6Plan>();
  private quietSender: QuietFileSender | null = null;
  private quietBytes = new Map<number, { name: string; mime: string; bytes: Uint8Array }>();
  private nextQid = 1;
  private offerOut: OfferOut | null = null;
  private offerIn: OfferIn | null = null;
  private incomingItems: IncomingItem[] = [];
  private allowedIncoming = new Set<number>();
  private channel: 'free' | 'out' | 'in' = 'free';
  private activeSender: SenderSession | null = null;
  private activeQid: number | null = null;
  private rxSession: ReceiverSession | null = null;
  private batchIdleTimer: number | null = null;
  private batchStartedAt: number | null = null;
  private busyRetryTimer: number | null = null;
  private filesSentInSession = 0;
  // recovery
  private reconnect: { attempt: number; nonce: number; startedAt: number; timer: number | null } | null = null;
  // diagnostics
  readonly timeline: LinkEvent[] = [];
  readonly log: Array<{ t: number; message: string }> = [];
  readonly metrics: LinkMetrics = {
    discoveryScans: 0,
    discoveryDurationsMs: [],
    discoveryRounds: 0,
    discoveryRequestAirMs: 0,
    discoveryResponseAirMs: 0,
    discoveryFramesSent: 0,
    discoveryResponsesHeard: 0,
    collisionEvidence: 0,
    responderDeferrals: 0,
    connectAttempts: 0,
    connectDurationsMs: [],
    capabilityExchangeAirMs: 0,
    reconnectDurationsMs: [],
    cacheHits: 0,
    cacheInvalidations: 0,
    sessionReuseEvents: 0,
    linkControlAirMs: 0,
    linkControlFrames: 0,
    queueDurationsMs: [],
  };

  constructor(private readonly o: LinkNodeOptions) {
    this.t = { ...DEFAULT_LINK_TIMING, ...(o.timing ?? {}) };
    this.io = o.host.io;
    this.rnd = o.random ?? cryptoRandom;
    this.amplitude = o.amplitude ?? 0.7;
    this.preference = o.preference ?? 'auto';
    this.name = sanitizeName(o.name);
    this.myId = randomDeviceId(this.rnd);
    this.registry = new DeviceRegistry();
    this.scheduler = new ChannelScheduler(this.io, 8);
    // Outside a session nothing is reassembled: data frames from strangers are ignored.
    o.host.setTransferFilter((id) => this.allowedIncoming.has(id));
    o.host.setMfskEnabled(!o.quiet);
  }

  // ================================================================== public API
  get id(): number {
    return this.myId;
  }

  get displayName(): string {
    return this.name;
  }

  setName(name: string): void {
    this.name = sanitizeName(name);
    this.update();
  }

  setPreference(p: Preference): void {
    this.preference = p;
    this.update();
  }

  /** Discoverable devices answer DISCOVER and accept connection requests. */
  setDiscoverable(on: boolean): void {
    if (on === this.discoverable) return;
    this.discoverable = on;
    if (on) {
      if (!this.session && !this.outgoing && !this.incoming) this.rotateId('discoverability enabled');
      this.note('Discoverable: answering discovery requests and connection requests');
    } else {
      this.note('No longer discoverable');
      // Tell scanners that recently heard us, once, so their lists do not show us as available.
      if (this.io.now() - this.respondedRecentlyAt < 2 * 60 * 1000 && !this.session) this.sendLink({ type: LinkType.DeviceUnavailable }, 0, 'ofdm', 'discovery');
    }
    this.update();
  }

  get isDiscoverable(): boolean {
    return this.discoverable;
  }

  /** Active discovery (bounded rounds). Refused while a file transfer occupies the channel. */
  startScan(): string | null {
    if (this.channel !== 'free' || this.state === 'transferring') return 'A file transfer is using the acoustic channel — scan after it finishes.';
    if (this.scan) return null;
    this.registry.newScan();
    this.metrics.discoveryScans++;
    const slotMs = this.slotMs();
    this.scan = { reqId: randomU16(this.rnd), round: 0, slots: this.t.discoverySlots, slotMs, startedAt: this.io.now(), windowEndsAt: null, heard: new Set(), syncsInWindow: 0, responsesInWindow: 0, timer: null, inWindow: false };
    this.ev('scan-start', `slots ${this.t.discoverySlots} × ${slotMs} ms`);
    void this.scanRound();
    this.update();
    return null;
  }

  stopScan(): void {
    if (!this.scan) return;
    this.finishScan('stopped by user');
  }

  /** Ask a discovered device to connect. */
  connect(deviceId: number): string | null {
    const d = this.registry.get(deviceId);
    if (!d) return 'Unknown device — scan again.';
    if (d.idConflict) return 'Two devices answered with the same temporary identifier — scan again.';
    if (this.session) return 'Already in a session — disconnect first.';
    if (this.outgoing || this.incoming) return 'A connection request is already in progress.';
    if (this.scan) this.finishScan('connecting');
    if (!this.go('requested')) return 'Cannot connect in the current state.';
    this.failure = null;
    this.outgoing = { to: deviceId, name: d.name, nonce: randomU16(this.rnd), attempts: 0, startedAt: this.io.now(), firstTxEnd: null, timer: null };
    this.registry.setConnection(deviceId, 'connecting');
    this.metrics.connectAttempts++;
    this.ev('connect-request', `to ${d.name} (${HEX(deviceId)})`);
    void this.sendRequest();
    return null;
  }

  /** Withdraw our pending connection request. */
  cancelConnect(): void {
    const og = this.outgoing;
    if (!og) return;
    this.clear(og.timer);
    this.outgoing = null;
    this.registry.setConnection(og.to, 'none');
    this.sendLink({ type: LinkType.Disconnect, to: og.to, sessionId: 0, nonce: og.nonce }, 0, 'ofdm', 'control');
    this.note('Connection request cancelled');
    this.go('disconnected');
    this.update();
  }

  acceptIncoming(): void {
    const r = this.incoming;
    if (!r || this.state !== 'incoming') return;
    this.clear(r.timer);
    this.incoming = null;
    let sessionId = randomDeviceId(this.rnd);
    if (sessionId === this.myId) sessionId ^= 0x5a5a5a5a;
    const caps = intersectCaps(this.o.caps, r.caps);
    this.startSession({ id: sessionId, peerId: r.from, peerName: r.name, role: 'acceptor', caps, peerCaps: r.caps, confirmed: false, acceptNonce: r.nonce, reportOfPeer: r.report, reportFromPeer: null, robust: r.link !== 'ofdm' });
    this.go('connecting');
    const msg: LinkMessage = { type: LinkType.ConnectAccept, to: r.from, nonce: r.nonce, sessionId, caps: this.o.caps, report: r.report };
    this.remember(r.from, r.nonce, msg, r.link);
    this.reply(msg, sessionId, r.link, 'control');
    this.note(`Accepted connection from “${r.name}” — waiting for its confirmation`);
    this.confirmTimer = this.io.setTimer(this.t.confirmTimeoutMs, () => {
      this.confirmTimer = null;
      if (this.session && !this.session.confirmed) {
        this.note('The requesting device never confirmed the connection');
        this.endSession('failed', 'The requesting device did not confirm the connection.');
      }
    });
    this.update();
  }

  declineIncoming(): void {
    const r = this.incoming;
    if (!r) return;
    this.clear(r.timer);
    this.incoming = null;
    const msg: LinkMessage = { type: LinkType.ConnectDecline, to: r.from, nonce: r.nonce, reason: DeclineReason.User };
    this.remember(r.from, r.nonce, msg, r.link);
    this.reply(msg, 0, r.link, 'control');
    this.note(`Declined connection from “${r.name}”`);
    this.go('disconnected');
    this.update();
  }

  disconnect(): void {
    const s = this.session;
    if (!s) {
      if (this.outgoing) this.cancelConnect();
      return;
    }
    this.go('disconnecting');
    if (this.activeSender && !['complete', 'failed', 'cancelled'].includes(this.activeSender.state)) this.activeSender.cancel();
    this.quietSender?.cancel();
    this.sendLink({ type: LinkType.Disconnect, to: s.peerId, sessionId: s.id, nonce: randomU16(this.rnd) }, s.id, s.robustControl ? 'mfsk' : 'ofdm', 'control');
    this.note('Disconnected');
    this.endSession('disconnected', null);
  }

  /** Add files to the outgoing queue (offered in batches once connected and the channel is free). */
  async enqueue(files: Array<{ name: string; mime: string; bytes: Uint8Array }>): Promise<number[]> {
    const qids: number[] = [];
    for (const f of files) {
      const qid = this.nextQid++;
      const item: QueueItem = {
        qid,
        name: f.name,
        mime: f.mime,
        size: f.bytes.length,
        transferId: 0,
        sha256: null,
        state: 'preparing',
        detail: 'Preparing (SHA-256, compression)…',
        offerId: null,
        acked: 0,
        packetCount: 0,
        ackedBytes: 0,
        payloadBytes: 0,
        strategy: null,
        cacheUsed: false,
        escalated: false,
        startedAt: null,
        finishedAt: null,
        confirmedMs: null,
        setupMs: null,
        firstInSession: false,
      };
      this.queue.push(item);
      qids.push(qid);
      if (f.bytes.length > this.o.maxFileSize) {
        item.state = 'failed';
        item.detail = `Larger than the ${this.o.maxFileSize}-byte limit`;
        continue;
      }
      try {
        if (this.o.quiet) {
          const d = chooseQuietProfile({ size: f.bytes.length, preference: this.preference, manualProfile: this.o.quietManualProfile ?? null, session: this.session?.quietEvidence ?? null });
          const plan = await Q6Plan.create({ name: f.name, mime: f.mime, bytes: f.bytes }, { profile: d.profile, maxFileSize: this.o.maxFileSize, compression: this.o.compression ?? 'auto', tid: 1 + Math.floor(this.rnd() * 0xfffe) });
          this.plans.set(qid, plan);
          this.quietBytes.set(qid, f);
          item.transferId = (0x51600000 | plan.info.tid) >>> 0;
          item.sha256 = toHex(plan.info.sha256);
          item.packetCount = plan.packetCount;
          item.payloadBytes = plan.info.payloadSize;
          item.strategy = d.profile.name;
        } else {
          const plan = await TransmissionPlan.create(
            { name: f.name, mime: f.mime, bytes: f.bytes },
            { profile: V3_PROFILE, packetSize: V3_PROFILE.packetSize, metaInterval: 1 << 30, maxFileSize: this.o.maxFileSize, compression: this.o.compression ?? 'auto' },
          );
          this.plans.set(qid, plan);
          item.transferId = plan.transferId;
          item.sha256 = toHex(plan.meta.sha256);
          item.packetCount = plan.meta.packetCount;
          item.payloadBytes = plan.meta.fileSize;
        }
        if (item.state === 'preparing') {
          item.state = 'pending';
          item.detail = 'Waiting to be offered';
        }
      } catch (e) {
        item.state = 'failed';
        item.detail = `Could not prepare: ${(e as Error).message}`;
      }
    }
    this.update();
    this.pumpQueue();
    return qids;
  }

  /** Remove a file that has not been offered yet; skip one accepted but not started. */
  removeItem(qid: number): void {
    const it = this.queue.find((q) => q.qid === qid);
    if (!it) return;
    if (it.state === 'pending' || it.state === 'preparing' || it.state === 'failed' || it.state === 'declined' || it.state === 'cancelled' || it.state === 'complete' || it.state === 'skipped') {
      this.queue = this.queue.filter((q) => q.qid !== qid);
      this.plans.delete(qid);
      this.quietBytes.delete(qid);
    } else if (it.state === 'accepted' || it.state === 'offered') {
      it.state = 'skipped';
      it.detail = 'Removed from the batch';
    }
    this.update();
  }

  /** Cancel the file being sent (the queue continues with the next one). */
  cancelActive(): void {
    if (this.quietSender) {
      this.quietSender.cancel();
      return;
    }
    if (this.activeSender && !['complete', 'failed', 'cancelled'].includes(this.activeSender.state)) this.activeSender.cancel();
    this.onSenderUpdate();
  }

  /** Cancel the active file and everything still waiting. */
  cancelQueue(): void {
    for (const q of this.queue) if (['pending', 'offered', 'accepted', 'preparing', 'interrupted'].includes(q.state)) {
      q.state = 'cancelled';
      q.detail = 'Queue cancelled';
    }
    if (this.offerOut && !this.offerOut.accepted) {
      this.clear(this.offerOut.timer);
      this.offerOut = null;
      if (this.channel === 'out') this.channel = 'free';
    }
    this.cancelActive();
    this.update();
  }

  /** Put failed/cancelled/declined files back in the queue (same transfer id: the receiver resumes what it holds). */
  retryItem(qid: number): void {
    const it = this.queue.find((q) => q.qid === qid);
    if (!it || !this.plans.has(qid) || !['failed', 'cancelled', 'declined', 'interrupted', 'skipped'].includes(it.state)) return;
    it.state = 'pending';
    it.detail = 'Waiting to be offered again';
    it.offerId = null;
    this.update();
    this.pumpQueue();
  }

  acceptOffer(): void {
    this.decideOffer(OfferStatus.Accept);
  }

  declineOffer(): void {
    this.decideOffer(OfferStatus.Decline);
  }

  /** On-demand liveness check of the session (one SESSION_CHECK). */
  checkConnection(): void {
    if (!this.session || this.channel !== 'free' || this.reconnect) return;
    this.startReconnect(false);
  }

  /** Engineering: emit one DEVICE_ANNOUNCE (passive discovery is otherwise off — see docs/V4.md). */
  announceOnce(): void {
    this.sendLink({ type: LinkType.DeviceAnnounce, status: this.availability(), protocol: LINK_PROTOCOL, capFlags: this.o.caps.flags, name: this.name }, 0, 'ofdm', 'discovery');
  }

  /** Retry recovery after it gave up (user action). */
  retryRecovery(): void {
    if (this.state === 'interrupted' && this.session) this.startReconnect(true);
  }

  /** Stop automatic recovery (user action). */
  cancelRecovery(): void {
    if (!this.reconnect) return;
    this.clear(this.reconnect.timer);
    this.reconnect = null;
    this.note('Recovery cancelled by user');
    this.go('interrupted');
    this.update();
  }

  /** Tear everything down without transmitting (worker shutdown / mode switch). */
  dispose(): void {
    this.activeSender?.dispose();
    for (const t of [this.scan?.timer, this.outgoing?.timer, this.incoming?.timer, this.confirmTimer, this.expiryTimer, this.offerOut?.timer, this.offerIn?.timer, this.batchIdleTimer, this.busyRetryTimer, this.reconnect?.timer]) this.clear(t ?? null);
    this.o.host.setTransferFilter(null);
  }

  // ================================================================== inputs
  /** A CONTROL frame was decoded. Returns true if it was a V4 link message. */
  handleControl(frame: Frame, origin: FrameOrigin): boolean {
    if (!isLinkPayload(frame.payload)) {
      this.routeV3(frame, origin);
      return false;
    }
    const r = decodeLink(frame.payload);
    if (!r.ok) {
      this.note(`Ignored malformed link message: ${r.reason}`);
      return true;
    }
    const env = r.env;
    const key = `${frame.transferId}:${frame.seq}`;
    if (env.from === this.myId) {
      if (this.sentKeys.has(key)) return true; // our own transmission heard through the air
      // Another device uses our temporary id: pick a new one (only safe outside a session).
      if (!this.session && !this.outgoing && !this.incoming) this.rotateId('identifier collision with another device');
      return true;
    }
    const to = addressee(env.msg);
    if (to !== 0 && to !== this.myId) {
      // Physically heard, but addressed to another device: ignore (not an error).
      this.ev('ignored', `${LINK_TYPE_NAMES[env.msg.type]} for ${HEX(to)}`);
      return true;
    }
    this.ev('rx', `${LINK_TYPE_NAMES[env.msg.type] ?? env.msg.type} from ${HEX(env.from)}`, undefined, undefined, linkOfOrigin(origin));
    if (this.session && env.from === this.session.peerId) this.session.lastHeardAt = this.io.now();
    this.dispatch(env, frame, origin);
    this.update();
    return true;
  }

  handleSync(link: 'ofdm' | 'mfsk' | 'q6'): void {
    // A quiet node only counts quiet preambles (and vice versa) as channel activity.
    if ((link === 'q6') !== !!this.o.quiet) return;
    this.lastSyncAt = this.io.now();
    if (this.scan?.inWindow) this.scan.syncsInWindow++;
    if (link !== 'q6') this.activeSender?.handleSync(link);
  }

  handleBurst(info: Parameters<ReceiverSession['handleBurst']>[0], transferIds: number[]): void {
    this.rxSession?.handleBurst(info, transferIds);
  }

  handleReceiverEvent(e: ReceiverEvent): void {
    this.rxSession?.handleReceiverEvent(e);
    if (!('transferId' in e) || e.transferId === null) return;
    const it = this.incomingItems.find((x) => x.transferId === e.transferId);
    if (!it) return;
    if (e.kind === 'packet' || e.kind === 'meta') {
      if (it.state === 'accepted') it.state = 'receiving';
      const info = this.o.host.receiver.transferInfo(it.transferId);
      it.received = info?.received ?? it.received;
      it.packetCount = info?.meta?.packetCount ?? it.packetCount;
      this.touchBatch();
    } else if (e.kind === 'verified') {
      // Quiet session: confirm at once (round 0) — the sender then needs no POLL. Wait for
      // the sender's trailing META burst of a multi-packet pass to end first.
      if (this.o.quiet && this.session && it.state !== 'verified') {
        const s = this.session;
        const peer = s.peerId;
        const tail = e.meta.packetCount > 1 ? QUIET_TAIL_MS : 0;
        this.io.setTimer(tail, () => {
          if (this.session === s) this.reply({ type: LinkType.QuietAck, to: peer, sessionId: s.id, transferId: it.transferId, round: 0, status: QuietAckStatus.Verified, ranges: [] }, s.id, 'q6', 'transfer');
        });
      }
      it.state = 'verified';
      it.sha256 = toHex(e.meta.sha256);
      it.received = it.packetCount = e.meta.packetCount;
      it.verifiedAt = this.io.now();
      if (this.session) this.session.stats.filesIn++;
      this.ev('file-verified', `${it.name} (SHA-256 ${it.sha256.slice(0, 12)}…)`);
      this.maybeFinishIncomingBatch();
    } else if (e.kind === 'failed') {
      this.ev('file-verify-failed', it.name);
    }
    this.update();
  }

  /** Whether MFSK detectors are needed (they cost CPU; the receiver side always needs them). */
  get listensForMfsk(): boolean {
    if (this.o.quiet) return false;
    if (this.activeSender && this.channel === 'out') return this.activeSender.listensForMfsk || !!this.reconnect;
    return true;
  }

  // ================================================================== dispatch
  private dispatch(env: LinkEnvelope, frame: Frame, origin: FrameOrigin): void {
    const m = env.msg;
    const from = env.from;
    switch (m.type) {
      case LinkType.Discover:
        this.onDiscover(from, m, origin);
        break;
      case LinkType.DiscoverResponse:
        this.onDiscoverResponse(from, m, origin);
        break;
      case LinkType.DeviceAnnounce:
        this.registry.observe(this.io.now(), { id: from, name: m.name, advertised: m.status, protocol: m.protocol, capFlags: m.capFlags, signal: this.signalOf(origin) });
        break;
      case LinkType.DeviceUnavailable:
        if (this.session?.peerId !== from) this.registry.remove(from);
        break;
      case LinkType.ConnectRequest:
        this.onConnectRequest(from, m, origin);
        break;
      case LinkType.ConnectAccept:
        this.onConnectAccept(from, m, origin);
        break;
      case LinkType.ConnectDecline:
      case LinkType.ConnectBusy:
        this.onConnectRefused(from, m);
        break;
      case LinkType.ConnectConfirm:
        if (this.session && this.session.peerId === from && m.sessionId === this.session.id) {
          this.confirmSession('CONNECT_CONFIRM');
          if (m.report) this.session.reportFromPeer = m.report;
        }
        break;
      case LinkType.Disconnect:
        this.onDisconnect(from, m);
        break;
      case LinkType.SessionCheck:
        this.onSessionCheck(from, m, origin);
        break;
      case LinkType.SessionStatus:
        this.onSessionStatus(from, m);
        break;
      case LinkType.Offer:
        this.onOffer(from, m, origin);
        break;
      case LinkType.OfferReply:
        this.onOfferReply(from, m);
        break;
      case LinkType.BatchDone:
        if (this.validSession(from, m.sessionId) && this.offerIn?.offerId === m.offerId) this.finishIncomingBatch('sender finished the batch');
        break;
      case LinkType.QuietPoll:
        this.onQuietPoll(from, m);
        break;
      case LinkType.QuietAck:
        if (this.validSession(from, m.sessionId) && this.quietSender && this.quietSender.transferId === m.transferId >>> 0) this.quietSender.handleAck(m.status, m.ranges, m.round);
        break;
    }
    void frame;
  }

  /** V3 session traffic: to our sender (replies) and our receiver (requests, gated by consent). */
  private routeV3(frame: Frame, origin: FrameOrigin): void {
    this.activeSender?.handleControl(frame, origin);
    if (this.rxSession && this.allowedIncoming.has(frame.transferId)) {
      if (this.session) this.session.lastHeardAt = this.io.now();
      const r = decodeControl(frame.payload);
      if (r.ok && r.env.direction === 'toReceiver' && r.env.msg.type === ControlType.Cancel) {
        const it = this.incomingItems.find((x) => x.transferId === frame.transferId);
        if (it && it.state !== 'verified') {
          it.state = 'cancelled';
          this.ev('file-cancelled-by-sender', it.name);
        }
        this.maybeFinishIncomingBatch();
      }
      this.touchBatch();
      this.rxSession.handleControl(frame, origin);
    }
  }

  // ================================================================== discovery
  private slotMs(): number {
    // A response with the longest name, plus guard for decode latency and device latency jitter.
    return Math.ceil((controlAirtimeMs(this.cl('ofdm'), 6 + 7 + 1 + 24) + 250) / 10) * 10;
  }

  private async scanRound(): Promise<void> {
    const sc = this.scan;
    if (!sc) return;
    sc.round++;
    this.metrics.discoveryRounds++;
    sc.syncsInWindow = 0;
    sc.responsesInWindow = 0;
    const suppress = [...sc.heard].slice(0, 8);
    const msg: LinkMessage = { type: LinkType.Discover, reqId: sc.reqId, round: sc.round, slots: sc.slots, slotMs: sc.slotMs, suppress };
    this.ev('discover', `round ${sc.round}: ${sc.slots} slots × ${sc.slotMs} ms, suppressing ${suppress.length}`);
    const air = await this.sendLink(msg, sc.reqId, 'ofdm', 'discovery');
    if (this.scan !== sc) return;
    this.metrics.discoveryRequestAirMs += air;
    // Response window starts when our request has finished playing.
    const windowMs = this.t.turnaroundMs + sc.slots * sc.slotMs + 1200;
    sc.inWindow = true;
    sc.windowEndsAt = this.io.now() + windowMs;
    sc.timer = this.io.setTimer(windowMs, () => {
      sc.timer = null;
      sc.inWindow = false;
      this.afterRound(sc);
    });
    this.update();
  }

  private afterRound(sc: Scan): void {
    if (this.scan !== sc) return;
    // Preambles heard in the window that did not become a decoded response: collision (or noise) evidence.
    const evidence = Math.max(0, sc.syncsInWindow - sc.responsesInWindow);
    this.metrics.collisionEvidence += evidence;
    this.ev('round-end', `round ${sc.round}: ${sc.responsesInWindow} responses, ${evidence} undecodable preamble(s)`);
    const more = sc.round < this.t.maxDiscoveryRounds && (evidence > 0 || (sc.heard.size === 0 && sc.round < 2));
    if (more && this.channel === 'free') {
      if (evidence > 0) sc.slots = Math.min(16, sc.slots * 2); // binary exponential backoff of the window
      void this.scanRound();
    } else this.finishScan(`${sc.heard.size} device(s) found`);
  }

  private finishScan(why: string): void {
    const sc = this.scan;
    if (!sc) return;
    this.clear(sc.timer);
    this.scan = null;
    this.scheduler.flush('discovery');
    const ms = this.io.now() - sc.startedAt;
    this.metrics.discoveryDurationsMs.push(ms);
    this.ev('scan-end', `${why} in ${(ms / 1000).toFixed(1)} s, ${sc.round} round(s)`);
    this.note(`Discovery finished: ${why}`);
    this.update();
  }

  private onDiscover(from: number, m: Extract<LinkMessage, { type: 1 }>, origin: FrameOrigin): void {
    if (!this.discoverable) return;
    if (m.suppress.includes(this.myId)) return; // the scanner already heard us
    if (this.channel !== 'free' || this.state === 'transferring' || this.state === 'reconnecting') return; // never talk over a transfer
    const key = `${from}:${m.reqId}:${m.round}`;
    if (this.answeredDiscover.has(key)) return;
    this.answeredDiscover.set(key, this.io.now());
    if (this.answeredDiscover.size > 64) this.answeredDiscover.delete(this.answeredDiscover.keys().next().value!);
    const link = linkOfOrigin(origin);
    const decodedAt = this.io.now();
    let slot = Math.floor(this.rnd() * m.slots);
    let deferred = false;
    const fire = () => {
      // Carrier sense (best effort): something started very recently → move to a later free slot once.
      const recent = this.io.now() - this.lastSyncAt < 300;
      if ((recent || this.scheduler.busy) && !deferred && slot < m.slots - 1) {
        deferred = true;
        this.metrics.responderDeferrals++;
        const newSlot = slot + 1 + Math.floor(this.rnd() * (m.slots - 1 - slot));
        this.ev('discover-defer', `slot ${slot} → ${newSlot} (channel busy)`);
        const wait = decodedAt + this.t.turnaroundMs + newSlot * m.slotMs - this.io.now();
        slot = newSlot;
        this.io.setTimer(Math.max(1, wait), fire);
        return;
      }
      if (this.channel !== 'free' || !this.discoverable) return;
      this.respondedRecentlyAt = this.io.now();
      void this.sendLink({ type: LinkType.DiscoverResponse, reqId: m.reqId, round: m.round, status: this.availability(), protocol: LINK_PROTOCOL, capFlags: this.o.caps.flags, name: this.name }, m.reqId, link, 'discovery').then((air) => {
        this.metrics.discoveryResponseAirMs += air;
      });
    };
    this.ev('discover-heard', `from ${HEX(from)}; answering in slot ${slot}/${m.slots}`);
    this.io.setTimer(this.t.turnaroundMs + slot * m.slotMs, fire);
  }

  private onDiscoverResponse(from: number, m: Extract<LinkMessage, { type: 2 }>, origin: FrameOrigin): void {
    const sc = this.scan;
    const now = this.io.now();
    this.registry.observe(now, { id: from, name: m.name, advertised: m.status, protocol: m.protocol, capFlags: m.capFlags, signal: this.signalOf(origin) }, sc && sc.reqId === m.reqId ? `${sc.reqId}:${m.round}` : undefined);
    if (sc && sc.reqId === m.reqId) {
      if (!sc.heard.has(from)) this.metrics.discoveryResponsesHeard++;
      sc.heard.add(from);
      if (sc.inWindow) sc.responsesInWindow++;
    }
  }

  private availability(): AvailabilityValue {
    if (this.session) return Availability.Connected;
    if (this.incoming || this.outgoing) return Availability.Busy;
    return Availability.Available;
  }

  private signalOf(origin: FrameOrigin): SignalQuality | null {
    if (origin.kind === 'ofdm' && origin.burst) return { snrDb: origin.burst.snrDb, sync: origin.burst.syncScore, link: 'OFDM control' };
    return null;
  }

  // ================================================================== connection
  private async sendRequest(): Promise<void> {
    const og = this.outgoing;
    if (!og || this.state !== 'requested') return;
    og.attempts++;
    if (og.attempts > this.t.maxRequestAttempts) {
      this.outgoing = null;
      this.registry.setConnection(og.to, 'failed');
      this.registry.markUnresponsive(og.to);
      this.failure = `No answer from “${og.name}”. It may be out of range, not discoverable, or its user did not respond.`;
      this.note(this.failure);
      this.go('failed');
      this.update();
      return;
    }
    // The first attempts use the OFDM control band; later ones the robust V1 MFSK link.
    const link: ControlLink = og.attempts <= 3 ? 'ofdm' : 'mfsk';
    const msg: LinkMessage = { type: LinkType.ConnectRequest, to: og.to, nonce: og.nonce, protocol: LINK_PROTOCOL, caps: this.o.caps, name: this.name };
    const air = await this.sendLink(msg, 0, link, 'control');
    if (this.outgoing !== og) return;
    this.metrics.capabilityExchangeAirMs += air;
    og.firstTxEnd ??= this.io.now();
    og.timer = this.io.setTimer(this.t.requestRetryMs + (link === 'ofdm' ? 0 : 2000), () => {
      og.timer = null;
      if (this.outgoing === og) void this.sendRequest();
    });
    this.update();
  }

  private rateLimited(from: number, nonce: number): boolean {
    const now = this.io.now();
    const h = (this.requestHistory.get(from) ?? []).filter((x) => now - x.at < 60000);
    if (!h.some((x) => x.nonce === nonce)) h.push({ nonce, at: now });
    this.requestHistory.set(from, h);
    return h.length > this.t.requestRateLimit;
  }

  private remember(peer: number, nonce: number, msg: LinkMessage, link: ControlLink): void {
    this.recentDecisions.set(`${peer}:${nonce}`, { at: this.io.now(), msg, link });
    for (const [k, v] of this.recentDecisions) if (this.io.now() - v.at > 120000) this.recentDecisions.delete(k);
  }

  private onConnectRequest(from: number, m: Extract<LinkMessage, { type: 10 }>, origin: FrameOrigin): void {
    const link = linkOfOrigin(origin);
    this.registry.observe(this.io.now(), { id: from, name: m.name, advertised: Availability.Available, protocol: m.protocol, capFlags: m.caps.flags, signal: this.signalOf(origin) });
    // Duplicate of a request we already decided: repeat the decision (its answer was lost).
    const prev = this.recentDecisions.get(`${from}:${m.nonce}`);
    if (prev) {
      this.ev('connect-duplicate', `repeating ${LINK_TYPE_NAMES[prev.msg.type]}`);
      this.reply(prev.msg, prev.msg.type === LinkType.ConnectAccept ? prev.msg.sessionId : 0, link, 'control');
      return;
    }
    if (!this.discoverable && !(this.session && this.session.peerId === from)) return; // not accepting connections
    if (this.rateLimited(from, m.nonce)) {
      this.ev('connect-rate-limited', HEX(from));
      return;
    }
    if (m.protocol < LINK_PROTOCOL_MIN) {
      const msg: LinkMessage = { type: LinkType.ConnectDecline, to: from, nonce: m.nonce, reason: DeclineReason.UnsupportedVersion };
      this.remember(from, m.nonce, msg, link);
      this.reply(msg, 0, link, 'control');
      return;
    }
    // Simultaneous requests to each other: the higher device id's request wins.
    if (this.outgoing && this.outgoing.to === from) {
      if (this.myId > from) {
        this.ev('connect-arbitration', 'both requested; our request has priority');
        return;
      }
      this.ev('connect-arbitration', 'both requested; yielding to theirs');
      this.clear(this.outgoing.timer);
      this.outgoing = null;
    }
    // The peer we are in a session with starts over (it lost the session): drop ours if idle.
    if (this.session && this.session.peerId === from && this.channel === 'free') {
      this.note(`“${m.name}” sent a new connection request — it no longer has our session`);
      this.endSession('disconnected', null, true);
    }
    if (this.incoming && this.incoming.from === from) {
      if (this.incoming.nonce === m.nonce) return; // still waiting for our user
      this.clear(this.incoming.timer);
      this.incoming = null;
    }
    if (this.session || this.incoming || this.outgoing) {
      const msg: LinkMessage = { type: LinkType.ConnectBusy, to: from, nonce: m.nonce };
      this.remember(from, m.nonce, msg, link);
      this.reply(msg, 0, link, 'control');
      return;
    }
    const report = origin.kind === 'ofdm' && origin.burst ? reportFromBurst(origin.burst) : null;
    const req: IncomingRequest = { from, name: m.name, nonce: m.nonce, caps: m.caps, protocol: m.protocol, report, link, at: this.io.now(), timer: null };
    req.timer = this.io.setTimer(this.t.promptTimeoutMs, () => {
      if (this.incoming !== req) return;
      this.incoming = null;
      this.remember(from, m.nonce, { type: LinkType.ConnectDecline, to: from, nonce: m.nonce, reason: DeclineReason.Expired }, link);
      this.note(`Connection request from “${req.name}” expired`);
      this.go('disconnected');
      this.update();
    });
    this.incoming = req;
    this.go('incoming');
    this.note(`Connection request from “${m.name}” (${HEX(from)}) — the name is not authenticated`);
  }

  private onConnectAccept(from: number, m: Extract<LinkMessage, { type: 11 }>, origin: FrameOrigin): void {
    // Repeated ACCEPT after we are connected (our CONFIRM was lost): confirm again.
    if (this.session && this.session.peerId === from && this.session.id === m.sessionId) {
      this.sendConfirm(origin);
      return;
    }
    const og = this.outgoing;
    if (!og || og.to !== from || og.nonce !== m.nonce || this.state !== 'requested') return;
    this.clear(og.timer);
    this.outgoing = null;
    const now = this.io.now();
    const caps = intersectCaps(this.o.caps, m.caps);
    const reportOfPeer = origin.kind === 'ofdm' && origin.burst ? reportFromBurst(origin.burst) : null;
    this.startSession({ id: m.sessionId, peerId: from, peerName: og.name, role: 'initiator', caps, peerCaps: m.caps, confirmed: true, acceptNonce: m.nonce, reportOfPeer, reportFromPeer: m.report, robust: linkOfOrigin(origin) !== 'ofdm' });
    // Turnaround estimate: only meaningful when accepted on the first attempt (otherwise the user's think time dominates).
    if (og.attempts === 1 && og.firstTxEnd !== null) this.session!.turnaroundEstimateMs = now - og.firstTxEnd;
    this.metrics.connectDurationsMs.push(now - og.startedAt);
    this.go('connected');
    this.note(`Connected to “${og.name}” (session ${HEX(m.sessionId)})`);
    this.ev('connected', `session ${HEX(m.sessionId)} in ${((now - og.startedAt) / 1000).toFixed(1)} s`);
    this.sendConfirm(origin);
    this.pumpQueue();
  }

  private sendConfirm(origin: FrameOrigin): void {
    const s = this.session;
    if (!s) return;
    const rep = origin.kind === 'ofdm' && origin.burst ? reportFromBurst(origin.burst) : s.reportOfPeer;
    this.reply({ type: LinkType.ConnectConfirm, to: s.peerId, sessionId: s.id, report: rep }, s.id, linkOfOrigin(origin), 'control');
  }

  private onConnectRefused(from: number, m: Extract<LinkMessage, { type: 12 | 13 }>): void {
    const og = this.outgoing;
    if (!og || og.to !== from || og.nonce !== m.nonce) return;
    this.clear(og.timer);
    this.outgoing = null;
    this.registry.setConnection(from, 'none');
    if (m.type === LinkType.ConnectBusy) this.failure = `“${og.name}” is busy with another device.`;
    else this.failure = m.reason === DeclineReason.UnsupportedVersion ? `“${og.name}” runs an incompatible protocol version.` : m.reason === DeclineReason.Expired ? `The request to “${og.name}” expired.` : `“${og.name}” declined the connection.`;
    this.note(this.failure);
    this.go('failed');
  }

  private onDisconnect(from: number, m: Extract<LinkMessage, { type: 15 }>): void {
    if (m.sessionId === 0) {
      if (this.incoming && this.incoming.from === from && this.incoming.nonce === m.nonce) {
        this.clear(this.incoming.timer);
        this.incoming = null;
        this.note('The requesting device withdrew its request');
        this.go('disconnected');
      }
      return;
    }
    if (this.validSession(from, m.sessionId)) {
      this.note(`“${this.session!.peerName}” disconnected`);
      this.endSession('disconnected', null);
    }
  }

  private validSession(from: number, sessionId: number): boolean {
    return !!this.session && this.session.peerId === from && this.session.id === sessionId;
  }

  private confirmSession(how: string): void {
    const s = this.session;
    if (!s || s.confirmed) return;
    s.confirmed = true;
    this.clear(this.confirmTimer);
    this.confirmTimer = null;
    if (this.state === 'connecting') this.go('connected');
    this.ev('session-confirmed', how);
    this.note(`Connected to “${s.peerName}” (session ${HEX(s.id)})`);
    this.pumpQueue();
  }

  // ================================================================== session
  private startSession(p: {
    id: number;
    peerId: number;
    peerName: string;
    role: SessionContext['role'];
    caps: Capabilities;
    peerCaps: Capabilities;
    confirmed: boolean;
    acceptNonce: number;
    reportOfPeer: ChannelReport | null;
    reportFromPeer: ChannelReport | null;
    robust: boolean;
  }): void {
    const now = this.io.now();
    this.session = {
      id: p.id,
      peerId: p.peerId,
      peerName: p.peerName,
      role: p.role,
      caps: p.caps,
      peerCaps: p.peerCaps,
      establishedAt: now,
      lastHeardAt: now,
      confirmed: p.confirmed,
      acceptNonce: p.acceptNonce,
      reportFromPeer: p.reportFromPeer,
      reportOfPeer: p.reportOfPeer,
      outCache: p.robust ? { at: (this.o.wallClock ?? Date.now)(), params: null, infoRate: 0, report: null, robustReplies: true } : null,
      robustControl: p.robust,
      turnaroundEstimateMs: null,
      stats: { filesOut: 0, filesIn: 0, cacheHits: 0, cacheInvalidations: 0, reconnects: 0, reconnectFailures: 0 },
      quietEvidence: null,
    };
    this.filesSentInSession = 0;
    this.registry.setConnection(p.peerId, 'connected');
    this.registry.touch(p.peerId, now);
    // One V3 receiver for the whole session, answering only transfers our user accepted.
    // (Quiet sessions answer QUIET_POLL instead: no V3 receiver, nothing audible.)
    if (!this.o.quiet) this.rxSession = new ReceiverSession({
      io: this.scheduler.ioFor('transfer', 'V3 reply'),
      receiver: this.o.host.receiver,
      caps: p.caps,
      amplitude: this.amplitude,
      timing: this.o.transferTiming ?? 'v3.2',
      turnaroundMs: this.o.transferTurnaroundMs,
      accept: (id) => this.allowedIncoming.has(id),
      onUpdate: () => this.update(),
    });
    this.armExpiry();
  }

  private armExpiry(): void {
    this.clear(this.expiryTimer);
    this.expiryTimer = this.io.setTimer(Math.min(60000, Math.max(1000, this.t.sessionIdleExpiryMs / 4)), () => {
      this.expiryTimer = null;
      const s = this.session;
      if (!s) return;
      if (this.io.now() - s.lastHeardAt > this.t.sessionIdleExpiryMs && this.channel === 'free') {
        this.note('Session expired (nothing heard from the other device for a long time)');
        this.endSession('expired', null);
        return;
      }
      this.armExpiry();
    });
  }

  private endSession(next: ConnState, failure: string | null, silent = false): void {
    const s = this.session;
    if (s) this.registry.setConnection(s.peerId, 'none');
    this.activeSender?.dispose();
    this.activeSender = null;
    this.quietSender?.dispose();
    this.quietSender = null;
    this.activeQid = null;
    for (const q of this.queue) if (['offered', 'accepted', 'sending', 'interrupted'].includes(q.state)) {
      q.state = q.state === 'sending' || q.state === 'interrupted' ? 'interrupted' : 'pending';
      q.detail = q.state === 'interrupted' ? 'Session ended — retry after reconnecting' : 'Waiting for a session';
    }
    for (const it of this.incomingItems) if (['offered', 'accepted', 'receiving'].includes(it.state)) it.state = 'cancelled';
    for (const t of [this.confirmTimer, this.expiryTimer, this.offerOut?.timer, this.offerIn?.timer, this.batchIdleTimer, this.busyRetryTimer, this.reconnect?.timer]) this.clear(t ?? null);
    this.confirmTimer = this.expiryTimer = this.batchIdleTimer = this.busyRetryTimer = null;
    this.offerOut = null;
    this.offerIn = null;
    this.reconnect = null;
    this.channel = 'free';
    this.rxSession = null;
    this.allowedIncoming.clear();
    this.session = null;
    this.failure = failure;
    this.scheduler.flush('control');
    if (!this.go(next)) this.state = next; // teardown always succeeds
    if (!silent) this.rotateId('session ended');
    this.update();
  }

  private onSessionCheck(from: number, m: Extract<LinkMessage, { type: 20 }>, origin: FrameOrigin): void {
    const valid = this.validSession(from, m.sessionId);
    const state = !valid ? PeerState.UnknownSession : this.channel === 'in' ? PeerState.Receiving : this.channel === 'out' ? PeerState.Sending : PeerState.Idle;
    if (valid) this.confirmSession('SESSION_CHECK');
    const report = origin.kind === 'ofdm' && origin.burst ? reportFromBurst(origin.burst) : null;
    const link: ControlLink = m.replyRobust ? 'mfsk' : linkOfOrigin(origin);
    this.reply({ type: LinkType.SessionStatus, to: from, sessionId: m.sessionId, nonce: m.nonce, state, report }, m.sessionId, link, 'control');
  }

  private onSessionStatus(from: number, m: Extract<LinkMessage, { type: 21 }>): void {
    const rc = this.reconnect;
    if (!rc || rc.nonce !== m.nonce || !this.session || this.session.peerId !== from || m.sessionId !== this.session.id) return;
    this.clear(rc.timer);
    this.reconnect = null;
    const s = this.session;
    if (m.state === PeerState.UnknownSession) {
      this.note(`“${s.peerName}” no longer has this session`);
      this.endSession('disconnected', `“${s.peerName}” no longer has this session — connect again.`);
      return;
    }
    const ms = this.io.now() - rc.startedAt;
    this.metrics.reconnectDurationsMs.push(ms);
    s.stats.reconnects++;
    // Cached link knowledge stays valid only if the channel did not get clearly worse.
    if (m.report && s.reportFromPeer && m.report.snrDb < s.reportFromPeer.snrDb - 6) this.invalidateCache(`channel degraded (${s.reportFromPeer.snrDb} → ${m.report.snrDb} dB)`);
    if (m.report) s.reportFromPeer = m.report;
    this.ev('session-ok', `peer answered in ${(ms / 1000).toFixed(1)} s`);
    if (this.activeSender && (this.activeSender.state === 'interrupted' || this.activeSender.state === 'paused')) {
      this.go('transferring');
      this.note('Session recovered — resuming the interrupted file');
      this.activeSender.resume();
    } else if (this.quietSender && this.quietSender.state === 'interrupted') {
      this.go('transferring');
      this.note('Session recovered — asking the receiver what is still missing');
      this.quietSender.resume();
    } else {
      this.go('connected');
      this.note('Session check: the other device is listening');
      this.pumpQueue();
    }
  }

  private startReconnect(automatic: boolean): void {
    if (!this.session || this.reconnect) return;
    this.reconnect = { attempt: 0, nonce: randomU16(this.rnd), startedAt: this.io.now(), timer: null };
    this.go('reconnecting');
    this.ev(automatic ? 'reconnect-start' : 'check-start');
    void this.sendCheck();
  }

  private async sendCheck(): Promise<void> {
    const rc = this.reconnect;
    const s = this.session;
    if (!rc || !s) return;
    rc.attempt++;
    if (rc.attempt > this.t.maxReconnectAttempts) {
      this.reconnect = null;
      s.stats.reconnectFailures++;
      this.registry.markUnresponsive(s.peerId);
      this.note(`No answer from “${s.peerName}” after ${this.t.maxReconnectAttempts} attempts — session kept; retry or disconnect`);
      this.ev('reconnect-failed');
      this.go('interrupted');
      this.update();
      return;
    }
    // After the first attempt, ask for robust (V1 MFSK) replies and send on MFSK ourselves.
    const robust = rc.attempt > 1 || s.robustControl;
    const link: ControlLink = rc.attempt > 1 ? 'mfsk' : 'ofdm';
    await this.sendLink({ type: LinkType.SessionCheck, to: s.peerId, sessionId: s.id, nonce: rc.nonce, replyRobust: robust }, s.id, link, 'control');
    if (this.reconnect !== rc) return;
    const wait = this.replyWaitMs(robust ? 'mfsk' : link);
    rc.timer = this.io.setTimer(wait, () => {
      rc.timer = null;
      if (this.reconnect !== rc) return;
      // Bounded backoff between attempts.
      rc.timer = this.io.setTimer(500 * rc.attempt, () => {
        rc.timer = null;
        if (this.reconnect === rc) void this.sendCheck();
      });
    });
    this.update();
  }

  private replyWaitMs(link: ControlLink): number {
    const extra = this.session?.turnaroundEstimateMs != null ? Math.max(0, this.session.turnaroundEstimateMs - this.t.turnaroundMs - controlAirtimeMs(this.cl('ofdm'), 40)) : 0;
    return this.t.turnaroundMs + controlAirtimeMs(this.cl(link), 40) + 1000 + Math.min(2000, extra);
  }

  private invalidateCache(why: string): void {
    const s = this.session;
    if (!s || !s.outCache?.params) return;
    s.outCache = s.robustControl ? { ...s.outCache, params: null } : null;
    s.stats.cacheInvalidations++;
    this.metrics.cacheInvalidations++;
    this.ev('cache-invalidated', why);
    this.note(`Cached link configuration discarded: ${why}`);
  }

  private cacheValid(): boolean {
    const c = this.session?.outCache;
    return !!c?.params && (this.o.wallClock ?? Date.now)() - c.at <= CACHE_MAX_AGE_MS;
  }

  // ================================================================== offers & queue
  private pumpQueue(): void {
    const s = this.session;
    // Our own files are waiting while an incoming batch has fully settled (every file
    // verified, DONE replied): end it now rather than after the settle window. If the sender
    // missed our DONE it is still busy and answers our OFFER with BUSY (bounded retry).
    if (s && this.channel === 'in' && this.offerIn && this.offerIn.decided === OfferStatus.Accept
        && this.queue.some((q) => q.state === 'pending' && this.plans.has(q.qid))
        && !this.incomingItems.some((x) => x.offerId === this.offerIn!.offerId && (x.state === 'accepted' || x.state === 'receiving'))) {
      this.finishIncomingBatch('own files waiting');
      return; // finishIncomingBatch calls pumpQueue again
    }
    if (!s || this.channel !== 'free' || this.offerOut || this.reconnect) return;
    if (!['connected', 'connecting'].includes(this.state) || (s.role === 'acceptor' && !s.confirmed)) return;
    const batch = this.queue.filter((q) => q.state === 'pending' && this.plans.has(q.qid)).slice(0, MAX_OFFER_FILES);
    if (!batch.length) return;
    const offerId = randomU16(this.rnd);
    for (const q of batch) {
      q.state = 'offered';
      q.offerId = offerId;
      q.detail = `Offered to “${s.peerName}” — waiting for acceptance`;
    }
    this.offerOut = { offerId, qids: batch.map((q) => q.qid), attempts: 0, sentAt: this.io.now(), timer: null, accepted: false };
    this.channel = 'out';
    this.batchStartedAt = this.io.now();
    this.ev('offer', `${batch.length} file(s), ${batch.reduce((a, q) => a + q.size, 0)} B`);
    void this.sendOffer();
    this.update();
  }

  private async sendOffer(): Promise<void> {
    const of = this.offerOut;
    const s = this.session;
    if (!of || !s || of.accepted) return;
    of.attempts++;
    const items = of.qids.map((id) => this.queue.find((q) => q.qid === id)!).filter((q) => q && q.state === 'offered');
    if (!items.length) {
      this.offerOut = null;
      this.channel = 'free';
      this.update();
      return;
    }
    if (of.attempts > this.t.maxOfferAttempts) {
      for (const q of items) {
        q.state = 'failed';
        q.detail = 'No answer to the offer';
      }
      this.offerOut = null;
      this.channel = 'free';
      this.note(`No answer to the file offer from “${s.peerName}”`);
      this.registry.markUnresponsive(s.peerId);
      this.update();
      return;
    }
    const link: ControlLink = s.robustControl || of.attempts > 3 ? 'mfsk' : 'ofdm';
    await this.sendLink({ type: LinkType.Offer, to: s.peerId, sessionId: s.id, offerId: of.offerId, files: items.map((q) => ({ transferId: q.transferId, size: q.size, name: q.name })) }, s.id, link, 'control');
    if (this.offerOut !== of || of.accepted) return;
    of.timer = this.io.setTimer(this.t.offerRetryMs + (link === 'ofdm' ? 0 : 2000), () => {
      of.timer = null;
      if (this.offerOut === of && !of.accepted) void this.sendOffer();
    });
  }

  private onOffer(from: number, m: Extract<LinkMessage, { type: 30 }>, origin: FrameOrigin): void {
    const link = linkOfOrigin(origin);
    if (!this.validSession(from, m.sessionId)) {
      // Unknown session: tell the sender so it does not wait for consent that will never come.
      this.reply({ type: LinkType.SessionStatus, to: from, sessionId: m.sessionId, nonce: 0, state: PeerState.UnknownSession, report: null }, m.sessionId, link, 'control');
      return;
    }
    this.confirmSession('OFFER');
    const s = this.session!;
    if (this.offerIn && this.offerIn.offerId === m.offerId) {
      if (this.offerIn.decided !== null) this.reply({ type: LinkType.OfferReply, to: from, sessionId: s.id, offerId: m.offerId, status: this.offerIn.decided }, s.id, link, 'control');
      return; // otherwise still waiting for our user
    }
    // A new offer while our previous incoming batch has fully settled: that batch is over
    // (its sender omits BATCH_DONE when every file was confirmed).
    if (this.offerIn && this.offerIn.decided === OfferStatus.Accept && !this.incomingItems.some((x) => x.offerId === this.offerIn!.offerId && (x.state === 'accepted' || x.state === 'receiving'))) {
      this.finishIncomingBatch('next offer arrived');
    }
    // Our own offer is pending too: the higher device id goes first.
    if (this.offerOut && !this.offerOut.accepted) {
      if (this.myId > from) {
        this.ev('offer-arbitration', 'both offered; ours has priority');
        return;
      }
      this.ev('offer-arbitration', 'both offered; yielding');
      this.clear(this.offerOut.timer);
      for (const id of this.offerOut.qids) {
        const q = this.queue.find((x) => x.qid === id);
        if (q && q.state === 'offered') {
          q.state = 'pending';
          q.detail = 'Waiting — the other device is sending first';
        }
      }
      this.offerOut = null;
      this.channel = 'free';
    }
    if (this.channel !== 'free') {
      this.reply({ type: LinkType.OfferReply, to: from, sessionId: s.id, offerId: m.offerId, status: OfferStatus.Busy }, s.id, link, 'control');
      return;
    }
    if (m.files.some((f) => f.size > this.o.maxFileSize)) {
      this.reply({ type: LinkType.OfferReply, to: from, sessionId: s.id, offerId: m.offerId, status: OfferStatus.TooLarge }, s.id, link, 'control');
      return;
    }
    const oi: OfferIn = { offerId: m.offerId, files: m.files, at: this.io.now(), decided: null, timer: null, link };
    oi.timer = this.io.setTimer(this.t.offerPromptTimeoutMs, () => {
      if (this.offerIn !== oi || oi.decided !== null) return;
      this.note('File offer expired without a decision');
      this.offerIn = null;
      this.channel = 'free';
      this.update();
      this.pumpQueue();
    });
    this.offerIn = oi;
    this.channel = 'in';
    for (const f of m.files) {
      this.incomingItems = this.incomingItems.filter((x) => x.transferId !== f.transferId || x.state === 'verified');
      if (!this.incomingItems.some((x) => x.transferId === f.transferId)) this.incomingItems.push({ transferId: f.transferId, name: f.name, size: f.size, offerId: m.offerId, state: 'offered', received: 0, packetCount: 0, sha256: null, verifiedAt: null });
    }
    this.note(`“${s.peerName}” offers ${m.files.length} file(s), ${m.files.reduce((a, f) => a + f.size, 0)} bytes`);
  }

  private decideOffer(status: number): void {
    const oi = this.offerIn;
    const s = this.session;
    if (!oi || !s || oi.decided !== null) return;
    this.clear(oi.timer);
    oi.decided = status;
    for (const it of this.incomingItems) if (it.offerId === oi.offerId && it.state === 'offered') it.state = status === OfferStatus.Accept ? 'accepted' : 'declined';
    if (status === OfferStatus.Accept) {
      for (const f of oi.files) this.allowedIncoming.add(f.transferId);
      this.note(`Accepted ${oi.files.length} file(s)`);
      this.go('transferring');
      this.touchBatch();
    } else {
      this.note('Declined the file offer');
      // Keep the decision for repeated offers, but free the channel.
      this.channel = 'free';
      this.io.setTimer(20000, () => {
        if (this.offerIn === oi) this.offerIn = null;
      });
    }
    this.reply({ type: LinkType.OfferReply, to: s.peerId, sessionId: s.id, offerId: oi.offerId, status }, s.id, oi.link, 'control');
    this.update();
    if (status !== OfferStatus.Accept) this.pumpQueue();
  }

  private onOfferReply(from: number, m: Extract<LinkMessage, { type: 31 }>): void {
    const of = this.offerOut;
    if (!of || !this.validSession(from, m.sessionId) || of.offerId !== m.offerId || of.accepted) return;
    this.clear(of.timer);
    const items = of.qids.map((id) => this.queue.find((q) => q.qid === id)!).filter((q) => q && q.state === 'offered');
    if (m.status === OfferStatus.Accept) {
      of.accepted = true;
      for (const q of items) {
        q.state = 'accepted';
        q.detail = 'Accepted — waiting its turn';
      }
      this.ev('offer-accepted', `${items.length} file(s)`);
      this.go('transferring');
      this.nextFile();
      return;
    }
    this.offerOut = null;
    this.channel = 'free';
    if (m.status === OfferStatus.Busy) {
      for (const q of items) {
        q.state = 'pending';
        q.detail = 'The other device is busy — will offer again';
      }
      this.clear(this.busyRetryTimer);
      this.busyRetryTimer = this.io.setTimer(3000 + this.rnd() * 3000, () => {
        this.busyRetryTimer = null;
        this.pumpQueue();
      });
    } else {
      for (const q of items) {
        q.state = m.status === OfferStatus.TooLarge ? 'failed' : 'declined';
        q.detail = m.status === OfferStatus.TooLarge ? 'Too large for the receiving device' : 'Declined by the other device';
      }
      this.pumpQueue();
    }
  }

  /** Start the next accepted file of the current outgoing batch, or close the batch. */
  private nextFile(): void {
    const of = this.offerOut;
    const s = this.session;
    if (!of || !s) return;
    const it = of.qids.map((id) => this.queue.find((q) => q.qid === id)).find((q) => q && q.state === 'accepted');
    if (!it) {
      // Batch finished. When every file was confirmed the receiver already knows (it verified
      // them all), so BATCH_DONE (~0.5 s of air) is only sent if something was cancelled,
      // skipped or failed and the receiver could otherwise wait for it.
      const all = of.qids.map((id) => this.queue.find((q) => q.qid === id)).filter((q): q is QueueItem => !!q);
      if (!all.every((q) => q.state === 'complete')) this.sendLink({ type: LinkType.BatchDone, to: s.peerId, sessionId: s.id, offerId: of.offerId }, s.id, s.robustControl ? 'mfsk' : 'ofdm', 'control');
      if (this.batchStartedAt !== null) this.metrics.queueDurationsMs.push(this.io.now() - this.batchStartedAt);
      this.offerOut = null;
      this.channel = 'free';
      this.activeSender = null;
      this.quietSender = null;
      this.activeQid = null;
      this.ev('batch-done');
      if (this.state === 'transferring') this.go('connected');
      this.update();
      this.pumpQueue();
      return;
    }
    if (this.o.quiet) {
      void this.nextQuietFile(it, s);
      return;
    }
    const plan = this.plans.get(it.qid)! as TransmissionPlan;
    const valid = this.o.reuseSession !== false && this.cacheValid();
    const cache = this.o.reuseSession === false ? null : valid ? s.outCache : s.outCache && !s.outCache.params ? s.outCache : null;
    it.state = 'sending';
    it.detail = 'Sending…';
    it.startedAt = this.io.now();
    it.firstInSession = this.filesSentInSession === 0;
    this.filesSentInSession++;
    this.activeQid = it.qid;
    if (!it.firstInSession && this.o.reuseSession !== false) {
      this.metrics.sessionReuseEvents++;
      this.ev('session-reuse', `no discovery/connection/handshake for “${it.name}”${valid ? '; cached configuration' : ''}`);
    }
    this.activeSender = new SenderSession({
      io: this.scheduler.ioFor('transfer', `file ${it.name}`),
      plan,
      preference: this.preference,
      caps: s.caps,
      amplitude: this.amplitude,
      timing: this.o.transferTiming ?? 'v3.2',
      turnaroundMs: this.o.transferTurnaroundMs,
      strategy: this.o.strategy ?? 'auto',
      maxPollRetries: this.o.maxPollRetries,
      cache,
      wallClock: this.o.wallClock,
      onUpdate: () => this.onSenderUpdate(),
    });
    this.activeSender.start();
    this.o.host.setMfskEnabled(this.listensForMfsk);
    this.update();
  }

  /** Track the active V3 sender: progress, completion, failure, interruption. */
  private onSenderUpdate(): void {
    const snd = this.activeSender;
    const it = this.queue.find((q) => q.qid === this.activeQid);
    if (!snd || !it) return;
    this.o.host.setMfskEnabled(this.listensForMfsk);
    const st = snd.snapshot();
    it.acked = st.acked;
    it.ackedBytes = st.ackedBytes;
    it.strategy = st.strategy;
    it.cacheUsed = st.cacheUsed;
    it.escalated = st.escalated;
    it.detail = st.statusText;
    if (this.session && st.state !== 'interrupted' && st.state !== 'paused') this.session.lastHeardAt = Math.max(this.session.lastHeardAt, st.receiverConfirmed ? this.io.now() : this.session.lastHeardAt);
    if (st.state === 'complete' || st.state === 'failed' || st.state === 'cancelled') {
      if (it.state !== 'sending' && it.state !== 'interrupted') return; // already handled
      it.state = st.state === 'complete' ? 'complete' : st.state === 'failed' ? 'failed' : 'cancelled';
      it.finishedAt = this.io.now();
      it.confirmedMs = st.timing.confirmedMs;
      it.setupMs = st.timing.setupMs;
      const s = this.session;
      if (s) {
        if (st.state === 'complete') {
          s.stats.filesOut++;
          s.lastHeardAt = this.io.now();
          if (st.cacheUsed) {
            s.stats.cacheHits++;
            this.metrics.cacheHits++;
          }
          if (st.cacheCandidate && this.o.reuseSession !== false) s.outCache = { ...st.cacheCandidate, robustReplies: st.cacheCandidate.robustReplies || s.robustControl };
          else if (st.robustReplies && s.outCache) s.outCache.robustReplies = true;
          if (st.escalated) this.invalidateCache('the last file needed the full handshake');
        } else if (st.state === 'failed') this.invalidateCache('the last file failed');
      }
      this.ev(st.state === 'complete' ? 'file-confirmed' : `file-${st.state}`, `${it.name}${it.confirmedMs != null ? ` in ${(it.confirmedMs / 1000).toFixed(2)} s` : ''} (${st.strategy}${st.cacheUsed ? ', cached config' : ''})`);
      this.activeSender = null;
      this.activeQid = null;
      // Short guard (as V3.2's post-reply gap) so the receiver's input settles after its reply.
      this.io.setTimer(150, () => this.nextFile());
      this.update();
      return;
    }
    if (st.state === 'interrupted' && it.state === 'sending') {
      it.state = 'interrupted';
      this.invalidateCache('the transfer was interrupted');
      this.note('Transfer interrupted — checking whether the other device is still there');
      this.go('interrupted');
      this.startReconnect(true);
    } else if (st.state !== 'interrupted' && it.state === 'interrupted') {
      it.state = 'sending';
    }
    this.update();
  }

  private touchBatch(): void {
    if (this.channel !== 'in') return;
    const oi = this.offerIn;
    // Once every accepted file has settled, activity (late POLLs) only extends the short
    // settle window; it must not re-arm the long idle timer.
    if (oi && oi.decided === OfferStatus.Accept && !this.incomingItems.some((x) => x.offerId === oi.offerId && (x.state === 'accepted' || x.state === 'receiving'))) {
      this.maybeFinishIncomingBatch();
      return;
    }
    this.clear(this.batchIdleTimer);
    this.batchIdleTimer = this.io.setTimer(this.t.batchIdleMs, () => {
      this.batchIdleTimer = null;
      this.finishIncomingBatch('no activity from the sender');
    });
  }

  private maybeFinishIncomingBatch(): void {
    const oi = this.offerIn;
    if (!oi || oi.decided !== OfferStatus.Accept) return;
    const open = this.incomingItems.some((x) => x.offerId === oi.offerId && (x.state === 'accepted' || x.state === 'receiving'));
    if (!open && this.queue.some((q) => q.state === 'pending' && this.plans.has(q.qid))) {
      this.pumpQueue(); // our own files are waiting: hand the channel over now
      return;
    }
    if (!open) {
      // Keep listening briefly for late POLLs (our DONE may need repeating), then free the channel.
      this.clear(this.batchIdleTimer);
      this.batchIdleTimer = this.io.setTimer(4000, () => {
        this.batchIdleTimer = null;
        this.finishIncomingBatch('all offered files settled');
      });
    }
  }

  private finishIncomingBatch(why: string): void {
    const oi = this.offerIn;
    if (!oi) return;
    this.clear(oi.timer);
    this.clear(this.batchIdleTimer);
    this.batchIdleTimer = null;
    for (const it of this.incomingItems) if (it.offerId === oi.offerId && (it.state === 'accepted' || it.state === 'receiving' || it.state === 'offered')) it.state = it.state === 'offered' ? 'declined' : 'failed';
    this.offerIn = null;
    if (this.channel === 'in') this.channel = 'free';
    if (this.state === 'transferring' && !this.offerOut) this.go('connected');
    this.ev('incoming-batch-end', why);
    this.update();
    this.pumpQueue();
  }

  // ================================================================== V7 quiet transfers
  /** Effective control link: a quiet node sends every link message as a quiet V6 burst. */
  private cl(link: ControlLink): ControlLink {
    return this.o.quiet ? 'q6' : link;
  }

  /** Send one accepted file with the V6 quiet modem, then QUIET_POLL for confirmation. */
  private async nextQuietFile(it: QueueItem, s: SessionContext): Promise<void> {
    let plan = this.plans.get(it.qid) as Q6Plan;
    // The strategy may choose differently now that earlier files of the session are known.
    const d = chooseQuietProfile({ size: it.size, preference: this.preference, manualProfile: this.o.quietManualProfile ?? null, session: this.o.reuseSession === false ? null : s.quietEvidence });
    const src = this.quietBytes.get(it.qid);
    if (src && d.profile.key !== plan.profile.key) {
      plan = await Q6Plan.create(src, { profile: d.profile, maxFileSize: this.o.maxFileSize, compression: this.o.compression ?? 'auto', tid: plan.info.tid });
      this.plans.set(it.qid, plan);
      it.packetCount = plan.packetCount;
    }
    if (this.session !== s || !this.offerOut) return;
    it.state = 'sending';
    it.detail = 'Sending…';
    it.strategy = d.profile.name;
    it.startedAt = this.io.now();
    it.firstInSession = this.filesSentInSession === 0;
    this.filesSentInSession++;
    this.activeQid = it.qid;
    if (!it.firstInSession && this.o.reuseSession !== false) {
      this.metrics.sessionReuseEvents++;
      this.ev('session-reuse', `no discovery/connection/handshake for “${it.name}” (${d.reason})`);
    }
    const ackAir = controlAirtimeMs('q6', 6 + 4 + 4 + 4 + 3 + 4 * 12);
    const sender: QuietFileSender = new QuietFileSender({
      io: this.scheduler.ioFor('transfer', `file ${it.name}`),
      plan,
      amplitude: this.amplitude,
      reason: d.reason,
      ackWaitMs: this.t.turnaroundMs + ackAir + 1500 + Math.min(2000, s.turnaroundEstimateMs ?? 0),
      confirmWindowMs: this.t.turnaroundMs + (plan.single ? 0 : QUIET_TAIL_MS) + controlAirtimeMs('q6', 6 + 4 + 4 + 4 + 3) + 600,
      sendPoll: (round) => this.sendLink({ type: LinkType.QuietPoll, to: s.peerId, sessionId: s.id, transferId: it.transferId, round }, s.id, 'q6', 'transfer'),
      onUpdate: () => this.onQuietUpdate(sender),
    });
    this.quietSender = sender;
    sender.start();
    this.update();
  }

  private onQuietUpdate(snd: QuietFileSender): void {
    if (snd !== this.quietSender) return;
    const it = this.queue.find((q) => q.qid === this.activeQid);
    if (!it) return;
    const st = snd.snapshot();
    it.acked = st.acked;
    it.ackedBytes = st.ackedBytes;
    it.detail = st.statusText;
    if (st.state === 'complete' || st.state === 'failed' || st.state === 'cancelled') {
      if (it.state !== 'sending' && it.state !== 'interrupted') return;
      it.state = st.state;
      it.finishedAt = this.io.now();
      it.confirmedMs = st.timing.confirmedMs;
      it.setupMs = 0;
      const s = this.session;
      if (s) {
        if (st.state === 'complete') {
          s.stats.filesOut++;
          s.lastHeardAt = this.io.now();
        }
        s.quietEvidence = { lastLossRate: st.packetCount ? st.resentPackets / st.packetCount : 0, lastFailed: st.state === 'failed' };
      }
      this.ev(st.state === 'complete' ? 'file-confirmed' : `file-${st.state}`, `${it.name}${it.confirmedMs != null ? ` in ${(it.confirmedMs / 1000).toFixed(2)} s` : ''} (V6 quiet, ${st.round} round(s), ${st.resentPackets} packet(s) repeated)`);
      this.quietSender = null;
      this.activeQid = null;
      this.io.setTimer(150, () => this.nextFile());
      this.update();
      return;
    }
    if (st.state === 'interrupted' && it.state === 'sending') {
      it.state = 'interrupted';
      if (this.session) this.session.quietEvidence = { lastLossRate: 1, lastFailed: true };
      this.note('No confirmation — checking whether the other device is still there');
      this.go('interrupted');
      this.startReconnect(true);
    } else if (st.state !== 'interrupted' && it.state === 'interrupted') {
      it.state = 'sending';
    }
    this.update();
  }

  /** Receiver: answer a QUIET_POLL once pending SHA-256 checks have finished. */
  private onQuietPoll(from: number, m: Extract<LinkMessage, { type: 40 }>): void {
    if (!this.o.quiet || !this.validSession(from, m.sessionId)) return;
    const s = this.session!;
    const id = m.transferId >>> 0;
    this.touchBatch();
    void this.o.host.receiver.idle().then(() => {
      if (this.session !== s) return;
      const a = this.allowedIncoming.has(id) ? quietAckFor(this.o.host.receiver, id) : { status: QuietAckStatus.NotAccepted, ranges: [] };
      this.reply({ type: LinkType.QuietAck, to: from, sessionId: s.id, transferId: id, round: m.round, status: a.status, ranges: a.ranges }, s.id, 'q6', 'transfer');
      if (a.status === QuietAckStatus.Verified) this.maybeFinishIncomingBatch();
    });
  }

  // ================================================================== transmission
  /** Render and queue a link message; resolves with its air time (ms) once played (0 if dropped). */
  private async sendLink(msg: LinkMessage, transferId: number, link: ControlLink, priority: TxPriority): Promise<number> {
    const payload = encodeLink({ from: this.myId, msg });
    const seq = ++this.seq & 0xffffffff;
    this.sentKeys.set(`${transferId >>> 0}:${seq}`, this.io.now());
    if (this.sentKeys.size > 256) this.sentKeys.delete(this.sentKeys.keys().next().value!);
    link = this.cl(link);
    const samples = renderControlPayload(link, transferId >>> 0, seq, payload, this.amplitude);
    const air = (samples.length / 48000) * 1000;
    const name = LINK_TYPE_NAMES[msg.type];
    if (priority === 'discovery') this.metrics.discoveryFramesSent++;
    this.metrics.linkControlFrames++;
    this.metrics.linkControlAirMs += air;
    const played = await this.scheduler.transmit(samples, priority, name);
    if (!played) {
      this.ev('tx-dropped', name);
      return 0;
    }
    this.ev('tx', name, air, payload.length, link);
    return air;
  }

  /** Reply after the turnaround delay. */
  private reply(msg: LinkMessage, transferId: number, link: ControlLink, priority: TxPriority): void {
    this.io.setTimer(this.t.turnaroundMs, () => void this.sendLink(msg, transferId, link, priority));
  }

  // ================================================================== helpers
  private go(next: ConnState): boolean {
    if (next === this.state) return true;
    if (!TRANSITIONS[this.state].includes(next)) {
      this.note(`(ignored state change ${this.state} → ${next})`);
      return false;
    }
    this.ev('state', `${this.state} → ${next}`);
    this.state = next;
    return true;
  }

  private rotateId(why: string): void {
    const old = this.myId;
    do this.myId = randomDeviceId(this.rnd);
    while (this.myId === old);
    this.ev('id-rotated', why);
  }

  private clear(t: number | null): void {
    if (t !== null && t !== undefined) this.io.clearTimer(t);
  }

  private ev(event: string, detail?: string, airMs?: number, bytes?: number, link?: string): void {
    this.timeline.push({ t: this.io.now(), event, detail, airMs, bytes, link });
    if (this.timeline.length > 400) this.timeline.splice(0, this.timeline.length - 400);
  }

  private note(message: string): void {
    this.log.push({ t: this.io.now(), message });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
  }

  private update(): void {
    this.o.onUpdate?.();
  }

  private statusText(): string {
    const s = this.session;
    switch (this.state) {
      case 'disconnected':
        return this.scan ? 'Looking for nearby devices…' : this.discoverable ? 'Discoverable — waiting for nearby devices' : 'Not connected';
      case 'requested':
        return `Waiting for “${this.outgoing?.name}” to accept…`;
      case 'incoming':
        return `“${this.incoming?.name}” wants to connect`;
      case 'connecting':
        return `Connecting to “${s?.peerName}”…`;
      case 'connected':
        return `Connected to “${s?.peerName}”`;
      case 'transferring':
        return this.channel === 'out' ? `Sending to “${s?.peerName}”…` : `Receiving from “${s?.peerName}”…`;
      case 'interrupted':
        return `Connection to “${s?.peerName}” interrupted`;
      case 'reconnecting':
        return `Checking the connection to “${s?.peerName}”…`;
      case 'disconnecting':
        return 'Disconnecting…';
      case 'expired':
        return 'Session expired';
      case 'failed':
        return this.failure ?? 'Connection failed';
    }
  }

  snapshot(): LinkSnapshot {
    const now = this.io.now();
    const s = this.session;
    return {
      me: { id: HEX(this.myId), name: this.name, discoverable: this.discoverable },
      state: this.state,
      statusText: this.statusText(),
      failure: this.failure,
      scanning: this.scan ? { round: this.scan.round, maxRounds: this.t.maxDiscoveryRounds, heard: this.scan.heard.size, startedAt: this.scan.startedAt, windowEndsAt: this.scan.windowEndsAt } : null,
      nearby: this.registry.list(now).map((d) => ({ ...d, id: HEX(d.id), rawId: d.id })),
      incomingRequest: this.incoming ? { from: HEX(this.incoming.from), rawFrom: this.incoming.from, name: this.incoming.name, expiresInMs: Math.max(0, this.incoming.at + this.t.promptTimeoutMs - now) } : null,
      outgoingRequest: this.outgoing ? { to: HEX(this.outgoing.to), name: this.outgoing.name, attempt: this.outgoing.attempts, maxAttempts: this.t.maxRequestAttempts } : null,
      session: s
        ? {
            id: HEX(s.id),
            peerId: HEX(s.peerId),
            peerName: s.peerName,
            role: s.role,
            establishedAgoMs: now - s.establishedAt,
            lastHeardAgoMs: now - s.lastHeardAt,
            confirmed: s.confirmed,
            cacheValid: this.cacheValid(),
            robustControl: s.robustControl,
            turnaroundEstimateMs: s.turnaroundEstimateMs,
            stats: { ...s.stats },
          }
        : null,
      incomingOffer:
        this.offerIn && this.offerIn.decided === null
          ? { offerId: this.offerIn.offerId, files: this.offerIn.files, totalBytes: this.offerIn.files.reduce((a, f) => a + f.size, 0), expiresInMs: Math.max(0, this.offerIn.at + this.t.offerPromptTimeoutMs - now) }
          : null,
      queue: this.queue.map((q) => ({ ...q })),
      incoming: this.incomingItems.map((x) => {
        const info = x.state === 'receiving' || x.state === 'accepted' ? this.o.host.receiver.transferInfo(x.transferId) : null;
        return { ...x, received: info?.received ?? x.received, packetCount: info?.meta?.packetCount ?? x.packetCount };
      }),
      channel: this.channel,
      quiet: !!this.o.quiet,
      active: this.activeSender?.snapshot() ?? null,
      quietActive: this.quietSender?.snapshot() ?? null,
      receiver: this.rxSession?.snapshot() ?? null,
      metrics: { ...this.metrics },
      scheduler: { ...this.scheduler.stats, airMs: { ...this.scheduler.stats.airMs } },
      timeline: this.timeline.slice(-200),
      log: this.log.slice(-200),
    };
  }

  /** Test/diagnostic access. */
  get sessionContext(): SessionContext | null {
    return this.session;
  }
}

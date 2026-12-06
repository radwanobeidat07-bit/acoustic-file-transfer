/**
 * Browser runtime for the platform node: one microphone, one player, one node.
 *
 * Microphone ownership (never two capture streams at once):
 *   - When Home → Receive is listening, its receiver forwards APP frames here (`ingest`) and
 *     is used for ranging captures; the runtime opens no microphone of its own.
 *   - Otherwise "Start listening" in Chats / Nearby / Games opens the runtime's own receiver
 *     (quiet bands only, file reception, V8.2 delivery answers, ranging, carrier sense).
 *   - Starting Home → Receive stops the runtime's own receiver first.
 *
 * Every acoustic transmission is the consequence of a user action or of a frame addressed to
 * this device (see src/platform/node.ts). The runtime adds no beacon or background traffic.
 */
import type { EngineSnapshot } from '../transfer/engine';
import { MicReceiver, type AudioHealth, type ReceivedFile } from '../audio/receiverSession';
import { WaveformPlayer } from '../audio/waveformPlayer';
import { Q6_BANDS } from '../modem/quiet6/params';
import { Q6Plan, renderQ6ToSamples } from '../modem/quiet6/plan';
import { getQ6Profile } from '../modem/quiet6/params';
import { SEALED_MIME } from '../security/names';
import { openFile, OpenError, ReplayGuard } from '../security/envelope';
import { securityKv, securityStore } from '../security/identity';
import { hex } from '../security/bytes';
import { deviceName, onSecurityChanged, setDeviceName } from '../security/useSecurity';
import type { TransferSnapshot } from '../transfer/receiver';
import { V71_PROTECTION } from '../v71/strategy';
import { shortIdOf } from './appFrame';
import { renderApp } from './air';
import { PlatformNode, type PlatformIO } from './node';
import { chirp, DEFAULT_SELF_OFFSET_M } from './ranging';
import { GameManager } from './games/manager';
import { AppReplayGuard, localReplayKV, storedReplayPeers } from './replay';
import { ConfigInbox, CONFIG_SCHEMA_PREFS, encodePrefs, type Prefs } from './config';
import { saveTheme } from '../theme';

export interface PlatformSettings {
  discoverable: boolean;
  relay: boolean;
  receipts: boolean;
  readReceipts: boolean;
  encrypt: boolean;
  history: 'session' | 'persistent';
  rangingOffsetM: number;
  /** V9.3: how the offset was obtained (null: default value, not calibrated). */
  rangingCalibration?: { at: number; peer: string; referenceM: number } | null;
}

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = { discoverable: true, relay: false, receipts: true, readReceipts: false, encrypt: true, history: 'persistent', rangingOffsetM: DEFAULT_SELF_OFFSET_M };
const SETTINGS_KEY = 'aft9-platform';
const HISTORY_KEY = 'aft9-history';
const ID_KEY = 'aft9-short-id';

export interface InboxFile {
  transferId: number;
  name: string;
  mime: string;
  size: number;
  url: string;
  sha256: string;
  at: number;
  encrypted: boolean;
  sender?: string;
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? { ...fallback, ...JSON.parse(v) } : fallback;
  } catch {
    return fallback;
  }
}

export class PlatformRuntime {
  node: PlatformNode | null = null;
  games: GameManager | null = null;
  settings: PlatformSettings = loadJson(SETTINGS_KEY, DEFAULT_PLATFORM_SETTINGS);
  amplitude = 0.35;
  maxFileSize = 1 << 20;
  detectionThreshold = 0.2;
  /** Own listener state. */
  ownListening = false;
  ownStarting = false;
  ownError: string | null = null;
  health: AudioHealth | null = null;
  /** Home → Receive is listening and forwards frames here. */
  externalListening = false;
  inbox: InboxFile[] = [];
  lastSent: { tid: number; sha256: Uint8Array; name: string; at: number } | null = null;
  shortId = 0;
  identityReady = false;

  private mic: MicReceiver | null = null;
  private externalMic: MicReceiver | null = null;
  private player: WaveformPlayer | null = null;
  private listeners = new Set<() => void>();
  private lastActivity = -Infinity;
  private transfers: TransferSnapshot[] = [];
  private keys = new Map<number, Uint8Array>();
  private readonly replay = new AppReplayGuard(localReplayKV());
  /** V20: configuration proposals from paired devices, waiting for the user. */
  readonly configInbox = new ConfigInbox(() => Date.now());
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private initPromise: Promise<void> | null = null;
  private version = 0;

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get snapshotVersion(): number {
    return this.version;
  }

  private emit(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  /** Create the node (identity, keys, history). Idempotent. */
  init(): Promise<void> {
    this.initPromise ??= this.doInit();
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    let deviceId: Uint8Array | null = null;
    try {
      const id = await securityStore().identity();
      this.shortId = shortIdOf(id.id);
      deviceId = new Uint8Array(id.id.match(/../g)!.map((h) => parseInt(h, 16)));
      await this.refreshKeys();
    } catch {
      // No IndexedDB / WebCrypto identity: a random per-install short id; no encryption.
      let v = Number(localStorage.getItem(ID_KEY) ?? 0);
      if (!v) {
        v = (crypto.getRandomValues(new Uint32Array(1))[0] >>> 0) || 1;
        try { localStorage.setItem(ID_KEY, String(v)); } catch { /* private mode */ }
      }
      this.shortId = v;
    }
    const io: PlatformIO = {
      now: () => performance.now(),
      wallClock: () => Date.now(),
      setTimer: (ms, cb) => window.setTimeout(cb, ms),
      clearTimer: (id) => window.clearTimeout(id),
      random: () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32,
      transmit: async (frame, o) => {
        const p = this.ensurePlayer();
        const rate = p.sampleRate;
        const tail = o.tail ? chirp(o.tail, rate, this.amplitude * 0.9) : undefined;
        await p.playNative(renderApp(frame, { sampleRate: rate, amplitude: this.amplitude, channel: o.channel, robust: o.robust, tail, tailGapMs: 120 }));
      },
      chirp: async (kind) => {
        const p = this.ensurePlayer();
        const c = chirp(kind, p.sampleRate, this.amplitude * 0.9);
        const lead = new Float32Array(Math.round(p.sampleRate * 0.03));
        const out = new Float32Array(lead.length + c.length);
        out.set(c, lead.length);
        await p.playNative(out);
      },
      armRanging: async (id, role, futureSec, pastSec) => {
        const m = this.externalListening ? this.externalMic : this.mic;
        if (!m) throw new Error('the microphone is not listening');
        return m.armRanging(id, role, futureSec, pastSec);
      },
      channelBusy: () => performance.now() - this.lastActivity < 450,
    };
    this.node = new PlatformNode({
      id: this.shortId,
      name: deviceName(),
      deviceId,
      io,
      keyFor: (sid) => this.keys.get(sid) ?? null,
      replayGuard: this.replay,
      ...this.settings,
      fileStatus: (tid, tag) => this.fileStatus(tid, tag),
      onChange: () => { this.scheduleSave(); this.emit(); },
      onGame: (m, from, secure) => this.games?.receive(m, from, secure),
      onConfig: (schema, body, from, secure) => {
        this.configInbox.receive(schema, body, from, this.node?.peerName(from) ?? 'a device', secure, this.keys.has(from));
        this.emit();
      },
    });
    this.games = new GameManager(this.node, () => this.emit());
    // Chess rules (chess.js) load in the background, outside the main bundle and the send path.
    void import('./games/chess').catch(() => undefined);
    if (this.settings.history === 'persistent') {
      try {
        const h = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
        if (Array.isArray(h)) this.node.importHistory(h);
      } catch { /* corrupt history is ignored */ }
    }
    this.identityReady = true;
    onSecurityChanged(() => void this.refreshKeys());
    setInterval(() => this.node?.sweep(), 10_000);
    this.emit();
  }

  /** Reload the trusted-device keys (after pairing or revocation). */
  async refreshKeys(): Promise<void> {
    try {
      const list = await securityStore().trusted();
      this.keys = new Map(list.map((d) => [shortIdOf(d.id), d.controlKey]));
      // Revoked devices: drop their replay records too (a re-paired device has a new key).
      this.replay.retainOnly(this.keys.keys(), storedReplayPeers());
      this.emit();
    } catch { /* no store */ }
  }

  trustedShortIds(): Set<number> {
    return new Set(this.keys.keys());
  }

  updateSettings(p: Partial<PlatformSettings>): void {
    this.settings = { ...this.settings, ...p };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch { /* ignore */ }
    this.node?.configure(p);
    if (p.history === 'session') try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
    this.emit();
  }

  setName(n: string): void {
    this.node?.configure({ name: n });
  }

  /** V20: apply a proposal the user approved (validated again on receipt; whitelisted keys only). */
  applyConfig(id: number): boolean {
    const p = this.configInbox.take(id);
    if (!p) { this.emit(); return false; }
    const { name, theme, ...rest } = p.prefs;
    if (name) { setDeviceName(name); this.setName(name); }
    if (theme) saveTheme(theme);
    if (Object.keys(rest).length) this.updateSettings(rest);
    this.emit();
    return true;
  }

  rejectConfig(id: number): void {
    this.configInbox.dismiss(id);
    this.emit();
  }

  /** V20: propose preferences to a paired device (it must approve them). */
  async proposeConfig(peer: number, prefs: Prefs) {
    if (!this.node) throw new Error('not ready');
    return this.node.sendConfig(peer, CONFIG_SCHEMA_PREFS, encodePrefs(prefs));
  }

  private scheduleSave(): void {
    if (this.settings.history !== 'persistent' || !this.node) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(this.node!.exportHistory())); } catch { /* quota */ }
    }, 800);
  }

  clearHistory(): void {
    if (!this.node) return;
    for (const c of this.node.conversations.values()) this.node.clearConversation(c.key);
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
    this.emit();
  }

  /** Must be called synchronously inside a user gesture before the first transmission (iOS). */
  ensurePlayer(): WaveformPlayer {
    if (!this.player || !this.player.running) {
      this.player?.close();
      this.player = new WaveformPlayer();
    }
    return this.player;
  }

  get listening(): boolean {
    return this.ownListening || this.externalListening;
  }

  // ---------------------------------------------------------------- frames from any listener

  /** Frames actually decoded per physical band (channel inspector). */
  readonly bandStats = new Map<string, { frames: number; last: number; snrDb: number }>();

  ingest(data: Uint8Array, snrDb?: number, band?: string): void {
    this.lastActivity = performance.now();
    if (band) {
      const s = this.bandStats.get(band) ?? { frames: 0, last: 0, snrDb: 0 };
      s.frames++;
      s.last = performance.now();
      s.snrDb = snrDb ?? s.snrDb;
      this.bandStats.set(band, s);
    }
    void this.node?.receive(data, { snrDb });
  }

  get captureRate(): number | null {
    return (this.externalListening ? this.externalMic?.captureRate : this.mic?.captureRate) ?? null;
  }

  noteActivity(): void {
    this.lastActivity = performance.now();
  }

  noteTransfers(t: TransferSnapshot[]): void {
    this.transfers = t;
  }

  private fileStatus(tid16: number, tag: Uint8Array): { status: 'verified' | 'incomplete'; deficit: number } | null {
    const want = [...tag.slice(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join('');
    const t = this.transfers.find((x) => (x.transferId & 0xffff) === tid16 && (x.transferId >>> 16) === 0x5160 && (x.sha256 ?? '').startsWith(want));
    if (!t) return null;
    if (t.status === 'verified') return { status: 'verified', deficit: 0 };
    return { status: 'incomplete', deficit: t.erasure ? t.erasure.neededTotal : (t.missing ?? 0) };
  }

  /** V9.2: the receiver that is listening (Home → Receive or this runtime's own), for diagnostics. */
  activeReceiver(): MicReceiver | null {
    return this.externalListening ? this.externalMic : this.ownListening ? this.mic : null;
  }

  /** V9.2: decoder liveness of whichever receiver is listening (null when none). */
  pipeline() {
    return (this.externalListening ? this.externalMic : this.ownListening ? this.mic : null)?.pipeline() ?? null;
  }

  /** V9.2: the latest engine snapshot from whichever receiver is listening (diagnostics). */
  lastSnapshot: EngineSnapshot | null = null;

  noteSnapshot(s: EngineSnapshot): void {
    this.lastSnapshot = s;
  }

  /** Home → Receive tells the runtime whether it is listening (and with which receiver). */
  setExternal(mic: MicReceiver | null, listening: boolean): void {
    this.externalMic = mic;
    this.externalListening = listening;
    if (listening && this.ownListening) this.stopListening();
    this.emit();
  }

  /** Called by Home → Receive before it opens the microphone. */
  yieldMicrophone(): void {
    if (this.ownListening || this.ownStarting) this.stopListening();
  }

  // ---------------------------------------------------------------- own listener

  async startListening(): Promise<void> {
    if (this.externalListening || this.ownListening || this.ownStarting) return;
    await this.init();
    this.ensurePlayer(); // inside the user's tap
    this.ownStarting = true;
    this.ownError = null;
    this.emit();
    this.mic ??= new MicReceiver({
      onSnapshot: (s) => { this.transfers = s.transfers; this.lastSnapshot = s; if (s.sync !== 'searching') this.lastActivity = performance.now(); },
      onLogs: () => {},
      onFile: (f, acceptSecure) => void this.onFile(f, acceptSecure),
      onError: (m) => { this.ownError = m; this.emit(); },
      onAudioState: (h) => { this.health = h; this.emit(); },
      onApp: (d, snr, band) => this.ingest(d, snr, band),
      onQ6Sync: () => this.noteActivity(),
    });
    try {
      await this.mic.start({
        profiles: [],
        maxFileSize: this.maxFileSize,
        detectionThreshold: this.detectionThreshold,
        quiet6: Q6_BANDS,
        ranging: true,
        platform: true,
        repairAnswers: { amplitude: this.amplitude, turnaroundMs: 250 },
      });
      this.ownListening = true;
    } catch (e) {
      this.ownError = (e as Error).message;
    } finally {
      this.ownStarting = false;
      this.emit();
    }
  }

  stopListening(): void {
    this.mic?.stop();
    this.ownListening = false;
    this.ownStarting = false;
    this.emit();
  }

  private async onFile(f: ReceivedFile, acceptSecure?: () => void): Promise<void> {
    if (this.inbox.some((x) => x.transferId === f.transferId)) return;
    try {
      if (f.mime !== SEALED_MIME) {
        const url = URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: f.mime || 'application/octet-stream' }));
        this.inbox.unshift({ transferId: f.transferId, name: f.name, mime: f.mime, size: f.bytes.length, url, sha256: f.sha256, at: Date.now(), encrypted: false });
      } else {
        const store = securityStore();
        const me = await store.peekIdentity();
        if (!me) throw new OpenError('unknown-sender', 'An encrypted file arrived, but this device has never been paired.');
        const o = await openFile(me, await store.trusted(), f.bytes, new ReplayGuard(securityKv()), { maxSize: this.maxFileSize });
        acceptSecure?.();
        const url = URL.createObjectURL(new Blob([o.bytes.buffer as ArrayBuffer], { type: o.mime || 'application/octet-stream' }));
        this.inbox.unshift({ transferId: f.transferId, name: o.name, mime: o.mime, size: o.bytes.length, url, sha256: hex(o.sha256), at: Date.now(), encrypted: true, sender: o.sender.name });
      }
      if (this.inbox.length > 20) for (const x of this.inbox.splice(20)) URL.revokeObjectURL(x.url);
    } catch (e) {
      this.ownError = e instanceof OpenError ? e.message : `File could not be verified: ${(e as Error).message}`;
    }
    this.emit();
  }

  // ---------------------------------------------------------------- files from chats / broadcast

  /** Home → Send reports what it transmitted (broadcast receipts). */
  noteSent(tid: number, sha256: Uint8Array, name: string): void {
    this.lastSent = { tid: tid & 0xffff, sha256, name, at: Date.now() };
    this.emit();
  }

  /**
   * One-way quiet broadcast of a file (chat attachments): V6 automatic profile with the
   * Reliability recovery-packet policy, no feedback. Receivers verify SHA-256 as usual.
   */
  async sendFileOneWay(file: { name: string; mime: string; bytes: Uint8Array }): Promise<{ tid: number; seconds: number }> {
    const p = this.ensurePlayer();
    const profile = getQ6Profile('q6-auto')!;
    const plan = await Q6Plan.create(file, { profile, maxFileSize: this.maxFileSize, compression: 'auto', protection: V71_PROTECTION.reliability });
    const samples = renderQ6ToSamples(plan, plan.bursts(), p.sampleRate, this.amplitude);
    this.noteSent(plan.info.tid, plan.info.sha256, file.name);
    await p.playNative(samples);
    return { tid: plan.info.tid, seconds: samples.length / p.sampleRate };
  }
}

export const platform = new PlatformRuntime();

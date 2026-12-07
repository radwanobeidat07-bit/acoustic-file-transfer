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
import { MicReceiver, type AudioHealth, type DecoderConfig, type ReceivedFile } from '../audio/receiverSession';
import { WaveformPlayer } from '../audio/waveformPlayer';
import { AcousticPlayer } from '../audio/player';
import { platformInfo } from '../audio/microphone';
import { Q6Plan, renderQ6, renderQ6ToSamples, type Q6Source } from '../modem/quiet6/plan';
import { getQ6Profile, type Q6Band } from '../modem/quiet6/params';
import { kindName, LinkLog } from '../diag/linkLog';
import { MSG } from '../diag/receiveTest';
import type { RepairAnswerConfig } from '../workers/messages';
import { SEALED_MIME } from '../security/names';
import { openFile, OpenError, ReplayGuard } from '../security/envelope';
import { securityKv, securityStore } from '../security/identity';
import { hex } from '../security/bytes';
import { deviceName, onSecurityChanged, setDeviceName } from '../security/useSecurity';
import type { TransferSnapshot } from '../transfer/receiver';
import { V71_PROTECTION } from '../v71/strategy';
import { shortIdOf } from './appFrame';
import { renderApp } from './air';
import { channelTier, physicalChannel } from './channels';
import { LinkDiagnostics } from './linkDiag';
import { adoptProfile, loadLinkPrefs, localLinkStore, profileLabel, profilePermitted, saveLinkPrefs, type LinkEnv, type LinkPrefs } from './linkProfile';
import { PlatformNode, type PlatformIO } from './node';
import { DEFAULT_QUIET_RX, listenBands, quietRxConfig, rxMaskOf, type QuietRxSettings } from './rxConfig';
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
/** V9.4: frames on the audible compatibility band are played at most this loud (digital peak), below the user's level. */
export const AUDIBLE_FRAME_LEVEL = 0.2;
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

  /** V9.4: directional link settings of this device (consent, microphone, validated profile). */
  linkPrefs: LinkPrefs = loadLinkPrefs();
  /** V9.4: acquisition threshold and receiver stages shared by every quiet listener (set from the app settings). */
  quietRx: QuietRxSettings = { ...DEFAULT_QUIET_RX };
  /** V9.4: what was transmitted and received, for the copyable report. */
  readonly linkLog = new LinkLog();
  /** V9.4: Fix connection (receive test, transmit test, self-test, report). */
  readonly diag = new LinkDiagnostics(this);
  /** V9.4: the listener still runs with a configuration from before the last profile change. */
  private rxStale = false;
  private directPlayer: AcousticPlayer | null = null;
  private bandPrev = new Map<string, { detections: number; headerFailures: number; crcFailed: number; framesOk: number }>();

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

  /** V9.4: something a screen shows has changed. */
  touch(): void {
    this.emit();
  }

  // ---------------------------------------------------------------- V9.4 link profiles

  /** What this device can do without a tap: only Android reopens the microphone reliably on its own. */
  linkEnv(): LinkEnv {
    return { canRelease: platformInfo().platform === 'Android' || this.linkPrefs.micRelease === 'always' };
  }

  setLinkPrefs(patch: Partial<LinkPrefs>): void {
    const before = this.linkPrefs;
    let next: LinkPrefs = { ...before, ...patch };
    // A validated profile never outlives the consent it needed.
    if (next.bootstrap && !profilePermitted(next.bootstrap, next)) next = { ...next, bootstrap: null };
    this.linkPrefs = next;
    saveLinkPrefs(next);
    if (JSON.stringify(this.rxConfig()) !== this.rxConfigKey || next.inputDeviceId !== before.inputDeviceId) this.rxStale = true;
    this.emit();
  }

  /** Bands every listener of this device decodes (the direct receiver uses the same list). */
  listenBands(): Q6Band[] {
    return listenBands({ audible: this.listensAudible() });
  }

  private listensAudible(): boolean {
    return this.diag.wantsTestConfig || this.linkPrefs.listenAudible || this.linkPrefs.allowAudible;
  }

  /** The shared part of a quiet receiver's configuration (Home → Receive uses it too). */
  quietConfig(): Pick<DecoderConfig, 'quiet6' | 'q6Threshold' | 'q6Stages'> {
    return quietRxConfig(this.quietRx, { audible: this.listensAudible() });
  }

  /**
   * How this device's file-completion answers are sent: on the return profile validated for it
   * (band, wake-up pilot, microphone release, player), so that they use the same corrected
   * transport as every other answer. Without a validated profile: the main quiet band, as before.
   */
  answerTransport(): Pick<RepairAnswerConfig, 'band' | 'leadMs' | 'micRelease' | 'direct'> {
    const b = this.linkPrefs.bootstrap;
    if (!b || !profilePermitted(b, this.linkPrefs)) return {};
    return {
      ...(b.channel !== 0 ? { band: physicalChannel(b.channel).band.key } : {}),
      ...(b.leadMs ? { leadMs: b.leadMs } : {}),
      ...(b.micRelease ? { micRelease: true } : {}),
      ...(b.direct ? { direct: true } : {}),
    };
  }

  /** Level actually used for a frame on `channel` (the audible band is played more quietly). */
  frameAmplitude(channel: number): number {
    return channelTier(channel) === 'audible' ? Math.min(this.amplitude, AUDIBLE_FRAME_LEVEL) : this.amplitude;
  }

  /** The runtime's own receiver (null until it was started once). */
  ownReceiver(): MicReceiver | null {
    return this.mic;
  }

  /** Create the direct file player inside a user tap (later direct playback reuses its output). */
  primeDirect(): void {
    this.directPlayer ??= new AcousticPlayer();
  }

  stopDirect(): void {
    this.directPlayer?.stop();
  }

  /** Play units through the direct file sender's player (src/audio/player.ts playStream), exactly as Home → Send does. */
  private playDirectUnits(prepare: (sampleRate: number) => { units: Iterator<{ samples: Float32Array; index: number }>; duration: number; total: number }): Promise<{ sampleRate: number; seconds: number }> {
    const pl = (this.directPlayer ??= new AcousticPlayer());
    return new Promise((resolve, reject) => {
      let sampleRate = 0, seconds = 0;
      pl.playStream({
        prepare: (sr) => {
          const r = prepare(sr);
          sampleRate = sr;
          seconds = r.duration;
          return r;
        },
        onProgress: () => undefined,
        onEnded: (completed) => (completed ? resolve({ sampleRate, seconds }) : reject(new Error('direct playback was stopped'))),
        keepContext: true,
      }).catch(reject);
    });
  }

  private playDirect(render: (sampleRate: number) => Float32Array): Promise<{ sampleRate: number; seconds: number }> {
    return this.playDirectUnits((sr) => {
      const samples = render(sr);
      return { units: [{ samples, index: 0 }][Symbol.iterator](), duration: samples.length / sr, total: 1 };
    });
  }

  /** A real quiet file through the direct file sender (no microphone, no feedback): the diagnostic's direct-modem check. */
  async sendDirectFile(file: Q6Source): Promise<{ sampleRate: number; seconds: number }> {
    const profile = getQ6Profile('q6-auto')!;
    const plan = await Q6Plan.create(file, { profile, maxFileSize: this.maxFileSize, compression: 'off', protection: V71_PROTECTION.reliability });
    const bursts = plan.bursts();
    return this.playDirectUnits((sr) => ({ units: renderQ6(plan, bursts, sr, this.amplitude), duration: plan.airtime(bursts), total: bursts.length }));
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
        const amplitude = this.frameAmplitude(o.channel);
        const tag = `#${o.seq ?? '?'} ${kindName(frame.kind)}`;
        // A ranging frame carries a timing signal this device records itself: platform player, microphone open.
        const direct = o.path === 'direct' && !o.tail;
        const play = async () => {
          if (direct) {
            const r = await this.playDirect((rate) => renderApp(frame, { sampleRate: rate, amplitude, channel: o.channel, robust: o.robust, leadMs: o.leadMs }));
            this.linkLog.add('audio', `${tag} playback completed (direct file player): ${(r.seconds * 1000).toFixed(0)} ms at ${r.sampleRate} Hz, level ${amplitude.toFixed(2)}`);
            return;
          }
          const p = this.ensurePlayer();
          const rate = p.sampleRate;
          const tail = o.tail ? chirp(o.tail, rate, this.amplitude * 0.9) : undefined;
          const samples = renderApp(frame, { sampleRate: rate, amplitude, channel: o.channel, robust: o.robust, leadMs: o.leadMs, tail, tailGapMs: 120 });
          const handed = performance.now();
          const r = await p.playNative(samples);
          const startIn = r.start - performance.timeOrigin - handed;
          this.linkLog.add('audio', `${tag} playback completed (platform player): ${((samples.length / rate) * 1000).toFixed(0)} ms at ${rate} Hz, level ${amplitude.toFixed(2)}, output started ${startIn.toFixed(0)} ms after it was handed over${p.outputLatencyMs !== null ? `, reported output latency ${p.outputLatencyMs} ms` : ''}, output ${p.state}`);
        };
        const mic = this.activeReceiver();
        try {
          if (o.micRelease && mic && !o.tail) await mic.withRelease(play);
          else await play();
        } catch (e) {
          const msg = (e as Error).message;
          this.linkLog.add('audio', `${tag} playback FAILED: ${msg}${/interrupt|paused|suspend/i.test(msg) ? ` — ${MSG.playbackInterrupted}` : ''}`);
          throw e;
        }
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
      link: {
        prefs: () => this.linkPrefs,
        env: () => this.linkEnv(),
        store: localLinkStore(),
        rxMask: () => rxMaskOf(this.listenBands()),
        adopt: (prof, source, peer) => {
          const next = adoptProfile(this.linkPrefs, this.linkEnv(), prof, source, Date.now(), this.node?.peerName(peer));
          this.linkPrefs = next;
          saveLinkPrefs(next);
          this.rxStale = true;
          this.linkLog.add('note', `return profile adopted for this device (${source}): ${profileLabel(prof)}`);
        },
      },
      onTxEvent: (e) => {
        const what = `#${e.seq} ${kindName(e.kind)} id ${e.id} to ${e.dst === 0 ? 'everyone' : this.node?.peerName(e.dst) ?? e.dst.toString(16)}`;
        if (e.phase === 'queued') this.linkLog.add('tx', `${what} queued: ${profileLabel(e.profile)}, ${e.modeName}, ${e.bodyBytes} B, ${e.airMs.toFixed(0)} ms on air, level ${this.frameAmplitude(e.profile.channel).toFixed(2)}`);
        else if (e.phase === 'started') this.linkLog.add('tx', `${what} scheduled (handed to the audio output)`);
        else if (e.phase === 'played') this.linkLog.add('tx', `${what} playback completed (not proof of emission)`);
        else if (e.phase === 'suppressed') this.linkLog.add('tx', `${what} NOT sent: receive-only mode`);
        else this.linkLog.add('tx', `${what} FAILED: ${e.error ?? 'unknown error'}`);
      },
      onRxEvent: (e) => {
        const from = e.kind < 0 ? 'unknown sender' : e.outcome === 'own' ? 'this device' : this.node?.peerName(e.src) ?? e.src.toString(16);
        const outcome = e.outcome === 'accepted' ? 'accepted by the application' : e.outcome === 'own' ? 'own frame heard by own microphone (emission confirmed here)' : e.outcome === 'not-for-me' ? 'valid, addressed to another device' : `REJECTED (${e.outcome})`;
        this.linkLog.add('rx', `${kindName(e.kind)}${e.kind >= 0 ? ` id ${e.id}` : ''} from ${from}: CRC valid, ${outcome}${e.band ? ` · band ${e.band}` : ''}${e.snrDb !== undefined ? ` · SNR ${e.snrDb.toFixed(0)} dB` : ''}${e.levelDb !== undefined ? ` · level ${e.levelDb.toFixed(0)} dBFS` : ''}`);
        this.diag.onRxEvent(e, e.hello ?? null);
      },
      onSelfHeard: (f, meta) => this.diag.onSelfHeard(f, meta),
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
    setInterval(() => {
      this.node?.sweep();
      this.refreshListener();
    }, 10_000);
    this.emit();
  }

  /**
   * V9.4: a listener started before the last profile change still answers file senders the old
   * way. Restart it once nothing is being received (the decoder's packets belong to finished or
   * abandoned transfers then). Needs no tap on Android and desktop; elsewhere a failed restart
   * shows the usual "Start listening" state.
   */
  private refreshListener(): void {
    if (!this.rxStale || !this.ownListening || this.diag.wantsTestConfig || this.diag.tx?.state === 'running') return;
    // Nothing was being acquired or decoded recently.
    if (performance.now() - this.lastActivity < 20_000) return;
    if (this.mic?.released) return;
    this.linkLog.add('note', 'listener restarted to apply the changed link profile');
    this.stopListening();
    void this.startListening();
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

  ingest(data: Uint8Array, snrDb?: number, band?: string, extra?: { levelDb?: number; modeId?: number; t: number }): void {
    this.lastActivity = performance.now();
    if (band) {
      const s = this.bandStats.get(band) ?? { frames: 0, last: 0, snrDb: 0 };
      s.frames++;
      s.last = performance.now();
      s.snrDb = snrDb ?? s.snrDb;
      this.bandStats.set(band, s);
    }
    void this.node?.receive(data, { snrDb, band, levelDb: extra?.levelDb });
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
    this.observe(s);
  }

  /** V9.4: per-band receiver stages for the event log (preamble, header, CRC) and the running tests. */
  private observe(s: EngineSnapshot): void {
    this.diag.onSnapshot(s);
    for (const b of s.quiet6?.bands ?? []) {
      const prev = this.bandPrev.get(b.key);
      const cur = { detections: b.detections, headerFailures: b.headerFailures, crcFailed: b.crcFailed, framesOk: b.framesOk };
      this.bandPrev.set(b.key, cur);
      // A restarted decoder counts from zero again.
      if (!prev || cur.detections < prev.detections) continue;
      const d = { pre: cur.detections - prev.detections, hdr: cur.headerFailures - prev.headerFailures, crc: cur.crcFailed - prev.crcFailed, ok: cur.framesOk - prev.framesOk };
      if (d.pre || d.hdr || d.crc || d.ok) {
        this.linkLog.add('rx', `${b.label}: ${[d.pre ? `${d.pre} preamble${d.pre > 1 ? 's' : ''} acquired` : '', d.hdr ? `${d.hdr} header${d.hdr > 1 ? 's' : ''} REJECTED` : '', d.crc ? `${d.crc} payload CRC FAILED` : '', d.ok ? `${d.ok} frame${d.ok > 1 ? 's' : ''} with valid CRC` : ''].filter(Boolean).join(', ')} · in-band level ${b.bandRmsDb.toFixed(0)} dBFS`);
      }
    }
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
      onSnapshot: (s) => { this.transfers = s.transfers; this.lastSnapshot = s; this.observe(s); if (s.sync !== 'searching') this.lastActivity = performance.now(); },
      onLogs: () => {},
      onFile: (f, acceptSecure) => void this.onFile(f, acceptSecure),
      onError: (m) => { this.ownError = m; this.linkLog.add('audio', `receiver error: ${m}`); this.emit(); },
      onAudioState: (h) => { this.health = h; this.linkLog.add('audio', `microphone ${h.state}: ${h.detail}`); this.emit(); },
      onApp: (d, snr, band, extra) => this.ingest(d, snr, band, extra),
      onDiag: (m) => { this.diag.onTones(m.a, m.b); this.emit(); },
      onQ6Sync: () => this.noteActivity(),
    });
    try {
      const cfg = this.rxConfig();
      this.rxConfigKey = JSON.stringify(cfg);
      this.rxStale = false;
      this.bandPrev.clear();
      const info = await this.mic.start(cfg, undefined, { deviceId: this.linkPrefs.inputDeviceId });
      this.ownListening = true;
      this.linkLog.add('audio', `listening: ${info.label}${info.diagnostics.deviceFallback ? ' (the selected input was not available: default used)' : ''}, capture ${info.sampleRate} Hz, bands ${(cfg.quiet6 ?? []).map((b) => b.key).join(' ')}, threshold ${cfg.q6Threshold}, answers ${cfg.repairAnswers ? `on ${cfg.repairAnswers.band ?? 'near'}${cfg.repairAnswers.micRelease ? ', microphone released' : ''}` : 'off (test mode)'}`);
    } catch (e) {
      this.ownError = (e as Error).message;
    } finally {
      this.ownStarting = false;
      this.emit();
    }
  }

  private rxConfigKey = '';

  /**
   * V9.4: the own listener's decoder configuration. The quiet part is shared with Home → Receive
   * (src/platform/rxConfig.ts). During a receive test or self-test: every band, the tone
   * measurement, and no answers at all.
   */
  rxConfig(): DecoderConfig {
    const test = this.diag.wantsTestConfig;
    return {
      profiles: [],
      maxFileSize: this.maxFileSize,
      detectionThreshold: this.detectionThreshold,
      ...this.quietConfig(),
      ranging: true,
      platform: true,
      ...(test ? { diagTones: true } : { repairAnswers: { amplitude: this.amplitude, turnaroundMs: 250, ...this.answerTransport() } }),
    };
  }

  stopListening(): void {
    this.mic?.stop();
    this.ownListening = false;
    this.ownStarting = false;
    this.emit();
  }

  /** V9.4: Home → Receive reports a verified plain file; true when it was a diagnostic test file. */
  noteFile(name: string, bytes: Uint8Array): boolean {
    return this.diag.onFile(name, bytes);
  }

  private async onFile(f: ReceivedFile, acceptSecure?: () => void): Promise<void> {
    if (f.mime !== SEALED_MIME && this.diag.onFile(f.name, f.bytes)) return;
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

/**
 * V8: one owner for the page's audio session (W3C Audio Session API, WebKit / iOS 16.4+).
 *
 * Why this exists. WebKit rejects getUserMedia() with InvalidStateError "AudioSession
 * category is not compatible with audio capture." whenever the page's audio session type
 * is anything other than "auto" or "play-and-record" (WebCore MediaDevices.cpp; w3c/
 * audio-session#46). Up to V7.2 every player set `navigator.audioSession.type =
 * 'playback'` (so the iOS ring/silent switch would not mute the modem), including the
 * reply player a V7.1+ quiet receiver creates *before* it opens the microphone — so every
 * quiet receive on an iPhone failed, and a sender's feedback microphone failed too.
 *
 * Rule. The session type is derived from what is currently held, never set ad hoc:
 *   - any capture hold          → "play-and-record" (capture-compatible; WebKit routes its
 *                                  output to the loudspeaker unless the earpiece is preferred)
 *   - only playback holds        → "playback" (silent switch does not mute the modem)
 *   - nothing held               → left unchanged (no cycling between half-duplex turns)
 * A component that will open the microphone during an operation takes its capture hold
 * *before* it starts playing, so the type does not change mid-operation.
 *
 * Browsers without navigator.audioSession: every call is a no-op.
 */

export type AudioSessionType = 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
export type AudioUse = 'capture' | 'playback';

interface DomAudioSession extends EventTarget {
  type: AudioSessionType;
  readonly state?: 'active' | 'interrupted' | 'inactive';
}

export interface AudioSessionEvent {
  t: number;
  what: string;
}

export interface AudioSessionHost {
  /** The page's AudioSession, or null where the API does not exist. */
  session(): DomAudioSession | null;
  now(): number;
}

const browserHost: AudioSessionHost = {
  session: () => (typeof navigator !== 'undefined' ? ((navigator as Navigator & { audioSession?: DomAudioSession }).audioSession ?? null) : null),
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
};

export interface AudioSessionStatus {
  available: boolean;
  type: string | null;
  state: string | null;
  holds: { capture: number; playback: number };
  /** The last type this manager asked for, and whether the browser accepted it. */
  requested: AudioSessionType | null;
  rejected: string | null;
  events: AudioSessionEvent[];
}

export class AudioSessionManager {
  private capture = new Map<number, string>();
  private playback = new Map<number, string>();
  private nextId = 1;
  private requested: AudioSessionType | null = null;
  private rejected: string | null = null;
  /** "auto" instead of "play-and-record" for capture (evidence-based fallback, see captureFallback). */
  private captureType: AudioSessionType = 'play-and-record';
  private readonly events: AudioSessionEvent[] = [];
  private listening = false;
  private readonly stateListeners = new Set<(state: string) => void>();

  constructor(private readonly host: AudioSessionHost = browserHost) {}

  get available(): boolean {
    return !!this.host.session();
  }

  /** Current type as the browser reports it (null without the API). */
  get type(): string | null {
    try {
      return this.host.session()?.type ?? null;
    } catch {
      return null;
    }
  }

  get state(): string | null {
    try {
      return this.host.session()?.state ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Hold the session for a use. Synchronous: call it inside the user gesture, before any
   * await, and before creating AudioContexts. Returns the release function (idempotent).
   */
  acquire(use: AudioUse, owner: string): () => void {
    const id = this.nextId++;
    (use === 'capture' ? this.capture : this.playback).set(id, owner);
    this.log(`acquire ${use} (${owner})`);
    this.apply();
    this.watchState();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      (use === 'capture' ? this.capture : this.playback).delete(id);
      this.log(`release ${use} (${owner})`);
      // Deliberately no apply(): dropping back to "playback" between half-duplex turns
      // would cycle categories; the next acquire decides.
    };
  }

  /** The type the current holds require (null: leave the session alone). */
  desired(): AudioSessionType | null {
    if (this.capture.size) return this.captureType;
    if (this.playback.size) return 'playback';
    return null;
  }

  /**
   * getUserMedia still failed with the capture-compatible type: switch capture to the
   * browser-managed "auto" type once (never back and forth). Returns true if a retry is
   * worthwhile.
   */
  captureFallback(): boolean {
    if (!this.available || this.captureType === 'auto') return false;
    this.captureType = 'auto';
    this.log('fallback: capture uses "auto"');
    this.apply();
    return true;
  }

  onStateChange(fn: (state: string) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  status(): AudioSessionStatus {
    return {
      available: this.available,
      type: this.type,
      state: this.state,
      holds: { capture: this.capture.size, playback: this.playback.size },
      requested: this.requested,
      rejected: this.rejected,
      events: this.events.slice(-40),
    };
  }

  private apply(): void {
    const s = this.host.session();
    const want = this.desired();
    if (!s || !want) return;
    let current: string | null = null;
    try {
      current = s.type;
    } catch {
      /* unreadable */
    }
    if (current === want) return;
    this.requested = want;
    try {
      s.type = want;
      const after = s.type;
      this.rejected = after === want ? null : `browser kept "${after}"`;
      this.log(`type ${current ?? '?'} → ${want}${this.rejected ? ` (${this.rejected})` : ''}`);
    } catch (e) {
      this.rejected = (e as Error).message || String(e);
      this.log(`type ${want} rejected: ${this.rejected}`);
    }
  }

  private watchState(): void {
    if (this.listening) return;
    const s = this.host.session();
    if (!s?.addEventListener) return;
    this.listening = true;
    s.addEventListener('statechange', () => {
      const st = this.state ?? '?';
      this.log(`state ${st}`);
      for (const fn of this.stateListeners) fn(st);
    });
  }

  private log(what: string): void {
    this.events.push({ t: Math.round(this.host.now()), what });
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
  }
}

/** The page's single manager. */
export const audioSession = new AudioSessionManager();

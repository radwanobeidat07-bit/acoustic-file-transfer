/**
 * V8 browser audio lifecycle — MOCKED browser APIs (no real browser, no real iPhone).
 *
 * The fake getUserMedia below models the rule in WebKit's MediaDevices.cpp: audio capture
 * is rejected with InvalidStateError "AudioSession category is not compatible with audio
 * capture." unless the page's audio session type is "auto" or "play-and-record". These
 * tests show the V7.2 ordering failing under that rule and the V8 ordering succeeding;
 * they do not prove what a physical iPhone does.
 */
import { describe, expect, it } from 'vitest';
import { AudioSessionManager, type AudioSessionHost, type AudioSessionType } from '../src/audio/audioSession';
import { classifyMediaError, emptyDiagnostics, MicError, micDiagnosticsText, micErrorMessage, openMicrophone, platformInfo } from '../src/audio/microphone';

class FakeSession extends EventTarget {
  private t: AudioSessionType = 'auto';
  state: 'active' | 'interrupted' | 'inactive' = 'inactive';
  writes: AudioSessionType[] = [];
  /** Simulate a browser that throws on assignment, or silently ignores it. */
  throwOnSet = false;
  ignoreSet = false;
  get type(): AudioSessionType {
    return this.t;
  }
  set type(v: AudioSessionType) {
    if (this.throwOnSet) throw new TypeError('not supported');
    this.writes.push(v);
    if (!this.ignoreSet) this.t = v;
  }
  interrupt(st: 'active' | 'interrupted') {
    this.state = st;
    this.dispatchEvent(new Event('statechange'));
  }
}

function host(s: FakeSession | null): AudioSessionHost {
  let t = 0;
  return { session: () => s as never, now: () => (t += 1) };
}

const fakeStream = { getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;

function domError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/** getUserMedia following WebKit's audio-session rule. */
function webkitGum(s: FakeSession, extra?: (c: MediaStreamConstraints) => Error | null) {
  const calls: MediaStreamConstraints[] = [];
  const gum = async (c: MediaStreamConstraints) => {
    calls.push(c);
    if (s.type !== 'auto' && s.type !== 'play-and-record') throw domError('InvalidStateError', 'AudioSession category is not compatible with audio capture.');
    const e = extra?.(c);
    if (e) throw e;
    return fakeStream;
  };
  return { gum, calls };
}

describe('V8 audio session manager (mocked)', () => {
  it('reproduces the V7.2 failure: a playback session set before capture makes WebKit refuse the microphone', async () => {
    const s = new FakeSession();
    const m = new AudioSessionManager(host(s));
    // V7.2 order: the reply player forced "playback", then the receiver asked for the microphone.
    s.type = 'playback';
    const { gum } = webkitGum(s);
    await expect(gum({ audio: true })).rejects.toThrow('AudioSession category is not compatible with audio capture.');
    // V8: the receiver takes its capture hold first → play-and-record → capture works.
    const release = m.acquire('capture', 'microphone');
    expect(s.type).toBe('play-and-record');
    await expect(openMicrophone(emptyDiagnostics(m), { session: m, getUserMedia: gum })).resolves.toBe(fakeStream);
    release();
  });

  it('a player created next to a live microphone cannot overwrite the capture-compatible type', () => {
    const s = new FakeSession();
    const m = new AudioSessionManager(host(s));
    const cap = m.acquire('capture', 'microphone');
    const play = m.acquire('playback', 'reply player');
    expect(s.type).toBe('play-and-record');
    play();
    expect(s.type).toBe('play-and-record');
    cap();
    // Releasing never cycles the category; the next acquire decides.
    expect(s.type).toBe('play-and-record');
    expect(s.writes).toEqual(['play-and-record']);
  });

  it('send then receive, receive then send, repeated start/stop: no capture-incompatible state at capture time', async () => {
    const s = new FakeSession();
    const m = new AudioSessionManager(host(s));
    const { gum } = webkitGum(s);
    // Send (playback only) → "playback" (silent switch does not mute the modem).
    const p1 = m.acquire('playback', 'player');
    expect(s.type).toBe('playback');
    p1();
    // Receive: capture first.
    for (let i = 0; i < 3; i++) {
      const c = m.acquire('capture', 'microphone');
      await expect(openMicrophone(emptyDiagnostics(m), { session: m, getUserMedia: gum })).resolves.toBe(fakeStream);
      c();
    }
    // Send again with no capture held → playback; a sender that will listen takes its capture hold first.
    const p2 = m.acquire('playback', 'player');
    expect(s.type).toBe('playback');
    p2();
    const fc = m.acquire('capture', 'sender feedback');
    const p3 = m.acquire('playback', 'player');
    expect(s.type).toBe('play-and-record');
    await expect(openMicrophone(emptyDiagnostics(m), { session: m, getUserMedia: gum })).resolves.toBe(fakeStream);
    p3();
    fc();
    // Changes only when the needed type changes (no cycling inside an operation).
    expect(s.writes).toEqual(['playback', 'play-and-record', 'playback', 'play-and-record']);
  });

  it('without the Audio Session API every call is a harmless no-op', async () => {
    const m = new AudioSessionManager(host(null));
    const r = m.acquire('capture', 'microphone');
    expect(m.available).toBe(false);
    expect(m.type).toBeNull();
    expect(m.captureFallback()).toBe(false);
    await expect(openMicrophone(emptyDiagnostics(m), { session: m, getUserMedia: async () => fakeStream })).resolves.toBe(fakeStream);
    r();
  });

  it('an assignment the browser rejects or ignores is recorded, not fatal', () => {
    const s = new FakeSession();
    s.throwOnSet = true;
    const m = new AudioSessionManager(host(s));
    m.acquire('capture', 'microphone');
    expect(m.status().rejected).toContain('not supported');
    const s2 = new FakeSession();
    s2.ignoreSet = true;
    const m2 = new AudioSessionManager(host(s2));
    m2.acquire('capture', 'microphone');
    expect(m2.status().rejected).toContain('browser kept "auto"');
  });

  it('falls back once to "auto" when capture is still refused with play-and-record, never back and forth', async () => {
    const s = new FakeSession();
    const m = new AudioSessionManager(host(s));
    m.acquire('capture', 'microphone');
    let n = 0;
    const gum = async () => {
      n++;
      if (s.type !== 'auto') throw domError('InvalidStateError', 'AudioSession category is not compatible with audio capture.');
      return fakeStream;
    };
    const d = emptyDiagnostics(m);
    await expect(openMicrophone(d, { session: m, getUserMedia: gum })).resolves.toBe(fakeStream);
    expect(n).toBe(2);
    expect(s.type).toBe('auto');
    expect(d.attempts.map((a) => a.sessionType)).toEqual(['play-and-record', 'auto']);
    // A second refusal under "auto" is reported, not retried again.
    const gum2 = async () => { throw domError('InvalidStateError', 'AudioSession category is not compatible with audio capture.'); };
    await expect(openMicrophone(emptyDiagnostics(m), { session: m, getUserMedia: gum2 })).rejects.toMatchObject({ kind: 'session-category' });
  });

  it('statechange (interruption) is forwarded to listeners', () => {
    const s = new FakeSession();
    const m = new AudioSessionManager(host(s));
    const seen: string[] = [];
    m.onStateChange((st) => seen.push(st));
    m.acquire('capture', 'microphone');
    s.interrupt('interrupted');
    s.interrupt('active');
    expect(seen).toEqual(['interrupted', 'active']);
    expect(m.status().events.some((e) => e.what === 'state interrupted')).toBe(true);
  });
});

describe('V8 microphone opening (mocked getUserMedia)', () => {
  const m = () => new AudioSessionManager(host(new FakeSession()));

  it('never retries after a permission denial', async () => {
    let n = 0;
    const gum = async () => { n++; throw domError('NotAllowedError', 'Permission denied'); };
    const p = openMicrophone(emptyDiagnostics(), { session: m(), getUserMedia: gum });
    await expect(p).rejects.toMatchObject({ kind: 'permission-denied' });
    expect(n).toBe(1);
  });

  it('steps down the constraint ladder only for constraint errors', async () => {
    const seen: unknown[] = [];
    const gum = async (c: MediaStreamConstraints) => {
      seen.push(c.audio);
      if (c.audio !== true) throw domError('OverconstrainedError', 'channelCount');
      return fakeStream;
    };
    const d = emptyDiagnostics();
    await expect(openMicrophone(d, { session: m(), getUserMedia: gum })).resolves.toBe(fakeStream);
    expect(seen.length).toBe(3);
    expect(d.granted).toBe('browser defaults');
    expect(d.attempts.filter((a) => !a.ok).length).toBe(2);
  });

  it('a busy microphone is reported once (no ladder)', async () => {
    let n = 0;
    const gum = async () => { n++; throw domError('NotReadableError', 'Could not start audio source'); };
    await expect(openMicrophone(emptyDiagnostics(), { session: m(), getUserMedia: gum })).rejects.toMatchObject({ kind: 'in-use' });
    expect(n).toBe(1);
  });

  it('cancellation between attempts stops the ladder', async () => {
    let cancel = false;
    const gum = async () => { cancel = true; throw domError('OverconstrainedError', 'x'); };
    await expect(openMicrophone(emptyDiagnostics(), { session: m(), getUserMedia: gum, cancelled: () => cancel })).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('classifies errors and never tells the user to move closer when the microphone failed', () => {
    expect(classifyMediaError(domError('InvalidStateError', 'AudioSession category is not compatible with audio capture.'))).toBe('session-category');
    expect(classifyMediaError(domError('InvalidStateError', 'Document is not fully active'))).toBe('unknown');
    expect(classifyMediaError(domError('NotFoundError', ''))).toBe('unavailable');
    expect(classifyMediaError(domError('TypeError', ''))).toBe('constraints');
    for (const k of ['insecure-context', 'no-api', 'permission-denied', 'unavailable', 'in-use', 'session-category', 'constraints', 'context-suspended', 'worklet-failed', 'unknown'] as const) {
      expect(micErrorMessage(k)).not.toMatch(/closer/i);
    }
  });

  it('the diagnostic report carries the failure without audio or identifiers', async () => {
    const s = new FakeSession();
    s.type = 'playback';
    const mm = new AudioSessionManager(host(s));
    const d = emptyDiagnostics(mm);
    const gum = async () => { throw domError('InvalidStateError', 'AudioSession category is not compatible with audio capture.'); };
    try {
      await openMicrophone(d, { session: mm, getUserMedia: gum });
    } catch (e) {
      expect(e).toBeInstanceOf(MicError);
    }
    const txt = micDiagnosticsText(d);
    expect(txt).toContain('InvalidStateError: AudioSession category is not compatible with audio capture.');
    expect(txt).toContain('type before playback');
  });

  it('coarse platform detection (iPhone Safari, iPhone Chrome, iPadOS desktop UA, Android, Windows Edge)', () => {
    expect(platformInfo('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 5)).toEqual({ platform: 'iOS', browser: 'Safari 18.1' });
    expect(platformInfo('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1', 5).browser).toBe('Chrome (iOS, WebKit) 131');
    expect(platformInfo('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 5).platform).toBe('iPadOS');
    expect(platformInfo('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 5)).toEqual({ platform: 'Android', browser: 'Chrome 131' });
    expect(platformInfo('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 0).browser).toBe('Edge 131');
  });
});

/** Browser capability checks with human-readable guidance. */

export interface EnvironmentReport {
  secureContext: boolean;
  getUserMedia: boolean;
  audioContext: boolean;
  audioWorklet: boolean;
  webCrypto: boolean;
  workers: boolean;
  problems: string[];
}

export function checkEnvironment(): EnvironmentReport {
  const w = window as Window & { webkitAudioContext?: typeof AudioContext };
  const secureContext = window.isSecureContext;
  const getUserMedia = !!navigator.mediaDevices?.getUserMedia;
  const AC = window.AudioContext ?? w.webkitAudioContext;
  const audioContext = !!AC;
  const audioWorklet = typeof AudioWorkletNode !== 'undefined';
  const webCrypto = !!globalThis.crypto?.subtle;
  const workers = typeof Worker !== 'undefined';
  const problems: string[] = [];
  if (!secureContext) {
    problems.push(
      `This page is not a secure context (${location.protocol}//${location.host}). Browsers only allow microphone access and Web Crypto over HTTPS or on localhost. Use the HTTPS dev server (npm run dev:lan) or deploy to an HTTPS host.`,
    );
  } else {
    if (!getUserMedia) problems.push('This browser does not expose navigator.mediaDevices.getUserMedia (microphone capture).');
    if (!webCrypto) problems.push('Web Crypto (SHA-256) is unavailable.');
  }
  if (!audioContext) problems.push('Web Audio API is not supported.');
  if (!audioWorklet) problems.push('AudioWorklet is not supported (required for microphone capture).');
  if (!workers) problems.push('Web Workers are not supported.');
  return { secureContext, getUserMedia, audioContext, audioWorklet, webCrypto, workers, problems };
}

export function createAudioContext(options?: AudioContextOptions): AudioContext {
  const w = window as Window & { webkitAudioContext?: typeof AudioContext };
  const AC = window.AudioContext ?? w.webkitAudioContext;
  if (!AC) throw new Error('Web Audio API is not supported in this browser.');
  return new AC(options);
}

/** iOS 17+: ask for the "playback" audio session so the ring/silent switch does not mute Web Audio. */
export function preferPlaybackSession(): void {
  const nav = navigator as Navigator & { audioSession?: { type: string } };
  try {
    if (nav.audioSession) nav.audioSession.type = 'playback';
  } catch {
    /* not supported */
  }
}

type WakeLockSentinelLike = { release(): Promise<void> };

/** Keep the screen on during a transfer (mobile devices suspend audio when the screen sleeps). */
export async function acquireWakeLock(): Promise<WakeLockSentinelLike | null> {
  const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } };
  try {
    return (await nav.wakeLock?.request('screen')) ?? null;
  } catch {
    return null;
  }
}

export function describeMediaError(e: unknown): string {
  const err = e as DOMException;
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone permission was denied. Allow microphone access for this site in the browser settings and try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found (or none satisfies the requested settings).';
    case 'NotReadableError':
      return 'The microphone is in use by another application or could not be opened.';
    default:
      return `Could not start the microphone: ${err?.message ?? String(e)}`;
  }
}

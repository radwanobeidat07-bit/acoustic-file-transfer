/**
 * V8: open the microphone with a bounded, evidence-based fallback and classified errors.
 *
 * Attempts, in order (each only after an error that a different request can fix):
 *   1. raw audio: echoCancellation / noiseSuppression / autoGainControl off, mono
 *   2. the same without channelCount (some browsers reject the mono constraint)
 *   3. browser defaults (audio: true) — the modem may then be filtered; the UI says so
 * plus, once, the audio-session fallback ("play-and-record" → "auto") after an
 * InvalidStateError that names the audio session. A permission denial is never retried.
 */
import { audioSession, type AudioSessionManager } from './audioSession';

export type MicErrorKind =
  | 'insecure-context'
  | 'no-api'
  | 'permission-denied'
  | 'unavailable'
  | 'in-use'
  | 'session-category'
  | 'constraints'
  | 'context-suspended'
  | 'worklet-failed'
  | 'cancelled'
  | 'unknown';

export class MicError extends Error {
  constructor(
    readonly kind: MicErrorKind,
    message: string,
    readonly errorName: string | null = null,
    readonly errorMessage: string | null = null,
    readonly diagnostics: MicDiagnostics | null = null,
  ) {
    super(message);
  }
}

export interface MicAttempt {
  label: string;
  constraints: MediaTrackConstraints | true;
  sessionType: string | null;
  ok: boolean;
  errorName?: string;
  errorMessage?: string;
  ms: number;
}

export interface MicDiagnostics {
  platform: string;
  browser: string;
  secureContext: boolean;
  audioSessionApi: boolean;
  sessionTypeBefore: string | null;
  sessionTypeRequested: string | null;
  sessionTypeAfter: string | null;
  sessionState: string | null;
  permission: string | null;
  attempts: MicAttempt[];
  /** The constraint set that succeeded (null: none). */
  granted: string | null;
  requested: Record<string, unknown>;
  applied: Record<string, unknown>;
  unsupported: string[];
  trackState: string | null;
  trackMuted: boolean | null;
  contextState: string | null;
  contextRate: number | null;
  trackRate: number | null;
  worklet: 'ok' | 'failed' | 'pending';
  /** ms from the start request to: stream granted, context running, first samples. */
  timing: { stream: number | null; context: number | null; firstSamples: number | null };
  samplesReceived: number;
  interruptions: number;
  sessionEvents: string[];
  /** V9.4: the input the user selected (null: the system default was requested). */
  deviceRequested: string | null;
  /** V9.4: the selected input was not available and the default was opened instead. */
  deviceFallback: boolean;
  /** V9.4: how often the microphone was released and reopened around a transmission, and failures to reopen. */
  releases: number;
  reopenFailures: number;
}

const RAW: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
const RAW_STEREO_OK: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** Coarse platform / browser names only (no fingerprinting detail). */
export function platformInfo(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '', touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0): { platform: string; browser: string } {
  let platform = 'other';
  if (/iPhone|iPod/.test(ua)) platform = 'iOS';
  else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) platform = 'iPadOS';
  else if (/Android/.test(ua)) platform = 'Android';
  else if (/Windows/.test(ua)) platform = 'Windows';
  else if (/Macintosh|Mac OS X/.test(ua)) platform = 'macOS';
  else if (/Linux|CrOS/.test(ua)) platform = 'Linux';
  const major = (re: RegExp) => ua.match(re)?.[1] ?? '';
  let browser = 'other';
  if (/SamsungBrowser\//.test(ua)) browser = `Samsung Internet ${major(/SamsungBrowser\/(\d+)/)}`;
  else if (/EdgiOS\/|EdgA\/|Edg\//.test(ua)) browser = `Edge ${major(/Edg(?:iOS|A)?\/(\d+)/)}`;
  else if (/CriOS\//.test(ua)) browser = `Chrome (iOS, WebKit) ${major(/CriOS\/(\d+)/)}`;
  else if (/FxiOS\//.test(ua)) browser = `Firefox (iOS, WebKit) ${major(/FxiOS\/(\d+)/)}`;
  else if (/Firefox\//.test(ua)) browser = `Firefox ${major(/Firefox\/(\d+)/)}`;
  else if (/Chrome\//.test(ua)) browser = `Chrome ${major(/Chrome\/(\d+)/)}`;
  else if (/Safari\//.test(ua) && /Version\//.test(ua)) browser = `Safari ${major(/Version\/(\d+(?:\.\d+)?)/)}`;
  else if (/AppleWebKit/.test(ua) && (platform === 'iOS' || platform === 'iPadOS')) browser = 'WebKit (in-app or Home Screen app)';
  return { platform, browser };
}

export function emptyDiagnostics(session: AudioSessionManager = audioSession): MicDiagnostics {
  const { platform, browser } = platformInfo();
  return {
    platform,
    browser,
    secureContext: typeof window !== 'undefined' ? window.isSecureContext : false,
    audioSessionApi: session.available,
    sessionTypeBefore: session.type,
    sessionTypeRequested: null,
    sessionTypeAfter: null,
    sessionState: session.state,
    permission: null,
    attempts: [],
    granted: null,
    requested: { ...RAW },
    applied: {},
    unsupported: [],
    trackState: null,
    trackMuted: null,
    contextState: null,
    contextRate: null,
    trackRate: null,
    worklet: 'pending',
    timing: { stream: null, context: null, firstSamples: null },
    samplesReceived: 0,
    interruptions: 0,
    sessionEvents: [],
    deviceRequested: null,
    deviceFallback: false,
    releases: 0,
    reopenFailures: 0,
  };
}

/** User-facing message for each failure class. Never suggests moving closer: the microphone itself failed. */
export function micErrorMessage(kind: MicErrorKind, detail = ''): string {
  switch (kind) {
    case 'insecure-context':
      return 'Microphone access needs a secure (HTTPS) page. Open the app from its https:// address.';
    case 'no-api':
      return 'This browser does not offer microphone capture to web pages.';
    case 'permission-denied':
      return 'Microphone permission was denied. Allow the microphone for this site (iPhone: Settings › Safari › Microphone, or the "aA" menu › Website Settings; Android/desktop: the lock icon in the address bar), then press Start listening again.';
    case 'unavailable':
      return 'No microphone was found on this device.';
    case 'in-use':
      return 'The microphone is in use by another app or call, or could not be opened. End the call or close the other app, then try again.';
    case 'session-category':
      return 'The browser refused the microphone because of the page’s audio-session setting. Reload the page and press Start listening again; if it persists, copy the diagnostic report.';
    case 'constraints':
      return 'The microphone rejected every requested audio setting.';
    case 'context-suspended':
      return 'The browser has not allowed audio processing to start. Tap Start listening again.';
    case 'worklet-failed':
      return `Audio processing could not start in this browser${detail ? ` (${detail})` : ''}.`;
    case 'cancelled':
      return 'Start cancelled.';
    default:
      return `Could not start the microphone${detail ? `: ${detail}` : '.'}`;
  }
}

export function classifyMediaError(e: unknown): MicErrorKind {
  const err = e as DOMException | undefined;
  const msg = err?.message ?? '';
  switch (err?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'permission-denied';
    case 'SecurityError':
      return typeof window !== 'undefined' && !window.isSecureContext ? 'insecure-context' : 'permission-denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'unavailable';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'in-use';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
    case 'TypeError':
      return 'constraints';
    case 'InvalidStateError':
      return /audio ?session|category/i.test(msg) ? 'session-category' : 'unknown';
    default:
      return 'unknown';
  }
}

export interface OpenMicOptions {
  session?: AudioSessionManager;
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  now?: () => number;
  /** Abort between attempts (Stop pressed during start). */
  cancelled?: () => boolean;
  /** V9.4: capture from this input (MediaDeviceInfo.deviceId); absent or null: the system default. */
  deviceId?: string | null;
}

export interface MicrophoneChoice {
  deviceId: string;
  label: string;
  /** The entry the system marks as its default input. */
  isDefault: boolean;
}

/**
 * V9.4: audio inputs the browser offers. Labels are only available after microphone permission
 * was granted, so call this after a successful start.
 */
export async function listMicrophones(): Promise<MicrophoneChoice[]> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all
      .filter((d) => d.kind === 'audioinput' && d.deviceId)
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}`, isDefault: d.deviceId === 'default' }));
  } catch {
    return [];
  }
}

/** V9.4: what to check on Windows when the microphone delivers samples but no quiet-band signal. */
export const WINDOWS_MIC_HELP = [
  'Windows Settings › System › Sound › Input: choose the microphone you want and check that its level moves when you speak.',
  'In the same page, open the microphone’s properties and turn off “Audio enhancements” (noise suppression, voice focus, beam forming). These effects are designed for speech and can remove 17.5–20 kHz completely.',
  'Laptop maker’s audio app (Realtek Audio Console, ASUS/Dolby/DTS, Nahimic, MyASUS “AI noise-cancelling microphone”): turn microphone noise cancelling off.',
  'Windows Settings › Privacy & security › Microphone: allow desktop apps and this browser.',
  'If the default device format is 16 kHz or 32 kHz, quiet bands cannot be captured: in Sound › More sound settings › Recording › Properties › Advanced, choose 48000 Hz.',
  'A different microphone (a USB or headset microphone, selected under Fix connection › Microphone) often passes the quiet band when a laptop array does not.',
];

/**
 * Request the microphone. The caller must already hold a capture session
 * (audioSession.acquire('capture', …)) so the type is capture-compatible.
 */
export async function openMicrophone(diag: MicDiagnostics, opts: OpenMicOptions = {}): Promise<MediaStream> {
  const session = opts.session ?? audioSession;
  const now = opts.now ?? (() => performance.now());
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  const gum = opts.getUserMedia ?? (md?.getUserMedia ? (c: MediaStreamConstraints) => md.getUserMedia(c) : null);
  if (!gum) {
    const kind: MicErrorKind = diag.secureContext ? 'no-api' : 'insecure-context';
    throw new MicError(kind, micErrorMessage(kind), null, null, diag);
  }
  diag.sessionTypeRequested = session.desired();
  // V9.4: an explicitly selected input is requested exactly; if it is gone, the default is used and the report says so.
  let device = opts.deviceId || null;
  diag.deviceRequested = device;
  diag.deviceFallback = false;
  const withDevice = (c: MediaTrackConstraints | true): MediaTrackConstraints | true => (device ? { ...(c === true ? {} : c), deviceId: { exact: device } } : c);
  const base: Array<{ label: string; constraints: MediaTrackConstraints | true }> = [
    { label: 'raw audio (processing off, mono)', constraints: RAW },
    { label: 'raw audio (processing off)', constraints: RAW_STEREO_OK },
    { label: 'browser defaults', constraints: true },
  ];
  let ladder = base.map((x) => ({ label: device ? `${x.label}, selected input` : x.label, constraints: withDevice(x.constraints) }));
  let step = 0;
  let sessionRetried = false;
  let last: unknown = null;
  while (step < ladder.length) {
    if (opts.cancelled?.()) throw new MicError('cancelled', micErrorMessage('cancelled'), null, null, diag);
    const { label, constraints } = ladder[step];
    const t0 = now();
    try {
      const stream = await gum({ audio: constraints, video: false });
      diag.attempts.push({ label, constraints, sessionType: session.type, ok: true, ms: Math.round(now() - t0) });
      diag.granted = label;
      diag.requested = constraints === true ? {} : { ...constraints };
      diag.sessionTypeAfter = session.type;
      diag.sessionState = session.state;
      return stream;
    } catch (e) {
      last = e;
      const err = e as DOMException;
      diag.attempts.push({ label, constraints, sessionType: session.type, ok: false, errorName: err?.name ?? 'Error', errorMessage: err?.message ?? String(e), ms: Math.round(now() - t0) });
      const kind = classifyMediaError(e);
      if (kind === 'session-category' && !sessionRetried && session.captureFallback()) {
        sessionRetried = true; // same constraints, browser-managed session type
        continue;
      }
      if (kind === 'constraints') {
        step++;
        if (step >= ladder.length && device) {
          // The selected input rejected every request (unplugged, renamed): fall back to the default once.
          device = null;
          diag.deviceFallback = true;
          ladder = base;
          step = 0;
        }
        continue;
      }
      if (kind === 'unavailable' && device) {
        device = null;
        diag.deviceFallback = true;
        ladder = base;
        step = 0;
        continue;
      }
      break; // permission, missing device, device in use, unknown: another request will not help
    }
  }
  diag.sessionTypeAfter = session.type;
  diag.sessionState = session.state;
  const kind = classifyMediaError(last);
  const err = last as DOMException | undefined;
  throw new MicError(kind, micErrorMessage(kind, err?.message), err?.name ?? null, err?.message ?? null, diag);
}

/** Requested vs applied vs unsupported processing settings of a live track. */
export function describeTrack(track: MediaStreamTrack, requested: Record<string, unknown>, diag: MicDiagnostics): void {
  const settings = (track.getSettings?.() ?? {}) as Record<string, unknown>;
  const supported = (navigator.mediaDevices?.getSupportedConstraints?.() ?? {}) as Record<string, boolean>;
  diag.applied = {};
  diag.unsupported = [];
  for (const k of ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'sampleRate', 'channelCount']) {
    if (k in settings) diag.applied[k] = settings[k];
    else if (supported[k] === false || (k in requested && !(k in settings))) diag.unsupported.push(k);
  }
  diag.trackRate = typeof settings.sampleRate === 'number' ? settings.sampleRate : null;
  diag.trackState = track.readyState;
  diag.trackMuted = track.muted;
}

/** Query the microphone permission where the Permissions API knows it (not all Safari versions). */
export async function microphonePermission(): Promise<string | null> {
  try {
    const p = await navigator.permissions?.query({ name: 'microphone' as PermissionName });
    return p?.state ?? null;
  } catch {
    return null;
  }
}

/** Copyable text (no audio, no identifiers beyond coarse platform / browser). */
export function micDiagnosticsText(d: MicDiagnostics): string {
  const yn = (v: unknown) => (v === undefined || v === null ? 'unknown' : String(v));
  const lines = [
    `platform: ${d.platform} · browser: ${d.browser} · secure context: ${d.secureContext ? 'yes' : 'NO'}`,
    `audio session API: ${d.audioSessionApi ? 'yes' : 'no'} · type before ${yn(d.sessionTypeBefore)} · requested ${yn(d.sessionTypeRequested)} · after ${yn(d.sessionTypeAfter)} · state ${yn(d.sessionState)}`,
    `microphone permission: ${yn(d.permission)}`,
    ...d.attempts.map((a, i) => `attempt ${i + 1}: ${a.label} · session ${yn(a.sessionType)} · ${a.ok ? 'granted' : `${a.errorName}: ${a.errorMessage}`} · ${a.ms} ms`),
    `granted with: ${d.granted ?? 'none'}`,
    `requested: ${JSON.stringify(d.requested)}`,
    `applied: ${JSON.stringify(d.applied)}${d.unsupported.length ? ` · not reported/unsupported: ${d.unsupported.join(', ')}` : ''}`,
    `track: ${yn(d.trackState)}${d.trackMuted ? ' (muted)' : ''} · track rate ${yn(d.trackRate)} Hz · AudioContext ${yn(d.contextState)} at ${yn(d.contextRate)} Hz · worklet ${d.worklet}`,
    `timing: stream ${yn(d.timing.stream)} ms · context running ${yn(d.timing.context)} ms · first samples ${yn(d.timing.firstSamples)} ms`,
    `samples received: ${d.samplesReceived} · interruptions: ${d.interruptions}`,
    `input selection: ${d.deviceRequested ? 'a specific input was selected' : 'system default'}${d.deviceFallback ? ' · the selected input was NOT available, the default was opened' : ''} · microphone released around transmissions: ${d.releases}${d.reopenFailures ? ` (${d.reopenFailures} failed to reopen)` : ''}`,
  ];
  if (d.sessionEvents.length) lines.push(`audio session events: ${d.sessionEvents.join(' | ')}`);
  return lines.join('\n');
}

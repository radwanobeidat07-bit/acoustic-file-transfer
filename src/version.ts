/**
 * Application version labels. The major version is the generation users see
 * ("V1" = MFSK-only app, "V2" = MFSK + OFDM app). Values come from package.json and
 * the git commit at build time, so the on-screen label always matches the code.
 */
export const APP_VERSION: string = __APP_VERSION__;
export const BUILD_ID: string = __BUILD_ID__;
export const BUILD_DATE: string = __BUILD_DATE__;
/** "V3.1" for 3.1.x; "V3" for 3.0.x (patch digits never shown). */
export const APP_GENERATION = (() => {
  const [major, minor] = APP_VERSION.split('.');
  return minor && minor !== '0' ? `V${major}.${minor}` : `V${major}`;
})();
/** e.g. "V2 (2.0.0, build b4681e2, 2026-12-03)" */
export const APP_VERSION_LABEL = `${APP_GENERATION} (${APP_VERSION}, build ${BUILD_ID}, ${BUILD_DATE})`;

/**
 * V9.2: one place for everything a user or a diagnostic report needs to tell builds apart.
 * The APPLICATION release (9.2.0) is not a modem version: modems keep their own historical
 * names (V1 MFSK, V2 OFDM, V5/V6 quiet), and the APP frame protocol has its own version.
 */
export const SHORT_VERSION = `v${APP_VERSION.split('.').slice(0, 2).join('.')}`;
/** Header text shown on every screen, e.g. "v9.2 · a1b2c3d". */
export const HEADER_VERSION = `${SHORT_VERSION} · ${BUILD_ID}`;
/** APP frame protocol (V6 frame type 7): header layout version. */
export const APP_PROTOCOL_VERSION = 1;
/** Feature level: 9.2 = HELLO capability Cap.LinkCheck (two-way check); 9.4 = Cap.LinkAdapt (directional return profiles, LINK and DIAG frames). */
export const PLATFORM_FEATURE_LEVEL = '9.4';
export const SUPPORTED_MODEMS = [
  'V1 MFSK (audible, receive)',
  'V2 OFDM (audible, receive)',
  'V5 quiet (receive)',
  'V6 quiet modem, file transfer V7.1–V8.2 (send and receive)',
  'APP frames over V6 (messaging, discovery, receipts, games, ranging)',
];

/** Plain-text build block for every exported diagnostic report. */
/** V9.3 About page: what is implemented and what is experimental (see VERSION_STATUS.md for the full audit). */
export const FEATURES_IMPLEMENTED = [
  'Direct quiet file transfer (V6 modem, V7.1–V8.2 transfer layer) with SHA-256 verification',
  'Audible file transfer (V1, V2) with explicit choice',
  'Direct messages with delivery confirmation, retries and Send again',
  'Encrypted messages and files between paired devices',
  'Discovery with two-way connection test and honest link states',
  'Fix connection: microphone check, receive test, transmit test, self-test, copyable report',
  'Direction-specific return profiles (band, wake-up, microphone release, player), remembered per device',
  'Public channels',
  'Games: tic-tac-toe, Connect Four, chess',
  'Diagnostic ladder and copyable reports (Developer Mode)',
];
export const FEATURES_EXPERIMENTAL = [
  'High-frequency compatibility bands 15.25–18 kHz (not silent; only with consent)',
  'Audible compatibility mode 2.25–3.75 kHz for short frames, not files (only with consent)',
  'Distance measurement and calibration',
  'Private channels (group key over paired encryption)',
  'Broadcast receipts, relay, long-range profile, channel C',
  'Clock offset, position from anchors, device configuration',
  'Data capsules, file sync, speaker-system broadcasting',
];
export const RELEASE_NOTES = 'V9.4: Fix connection measures where a direction stops (microphone, frequencies, frames, discovery) without needing a connection; each direction can use its own profile, found by decoding and remembered; file answers and acknowledgements use it too. Not yet validated on physical devices.';

export function buildInfoText(): string {
  return [
    `Application: Acoustic ${APP_VERSION} (${SHORT_VERSION}), build ${BUILD_ID}, ${BUILD_DATE}`,
    `APP frame protocol: ${APP_PROTOCOL_VERSION} · platform feature level ${PLATFORM_FEATURE_LEVEL}`,
    `Modems: ${SUPPORTED_MODEMS.join('; ')}`,
    `Page loaded: ${new Date(performance.timeOrigin).toISOString()} · service worker: ${typeof navigator !== 'undefined' && navigator.serviceWorker?.controller ? 'controlling this page' : 'not controlling this page'}`,
  ].join('\n');
}

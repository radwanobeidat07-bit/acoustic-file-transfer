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

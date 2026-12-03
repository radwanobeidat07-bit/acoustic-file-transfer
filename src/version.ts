/**
 * Application version labels. The major version is the generation users see
 * ("V1" = MFSK-only app, "V2" = MFSK + OFDM app). Values come from package.json and
 * the git commit at build time, so the on-screen label always matches the code.
 */
export const APP_VERSION: string = __APP_VERSION__;
export const BUILD_ID: string = __BUILD_ID__;
export const BUILD_DATE: string = __BUILD_DATE__;
export const APP_GENERATION = `V${APP_VERSION.split('.')[0]}`;
/** e.g. "V2 (2.0.0, build b4681e2, 2026-12-03)" */
export const APP_VERSION_LABEL = `${APP_GENERATION} (${APP_VERSION}, build ${BUILD_ID}, ${BUILD_DATE})`;

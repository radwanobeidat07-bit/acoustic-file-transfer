/**
 * V25 spatial discovery (experimental): only what the measurements support.
 *
 * One device with one microphone and one distance per neighbour knows DISTANCES, never
 * DIRECTIONS. The app therefore offers:
 *   1. a distance-sorted list of devices with a valid measurement (no angles, no radar);
 *   2. this device's POSITION from ≥ 3 anchor devices whose positions the user entered
 *      (for example fixed tablets in a room, measured with a tape), by least-squares
 *      trilateration with an uncertainty from the measurement errors and the geometry (GDOP).
 * Anchors in a line give a mirror ambiguity: refused. Inconsistent distances (residuals far
 * beyond their stated uncertainty) are reported, not hidden.
 */

export interface Anchor {
  id: number;
  name: string;
  /** User-entered position (m). */
  x: number;
  y: number;
  /** Measured distance from this device (m) and its uncertainty. */
  d: number;
  unc: number;
}

export interface PositionEstimate {
  x: number;
  y: number;
  /** Approximate 1-sigma horizontal uncertainty (m): measurement uncertainty × GDOP, at least the RMS residual. */
  uncertaintyM: number;
  gdop: number;
  residualRmsM: number;
  /** Residuals larger than 3× their stated uncertainty: the measurements disagree. */
  consistent: boolean;
  anchors: number;
}

export type PositionResult = { ok: true; estimate: PositionEstimate } | { ok: false; reason: string };

/** GDOP above this: the anchors are (nearly) in a line, or the device is far outside them. */
export const MAX_GDOP = 8;

export function trilaterate(anchors: Anchor[]): PositionResult {
  const a = anchors.filter((x) => Number.isFinite(x.x) && Number.isFinite(x.y) && Number.isFinite(x.d) && x.d >= 0);
  if (a.length < 3) return { ok: false, reason: `needs at least 3 anchors with a position and a measured distance (have ${a.length})` };
  // Initial guess: linearise by subtracting the first anchor's circle equation (exact for perfect data).
  const [r0, ...rest] = a;
  let ata00 = 0, ata01 = 0, ata11 = 0, atb0 = 0, atb1 = 0;
  for (const r of rest) {
    const ax = 2 * (r.x - r0.x), ay = 2 * (r.y - r0.y);
    const b = r0.d ** 2 - r.d ** 2 + r.x ** 2 - r0.x ** 2 + r.y ** 2 - r0.y ** 2;
    ata00 += ax * ax; ata01 += ax * ay; ata11 += ay * ay; atb0 += ax * b; atb1 += ay * b;
  }
  const det = ata00 * ata11 - ata01 * ata01;
  const scale = Math.max(1e-9, ata00 + ata11);
  if (Math.abs(det) / (scale * scale) < 1e-6) return { ok: false, reason: 'the anchors are (nearly) in a straight line: the position is ambiguous (mirror image)' };
  let x = (ata11 * atb0 - ata01 * atb1) / det;
  let y = (ata00 * atb1 - ata01 * atb0) / det;
  // Gauss–Newton on the ranges, weighted by 1/unc².
  let H00 = 0, H01 = 0, H11 = 0;
  for (let it = 0; it < 20; it++) {
    let g0 = 0, g1 = 0;
    H00 = 0; H01 = 0; H11 = 0;
    for (const r of a) {
      const dx = x - r.x, dy = y - r.y;
      const rho = Math.max(1e-6, Math.hypot(dx, dy));
      const ux = dx / rho, uy = dy / rho;
      const w = 1 / Math.max(1e-4, r.unc) ** 2;
      const e = r.d - rho;
      H00 += w * ux * ux; H01 += w * ux * uy; H11 += w * uy * uy;
      g0 += w * ux * e; g1 += w * uy * e;
    }
    const dd = H00 * H11 - H01 * H01;
    if (Math.abs(dd) < 1e-12) break;
    const sx = (H11 * g0 - H01 * g1) / dd, sy = (H00 * g1 - H01 * g0) / dd;
    x += sx; y += sy;
    if (Math.hypot(sx, sy) < 1e-6) break;
  }
  // Geometry: unweighted direction matrix for GDOP.
  let G00 = 0, G01 = 0, G11 = 0, ss = 0, worst = 0, uncMean = 0;
  for (const r of a) {
    const rho = Math.max(1e-6, Math.hypot(x - r.x, y - r.y));
    const ux = (x - r.x) / rho, uy = (y - r.y) / rho;
    G00 += ux * ux; G01 += ux * uy; G11 += uy * uy;
    const e = r.d - rho;
    ss += e * e;
    worst = Math.max(worst, Math.abs(e) / Math.max(1e-3, r.unc));
    uncMean += r.unc / a.length;
  }
  const gd = G00 * G11 - G01 * G01;
  const gdop = gd > 1e-12 ? Math.sqrt((G00 + G11) / gd) : Infinity;
  if (!(gdop <= MAX_GDOP)) return { ok: false, reason: `poor anchor geometry (GDOP ${Number.isFinite(gdop) ? gdop.toFixed(1) : '∞'}): move the anchors apart or stand between them` };
  const residualRmsM = Math.sqrt(ss / a.length);
  return {
    ok: true,
    estimate: { x, y, gdop, residualRmsM, uncertaintyM: Math.max(uncMean * gdop, residualRmsM), consistent: worst <= 3, anchors: a.length },
  };
}

/** Devices with a valid distance, closest first (never invents one for devices without a measurement). */
export function byDistance<T extends { distance?: { m: number | null; uncertaintyM: number } | null }>(devices: T[]): T[] {
  return devices.filter((d) => d.distance && typeof d.distance.m === 'number' && Number.isFinite(d.distance.m)).sort((p, q) => p.distance!.m! - q.distance!.m!);
}

/** Display text without false precision (decimetres at best). */
export function formatPosition(r: PositionResult): string {
  if (!r.ok) return `Position unavailable: ${r.reason}`;
  const e = r.estimate;
  const dp = e.uncertaintyM < 0.5 ? 1 : 0;
  return `About (${e.x.toFixed(dp)}, ${e.y.toFixed(dp)}) m ± ${Math.max(0.1, e.uncertaintyM).toFixed(dp || 1)} m from ${e.anchors} anchors${e.consistent ? '' : '; the distances disagree with each other, treat as unreliable'}`;
}

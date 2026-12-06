/**
 * V29 acoustic clock synchronisation (experimental).
 *
 * WHAT IS SYNCHRONISED: the two devices' microphone sample clocks ("capture clocks": seconds =
 * samples captured since the microphone started ÷ nominal rate). A sample index is the time
 * the ADC took the sample, so input latency does not enter; buffering only delays delivery.
 * The capture clock is NOT the wall clock, NOT performance.now() and NOT the playback clock:
 * mapping it to those adds the browser's (unknown, often 5–50 ms) latencies. Documented in
 * KNOWN_LIMITATIONS.md.
 *
 * ONE EXCHANGE (the V24 ranging exchange, timestamps on each device's capture clock):
 *   t1  A hears its own up-chirp            (A clock)
 *   t2  B hears A's up-chirp                (B clock)
 *   t3  B hears its own down-chirp          (B clock)
 *   t4  A hears B's down-chirp              (A clock)
 * With the same acoustic path in both directions (sound has no direction preference; the
 * self paths speaker→own microphone are a few centimetres):
 *   offset θ = ((t2 − t1) + (t3 − t4)) / 2       B clock − A clock, at the exchange
 *   delay  δ = (t4 − t1) − (t3 − t2)             round-trip propagation (≈ 2·d/c)
 * The error of θ is bounded by half the asymmetry of the two one-way paths: the two self paths
 * differ by centimetres (≈ 0.1 ms), plus chirp detection error (sub-sample in simulation).
 *
 * SEVERAL EXCHANGES: θ drifts linearly when the two sample clocks run at slightly different
 * rates (crystal tolerance, typically 10–100 ppm). A least-squares line θ(t) gives offset at
 * the latest exchange and drift in ppm. Exchanges whose δ disagrees with the median δ by more
 * than DELAY_TOLERANCE_S are rejected (a detection locked onto an echo, or a lost sample block).
 */

export interface ClockExchange {
  /** Capture-clock timestamps (s): t1, t4 on A (this device); t2, t3 on B. */
  t1: number;
  t2: number;
  t3: number;
  t4: number;
}

export interface ClockEstimate {
  /** B clock − A clock (ms) at the latest accepted exchange. */
  offsetMs: number;
  /** B clock rate relative to A's, parts per million (null with fewer than 3 accepted exchanges or < 2 s span). */
  driftPpm: number | null;
  /** 1-sigma-style uncertainty of offsetMs (ms): fit residuals, asymmetry bound, detection floor. */
  uncertaintyMs: number;
  /** Uncertainty of driftPpm (ppm), or null. */
  driftUncertaintyPpm: number | null;
  /** Mean round-trip propagation (s): a consistency check against the measured distance. */
  delayS: number;
  accepted: number;
  rejected: number;
}

/** Exchanges whose round-trip propagation differs from the median by more than this are outliers. */
export const DELAY_TOLERANCE_S = 0.0005;
/** Floor: path asymmetry of a few centimetres plus detection error. */
export const ASYMMETRY_FLOOR_MS = 0.15;

export function exchangeOffset(e: ClockExchange): { offset: number; delay: number } {
  return { offset: (e.t2 - e.t1 + (e.t3 - e.t4)) / 2, delay: e.t4 - e.t1 - (e.t3 - e.t2) };
}

export function estimateClock(exchanges: ClockExchange[]): ClockEstimate | null {
  const all = exchanges.map((e) => ({ e, ...exchangeOffset(e) })).filter((x) => Number.isFinite(x.offset) && Number.isFinite(x.delay) && x.delay > -DELAY_TOLERANCE_S && x.delay < 0.2);
  if (!all.length) return null;
  const delays = all.map((x) => x.delay).sort((a, b) => a - b);
  const medDelay = delays[Math.floor(delays.length / 2)];
  const ok = all.filter((x) => Math.abs(x.delay - medDelay) <= DELAY_TOLERANCE_S);
  const rejected = exchanges.length - ok.length;
  if (!ok.length) return null;
  const delayS = ok.reduce((a, x) => a + x.delay, 0) / ok.length;
  // Time axis: A's clock at the middle of each exchange.
  const t = ok.map((x) => (x.e.t1 + x.e.t4) / 2);
  const y = ok.map((x) => x.offset);
  const last = t.reduce((a, b) => Math.max(a, b), -Infinity);
  const span = last - Math.min(...t);
  let offset: number, drift: number | null = null, resid = 0, driftUnc: number | null = null;
  if (ok.length >= 3 && span >= 2) {
    const n = ok.length;
    const mt = t.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sxx += (t[i] - mt) ** 2; sxy += (t[i] - mt) * (y[i] - my); }
    const slope = sxy / sxx;
    const icpt = my - slope * mt;
    let ss = 0;
    for (let i = 0; i < n; i++) ss += (y[i] - (icpt + slope * t[i])) ** 2;
    const s2 = n > 2 ? ss / (n - 2) : 0;
    resid = Math.sqrt(s2);
    offset = icpt + slope * last;
    drift = slope * 1e6;
    driftUnc = Math.sqrt(s2 / sxx) * 1e6;
    // Uncertainty of the fitted value at `last`.
    resid = Math.sqrt(s2 * (1 / n + (last - mt) ** 2 / sxx));
  } else {
    // Too few or too close together for a drift fit: use the latest exchange; spread as error.
    offset = y[y.length - 1];
    if (ok.length > 1) {
      const m = y.reduce((a, b) => a + b, 0) / ok.length;
      resid = Math.sqrt(y.reduce((a, b) => a + (b - m) ** 2, 0) / (ok.length - 1));
    }
  }
  const uncertaintyMs = Math.max(ASYMMETRY_FLOOR_MS, resid * 1000);
  return { offsetMs: offset * 1000, driftPpm: drift, uncertaintyMs, driftUncertaintyPpm: driftUnc, delayS, accepted: ok.length, rejected };
}

/** Display text without false precision. */
export function formatClock(c: ClockEstimate | null): string {
  if (!c) return 'Clock offset unavailable';
  const unc = c.uncertaintyMs;
  const dp = unc < 1 ? 2 : unc < 10 ? 1 : 0;
  const drift = c.driftPpm === null ? 'drift not measured (needs 3 exchanges over 2 s or more)' : `drift ${c.driftPpm.toFixed(0)} ± ${Math.max(1, c.driftUncertaintyPpm ?? 0).toFixed(0)} ppm`;
  return `Capture clocks differ by ${c.offsetMs.toFixed(dp)} ± ${unc.toFixed(dp)} ms; ${drift}`;
}

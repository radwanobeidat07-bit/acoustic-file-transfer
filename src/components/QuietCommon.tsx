import type { WaveformAnalysis } from '../modem/quiet/spectrum';
import {
  CUSTOM_QUIET_PROFILE_ID,
  DEFAULT_QUIET_PRESET,
  QUIET_BANDS,
  QUIET_PRESETS,
  quietRates,
  quietToneSpacing,
  validateQuietConfig,
  type QuietModemConfig,
} from '../modem/quiet/profiles';
import { QUIET_DEFAULT_AMPLITUDE, QUIET_MAX_AMPLITUDE, quietSendProfile, type AppSettings } from '../settings';
import { Notice } from './ui';

export const QUIET_DESCRIPTION = 'Transfers files using high-frequency sound. Compatibility and speed may vary.';

/** Test-tone frequencies (brief §14), filtered by the sample rate's Nyquist guard. */
export const TEST_TONES = [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000];

export function supportedTestTones(sampleRate: number): number[] {
  return TEST_TONES.filter((f) => f <= sampleRate / 2 - 1000);
}

export function QuietToggle({ settings, onSettings, disabled }: { settings: AppSettings; onSettings: (s: AppSettings) => void; disabled?: boolean }) {
  return (
    <div className="quiet-toggle">
      <label className="inline">
        <input type="checkbox" checked={settings.v5.enabled} disabled={disabled} onChange={(e) => onSettings({ ...settings, v5: { ...settings.v5, enabled: e.target.checked } })} />{' '}
        <strong>Quiet transmission</strong> {settings.v5.enabled ? 'On' : 'Off'}
      </label>
      <span className="muted small"> — {QUIET_DESCRIPTION}</span>
    </div>
  );
}

export function QuietSafetyNote() {
  return (
    <p className="small muted">
      Quiet mode uses 17.5–21 kHz sound at a conservative level. Children, young adults and animals may hear frequencies that you cannot — stop
      the transmission if anyone (or any pet) seems bothered. Never test with headphones on someone&apos;s ears. Levels shown here are digital
      sample levels, not calibrated sound-pressure measurements; no safe-exposure claim is made.
    </p>
  );
}

/** Spectrum chart (dB vs kHz) with the quiet band and the "audible region" shaded. */
export function SpectrumChart({ analysis, loHz, hiHz, title }: { analysis: WaveformAnalysis; loHz: number; hiHz: number; title: string }) {
  const W = 560, H = 150, padL = 34, padB = 18;
  const maxHz = analysis.sampleRate / 2;
  const pts = analysis.spectrum;
  const top = Math.max(-20, Math.ceil(Math.max(...pts.map((p) => p.db)) / 10) * 10);
  const bottom = top - 100;
  const x = (hz: number) => padL + ((W - padL) * hz) / maxHz;
  const y = (db: number) => (H - padB) * (1 - (Math.max(bottom, Math.min(top, db)) - bottom) / (top - bottom));
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.hz).toFixed(1)},${y(p.db).toFixed(1)}`).join(' ');
  const ticks = [];
  for (let k = 0; k <= maxHz / 1000; k += maxHz > 30000 ? 4 : 2) ticks.push(k);
  return (
    <figure className="spectrum">
      <figcaption className="small muted">{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
        <rect x={x(0)} y={0} width={x(16000) - x(0)} height={H - padB} className="audible-region" />
        <rect x={x(loHz)} y={0} width={Math.max(1, x(hiHz) - x(loHz))} height={H - padB} className="quiet-band" />
        {[0, 1, 2, 3, 4, 5].map((i) => {
          const db = top - i * 20;
          return (
            <g key={i}>
              <line x1={padL} x2={W} y1={y(db)} y2={y(db)} className="grid" />
              <text x={2} y={y(db) + 4} className="axis">{db}</text>
            </g>
          );
        })}
        {ticks.map((k) => (
          <text key={k} x={x(k * 1000) - 6} y={H - 4} className="axis">{k}</text>
        ))}
        <path d={path} className="trace" />
      </svg>
      <span className="small muted">dBFS per bin vs kHz · shaded left: below 16 kHz (audible to most listeners) · shaded band: quiet band</span>
    </figure>
  );
}

export function AnalysisStats({ a }: { a: WaveformAnalysis }) {
  return (
    <table className="kv small">
      <tbody>
        <tr><th>Peak / RMS (digital)</th><td>{a.peak.toFixed(3)} ({a.peakDbfs.toFixed(1)} dBFS) / {a.rms.toFixed(3)} ({a.rmsDbfs.toFixed(1)} dBFS)</td></tr>
        <tr><th>Clipped samples</th><td>{a.clippedSamples}</td></tr>
        <tr><th>Energy inside the quiet band</th><td>{(a.inBandFraction * 100).toFixed(2)} %</td></tr>
        <tr><th>Energy below 16 kHz (relative to band)</th><td>{a.audibleLeakageDb.toFixed(1)} dB</td></tr>
        <tr><th>Out-of-band energy (relative to band)</th><td>{a.outOfBandDb.toFixed(1)} dB</td></tr>
        <tr><th>Strongest frequency</th><td>{(a.peakHz / 1000).toFixed(2)} kHz</td></tr>
      </tbody>
    </table>
  );
}

/** Advanced quiet modem controls (inside "Advanced engineering settings"). */
export function QuietSettings({ settings, onSettings }: { settings: AppSettings; onSettings: (s: AppSettings) => void }) {
  const v5 = settings.v5;
  const set = (patch: Partial<AppSettings['v5']>) => onSettings({ ...settings, v5: { ...v5, ...patch } });
  const setCustom = (patch: Partial<QuietModemConfig>) => set({ custom: { ...v5.custom, ...patch } });
  const cfg = v5.custom;
  const errs48 = validateQuietConfig(cfg, 48000);
  const errs44 = validateQuietConfig(cfg, 44100);
  const rates = quietRates(cfg);
  const resolved = quietSendProfile(settings);
  const num = (v: string, d: number) => (Number.isFinite(Number(v)) && v !== '' ? Number(v) : d);
  return (
    <details className="panel">
      <summary>Quiet modem (V5)</summary>
      <div className="grid2">
        <label>
          Quiet profile (send; the receiver listens for all built-in profiles by default)
          <select value={v5.preset} onChange={(e) => set({ preset: e.target.value })}>
            {QUIET_PRESETS.map((p) => (
              <option key={p.key} value={p.key}>{p.name}{p.key === DEFAULT_QUIET_PRESET.key ? ' (default)' : ''}</option>
            ))}
            <option value="custom">Custom (below)</option>
          </select>
        </label>
        <label>
          Waveform amplitude (digital peak, 0.02–{QUIET_MAX_AMPLITUDE})
          <input type="number" step={0.05} min={0.02} max={QUIET_MAX_AMPLITUDE} value={v5.amplitude} onChange={(e) => set({ amplitude: Math.min(QUIET_MAX_AMPLITUDE, Math.max(0.02, num(e.target.value, QUIET_DEFAULT_AMPLITUDE))) })} />
        </label>
        <label>
          Receiver listens for
          <select value={v5.listenAll ? 'all' : 'one'} onChange={(e) => set({ listenAll: e.target.value === 'all' })}>
            <option value="all">All built-in quiet profiles (default)</option>
            <option value="one">Only the selected profile</option>
          </select>
        </label>
        <label>
          Synchronisation threshold (preamble correlation 0.3–0.9)
          <input type="number" step={0.05} min={0.3} max={0.9} value={v5.detectionThreshold} onChange={(e) => set({ detectionThreshold: Math.min(0.9, Math.max(0.3, num(e.target.value, 0.5))) })} />
        </label>
        <label>
          Repeat file description every N packets
          <input type="number" min={2} max={64} value={v5.metaInterval} onChange={(e) => set({ metaInterval: Math.min(64, Math.max(2, Math.round(num(e.target.value, 8)))) })} />
        </label>
      </div>
      {!resolved.ok && <Notice kind="error">Selected quiet profile is invalid: {resolved.errors.join('; ')}</Notice>}
      <fieldset disabled={v5.preset !== 'custom'}>
        <legend className="small">Custom quiet configuration {v5.preset !== 'custom' && '(select “Custom” to edit)'}</legend>
        <div className="grid2">
          <label>
            Band preset
            <select value="" onChange={(e) => { const b = QUIET_BANDS.find((x) => x.id === e.target.value); if (b) setCustom({ loHz: b.loHz, hiHz: b.hiHz }); }}>
              <option value="">Choose…</option>
              {QUIET_BANDS.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <label>Lower frequency limit (Hz)<input type="number" step={100} value={cfg.loHz} onChange={(e) => setCustom({ loHz: num(e.target.value, cfg.loHz) })} /></label>
          <label>Upper frequency limit (Hz)<input type="number" step={100} value={cfg.hiHz} onChange={(e) => setCustom({ hiHz: num(e.target.value, cfg.hiHz) })} /></label>
          <label>
            Modulation
            <select value={cfg.bitsPerSymbol} onChange={(e) => setCustom({ bitsPerSymbol: Number(e.target.value) as 1 | 2 | 3 })}>
              <option value={1}>2-FSK (1 bit/symbol)</option>
              <option value={2}>4-FSK (2 bits/symbol)</option>
              <option value={3}>8-FSK (3 bits/symbol)</option>
            </select>
          </label>
          <label>
            Rotating tone sets (echo protection)
            <select value={cfg.sets} onChange={(e) => setCustom({ sets: Number(e.target.value) as 2 | 3 })}>
              <option value={3}>3 (more echo protection)</option>
              <option value={2}>2 (more tones per set)</option>
            </select>
          </label>
          <label>Symbol rate (baud; symbol {(1000 / cfg.baud).toFixed(1)} ms)<input type="number" min={10} max={500} value={cfg.baud} onChange={(e) => setCustom({ baud: num(e.target.value, cfg.baud) })} /></label>
          <label>Detection window (fraction of symbol)<input type="number" step={0.05} min={0.4} max={1} value={cfg.windowFraction} onChange={(e) => setCustom({ windowFraction: num(e.target.value, cfg.windowFraction) })} /></label>
          <label>Frequency glide (fraction of symbol)<input type="number" step={0.05} min={0} max={0.5} value={cfg.glide} onChange={(e) => setCustom({ glide: num(e.target.value, cfg.glide) })} /></label>
          <label>Frame fade (ms)<input type="number" step={1} min={0.5} max={50} value={cfg.rampMs} onChange={(e) => setCustom({ rampMs: num(e.target.value, cfg.rampMs) })} /></label>
          <label>Packet size (bytes)<input type="number" min={16} max={200} value={cfg.packetSize} onChange={(e) => setCustom({ packetSize: Math.round(num(e.target.value, cfg.packetSize)) })} /></label>
          <label>
            Error correction (Reed–Solomon parity per block)
            <select value={cfg.bodyParity} onChange={(e) => setCustom({ bodyParity: Number(e.target.value) })}>
              {[8, 16, 24, 32, 48].map((v) => <option key={v} value={v}>{v} bytes (corrects {v / 2} byte errors per block)</option>)}
            </select>
          </label>
        </div>
        <p className="small">
          Tone spacing {quietToneSpacing(cfg).toFixed(1)} Hz · {(1 << cfg.bitsPerSymbol) * cfg.sets} tones · raw {rates.raw} bit/s · estimated payload ≈{' '}
          {rates.payloadEstimate.toFixed(0)} bit/s (before META repeats) · {errs48.length ? <strong>invalid: {errs48.join('; ')}</strong> : errs44.length ? 'valid at 48 kHz only (not at 44.1 kHz)' : 'valid at 44.1 and 48 kHz'}
        </p>
        <button type="button" onClick={() => set({ custom: { ...DEFAULT_QUIET_PRESET.config } })}>Reset custom configuration to defaults</button>{' '}
        <button type="button" onClick={() => set({ ...{ preset: DEFAULT_QUIET_PRESET.key, amplitude: QUIET_DEFAULT_AMPLITUDE, listenAll: true, detectionThreshold: 0.5, metaInterval: 8 } })}>Reset all quiet settings</button>
      </fieldset>
      <p className="small muted">Custom profile id {CUSTOM_QUIET_PROFILE_ID}. The FFT size applies only to the spectrum display (4096 points); the modem uses per-tone sliding Goertzel filters, not an FFT.</p>
    </details>
  );
}

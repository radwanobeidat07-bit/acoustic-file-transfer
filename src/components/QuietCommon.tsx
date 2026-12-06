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
import { bandEdges, getQ6Profile, infoBitrate, Q6_PROFILES, rawBitrate, validateBand } from '../modem/quiet6/params';
import { DEFAULT_V6, QUIET_DEFAULT_AMPLITUDE, QUIET_MAX_AMPLITUDE, quietSendProfile, type AppSettings } from '../settings';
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
      <span className="muted small"> — {settings.v5.enabled ? 'high-frequency sound that most adults barely hear' : 'audible sound (more compatible, clearly hearable)'}</span>
    </div>
  );
}

export function QuietSafetyNote({ short }: { short?: boolean } = {}) {
  if (short) return <p className="small muted">Some people and animals can hear these high frequencies: stop if anyone seems bothered.</p>;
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

/** V6 quiet modem controls. */
function Quiet6Settings({ settings, onSettings }: { settings: AppSettings; onSettings: (s: AppSettings) => void }) {
  const v6 = settings.v6;
  const set = (patch: Partial<AppSettings['v6']>) => onSettings({ ...settings, v6: { ...v6, ...patch } });
  const p = getQ6Profile(v6.profile) ?? Q6_PROFILES[0];
  const e = bandEdges(p.band);
  const bad48 = validateBand(p.band, 48000), bad44 = validateBand(p.band, 44100);
  return (
    <>
      <div className="grid2">
        <label>
          Quiet modem
          <select value={v6.modem} onChange={(ev) => set({ modem: ev.target.value as 'v6' | 'v5' })}>
            <option value="v6">V6 — narrowband OFDM, band-filtered receiver (default)</option>
            <option value="v5">Original V5 modem (MFSK, unchanged sender and receiver)</option>
          </select>
        </label>
        <label>
          V6 profile for direct sends (V7)
          <select value={settings.v7.manualProfile ? v6.profile : 'strategy'} disabled={v6.modem !== 'v6'} onChange={(ev) => {
            const v = ev.target.value;
            onSettings({ ...settings, v7: { ...settings.v7, manualProfile: v !== 'strategy' }, v6: { ...v6, profile: v === 'strategy' ? v6.profile : v } });
          }}>
            <option value="strategy">Chosen by the Speed–Automatic–Reliability slider (default)</option>
            {Q6_PROFILES.map((x) => <option key={x.key} value={x.key}>Manual: {x.name}</option>)}
          </select>
        </label>
        <label>
          Recovery packets for files of several packets (V7.1)
          <select value={settings.v7.recovery ? 'on' : 'off'} disabled={v6.modem !== 'v6'} onChange={(ev) => onSettings({ ...settings, v7: { ...settings.v7, recovery: ev.target.value === 'on' } })}>
            <option value="on">On: any K of the K + R packets rebuild the file (default)</option>
            <option value="off">Off: the V7 transmission (every packet must arrive)</option>
          </select>
        </label>
        <label>
          Sender listens for repair requests (V7.1, uses the microphone)
          <select value={settings.v7.senderFeedback ? 'on' : 'off'} disabled={v6.modem !== 'v6' || !settings.v7.recovery} onChange={(ev) => onSettings({ ...settings, v7: { ...settings.v7, senderFeedback: ev.target.value === 'on' } })}>
            <option value="on">On: after each pass, send only what the receiver still needs (default)</option>
            <option value="off">Off: one-way only</option>
          </select>
        </label>
        <label>
          Transfer coordination
          <select value={settings.v7.coordination} disabled={v6.modem !== 'v6'} onChange={(ev) => onSettings({ ...settings, v7: { ...settings.v7, coordination: ev.target.value as 'v82' | 'v81' | 'v8' } })}>
            <option value="v82">V8.2 (default): bounded status checks, repair on request</option>
            <option value="v81">V8.1: Speed data r⅔, checkpoint before long recovery packets, confirmation always final</option>
            <option value="v8">V8: Speed data r¾, V7.2 sender (for comparison)</option>
          </select>
        </label>
        <label>
          Receiver answers quiet senders (V7.1, uses the speaker)
          <select value={settings.v7.answerRepairs ? 'on' : 'off'} disabled={v6.modem !== 'v6'} onChange={(ev) => onSettings({ ...settings, v7: { ...settings.v7, answerRepairs: ev.target.value === 'on' } })}>
            <option value="on">On: a short quiet reply (“done” or what is missing) when a sender asks (default)</option>
            <option value="off">Off: never transmit (listen only)</option>
          </select>
        </label>
        <label>
          Receiver (Quiet transmission on)
          <select value={settings.v7.receiver} disabled={v6.modem !== 'v6'} onChange={(ev) => onSettings({ ...settings, v7: { ...settings.v7, receiver: ev.target.value as 'auto' | 'v6' } })}>
            <option value="auto">V7 automatic: V6 + V5 quiet + V1/V2 audible (default)</option>
            <option value="v6">Original V6 receiver only (V6 + V5 quiet)</option>
          </select>
        </label>
        <label>
          V6 receiver also listens for V5 transmissions
          <select value={v6.listenV5 ? 'yes' : 'no'} disabled={v6.modem !== 'v6'} onChange={(ev) => set({ listenV5: ev.target.value === 'yes' })}>
            <option value="yes">Yes (default)</option>
            <option value="no">No (V6 only, less processing)</option>
          </select>
        </label>
        <label>
          Band filter in front of the V5 demodulators (16 kHz high-pass)
          <select value={v6.v5Prefilter ? 'on' : 'off'} disabled={v6.modem !== 'v6' || !v6.listenV5} onChange={(ev) => set({ v5Prefilter: ev.target.value === 'on' })}>
            <option value="on">On (default: rejects speech, music, fans)</option>
            <option value="off">Off (as the original V5 receiver)</option>
          </select>
        </label>
        <label>
          V6 acquisition threshold (normalized correlation 0.1–0.6; lower = more sensitive)
          <input type="number" step={0.05} min={0.1} max={0.6} value={v6.threshold} disabled={v6.modem !== 'v6'} onChange={(ev) => set({ threshold: Math.min(0.6, Math.max(0.1, Number(ev.target.value) || 0.2)) })} />
        </label>
        <label>
          Interference rejection
          <span>
            <label className="inline"><input type="checkbox" checked={v6.blanking} disabled={v6.modem !== 'v6'} onChange={(ev) => set({ blanking: ev.target.checked })} /> impulse blanking</label>{' '}
            <label className="inline"><input type="checkbox" checked={v6.notch} disabled={v6.modem !== 'v6'} onChange={(ev) => set({ notch: ev.target.checked })} /> adaptive tone notches</label>
          </span>
        </label>
      </div>
      {v6.modem === 'v6' && (
        <p className="small">
          {(e.lo / 1000).toFixed(2)}–{(e.hi / 1000).toFixed(2)} kHz · {p.band.hiK - p.band.loK + 1} carriers of 46.9 Hz · metadata {p.metaMode.label} · data {p.mode.label} ({rawBitrate(p.band, p.mode)} bit/s raw,{' '}
          {Math.round(infoBitrate(p.band, p.mode))} bit/s coded) · {bad48.length ? <strong>not usable at 48 kHz</strong> : bad44.length ? 'needs 48 kHz' : 'usable at 44.1 and 48 kHz'}
          {p.key === 'q6-ultra' ? ' · experimental: many speakers and microphones do not reproduce 20–21 kHz' : ''}
          {p.key === 'q6-range' ? ' · experimental long range: the receiving device needs V9.1 or later (older versions ignore these bursts). In simulation it decodes with about 3 dB less signal than Robust, at 2–3× the transmission time. Not measured on real devices.' : ''}
        </p>
      )}
      <button type="button" onClick={() => set({ ...DEFAULT_V6 })}>Reset V6 settings</button>
      <p className="small muted">The V5 settings below apply when the original V5 modem is selected (and to V5 reception by the V6 receiver). Volume is shared.</p>
    </>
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
      <summary>Quiet modem (V6 / V5)</summary>
      <Quiet6Settings settings={settings} onSettings={onSettings} />
      <h4>V5 quiet modem</h4>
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

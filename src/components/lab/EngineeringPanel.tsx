import { useState } from 'react';
import { ComparisonPanel } from '../ComparisonPanel';
import { NearbyPanel } from '../NearbyPanel';
import { QuietSettings } from '../QuietCommon';
import { ReceivePanel } from '../ReceivePanel';
import { SendPanel } from '../SendPanel';
import { SettingsPanel } from '../SettingsPanel';
import { V3ReceivePanel } from '../V3ReceivePanel';
import { V3SendPanel } from '../V3SendPanel';
import { Notice } from '../ui';
import type { AppSettings } from '../../settings';

/**
 * Every pre-V9 engineering capability, unchanged: historical apps (V1, V2), the audible V3
 * engine, legacy one-way V1/V2 tools, the V4 connected-session layer, quiet modem settings
 * and the cross-version comparison.
 */
export function EngineeringPanel({ settings, onSettings, onBusy, busy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void; busy: boolean }) {
  const [view, setView] = useState<'none' | 'v3send' | 'v3receive' | 'legacy-send' | 'legacy-receive' | 'v4'>('none');
  return (
    <div className="engineering">
      <section className="card">
        <h3>Historical versions</h3>
        <p className="small muted">The original apps run unchanged; each has a link back.</p>
        <div className="buttons">
          <a className="button" href="./legacy/v1/">Open V1 (MFSK, one-way)</a>
          <a className="button" href="./legacy/v2/">Open V2 (OFDM, one-way)</a>
        </div>
        <p className="small muted">
          Inside this app: V5 quiet modem (Settings below → Quiet modem), V6/V7 quiet transfer with V7.1–V8.2 coordination (Home with Quiet mode on;
          coordination selectable below), V3 audible adaptive sessions and V1/V2 legacy tools (here), V4 connected sessions (here).
        </p>
      </section>
      <section className="card">
        <h3>Audible engines</h3>
        <div className="buttons">
          <button type="button" className={view === 'v3send' ? 'primary' : ''} onClick={() => setView('v3send')}>V3 send (audible, adaptive)</button>
          <button type="button" className={view === 'v3receive' ? 'primary' : ''} onClick={() => setView('v3receive')}>V3 receive</button>
          <button type="button" className={view === 'legacy-send' ? 'primary' : ''} onClick={() => setView('legacy-send')}>V1/V2 one-way send</button>
          <button type="button" className={view === 'legacy-receive' ? 'primary' : ''} onClick={() => setView('legacy-receive')}>V1/V2 one-way receive</button>
          <button type="button" className={view === 'v4' ? 'primary' : ''} onClick={() => setView('v4')}>V4 connected sessions</button>
          {view !== 'none' && <button type="button" className="link" onClick={() => setView('none')}>Close</button>}
        </div>
        {view === 'v3send' && <V3SendPanel settings={settings} onSettings={onSettings} onBusy={onBusy} />}
        {view === 'v3receive' && <V3ReceivePanel settings={settings} onBusy={onBusy} />}
        {(view === 'legacy-send' || view === 'legacy-receive') && (
          <>
            <Notice kind="warn">Legacy one-way mode (V1 MFSK / V2 OFDM engineering tools). No acoustic feedback; the receiver cannot confirm delivery.</Notice>
            <SettingsPanel settings={settings} onChange={onSettings} disabled={busy} />
            {view === 'legacy-send' ? <SendPanel settings={settings} onBusy={onBusy} /> : <ReceivePanel settings={settings} onBusy={onBusy} />}
          </>
        )}
        {view === 'v4' && <NearbyPanel settings={settings} onSettings={onSettings} onBusy={onBusy} />}
      </section>
      <section className="card">
        <h3>Advanced engineering settings</h3>
        <fieldset disabled={busy}>
          <div className="grid2">
            <label>
              Home transfer engine (Quiet mode off)
              <select value={settings.engine} onChange={(e) => onSettings({ ...settings, engine: e.target.value as AppSettings['engine'] })}>
                <option value="v3">V3.2 bidirectional adaptive (default)</option>
                <option value="legacy">Legacy one-way: V1 MFSK / V2 OFDM manual profiles</option>
              </select>
            </label>
            <label>
              Compression
              <select value={settings.compression} onChange={(e) => onSettings({ ...settings, compression: e.target.value as AppSettings['compression'] })}>
                <option value="auto">Auto (lossless, only when it helps)</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>
              Output amplitude, audible engines (0–1)
              <input type="number" step={0.05} min={0.05} max={1} value={settings.amplitude} onChange={(e) => onSettings({ ...settings, amplitude: Number(e.target.value) || 0.7 })} />
            </label>
            <label>
              File size limit (KiB)
              <input type="number" min={1} max={65536} value={settings.maxFileSizeKiB} onChange={(e) => onSettings({ ...settings, maxFileSizeKiB: Number(e.target.value) || 1024 })} />
            </label>
          </div>
          <QuietSettings settings={settings} onSettings={onSettings} />
        </fieldset>
      </section>
      <ComparisonPanel />
    </div>
  );
}

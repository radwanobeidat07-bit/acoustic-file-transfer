import { useEffect, useState } from 'react';
import { QuietToggle } from '../QuietCommon';
import { PreferenceSlider } from '../PreferenceSlider';
import type { AppSettings } from '../../settings';
import { usePlatform } from '../../platform/usePlatform';
import { deviceName, setDeviceName } from '../../security/useSecurity';
import { clearChannelMemory } from '../../v71/channelMemory';
import { clearProfiles } from '../../platform/profiles';

export type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'aft9-theme';

export function loadTheme(): Theme {
  try { return (localStorage.getItem(THEME_KEY) as Theme) || 'system'; } catch { return 'system'; }
}
export function applyTheme(t: Theme): void {
  document.documentElement.dataset.theme = t;
}

export function SettingsSection({ settings, onSettings, busy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; busy: boolean }) {
  const p = usePlatform();
  const [name, setName] = useState(deviceName());
  const [theme, setTheme] = useState<Theme>(loadTheme);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    applyTheme(theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
  }, [theme]);
  const s = p.settings;
  return (
    <div className="section-pad settings">
      <div className="section-head"><h2>Settings</h2></div>

      <section className="card">
        <h3>Transmission</h3>
        <QuietToggle settings={settings} onSettings={onSettings} disabled={busy} />
        <div className="setting-row">
          <span>Default preference for files</span>
          <PreferenceSlider value={settings.v3.preference} onChange={(v) => onSettings({ ...settings, v3: { ...settings.v3, preference: v } })} disabled={busy} />
        </div>
        <p className="small muted">Speed favours the fastest validated configuration; Reliability uses more robust modulation and more recovery packets. Quiet mode never falls back to audible sound on its own.</p>
      </section>

      <section className="card">
        <h3>This device</h3>
        <label>Name shown to others<input value={name} maxLength={24} onChange={(e) => setName(e.target.value)} onBlur={() => { setDeviceName(name); p.setName(name || deviceName()); }} /></label>
        <label className="check"><input type="checkbox" checked={s.discoverable} onChange={(e) => p.updateSettings({ discoverable: e.target.checked })} /> Answer announcements from nearby devices</label>
        <label className="check"><input type="checkbox" checked={s.receipts} onChange={(e) => p.updateSettings({ receipts: e.target.checked })} /> Answer broadcast confirmation requests</label>
        <label className="check"><input type="checkbox" checked={s.relay} onChange={(e) => p.updateSettings({ relay: e.target.checked })} /> Relay messages for other devices (experimental; encrypted messages stay unreadable to this device)</label>
      </section>

      <section className="card">
        <h3>Messages and privacy</h3>
        <label className="check"><input type="checkbox" checked={s.encrypt} onChange={(e) => p.updateSettings({ encrypt: e.target.checked })} /> Encrypt messages to paired devices</label>
        <label className="check"><input type="checkbox" checked={s.readReceipts} onChange={(e) => p.updateSettings({ readReceipts: e.target.checked })} /> Send read receipts</label>
        <label>
          Message history
          <select value={s.history} onChange={(e) => p.updateSettings({ history: e.target.value as 'session' | 'persistent' })}>
            <option value="persistent">Keep on this device</option>
            <option value="session">This session only</option>
          </select>
        </label>
        <div className="buttons">
          <button type="button" onClick={() => { p.clearHistory(); setDone('Message history cleared.'); }}>Clear message history</button>
          <button type="button" onClick={() => { clearChannelMemory(); clearProfiles(); setDone('Learned link settings reset.'); }}>Reset learned link settings</button>
        </div>
        <p className="small muted">
          Messages and files stay on this device; nothing is uploaded. Quiet sound is not private by itself: without encryption anyone nearby with
          this app can receive what you send. Trusted devices are managed under Nearby.
        </p>
      </section>

      <section className="card">
        <h3>Appearance</h3>
        <div className="segmented small-seg" role="radiogroup" aria-label="Theme">
          {(['system', 'light', 'dark'] as const).map((t) => <button key={t} type="button" role="radio" aria-checked={theme === t} className={theme === t ? 'active' : ''} onClick={() => setTheme(t)}>{t === 'system' ? 'System' : t === 'light' ? 'Light' : 'Dark'}</button>)}
        </div>
      </section>

      <section className="card">
        <h3>Advanced</h3>
        <p className="small muted">Modem versions, quiet modem parameters, coordination versions, amplitude, file-size limit and benchmarks are under Lab → Engineering.</p>
      </section>
      {done && <p className="small ok-text" role="status">{done}</p>}
    </div>
  );
}

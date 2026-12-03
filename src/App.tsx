import { useCallback, useEffect, useState } from 'react';
import { ReceivePanel } from './components/ReceivePanel';
import { SendPanel } from './components/SendPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { loadSettings, saveSettings, type AppSettings } from './settings';
import { APP_GENERATION, APP_VERSION_LABEL, BUILD_DATE, BUILD_ID } from './version';

type Mode = 'send' | 'receive';

export function App() {
  const [mode, setMode] = useState<Mode>(() => (location.hash === '#receive' ? 'receive' : 'send'));
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => {
    history.replaceState(null, '', `#${mode}`);
  }, [mode]);
  useEffect(() => {
    const up = () => setOnline(navigator.onLine);
    window.addEventListener('online', up);
    window.addEventListener('offline', up);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', up);
    };
  }, []);
  const onBusy = useCallback((b: boolean) => setBusy(b), []);

  return (
    <main>
      <header>
        <h1>
          Acoustic File Transfer <span className="version-badge" title={`App version ${APP_VERSION_LABEL}`}>{APP_GENERATION}</span>
        </h1>
        <span className="muted small">
          App {APP_VERSION_LABEL} · V1 MFSK + V2 OFDM modems · data travels only as sound ·{' '}
          {online ? 'network: online (not used for transfers)' : 'network: offline'}
        </span>
      </header>
      <nav className="tabs" role="tablist">
        {(['send', 'receive'] as const).map((m) => (
          <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? 'active' : ''} disabled={busy && mode !== m} onClick={() => setMode(m)}>
            {m === 'send' ? 'Send' : 'Receive'}
          </button>
        ))}
      </nav>
      <SettingsPanel settings={settings} onChange={setSettings} disabled={busy} />
      {mode === 'send' ? <SendPanel settings={settings} onBusy={onBusy} /> : <ReceivePanel settings={settings} onBusy={onBusy} />}
      <footer className="muted small">
        <p>
          Version: app {APP_GENERATION} — build {BUILD_ID} ({BUILD_DATE}). Labels throughout: <strong>V1</strong> = MFSK physical layer (Reliable
          profiles, unchanged since V1); <strong>V2</strong> = OFDM physical layer (Balanced, High Speed). Both devices should show the same app
          version; reload if one still shows V1.
        </p>
        SHA-256 and CRC-32 verify integrity only: transmissions are not encrypted or authenticated, and anyone within earshot can
        receive them. Received files are offered for download only and are never opened automatically.
      </footer>
    </main>
  );
}

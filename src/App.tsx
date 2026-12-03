import { useCallback, useEffect, useState } from 'react';
import { ReceivePanel } from './components/ReceivePanel';
import { SendPanel } from './components/SendPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { loadSettings, saveSettings, type AppSettings } from './settings';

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
        <h1>Acoustic File Transfer</h1>
        <span className="muted small">
          V1 prototype · data travels only as sound · {online ? 'network: online (not used for transfers)' : 'network: offline'}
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
        SHA-256 and CRC-32 verify integrity only: transmissions are not encrypted or authenticated, and anyone within earshot can
        receive them. Received files are offered for download only and are never opened automatically.
      </footer>
    </main>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { ReceivePanel } from './components/ReceivePanel';
import { SendPanel } from './components/SendPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { V3ReceivePanel } from './components/V3ReceivePanel';
import { V3SendPanel } from './components/V3SendPanel';
import { ComparisonPanel } from './components/ComparisonPanel';
import { NearbyPanel } from './components/NearbyPanel';
import { SecurePanel } from './components/SecurePanel';
import { QuietSettings, QuietToggle } from './components/QuietCommon';
import { QuietReceivePanel } from './components/QuietReceivePanel';
import { QuietSendPanel } from './components/QuietSendPanel';
import { Notice } from './components/ui';
import { loadSettings, saveSettings, type AppSettings } from './settings';
import { APP_GENERATION, APP_VERSION_LABEL, BUILD_DATE, BUILD_ID } from './version';

type Mode = 'send' | 'receive' | 'nearby' | 'secure';

export function App() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [mode, setMode] = useState<Mode>(() => (location.hash === '#receive' ? 'receive' : location.hash === '#secure' ? 'secure' : location.hash === '#nearby' && loadSettings().v4.enabled ? 'nearby' : 'send'));
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => {
    document.title = `Acoustic File Transfer ${APP_GENERATION}`;
  }, []);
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
        <label className="version-picker small">
          App version{' '}
          <select
            value=""
            disabled={busy}
            title="Switch to an earlier app version. V1 and V2 are the original one-way apps, unchanged; each has a picker to come back."
            onChange={(e) => {
              if (e.target.value) location.href = e.target.value;
            }}
          >
            <option value="">{APP_GENERATION} (current)</option>
            <option value="./legacy/v2/">Revert to V2 (OFDM, one-way)</option>
            <option value="./legacy/v1/">Revert to V1 (MFSK, one-way)</option>
          </select>
        </label>
        <span className="muted small">
          App {APP_VERSION_LABEL} · data travels only as sound · {online ? 'network: online (not used for transfers)' : 'network: offline'}
        </span>
      </header>
      <nav className="tabs" role="tablist">
        {(settings.v4.enabled ? (['send', 'receive', 'secure', 'nearby'] as const) : (['send', 'receive', 'secure'] as const)).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            className={mode === m ? 'active' : ''}
            disabled={busy && mode !== m}
            onClick={() => setMode(m)}
            title={m === 'nearby' ? 'V4: find nearby devices, connect, and share several files in one session' : m === 'secure' ? 'V8: pair devices for encrypted, authenticated transfers' : 'Direct transfer: no discovery or connection needed'}
          >
            {m === 'send' ? 'Send' : m === 'receive' ? 'Receive' : m === 'secure' ? 'Secure devices' : 'Nearby devices'}
          </button>
        ))}
      </nav>
      {mode !== 'secure' && <QuietToggle settings={settings} onSettings={setSettings} disabled={busy} />}
      {mode === 'secure' ? (
        <SecurePanel settings={settings} onBusy={onBusy} />
      ) : mode === 'nearby' && settings.v4.enabled ? (
        <NearbyPanel settings={settings} onSettings={setSettings} onBusy={onBusy} />
      ) : settings.v5.enabled ? (
        mode === 'send' ? (
          <QuietSendPanel settings={settings} onSettings={setSettings} onBusy={onBusy} />
        ) : (
          <QuietReceivePanel settings={settings} onBusy={onBusy} />
        )
      ) : settings.engine === 'v3' ? (
        mode === 'send' ? (
          <V3SendPanel settings={settings} onSettings={setSettings} onBusy={onBusy} />
        ) : (
          <V3ReceivePanel settings={settings} onBusy={onBusy} />
        )
      ) : (
        <>
          <Notice kind="warn">
            Legacy one-way mode (V1 MFSK / V2 OFDM engineering tools). No acoustic feedback, no automatic adaptation; the receiver cannot confirm
            delivery to the sender.
          </Notice>
          <SettingsPanel settings={settings} onChange={setSettings} disabled={busy} />
          {mode === 'send' ? <SendPanel settings={settings} onBusy={onBusy} /> : <ReceivePanel settings={settings} onBusy={onBusy} />}
        </>
      )}
      <details className="panel">
        <summary>Advanced engineering settings</summary>
        <fieldset disabled={busy}>
          <div className="grid2">
            <label>
              Transfer engine
              <select value={settings.engine} onChange={(e) => setSettings({ ...settings, engine: e.target.value as AppSettings['engine'] })}>
                <option value="v3">V3.2 bidirectional adaptive (default)</option>
                <option value="legacy">Legacy one-way: V1 MFSK / V2 OFDM manual profiles</option>
              </select>
            </label>
            <label>
              Nearby devices (V4 discovery and sessions)
              <select
                value={settings.v4.enabled ? (settings.v4.reuseSession ? 'on' : 'noreuse') : 'off'}
                onChange={(e) => {
                  const v = e.target.value;
                  setSettings({ ...settings, v4: { ...settings.v4, enabled: v !== 'off', reuseSession: v === 'on' } });
                  if (v === 'off' && mode === 'nearby') setMode('send');
                }}
              >
                <option value="on">On (default)</option>
                <option value="noreuse">On, without session reuse (benchmark baseline)</option>
                <option value="off">Off — direct Send/Receive only</option>
              </select>
            </label>
            <label>
              Compression
              <select value={settings.compression} onChange={(e) => setSettings({ ...settings, compression: e.target.value as AppSettings['compression'] })}>
                <option value="auto">Auto (lossless, only when it helps)</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>
              Output amplitude (0–1)
              <input type="number" step={0.05} min={0.05} max={1} value={settings.amplitude} onChange={(e) => setSettings({ ...settings, amplitude: Number(e.target.value) || 0.7 })} />
            </label>
            <label>
              File size limit (KiB)
              <input type="number" min={1} max={65536} value={settings.maxFileSizeKiB} onChange={(e) => setSettings({ ...settings, maxFileSizeKiB: Number(e.target.value) || 1024 })} />
            </label>
          </div>
          <p className="small muted">
            The V3 receiver also decodes legacy V1/V2 one-way transmissions automatically. Per-transfer physical-layer overrides (fixed V1/V2
            modems, adaptation, calibration, 256-QAM, V3.1 strategy and protocol timing) are under <em>Send → Advanced</em>.
          </p>
          <QuietSettings settings={settings} onSettings={setSettings} />
        </fieldset>
        <ComparisonPanel />
      </details>
      <footer className="muted small">
        <p>
          Version: app {APP_GENERATION} — build {BUILD_ID} ({BUILD_DATE}). Both devices should run the same app version; reload if one shows an
          older version. In engineering views, <strong>V1</strong> = MFSK modem, <strong>V2</strong> = OFDM modem with fixed profiles,{' '}
          <strong>V3</strong> = bidirectional adaptive sessions, <strong>V3.1</strong> = V3 with low-latency strategies and the speed/reliability
          preference, <strong>V3.2</strong> = V3.1 with reverse-link recovery, <strong>V4</strong> = optional nearby-device discovery,
          connections and multi-file sessions around the V3.2 engine (direct Send/Receive do not use it), <strong>V5</strong> = optional
          one-way quiet transmission at 17.5–21 kHz (Quiet transmission toggle on Send/Receive; both devices must enable it), <strong>V6</strong> = the
          improved quiet modem (narrowband OFDM, band-filtered receiver with interference rejection; default when Quiet transmission is on — the
          original V5 modem remains selectable under Advanced engineering settings → Quiet modem), <strong>V7</strong> = V6 kept as the direct
          transfer path with the Speed–Automatic–Reliability slider choosing its profile, an automatic receiver (quiet and audible signals without
          choosing a mode) and optional quiet Nearby devices sessions (quiet discovery, connections, offers and delivery confirmation),{' '}
          <strong>V7.1</strong> = V7 with recovery packets for quiet files of several packets (any K of K + R rebuild the file) and automatic
          repair on request (the receiver answers quietly what is still missing; small files keep the unchanged V6 path),{' '}
          <strong>V7.2</strong> = V7.1 with adaptive repair (recovery packets switch to a more robust modulation when many are lost, never
          louder), a sturdier quiet answer channel (each answer sent twice; the sender asks again at once if an answer arrives unreadable, and sends
          one extra robust repair pass if it hears nothing) and copyable diagnostic reports on both devices,{' '}
          <strong>V8</strong> = V7.2 with working microphone start on iPhone (the page no longer forces a playback-only audio session), clear
          reception and delivery results, and optional end-to-end encryption between paired devices (pairing by a typed 6-digit code over quiet
          sound; SPAKE2, HPKE).
        </p>
        Without encryption, SHA-256 and CRC-32 verify integrity only: anyone within earshot can receive the transmission. With a paired device
        and “Encrypt for …” selected, only that device can decrypt the file and it verifies who sent it; the size and timing of a transmission
        remain observable. Received files are offered for download only and are never opened automatically.
      </footer>
    </main>
  );
}

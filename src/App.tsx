import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { QuietToggle } from './components/QuietCommon';
import { QuietReceivePanel } from './components/QuietReceivePanel';
import { QuietSendPanel } from './components/QuietSendPanel';
import { ReceivePanel } from './components/ReceivePanel';
import { SendPanel } from './components/SendPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { V3ReceivePanel } from './components/V3ReceivePanel';
import { V3SendPanel } from './components/V3SendPanel';
import { Notice } from './components/ui';
import { ChatsSection } from './components/chats/ChatsSection';
import { NearbySection, type NavTarget } from './components/nearby/NearbySection';
import { SettingsSection } from './components/settings/SettingsSection';
import { Onboarding } from './components/shell/Onboarding';
import { IconChat, IconLab, IconNearby, IconSettings, IconWave } from './components/shell/icons';
import { useDeveloperMode } from './useDeveloperMode';
import { usePlatform } from './platform/usePlatform';
import { platform } from './platform/runtime';
import { loadSettings, maxFileSize, quietAmplitude, saveSettings, type AppSettings } from './settings';
import { APP_VERSION_LABEL, HEADER_VERSION, SHORT_VERSION } from './version';
import { applyUpdate, onUpdateState, updateState } from './swUpdate';

// Lab (engineering panels, capsules, sync, games) is loaded on first use: the Home transfer path stays light.
const LabSection = lazy(() => import('./components/lab/LabSection').then((m) => ({ default: m.LabSection })));

type Section = NavTarget['section'];
// V9.3: three consumer sections; Settings is the gear; the Engineering Lab appears in Developer Mode.
const SECTIONS: Array<{ key: Section; label: string; icon: (p: { label?: string }) => React.JSX.Element; dev?: boolean }> = [
  { key: 'home', label: 'Transfer', icon: IconWave },
  { key: 'chats', label: 'Messages', icon: IconChat },
  { key: 'nearby', label: 'Nearby', icon: IconNearby },
  { key: 'lab', label: 'Lab', icon: IconLab, dev: true },
];
const ALL_KEYS: Section[] = ['home', 'chats', 'nearby', 'lab', 'settings'];

function initialSection(): { section: Section; home: 'send' | 'receive' } {
  const h = location.hash.replace('#', '');
  if (h === 'receive') return { section: 'home', home: 'receive' };
  if (h === 'secure') return { section: 'nearby', home: 'send' };
  if (ALL_KEYS.includes(h as Section)) return { section: h as Section, home: 'send' };
  return { section: 'home', home: 'send' };
}

/** Home: the direct quiet transfer, exactly as before — no discovery, connection or calibration needed. */
function Home({ settings, setSettings, busy, onBusy, mode, setMode }: { settings: AppSettings; setSettings: (s: AppSettings) => void; busy: boolean; onBusy: (b: boolean) => void; mode: 'send' | 'receive'; setMode: (m: 'send' | 'receive') => void }) {
  const legacy = !settings.v5.enabled && settings.engine !== 'v3';
  return (
    <div className="section-pad home">
      <div className="home-head">
        <div className="segmented" role="tablist" aria-label="Direct transfer">
          {(['send', 'receive'] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? 'active' : ''} disabled={busy && mode !== m} onClick={() => setMode(m)}>
              {m === 'send' ? 'Send a file' : 'Receive a file'}
            </button>
          ))}
        </div>
        <QuietToggle settings={settings} onSettings={setSettings} disabled={busy} />
      </div>
      {legacy && <Notice kind="warn">Legacy one-way engine selected (Lab → Engineering). The receiver cannot confirm delivery.</Notice>}
      {legacy && <SettingsPanel settings={settings} onChange={setSettings} disabled={busy} />}
      {/* Both panels stay mounted so a receiver keeps listening while you use other sections. */}
      <div hidden={mode !== 'send'}>
        {settings.v5.enabled ? <QuietSendPanel settings={settings} onSettings={setSettings} onBusy={onBusy} /> : settings.engine === 'v3' ? <V3SendPanel settings={settings} onSettings={setSettings} onBusy={onBusy} /> : <SendPanel settings={settings} onBusy={onBusy} />}
      </div>
      <div hidden={mode !== 'receive'}>
        {settings.v5.enabled ? <QuietReceivePanel settings={settings} onBusy={onBusy} /> : settings.engine === 'v3' ? <V3ReceivePanel settings={settings} onBusy={onBusy} /> : <ReceivePanel settings={settings} onBusy={onBusy} />}
      </div>
    </div>
  );
}

export function App() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const init = initialSection();
  const [section, setSection] = useState<Section>(init.section);
  const [homeMode, setHomeMode] = useState<'send' | 'receive'>(init.home);
  const [nav, setNav] = useState<NavTarget>({ section: init.section });
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const p = usePlatform();
  const dev = useDeveloperMode();
  const sections = SECTIONS.filter((s) => !s.dev || dev);
  const [upd, setUpd] = useState(updateState);
  useEffect(() => onUpdateState(setUpd), []);

  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => {
    platform.amplitude = quietAmplitude(settings);
    platform.maxFileSize = maxFileSize(settings);
    platform.detectionThreshold = settings.v5.detectionThreshold;
    // V9.4: the platform's own listener uses the same quiet-receiver settings as Home → Receive.
    platform.quietRx = { threshold: settings.v6.threshold, blanking: settings.v6.blanking, notch: settings.v6.notch };
  }, [settings]);
  useEffect(() => { document.title = `Acoustic ${SHORT_VERSION}`; }, []);
  useEffect(() => { history.replaceState(null, '', `#${section === 'home' ? homeMode : section}`); }, [section, homeMode]);
  useEffect(() => {
    const up = () => setOnline(navigator.onLine);
    window.addEventListener('online', up);
    window.addEventListener('offline', up);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', up); };
  }, []);
  const onBusy = useCallback((b: boolean) => setBusy(b), []);
  const navigate = useCallback((t: NavTarget) => { setNav(t); setSection(t.section); }, []);
  const unread = p.node ? [...p.node.conversations.values()].reduce((a, c) => a + c.unread, 0) : 0;
  const listening = p.listening;

  return (
    <div className="app">
      <aside className="sidebar" aria-label="Main navigation">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Acoustic</span>
          <span className="version-badge" title={APP_VERSION_LABEL}>{HEADER_VERSION}</span>
        </div>
        <nav>
          {sections.map((s) => (
            <button key={s.key} type="button" className={`nav-item ${section === s.key ? 'active' : ''}`} aria-current={section === s.key ? 'page' : undefined} onClick={() => navigate({ section: s.key })}>
              <s.icon />
              <span>{s.label}</span>
              {s.key === 'chats' && unread > 0 && <span className="badge" aria-label={`${unread} unread`}>{unread}</span>}
            </button>
          ))}
          <button type="button" className={`nav-item nav-secondary ${section === 'settings' ? 'active' : ''}`} aria-current={section === 'settings' ? 'page' : undefined} onClick={() => navigate({ section: 'settings' })}>
            <IconSettings />
            <span>Settings</span>
          </button>
        </nav>
        <div className="sidebar-foot small">
          <div><span className={`status-dot ${listening ? 'status-on' : 'status-off'}`} aria-hidden="true" /> {listening ? 'Listening' : 'Microphone off'}</div>
          <div className="muted">{online ? 'Network online — not used for transfers' : 'Offline'}</div>
        </div>
      </aside>
      {/* V9.2: always visible on phones (the sidebar is hidden there): name, version, build, microphone. */}
      <header className="topbar" aria-label="Application">
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name">Acoustic</span>
        <span className="version-badge" title={APP_VERSION_LABEL}>{HEADER_VERSION}</span>
        <span className="topbar-status small"><span className={`status-dot ${listening ? 'status-on' : 'status-off'}`} aria-hidden="true" /> <span className="topbar-status-text">{listening ? 'Listening' : 'Mic off'}</span></span>
        <button type="button" className={`icon-button topbar-settings ${section === 'settings' ? 'active' : ''}`} aria-label="Settings" aria-current={section === 'settings' ? 'page' : undefined} onClick={() => navigate({ section: 'settings' })}><IconSettings /></button>
      </header>
      <main className="content">
        {upd.available && (
          <div className="update-bar" role="status">
            <span>
              A newer version is available{upd.version ? ` (${upd.version}${upd.build ? `, build ${upd.build}` : ''})` : ''}. This screen runs {HEADER_VERSION}.
              {busy ? ' Finish the current transfer first.' : ' Reloading keeps settings, messages and trusted devices; received files you have not saved are cleared from the screen.'}
            </span>
            <button type="button" className="primary" disabled={busy} onClick={applyUpdate}>Reload to update</button>
          </div>
        )}
        <div hidden={section !== 'home'}><Home settings={settings} setSettings={setSettings} busy={busy} onBusy={onBusy} mode={homeMode} setMode={setHomeMode} /></div>
        {section === 'chats' && <ChatsSection openConversation={nav.section === 'chats' ? nav.conversation ?? null : null} />}
        {section === 'nearby' && <NearbySection settings={settings} onBusy={onBusy} navigate={navigate} />}
        {section === 'lab' && <Suspense fallback={<p className="section-pad muted">Loading…</p>}><LabSection settings={settings} onSettings={setSettings} onBusy={onBusy} busy={busy} initial={nav.section === 'lab' ? nav.lab : undefined} invitePeer={nav.section === 'lab' ? nav.invitePeer : undefined} consumer={!dev} /></Suspense>}
        {section === 'settings' && <SettingsSection settings={settings} onSettings={setSettings} busy={busy} />}
      </main>
      <nav className="bottom-nav" aria-label="Main navigation">
        {sections.map((s) => (
          <button key={s.key} type="button" className={section === s.key ? 'active' : ''} aria-current={section === s.key ? 'page' : undefined} onClick={() => navigate({ section: s.key })}>
            <s.icon />
            <span>{s.label}</span>
            {s.key === 'chats' && unread > 0 && <span className="badge">{unread}</span>}
          </button>
        ))}
      </nav>
      <Onboarding />
    </div>
  );
}

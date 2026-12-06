import { useEffect, useState } from 'react';
import type { AppSettings } from '../../settings';
import { maxFileSize } from '../../settings';
import { CapsulePanel } from './CapsulePanel';
import { EngineeringPanel } from './EngineeringPanel';
import { GamesPanel } from './GamesPanel';
import { DiagnosticLadder } from './DiagnosticLadder';
import { V82ReceiverSwitch } from './V82ReceiverSwitch';
import { ChannelsPanel, DeveloperPanel, DistancePanel, PlatformDiagnostics, SyncPanel } from './LabPanels';
import { usePlatform } from '../../platform/usePlatform';
import { formatBytes } from '../../utils/bytes';

const TABS = [
  { key: 'games', label: 'Games' },
  { key: 'capsules', label: 'Data capsules' },
  { key: 'sync', label: 'File sync' },
  { key: 'files', label: 'Received files' },
  { key: 'distance', label: 'Distance' },
  { key: 'channels', label: 'Channels' },
  { key: 'engineering', label: 'Engineering' },
  { key: 'developer', label: 'Developer' },
  { key: 'diagnostics', label: 'Diagnostics' },
] as const;
type Tab = (typeof TABS)[number]['key'];

function InboxPanel() {
  const p = usePlatform();
  return (
    <div>
      <p className="small muted">Files received while listening from Chats, Nearby or Games (Home → Receive keeps its own list). Each passed its SHA-256 check; encrypted files were also authenticated. Files are never opened automatically.</p>
      {p.inbox.length === 0 ? <p className="small">None yet.</p> : (
        <ul className="device-list">
          {p.inbox.map((f) => (
            <li key={f.transferId} className="device-row">
              <span className="grow"><strong>{f.name}</strong> · {formatBytes(f.size)}{f.encrypted ? ` · encrypted, from ${f.sender}` : ''} · {new Date(f.at).toLocaleTimeString()}</span>
              <a className="button" href={f.url} download={f.name}>Save</a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function LabSection({ settings, onSettings, onBusy, busy, initial, invitePeer, consumer }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void; busy: boolean; initial?: string; invitePeer?: number; consumer?: boolean }) {
  // V9.3: without Developer Mode only the games are reachable here (from a connected device in Nearby).
  if (consumer) {
    return (
      <div className="section-pad">
        <div className="section-head"><h2>Games</h2></div>
        <GamesPanel invitePeer={invitePeer} />
      </div>
    );
  }
  const [tab, setTab] = useState<Tab>((TABS.find((t) => t.key === initial)?.key ?? 'games') as Tab);
  useEffect(() => { const t = TABS.find((x) => x.key === initial); if (t) setTab(t.key); }, [initial]);
  return (
    <div className="section-pad lab">
      <div className="section-head"><h2>Lab</h2></div>
      <div className="lab-tabs" role="tablist" aria-label="Lab tools">
        {TABS.map((t) => <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'active' : ''} onClick={() => setTab(t.key)}>{t.label}</button>)}
      </div>
      <div className="lab-body" role="tabpanel">
        {tab === 'games' && <GamesPanel invitePeer={invitePeer} />}
        {tab === 'capsules' && <CapsulePanel maxFileSize={maxFileSize(settings)} />}
        {tab === 'sync' && <SyncPanel />}
        {tab === 'files' && <InboxPanel />}
        {tab === 'distance' && <DistancePanel />}
        {tab === 'channels' && <ChannelsPanel />}
        {tab === 'engineering' && <EngineeringPanel settings={settings} onSettings={onSettings} onBusy={onBusy} busy={busy} />}
        {tab === 'developer' && <DeveloperPanel />}
        {tab === 'diagnostics' && <><DiagnosticLadder /><V82ReceiverSwitch /><PlatformDiagnostics /></>}
      </div>
    </div>
  );
}

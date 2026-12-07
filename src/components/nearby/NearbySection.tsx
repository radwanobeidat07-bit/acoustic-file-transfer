import { useState } from 'react';
import { Cap } from '../../platform/payloads';
import type { AppSettings } from '../../settings';
import { formatDistance } from '../../platform/ranging';
import { profileTier, tierName } from '../../platform/linkProfile';
import { channelTier } from '../../platform/channels';
import { MSG } from '../../diag/receiveTest';
import { agoLabel, usePlatform } from '../../platform/usePlatform';
import { deviceName } from '../../security/useSecurity';
import { useDeveloperMode } from '../../useDeveloperMode';
import { SecurePanel } from '../SecurePanel';
import { ListenControl } from '../shell/ListenControl';
import { IconLock } from '../shell/icons';
import { DistanceBox } from './DistanceBox';
import { FixConnection } from './FixConnection';

export interface NavTarget {
  section: 'home' | 'chats' | 'nearby' | 'lab' | 'settings';
  conversation?: string;
  lab?: string;
  invitePeer?: number;
}

/**
 * V9.3 Nearby: the device list first. Each device shows one honest state (Discovered, Connecting,
 * Connected, One-way, Expired) and only the actions that state supports. Technical link data is
 * shown in Developer Mode.
 */
export function NearbySection({ settings, onBusy, navigate }: { settings: AppSettings; onBusy: (b: boolean) => void; navigate: (t: NavTarget) => void }) {
  const p = usePlatform();
  const dev = useDeveloperMode();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announced, setAnnounced] = useState<string | null>(null);
  const [tested, setTested] = useState<Record<number, string>>({});
  const [distanceFor, setDistanceFor] = useState<number | null>(null);
  const [fixOpen, setFixOpen] = useState(false);
  const node = p.node;
  if (!node) return <div className="section-pad muted">Preparing…</div>;
  const peers = [...node.peers.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  const trusted = p.trustedShortIds();
  const run = async (label: string, f: () => Promise<unknown>) => {
    p.ensurePlayer(); // inside the tap (iOS)
    setBusy(label);
    setError(null);
    try { await f(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const announce = () => run('announce', async () => {
    setAnnounced(null);
    const r = await node.announce();
    setAnnounced(r.answered.length
      ? `${r.answered.map((id) => node.peerName(id)).join(', ')} answered: connected both ways.`
      : p.listening
        ? `No device answered (${r.attempts} tries, the second on the more robust 17.5–19 kHz band). Devices that heard this one but could not answer back are listed as “Discovered”. Fix connection measures where a direction stops.`
        : 'This device is not listening, so it cannot hear answers. Press Start listening first.');
  });
  const testConnection = (id: number) => run(`test-${id}`, async () => {
    const st = await node.checkConnection(id);
    const name = node.peerName(id);
    setTested((t) => ({
      ...t,
      [id]: st.state === 'connected'
        ? `Both directions work: ${name} answered this device.`
        : st.state === 'one-way'
          ? `One-way: this device hears ${name}, but none of ${name}’s answers arrived here after 3 checks${node.peers.get(id)?.returnSearch?.detail ? ` (${node.peers.get(id)!.returnSearch!.detail})` : ''}. ${MSG.noProfile} This test cannot tell whether ${name} does not hear this device or this device does not capture ${name}: open Fix connection, run Receive test here and Transmit test on ${name}.`
          : `${name} did not answer and has not been heard recently. Make sure it is listening.`,
    }));
  });

  return (
    <div className="section-pad nearby">
      <div className="section-head">
        <h2>Nearby</h2>
        <ListenControl />
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}

      <section className="card">
        <div className="row wrap between">
          <p className="small muted grow">This device appears as <strong>{deviceName() || 'this device'}</strong> (change in Settings). Devices that hear each other appear here.</p>
          <div className="buttons tight">
            <button type="button" className="primary" disabled={!!busy || node.isSilent} title={node.isSilent ? 'This device is in receive-only test mode' : ''} onClick={() => void announce()}>{busy === 'announce' ? 'Finding devices…' : 'Find devices'}</button>
            <button type="button" aria-expanded={fixOpen} onClick={() => setFixOpen((x) => !x)}>Fix connection</button>
          </div>
        </div>
        {node.isSilent && <p className="small" role="status"><strong>Receive-only test mode:</strong> this device transmits nothing until the receive test is stopped.</p>}
        {announced && <p className="small" role="status">{announced}</p>}
        {!p.listening && <p className="small">Start listening to hear other devices and their answers.</p>}
        {peers.length === 0 ? <p className="empty-state">No device heard yet. Open this app on the other device, press Start listening on both, then Find devices.</p> : (
          <ul className="device-list">
            {peers.map((d) => {
              const link = node.linkState(d.id);
              const connected = link.state === 'connected';
              const dir = dev ? node.directions(d.id) : null;
              const why = connected ? '' : 'Needs a two-way connection: press Test connection first';
              // V9.4: a link that is not quiet is never shown as if it were.
              const txTier = profileTier(node.txFor(d.id, 1));
              const rxTier = d.rxChannel !== undefined ? channelTier(d.rxChannel) : 'quiet';
              return (
                <li key={d.id} className="device-row">
                  <div className="grow">
                    <div className="row-title">
                      {d.name}{' '}
                      <span className={`tag ${connected ? 'ok' : link.state === 'one-way' || link.state === 'expired' ? 'warn' : ''}`}>{link.label}</span>
                      {trusted.has(d.id) && <> <span className="tag ok"><IconLock size={12} /> Trusted</span></>}
                      {!d.direct && <> <span className="tag">via relay</span></>}
                      {txTier !== 'quiet' && <> <span className="tag warn" title="This device sends to it in this mode">{tierName(txTier)} (sending)</span></>}
                      {rxTier !== 'quiet' && <> <span className="tag warn" title="It sends to this device in this mode">{tierName(rxTier)} (receiving)</span></>}
                    </div>
                    <div className="small muted">{link.detail}</div>
                    {d.caps !== 0 && !(d.caps & Cap.LinkCheck) && <div className="small">This device runs an older version: update it to check the connection both ways.</div>}
                    {d.distance && <div className="small">{formatDistance(d.distance.m, d.distance.uncertaintyM)} away (measured)</div>}
                    {tested[d.id] && <div className="small" role="status">{tested[d.id]}</div>}
                    {dir && (
                      <div className="small muted mono-ish">
                        Incoming: {dir.incoming} · Outgoing: {dir.outgoing} · Sending to it with: {dir.txLabel} · heard {agoLabel(performance.now() - d.lastSeen)}
                      </div>
                    )}
                  </div>
                  <div className="buttons tight">
                    {!connected && (
                      <button type="button" className="primary" disabled={!!busy || !p.listening || link.state === 'checking'} title={p.listening ? 'Checks both directions with this device' : 'Start listening first'} onClick={() => void testConnection(d.id)}>
                        {link.state === 'checking' ? 'Testing…' : 'Test connection'}
                      </button>
                    )}
                    <button type="button" onClick={() => navigate({ section: 'chats', conversation: node.directConversation(d.id).key })}>Message</button>
                    <button type="button" disabled={!connected} title={why} onClick={() => navigate({ section: 'lab', lab: 'games', invitePeer: d.id })}>Play a game</button>
                    <button type="button" aria-expanded={distanceFor === d.id} onClick={() => setDistanceFor((x) => (x === d.id ? null : d.id))}>Distance</button>
                    {connected && <button type="button" className="link" disabled={!!busy || !p.listening} onClick={() => void testConnection(d.id)}>Test again</button>}
                    {(link.state === 'one-way' || d.returnSearch?.state === 'failed') && !fixOpen && <button type="button" onClick={() => setFixOpen(true)}>Fix connection</button>}
                    <button type="button" className="link" onClick={() => node.forgetPeer(d.id)}>Forget</button>
                  </div>
                  {distanceFor === d.id && <DistanceBox peer={d.id} onTest={() => void testConnection(d.id)} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {fixOpen && <FixConnection onClose={() => setFixOpen(false)} />}

      {p.lastSent && (
        <section className="card">
          <h3>Who received your last file?</h3>
          <p className="small muted">A quiet file reaches every listening device at once. Ask them to confirm; devices that do not answer are not counted as failures.</p>
          <div className="row wrap">
            <span className="grow"><strong>{p.lastSent.name}</strong></span>
            <button type="button" disabled={!!busy} onClick={() => void run('receipts', () => node.requestReceipts(p.lastSent!.tid, p.lastSent!.sha256))}>{busy === 'receipts' ? 'Listening for answers…' : 'Ask receivers to confirm'}</button>
          </div>
          {node.receipts && (
            <div className="receipts" role="status">
              <p>Verified by: {node.receipts.verified.length ? node.receipts.verified.map((x) => x.name).join(', ') : 'no device answered yet'}</p>
              {node.receipts.incomplete.length > 0 && <p>Incomplete: {node.receipts.incomplete.map((x) => `${x.name} (needs ${x.deficit} more packet${x.deficit === 1 ? '' : 's'})`).join(', ')}</p>}
            </div>
          )}
        </section>
      )}

      <section className="card">
        <details>
          <summary><strong>Pair a device</strong> <span className="small muted">— for encrypted messages, files and games</span></summary>
          <SecurePanel settings={settings} onBusy={onBusy} />
        </details>
      </section>
    </div>
  );
}

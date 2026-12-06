import { useState } from 'react';
import { Cap } from '../../platform/payloads';
import type { AppSettings } from '../../settings';
import { PHYSICAL_CHANNELS } from '../../platform/channels';
import { formatDistance } from '../../platform/ranging';
import { byDistance } from '../../platform/spatial';
import { agoLabel, usePlatform } from '../../platform/usePlatform';
import { deviceName, setDeviceName } from '../../security/useSecurity';
import { SecurePanel } from '../SecurePanel';
import { ListenControl } from '../shell/ListenControl';
import { IconLock } from '../shell/icons';

export interface NavTarget {
  section: 'home' | 'chats' | 'nearby' | 'lab' | 'settings';
  conversation?: string;
  lab?: string;
  invitePeer?: number;
}

export function NearbySection({ settings, onBusy, navigate }: { settings: AppSettings; onBusy: (b: boolean) => void; navigate: (t: NavTarget) => void }) {
  const p = usePlatform();
  const node = p.node;
  const [name, setName] = useState(deviceName());
  const [roomName, setRoomName] = useState('');
  const [roomBand, setRoomBand] = useState(0);
  const [privateMembers, setPrivateMembers] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!node) return <div className="section-pad muted">Preparing…</div>;
  const peers = [...node.peers.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  const rooms = [...node.rooms.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  const trusted = p.trustedShortIds();
  const [announced, setAnnounced] = useState<string | null>(null);
  const run = async (label: string, f: () => Promise<unknown>) => {
    p.ensurePlayer();
    setBusy(label);
    setError(null);
    try { await f(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const ranging = node.ranging;
  const announce = () => run('announce', async () => {
    setAnnounced(null);
    const r = await node.announce();
    setAnnounced(r.answered.length
      ? `${r.answered.map((id) => node.peerName(id)).join(', ')} answered: two-way connection confirmed.`
      : `No device answered (${r.attempts} announcement${r.attempts === 1 ? '' : 's'}).${p.listening ? ' Devices that heard it but whose answer did not reach this device appear as “Discovered”.' : ' This device is not listening, so it could not hear answers: start listening first.'}`);
  });

  return (
    <div className="section-pad nearby">
      <div className="section-head">
        <h2>Nearby</h2>
        <ListenControl />
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}

      <section className="card">
        <h3>This device</h3>
        <div className="row wrap">
          <label className="grow">
            Name shown to others
            <input value={name} maxLength={24} onChange={(e) => setName(e.target.value)} onBlur={() => { setDeviceName(name); p.setName(name || deviceName()); }} />
          </label>
          <label className="check">
            <input type="checkbox" checked={p.settings.discoverable} onChange={(e) => p.updateSettings({ discoverable: e.target.checked })} />
            Answer announcements
          </label>
        </div>
        <div className="buttons">
          <button type="button" className="primary" disabled={!!busy} onClick={() => void announce()}>{busy === 'announce' ? 'Announcing… (waiting for answers)' : 'Announce this device'}</button>
        </div>
        {announced && <p className="small" role="status">{announced}</p>}
        <p className="small muted">
          Announcing plays one short quiet sound. Listening devices that answer announcements reply once, at a random moment within two seconds.
          If nobody answers, this device announces once more after a random pause (two devices announcing at the same moment cannot hear
          each other). Nothing is sent automatically or periodically.
        </p>
      </section>

      <section className="card">
        <h3>Devices heard</h3>
        {!p.listening && <p className="small muted">Start listening to hear other devices.</p>}
        {(() => {
          // V25: only measured distances; no directions are known, so no map or radar.
          const near = byDistance(peers);
          return near.length > 0 && (
            <p className="small">
              By measured distance: {near.map((d) => `${d.name} ${formatDistance(d.distance!.m, d.distance!.uncertaintyM)}`).join(' · ')}.
              {' '}<span className="muted">Directions are not known: one microphone measures distance only.</span>
            </p>
          );
        })()}
        {peers.length === 0 ? <p className="small">No device heard yet. Announce this device, or ask the other device to announce.</p> : (
          <ul className="device-list">
            {peers.map((d) => {
              const link = node.linkState(d.id);
              return (
              <li key={d.id} className="device-row">
                <div className="grow">
                  <div className="row-title">
                    {d.name} <span className={`tag ${link.state === 'connected' ? 'ok' : link.state === 'one-way' || link.state === 'unavailable' ? 'warn' : ''}`} title={link.detail}>{link.label}</span>
                    {trusted.has(d.id) && <span className="tag ok"><IconLock size={12} /> Trusted</span>} {!d.direct && <span className="tag">via relay</span>}
                  </div>
                  <div className="small muted">{link.detail}</div>
                  {d.caps !== 0 && !(d.caps & Cap.LinkCheck) && <div className="small">Runs an older version (V9.0 or V9.1): update it to V9.2 for the two-way connection check.</div>}
                  <div className="small muted">
                    Heard {agoLabel(performance.now() - d.lastSeen)}
                    {d.snrDb !== null && ` · signal ${d.snrDb.toFixed(0)} dB SNR`}
                    {d.distance && ` · ${formatDistance(d.distance.m, d.distance.uncertaintyM)} (measured, ${d.distance.samples} exchange${d.distance.samples === 1 ? '' : 's'})`}
                  </div>
                </div>
                <div className="buttons tight">
                  <button type="button" disabled={!!busy || !p.listening || link.state === 'checking'} title={p.listening ? 'Ask this device to answer: verifies both directions' : 'Start listening first'} onClick={() => void run('check', () => node.checkConnection(d.id))}>{link.state === 'checking' ? 'Checking…' : 'Check connection'}</button>
                  <button type="button" onClick={() => navigate({ section: 'chats', conversation: node.directConversation(d.id).key })}>Message</button>
                  <button type="button" onClick={() => navigate({ section: 'lab', lab: 'games', invitePeer: d.id })}>Play</button>
                  <button type="button" disabled={!!busy || !p.listening} title={p.listening ? 'Two-way acoustic time-of-flight measurement (experimental)' : 'Start listening first'} onClick={() => void run('range', () => node.measureDistance(d.id, 3))}>Measure distance</button>
                  <button type="button" className="link" onClick={() => node.forgetPeer(d.id)}>Forget</button>
                </div>
              </li>
              );
            })}
          </ul>
        )}
        {ranging && (
          <p className="small" role="status">
            Distance to {node.peerName(ranging.peer)}: {ranging.state === 'measuring' ? `measuring… (${ranging.detail})` : ranging.result?.m != null ? `${formatDistance(ranging.result.m, ranging.result.uncertaintyM)} — ${ranging.detail}` : `unavailable (${ranging.result?.reason ?? ranging.detail})`}
            <span className="muted"> · Experimental: acoustic time of flight with a calibration offset of {p.settings.rangingOffsetM.toFixed(2)} m. Not verified against physical measurements yet.</span>
          </p>
        )}
      </section>

      <section className="card">
        <h3>Rooms</h3>
        <p className="small muted">A room is a shared conversation on a chosen sound channel. Ordinary rooms are not private: anyone in range can hear them.</p>
        <div className="row wrap">
          <label className="grow">Room name<input value={roomName} maxLength={32} onChange={(e) => setRoomName(e.target.value)} placeholder="e.g. Study group" /></label>
          <label>
            Channel
            <select value={roomBand} onChange={(e) => setRoomBand(Number(e.target.value))}>
              {PHYSICAL_CHANNELS.map((c) => <option key={c.index} value={c.index}>{c.name}</option>)}
            </select>
          </label>
          <button type="button" className="primary" disabled={!!busy || !roomName.trim()} onClick={() => void run('room', async () => { const r = await node.createRoom(roomName, roomBand); setRoomName(''); navigate({ section: 'chats', conversation: `r:${r.id}` }); })}>Create room</button>
        </div>
        {(() => {
          const pairedHeard = peers.filter((d) => trusted.has(d.id));
          return (
            <details className="private-room">
              <summary>Private room with paired devices (experimental)</summary>
              <p className="small muted">
                This device creates a random room key and sends it to each chosen paired device over that pair’s encrypted connection. Only devices
                with the key can read or post. Inside the room, members are not told apart cryptographically: any member could post under another
                member’s name. The key is kept in memory only; after a reload, open the room here and resend the key. The room is not announced.
              </p>
              {pairedHeard.length === 0 ? <p className="small">No paired device heard yet.</p> : (
                <>
                  {pairedHeard.map((d) => (
                    <label key={d.id} className="check"><input type="checkbox" checked={privateMembers.has(d.id)} onChange={(e) => setPrivateMembers((x) => { const n = new Set(x); if (e.target.checked) n.add(d.id); else n.delete(d.id); return n; })} /> {d.name}</label>
                  ))}
                  <button type="button" disabled={!!busy || !roomName.trim() || !privateMembers.size || !p.listening} title={p.listening ? '' : 'Start listening first'} onClick={() => void run('private', async () => {
                    const { room } = await node.createPrivateRoom(roomName, [...privateMembers], roomBand);
                    setRoomName(''); setPrivateMembers(new Set());
                    navigate({ section: 'chats', conversation: `r:${room.id}` });
                  })}>Create private room</button>
                </>
              )}
            </details>
          );
        })()}
        {rooms.length > 0 && (
          <ul className="device-list">
            {rooms.map((r) => (
              <li key={r.id} className="device-row">
                <div className="grow">
                  <div className="row-title">{r.name} {r.key && <span className="tag ok"><IconLock size={12} /> Private · experimental</span>} {r.joined && <span className="tag">Joined</span>}</div>
                  <div className="small muted">{PHYSICAL_CHANNELS[r.band]?.name} · host {node.peerName(r.host)} · {r.members.size} participant{r.members.size === 1 ? '' : 's'} heard</div>
                </div>
                <div className="buttons tight">
                  {r.joined ? (
                    <>
                      <button type="button" onClick={() => navigate({ section: 'chats', conversation: `r:${r.id}` })}>Open</button>
                      {r.key && r.host === node.id && r.authorized && (
                        <>
                          <button type="button" disabled={!!busy || !p.listening} onClick={() => void run('grant', () => node.grantRoom(r.id))}>Resend key</button>
                          {[...r.authorized].map((m) => <button key={m} type="button" disabled={!!busy || !p.listening} title="Remove and change the room key" onClick={() => void run('remove', () => node.removeRoomMember(r.id, m))}>Remove {node.peerName(m)}</button>)}
                        </>
                      )}
                      <button type="button" onClick={() => void run('leave', () => node.leaveRoom(r.id))}>Leave</button>
                    </>
                  ) : <button type="button" onClick={() => void run('join', () => node.joinRoom(r.id))}>Join</button>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h3>Broadcast confirmations</h3>
        <p className="small muted">
          Every quiet file sent from Home reaches all listening devices at once. Afterwards you can ask them to report: each answers once,
          in a random time slot. Only devices that answer are listed; silence is not counted as failure.
        </p>
        {p.lastSent ? (
          <div className="row wrap">
            <span className="grow">Last file sent: <strong>{p.lastSent.name}</strong></span>
            <button type="button" disabled={!!busy} onClick={() => void run('receipts', () => node.requestReceipts(p.lastSent!.tid, p.lastSent!.sha256))}>Ask receivers to confirm</button>
          </div>
        ) : <p className="small">Send a file from Home first.</p>}
        {node.receipts && (
          <div className="receipts" role="status">
            {busy === 'receipts' && <p className="small">Listening for answers, round {Math.max(1, node.receipts.rounds)} (up to 3; {(node.receipts.windowMs / 1000).toFixed(0)} s each)…</p>}
            {busy !== 'receipts' && node.receipts.rounds > 1 && <p className="small">Asked {node.receipts.rounds} times; devices already heard were told not to answer again.</p>}
            <p>Verified by: {node.receipts.verified.length ? node.receipts.verified.map((x) => x.name).join(', ') : 'no device answered yet'}</p>
            {node.receipts.incomplete.length > 0 && <p>Incomplete: {node.receipts.incomplete.map((x) => `${x.name} (needs ${x.deficit} more packet${x.deficit === 1 ? '' : 's'})`).join(', ')}</p>}
          </div>
        )}
        <label className="check small">
          <input type="checkbox" checked={p.settings.receipts} onChange={(e) => p.updateSettings({ receipts: e.target.checked })} />
          Answer confirmation requests from other senders
        </label>
      </section>

      <section className="card">
        <h3>Trusted devices</h3>
        <p className="small muted">Pairing (a 6-digit code compared on both screens) enables encrypted messages, games and files between two devices.</p>
        <SecurePanel settings={settings} onBusy={onBusy} />
      </section>
    </div>
  );
}

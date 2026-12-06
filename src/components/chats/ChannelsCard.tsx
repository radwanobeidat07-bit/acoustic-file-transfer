import { useState } from 'react';
import { PHYSICAL_CHANNELS } from '../../platform/channels';
import { usePlatform } from '../../platform/usePlatform';
import { useDeveloperMode } from '../../useDeveloperMode';
import { IconLock } from '../shell/icons';

/**
 * V9.3 channels (rooms) in Messages: create, discover, join, leave. A channel is a conversation,
 * not a frequency band: the band is chosen automatically (Main) unless Developer Mode is on.
 */
export function ChannelsCard({ onOpen }: { onOpen: (key: string) => void }) {
  const p = usePlatform();
  const node = p.node!;
  const dev = useDeveloperMode();
  const [name, setName] = useState('');
  const [band, setBand] = useState(0);
  const [members, setMembers] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rooms = [...node.rooms.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  const trusted = p.trustedShortIds();
  const pairedHeard = [...node.peers.values()].filter((d) => trusted.has(d.id));
  const run = async (label: string, f: () => Promise<unknown>) => {
    p.ensurePlayer();
    setBusy(label);
    setError(null);
    try { await f(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <div className="channels-card">
      <h3>Channels</h3>
      <p className="small muted">Public channels are not encrypted: anyone nearby with this app can read them. Channels announced by other devices appear here.</p>
      {rooms.length > 0 && (
        <ul className="plain-list">
          {rooms.map((r) => (
            <li key={r.id} className="list-row">
              <span className="grow">
                <span className="row-title">{r.name}</span>{' '}
                {r.key ? <span className="tag ok"><IconLock size={12} /> Private (experimental)</span> : <span className="tag">Public</span>}
                <span className="small muted"> · {r.members.size} heard{dev ? ` · ${PHYSICAL_CHANNELS[r.band]?.name}` : ''}</span>
              </span>
              {r.joined ? (
                <>
                  <button type="button" onClick={() => onOpen(`r:${r.id}`)}>Open</button>
                  <button type="button" className="link" disabled={!!busy} onClick={() => void run('leave', () => node.leaveRoom(r.id))}>Leave</button>
                </>
              ) : <button type="button" className="primary" disabled={!!busy} onClick={() => void run('join', async () => { await node.joinRoom(r.id); onOpen(`r:${r.id}`); })}>Join</button>}
            </li>
          ))}
        </ul>
      )}
      <div className="row wrap">
        <input aria-label="New channel name" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder="New channel name" className="grow" />
        {dev && (
          <select aria-label="Sound band" value={band} onChange={(e) => setBand(Number(e.target.value))}>
            {PHYSICAL_CHANNELS.map((c) => <option key={c.index} value={c.index}>{c.name}</option>)}
          </select>
        )}
        <button type="button" disabled={!!busy || !name.trim()} onClick={() => void run('create', async () => { const r = await node.createRoom(name, band); setName(''); onOpen(`r:${r.id}`); })}>Create public channel</button>
      </div>
      {pairedHeard.length > 0 && (
        <details>
          <summary className="small">Private channel with paired devices (experimental)</summary>
          <p className="small muted">A random key goes to each chosen paired device over its encrypted connection. Members are not told apart cryptographically, and the key is lost on reload (resend it from the host).</p>
          {pairedHeard.map((d) => (
            <label key={d.id} className="check"><input type="checkbox" checked={members.has(d.id)} onChange={(e) => setMembers((x) => { const n = new Set(x); if (e.target.checked) n.add(d.id); else n.delete(d.id); return n; })} /> {d.name}</label>
          ))}
          <button type="button" disabled={!!busy || !name.trim() || !members.size || !p.listening} title={p.listening ? '' : 'Start listening first'} onClick={() => void run('private', async () => {
            const { room } = await node.createPrivateRoom(name, [...members], band);
            setName(''); setMembers(new Set());
            onOpen(`r:${room.id}`);
          })}>Create private channel</button>
          {rooms.filter((r) => r.key && r.host === node.id && r.authorized).map((r) => (
            <div key={r.id} className="row wrap small">
              {r.name}:
              <button type="button" disabled={!!busy || !p.listening} onClick={() => void run('grant', () => node.grantRoom(r.id))}>Resend key</button>
              {[...r.authorized!].map((m) => <button key={m} type="button" disabled={!!busy || !p.listening} title="Remove and change the key" onClick={() => void run('remove', () => node.removeRoomMember(r.id, m))}>Remove {node.peerName(m)}</button>)}
            </div>
          ))}
        </details>
      )}
      {error && <p className="error-text small" role="alert">{error}</p>}
    </div>
  );
}

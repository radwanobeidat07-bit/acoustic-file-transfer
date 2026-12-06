import { useEffect, useState } from 'react';
import type { GameSession } from '../../platform/games/manager';
import { C4_COLS, C4_ROWS, c4Board, GameType, rulesFor, tttBoard, type GameTypeValue } from '../../platform/games/rules';
import { usePlatform } from '../../platform/usePlatform';
import { ListenControl } from '../shell/ListenControl';
import { IconLock } from '../shell/icons';

const SEND_LABEL: Record<string, string> = { transmitting: 'sending…', sent: 'sent, waiting for confirmation', delivered: 'confirmed by the other device', unconfirmed: 'not confirmed', failed: 'failed', queued: 'queued' };

function statusText(g: GameSession, peer: string): string {
  if (g.status === 'inviting') return `Invitation sent to ${peer}; waiting for an answer.`;
  if (g.status === 'invited') return `${peer} invites you to play.`;
  if (g.status === 'declined') return 'Invitation declined.';
  if (g.status === 'resigned') return g.resignedBy === g.me ? 'You resigned.' : `${peer} resigned. You win.`;
  if (g.status === 'finished') return g.outcome?.draw ? 'Draw.' : g.outcome?.winner === g.me ? 'You win.' : `${peer} wins.`;
  return g.moves.length % 2 === g.me ? 'Your turn.' : `Waiting for ${peer}…`;
}

function Board({ g, onPlay }: { g: GameSession; onPlay: (m: number) => void }) {
  const mine = g.status === 'active' && g.moves.length % 2 === g.me;
  const line = new Set(g.outcome?.line ?? []);
  const mark = (p: 0 | 1 | null) => (p === null ? '' : p === 0 ? 'X' : 'O');
  if (g.type === GameType.TicTacToe) {
    const b = tttBoard(g.moves);
    return (
      <div className="ttt" role="grid" aria-label="Tic-tac-toe board">
        {b.map((p, i) => (
          <button key={i} type="button" role="gridcell" className={`cell ${line.has(i) ? 'win' : ''} ${p === null ? '' : `p${p}`}`} disabled={!mine || p !== null} onClick={() => onPlay(i)} aria-label={`Row ${Math.floor(i / 3) + 1}, column ${(i % 3) + 1}: ${p === null ? 'empty' : mark(p)}`}>
            {mark(p)}
          </button>
        ))}
      </div>
    );
  }
  const b = c4Board(g.moves);
  const r = rulesFor(g.type)!;
  return (
    <div className="c4" aria-label="Connect Four board">
      <div className="c4-drop">
        {Array.from({ length: C4_COLS }, (_, c) => (
          <button key={c} type="button" disabled={!mine || !r.legal(g.moves, c)} onClick={() => onPlay(c)} aria-label={`Drop in column ${c + 1}`}>↓</button>
        ))}
      </div>
      {Array.from({ length: C4_ROWS }, (_, k) => C4_ROWS - 1 - k).map((row) => (
        <div key={row} className="c4-row">
          {b[row].map((p, c) => <span key={c} className={`disc ${p === null ? '' : `p${p}`} ${line.has(row * C4_COLS + c) ? 'win' : ''}`} aria-label={p === null ? 'empty' : p === 0 ? 'X' : 'O'} />)}
        </div>
      ))}
    </div>
  );
}

export function GamesPanel({ invitePeer }: { invitePeer?: number }) {
  const p = usePlatform();
  const node = p.node;
  const gm = p.games;
  const [peer, setPeer] = useState<number | ''>(invitePeer ?? '');
  const [type, setType] = useState<GameTypeValue>(GameType.TicTacToe);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { if (invitePeer) setPeer(invitePeer); }, [invitePeer]);
  if (!node || !gm) return <p className="muted">Preparing…</p>;
  const peers = [...node.peers.values()];
  const games = [...gm.games.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const g = open !== null ? gm.games.get(open) ?? null : games.find((x) => x.status === 'active' || x.status === 'invited') ?? null;

  return (
    <div className="games">
      <div className="section-head">
        <p className="small muted grow">Turn-based games between two devices. Each device checks every move; only moves travel as sound (about one second each).</p>
        <ListenControl compact />
      </div>
      <div className="row wrap card">
        <label>
          Play with
          <select value={peer} onChange={(e) => setPeer(e.target.value ? Number(e.target.value) : '')}>
            <option value="">Choose a nearby device…</option>
            {peers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label>
          Game
          <select value={type} onChange={(e) => setType(Number(e.target.value) as GameTypeValue)}>
            <option value={GameType.TicTacToe}>Tic-tac-toe</option>
            <option value={GameType.ConnectFour}>Connect Four</option>
          </select>
        </label>
        <button type="button" className="primary" disabled={peer === ''} onClick={() => { p.ensurePlayer(); const s = gm.invite(peer as number, type); setOpen(s.id); }}>Invite</button>
        {peers.length === 0 && <span className="small muted">No device heard yet — announce under Nearby first.</span>}
      </div>
      {g && (
        <section className="card game">
          <div className="row wrap">
            <h3 className="grow">{rulesFor(g.type)?.name} with {node.peerName(g.peer)} {g.secure && <IconLock size={14} label="encrypted" />}</h3>
            <span className="small muted">You play {g.me === 0 ? 'X (first)' : 'O (second)'}</span>
          </div>
          <p className="game-status" role="status">{statusText(g, node.peerName(g.peer))}</p>
          {g.status === 'invited' && (
            <div className="buttons">
              <button type="button" className="primary" onClick={() => { p.ensurePlayer(); gm.accept(g.id); }}>Accept</button>
              <button type="button" onClick={() => gm.decline(g.id)}>Decline</button>
            </div>
          )}
          {(g.status === 'active' || g.status === 'finished' || g.status === 'resigned') && <Board g={g} onPlay={(m) => { p.ensurePlayer(); gm.play(g.id, m); }} />}
          {g.lastSend && <p className="small muted">Last message: {SEND_LABEL[g.lastSend] ?? g.lastSend}</p>}
          {g.note && <p className="small warn-text">{g.note}</p>}
          <div className="buttons">
            {(g.lastSend === 'unconfirmed' || g.note) && <button type="button" onClick={() => { p.ensurePlayer(); gm.resend(g.id); }}>Resend</button>}
            {g.status === 'active' && <button type="button" onClick={() => gm.resign(g.id)}>Resign</button>}
            <button type="button" className="link" onClick={() => { gm.remove(g.id); setOpen(null); }}>Close game</button>
          </div>
        </section>
      )}
      {games.length > 1 && (
        <section className="card">
          <h3>Games</h3>
          <ul className="device-list">
            {games.map((x) => (
              <li key={x.id} className="device-row">
                <span className="grow">{rulesFor(x.type)?.name} with {node.peerName(x.peer)} — {statusText(x, node.peerName(x.peer))}</span>
                <button type="button" onClick={() => setOpen(x.id)}>Open</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

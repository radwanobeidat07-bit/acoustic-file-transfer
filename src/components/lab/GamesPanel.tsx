import { useEffect, useState } from 'react';
import type { GameSession } from '../../platform/games/manager';
import { C4_COLS, C4_ROWS, c4Board, encodeChessMove, GameType, rulesFor, squareName, tttBoard, type GameTypeValue } from '../../platform/games/rules';
import { chessPosition } from '../../platform/games/chess';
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
  if (g.type === GameType.Chess) return <ChessBoard g={g} mine={mine} onPlay={onPlay} />;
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

// Text presentation selector: keeps the chess symbols from being drawn as emoji.
const GLYPH: Record<string, string> = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const PIECE_NAME: Record<string, string> = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };

/** V9.1 chess board: your pieces at the bottom; select a piece, then one of its highlighted squares. */
function ChessBoard({ g, mine, onPlay }: { g: GameSession; mine: boolean; onPlay: (m: number) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const [promo, setPromo] = useState<'q' | 'r' | 'b' | 'n'>('q');
  const pos = chessPosition(g.moves);
  if (!pos) return <p className="small error">This game's move list is not valid.</p>;
  const myColor = g.me === 0 ? 'w' : 'b';
  const targets = sel ? pos.moves({ square: sel as never, verbose: true }) : [];
  const targetSet = new Set(targets.map((m) => m.to as string));
  const hist = pos.history({ verbose: true });
  const last = hist[hist.length - 1];
  const ranks = myColor === 'w' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const files = myColor === 'w' ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const click = (sq: string) => {
    if (!mine) return;
    const piece = pos.get(sq as never);
    if (sel && targetSet.has(sq)) {
      const m = targets.find((x) => x.to === sq)!;
      onPlay(encodeChessMove(sel, sq, m.promotion ? promo : undefined));
      setSel(null);
      return;
    }
    setSel(piece && piece.color === myColor ? sq : null);
  };
  return (
    <div className="chess-wrap">
      <div className="chess" role="grid" aria-label={`Chess board, you play ${myColor === 'w' ? 'white' : 'black'}`}>
        {ranks.map((r) => files.map((f) => {
          const sq = squareName(r * 8 + f);
          const piece = pos.get(sq as never);
          const dark = (r + f) % 2 === 0;
          const cls = ['sq', dark ? 'dark' : 'light', sel === sq ? 'sel' : '', targetSet.has(sq) ? 'target' : '', last && (last.from === sq || last.to === sq) ? 'last' : ''].join(' ');
          return (
            <button key={sq} type="button" role="gridcell" className={cls} disabled={!mine && !piece} onClick={() => click(sq)}
              aria-label={`${sq}${piece ? `: ${piece.color === 'w' ? 'white' : 'black'} ${PIECE_NAME[piece.type]}` : ''}${targetSet.has(sq) ? ', legal move' : ''}`}>
              {piece && <span className={`piece ${piece.color}`}>{GLYPH[piece.type]}{'︎'}</span>}
            </button>
          );
        }))}
      </div>
      <div className="small chess-side">
        <p>{pos.inCheck() && g.status === 'active' ? 'Check. ' : ''}You play {myColor === 'w' ? 'white' : 'black'}.</p>
        <label>Promote to <select value={promo} onChange={(e) => setPromo(e.target.value as typeof promo)}>
          <option value="q">Queen</option><option value="r">Rook</option><option value="b">Bishop</option><option value="n">Knight</option>
        </select></label>
        {hist.length > 0 && <p className="muted">Moves: {hist.map((h, i) => `${i % 2 === 0 ? `${i / 2 + 1}. ` : ''}${h.san}`).join(' ')}</p>}
      </div>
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
            <option value={GameType.Chess}>Chess (both devices need V9.1)</option>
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

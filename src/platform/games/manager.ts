/**
 * V22 acoustic game sessions over GAME APP frames (acknowledged, encrypted between paired
 * devices). Each device runs the rules locally; only invitations and moves travel.
 *
 * Correctness does not depend on UI state: a move is applied only if it is the sender's turn,
 * its turn number equals the number of moves played, and it is legal. Every move carries the
 * hash of the resulting state; on mismatch the receiver asks for the peer's move list and
 * adopts it only if it replays legally and extends what both already agreed on.
 * Duplicates (retransmissions) are recognised by turn number and ignored.
 */
import type { MsgState, PlatformNode } from '../node';
import { GameOp, type GameMsg } from '../payloads';
import { decodeMoves, encodeMoves, rulesFor, stateHash, validMoves, type GameTypeValue, type Outcome } from './rules';

export type GameStatus = 'inviting' | 'invited' | 'active' | 'finished' | 'declined' | 'resigned' | 'cancelled';

export interface GameSession {
  id: number;
  type: GameTypeValue;
  peer: number;
  /** This device's player index: 0 = inviter (moves first). */
  me: 0 | 1;
  moves: number[];
  status: GameStatus;
  outcome: Outcome | null;
  /** Delivery state of our latest invitation / move. */
  lastSend: MsgState | null;
  note: string | null;
  secure: boolean;
  resignedBy?: 0 | 1;
  updatedAt: number;
}

export class GameManager {
  readonly games = new Map<number, GameSession>();

  constructor(private readonly node: PlatformNode, private readonly onChange: () => void = () => {}) {}

  private changed(): void {
    this.onChange();
  }

  private send(g: GameSession, op: number, turn: number, data: number[]): Promise<MsgState> {
    const m: GameMsg = { game: g.type, op, gameId: g.id, turn, data: encodeMoves(g.type, data), hash: stateHash(g.type, g.moves) };
    g.lastSend = 'transmitting';
    this.changed();
    return this.node.sendGame(g.peer, m).then((s) => {
      g.lastSend = s;
      if (s === 'unconfirmed') g.note = 'The other device has not confirmed the last message. You can resend it.';
      this.changed();
      return s;
    });
  }

  invite(peer: number, type: GameTypeValue): GameSession {
    let id = 0;
    while (!id || this.games.has(id)) id = (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
    const g: GameSession = { id, type, peer, me: 0, moves: [], status: 'inviting', outcome: null, lastSend: null, note: null, secure: this.node.canEncryptTo(peer), updatedAt: Date.now() };
    this.games.set(id, g);
    void this.send(g, GameOp.Invite, 0, []);
    return g;
  }

  accept(id: number): void {
    const g = this.games.get(id);
    if (!g || g.status !== 'invited') return;
    g.status = 'active';
    g.note = null;
    void this.send(g, GameOp.Accept, 0, []);
  }

  decline(id: number): void {
    const g = this.games.get(id);
    if (!g || g.status !== 'invited') return;
    g.status = 'declined';
    void this.send(g, GameOp.Decline, 0, []);
  }

  myTurn(g: GameSession): boolean {
    return g.status === 'active' && g.moves.length % 2 === g.me;
  }

  play(id: number, move: number): boolean {
    const g = this.games.get(id);
    const r = g && rulesFor(g.type);
    if (!g || !r || !this.myTurn(g) || !r.legal(g.moves, move)) return false;
    g.moves.push(move);
    this.settle(g);
    void this.send(g, GameOp.Move, g.moves.length - 1, [move]);
    return true;
  }

  /** Resend the latest move (or invitation) after an unconfirmed delivery. */
  resend(id: number): void {
    const g = this.games.get(id);
    if (!g) return;
    g.note = null;
    if (g.status === 'inviting') void this.send(g, GameOp.Invite, 0, []);
    else if (g.moves.length && g.moves.length % 2 !== g.me) void this.send(g, GameOp.Move, g.moves.length - 1, [g.moves[g.moves.length - 1]]);
    else void this.send(g, GameOp.SyncRequest, g.moves.length, []);
  }

  resign(id: number): void {
    const g = this.games.get(id);
    if (!g || g.status !== 'active') return;
    g.status = 'resigned';
    g.resignedBy = g.me;
    void this.send(g, GameOp.Resign, g.moves.length, []);
  }

  remove(id: number): void {
    this.games.delete(id);
    this.changed();
  }

  private settle(g: GameSession): void {
    const r = rulesFor(g.type)!;
    g.outcome = r.outcome(g.moves);
    if (g.outcome.winner !== null || g.outcome.draw) g.status = 'finished';
    g.updatedAt = Date.now();
    this.changed();
  }

  /** Incoming GAME frame (already authenticated by the node when encrypted). */
  receive(m: GameMsg, from: number, secure: boolean): void {
    const rules = rulesFor(m.game);
    if (!rules) return;
    let g = this.games.get(m.gameId);
    if (m.op === GameOp.Invite) {
      if (g) return; // duplicate invitation
      if ([...this.games.values()].filter((x) => x.status === 'invited').length >= 4) return; // bounded
      g = { id: m.gameId, type: m.game as GameTypeValue, peer: from, me: 1, moves: [], status: 'invited', outcome: null, lastSend: null, note: null, secure, updatedAt: Date.now() };
      this.games.set(g.id, g);
      this.changed();
      return;
    }
    if (!g || g.peer !== from || g.type !== m.game) return;
    // An encrypted game accepts only encrypted frames.
    if (g.secure && !secure) return;
    switch (m.op) {
      case GameOp.Accept:
        if (g.status === 'inviting') { g.status = 'active'; g.note = null; this.changed(); }
        return;
      case GameOp.Decline:
        if (g.status === 'inviting') { g.status = 'declined'; this.changed(); }
        return;
      case GameOp.Resign:
        if (g.status === 'active') { g.status = 'resigned'; g.resignedBy = (1 - g.me) as 0 | 1; this.changed(); }
        return;
      case GameOp.Move: {
        if (g.status === 'inviting') g.status = 'active'; // the acceptance was lost; a move implies it
        if (g.status !== 'active' && g.status !== 'finished') return;
        if (m.turn < g.moves.length) return; // retransmission of a move already applied
        const decoded = decodeMoves(g.type, m.data);
        if (!decoded || decoded.length !== 1) return;
        const move = decoded[0];
        const theirTurn = g.moves.length % 2 !== g.me;
        if (m.turn !== g.moves.length || !theirTurn || g.status !== 'active' || !rules.legal(g.moves, move)) {
          g.note = 'The other device reported a different game state; asking it for its moves.';
          this.changed();
          void this.send(g, GameOp.SyncRequest, g.moves.length, []);
          return;
        }
        g.moves.push(move);
        if (stateHash(g.type, g.moves) !== m.hash) {
          g.moves.pop();
          g.note = 'Game state mismatch detected; resynchronising.';
          this.changed();
          void this.send(g, GameOp.SyncRequest, g.moves.length, []);
          return;
        }
        g.note = null;
        this.settle(g);
        return;
      }
      case GameOp.SyncRequest:
        // A State frame carries at most 255 bytes of moves (127 chess plies); never truncate silently.
        if (encodeMoves(g.type, g.moves).length > 255) {
          g.note = 'The other device asked for the whole game, which is too long to resend over sound. Start a new game if the boards differ.';
          this.changed();
          return;
        }
        void this.send(g, GameOp.State, g.moves.length, g.moves);
        return;
      case GameOp.State: {
        const moves = decodeMoves(g.type, m.data);
        if (!moves) return;
        // Adopt only a legal history that extends ours and matches its hash.
        const prefixOk = g.moves.every((x, i) => moves[i] === x);
        if (moves.length >= g.moves.length && prefixOk && validMoves(g.type, moves) && stateHash(g.type, moves) === m.hash) {
          g.moves = moves;
          g.note = null;
          if (g.status === 'inviting') g.status = 'active';
          this.settle(g);
        } else {
          g.note = 'The two devices disagree about this game. Start a new game.';
          this.changed();
        }
        return;
      }
    }
  }
}

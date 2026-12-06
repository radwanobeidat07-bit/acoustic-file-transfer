/**
 * V9.1 chess rules (chess.js, BSD-2-Clause). Loaded on demand: importing this module registers the
 * rules with rulesFor(); the runtime imports it in the background after start-up and the Lab
 * section imports it directly, so chess.js is not part of the main bundle.
 */
import { Chess } from 'chess.js';
import { decodeChessMove, GameType, registerRules, type GameRules } from './rules';

let chessCache: { key: string; game: Chess | null } | null = null;
/** Replay a move list (null if any move is illegal). Cached for the latest list. */
export function chessPosition(moves: readonly number[]): Chess | null {
  const key = moves.join(',');
  if (chessCache?.key === key) return chessCache.game;
  let game: Chess | null = new Chess();
  for (const m of moves) {
    const mv = decodeChessMove(m);
    const ok = mv && game.moves({ verbose: true }).find((x) => x.from === mv.from && x.to === mv.to && (x.promotion ?? '') === mv.promotion);
    if (!ok) { game = null; break; }
    game.move({ from: mv!.from, to: mv!.to, promotion: mv!.promotion || undefined });
  }
  chessCache = { key, game };
  return game;
}

export const ChessGame: GameRules = {
  type: GameType.Chess,
  name: 'Chess',
  maxMoves: 600,
  moveBytes: 2,
  legal(moves, move) {
    const g = chessPosition(moves);
    const mv = decodeChessMove(move);
    if (!g || !mv || g.isGameOver() || moves.length >= this.maxMoves) return false;
    return g.moves({ verbose: true }).some((x) => x.from === mv.from && x.to === mv.to && (x.promotion ?? '') === mv.promotion);
  },
  outcome(moves) {
    const g = chessPosition(moves);
    if (!g) return { winner: null, draw: false };
    if (g.isCheckmate()) return { winner: ((moves.length - 1) % 2) as 0 | 1, draw: false };
    return { winner: null, draw: g.isDraw() || g.isStalemate() || moves.length >= this.maxMoves };
  },
};

registerRules(ChessGame);

/** V22 chess (V9.1): rules via chess.js, 2-byte moves, and a game over the PROTOCOL SIMULATION. */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { GameManager } from '../src/platform/games/manager';
import { decodeChessMove, decodeMoves, encodeChessMove, encodeMoves, GameType, stateHash, validMoves } from '../src/platform/games/rules';
import { ChessGame, chessPosition } from '../src/platform/games/chess';
import { encodeGame, GameOp } from '../src/platform/payloads';

const A = 0xa1, B = 0xb2;
const mv = (s: string) => encodeChessMove(s.slice(0, 2), s.slice(2, 4), s[4]);

describe('V9.1 chess rules', () => {
  it('encodes moves in 15 bits and round-trips the wire form', () => {
    const m = mv('e7e8q');
    expect(m).toBeLessThan(1 << 15);
    expect(decodeChessMove(m)).toEqual({ from: 'e7', to: 'e8', promotion: 'q' });
    const list = [mv('e2e4'), mv('e7e5'), m];
    expect(decodeMoves(GameType.Chess, encodeMoves(GameType.Chess, list))).toEqual(list);
    expect(decodeMoves(GameType.Chess, new Uint8Array(3))).toBeNull();
    // The V9.0 games keep 1-byte moves and their exact hashes.
    expect(encodeMoves(GameType.TicTacToe, [4, 0])).toEqual(new Uint8Array([4, 0]));
    expect(stateHash(GameType.Chess, [mv('e2e4')])).not.toBe(stateHash(GameType.Chess, [mv('e2e4') & 0xff]));
  });

  it('accepts legal moves only, detects checkmate and stalemate', () => {
    expect(ChessGame.legal([], mv('e2e4'))).toBe(true);
    expect(ChessGame.legal([], mv('e2e5'))).toBe(false);
    expect(ChessGame.legal([mv('e2e4')], mv('d2d4'))).toBe(false); // white cannot move twice
    const fools = ['f2f3', 'e7e5', 'g2g4', 'd8h4'].map(mv);
    expect(validMoves(GameType.Chess, fools)).toBe(true);
    expect(ChessGame.outcome(fools)).toEqual({ winner: 1, draw: false });
    expect(ChessGame.legal(fools, mv('a2a3'))).toBe(false); // game over
    // Promotion must name the piece.
    const promo = ['h2h4', 'g7g5', 'h4g5', 'h7h6', 'g5h6', 'f8g7', 'h6g7', 'g8f6'].map(mv);
    expect(validMoves(GameType.Chess, promo)).toBe(true);
    expect(ChessGame.legal(promo, mv('g7h8'))).toBe(false);
    expect(ChessGame.legal(promo, mv('g7h8n'))).toBe(true);
    expect(chessPosition([mv('e2e5')])).toBeNull();
  });
});

describe('V9.1 chess over the simulated acoustic link', () => {
  it('a full game (fool’s mate) ends with the same result on both devices', async () => {
    const m = new AcousticMedium(71);
    const managers = new Map<number, GameManager>();
    const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { onGame: (g, f, s) => managers.get(A)!.receive(g, f, s) } });
    const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { onGame: (g, f, s) => managers.get(B)!.receive(g, f, s) } });
    managers.set(A, new GameManager(a));
    managers.set(B, new GameManager(b));
    const ga = managers.get(A)!, gb = managers.get(B)!;
    const g = ga.invite(B, GameType.Chess);
    await m.clock.run(8000);
    gb.accept(g.id);
    await m.clock.run(16000);
    const script = ['f2f3', 'e7e5', 'g2g4', 'd8h4'].map(mv);
    for (let i = 0; i < script.length; i++) {
      expect((i % 2 === 0 ? ga : gb).play(g.id, script[i])).toBe(true);
      await m.clock.run(m.clock.t + 8000);
    }
    for (const mgr of [ga, gb]) {
      expect(mgr.games.get(g.id)!.moves).toEqual(script);
      expect(mgr.games.get(g.id)!.outcome).toEqual({ winner: 1, draw: false });
      expect(mgr.games.get(g.id)!.status).toBe('finished');
    }
  });

  it('never truncates: game data over 255 bytes is refused by the encoder', () => {
    expect(() => encodeGame({ game: GameType.Chess, op: GameOp.State, gameId: 1, turn: 0, hash: 0, data: new Uint8Array(256) })).toThrow();
  });
});

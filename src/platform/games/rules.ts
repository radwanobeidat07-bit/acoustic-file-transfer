/**
 * V22 deterministic game rules. A game state is the list of moves; every device replays it.
 * Player 0 (the inviter) moves on even turns, player 1 on odd turns.
 * V9.1 chess: rules from chess.js (BSD-2-Clause, maintained) in ./chess.ts, loaded on demand so the
 * library stays out of the main bundle; player 0 plays white.
 */
import type { Square } from 'chess.js';

export const GameType = { TicTacToe: 1, ConnectFour: 2, Chess: 3 } as const;
export type GameTypeValue = (typeof GameType)[keyof typeof GameType];

export interface Outcome {
  winner: 0 | 1 | null;
  draw: boolean;
  line?: number[];
}

export interface GameRules {
  type: GameTypeValue;
  name: string;
  maxMoves: number;
  legal(moves: readonly number[], move: number): boolean;
  outcome(moves: readonly number[]): Outcome;
  /** Bytes per move on the wire (1 for the V9.0 games, 2 for chess). */
  moveBytes: 1 | 2;
}

const TTT_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

export function tttBoard(moves: readonly number[]): Array<0 | 1 | null> {
  const b: Array<0 | 1 | null> = new Array(9).fill(null);
  moves.forEach((m, i) => (b[m] = (i % 2) as 0 | 1));
  return b;
}

export const TicTacToe: GameRules = {
  type: GameType.TicTacToe,
  name: 'Tic-tac-toe',
  maxMoves: 9,
  moveBytes: 1,
  legal(moves, move) {
    return Number.isInteger(move) && move >= 0 && move < 9 && !moves.includes(move) && this.outcome(moves).winner === null && moves.length < 9;
  },
  outcome(moves) {
    const b = tttBoard(moves);
    for (const l of TTT_LINES) if (b[l[0]] !== null && b[l[0]] === b[l[1]] && b[l[1]] === b[l[2]]) return { winner: b[l[0]], draw: false, line: l };
    return { winner: null, draw: moves.length >= 9 };
  },
};

export const C4_COLS = 7;
export const C4_ROWS = 6;

/** Board[row][col], row 0 = bottom. */
export function c4Board(moves: readonly number[]): Array<Array<0 | 1 | null>> {
  const b: Array<Array<0 | 1 | null>> = Array.from({ length: C4_ROWS }, () => new Array(C4_COLS).fill(null));
  moves.forEach((col, i) => {
    for (let r = 0; r < C4_ROWS; r++) if (b[r][col] === null) { b[r][col] = (i % 2) as 0 | 1; return; }
  });
  return b;
}

export const ConnectFour: GameRules = {
  type: GameType.ConnectFour,
  name: 'Connect Four',
  maxMoves: C4_COLS * C4_ROWS,
  moveBytes: 1,
  legal(moves, move) {
    if (!Number.isInteger(move) || move < 0 || move >= C4_COLS) return false;
    if (this.outcome(moves).winner !== null || moves.length >= this.maxMoves) return false;
    return moves.filter((m) => m === move).length < C4_ROWS;
  },
  outcome(moves) {
    const b = c4Board(moves);
    const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
    for (let r = 0; r < C4_ROWS; r++) {
      for (let c = 0; c < C4_COLS; c++) {
        const p = b[r][c];
        if (p === null) continue;
        for (const [dr, dc] of dirs) {
          const line = [r * C4_COLS + c];
          for (let k = 1; k < 4; k++) {
            const rr = r + dr * k, cc = c + dc * k;
            if (rr < 0 || rr >= C4_ROWS || cc < 0 || cc >= C4_COLS || b[rr][cc] !== p) break;
            line.push(rr * C4_COLS + cc);
          }
          if (line.length === 4) return { winner: p, draw: false, line };
        }
      }
    }
    return { winner: null, draw: moves.length >= C4_COLS * C4_ROWS };
  },
};

// ---------------------------------------------------------------- chess (V9.1)

/** Move = from | to << 6 | promotion << 12; squares a1 = 0 … h8 = 63 (rank × 8 + file). */
export const PROMO = ['', 'q', 'r', 'b', 'n'] as const;
export const squareName = (i: number): Square => `${'abcdefgh'[i & 7]}${(i >> 3) + 1}` as Square;
export const squareIndex = (sq: string): number => (sq.charCodeAt(1) - 49) * 8 + (sq.charCodeAt(0) - 97);
export function encodeChessMove(from: string, to: string, promotion?: string): number {
  return squareIndex(from) | (squareIndex(to) << 6) | (Math.max(0, PROMO.indexOf((promotion ?? '') as (typeof PROMO)[number])) << 12);
}
export function decodeChessMove(m: number): { from: Square; to: Square; promotion: string } | null {
  if (!Number.isInteger(m) || m < 0 || m >= 5 << 12) return null;
  return { from: squareName(m & 63), to: squareName((m >> 6) & 63), promotion: PROMO[m >> 12] };
}

const registered = new Map<number, GameRules>();
/** Rules loaded on demand (chess) register here. */
export function registerRules(r: GameRules): void {
  registered.set(r.type, r);
}

export function rulesFor(type: number): GameRules | null {
  return type === GameType.TicTacToe ? TicTacToe : type === GameType.ConnectFour ? ConnectFour : registered.get(type) ?? null;
}

/** Bytes per move on the wire, known even before a game's rules are loaded. */
const MOVE_BYTES: Record<number, 1 | 2> = { [GameType.Chess]: 2 };

/** Wire form of a move list (big-endian for 2-byte moves). */
export function encodeMoves(type: number, moves: readonly number[]): Uint8Array {
  const w = MOVE_BYTES[type] ?? 1;
  const out = new Uint8Array(moves.length * w);
  moves.forEach((m, i) => { if (w === 2) { out[2 * i] = (m >> 8) & 255; out[2 * i + 1] = m & 255; } else out[i] = m & 255; });
  return out;
}

export function decodeMoves(type: number, data: Uint8Array): number[] | null {
  const w = MOVE_BYTES[type] ?? 1;
  if (data.length % w) return null;
  const out: number[] = [];
  for (let i = 0; i < data.length; i += w) out.push(w === 2 ? (data[i] << 8) | data[i + 1] : data[i]);
  return out;
}

/** FNV-1a over the game type and move list: detects divergent state between devices. */
export function stateHash(type: number, moves: readonly number[]): number {
  let h = 0x811c9dc5;
  const mix = (x: number) => {
    h ^= x & 255;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  mix(type);
  mix(moves.length);
  // 2-byte chess moves hash both bytes; the V9.0 games keep their exact hash.
  for (const m of moves) { if (type === GameType.Chess) mix(m >> 8); mix(m); }
  return h >>> 0;
}

/** Validate a complete move list (used when adopting a peer's state). */
export function validMoves(type: number, moves: readonly number[]): boolean {
  const r = rulesFor(type);
  if (!r) return false;
  const acc: number[] = [];
  for (const m of moves) {
    if (!r.legal(acc, m)) return false;
    acc.push(m);
  }
  return true;
}

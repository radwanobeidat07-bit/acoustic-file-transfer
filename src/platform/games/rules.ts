/**
 * V22 deterministic game rules. A game state is the list of moves; every device replays it.
 * Player 0 (the inviter) moves on even turns, player 1 on odd turns.
 */

export const GameType = { TicTacToe: 1, ConnectFour: 2 } as const;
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

export function rulesFor(type: number): GameRules | null {
  return type === GameType.TicTacToe ? TicTacToe : type === GameType.ConnectFour ? ConnectFour : null;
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
  for (const m of moves) mix(m);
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

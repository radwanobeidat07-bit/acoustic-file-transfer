/** V22 games: rules and acoustic sessions in the virtual environment (PROTOCOL SIMULATION). */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { GameManager } from '../src/platform/games/manager';
import { c4Board, ConnectFour, GameType, stateHash, TicTacToe, validMoves } from '../src/platform/games/rules';
import { GameOp } from '../src/platform/payloads';

const A = 0xa1, B = 0xb2;

function setup(seed: number, loss = 0, keys = false) {
  const m = new AcousticMedium(seed);
  m.loss = loss;
  const key = new Uint8Array(32).fill(1);
  const managers = new Map<number, GameManager>();
  const a = m.add({ id: A, name: 'A', pos: [0, 0], opts: { onGame: (g, f, s) => managers.get(A)!.receive(g, f, s), keyFor: keys ? (p) => (p === B ? key : null) : undefined } });
  const b = m.add({ id: B, name: 'B', pos: [1, 0], opts: { onGame: (g, f, s) => managers.get(B)!.receive(g, f, s), keyFor: keys ? (p) => (p === A ? key : null) : undefined } });
  managers.set(A, new GameManager(a));
  managers.set(B, new GameManager(b));
  return { m, ga: managers.get(A)!, gb: managers.get(B)! };
}

describe('V22 rules', () => {
  it('tic-tac-toe wins, draws and illegal moves', () => {
    expect(TicTacToe.outcome([0, 3, 1, 4, 2]).winner).toBe(0);
    expect(TicTacToe.outcome([0, 1, 2, 4, 3, 5, 7, 6, 8]).draw).toBe(true);
    expect(TicTacToe.legal([0], 0)).toBe(false);
    expect(TicTacToe.legal([0, 3, 1, 4, 2], 5)).toBe(false); // game over
  });
  it('connect four gravity, vertical/diagonal wins, full columns', () => {
    expect(c4Board([3])[0][3]).toBe(0);
    expect(ConnectFour.outcome([0, 1, 0, 1, 0, 1, 0]).winner).toBe(0);
    expect(ConnectFour.outcome([0, 1, 1, 2, 2, 3, 2, 3, 3, 6, 3]).winner).toBe(0); // diagonal
    expect(ConnectFour.legal([0, 0, 0, 0, 0, 0], 0)).toBe(false);
    expect(validMoves(GameType.ConnectFour, [9])).toBe(false);
  });
  it('state hash distinguishes move orders', () => {
    expect(stateHash(1, [0, 1])).not.toBe(stateHash(1, [1, 0]));
  });
});

describe('V22 acoustic game sessions (protocol simulation)', () => {
  it('invite, accept and a full tic-tac-toe game; both devices agree on the winner', async () => {
    const { m, ga, gb } = setup(1);
    const g = ga.invite(B, GameType.TicTacToe);
    await m.clock.run(8000);
    expect(gb.games.get(g.id)?.status).toBe('invited');
    gb.accept(g.id);
    await m.clock.run(16000);
    expect(ga.games.get(g.id)!.status).toBe('active');
    const script = [0, 3, 1, 4, 2];
    for (let i = 0; i < script.length; i++) {
      const mgr = i % 2 === 0 ? ga : gb;
      expect(mgr.play(g.id, script[i])).toBe(true);
      await m.clock.run(m.clock.t + 8000);
    }
    expect(ga.games.get(g.id)!.outcome!.winner).toBe(0);
    expect(gb.games.get(g.id)!.outcome!.winner).toBe(0);
    expect(gb.games.get(g.id)!.moves).toEqual(script);
  });

  it('it is not possible to move out of turn or illegally', async () => {
    const { m, ga, gb } = setup(2);
    const g = ga.invite(B, GameType.ConnectFour);
    await m.clock.run(8000);
    gb.accept(g.id);
    await m.clock.run(16000);
    expect(gb.play(g.id, 3)).toBe(false); // B is second
    expect(ga.play(g.id, 9)).toBe(false); // no column 9
    expect(ga.play(g.id, 3)).toBe(true);
    expect(ga.play(g.id, 3)).toBe(false); // twice in a row
  });

  it('with 25 % frame loss the game stays consistent (retries, duplicate moves ignored)', async () => {
    const { m, ga, gb } = setup(3, 0.25);
    const g = ga.invite(B, GameType.ConnectFour);
    await m.clock.run(20000);
    if (gb.games.get(g.id)?.status !== 'invited') { ga.resend(g.id); await m.clock.run(m.clock.t + 20000); }
    gb.accept(g.id);
    await m.clock.run(m.clock.t + 20000);
    const script = [3, 3, 4, 4, 5, 5, 6];
    for (let i = 0; i < script.length; i++) {
      const mgr = i % 2 === 0 ? ga : gb;
      const other = i % 2 === 0 ? gb : ga;
      if (!mgr.play(g.id, script[i])) throw new Error(`move ${i} refused (state ${mgr.games.get(g.id)!.status}, moves ${mgr.games.get(g.id)!.moves})`);
      await m.clock.run(m.clock.t + 20000);
      // If the move never reached the other device, resend until it does (as the UI offers).
      for (let k = 0; k < 4 && other.games.get(g.id)!.moves.length < i + 1; k++) { mgr.resend(g.id); await m.clock.run(m.clock.t + 20000); }
    }
    expect(ga.games.get(g.id)!.moves).toEqual(script);
    expect(gb.games.get(g.id)!.moves).toEqual(script);
    expect(gb.games.get(g.id)!.outcome!.winner).toBe(0);
  });

  it('a forged move with a wrong state hash triggers resynchronisation, not divergence', async () => {
    const { m, ga, gb } = setup(4);
    const g = ga.invite(B, GameType.TicTacToe);
    await m.clock.run(8000);
    gb.accept(g.id);
    await m.clock.run(16000);
    gb.receive({ game: 1, op: GameOp.Move, gameId: g.id, turn: 0, data: new Uint8Array([4]), hash: 12345 }, A, false);
    expect(gb.games.get(g.id)!.moves).toEqual([]);
    await m.clock.run(m.clock.t + 10000);
    expect(gb.games.get(g.id)!.moves).toEqual([]); // A's real state (no moves) was adopted
  });

  it('encrypted game between paired devices ignores unencrypted frames', async () => {
    const { m, ga, gb } = setup(5, 0, true);
    const g = ga.invite(B, GameType.TicTacToe);
    await m.clock.run(8000);
    expect(gb.games.get(g.id)!.secure).toBe(true);
    gb.accept(g.id);
    await m.clock.run(16000);
    gb.receive({ game: 1, op: GameOp.Move, gameId: g.id, turn: 0, data: new Uint8Array([4]), hash: stateHash(1, [4]) }, A, false);
    expect(gb.games.get(g.id)!.moves).toEqual([]);
  });
});

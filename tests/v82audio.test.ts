import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcousticPlayer, type StreamPlayback } from '../src/audio/player';

class FakeContext {
  static latest: FakeContext;
  currentTime = 0;
  sampleRate = 48000;
  state = 'running';
  destination = {};
  sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  constructor() { FakeContext.latest = this; }
  async resume() {}
  async close() { this.state = 'closed'; }
  createGain() {
    return { connect: () => {}, disconnect: () => {}, gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() } };
  }
  createBuffer(_channels: number, length: number) {
    return { getChannelData: () => new Float32Array(length) };
  }
  createBufferSource() {
    const source = { connect: () => {}, start: vi.fn(), stop: vi.fn() };
    this.sources.push(source);
    return source;
  }
}

function stream(player: AcousticPlayer, onPlayback: (p: StreamPlayback) => void, keepContext = false) {
  return player.playStream({
    prepare: () => ({ duration: 2, total: 2, units: [0, 1].map((index) => ({ index, samples: new Float32Array(48000) })).values() }),
    onProgress: () => {},
    onEnded: () => {},
    onPlayback,
    isControl: (index) => index === 1,
    keepContext,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('V8.2 audio graph accounting', () => {
  function setup() {
    vi.stubGlobal('window', { AudioContext: FakeContext });
    vi.stubGlobal('navigator', {});
    vi.useFakeTimers();
    return new AcousticPlayer();
  }

  it('counts completed sequential buffers once despite a late timer and resets on the next playback', async () => {
    const player = setup();
    const results: StreamPlayback[] = [];
    await stream(player, (p) => results.push(p));
    const ctx = FakeContext.latest;
    expect(ctx.sources.map((s) => s.start.mock.calls[0][0])).toEqual([0.15, 1.15]);
    ctx.currentTime = 7;
    await vi.advanceTimersByTimeAsync(500);
    expect(results).toHaveLength(1);
    expect(results[0].airMs).toBeCloseTo(2000);
    expect(results[0].controlMs).toBeCloseTo(1000);
    await stream(player, (p) => results.push(p), true);
    ctx.currentTime = 10;
    await vi.advanceTimersByTimeAsync(500);
    player.stop();
    expect(results).toHaveLength(2);
    expect(results[1].airMs).toBeCloseTo(2000);
  });

  it('discards queued audio stopped before onset, even if a stale timer fires', async () => {
    const player = setup();
    const output = vi.fn();
    await stream(player, output);
    player.stop();
    player.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(output).toHaveBeenCalledExactlyOnceWith({ airMs: 0, controlMs: 0, startedAt: null });
    expect(FakeContext.latest.sources.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
  });

  it('uses the suspended graph clock and counts only the rendered part of a cancelled batch', async () => {
    const player = setup();
    const output = vi.fn();
    await stream(player, output);
    const ctx = FakeContext.latest;
    ctx.currentTime = 0.4;
    ctx.state = 'suspended';
    await vi.advanceTimersByTimeAsync(4000);
    expect(output).not.toHaveBeenCalled();
    player.stop();
    expect(output.mock.calls[0][0].airMs).toBeCloseTo(250);
    expect(output.mock.calls[0][0].controlMs).toBe(0);
  });

  it('a replacement cancels scheduled sources and does not overlap the original graph', async () => {
    const player = setup();
    const original = vi.fn();
    await stream(player, original);
    const first = FakeContext.latest;
    await stream(player, vi.fn(), true);
    expect(FakeContext.latest).not.toBe(first);
    expect(first.sources.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
    expect(original).toHaveBeenCalledTimes(1);
    player.stop();
  });
});

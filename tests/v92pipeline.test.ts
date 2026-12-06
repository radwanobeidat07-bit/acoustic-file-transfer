/** V9.2: decoder liveness rules, service-worker update rule, deployed-build check (unit tests). */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decoderHealth, DECODER_START_MS } from '../src/audio/pipelineHealth';
import { checkDeployedBuild, updateState } from '../src/swUpdate';

const base = { sinceStartMs: 10_000, micFrames: 480_000, sampleRate: 48000, decoderSamples: 470_000, msSinceSnapshot: 200, workerError: null };

describe('V9.2 decoder liveness (what "Ready to receive" now requires)', () => {
  it('running only when the decoder reports processing the captured audio', () => {
    expect(decoderHealth(base).state).toBe('running');
  });
  it('a worker that never reports is "starting", then "failed" — never "running"', () => {
    expect(decoderHealth({ ...base, sinceStartMs: 1000, decoderSamples: null, msSinceSnapshot: null }).state).toBe('starting');
    const h = decoderHealth({ ...base, sinceStartMs: DECODER_START_MS + 1, decoderSamples: null, msSinceSnapshot: null });
    expect(h.state).toBe('failed');
    expect(h.detail).toMatch(/Reload/);
  });
  it('a worker error (for example its file returned 404) is a failure with the reason', () => {
    const h = decoderHealth({ ...base, workerError: 'Decoder worker failed: its program file could not be loaded' });
    expect(h.state).toBe('failed');
    expect(h.detail).toContain('could not be loaded');
  });
  it('a decoder that stopped reporting is "stalled"', () => {
    expect(decoderHealth({ ...base, msSinceSnapshot: 9000 }).state).toBe('stalled');
  });
  it('a decoder more than 3 s behind the microphone is "behind", with the measured backlog', () => {
    const h = decoderHealth({ ...base, decoderSamples: 480_000 - 48000 * 5 });
    expect(h.state).toBe('behind');
    expect(h.backlogSec).toBeCloseTo(5, 5);
  });
});

/** Runs the generated service worker against a fake ServiceWorkerGlobalScope. */
function loadSw() {
  const src = readFileSync('src/sw-template.js', 'utf8').replace('__CACHE_VERSION__', 'new').replace('__ASSETS__', JSON.stringify(['./', 'assets/index-new.js']));
  const handlers: Record<string, (e: unknown) => void> = {};
  const deleted: string[] = [];
  let skipped = 0;
  let claimed = 0;
  const caches = {
    open: async () => ({ addAll: async () => undefined }),
    keys: async () => ['afx-shell-old', 'afx-shell-new', 'other-cache'],
    delete: async (k: string) => { deleted.push(k); return true; },
    match: async () => undefined,
  };
  const self = { addEventListener: (t: string, h: (e: unknown) => void) => { handlers[t] = h; }, skipWaiting: () => { skipped++; }, clients: { claim: async () => { claimed++; } }, location: { origin: 'https://app.test' } };
  new Function('self', 'caches', 'fetch', src)(self, caches, async () => new Response('net'));
  const run = async (type: string, data?: unknown) => {
    let p: Promise<unknown> = Promise.resolve();
    handlers[type]({ data, waitUntil: (x: Promise<unknown>) => { p = x; } });
    await p;
  };
  return { handlers, run, deleted, get skipped() { return skipped; }, get claimed() { return claimed; } };
}

describe('V9.2 service worker update rule', () => {
  it('installing does not take over or delete the old cache (an open old page keeps its files)', async () => {
    const sw = loadSw();
    await sw.run('install');
    expect(sw.skipped).toBe(0);
    expect(sw.deleted).toEqual([]);
  });
  it('takes over only when the page asks, then removes only older app caches', async () => {
    const sw = loadSw();
    await sw.run('message', { type: 'SOMETHING' });
    expect(sw.skipped).toBe(0);
    await sw.run('message', { type: 'SKIP_WAITING' });
    expect(sw.skipped).toBe(1);
    await sw.run('activate');
    expect(sw.deleted).toEqual(['afx-shell-old']);
    expect(sw.claimed).toBe(1);
  });
  it('never answers version.json from the cache', () => {
    const sw = loadSw();
    let responded = false;
    sw.handlers.fetch({ request: { method: 'GET', url: 'https://app.test/version.json?t=1', mode: 'cors' }, respondWith: () => { responded = true; } });
    expect(responded).toBe(false);
    sw.handlers.fetch({ request: { method: 'GET', url: 'https://app.test/assets/index-new.js', mode: 'no-cors' }, respondWith: () => { responded = true; } });
    expect(responded).toBe(true);
  });
});

describe('V9.2 deployed-build check', () => {
  const fake = (body: unknown, ok = true) => (async () => ({ ok, status: ok ? 200 : 404, json: async () => body })) as unknown as typeof fetch;
  it('flags a newer deployment by build id', async () => {
    await checkDeployedBuild(fake({ version: '9.2.1', build: 'bbbbbbb' }), 'aaaaaaa');
    expect(updateState()).toMatchObject({ available: true, version: '9.2.1', build: 'bbbbbbb' });
  });
  it('reports the check result without inventing an update when builds match or the server fails', async () => {
    const before = updateState().available;
    await checkDeployedBuild(fake({ version: '9.2.0', build: 'aaaaaaa' }), 'aaaaaaa');
    expect(updateState().available).toBe(before);
    await checkDeployedBuild(fake({}, false), 'aaaaaaa');
    expect(updateState().lastCheck).toMatch(/HTTP 404/);
  });
});

import { PlatformNode, TX_WATCHDOG_MARGIN_MS } from '../src/platform/node';
import { VirtualClock } from './platformSim';

describe('V9.2 transmit scheduler cannot be blocked by a stuck playback', () => {
  it('a playback that never finishes is abandoned, reported, and later frames still go out', async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const played: number[] = [];
    const node = new PlatformNode({
      id: 0xa1, name: 'A',
      io: {
        now: () => clock.t, wallClock: () => clock.t, random: () => 0.5,
        setTimer: (ms, cb) => clock.setTimer(ms, cb), clearTimer: (id) => clock.clearTimer(id),
        // First playback hangs forever (paused audio output); later ones finish after 300 ms.
        transmit: (f) => { calls++; if (calls === 1) return new Promise<void>(() => undefined); return new Promise<void>((r) => clock.setTimer(300, () => { played.push(f.kind); r(); })); },
      },
    });
    const first = node.sendProbe().then(() => 'played', (e: Error) => `failed: ${e.message}`);
    const second = node.sendProbe().then(() => 'played', (e: Error) => `failed: ${e.message}`);
    await clock.run(TX_WATCHDOG_MARGIN_MS + 5000);
    expect(await first).toMatch(/failed: the sound did not finish playing/);
    expect(await second).toBe('played');
    expect(node.stats.framesOut).toBe(1); // only frames that really finished playing count
    expect(node.txError).toBeNull(); // cleared by the later success
    expect(node.log.some((l) => l.what.includes('transmission failed'))).toBe(true);
  });
});

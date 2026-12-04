/**
 * V7 user interface smoke test: the real App component rendered on the server with the
 * default settings (no browser available in CI). Checks the V7 defaults the user sees:
 * Quiet transmission on, the preserved Speed–Automatic–Reliability slider on the direct
 * quiet sender, the automatic receiver, and quiet Nearby devices mode.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';

const g = globalThis as Record<string, unknown>;
beforeAll(() => {
  const store = new Map<string, string>();
  g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  g.location = { hash: '', protocol: 'https:', host: 'test', href: 'https://test/' };
  g.history = { replaceState: () => {} };
  g.window = Object.assign(g, { isSecureContext: true, AudioContext: class {}, addEventListener: () => {}, removeEventListener: () => {} });
});

async function render(hash: string): Promise<string> {
  (g.location as { hash: string }).hash = hash;
  const { App } = await import('../src/App');
  return renderToStaticMarkup(createElement(App));
}

describe('V7 interface (server-rendered App, default settings)', () => {
  it('Send: Quiet transmission on by default, direct V6 sender with the preference slider', async () => {
    const html = await render('');
    expect(html).toContain('Quiet transmission</strong> On');
    expect(html).toContain('Send quietly');
    expect(html).toContain('Transmission preference');
    for (const l of ['Speed', 'Automatic', 'Reliability']) expect(html).toContain(`>${l}</button>`);
    expect(html).toContain('V6 Automatic');
    expect(html).toContain('Automatic: V6 default configuration');
    expect(html).not.toMatch(/Nearby devices<\/h2>/);
  });

  it('Receive: the automatic receiver, no modem to choose', async () => {
    const html = await render('#receive');
    expect(html).toContain('Receive (automatic: quiet and audible)');
    expect(html).toContain('Start listening');
    expect(html).toContain('Original V6 receiver only');
  });

  it('Nearby devices: quiet mode follows the Quiet transmission toggle', async () => {
    const html = await render('#nearby');
    expect(html).toContain('Mode: <strong>quiet</strong>');
    expect(html).toContain('Find devices');
  });
});

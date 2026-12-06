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
    // The receiver choice moved with the other engineering settings to Lab → Engineering (V9).
    const { EngineeringPanel } = await import('../src/components/lab/EngineeringPanel');
    const { loadSettings } = await import('../src/settings');
    const eng = renderToStaticMarkup(createElement(EngineeringPanel, { settings: loadSettings(), onSettings: () => {}, onBusy: () => {}, busy: false }));
    expect(eng).toContain('Original V6 receiver only');
    expect(eng).toContain('Advanced engineering settings');
  });

  it('Nearby devices (V4 panel, now under Lab → Engineering): quiet mode follows the Quiet transmission toggle', async () => {
    const { NearbyPanel } = await import('../src/components/NearbyPanel');
    const { loadSettings } = await import('../src/settings');
    const html = renderToStaticMarkup(createElement(NearbyPanel, { settings: loadSettings(), onSettings: () => {}, onBusy: () => {} }));
    expect(html).toContain('Mode: <strong>quiet</strong>');
    expect(html).toContain('Find devices');
  });

  it('V9 shell: five sections; Home keeps the direct sender as the first screen', async () => {
    const html = await render('');
    for (const l of ['Home', 'Chats', 'Nearby', 'Lab', 'Settings']) expect(html).toContain(`<span>${l}</span>`);
    expect(html.indexOf('Send quietly')).toBeGreaterThan(-1);
    // Nearby needs the browser runtime (identity keys); on the server it renders a placeholder, not fake devices.
    const nearby = await render('#nearby');
    expect(nearby).toContain('aria-current="page"><svg');
    expect(nearby).not.toContain('Devices heard');
  });
});

// Full-page screenshots of the main screens at phone and desktop widths (layout review).
// Usage: node tools/ui-shots.mjs <url> <prefix>
import { chromium, devices } from 'playwright-core';
import { readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const base = join(process.env.LOCALAPPDATA, 'ms-playwright');
const dir = readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const url = process.argv[2] ?? 'http://127.0.0.1:4179/';
const prefix = process.argv[3] ?? 'test-results/ui/shot';
mkdirSync(prefix.replace(/[^/]*$/, ''), { recursive: true });
const browser = await chromium.launch({ executablePath: join(base, dir, 'chrome-win64', 'chrome.exe') });
for (const [label, opts] of [['phone', { ...devices['iPhone SE'] }], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
  const ctx = await browser.newContext({ ...opts, serviceWorkers: 'block' });
  await ctx.addInitScript((k) => { try { localStorage.setItem(k, '1'); if (location.search.includes('dev')) localStorage.setItem('aft93-developer', '1'); } catch {} }, 'aft9-onboarded');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(800);
  const onb = page.locator('.onboarding');
  for (let i = 0; i < 6 && (await onb.count()); i++) { await onb.locator('button').last().click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(150); }
  const shot = async (name) => {
    await page.waitForTimeout(250);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await page.screenshot({ path: `${prefix}-${label}-${name}.png`, fullPage: true });
    console.log(`${label} ${name}: horizontal overflow ${overflow}px`);
  };
  const go = async (names) => {
    for (const n of names) {
      const b = page.getByRole('button', { name: n, exact: true }).filter({ visible: true });
      if (await b.count()) { await b.first().click({ timeout: 5000 }).catch(() => {}); return true; }
    }
    return false;
  };
  await go(['Transfer', 'Home']); await shot('send');
  await page.getByRole('tab', { name: /Receive/ }).filter({ visible: true }).first().click({ timeout: 5000 }).catch(() => {}); await shot('receive');
  await go(['Messages', 'Chats']); await shot('messages');
  await go(['Nearby']); await shot('nearby');
  // V9.4: the Fix connection panel (opened from Nearby, closed again before the next screen).
  if (await go(['Fix connection'])) { await shot('fix'); await go(['Close']); }
  if (await go(['Settings'])) await shot('settings');
  if (errors.length) console.log('page errors:', errors.join(' | '));
  await ctx.close();
}
await browser.close();

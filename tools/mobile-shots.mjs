import { chromium, devices } from 'playwright-core';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
const base = join(process.env.LOCALAPPDATA, 'ms-playwright');
const dir = readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const browser = await chromium.launch({ executablePath: join(base, dir, 'chrome-win64', 'chrome.exe') });
const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
const page = await ctx.newPage();
await page.goto(process.argv[2] ?? 'http://127.0.0.1:4179/', { waitUntil: 'networkidle' });
const onb = page.locator('.onboarding');
for (let i = 0; i < 6 && (await onb.count()); i++) { await onb.locator('button').last().click().catch(() => {}); await page.waitForTimeout(200); }
await page.screenshot({ path: process.argv[3] ?? 'test-results/e2e/mobile-home.png' });
for (const s of ['Chats', 'Nearby', 'Settings']) {
  await page.getByRole('button', { name: s }).last().click().catch(() => {});
  await page.waitForTimeout(300);
  await page.screenshot({ path: (process.argv[3] ?? 'test-results/e2e/mobile-home.png').replace('home', s.toLowerCase()) });
}
await browser.close();

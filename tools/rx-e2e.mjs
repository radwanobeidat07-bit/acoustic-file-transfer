// Browser end-to-end receive test: the BUILT app in real Chromium, microphone replaced by a WAV
// file (Chromium's fake capture device, which loops the file). Exercises getUserMedia →
// AudioContext → AudioWorklet → decoder worker → engine → UI, which unit tests do not cover.
// Usage: node tools/rx-e2e.mjs <wav> [mode] (serve dist first: npx vite preview; set APP_URL)
import { chromium } from 'playwright-core';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const wav = resolve(process.argv[2] ?? 'test-results/e2e/rx-0.1.wav');
const mode = process.argv[3] ?? 'probe';
const exp = JSON.parse(readFileSync(wav.replace(/\.wav$/, '.json'), 'utf8'));
const base = join(process.env.LOCALAPPDATA, 'ms-playwright');
const dir = readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const browser = await chromium.launch({
  executablePath: join(base, dir, 'chrome-win64', 'chrome.exe'),
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ permissions: ['microphone'], serviceWorkers: 'block' });
// V9.3: technical receiver figures are shown in Developer Mode; skip onboarding.
await ctx.addInitScript(() => { try { localStorage.setItem('aft93-developer', '1'); localStorage.setItem('aft9-onboarded', '1'); } catch {} });
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
ctx.on('response', (r) => { if (r.status() >= 400) logs.push(`[http ${r.status()}] ${r.url()}`); });
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
if (process.env.STALE_WORKER) await ctx.route(/decoder\.worker-.*\.js/, (r) => r.fulfill({ status: 404, body: 'Not Found' }));
await page.goto(process.env.APP_URL ?? 'http://127.0.0.1:4179/', { waitUntil: 'networkidle' });
// First-run explanation dialog.
const onb = page.locator('.onboarding');
for (let i = 0; i < 6 && (await onb.count()); i++) {
  const b = onb.locator('button').last();
  await b.click().catch(() => {});
  await page.waitForTimeout(200);
}
const t0 = Date.now();
const log = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
if (mode === 'probe') {
  console.log((await page.locator('button, [role=tab], a').allInnerTexts()).filter(Boolean).join(' | '));
  console.log((await page.locator('body').innerText()).slice(0, 1500));
}
export { browser, page, logs, log, exp, mode, t0 };
if (mode === 'probe') { console.log(logs.join('\n')); await browser.close(); }
if (mode === 'home') {
  await page.getByRole('tab', { name: 'Receive a file' }).first().click();
  await page.getByRole('button', { name: 'Start listening' }).first().click();
  log('listening');
  const deadline = Date.now() + (Number(process.env.SECONDS ?? 0) || exp.seconds * 2 + 6) * 1000;
  let last = '';
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const txt = await page.locator('main, body').first().innerText();
    const fr = txt.match(/Frames OK \/ failed\s*([^\n]*)/)?.[1] ?? '?';
    const st = txt.match(/(Ready[^\n]*|Initializing[^\n]*|Receiving[^\n]*|Completed[^\n]*|Microphone[^\n]*|Not listening[^\n]*)/)?.[1] ?? '?';
    const line = `frames ${fr} · ${st} · verified ${txt.includes('SHA-256 verified') || txt.includes(exp.sha256.slice(0, 8))}`;
    if (line !== last) { log(line); last = line; }
  }
  const txt = await page.locator('body').innerText();
  console.log('--- receiver text ---\n' + txt.slice(txt.indexOf('Receive a file'), txt.indexOf('Receive a file') + 2500));
  console.log('--- console ---\n' + logs.join('\n'));
  await browser.close();
}

if (mode === 'nearby') {
  await page.getByRole('button', { name: 'Nearby' }).first().click();
  await page.waitForTimeout(500);
  console.log((await page.locator('main').innerText()).slice(0, 900));
  const start = page.getByRole('button', { name: /Start listening/ }).first();
  if (await start.count()) { await start.click(); log('clicked Start listening'); } else log('no Start listening button');
  const deadline = Date.now() + (exp.seconds * 2 + 6) * 1000;
  let last = '';
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const txt = await page.locator('main').innerText();
    const state = txt.match(/(Listening[^\n]*|Microphone[^\n]*|Starting[^\n]*)/)?.[1] ?? '?';
    const line = `heard E2E Laptop: ${txt.includes(exp.hello)} · ${state}`;
    if (line !== last) { log(line); last = line; }
  }
  await page.getByRole('button', { name: 'Lab' }).first().click();
  await page.getByRole('tab', { name: 'Diagnostics' }).first().click().catch(() => {});
  await page.waitForTimeout(300);
  console.log('--- diagnostics ---\n' + (await page.locator('main').innerText()).slice(0, 2500));
  console.log('--- console ---\n' + logs.join('\n'));
  await browser.close();
}
if (mode === 'ladder') {
  await page.getByRole('button', { name: 'Nearby' }).first().click();
  await page.getByRole('button', { name: /Start listening/ }).first().click();
  log('listening (Nearby)');
  await page.waitForTimeout((exp.seconds * 2 + 3) * 1000);
  const nearby = await page.locator('main').innerText();
  const i = Math.max(0, nearby.indexOf('This device appears as'));
  console.log('--- Nearby ---\n' + nearby.slice(i, i + 700));
  await page.screenshot({ path: 'test-results/e2e/nearby-device.png', fullPage: true });
  await page.getByRole('button', { name: 'Lab' }).first().click();
  await page.getByRole('tab', { name: 'Diagnostics' }).first().click();
  await page.waitForTimeout(1500);
  const lab = await page.locator('main').innerText();
  const j = lab.indexOf('Diagnostic ladder');
  console.log('--- Ladder ---\n' + lab.slice(j, j + 2600));
  await page.screenshot({ path: 'test-results/e2e/ladder.png', fullPage: true });
  console.log('--- console ---\n' + logs.filter((l) => !l.includes('Service Worker registration blocked')).join('\n'));
  await browser.close();
}

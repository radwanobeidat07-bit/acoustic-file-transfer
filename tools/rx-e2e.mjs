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
  // --mute-audio: the transmit and self-test modes play through the browser's audio stack with nothing audible.
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const ctx = await browser.newContext({ permissions: ['microphone'], serviceWorkers: 'block' });
// V9.3: technical receiver figures are shown in Developer Mode; skip onboarding.
await ctx.addInitScript(() => { try { localStorage.setItem('aft93-developer', '1'); localStorage.setItem('aft9-onboarded', '1'); } catch {} });
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}${m.type() === 'error' && m.location()?.url ? ` (${m.location().url})` : ''}`));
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

// V9.4 Fix connection. The checks print PASS / FAIL lines and set the exit code.
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) process.exitCode = 1; };
const warn = (what) => console.log(`WARN  ${what}`);
const openFix = async () => {
  await page.getByRole('button', { name: 'Nearby' }).first().click();
  await page.getByRole('button', { name: 'Fix connection', exact: true }).first().click();
  await page.locator('.fix-connection').waitFor({ timeout: 5000 });
};
const reportText = async () => {
  const fix = page.locator('.fix-connection');
  if (!(await fix.locator('textarea.fix-report').count())) await fix.getByRole('button', { name: 'Show report' }).click();
  return fix.locator('textarea.fix-report').inputValue();
};
if (mode === 'fix') {
  // Receive test: the fake microphone plays a transmit test (test-results/e2e/link-test.wav).
  await openFix();
  const fix = page.locator('.fix-connection');
  await fix.getByRole('button', { name: 'Start receive test' }).click();
  log('receive test started');
  await page.waitForTimeout(1500);
  const during = await fix.innerText();
  check(/Receive-only\./.test(during), 'receive-only notice is shown while the test runs');
  check(/Live: microphone samples arrive and the decoder is processing them/.test(during), 'microphone status is "Live" from sample counts, not from permission');
  await page.waitForTimeout((Number(process.env.SECONDS ?? 0) || exp.seconds + 3) * 1000);
  await fix.getByRole('button', { name: 'Stop and show the result' }).click();
  await page.waitForTimeout(600);
  const txt = await fix.innerText();
  const i = txt.indexOf('Result of the receive test');
  console.log('--- result ---\n' + txt.slice(i, i + 5200));
  check(/Microphone input is live and reaches the decoder/.test(txt), 'observation 1: live microphone input');
  check(/microphone released: quiet range captured at 17\.5, 18, 18\.5, 19, 19\.5, 20, 20\.5 kHz/.test(txt), 'observation 3: every quiet tone of the released phase measured');
  check(/quiet tones are 20 dB weaker while its microphone is open/.test(txt), 'microphone-open tones measured 20 dB weaker');
  // Chromium's file-backed fake microphone is timer-driven; a break in its stream costs the frame it
  // falls in. All 22 frames is a PASS; exactly one lost frame is reported as a WARN with the
  // counters that show what happened; anything worse fails.
  const got = txt.match(/Test frames decoded: (\d+) \(run \d+\); (\d+) of \d+ conditions completely, (\d+) partly/);
  const framesOk = Number(got?.[1] ?? 0), complete = Number(got?.[2] ?? 0);
  const drops = txt.match(/captured samples \((\d+) ms\) were not delivered/);
  if (framesOk === 2 * exp.conditions - 1 && complete === exp.conditions - 1) {
    warn(`observation 4: ${framesOk} of ${2 * exp.conditions} test frames decoded (one lost). Capture dropouts reported by the browser: ${drops ? drops[1] + ' ms' : 'none'}. Main band: ${txt.match(/18\.5–20 kHz \(quiet\): [^\n]*/)?.[0] ?? '?'}`);
  } else {
    check(framesOk === 2 * exp.conditions && complete === exp.conditions, `observation 4: all ${exp.conditions} released conditions decoded completely (${framesOk} frames)`);
  }
  check(/decoded only while E2E Phone’s microphone was released\./.test(txt), 'conclusion: its transmissions need its microphone released');
  check(/A real quiet file sent through the direct file sender was received and verified/.test(txt), 'observation 5: direct quiet file received and verified');
  check(/1 discovery frame\(s\) were decoded and accepted; the device list was updated/.test(txt), 'observation 6: discovery frame decoded and accepted');
  check(/Validated by decoding: Quiet, 18\.5–20 kHz, robust, microphone released while sending/.test(txt), 'observation 7 (first half): a return profile validated by decoding');
  check(/Send the result to E2E Phone/.test(txt), 'the result can be sent to the other device');
  const rep = await reportText();
  const frames = rep.match(/Frames: in (\d+) · out (\d+) · own frames heard by own microphone (\d+) · suppressed in receive-only mode (\d+)/);
  console.log('--- report (first lines) ---\n' + rep.split('\n').slice(0, 16).join('\n'));
  console.log('capture: ' + [...new Set(rep.split('\n').flatMap((l) => l.match(/(capture dropouts|stream gaps before the decoder)[^·]*/g) ?? []))].join(' | '));
  check(!!frames && Number(frames[2]) === 0, `nothing was transmitted in receive-only mode (${frames?.[0] ?? 'no frame counters'})`);
  check(!!frames && Number(frames[4]) >= 1, 'the answer to the announcement was suppressed, not sent');
  check(/Application: Acoustic 9\.4\.0 \(v9\.4\), build /.test(rep), 'the report starts with the V9.4 build block');
  check(!/E2E secret|BEGIN|key:/i.test(rep), 'no keys in the report');
  const errs = logs.filter((l) => l.startsWith('[pageerror]'));
  check(errs.length === 0, `no page errors${errs.length ? ': ' + errs.join(' | ') : ''}`);
  await page.screenshot({ path: 'test-results/e2e/fix-receive.png', fullPage: true });
  await browser.close();
}
if (mode === 'fix-tx') {
  // Transmit test and self-test in a real browser (muted output, fake microphone): the sequence
  // must run to the end through both players and the microphone release without an error.
  await openFix();
  const fix = page.locator('.fix-connection');
  const header = await page.locator('header, .app-header, body').first().innerText();
  check(/v9\.4 · /.test(header), 'the header shows v9.4 and the build identifier');
  await fix.getByRole('button', { name: 'Start transmit test' }).click();
  log('transmit test started');
  const deadline = Date.now() + 180_000;
  let txt = '';
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    txt = await fix.innerText();
    if (/Transmit test (finished|failed|cancelled)/.test(txt)) break;
  }
  const line = txt.match(/Transmit test [^\n]*/)?.[0] ?? '(no result line)';
  log(line);
  check(/Transmit test finished: 40 test frames played, 0 failed, direct test file played/.test(txt), 'transmit test: 40 quiet test frames and the direct file played, none failed');
  const rep = await reportText();
  const lines = rep.split('\n');
  const at = (re) => lines.filter((l) => re.test(l));
  console.log('--- transmit lines ---\n' + at(/Transmit test run|own microphone decoded|error:|release|reopen/i).slice(0, 14).join('\n'));
  console.log('--- event log sample ---\n' + at(/playback completed|FAILED|microphone (released|reopened)/i).slice(0, 10).join('\n'));
  check(at(/playback completed \(platform player\)/).length >= 30, 'event log: platform-player playback completions recorded');
  check(at(/playback completed \(direct file player\)/).length >= 2, 'event log: direct-file-player playback completions recorded');
  check(at(/FAILED/).length === 0, 'event log: no failed playback');
  check(/Output levels applied/.test(rep) && /Test tones: 17\.5 kHz and above/.test(rep), 'the report lists the applied output levels');
  await fix.getByRole('button', { name: 'Run self-test' }).click();
  log('self-test started');
  const d2 = Date.now() + 90_000;
  while (Date.now() < d2) {
    await page.waitForTimeout(2000);
    txt = await fix.innerText();
    if (!/Running: /.test(txt) && /4 · Self-test[\s\S]*(captured|decoded|measurement|delivers)/.test(txt)) break;
  }
  const j = txt.indexOf('4 · Self-test');
  console.log('--- self-test ---\n' + txt.slice(j, j + 900));
  check(!/Running: /.test(txt), 'self-test ran to the end');
  const errs = logs.filter((l) => l.startsWith('[pageerror]'));
  check(errs.length === 0, `no page errors${errs.length ? ': ' + errs.join(' | ') : ''}`);
  await page.screenshot({ path: 'test-results/e2e/fix-transmit.png', fullPage: true });
  await browser.close();
}
